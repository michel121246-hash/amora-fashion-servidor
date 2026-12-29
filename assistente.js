// ── ASSISTENTE PESSOAL NO WHATSAPP ─────────────────────────────
// O dono pergunta pelo WhatsApp (número próprio do assistente, outra instância
// UaZAPI) e a IA responde consultando as vendas do Gestão Click e as metas do painel,
// com as MESMAS regras do painel e das mensagens das 08:30:
//  - vales de mercadoria não contam; vendas do MICHEL (vales p/ vendedoras) não contam
//  - canceladas, rascunho e "em aberto" não contam
//  - "Gerente am 3" (gerente/admin) = venda administrativa: soma na loja, não é vendedora
//  - vendedoras do mês = quadros de meta individual preenchidos
//
// Variáveis no Railway:
//  ASSIST_UAZAPI_URL     URL da instância do assistente (ex.: https://amora01.uazapi.com)
//  ASSIST_UAZAPI_TOKEN   token dessa instância
//  ASSIST_TELEFONES      números autorizados a perguntar, separados por vírgula
//  ASSIST_WEBHOOK_SECRET (opcional) segredo do endereço do webhook
//  ASSIST_MODEL          (opcional) modelo da IA

const https = require('https');
const http = require('http');
const crypto = require('crypto');

let Anthropic = null;
try { const sdk = require('@anthropic-ai/sdk'); Anthropic = sdk.Anthropic || sdk.default || sdk; } catch (e) { /* sem SDK: assistente desligado */ }

const TZ = 'America/Sao_Paulo';
function hojeSP() { return new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date()); }
function agoraSP() {
  return new Date().toLocaleString('pt-BR', { timeZone: TZ, weekday: 'long', day: '2-digit', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}
const rs = v => Math.round((v || 0) * 100) / 100;

// Compara telefones brasileiros com ou sem 55 e com ou sem o 9 extra.
function chaveFone(n) {
  let d = String(n || '').split('@')[0].split(':')[0].replace(/\D/g, '');
  if (d.startsWith('55') && d.length >= 12) d = d.slice(2);
  if (d.length === 11 && d[2] === '9') d = d.slice(0, 2) + d.slice(3);
  return d;
}

function criarAssistente(deps) {
  const { app, loadConfig, authCheck, fetchTodasVendas, valVenda, ativas, ativasMeta,
    normalizarCfgMes, ehAdministrativo, diasUteisRestantes, CONFIG_SECRET } = deps;

  const SEGREDO = process.env.ASSIST_WEBHOOK_SECRET ||
    crypto.createHash('sha256').update('assistente:' + CONFIG_SECRET).digest('hex').slice(0, 32);
  const CAMINHO = '/whatsapp/assistente/' + SEGREDO;
  const MODELO = process.env.ASSIST_MODEL || 'claude-opus-5-6';

  const cfgAssist = () => ({
    url: (process.env.ASSIST_UAZAPI_URL || '').trim(),
    token: (process.env.ASSIST_UAZAPI_TOKEN || '').trim(),
    autorizados: (process.env.ASSIST_TELEFONES || '').split(',').map(chaveFone).filter(Boolean),
  });

  const logs = [];
  function log(tipo, txt) {
    logs.unshift({ em: new Date().toISOString(), tipo, txt: String(txt).slice(0, 300) });
    if (logs.length > 50) logs.pop();
    console.log('Assistente [' + tipo + ']: ' + String(txt).slice(0, 300));
  }

  // ── Dados do Gestão Click (com cache por mês) ──
  const cacheMes = {};
  function tokensGC() {
    const w = loadConfig().wapp || {};
    return { at: w.gcAt || process.env.GC_ACCESS_TOKEN, st: w.gcSt || process.env.GC_SECRET_TOKEN, loja: w.lojaId || process.env.LOJA_ID || '364514' };
  }
  async function vendasDoMes(ym) {
    const hoje = hojeSP();
    const atual = ym === hoje.slice(0, 7);
    const c = cacheMes[ym];
    if (c && atual && c.dia === hoje && Date.now() - c.ts < 10 * 60 * 1000) {
      if (Date.now() - c.ts > 2 * 60 * 1000) atualizarMes(ym).catch(() => {});
      return c.vendas;
    }
    if (c && !atual && Date.now() - c.ts < 6 * 60 * 60 * 1000) return c.vendas;
    return atualizarMes(ym);
  }
  // O mês atual tem ~2 mil vendas (20+ páginas no GC): busca em segundo plano a cada
  // 4 minutos para a resposta no WhatsApp não demorar.
  const buscando = {};
  function atualizarMes(ym) {
    if (!buscando[ym]) buscando[ym] = buscarMes(ym).finally(() => { buscando[ym] = null; });
    return buscando[ym];
  }
  async function buscarMes(ym) {
    const hoje = hojeSP();
    const atual = ym === hoje.slice(0, 7);
    const [a, m] = ym.split('-').map(Number);
    const ult = ym + '-' + String(new Date(a, m, 0).getDate()).padStart(2, '0');
    const fim = atual ? hoje : ult;
    const t = tokensGC();
    if (!t.at || !t.st) throw new Error('Tokens do Gestão Click não configurados no servidor');
    const vendas = await fetchTodasVendas({ data_inicio: ym + '-01', data_fim: fim, tipo: 'vendas_balcao', loja_id: t.loja }, { at: t.at, st: t.st });
    cacheMes[ym] = { ts: Date.now(), dia: hoje, vendas };
    return vendas;
  }
  function dadosAtualizadosAs() {
    const c = cacheMes[hojeSP().slice(0, 7)];
    return c ? new Date(c.ts).toLocaleTimeString('pt-BR', { timeZone: TZ, hour: '2-digit', minute: '2-digit' }) : undefined;
  }
  if (cfgAssist().url) {
    setTimeout(() => atualizarMes(hojeSP().slice(0, 7)).catch(e => log('erro', 'pré-carga: ' + e.message)), 20000);
    setInterval(() => atualizarMes(hojeSP().slice(0, 7)).catch(e => log('erro', 'atualização: ' + e.message)), 4 * 60 * 1000);
  }
  function mesesEntre(ini, fim) {
    const out = [];
    let [a, m] = ini.slice(0, 7).split('-').map(Number);
    const [af, mf] = fim.slice(0, 7).split('-').map(Number);
    while (a < af || (a === af && m <= mf)) { out.push(a + '-' + String(m).padStart(2, '0')); m++; if (m > 12) { m = 1; a++; } }
    return out;
  }
  async function vendasPeriodo(ini, fim) {
    const hoje = hojeSP();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(ini || '') || !/^\d{4}-\d{2}-\d{2}$/.test(fim || '')) throw new Error('Datas devem estar no formato AAAA-MM-DD');
    if (fim > hoje) fim = hoje;
    if (ini > fim) throw new Error('Data inicial depois da final');
    const meses = mesesEntre(ini, fim);
    if (meses.length > 6) throw new Error('Período grande demais: consulte no máximo 6 meses por vez');
    const listas = [];
    for (const ym of meses) listas.push(await vendasDoMes(ym));
    return [].concat(...listas).filter(v => { const d = (v.data || '').slice(0, 10); return d >= ini && d <= fim; });
  }

  const nomeVend = v => (v.nome_vendedor || '').trim() || 'Sem vendedor';
  const formasPag = v => (v.pagamentos || []).map(p => { const pg = p.pagamento || p; return { forma: (pg.nome_forma_pagamento || '?').trim(), valor: parseFloat(pg.valor || 0) }; });
  const itensVenda = v => (v.produtos || []).reduce((s, p) => s + parseFloat((p.produto || p).quantidade || 0), 0);
  const normal = s => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().trim();
  const VALES = ['VALE MERCADORIA CLIENTE', 'VALE MERCADORIA'];
  const bate = (nome, filtro) => !filtro || normal(nome).includes(normal(filtro));

  // ── Ferramentas que a IA pode usar ──
  async function resumoVendas({ data_inicio, data_fim, vendedora }) {
    const todas = await vendasPeriodo(data_inicio, data_fim);
    const usuarios = loadConfig().usuarios || [];
    const validas = ativasMeta(todas).filter(v => bate(nomeVend(v), vendedora));
    const total = validas.reduce((s, v) => s + valVenda(v), 0);
    const porVend = {}, porForma = {}, porDia = {};
    validas.forEach(v => {
      const n = nomeVend(v), val = valVenda(v), d = (v.data || '').slice(0, 10);
      if (!porVend[n]) porVend[n] = { total: 0, vendas: 0, itens: 0 };
      porVend[n].total += val; porVend[n].vendas++; porVend[n].itens += itensVenda(v);
      porDia[d] = (porDia[d] || 0) + val;
      formasPag(v).forEach(f => { const k = VALES.includes(normal(f.forma)) ? 'não conta: ' + f.forma : f.forma; porForma[k] = (porForma[k] || 0) + f.valor; });
    });
    const canceladas = todas.filter(v => (v.nome_situacao || '').toLowerCase().includes('cancelad')).length;
    const valesMichel = ativas(todas).filter(v => normal(nomeVend(v)).includes('MICHEL')).reduce((s, v) => s + valVenda(v), 0);
    return {
      vendas_atualizadas_as: dadosAtualizadosAs(),
      periodo: { data_inicio, data_fim: data_fim > hojeSP() ? hojeSP() : data_fim },
      total_loja: rs(total), vendas: validas.length, ticket_medio: validas.length ? rs(total / validas.length) : 0,
      vendedoras: Object.entries(porVend).sort((a, b) => b[1].total - a[1].total).map(([nome, d]) => ({
        nome, total: rs(d.total), vendas: d.vendas, ticket_medio: rs(d.total / d.vendas), itens_por_venda: rs(d.itens / d.vendas),
        administrativa: ehAdministrativo(nome, usuarios) || undefined,
      })),
      formas_pagamento: Object.fromEntries(Object.entries(porForma).sort((a, b) => b[1] - a[1]).map(([k, v]) => [k, rs(v)])),
      por_dia: Object.keys(porDia).length <= 62 ? Object.fromEntries(Object.entries(porDia).sort().map(([k, v]) => [k, rs(v)])) : undefined,
      fora_da_conta: { vendas_canceladas: canceladas, vales_michel_valor: rs(valesMichel) },
    };
  }

  async function situacaoMetas({ mes }) {
    const hoje = hojeSP();
    const ym = /^\d{4}-\d{2}$/.test(mes || '') ? mes : hoje.slice(0, 7);
    const config = loadConfig();
    const usuarios = config.usuarios || [];
    const bruto = (config.meses || {})[ym];
    if (!bruto) return { mes: ym, erro: 'Não há meta configurada no painel para ' + ym };
    const cfg = normalizarCfgMes(bruto);
    const [a, m] = ym.split('-').map(Number);
    const ultimo = ym + '-' + String(new Date(a, m, 0).getDate()).padStart(2, '0');
    const fim = ultimo < hoje ? ultimo : hoje;
    const vendas = ativasMeta(await vendasPeriodo(ym + '-01', fim));
    const vendido = vendas.reduce((s, v) => s + valVenda(v), 0);
    const vendidoHoje = vendas.filter(v => (v.data || '').slice(0, 10) === hoje).reduce((s, v) => s + valVenda(v), 0);
    const mesAtual = ym === hoje.slice(0, 7);
    const diasRest = mesAtual ? diasUteisRestantes(a, m, cfg.feriados || [], hoje) : 0;
    const diasMes = diasUteisRestantes(a, m, cfg.feriados || [], ym + '-01');
    const nivel = (alvo, feito, dr) => alvo > 0 ? { meta: rs(alvo), pct: Math.round(feito / alvo * 100), falta: rs(Math.max(alvo - feito, 0)), por_dia_ate_o_fim: dr > 0 ? rs(Math.max(alvo - feito, 0) / dr) : undefined } : undefined;
    const porNome = {};
    vendas.forEach(v => { const n = normal(nomeVend(v)); porNome[n] = (porNome[n] || 0) + valVenda(v); });
    const nomesNaMeta = new Set();
    const vendedoras = Object.entries(cfg.individuais || {}).map(([id, ind]) => {
      const u = usuarios.find(x => String(x.id) === String(id));
      const nome = (u && (u.gcNome || u.nome)) || ('usuário ' + id);
      nomesNaMeta.add(normal(nome));
      const feito = porNome[normal(nome)] || 0;
      const dr = mesAtual ? diasUteisRestantes(a, m, cfg.feriados || [], ind.dataInicio && ind.dataInicio > hoje ? ind.dataInicio : hoje) : 0;
      return { nome, vendido: rs(feito), inicio_no_mes: ind.dataInicio || undefined, bronze: nivel(+ind.bronze || 0, feito, dr), prata: nivel(+ind.prata || 0, feito, dr), ouro: nivel(+ind.ouro || 0, feito, dr) };
    }).sort((x, y) => y.vendido - x.vendido);
    const outros = Object.entries(porNome).filter(([n]) => !nomesNaMeta.has(n)).map(([n, v]) => ({ nome: n, vendido: rs(v), administrativa: ehAdministrativo(n, usuarios) || undefined }));
    return {
      mes: ym, mes_em_andamento: mesAtual, hoje, vendas_atualizadas_as: mesAtual ? dadosAtualizadosAs() : undefined,
      loja: { vendido: rs(vendido), vendido_hoje: mesAtual ? rs(vendidoHoje) : undefined, bronze: nivel(+cfg.bronze || 0, vendido, diasRest), prata: nivel(+cfg.prata || 0, vendido, diasRest), ouro: nivel(+cfg.ouro || 0, vendido, diasRest) },
      dias_uteis_do_mes: diasMes, dias_uteis_restantes_incluindo_hoje: mesAtual ? diasRest : 0,
      numero_vendedoras: cfg.numVend, vendedoras_na_meta: vendedoras, vendas_fora_da_meta_individual: outros,
    };
  }

  async function listarVendas({ data_inicio, data_fim, vendedora, cliente, numero, incluir_nao_contadas }) {
    const todas = await vendasPeriodo(data_inicio, data_fim);
    const contadas = new Set(ativasMeta(todas));
    let lista = (incluir_nao_contadas ? todas : [...contadas]).filter(v =>
      bate(nomeVend(v), vendedora) && bate(v.nome_cliente, cliente) && (!numero || String(v.codigo) === String(numero)));
    const total = lista.length;
    lista = lista.sort((x, y) => String(y.data + (y.hora || '')).localeCompare(String(x.data + (x.hora || '')))).slice(0, 60);
    return {
      encontradas: total, mostrando: lista.length,
      vendas: lista.map(v => ({
        numero: v.codigo, data: (v.data || '').slice(0, 10), hora: v.hora || undefined, vendedora: nomeVend(v), cliente: v.nome_cliente || undefined,
        valor_painel: rs(valVenda(v)), valor_gc: rs(parseFloat(v.valor_total || 0)), situacao: v.nome_situacao,
        conta_no_painel: contadas.has(v), pagamentos: formasPag(v).map(f => f.forma + ' ' + rs(f.valor)).join(' + ') || undefined,
        itens: (v.produtos || []).map(p => { const pr = p.produto || p; return (pr.quantidade || 1) + 'x ' + (pr.nome_produto || '?'); }).join('; ').slice(0, 300),
      })),
    };
  }

  async function produtosMaisVendidos({ data_inicio, data_fim, vendedora, limite }) {
    const vendas = ativasMeta(await vendasPeriodo(data_inicio, data_fim)).filter(v => bate(nomeVend(v), vendedora));
    const agr = {};
    vendas.forEach(v => (v.produtos || []).forEach(p => {
      const pr = p.produto || p; const n = (pr.nome_produto || '?').trim();
      if (!agr[n]) agr[n] = { qtd: 0, valor: 0 };
      agr[n].qtd += parseFloat(pr.quantidade || 0); agr[n].valor += parseFloat(pr.valor_total || 0);
    }));
    const lim = Math.min(Math.max(parseInt(limite) || 15, 1), 50);
    const ord = Object.entries(agr).sort((a, b) => b[1].valor - a[1].valor);
    return { produtos_diferentes: ord.length, top: ord.slice(0, lim).map(([nome, d]) => ({ nome, quantidade: d.qtd, valor: rs(d.valor) })) };
  }

  const datas = { data_inicio: { type: 'string', description: 'AAAA-MM-DD' }, data_fim: { type: 'string', description: 'AAAA-MM-DD (inclusive)' } };
  const TOOLS = [
    { name: 'resumo_vendas', description: 'Faturamento da loja num período: total, nº de vendas, ticket médio, ranking por vendedora, formas de pagamento e total por dia. Use para "quanto vendemos", "como foi a semana", comparações entre períodos (chame uma vez por período).', input_schema: { type: 'object', properties: { ...datas, vendedora: { type: 'string', description: 'Opcional: parte do nome da vendedora para filtrar' } }, required: ['data_inicio', 'data_fim'] } },
    { name: 'situacao_metas', description: 'Metas do mês (Bronze/Prata/Ouro) da loja e de cada vendedora: vendido, %, quanto falta e quanto precisa vender por dia até o fim do mês.', input_schema: { type: 'object', properties: { mes: { type: 'string', description: 'AAAA-MM; vazio = mês atual' } } } },
    { name: 'listar_vendas', description: 'Lista vendas uma a uma (nº, data, hora, vendedora, cliente, valor, pagamentos, itens). Use para conferir vendas, achar uma venda pelo número ou ver as vendas de uma vendedora/cliente. Mostra no máximo 60.', input_schema: { type: 'object', properties: { ...datas, vendedora: { type: 'string' }, cliente: { type: 'string' }, numero: { type: 'string', description: 'Número da venda no Gestão Click' }, incluir_nao_contadas: { type: 'boolean', description: 'true para incluir canceladas, em aberto e vales do Michel' } }, required: ['data_inicio', 'data_fim'] } },
    { name: 'produtos_mais_vendidos', description: 'Produtos mais vendidos no período, por valor.', input_schema: { type: 'object', properties: { ...datas, vendedora: { type: 'string' }, limite: { type: 'integer', description: 'Quantos mostrar (padrão 15, máx. 50)' } }, required: ['data_inicio', 'data_fim'] } },
  ];
  const EXEC = { resumo_vendas: resumoVendas, situacao_metas: situacaoMetas, listar_vendas: listarVendas, produtos_mais_vendidos: produtosMaisVendidos };

  const SISTEMA = `Você é o assistente pessoal do Michel, dono da Amora Fashion (loja física de moda feminina na Rua da Alfândega 187, Rio de Janeiro). Ele conversa com você pelo WhatsApp.

Responda sempre em português do Brasil, curto e direto, no formato do WhatsApp: *negrito* com um asterisco, listas com "•", sem tabelas e sem markdown de títulos. Valores em reais no formato R$ 1.234,56.

Para qualquer número de vendas, metas ou vendedoras, consulte as ferramentas: nunca invente valores. Se uma ferramenta falhar, diga isso em uma frase.

Regras do painel (já aplicadas nas ferramentas; explique se ele perguntar):
• Vales de mercadoria e as vendas no nome do MICHEL (vales para as vendedoras) não entram no faturamento.
• Vendas canceladas, rascunho e "em aberto" não contam.
• "Gerente am 3" é venda administrativa: soma no total da loja e vale para a meta da loja, mas não é vendedora, não tem meta e não entra em ranking.
• As vendedoras do mês são as que têm meta individual preenchida no painel.
• A loja não abre aos domingos; "dias úteis" já desconta domingos e feriados configurados.

"Hoje", "ontem", "essa semana" e "esse mês" são sempre pela data de São Paulo informada abaixo. A semana começa na segunda-feira.`;

  // ── Conversa com a IA (histórico por número, só acrescenta, expira após 2h parado) ──
  const conversas = {};
  let cliente = null;
  function clienteIA() {
    if (!cliente && Anthropic && process.env.ANTHROPIC_API_KEY) cliente = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
    return cliente;
  }

  async function responder(chave, texto) {
    const ia = clienteIA();
    if (!ia) return 'O assistente ainda não está configurado (falta a chave da IA no servidor).';
    let conv = conversas[chave];
    const tamanho = c => JSON.stringify(c.msgs).length;
    if (!conv || Date.now() - conv.ts > 2 * 60 * 60 * 1000 || tamanho(conv) > 200000 || /^\s*(nova conversa|novo assunto|reset)\s*$/i.test(texto)) {
      conv = conversas[chave] = { ts: Date.now(), msgs: [] };
    }
    conv.ts = Date.now();
    conv.msgs.push({ role: 'user', content: '[' + agoraSP() + ' — hoje é ' + hojeSP() + ']\n' + texto });
    for (let volta = 0; volta < 8; volta++) {
      const resp = await ia.beta.messages.create({
        model: MODELO, max_tokens: 16000,
        betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default',
        output_config: { effort: 'medium' },
        system: [{ type: 'text', text: SISTEMA, cache_control: { type: 'ephemeral' } }],
        tools: TOOLS, messages: conv.msgs,
      });
      conv.msgs.push({ role: 'assistant', content: resp.content });
      if (resp.stop_reason === 'tool_use') {
        const resultados = [];
        for (const b of resp.content) {
          if (b.type !== 'tool_use') continue;
          try {
            const fn = EXEC[b.name];
            if (!fn) throw new Error('ferramenta desconhecida');
            log('ferramenta', b.name + ' ' + JSON.stringify(b.input));
            resultados.push({ type: 'tool_result', tool_use_id: b.id, content: JSON.stringify(await fn(b.input || {})) });
          } catch (e) {
            resultados.push({ type: 'tool_result', tool_use_id: b.id, content: 'Erro: ' + e.message, is_error: true });
          }
        }
        conv.msgs.push({ role: 'user', content: resultados });
        continue;
      }
      if (resp.stop_reason === 'refusal') return 'Não consegui responder essa pergunta. Pode reformular?';
      const txt = resp.content.filter(b => b.type === 'text').map(b => b.text).join('\n').trim();
      return txt || 'Não consegui montar a resposta. Pode perguntar de novo?';
    }
    conversas[chave] = null; // loop longo demais: recomeça na próxima
    return 'A consulta ficou longa demais. Pode perguntar de um jeito mais específico?';
  }

  // ── Envio pela instância do assistente ──
  function enviar(numero, texto) {
    const { url, token } = cfgAssist();
    const base = new URL(url.startsWith('http') ? url : 'https://' + url);
    const alvo = new URL('/send/text', base);
    const body = JSON.stringify({ number: String(numero).replace(/\D/g, ''), text: texto });
    const mod = alvo.protocol === 'http:' ? http : https;
    return new Promise((resolve, reject) => {
      const req = mod.request(alvo, { method: 'POST', timeout: 30000, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), token } }, res => {
        let d = ''; res.on('data', c => d += c); res.on('end', () => resolve({ status: res.statusCode, body: d.slice(0, 200) }));
      });
      req.on('timeout', () => req.destroy(new Error('tempo esgotado no envio')));
      req.on('error', reject); req.write(body); req.end();
    });
  }

  // ── Áudio: transcrição (OpenAI, chave OPENAI_API_KEY no Railway) ──
  // 1º pede para a própria UaZAPI baixar e transcrever; se ela não devolver o texto,
  // baixa o áudio pelo link e manda direto para a OpenAI.
  async function transcrever(msg) {
    const chave = (process.env.OPENAI_API_KEY || '').trim();
    if (!chave) throw new Error('sem chave');
    const { url, token } = cfgAssist();
    const base = new URL(url.startsWith('http') ? url : 'https://' + url);
    let link = '', ultimo = '';
    for (const id of [...new Set([msg.id, msg.idCompleto].filter(Boolean))]) {
      try {
        const r = await fetch(new URL('/message/download', base), {
          method: 'POST', headers: { 'Content-Type': 'application/json', token },
          body: JSON.stringify({ id, transcribe: true, openai_apikey: chave, return_link: true, generate_mp3: true }),
          signal: AbortSignal.timeout(90000),
        });
        const j = await r.json().catch(() => ({}));
        const t = j.transcription || j.transcricao || j.text;
        if (typeof t === 'string' && t.trim()) return t.trim();
        link = link || j.fileURL || j.fileUrl || j.url || '';
        ultimo = 'download ' + r.status + ' ' + JSON.stringify(j).slice(0, 120);
      } catch (e) { ultimo = e.message; }
    }
    if (!link) throw new Error('não consegui baixar o áudio (' + ultimo + ')');
    const audio = await fetch(link, { signal: AbortSignal.timeout(60000) });
    if (!audio.ok) throw new Error('baixar áudio: ' + audio.status);
    const bytes = Buffer.from(await audio.arrayBuffer());
    const mp3 = /mp3|mpeg/i.test(audio.headers.get('content-type') || '') || /\.mp3/i.test(link);
    const form = new FormData();
    form.append('file', new Blob([bytes]), mp3 ? 'audio.mp3' : 'audio.ogg');
    form.append('model', process.env.ASSIST_TRANSCRICAO_MODELO || 'gpt-4o-mini-transcribe');
    form.append('language', 'pt');
    const r = await fetch('https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST', headers: { Authorization: 'Bearer ' + chave }, body: form, signal: AbortSignal.timeout(90000),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.text) throw new Error('OpenAI ' + r.status + ': ' + (j.error?.message || '').slice(0, 120));
    return j.text.trim();
  }

  // ── Recebimento (webhook da UaZAPI) ──
  const vistos = new Set();
  const filas = {};
  function lerMensagem(body) {
    const b = body || {};
    const m = (b.message && (b.message.chatid || b.message.sender)) ? b.message
      : (b.data && b.data.key) ? b.data
      : (b.message || b.data || b);
    const chat = String(m.chatid || m.sender || m.from || m.key?.remoteJid || '');
    let texto = m.text || m.content?.text || (typeof m.content === 'string' ? m.content : '') || m.body || m.conversation || m.message?.conversation || m.message?.extendedTextMessage?.text || '';
    return {
      id: m.messageid || m.id || m.key?.id || '',
      idCompleto: String(m.id || ''),
      audio: /audio|ptt|voice/i.test(String(m.messageType || '') + ' ' + String(m.mediaType || '') + ' ' + String(m.type || '')) || !!m.message?.audioMessage,
      chat, texto: String(texto || '').trim(),
      tipo: String(m.messageType || m.type || ''),
      deMim: !!(m.fromMe || m.key?.fromMe), pelaApi: !!m.wasSentByApi,
      grupo: !!(m.isGroup || chat.includes('@g.us')),
      evento: String(body?.EventType || body?.event || body?.type || ''),
    };
  }

  app.post(CAMINHO, (req, res) => {
    res.json({ ok: true });
    const msg = lerMensagem(req.body);
    if (msg.evento && !/message/i.test(msg.evento)) return;
    if (msg.deMim || msg.pelaApi || msg.grupo || !msg.chat) return;
    if (msg.id) { if (vistos.has(msg.id)) return; vistos.add(msg.id); if (vistos.size > 500) vistos.delete(vistos.values().next().value); }
    const chave = chaveFone(msg.chat);
    const { autorizados } = cfgAssist();
    if (!autorizados.includes(chave)) { log('ignorada', 'mensagem de número não autorizado (final ' + chave.slice(-4) + ')'); return; }
    filas[chave] = (filas[chave] || Promise.resolve()).then(async () => {
      if (!msg.texto && msg.audio) {
        try {
          msg.texto = await transcrever(msg);
          log('áudio', 'transcrito: ' + msg.texto);
        } catch (e) {
          log('erro', 'áudio: ' + e.message);
          const aviso = e.message === 'sem chave' ? 'Ainda não estou configurado para ouvir áudio. Por enquanto, me manda por texto? ✍️' : 'Não consegui ouvir esse áudio 😕 Pode mandar de novo ou escrever?';
          await enviar(msg.chat, aviso).catch(() => {}); return;
        }
        if (!msg.texto) { await enviar(msg.chat, 'O áudio veio sem fala que eu conseguisse entender. Pode repetir?').catch(() => {}); return; }
        msg.texto = '[mensagem de áudio, transcrita automaticamente: pode ter pequenos erros nos nomes] ' + msg.texto;
      }
      if (!msg.texto) { await enviar(msg.chat, 'Eu entendo texto e áudio. Esse tipo de mensagem eu ainda não consigo ler. ✍️').catch(() => {}); return; }
      log('pergunta', msg.texto);
      let pronto = false;
      const aviso = setTimeout(() => { if (!pronto) enviar(msg.chat, 'Consultando o sistema… ⏳').catch(() => {}); }, 8000);
      let resposta;
      try { resposta = await responder(chave, msg.texto); }
      catch (e) { log('erro', e.message); resposta = 'Tive um problema para consultar agora (' + e.message.slice(0, 120) + '). Tenta de novo em instantes?'; }
      pronto = true; clearTimeout(aviso);
      const r = await enviar(msg.chat, resposta).catch(e => ({ status: 0, body: e.message }));
      log('resposta', 'envio ' + r.status + ' — ' + resposta.slice(0, 120));
    }).catch(e => log('erro', e.message));
  });

  // Status (para o painel/conferência) e ativação do webhook na UaZAPI
  app.get('/whatsapp/assistente-status', (req, res) => {
    if (!authCheck(req, res)) return;
    const c = cfgAssist();
    res.json({ ok: true, instancia: !!c.url, token: !!c.token, autorizados: c.autorizados.length, ia: !!clienteIA(), modelo: MODELO, logs });
  });
  app.post('/whatsapp/assistente-ativar', async (req, res) => {
    if (!authCheck(req, res)) return;
    const { url, token } = cfgAssist();
    if (!url || !token) return res.status(400).json({ ok: false, erro: 'Configure ASSIST_UAZAPI_URL e ASSIST_UAZAPI_TOKEN no Railway' });
    const proto = req.headers['x-forwarded-proto'] || 'https';
    const destino = proto + '://' + req.headers.host + CAMINHO;
    const base = new URL(url.startsWith('http') ? url : 'https://' + url);
    const body = JSON.stringify({ enabled: true, url: destino, events: ['messages'], excludeMessages: ['wasSentByApi'] });
    const alvo = new URL('/webhook', base);
    const mod = alvo.protocol === 'http:' ? http : https;
    const r = mod.request(alvo, { method: 'POST', timeout: 20000, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), token } }, rr => {
      let d = ''; rr.on('data', c => d += c); rr.on('end', () => { log('webhook', 'ativação ' + rr.statusCode); res.json({ ok: rr.statusCode < 300, status: rr.statusCode, resposta: d.slice(0, 300) }); });
    });
    r.on('error', e => res.status(500).json({ ok: false, erro: e.message }));
    r.write(body); r.end();
  });

  return { responder, lerMensagem, chaveFone, CAMINHO, ferramentas: EXEC };
}

module.exports = { criarAssistente, chaveFone };
