// Servidor de monitoramento - Shopping Night
// Guarda os dados em memória (somem ao reiniciar). O banco de dados entra na próxima etapa.
const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const path = require('path');

const { ADMIN_USER, ADMIN_PASS } = process.env;
if (!ADMIN_USER || !ADMIN_PASS) {
  console.error('Defina ADMIN_USER e ADMIN_PASS nas variáveis de ambiente.');
  process.exit(1);
}
const SECRET = process.env.SECRET || crypto.randomBytes(32).toString('hex');
if (!process.env.SECRET) console.warn('Aviso: defina SECRET (senão os logins caem a cada reinício).');
const ORIGENS = (process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);

const app = express();
app.set('trust proxy', true);
app.use(cors({ origin: (o, cb) => cb(null, !o || ORIGENS.includes(o)) }));
app.use(express.json({ limit: '5kb', type: ['application/json', 'text/plain'] }));

// ---------- memória ----------
const sessoes = new Map();   // sid -> sessão
let eventos = [];            // últimas ações
let pedidos = [];
let visitas = [];            // horários (ms) das visitas, últimas 24h
const produtos = {};         // produto -> visualizações
const cliquesTotal = { n: 0, compart: 0 };
let proxId = 1;

const agora = () => Date.now();
const txt = (v, n = 60) => (typeof v === 'string' ? v.trim().slice(0, n) : '');
const horaBA = d => Number(new Intl.DateTimeFormat('pt-BR', { hour: '2-digit', hourCycle: 'h23', timeZone: 'America/Bahia' }).format(d));

function dispositivo(ua = '') {
  const d = /ipad|tablet/i.test(ua) ? 'Tablet' : /mobi|android|iphone/i.test(ua) ? 'Celular' : 'Computador';
  const so = /windows/i.test(ua) ? 'Windows' : /android/i.test(ua) ? 'Android' : /iphone|ipad|ios/i.test(ua) ? 'iOS' : /mac/i.test(ua) ? 'macOS' : /linux/i.test(ua) ? 'Linux' : 'Outro';
  return { d, so };
}
function origem(ref = '') {
  const r = ref.toLowerCase();
  if (!r) return 'Direto';
  if (r.includes('google')) return 'Google';
  if (r.includes('instagram')) return 'Instagram';
  if (r.includes('whatsapp') || r.includes('wa.me')) return 'WhatsApp';
  if (r.includes('facebook')) return 'Facebook';
  return 'Direto';
}

// localização aproximada pelo IP (só cidade/estado; best-effort)
const geoCache = new Map();
async function geo(ip) {
  if (geoCache.has(ip)) return geoCache.get(ip);
  let r = { cidade: '', uf: '' };
  try {
    const j = await (await fetch(`https://ipwho.is/${encodeURIComponent(ip)}`, { signal: AbortSignal.timeout(3000) })).json();
    if (j && j.success) r = { cidade: j.city || '', uf: j.region_code || '' };
  } catch (_) {}
  geoCache.set(ip, r);
  return r;
}

function addEvento(texto) {
  eventos.unshift({ id: proxId++, t: new Date().toISOString(), texto });
  if (eventos.length > 200) eventos.length = 200;
  notificarAdmin(texto);
}

// ---------- limite de requisições ----------
const limites = new Map();
function limitar(chave, max, janelaMs) {
  const n = agora(), l = limites.get(chave) || { c: 0, ate: n + janelaMs };
  if (n > l.ate) { l.c = 0; l.ate = n + janelaMs; }
  l.c++; limites.set(chave, l);
  return l.c <= max;
}

// ---------- rotas públicas (o site da loja envia aqui) ----------
const TIPOS = new Set(['visita', 'ping', 'clique', 'produto', 'zoom', 'compartilhar', 'cadastro', 'pedido']);

app.get('/', (_, res) => res.send('Servidor Shopping Night online'));

// Painel de controle: abre em  /painel  (arquivo docs/index.html deste repositório)
app.use('/painel', (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); }, express.static(path.join(__dirname, 'docs')));

app.post('/api/evento', async (req, res) => {
  const o = req.headers.origin;
  if (o && !ORIGENS.includes(o)) return res.sendStatus(403);
  if (!limitar('ev:' + req.ip, 120, 60000)) return res.sendStatus(429);

  const b = req.body || {};
  const sid = txt(b.sid, 64);
  if (!/^[\w-]{8,64}$/.test(sid) || !TIPOS.has(b.tipo)) return res.sendStatus(400);

  let s = sessoes.get(sid);
  if (!s) {
    const dv = dispositivo(req.headers['user-agent']);
    s = { sid, nome: '', bairro: '', cidade: '', uf: '', d: dv.d, so: dv.so, origem: origem(txt(b.ref, 200)), inicio: agora(), ultimo: agora(), cliques: 0 };
    sessoes.set(sid, s);
    visitas.push(agora());
    geo(req.ip).then(g => { s.cidade = g.cidade; s.uf = g.uf; });
    addEvento('Novo visitante no site');
  }
  s.ultimo = agora();
  if (txt(b.nome, 40)) s.nome = txt(b.nome, 40);
  if (txt(b.bairro)) s.bairro = txt(b.bairro);
  if (txt(b.cidade)) s.cidade = txt(b.cidade);
  const quem = s.nome || 'Visitante';
  const prod = txt(b.produto, 60);

  if (b.tipo === 'clique') { s.cliques++; cliquesTotal.n++; addEvento(`${quem} clicou em ${prod || 'um item'}`); }
  if (b.tipo === 'produto') addEvento(`${quem} abriu ${prod || 'um produto'}`);
  if (b.tipo === 'zoom') { s.cliques++; cliquesTotal.n++; addEvento(`${quem} ampliou a foto de ${prod}`); }
  if (b.tipo === 'compartilhar') { cliquesTotal.compart++; addEvento(`${quem} compartilhou o link`); }
  if (b.tipo === 'cadastro') addEvento(`${quem} fez cadastro`);
  if (b.tipo === 'pedido') {
    const valor = Math.max(0, Math.min(100000, Number(b.valor) || 0));
    pedidos.unshift({ id: proxId++, usuario: quem, produto: prod, valor, t: new Date().toISOString() });
    if (pedidos.length > 500) pedidos.length = 500;
    addEvento(`${quem} fez um pedido: ${prod} (R$ ${valor.toFixed(2).replace('.', ',')})`);
  }
  if (prod && ['clique', 'produto', 'zoom', 'pedido'].includes(b.tipo)) produtos[prod] = (produtos[prod] || 0) + 1;
  res.sendStatus(204);
});

// ---------- login do painel ----------
const sha = v => crypto.createHash('sha256').update(String(v)).digest();
const igual = (a, b) => crypto.timingSafeEqual(sha(a), sha(b));
const assina = p => crypto.createHmac('sha256', SECRET).update(p).digest('base64url');

app.post('/api/login', (req, res) => {
  if (!limitar('lg:' + req.ip, 5, 15 * 60000)) return res.status(429).json({ erro: 'Muitas tentativas. Aguarde 15 minutos.' });
  const { usuario, senha } = req.body || {};
  if (!igual(usuario || '', ADMIN_USER) || !igual(senha || '', ADMIN_PASS)) return res.status(401).json({ erro: 'Usuário ou senha incorretos.' });
  const corpo = Buffer.from(JSON.stringify({ u: ADMIN_USER, exp: agora() + 12 * 3600e3 })).toString('base64url');
  res.json({ token: corpo + '.' + assina(corpo) });
});

function auth(req, res, next) {
  const [corpo, sig] = (req.headers.authorization || '').replace('Bearer ', '').split('.');
  try {
    if (!corpo || !sig || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(assina(corpo)))) throw 0;
    if (JSON.parse(Buffer.from(corpo, 'base64url')).exp < agora()) throw 0;
    next();
  } catch (_) { res.status(401).json({ erro: 'Sessão expirada. Faça login de novo.' }); }
}

// ---------- dados do painel ----------
app.get('/api/resumo', auth, (req, res) => {
  const n = agora(), dia = n - 24 * 3600e3;
  const lista = [...sessoes.values()].sort((a, b) => b.ultimo - a.ultimo);
  const hoje = lista.filter(s => s.inicio >= dia);
  const on = s => n - s.ultimo < 30000;

  const horas = [];
  for (let i = 23; i >= 0; i--) {
    const ini = n - (i + 1) * 3600e3, fim = n - i * 3600e3;
    horas.push({ h: horaBA(new Date(fim)), v: visitas.filter(t => t > ini && t <= fim).length });
  }
  const cont = (campo, chaves) => chaves.map(k => hoje.filter(s => s[campo] === k).length);
  const dur = s => Math.round((s.ultimo - s.inicio) / 1000);

  res.json({
    atualizado: new Date().toISOString(),
    online: lista.filter(on).length,
    acessos: hoje.length,
    cliques: cliquesTotal.n,
    compartilhamentos: cliquesTotal.compart,
    tempoMedio: hoje.length ? Math.round(hoje.reduce((a, s) => a + dur(s), 0) / hoje.length) : 0,
    horas,
    visitantes: lista.slice(0, 30).map(s => ({ nome: s.nome || 'Visitante', bairro: s.bairro, cidade: s.cidade, uf: s.uf, dispositivo: s.d, so: s.so, online: on(s), tempo: dur(s), origem: s.origem })),
    produtos: Object.entries(produtos).sort((a, b) => b[1] - a[1]).slice(0, 20).map(([nome, v]) => ({ nome, v })),
    origens: ['Google', 'WhatsApp', 'Instagram', 'Facebook', 'Direto'].map((k, i) => ({ nome: k, v: cont('origem', ['Google', 'WhatsApp', 'Instagram', 'Facebook', 'Direto'])[i] })),
    dispositivos: ['Celular', 'Computador', 'Tablet'].map((k, i) => ({ nome: k, v: cont('d', ['Celular', 'Computador', 'Tablet'])[i] })),
    pedidos: pedidos.slice(0, 50),
    eventos: eventos.slice(0, 30)
  });
});

// ---------- NOTIFICAÇÕES PUSH (Web Push + Service Worker) ----------
// O aviso aparece mesmo com o site/painel fechado. O som é o som de notificação do próprio aparelho.
let webpush = null;
try { webpush = require('web-push'); } catch (e) { console.warn('Pacote web-push não instalado: notificações desativadas.'); }
let VAPID = { pub: process.env.VAPID_PUBLIC_KEY, priv: process.env.VAPID_PRIVATE_KEY };
if (webpush) {
  if (!VAPID.pub || !VAPID.priv) {
    const k = webpush.generateVAPIDKeys();
    VAPID = { pub: k.publicKey, priv: k.privateKey };
    console.warn('=== Chaves de notificação TEMPORÁRIAS (valem só até reiniciar). Para fixar, crie estas variáveis no Render: ===');
    console.warn('VAPID_PUBLIC_KEY=' + VAPID.pub);
    console.warn('VAPID_PRIVATE_KEY=' + VAPID.priv);
  }
  webpush.setVapidDetails(process.env.VAPID_EMAIL || 'https://shopping-night.vercel.app', VAPID.pub, VAPID.priv);
}
const ICONE = 'https://res.cloudinary.com/yvymkuls/image/upload/w_192,h_192,c_fill,f_png/v1795363010/WhatsApp_Image_2026-11-22_at_12.51.12.jpg';
const adminSubs = new Map();   // endpoint -> inscrição do dono (painel)
const chatSubs = new Map();    // nome minúsculo -> Map(endpoint -> inscrição)

function subValida(sub) {
  return sub && typeof sub.endpoint === 'string' && sub.endpoint.startsWith('https://') && sub.endpoint.length < 600 &&
    sub.keys && typeof sub.keys.p256dh === 'string' && typeof sub.keys.auth === 'string' && sub.keys.p256dh.length < 200 && sub.keys.auth.length < 100;
}
async function enviarPush(sub, payload, remover) {
  if (!webpush) return;
  try { await webpush.sendNotification(sub, JSON.stringify(payload), { TTL: 120, urgency: 'high' }); }
  catch (e) { if (e && (e.statusCode === 404 || e.statusCode === 410)) remover(); }
}
let ultPushAdmin = 0;
function notificarAdmin(texto) {
  if (!webpush || !adminSubs.size || agora() - ultPushAdmin < 3000) return; // no máximo 1 aviso a cada 3 segundos
  ultPushAdmin = agora();
  for (const [ep, sub] of adminSubs) enviarPush(sub, { titulo: 'Shopping Night', corpo: texto, url: '/painel/', tag: 'evento', icone: ICONE }, () => adminSubs.delete(ep));
}
function notificarAdminDireto(p) {   // aviso de mensagem: não entra no limite de 1 aviso a cada 3 segundos
  if (!webpush) return;
  for (const [ep, sub] of adminSubs) enviarPush(sub, { titulo: p.titulo, corpo: p.corpo, url: '/painel/', tag: p.tag, icone: ICONE }, () => adminSubs.delete(ep));
}
function notificarChat(nomeDestino, payload) {
  const m = chatSubs.get(nomeDestino.toLowerCase());
  if (m) for (const [ep, sub] of m) enviarPush(sub, Object.assign({ icone: ICONE }, payload), () => m.delete(ep));
}

app.get('/api/push/chave', (_, res) => res.json({ chave: webpush ? VAPID.pub : '' }));

// ---------- BATE-PAPO ENTRE CLIENTES ----------
// Tudo em memória (some quando o servidor reinicia). Cada nome de usuário pertence a um "token"
// guardado no aparelho de quem criou, assim ninguém consegue usar o nome de outra pessoa.
const chatUsers = new Map();   // nome minúsculo -> { nome, token, ultimo }
const chatMsgs = new Map();    // conversa -> [{ id, de, para, texto, t }]
const chatLidas = new Map();   // "leitor|conversa" -> último id lido
const chave = n => n.toLowerCase();
const NOME_LOJA = 'Shopping Night';
const lojaChat = { nome: NOME_LOJA, token: crypto.randomBytes(24).toString('hex'), ultimo: agora(), admin: true };
chatUsers.set(chave(NOME_LOJA), lojaChat);   // nome reservado: o painel conversa por ele
const conversa = (a, b) => [chave(a), chave(b)].sort().join('|');

function chatAuth(req, res, criar) {
  const o = req.headers.origin;
  if (o && !ORIGENS.includes(o)) { res.sendStatus(403); return null; }
  if (!limitar('ch:' + req.ip, 300, 60000)) { res.status(429).json({ erro: 'Muitas requisições.' }); return null; }
  const nome = txt((req.body || {}).nome, 30), token = txt((req.body || {}).token, 64);
  if (!nome || !/^[\w-]{16,64}$/.test(token)) { res.status(400).json({ erro: 'Dados inválidos.' }); return null; }
  let u = chatUsers.get(chave(nome));
  if (!u && criar) {
    if (chatUsers.size >= 2000) { res.status(503).json({ erro: 'Bate-papo lotado.' }); return null; }
    u = { nome, token, ultimo: agora() };
    chatUsers.set(chave(nome), u);
  }
  if (!u) { res.status(401).json({ erro: 'Entre no bate-papo primeiro.' }); return null; }
  if (u.token !== token) { res.status(409).json({ erro: 'Esse nome já está sendo usado por outra pessoa. Saia da conta e crie outro usuário.' }); return null; }
  u.ultimo = agora();
  return u;
}

const ultimaMsg = (eu, outro) => {
  const lista = chatMsgs.get(conversa(eu.nome, outro.nome)) || [];
  const m = lista[lista.length - 1];
  return m ? { texto: m.texto.slice(0, 60), t: m.t, minha: m.de === eu.nome } : null;
};

const naoLidas = (eu, outro) => {
  const c = conversa(eu.nome, outro.nome), lida = chatLidas.get(chave(eu.nome) + '|' + c) || 0;
  return (chatMsgs.get(c) || []).filter(m => m.de === outro.nome && m.id > lida).length;
};

app.post('/api/chat/entrar', (req, res) => {
  const b = req.body || {};
  const u = chatUsers.get(chave(txt(b.nome, 30)));
  if (u && u.pendente) {   // usuário criado pelo painel: precisa do código de acesso
    const o = req.headers.origin;
    if (o && !ORIGENS.includes(o)) return res.sendStatus(403);
    if (!limitar('cod:' + req.ip, 10, 15 * 60000)) return res.status(429).json({ erro: 'Muitas tentativas. Aguarde 15 minutos.' });
    if (txt(b.codigo, 10) !== u.codigo || !/^[\w-]{16,64}$/.test(txt(b.token, 64)))
      return res.status(409).json({ erro: 'Esse usuário foi criado pela loja. Digite o código de acesso que você recebeu.' });
    u.token = txt(b.token, 64); u.pendente = false; u.codigo = '';
  }
  if (chatAuth(req, res, true)) res.json({ ok: true });
});

app.post('/api/chat/sair', (req, res) => {
  const u = chatAuth(req, res, false);
  if (u) { chatUsers.delete(chave(u.nome)); chatSubs.delete(chave(u.nome)); res.json({ ok: true }); }
});

app.post('/api/chat/usuarios', (req, res) => {
  const eu = chatAuth(req, res, false); if (!eu) return;
  const n = agora();
  const lista = [...chatUsers.values()].filter(u => u !== eu && !u.pendente && u.admin).map(u => ({
    nome: u.nome,
    loja: !!u.admin,
    online: n - u.ultimo < 60000 || [...sessoes.values()].some(s => s.nome && chave(s.nome) === chave(u.nome) && n - s.ultimo < 30000),
    naoLidas: naoLidas(eu, u),
    ultima: ultimaMsg(eu, u)
  }));
  const quando = x => (x.ultima ? Date.parse(x.ultima.t) : 0);
  lista.sort((a, b) => (b.loja - a.loja) || (quando(b) - quando(a)) || (b.online - a.online) || a.nome.localeCompare(b.nome));
  res.json({ usuarios: lista.slice(0, 200) });
});

app.post('/api/chat/novas', (req, res) => {
  const eu = chatAuth(req, res, false); if (!eu) return;
  let total = 0;
  for (const u of chatUsers.values()) if (u !== eu) total += naoLidas(eu, u);
  res.json({ total });
});

app.post('/api/chat/mensagens', (req, res) => {
  const eu = chatAuth(req, res, false); if (!eu) return;
  const outro = chatUsers.get(chave(txt(req.body.com, 30)));
  if (!outro || !outro.admin) return res.json({ mensagens: [], existe: false });
  const c = conversa(eu.nome, outro.nome), depois = Number(req.body.depois) || 0;
  const todas = chatMsgs.get(c) || [];
  const novas = todas.filter(m => m.id > depois).slice(-100);
  if (todas.length) chatLidas.set(chave(eu.nome) + '|' + c, todas[todas.length - 1].id);
  res.json({ mensagens: novas, existe: true, online: agora() - outro.ultimo < 60000 });
});

app.post('/api/chat/enviar', (req, res) => {
  const eu = chatAuth(req, res, false); if (!eu) return;
  if (!limitar('msg:' + chave(eu.nome), 20, 60000)) return res.status(429).json({ erro: 'Calma! Espere um pouco para enviar mais mensagens.' });
  const outro = chatUsers.get(chave(txt(req.body.para, 30)));
  const texto = txt(req.body.texto, 300);
  if (!outro || outro === eu) return res.status(404).json({ erro: 'Usuário não encontrado.' });
  if (!outro.admin) return res.status(403).json({ erro: 'Você só pode conversar com a loja.' });
  if (!texto) return res.status(400).json({ erro: 'Mensagem vazia.' });
  const c = conversa(eu.nome, outro.nome), lista = chatMsgs.get(c) || [];
  lista.push({ id: proxId++, de: eu.nome, para: outro.nome, texto, t: new Date().toISOString() });
  if (lista.length > 300) lista.splice(0, lista.length - 300);
  chatMsgs.set(c, lista);
  if (outro.admin) {
    addEvento(`${eu.nome} enviou uma mensagem para a loja`);
    notificarAdminDireto({ titulo: 'Mensagem de ' + eu.nome, corpo: texto.slice(0, 120), tag: 'msg-' + chave(eu.nome) });
  } else {
    notificarChat(outro.nome, { titulo: 'Mensagem de ' + eu.nome, corpo: texto.slice(0, 120), url: '/?chat=1', tag: 'chat-' + chave(eu.nome) });
  }
  res.json({ ok: true });
});

// ---------- PAINEL: conversas com os usuários do aplicativo ----------
app.post('/api/admin/app/usuarios', auth, (req, res) => {
  lojaChat.ultimo = agora();
  const n = agora();
  const lista = [...chatUsers.values()].filter(u => !u.admin).map(u => ({
    nome: u.nome,
    pendente: !!u.pendente,
    online: !u.pendente && (n - u.ultimo < 60000 || [...sessoes.values()].some(s => s.nome && chave(s.nome) === chave(u.nome) && n - s.ultimo < 30000)),
    naoLidas: naoLidas(lojaChat, u),
    ultima: ultimaMsg(lojaChat, u)
  }));
  const quando = x => (x.ultima ? Date.parse(x.ultima.t) : 0);
  lista.sort((a, b) => (b.naoLidas > 0) - (a.naoLidas > 0) || (quando(b) - quando(a)) || (b.online - a.online) || a.nome.localeCompare(b.nome));
  res.json({ usuarios: lista.slice(0, 500), totalNaoLidas: lista.reduce((t, x) => t + x.naoLidas, 0) });
});

app.post('/api/admin/app/mensagens', auth, (req, res) => {
  lojaChat.ultimo = agora();
  const u = chatUsers.get(chave(txt((req.body || {}).com, 30)));
  if (!u || u.admin) return res.json({ mensagens: [], existe: false });
  const c = conversa(lojaChat.nome, u.nome), depois = Number((req.body || {}).depois) || 0;
  const todas = chatMsgs.get(c) || [];
  if (todas.length) chatLidas.set(chave(lojaChat.nome) + '|' + c, todas[todas.length - 1].id);
  res.json({ mensagens: todas.filter(m => m.id > depois).slice(-100), existe: true });
});

app.post('/api/admin/app/enviar', auth, (req, res) => {
  lojaChat.ultimo = agora();
  const u = chatUsers.get(chave(txt((req.body || {}).para, 30)));
  const texto = txt((req.body || {}).texto, 300);
  if (!u || u.admin) return res.status(404).json({ erro: 'Usuário não encontrado.' });
  if (!texto) return res.status(400).json({ erro: 'Mensagem vazia.' });
  const c = conversa(lojaChat.nome, u.nome), lista = chatMsgs.get(c) || [];
  lista.push({ id: proxId++, de: lojaChat.nome, para: u.nome, texto, t: new Date().toISOString() });
  if (lista.length > 300) lista.splice(0, lista.length - 300);
  chatMsgs.set(c, lista);
  notificarChat(u.nome, { titulo: 'Shopping Night', corpo: texto.slice(0, 120), url: '/?chat=1', tag: 'chat-loja' });
  res.json({ ok: true });
});

app.post('/api/admin/app/criar', auth, (req, res) => {
  const nome = txt((req.body || {}).nome, 20);
  if (nome.length < 2) return res.status(400).json({ erro: 'Digite um nome com pelo menos 2 letras.' });
  if (chatUsers.has(chave(nome))) return res.status(409).json({ erro: 'Esse nome já existe.' });
  if (chatUsers.size >= 2000) return res.status(503).json({ erro: 'Limite de usuários atingido.' });
  const codigo = String(crypto.randomInt(100000, 1000000));
  chatUsers.set(chave(nome), { nome, token: null, ultimo: 0, pendente: true, codigo });
  res.json({ nome, codigo });
});

app.post('/api/admin/app/remover', auth, (req, res) => {
  const u = chatUsers.get(chave(txt((req.body || {}).nome, 30)));
  if (u && !u.admin) { chatUsers.delete(chave(u.nome)); chatSubs.delete(chave(u.nome)); }
  res.json({ ok: true });
});

// ---------- PEDIDOS ENVIADOS PARA A LOJA (formulário do site) ----------
const pedidosLoja = [];
let proxPedidoLoja = 1;

app.post('/api/pedido', (req, res) => {
  const o = req.headers.origin;
  if (o && !ORIGENS.includes(o)) return res.sendStatus(403);
  if (!limitar('ped:' + req.ip, 10, 10 * 60000)) return res.status(429).json({ erro: 'Muitos pedidos seguidos. Aguarde alguns minutos.' });
  const b = req.body || {};
  const p = {
    id: proxPedidoLoja++, t: new Date().toISOString(), visto: false,
    usuario: txt(b.usuario, 30), nome: txt(b.nome, 80), endereco: txt(b.endereco, 200), pagamento: txt(b.pagamento, 40),
    whatsapp: txt(b.whatsapp, 25).replace(/[^\d()+\-\s]/g, ''), produto: txt(b.produto, 400),
    valor: Math.max(0, Math.min(1000000, Number(b.valor) || 0))
  };
  if (p.nome.length < 3 || p.endereco.length < 5 || !p.pagamento || p.whatsapp.replace(/\D/g, '').length < 10 || !p.produto)
    return res.status(400).json({ erro: 'Preencha todos os campos do pedido.' });
  pedidosLoja.unshift(p);
  if (pedidosLoja.length > 300) pedidosLoja.length = 300;
  const resumoProduto = p.produto.split('\n')[0];
  addEvento(`${p.nome} enviou um pedido para a loja: ${resumoProduto} (R$ ${p.valor.toFixed(2).replace('.', ',')})`);
  notificarAdminDireto({ titulo: 'Novo pedido!', corpo: `${p.nome} — ${resumoProduto} — R$ ${p.valor.toFixed(2).replace('.', ',')}`, tag: 'pedido-' + p.id });
  res.json({ ok: true, id: p.id });
});

app.post('/api/admin/pedidos', auth, (req, res) => {
  res.json({ pedidos: pedidosLoja.slice(0, 200), novos: pedidosLoja.filter((p) => !p.visto).length });
});
app.post('/api/admin/pedidos/ver', auth, (req, res) => {
  const p = pedidosLoja.find((x) => x.id === Number((req.body || {}).id));
  if (p) p.visto = true;
  res.json({ ok: true });
});
app.post('/api/admin/pedidos/remover', auth, (req, res) => {
  const i = pedidosLoja.findIndex((x) => x.id === Number((req.body || {}).id));
  if (i >= 0) pedidosLoja.splice(i, 1);
  res.json({ ok: true });
});

// ---------- inscrição das notificações ----------
app.post('/api/push/admin', auth, (req, res) => {
  const sub = (req.body || {}).subscription;
  if (!subValida(sub) || (adminSubs.size >= 10 && !adminSubs.has(sub.endpoint))) return res.sendStatus(400);
  adminSubs.set(sub.endpoint, sub);
  res.json({ ok: true });
});
app.post('/api/push/admin/cancelar', auth, (req, res) => { adminSubs.delete(txt((req.body || {}).endpoint, 600)); res.json({ ok: true }); });

app.post('/api/push/chat', (req, res) => {
  const u = chatAuth(req, res, false); if (!u) return;
  const sub = (req.body || {}).subscription;
  if (!subValida(sub)) return res.sendStatus(400);
  let m = chatSubs.get(chave(u.nome));
  if (!m) { if (chatSubs.size >= 3000) return res.sendStatus(503); m = new Map(); chatSubs.set(chave(u.nome), m); }
  if (m.size >= 5 && !m.has(sub.endpoint)) return res.sendStatus(400);
  m.set(sub.endpoint, sub);
  res.json({ ok: true });
});

// limpeza periódica da memória
setInterval(() => {
  const dia = agora() - 24 * 3600e3;
  for (const [k, s] of sessoes) if (s.ultimo < dia) sessoes.delete(k);
  visitas = visitas.filter(t => t > dia);
  limites.clear();
}, 10 * 60000);

app.listen(process.env.PORT || 3000, () => console.log('Servidor rodando'));
