const express = require('express');
const https = require('https');
const fs = require('fs');
const path = require('path');
const cron = require('node-cron');

const app = express();
const PORT = process.env.PORT || 3000;
// Usa volume persistente do Railway (/data) se existir; senão cai para /tmp (não sobrevive a deploys).
// IMPORTANTE: configure um Volume no Railway montado em /data para os dados nunca se perderem.
const CONFIG_DIR = fs.existsSync('/data') ? '/data' : '/tmp';
const CONFIG_FILE = path.join(CONFIG_DIR, 'amora_config.json');
if (CONFIG_DIR === '/tmp') {
  console.warn('⚠️ ATENÇÃO: Volume persistente /data não encontrado. Configurações serão perdidas a cada deploy! Configure um Volume no Railway montado em /data.');
}
const CONFIG_SECRET = process.env.CONFIG_SECRET || '7e043f3f7993257de9698541de1cb73969b3ae5eb46d0d4ccfe4e1499da4d1fa';

// ── MIDDLEWARES ───────────────────────────────────────────
app.use(express.json({ limit: '2mb' }));
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type, access-token, secret-access-token, x-config-secret');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

// ── CONFIG ────────────────────────────────────────────────
function loadConfig() {
  try {
    if (fs.existsSync(CONFIG_FILE)) return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  } catch (e) {}
  try {
    if (process.env.AMORA_CONFIG) return JSON.parse(process.env.AMORA_CONFIG);
  } catch (e) {}
  return { meses: {}, usuarios: [], wapp: {}, updatedAt: null };
}

function saveConfig(data) {
  try { fs.writeFileSync(CONFIG_FILE, JSON.stringify(data), 'utf8'); return true; } catch (e) { return false; }
}

function authCheck(req, res) {
  const secret = req.headers['x-config-secret'] || req.query.secret;
  if (secret !== CONFIG_SECRET) { res.status(401).json({ error: 'Não autorizado' }); return false; }
  return true;
}

//
// ── IA — ANÁLISE DIÁRIA ──────────────────────────────────────
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
let relatorioIA = null;
let iaStatus = { rodando:false, erro:null, inicio:null, fim:null };

// Nº de vendedoras do mês = quantas têm a meta individual PREENCHIDA (valor ou data).
// Vendedora com o quadro em branco não conta. Se nenhuma foi preenchida, usa o número digitado.
function vendedoraPreenchida(ind) {
  return !!ind && (Number(ind.bronze) > 0 || Number(ind.prata) > 0 || Number(ind.ouro) > 0 || !!ind.dataInicio);
}
function normalizarCfgMes(cfg) {
  const c = { ...(cfg || {}) };
  const ind = {};
  Object.entries(c.individuais || {}).forEach(([id, v]) => { if (vendedoraPreenchida(v)) ind[id] = v; });
  c.individuais = ind;
  const n = Object.keys(ind).length;
  if (n > 0) c.numVend = n;
  return c;
}
// Venda administrativa: feita no usuário da gerente/admin (ex.: "Gerente am 3").
// Conta no total da LOJA, mas não é vendedora: não entra em ranking nem em meta individual.
function ehAdministrativo(nome, usuarios) {
  const n = String(nome || '').trim().toUpperCase();
  if (!n) return false;
  if (n.includes('GERENTE')) return true;
  return (usuarios || []).some(u => (u.role === 'gerente' || u.role === 'admin') && String(u.gcNome || '').trim().toUpperCase() === n);
}

async function gerarAnaliseIA(dados) {
  const { vendas, cfg, dr } = dados;
  const nv = Math.max(cfg.numVend || 4, 1);
  const hoje = new Date();
  const ontem = getUltimoDiaUtil(hoje);
  const ontemStr = fmtDate(ontem);
  const agrMes = {}, agrOntem = {};
  ativasMeta(vendas).forEach(v => {
    const n = v.nome_vendedor || 'Sem vendedor';
    const val = valVenda(v);
    const prods = (v.produtos||[]).length || 1;
    if (!agrMes[n]) agrMes[n] = { total:0, qtd:0, prods:0 };
    agrMes[n].total += val; agrMes[n].qtd++; agrMes[n].prods += prods;
    if ((v.data||'').substring(0,10) === ontemStr) {
      if (!agrOntem[n]) agrOntem[n] = { total:0, qtd:0, prods:0 };
      agrOntem[n].total += val; agrOntem[n].qtd++; agrOntem[n].prods += prods;
    }
  });
  const fatMes = Object.values(agrMes).reduce((s,v)=>s+v.total,0);
  const fatOntem = Object.values(agrOntem).reduce((s,v)=>s+v.total,0);
  const faltaBronze = Math.max((cfg.bronze||0) - fatMes, 0);
  const metaDia = dr > 0 ? faltaBronze / dr : 0;
  const rankMes = Object.entries(agrMes).sort((a,b)=>b[1].total-a[1].total).slice(0,6);
  const resumoVend = rankMes.map(([nome, d], i) => {
    const ticket = d.qtd > 0 ? Math.round(d.total/d.qtd) : 0;
    const itens = d.qtd > 0 ? (d.prods/d.qtd).toFixed(1) : 0;
    const ov = agrOntem[nome] || { total:0, qtd:0 };
    if (ehAdministrativo(nome, (loadConfig().usuarios || []))) {
      return '- '+nome+' (VENDA ADMINISTRATIVA da loja, nao e vendedora, nao avaliar): Mes R$'+Math.round(d.total)+' | Ontem R$'+Math.round(ov.total);
    }
    const pct = cfg.bronze > 0 ? Math.round(d.total/(cfg.bronze/nv)*100) : 0;
    return (i+1)+'. '+nome+': Mes R$'+Math.round(d.total)+' ('+pct+'%) | Ontem R$'+Math.round(ov.total)+'('+ov.qtd+' vendas) | Ticket R$'+ticket+' | '+itens+' itens/venda';
  }).join('\n');

  const dataHoje = hoje.toLocaleDateString('pt-BR',{weekday:'long',day:'2-digit',month:'long'});
  const prompt = 'Voce e consultora especialista em varejo de moda feminina da Amora Fashion (Rio de Janeiro).\n\nDADOS ('+dataHoje+'):\nMes: R$'+Math.round(fatMes)+' | Bronze: R$'+(cfg.bronze||0)+' | Falta: R$'+Math.round(faltaBronze)+'\nPrata: R$'+(cfg.prata||0)+' | Ouro: R$'+(cfg.ouro||0)+' | Dias: '+dr+' | Meta/dia: R$'+Math.round(metaDia)+'\nOntem: R$'+Math.round(fatOntem)+' | '+(fatOntem>=metaDia?'META BATIDA':'R$'+Math.round(metaDia-fatOntem)+' abaixo')+'\n\nVENDEDORAS:\n'+resumoVend+'\n\nFaca analise diaria em portugues. Inclua:\n1. RESUMO ONTEM - destaques, quem ficou abaixo\n2. SITUACAO DO MES - progresso, projecao\n3. ANALISE VENDEDORAS - ticket, itens, comportamento\n4. ACOES PARA HOJE - direcionamentos praticos\n5. ALERTA/OPORTUNIDADE - destaque especial\nUse emojis, seja direto. Max 400 palavras.';

  if (!ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY nao configurada no Railway (Variables).');
  const modelos = [process.env.IA_MODEL, 'claude-sonnet-5-5', 'claude-sonnet-4-6', 'claude-haiku-4-5-20251001'].filter(Boolean);
  let ultimoErro = null;
  for (const model of modelos) {
    try { return await chamarClaude(model, prompt); }
    catch (e) {
      ultimoErro = e;
      console.error('IA: falha com modelo '+model+': '+e.message);
      if (!/model|not_found|404|overloaded|529/i.test(e.message)) break; // erro de chave/credito: tentar outro modelo nao adianta
    }
  }
  throw ultimoErro;
}

function chamarClaude(model, prompt) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({model, max_tokens:1024, messages:[{role:'user',content:prompt}]});
    const opts = {hostname:'api.anthropic.com',path:'/v1/messages',method:'POST',timeout:60000,headers:{'Content-Type':'application/json','x-api-key':ANTHROPIC_API_KEY,'anthropic-version':'2023-06-01','Content-Length':Buffer.byteLength(body)}};
    const req = https.request(opts,(res)=>{let d='';res.on('data',c=>d+=c);res.on('end',()=>{
      try{
        const r=JSON.parse(d);
        if(r.content?.[0]?.text) return resolve(r.content[0].text);
        const msg = r.error?.message || d.substring(0,200);
        reject(new Error('API '+res.statusCode+' ('+model+'): '+msg));
      }catch(e){reject(new Error('Resposta invalida da API ('+res.statusCode+'): '+d.substring(0,120)));}
    });});
    req.on('timeout',()=>req.destroy(new Error('Tempo esgotado ao chamar a API da Anthropic')));
    req.on('error',reject);req.write(body);req.end();
  });
}

async function executarAnaliseDiaria() {
  if (iaStatus.rodando && Date.now()-iaStatus.inicio < 120000) return;
  iaStatus = { rodando:true, erro:null, inicio:Date.now(), fim:null };
  console.log('Iniciando analise IA...');
  const config = loadConfig();
  const hoje = new Date();
  const mesIni = hoje.getFullYear()+'-'+String(hoje.getMonth()+1).padStart(2,'0')+'-01';
  const gcAt = config.wapp?.gcAt||process.env.GC_ACCESS_TOKEN;
  const gcSt = config.wapp?.gcSt||process.env.GC_SECRET_TOKEN;
  const lojaId = config.wapp?.lojaId||'364514';
  const mesKey = hoje.getFullYear()+'-'+String(hoje.getMonth()+1).padStart(2,'0');
  const cfg = normalizarCfgMes((config.meses||{})[mesKey]||{bronze:0,prata:0,ouro:0,numVend:4,feriados:[]});
  const dr = diasUteisRestantes(hoje.getFullYear(),hoje.getMonth()+1,cfg.feriados||[]);
  if(!gcAt||!gcSt){console.log('IA: tokens GC ausentes');iaStatus={rodando:false,erro:'Tokens do Gestao Click ausentes no servidor (configure em Configuracoes ou nas Variables do Railway).',inicio:iaStatus.inicio,fim:Date.now()};return;}
  try {
    const vendas = await fetchTodasVendas({data_inicio:mesIni,data_fim:fmtDate(hoje),tipo:'vendas_balcao',loja_id:lojaId},{at:gcAt,st:gcSt});
    console.log('IA: '+vendas.length+' vendas');
    const texto = await gerarAnaliseIA({vendas,cfg,dr});
    relatorioIA = {texto,geradoEm:new Date().toISOString(),dia:fmtDate(hoje)};
    const cur = loadConfig(); cur.relatorioIA = relatorioIA; saveConfig(cur);
    iaStatus = { rodando:false, erro:null, inicio:iaStatus.inicio, fim:Date.now() };
    console.log('Analise IA concluida');
  } catch(e) { console.error('Erro IA:',e.message); iaStatus = { rodando:false, erro:e.message, inicio:iaStatus.inicio, fim:Date.now() }; }
}


// ── FRASES MOTIVACIONAIS ──────────────────────────────────
const FRASES = [
  "Acredite no seu potencial — você é capaz de muito mais do que imagina! 🌟",
  "Cada cliente que você atende com amor é uma semente plantada para o sucesso! 🌱",
  "O sucesso não é um acidente. É trabalho duro, persistência e amor pelo que faz! 💪",
  "Você tem o poder de transformar o dia de alguém com seu sorriso e dedicação! ✨",
  "Cada 'não' te aproxima de um 'sim'. Continue persistindo, você vai conseguir! 🎯",
  "Grandes conquistas começam com pequenos passos. Cada venda conta! 👣",
  "Você foi feita para brilhar! Mostre o seu melhor hoje! 💎",
  "A confiança é a sua maior ferramenta de venda. Confie em si mesma! 🦋",
  "Hoje é um novo dia cheio de oportunidades. Aproveite cada uma delas! 🌅",
  "Sua dedicação inspira toda a equipe. Continue sendo incrível! 🏆",
  "O limite é a sua mente. E a sua mente não tem limites! 🚀",
  "Cada cliente satisfeito é uma prova do seu talento. Continue assim! 💫",
  "Você não está apenas vendendo roupas, está ajudando pessoas a se sentirem bem! 👗",
  "A persistência é o segredo dos que vencem. Não desista nunca! 🌊",
  "Seja a melhor versão de você mesma hoje. O sucesso te espera! ⭐",
  "O seu esforço de hoje é o seu resultado de amanhã. Vai com tudo! 🔥",
  "Acredite, sorria e conquiste! Você tem tudo para ser campeã! 🏅",
  "Uma atitude positiva pode transformar qualquer situação. Sorria e venda! 😊",
  "Você é mais forte do que os seus desafios. Enfrente o dia com coragem! 💪",
  "Sucesso é a soma de pequenos esforços repetidos dia após dia. Você está no caminho! 📈",
  "Sua energia e entusiasmo são contagiantes. Espalhe isso hoje! ✨",
  "Não espere a motivação chegar — você já tem tudo dentro de si! 💡",
  "Cada dia é uma nova chance de superar a si mesma. Use bem! 🎯",
  "O seu sorriso é o melhor produto que você pode oferecer! 😃",
  "Pessoas determinadas criam o próprio sucesso. Seja essa pessoa! 🌟",
  "Você tem talento, garra e determinação. Hoje vai ser um dia incrível! 🦋",
  "A sua dedicação à Amora Fashion é o que nos faz crescer juntas! 💜",
  "Mire alto, trabalhe forte e colha os resultados. Você merece! 🏆",
  "Cada venda é uma vitória. Celebre cada conquista, grande ou pequena! 🎉",
  "Você é a força da Amora Fashion. Continue brilhando! ✨",
  "Hoje é dia de superar suas metas e mostrar de que você é capaz! 🚀",
];

function getFraseHoje() {
  const dia = new Date().getDate();
  return FRASES[(dia - 1) % FRASES.length];
}

// ── HELPERS HTTP ──────────────────────────────────────────
function httpPost(hostname, path, data, headers = {}) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(data);
    const options = {
      hostname, path, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), ...headers }
    };
    const req = https.request(options, (res) => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { resolve(d); } });
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

function httpGet(hostname, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const options = { hostname, path, method: 'GET', headers };
    const req = https.request(options, (res) => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { resolve(d); } });
    });
    req.on('error', reject);
    req.end();
  });
}

// ── GESTÃO CLICK ──────────────────────────────────────────
// O GC aceita no máximo 30 consultas/segundo por token (o painel usa o mesmo token).
// Quando passa disso ele responde {code:429} — antes isso era lido como "fim das
// vendas" e a lista vinha cortada. Agora espera e tenta de novo.
async function fetchGC(endpoint, params, tokens) {
  const qs = new URLSearchParams(params).toString();
  const path = `/api/${endpoint}${qs ? '?' + qs : ''}`;
  let ultimo = '';
  for (let tent = 0; tent < 6; tent++) {
    if (tent) await new Promise(r => setTimeout(r, Math.min(1500 * tent, 6000)));
    let res;
    try {
      res = await httpGet('api.gestaoclick.com', path, {
        'access-token': tokens.at,
        'secret-access-token': tokens.st,
        'Content-Type': 'application/json'
      });
    } catch (e) { ultimo = e.message; continue; }
    if (res && typeof res === 'object' && res.code === 429) { ultimo = 'limite 429'; continue; }
    if (typeof res !== 'object' || res === null) { ultimo = 'resposta inválida'; continue; }
    return res;
  }
  throw new Error(`Gestão Click não respondeu (${endpoint}): ${ultimo}`);
}

async function fetchTodasVendas(params, tokens) {
  let todas = [], pagina = 1;
  const POR_PAGINA = 100; // GC limita 100 por página
  while (true) {
    const res = await fetchGC('vendas', { ...params, pagina, registros_por_pagina: POR_PAGINA }, tokens);
    const lista = Array.isArray(res?.data) ? res.data : (res?.registros || res?.vendas || []);
    if (!Array.isArray(lista) || !lista.length) break;
    todas = todas.concat(lista);
    console.log(`Página ${pagina}: ${lista.length} vendas (total: ${todas.length})`);
    if (lista.length < POR_PAGINA) break; // última página
    pagina++;
  }
  console.log(`fetchTodasVendas: total ${todas.length} vendas`);
  await corrigirVendedores(todas, tokens);
  return todas;
}

// O GC às vezes devolve vendas com "nome_vendedor" vazio e só o "vendedor_id"
// (ex.: vendas 54143 e 54128 de 04/11/2026). Sem o nome, elas ficavam fora da
// vendedora certa no WhatsApp e na análise de IA. Preenche o nome pelo código.
let cacheFuncionarios = { ts: 0, mapa: {} };
async function mapaFuncionarios(tokens) {
  if (Date.now() - cacheFuncionarios.ts < 6 * 60 * 60 * 1000 && Object.keys(cacheFuncionarios.mapa).length) {
    return cacheFuncionarios.mapa;
  }
  const mapa = {};
  try {
    const res = await fetchGC('funcionarios', { pagina: 1, registros_por_pagina: 100 }, tokens);
    (res?.data || []).forEach(f => { if (f && f.id != null && (f.nome || '').trim()) mapa[String(f.id)] = f.nome.trim(); });
    cacheFuncionarios = { ts: Date.now(), mapa };
  } catch (e) {
    console.error('Erro ao buscar funcionários do GC:', e.message);
  }
  return mapa;
}
async function corrigirVendedores(vendas, tokens) {
  const semNome = vendas.filter(v => !(v.nome_vendedor || '').trim() && v.vendedor_id);
  if (!semNome.length) return vendas;
  const mapa = { ...(await mapaFuncionarios(tokens)) };
  // reserva: nomes vistos em outras vendas da mesma pessoa
  vendas.forEach(v => {
    const id = v.vendedor_id != null ? String(v.vendedor_id) : '';
    if (id && (v.nome_vendedor || '').trim() && !mapa[id]) mapa[id] = v.nome_vendedor.trim();
  });
  let n = 0;
  semNome.forEach(v => { const nm = mapa[String(v.vendedor_id)]; if (nm) { v.nome_vendedor = nm; n++; } });
  console.log(`corrigirVendedores: ${n} de ${semNome.length} vendas sem nome de vendedor corrigidas`);
  return vendas;
}

// ── CÁLCULO DE METAS ──────────────────────────────────────
function fmtDate(d) {
  const dt = d || new Date();
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
}
// Retorna a data do "último dia de funcionamento" antes de hoje.
// Loja fecha aos domingos: se hoje é segunda, "ontem" pula domingo e usa sábado.
function getUltimoDiaUtil(baseDate) {
  const d = new Date(baseDate || new Date());
  d.setDate(d.getDate() - 1);
  if (d.getDay() === 0) d.setDate(d.getDate() - 1); // domingo -> volta pro sábado
  return d;
}


function diasUteisRestantes(ano, mes, feriados = [], dataRef = null) {
  const hoje = dataRef ? new Date(dataRef + 'T12:00:00') : new Date();
  const dh = hoje.getDate();
  const dim = new Date(ano, mes, 0).getDate();
  const refStr = dataRef || fmtDate(new Date());
  const ferSet = new Set(Array.isArray(feriados) ? feriados.filter(f => f >= refStr) : []);
  let rest = 0;
  for (let d = dh; d <= dim; d++) {
    const ds = `${ano}-${String(mes).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    if (new Date(ano, mes - 1, d).getDay() !== 0 && !ferSet.has(ds)) rest++;
  }
  return Math.max(rest, 1);
}
// Calcula dias restantes de uma vendedora com base na data de início (dinâmico) ou,
// em configs antigas, no número fixo de dias. Sem override, usa o padrão da loja.
function drIndividual(ind, ano, mes, feriados, drPadrao) {
  const hoje = fmtDate();
  if (ind?.dataInicio) {
    const refEfetiva = ind.dataInicio > hoje ? ind.dataInicio : hoje;
    return diasUteisRestantes(ano, mes, feriados || [], refEfetiva);
  }
  if (ind?.dias) return ind.dias;
  return drPadrao;
}


const FORMAS_PAGAMENTO_EXCLUIR = ['VALE MERCADORIA CLIENTE', 'VALE MERCADORIA'];
function valVenda(v) {
  const pags = v.pagamentos || [];
  if (pags.length > 0) {
    return pags.reduce((s, p) => {
      const pg = p.pagamento || p;
      const nomeForma = (pg.nome_forma_pagamento || '').toUpperCase().trim();
      if (FORMAS_PAGAMENTO_EXCLUIR.includes(nomeForma)) return s;
      return s + parseFloat(pg.valor || pg.valor_total || 0);
    }, 0);
  }
  if (parseInt(v.situacao_financeiro || 1) === 0) return 0;
  return parseFloat(v.valor_total || 0);
}

function ativas(lista) {
  return lista.filter(v => {
    const s = (v.nome_situacao || '').toLowerCase().trim();
    return !s.includes('cancelad') && !s.includes('rascunho') && s !== 'em aberto';
  });
}
// Vendas do "Michel" são VALES DE MERCADORIA para as vendedoras, não faturamento real.
// Para META (Bronze/Prata/Ouro) e mensagens de WhatsApp/IA, NÃO devem contar.
function ativasMeta(lista) {
  return ativas(lista).filter(v => !(v.nome_vendedor || '').toUpperCase().includes('MICHEL'));
}


function brl(v) { return (v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }); }

function calcMetaDiaVendedora(nome, vendas, metaMes, diasRestantes) {
  const hoje = fmtDate();
  // Ontem = dia anterior ao dia atual
  const ontemDate = getUltimoDiaUtil();
  const ontem = fmtDate(ontemDate);

  const vendaVend = ativasMeta(vendas).filter(v =>
    (v.nome_vendedor || '').toUpperCase() === nome.toUpperCase()
  );
  // Acumulado até ONTEM (exclusive hoje) - base do cálculo da meta
  const atOntem = vendaVend.filter(v => (v.data || '').substring(0, 10) < hoje);
  const vendidoAteOntem = atOntem.reduce((s, v) => s + valVenda(v), 0);
  // Só vendas DE ONTEM (para exibir na mensagem)
  const vendidoSoOntem = vendaVend
    .filter(v => (v.data || '').substring(0, 10) === ontem)
    .reduce((s, v) => s + valVenda(v), 0);
  const saldo = Math.max(metaMes - vendidoAteOntem, 0);
  const metaDia = diasRestantes > 0 ? saldo / diasRestantes : 0;
  // Vendas de hoje
  const vendidoHoje = vendaVend
    .filter(v => (v.data || '').substring(0, 10) === hoje)
    .reduce((s, v) => s + valVenda(v), 0);
  // Acumulado total
  const acumulado = vendaVend.reduce((s, v) => s + valVenda(v), 0);
  return { metaDia, vendidoHoje, vendidoAteOntem, vendidoSoOntem, acumulado, saldo, bateu: vendidoAteOntem >= metaMes };
}

// ── Z-API ─────────────────────────────────────────────────
async function enviarWhatsApp(wappConfig, phone, message) {
  // Usa variáveis de ambiente como fallback quando config não está disponível
  const baseUrlRaw = wappConfig.instanceUrl || wappConfig.instanceId || process.env.UAZAPI_URL || '';
  if (!baseUrlRaw || !phone) throw new Error('URL da instância UaZAPI não configurada (verifique Railway Variables: UAZAPI_URL)');
  const authToken = wappConfig.instanceToken || wappConfig.token || process.env.UAZAPI_TOKEN || '';
  if (!authToken) throw new Error('Token UaZAPI não configurado (verifique Railway Variables: UAZAPI_TOKEN)');
  const phoneNum = phone.replace(/\D/g, '');
  const baseUrl = baseUrlRaw.startsWith('http') ? baseUrlRaw : 'https://' + baseUrlRaw;
  // UaZAPI: POST /send/text, header token, body { phone, text }
  const url = new URL('/send/text', baseUrl);
  console.log(`UaZAPI: POST ${url.toString()} phone=${phoneNum}`);
  // UaZAPI usa 'number' e 'text' como campos obrigatórios
  return httpPostFull(url, { number: phoneNum, text: message }, { token: authToken });
}

function httpPostFull(url, data, headers = {}) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(data);
    const opts = {
      hostname: url.hostname,
      path: url.pathname,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), ...headers }
    };
    const req = https.request(opts, (res) => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { resolve({ raw: d, status: res.statusCode }); } });
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

// ── CONSTRUIR MENSAGENS ───────────────────────────────────
function buildMsgVendedora(user, metaDia, acumulado, vendidoOntem, metaBronze, metaPrata, metaOuro, diasRestantes, frase) {
  const hoje = new Date();
  const dataFormatada = hoje.toLocaleDateString('pt-BR', { weekday: 'long', day: '2-digit', month: 'long' });
  const pctBronze = metaBronze > 0 ? Math.min((acumulado / metaBronze * 100), 100).toFixed(0) : 0;
  const faltaBronze = Math.max(metaBronze - acumulado, 0);
  const faltaPrata  = metaPrata > 0 ? Math.max(metaPrata - acumulado, 0) : null;
  const faltaOuro   = metaOuro  > 0 ? Math.max(metaOuro  - acumulado, 0) : null;

  let metasLinhas = `🥉 Bronze: falta *${brl(faltaBronze)}*`;
  if (faltaPrata !== null) metasLinhas += `\n🥈 Prata:  falta *${brl(faltaPrata)}*`;
  if (faltaOuro  !== null) metasLinhas += `\n🥇 Ouro:   falta *${brl(faltaOuro)}*`;

  // Meta do dia por nível
  const metaDiaBronze = metaBronze > 0 && diasRestantes > 0 ? Math.max(metaBronze - acumulado, 0) / diasRestantes : 0;
  const metaDiaPrata  = metaPrata  > 0 && diasRestantes > 0 ? Math.max(metaPrata  - acumulado, 0) / diasRestantes : 0;
  const metaDiaOuro   = metaOuro   > 0 && diasRestantes > 0 ? Math.max(metaOuro   - acumulado, 0) / diasRestantes : 0;

  let metaDiaLinhas = `🥉 Bronze: *${brl(metaDiaBronze)}*/dia`;
  if (metaPrata  > 0) metaDiaLinhas += `
🥈 Prata:  *${brl(metaDiaPrata)}*/dia`;
  if (metaOuro   > 0) metaDiaLinhas += `
🥇 Ouro:   *${brl(metaDiaOuro)}*/dia`;

  // Verifica se bateu alguma meta DIÁRIA ontem (compara com metaDia de cada nível)
  // metaDia já calculado acima usa (metaMes - acumuladoAteOntem) / diasRestantes
  // Para parabéns, compara vendidoOntem com a meta diária de cada nível
  let parabens = '';
  if (vendidoOntem > 0) {
    if (metaOuro   > 0 && vendidoOntem >= metaDiaOuro)   parabens = '🏆 *PARABÉNS! Ontem você bateu a Meta OURO!* 🥇\n\n';
    else if (metaPrata  > 0 && vendidoOntem >= metaDiaPrata)  parabens = '🎉 *PARABÉNS! Ontem você bateu a Meta PRATA!* 🥈\n\n';
    else if (metaBronze > 0 && vendidoOntem >= metaDiaBronze) parabens = '👏 *PARABÉNS! Ontem você bateu a Meta BRONZE!* 🥉\n\n';
  }

  return `🌅 *Bom dia, ${user.nome.split(' ')[0]}!* ✨
${dataFormatada.charAt(0).toUpperCase() + dataFormatada.slice(1)}

${parabens}_"${frase}"_

━━━━━━━━━━━━━━━━━
🎯 *META DE HOJE*
${metaDiaLinhas}

📦 *ONTEM você vendeu:* ${brl(vendidoOntem)}

━━━━━━━━━━━━━━━━━
📊 *SEU MÊS — ${diasRestantes} dias úteis restantes*
Acumulado: *${brl(acumulado)}* (${pctBronze}% da Bronze)

${metasLinhas}

━━━━━━━━━━━━━━━━━
💜 *Amora Fashion acredita em você!*
Vai com tudo hoje! 🚀`;
}


function buildMsgGerente(user, vendas, cfg, diasRestantes, frase, usuarios) {
  const hoje = new Date();
  const dataFormatada = hoje.toLocaleDateString('pt-BR', { weekday: 'long', day: '2-digit', month: 'long' });
  const nv = Math.max(cfg.numVend || 4, 1);
  const hoje_g = fmtDate();
  const fatTotal = ativasMeta(vendas).reduce((s, v) => s + valVenda(v), 0);
  // Meta do dia usa vendido até ONTEM (igual ao painel)
  const fatAteOntem = ativasMeta(vendas)
    .filter(v => (v.data || '').substring(0, 10) < hoje_g)
    .reduce((s, v) => s + valVenda(v), 0);
  const pctBronze = cfg.bronze > 0 ? Math.min((fatTotal / cfg.bronze * 100), 100).toFixed(0) : 0;
  const faltaBronze = Math.max((cfg.bronze || 0) - fatAteOntem, 0);
  const metaDiaLoja = diasRestantes > 0 ? faltaBronze / diasRestantes : 0;

  // Ranking — exclui apenas usuários com role != vendedora (gerente, admin)
  const naoVendedoras = new Set(
    (usuarios || [])
      .filter(u => u.role !== 'vendedora' && u.gcNome)
      .map(u => u.gcNome.toUpperCase())
  );

  const agr = {};
  ativasMeta(vendas).forEach(v => {
    const n = (v.nome_vendedor || '').toUpperCase();
    if (!n || n === 'SEM VENDEDOR') return;
    // Exclui gerentes, admins e vendas administrativas ("Gerente am 3")
    if (naoVendedoras.has(n) || ehAdministrativo(n, usuarios)) return;
    if (!agr[n]) agr[n] = { total: 0, nomeOriginal: v.nome_vendedor || n };
    agr[n].total += valVenda(v);
  });
  let ranking = Object.entries(agr).sort((a, b) => b[1].total - a[1].total);
  // Se o mês usa o sistema de metas individuais, só mostra no ranking quem está configurada nele
  const usaSistemaIndividualRank = cfg.individuais && Object.keys(cfg.individuais).length > 0;
  if (usaSistemaIndividualRank) {
    ranking = ranking.filter(([nomeUpper]) => {
      const um = (usuarios || []).find(u => u.role === 'vendedora' && (u.gcNome || '').toUpperCase() === nomeUpper);
      return um && cfg.individuais[um.id];
    });
  }
  const emojis = ['🥇', '🥈', '🥉', '4️⃣', '5️⃣'];

  const metaVendBronze = (cfg.bronze || 0) / nv;
  const metaVendPrata  = (cfg.prata  || 0) / nv;
  const metaVendOuro   = (cfg.ouro   || 0) / nv;
  const ontemDate_g = getUltimoDiaUtil();
  const ontemStr_g = fmtDate(ontemDate_g);

  const rankingTexto = ranking.map(([nomeUpper, d], i) => {
    // Usa meta/dias individuais se essa vendedora tiver override configurado
    const userMatch = (usuarios || []).find(u => u.role === 'vendedora' && (u.gcNome || '').toUpperCase() === nomeUpper);
    const indR = userMatch ? cfg.individuais?.[userMatch.id] : null;
    const metaVendR = indR?.bronze || metaVendBronze;
    const drVendR = drIndividual(indR, hoje.getFullYear(), hoje.getMonth()+1, cfg.feriados, diasRestantes);
    const metaDiaVend = calcMetaDiaVendedora(d.nomeOriginal, vendas, metaVendR, drVendR);
    const primeiroNome = d.nomeOriginal.split(' ')[0];
    // Verifica meta batida ontem por esta vendedora
    const vendOntem = ativasMeta(vendas)
      .filter(v => (v.nome_vendedor||'').toUpperCase()===nomeUpper && (v.data||'').substring(0,10)===ontemStr_g)
      .reduce((s,v)=>s+valVenda(v),0);
    let medalhaOntem = '';
    if (vendOntem > 0) {
      // Compara com meta DIÁRIA de cada nível (não mensal), usando override individual se houver
      const metaVendBronzeR = indR?.bronze || metaVendBronze;
      const metaVendPrataR  = indR?.prata  || metaVendPrata;
      const metaVendOuroR   = indR?.ouro   || metaVendOuro;
      const mDVBronze = metaVendBronzeR > 0 && drVendR > 0 ? Math.max(metaVendBronzeR - metaDiaVend.vendidoAteOntem, 0) / drVendR : 0;
      const mDVPrata  = metaVendPrataR  > 0 && drVendR > 0 ? Math.max(metaVendPrataR  - metaDiaVend.vendidoAteOntem, 0) / drVendR : 0;
      const mDVOuro   = metaVendOuroR   > 0 && drVendR > 0 ? Math.max(metaVendOuroR   - metaDiaVend.vendidoAteOntem, 0) / drVendR : 0;
      if (mDVOuro   > 0 && vendOntem >= mDVOuro)   medalhaOntem = ' 🏆🥇';
      else if (mDVPrata  > 0 && vendOntem >= mDVPrata)  medalhaOntem = ' 🎉🥈';
      else if (mDVBronze > 0 && vendOntem >= mDVBronze) medalhaOntem = ' 👏🥉';
    }
    return `${emojis[i] || `${i + 1}.`} ${primeiroNome}${medalhaOntem}: *${brl(d.total)}* | Meta dia: ${brl(metaDiaVend.metaDia)}`;
  }).join('\n');

  // Meta do dia da loja por nível
  const faltaPrataLoja = Math.max((cfg.prata || 0) - fatAteOntem, 0);
  const faltaOuroLoja  = Math.max((cfg.ouro  || 0) - fatAteOntem, 0);
  const metaDiaBronzeLoja = diasRestantes > 0 ? faltaBronze / diasRestantes : 0;
  const metaDiaPrataLoja  = cfg.prata > 0 && diasRestantes > 0 ? faltaPrataLoja / diasRestantes : 0;
  const metaDiaOuroLoja   = cfg.ouro  > 0 && diasRestantes > 0 ? faltaOuroLoja  / diasRestantes : 0;

  let metaDiaLojaLinhas = `🥉 Bronze: *${brl(metaDiaBronzeLoja)}*/dia`;
  if (cfg.prata > 0) metaDiaLojaLinhas += `
🥈 Prata:  *${brl(metaDiaPrataLoja)}*/dia`;
  if (cfg.ouro  > 0) metaDiaLojaLinhas += `
🥇 Ouro:   *${brl(metaDiaOuroLoja)}*/dia`;

  // Verifica meta da loja batida ontem
  const fatOntemLoja = ativasMeta(vendas)
    .filter(v => (v.data||'').substring(0,10) === ontemStr_g)
    .reduce((s,v) => s+valVenda(v), 0);
  let parabensloja = '';
  if (fatOntemLoja > 0) {
    // Compara com a meta diária (metaDiaLoja já calculado acima)
    if (cfg.ouro   > 0 && fatOntemLoja >= metaDiaOuroLoja)   parabensloja = '🏆 *PARABÉNS! A loja bateu a Meta OURO ontem!* 🥇\n\n';
    else if (cfg.prata  > 0 && fatOntemLoja >= metaDiaPrataLoja)  parabensloja = '🎉 *PARABÉNS! A loja bateu a Meta PRATA ontem!* 🥈\n\n';
    else if (cfg.bronze > 0 && fatOntemLoja >= metaDiaBronzeLoja) parabensloja = '👏 *PARABÉNS! A loja bateu a Meta BRONZE ontem!* 🥉\n\n';
  }

  return `🌅 *Bom dia, ${user.nome.split(' ')[0]}!* 📊
${dataFormatada.charAt(0).toUpperCase() + dataFormatada.slice(1)}

${parabensloja}_"${frase}"_

━━━━━━━━━━━━━━━━━
🏪 *RESUMO DA LOJA*
Acumulado: *${brl(fatTotal)}* (${pctBronze}% da Bronze)

🎯 *META DO DIA — LOJA*
${metaDiaLojaLinhas}
Dias úteis restantes: ${diasRestantes} dias

━━━━━━━━━━━━━━━━━
👥 *RANKING DAS VENDEDORAS*
${rankingTexto}

━━━━━━━━━━━━━━━━━
💜 *Amora Fashion*
Boa sorte para toda a equipe! 🚀`;
}

// ── ENVIO PRINCIPAL ───────────────────────────────────────
let logEnvios = [];

async function executarEnvioManha(forcarAgora = false) {
  const config = loadConfig();
  const wapp = config.wapp || {};
  const usuarios = config.usuarios || [];
  const meses = config.meses || {};
  const gcTokens = { at: wapp.gcAt || process.env.GC_ACCESS_TOKEN, st: wapp.gcSt || process.env.GC_SECRET_TOKEN };
  const lojaId = wapp.lojaId || process.env.LOJA_ID || '364514';

  // Fallback para variáveis de ambiente do Railway
  if (!wapp.instanceUrl && process.env.UAZAPI_URL) wapp.instanceUrl = process.env.UAZAPI_URL;
  if (!wapp.instanceToken && process.env.UAZAPI_TOKEN) wapp.instanceToken = process.env.UAZAPI_TOKEN;
  if ((!wapp.instanceUrl && !wapp.instanceId) || (!wapp.instanceToken && !wapp.token)) {
    console.log('WhatsApp: credenciais UaZAPI não configuradas');
    return { ok: false, erro: 'Credenciais UaZAPI não configuradas' };
  }
  if (!gcTokens.at || !gcTokens.st) {
    console.log('WhatsApp: tokens Gestão Click não configurados');
    return { ok: false, erro: 'Tokens Gestão Click não configurados' };
  }

  // Busca vendas do mês atual
  const hoje = new Date();
  const hojeFmt = fmtDate(hoje);
  const mesIni = `${hoje.getFullYear()}-${String(hoje.getMonth() + 1).padStart(2, '0')}-01`;
  const mesFim = fmtDate(hoje);
  const cfgMesKey = `${hoje.getFullYear()}-${String(hoje.getMonth() + 1).padStart(2, '0')}`;
  const cfgMes = normalizarCfgMes(meses[cfgMesKey] || { bronze: 0, prata: 0, ouro: 0, numVend: 4, feriados: [] });
  const nv = Math.max(cfgMes.numVend || 4, 1);
  const dr = diasUteisRestantes(hoje.getFullYear(), hoje.getMonth() + 1, cfgMes.feriados || []);
  const frase = getFraseHoje();

  let vendas = [];
  try {
    vendas = await fetchTodasVendas({ data_inicio: mesIni, data_fim: mesFim, tipo: 'vendas_balcao', loja_id: lojaId }, gcTokens);
  } catch (e) {
    console.error('Erro ao buscar vendas GC:', e.message);
    return { ok: false, erro: 'Erro ao buscar vendas: ' + e.message };
  }

  const resultados = [];
  const frase_dia = frase;

  for (const user of usuarios) {
    if (!user.phone) continue;
    if (user.ativo === false) continue; // colaboradora desativada

    let msg, tipo;
    if (user.role === 'gerente' || user.role === 'admin') {
      // Gerente/Admin: resumo completo da loja
      msg = buildMsgGerente(user, vendas, cfgMes, dr, frase_dia, usuarios);
      // Adiciona análise da IA ao final se disponível
      const configAtual = loadConfig();
      const relIA = relatorioIA || configAtual.relatorioIA;
      if (relIA && relIA.texto && relIA.dia === fmtDate(new Date())) {
        msg += `

━━━━━━━━━━━━━━━━━
🤖 *ANÁLISE DO DIA — IA*

${relIA.texto}`;
      }
      tipo = 'gerente';
    } else if (user.gcNome && user.role === 'vendedora') {
      // Vendedora: meta individual. Se o mês usa o sistema individual e ela não está configurada,
      // ela não participa da corrida deste mês (sem mensagem).
      const ind = cfgMes.individuais?.[user.id];
      const usaSistemaIndividual = cfgMes.individuais && Object.keys(cfgMes.individuais).length > 0;
      if (usaSistemaIndividual && !ind) continue;
      const metaVend = ind?.bronze || (cfgMes.bronze > 0 ? cfgMes.bronze / nv : 0);
      const metaPrata = ind?.prata || (cfgMes.prata > 0 ? cfgMes.prata / nv : 0);
      const metaOuro = ind?.ouro || (cfgMes.ouro > 0 ? cfgMes.ouro / nv : 0);
      const hojeD = new Date();
      const drVend = drIndividual(ind, hojeD.getFullYear(), hojeD.getMonth()+1, cfgMes.feriados, dr);
      const dados = calcMetaDiaVendedora(user.gcNome, vendas, metaVend, drVend);
      msg = buildMsgVendedora(user, dados.metaDia, dados.acumulado, dados.vendidoSoOntem||0, metaVend, metaPrata, metaOuro, drVend, frase_dia);
      tipo = 'vendedora';
    } else continue;

    try {
      const resp = await enviarWhatsApp(wapp, user.phone, msg);
      resultados.push({ nome: user.nome, phone: user.phone, tipo, ok: true, resp });
      console.log(`✅ Mensagem enviada para ${user.nome} (${user.phone})`);
    } catch (e) {
      resultados.push({ nome: user.nome, phone: user.phone, tipo, ok: false, erro: e.message });
      console.error(`❌ Erro ao enviar para ${user.nome}:`, e.message);
    }

    // Aguarda 1s entre envios para não sobrecarregar Z-API
    await new Promise(r => setTimeout(r, 1000));
  }

  const log = { data: new Date().toISOString(), resultados, totalEnviados: resultados.filter(r => r.ok).length, total: resultados.length };
  logEnvios.unshift(log);
  if (logEnvios.length > 10) logEnvios = logEnvios.slice(0, 10);

  return { ok: true, ...log };
}

// ── CRON — 08:00 Brasília = 11:00 UTC, Seg-Sáb ──────────
cron.schedule('1 0 * * *', () => {
  console.log('Cron IA: executando analise diaria...');
  executarAnaliseDiaria();
}, { timezone: 'America/Sao_Paulo' });

cron.schedule('30 8 * * 1-6', () => {
  console.log('🕗 Cron: enviando mensagens matinais...');
  executarEnvioManha().then(r => console.log('Cron resultado:', r.totalEnviados, '/', r.total, 'enviados'));
}, { timezone: 'America/Sao_Paulo' });

// ── ENDPOINTS IA ─────────────────────────────────────────

app.get('/ia/relatorio', (req, res) => {
  if (!authCheck(req, res)) return;
  const config = loadConfig();
  const rel = relatorioIA || config.relatorioIA || null;
  res.json({ ok: true, relatorio: rel, rodando: iaStatus.rodando, erro: iaStatus.erro });
});
app.post('/ia/gerar', async (req, res) => {
  if (!authCheck(req, res)) return;
  res.json({ ok: true, msg: 'Analise iniciada em background' });
  executarAnaliseDiaria();
});

// ── ENDPOINTS WHATSAPP ────────────────────────────────────
app.post('/whatsapp/enviar', async (req, res) => {
  if (!authCheck(req, res)) return;
  console.log('📲 Envio manual solicitado');
  const resultado = await executarEnvioManha(true);
  res.json(resultado);
});

app.get('/whatsapp/status', (req, res) => {
  if (!authCheck(req, res)) return;
  res.json({ ok: true, logs: logEnvios, proximoEnvio: 'Diariamente às 08:00 (Brasília), Seg-Sáb' });
});

app.post('/whatsapp/teste', async (req, res) => {
  if (!authCheck(req, res)) return;
  const { phone, nome } = req.body;
  if (!phone) return res.status(400).json({ error: 'phone obrigatório' });
  const config = loadConfig();
  const wapp = config.wapp || {};
  const frase = getFraseHoje();
  const msg = `🌟 *Teste - Amora Fashion Painel*\n\nOlá${nome ? ', ' + nome.split(' ')[0] : ''}! Este é um teste de notificação do painel.\n\n_"${frase}"_\n\n💜 Sistema configurado com sucesso!`;
  try {
    const resp = await enviarWhatsApp(wapp, phone, msg);
    console.log('UaZAPI resposta completa:', JSON.stringify(resp));
    res.json({ ok: true, resp, debug: JSON.stringify(resp) });
  } catch (e) {
    console.error('UaZAPI erro:', e.message);
    res.status(500).json({ ok: false, erro: e.message });
  }
});

// ── CONFIG ENDPOINTS ──────────────────────────────────────
app.get('/config', (req, res) => {
  if (!authCheck(req, res)) return;
  const config = loadConfig();
  // Não retorna credenciais Z-API no GET por segurança
  const safeConfig = { ...config };
  if (safeConfig.wapp) {
    safeConfig.wapp = { ...safeConfig.wapp, token: safeConfig.wapp.token ? '***' : '', clientToken: safeConfig.wapp.clientToken ? '***' : '' };
  }
  res.json({ ok: true, data: config, updatedAt: config.updatedAt });
});

app.post('/config', (req, res) => {
  if (!authCheck(req, res)) return;
  const { meses, usuarios, wapp, dre } = req.body;
  if (!meses && !usuarios && !wapp && !dre) return res.status(400).json({ error: 'Payload inválido' });
  const current = loadConfig();
  const updated = {
    ...current, // não perde campos que esta rota não conhece
    meses: meses !== undefined ? meses : current.meses,
    usuarios: usuarios !== undefined ? usuarios : current.usuarios,
    wapp: wapp !== undefined ? { ...current.wapp, ...wapp } : current.wapp,
    // DRE (taxas da maquininha): só aceita números entre 0 e 30
    dre: (dre && typeof dre === 'object' && dre.taxas && typeof dre.taxas === 'object')
      ? { ...(current.dre || {}), taxas: Object.fromEntries(Object.entries(dre.taxas).filter(([k, v]) => ['debito', 'credito', 'pix'].includes(k) && typeof v === 'number' && v >= 0 && v < 30)) }
      : current.dre,
    updatedAt: new Date().toISOString()
  };
  const ok = saveConfig(updated);
  if (ok) res.json({ ok: true, updatedAt: updated.updatedAt });
  else res.status(500).json({ error: 'Falha ao salvar' });
});

app.get('/config/status', (req, res) => {
  const config = loadConfig();
  res.json({ updatedAt: config.updatedAt || null });
});

// ── PROXY GESTÃO CLICK ────────────────────────────────────
app.get('/api/:endpoint', (req, res) => {
  const { endpoint } = req.params;
  const accessToken = req.headers['access-token'];
  const secretToken = req.headers['secret-access-token'];
  if (!accessToken || !secretToken) return res.status(400).json({ error: 'Tokens ausentes' });
  const queryString = new URLSearchParams(req.query).toString();
  const targetPath = `/api/${endpoint}${queryString ? '?' + queryString : ''}`;
  const options = {
    hostname: 'api.gestaoclick.com', path: targetPath, method: 'GET',
    headers: { 'access-token': accessToken, 'secret-access-token': secretToken, 'Content-Type': 'application/json' }
  };
  const proxyReq = https.request(options, (proxyRes) => {
    let body = '';
    proxyRes.on('data', chunk => body += chunk);
    proxyRes.on('end', () => { res.status(proxyRes.statusCode).set('Content-Type', 'application/json').send(body); });
  });
  proxyReq.on('error', (e) => res.status(500).json({ error: e.message }));
  proxyReq.end();
});

// Proxy POST genérico para Gestão Click (usado para criar compras/entrada de estoque)
app.post('/api/:endpoint', (req, res) => {
  if (!authCheck(req, res)) return;
  const { endpoint } = req.params;
  const accessToken = req.headers['access-token'];
  const secretToken = req.headers['secret-access-token'];
  if (!accessToken || !secretToken) return res.status(400).json({ error: 'Tokens ausentes' });
  const bodyStr = JSON.stringify(req.body || {});
  const options = {
    hostname: 'api.gestaoclick.com', path: `/api/${endpoint}`, method: 'POST',
    headers: {
      'access-token': accessToken, 'secret-access-token': secretToken,
      'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(bodyStr)
    }
  };
  const proxyReq = https.request(options, (proxyRes) => {
    let body = '';
    proxyRes.on('data', chunk => body += chunk);
    proxyRes.on('end', () => { res.status(proxyRes.statusCode).set('Content-Type', 'application/json').send(body); });
  });
  proxyReq.on('error', (e) => res.status(500).json({ error: e.message }));
  proxyReq.write(bodyStr);
  proxyReq.end();
});

// ── ASSISTENTE PESSOAL NO WHATSAPP (assistente.js) ─────────
require('./assistente').criarAssistente({
  app, loadConfig, authCheck, fetchTodasVendas, valVenda, ativas, ativasMeta,
  normalizarCfgMes, ehAdministrativo, diasUteisRestantes, CONFIG_SECRET,
});

app.get('/', (req, res) => res.json({ service: 'Amora Fashion Proxy + WhatsApp', status: 'ok', version: '3.0' }));

app.listen(PORT, () => console.log(`Amora Fashion servidor rodando na porta ${PORT}`));
