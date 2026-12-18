// Новорічний квіз — локальний сервер без залежностей (потрібен лише Node.js)
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
// Код ведучого (задається змінною середовища HOST_CODE на хостингу).
// Якщо код не задано — ведучим вважається лише той, хто відкрив сайт на цьому ж комп’ютері (localhost).
const HOST_CODE = process.env.HOST_CODE || '';
const TOKEN = HOST_CODE ? crypto.createHash('sha256').update('kq|' + HOST_CODE).digest('hex') : '';
const NQ = 10;                 // кількість питань
const FAST = 5;                // «швидка» відповідь — перші 5 секунд
const DUR = { rules: 30, start: 5, ready: 4, question: 20, explain: 45, rank: 15 };

let game = { phase: 'lobby', q: 0, t0: Date.now(), seed: 1 };
let players = {};
const clients = new Set();
const hostConns = new Set();          // відкриті підключення ведучого
const HOST_GRACE_MS = 30000;          // скільки чекаємо, якщо ведучий зник (оновлення сторінки тощо)
let closeTimer = null;

function hostArrived(res) {
  hostConns.add(res);
  clearTimeout(closeTimer);
  if (game.phase === 'closed') {      // ведучий повернувся — починаємо з чистого лобі
    players = {};
    game = { phase: 'lobby', q: 0, t0: Date.now(), seed: 1 };
  }
}
function hostLeft(res) {
  hostConns.delete(res);
  if (hostConns.size === 0 && game.phase !== 'final' && game.phase !== 'closed') {
    clearTimeout(closeTimer);
    closeTimer = setTimeout(() => {
      if (hostConns.size === 0 && game.phase !== 'final') {
        game = { phase: 'closed', q: 0, t0: Date.now(), seed: 1 };
        broadcast();
      }
    }, HOST_GRACE_MS);
  }
}

function urls() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list || []) {
      if (i.family === 'IPv4' && !i.internal) out.push('http://' + i.address + ':' + PORT);
    }
  }
  return out;
}
const LAN = urls();

function snapshot() {
  return JSON.stringify({ game, players: Object.values(players), now: Date.now(), urls: LAN, needCode: !!HOST_CODE });
}
function broadcast() {
  const s = snapshot();
  for (const r of clients) r.write('data: ' + s + '\n\n');
}

function next() {
  const g = { ...game, t0: Date.now() };
  const p = game.phase;
  if (p === 'lobby') { g.phase = 'rules'; g.seed = Date.now() % 100000; g.q = 0; }
  else if (p === 'rules') g.phase = 'start';
  else if (p === 'start' || p === 'ready') g.phase = 'question';
  else if (p === 'question') g.phase = 'explain';
  else if (p === 'explain') g.phase = 'rank';
  else if (p === 'rank') {
    if (g.q + 1 >= NQ) g.phase = 'final';
    else { g.q++; g.phase = 'ready'; }
  } else return;
  game = g;
  broadcast();
}

// Таймери веде сервер, тому всі пристрої завжди синхронні
setInterval(() => {
  const d = DUR[game.phase];
  if (d && Date.now() - game.t0 >= d * 1000) next();
}, 250);
setInterval(() => { for (const r of clients) r.write(': ping\n\n'); }, 15000);

function isLocal(req) {
  return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
}
function isHostReq(req) {
  return HOST_CODE ? req.headers['x-host-token'] === TOKEN : isLocal(req);
}
function readJson(req) {
  return new Promise((resolve) => {
    let b = '';
    req.on('data', (c) => { b += c; if (b.length > 5000) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(b || '{}')); } catch (e) { resolve({}); } });
  });
}
function send(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

const server = http.createServer(async (req, res) => {
  const url = req.url.split('?')[0];

  if (req.method === 'GET' && url === '/events') {
    const qs = new URL(req.url, 'http://x').searchParams;
    const asHost = qs.get('h') === '1' && (HOST_CODE ? qs.get('t') === TOKEN : isLocal(req));
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'X-Accel-Buffering': 'no',
      Connection: 'keep-alive',
    });
    if (asHost) hostArrived(res);
    res.write('data: ' + snapshot() + '\n\n');
    clients.add(res);
    req.on('close', () => { clients.delete(res); if (asHost) hostLeft(res); });
    return;
  }

  if (req.method === 'GET' && (url === '/' || url === '/index.html' || url === '/host')) {
    const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'));
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(html);
  }

  if (req.method === 'POST') {
    const b = await readJson(req);

    if (url === '/join') {
      const id = String(b.id || '').slice(0, 40);
      const name = String(b.name || '').trim().slice(0, 20);
      if (!id || !name) return send(res, 400, { error: 'Введіть ім’я' });
      if (game.phase === 'closed') return send(res, 409, { error: 'Сесію завершено' });
      if (players[id]) { players[id].name = name; broadcast(); return send(res, 200, { ok: 1 }); }
      if (game.phase !== 'lobby') return send(res, 409, { error: 'Гра вже триває. Дочекайтеся нової гри.' });
      players[id] = { id, name, score: 0, ans: {}, pts: {} };
      broadcast();
      return send(res, 200, { ok: 1 });
    }

    if (url === '/answer') {
      const p = players[String(b.id || '')];
      const idx = Number(b.idx);
      const q = game.q;
      if (!p || game.phase !== 'question' || !(idx >= 0 && idx <= 3)) return send(res, 400, { error: 'Не можна відповісти' });
      if (p.ans[q] !== undefined) return send(res, 409, { error: 'Вже відповіли' });
      const t = (Date.now() - game.t0) / 1000;
      if (t > DUR.question + 1) return send(res, 400, { error: 'Час вийшов' });
      const fast = t <= FAST;
      const ok = idx === 0; // у даних питань правильна відповідь завжди має індекс 0
      const pts = ok ? 15 + (fast ? 7 : 0) : (fast ? 1 : 0);
      p.ans[q] = idx; p.pts[q] = pts; p.score += pts;
      broadcast();
      return send(res, 200, { ok: 1 });
    }

    if (url === '/host/login') {
      if (!HOST_CODE) {
        if (!isLocal(req)) return send(res, 403, { error: 'Код ведучого не налаштовано' });
        return send(res, 200, { token: 'local' });
      }
      if (String(b.code || '') === HOST_CODE) return send(res, 200, { token: TOKEN });
      return send(res, 403, { error: 'Невірний код' });
    }

    if (url === '/host/next' || url === '/host/reset' || url === '/host/end') {
      if (!isHostReq(req)) return send(res, 403, { error: 'Лише ведучий' });
      if (url === '/host/end') {
        if (!['lobby', 'final', 'closed'].includes(game.phase)) { game = { ...game, phase: 'final', t0: Date.now() }; broadcast(); }
      }
      else if (url === '/host/next') next();
      else { players = {}; game = { phase: 'lobby', q: 0, t0: Date.now(), seed: 1 }; broadcast(); }
      return send(res, 200, { ok: 1 });
    }
  }

  send(res, 404, { error: 'Не знайдено' });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('\n🎄 Новорічний квіз запущено!\n');
  console.log(HOST_CODE ? 'ВЕДУЧИЙ: відкрийте /host і введіть код' : 'ВЕДУЧИЙ (цей ноутбук / телевізор): http://localhost:' + PORT);
  console.log('ГРАВЦІ (телефони в тій самій Wi-Fi мережі):');
  for (const u of LAN) console.log('   ' + u);
  console.log('\nЗупинити: Ctrl+C\n');
});
