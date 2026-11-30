// 二人零和有限確定完全情報ゲーム — オンライン対戦用の中継サーバー
// ・public/ のページを配信
// ・/ws で WebSocket を受け、4文字の部屋コードごとに2人の盤面を中継
// ・部屋はメモリ上にだけ持つ（再起動で消えても、クライアントが盤面を持って作り直す）
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
// 配信するのはここに挙げたファイルだけ。リポジトリの一番上に置いたものを優先し、なければ public/ の中を探す
const FILES = { 'index.html': 'text/html; charset=utf-8', 'manifest.webmanifest': 'application/manifest+json', 'favicon.png': 'image/png', 'apple-touch-icon.png': 'image/png', 'icon-192.png': 'image/png', 'icon-512.png': 'image/png', 'icon.svg': 'image/svg+xml' };
const locate = name => [path.join(__dirname, name), path.join(__dirname, 'public', name)].find(f => fs.existsSync(f));

const server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (url === '/api/rooms') {
    // 参加者を待っている部屋の一覧（ホストが接続中で、2人目の席が空いている部屋）
    const list = [...rooms.values()]
      .filter(r => r.socks[0] && !r.tokens[1] && !r.names[1] && r.sess)
      .sort((a, b) => b.created - a.created)
      .slice(0, 50)
      .map(r => ({ code: r.code, gid: String(r.sess.gid || '').replace(/[^a-z0-9]/g, '').slice(0, 16), host: r.names[0], since: r.created }));
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(JSON.stringify({ now: Date.now(), rooms: list }));
  }
  if (url === '/healthz') {
    res.writeHead(200, { 'content-type': 'text/plain', 'cache-control': 'no-store' });
    return res.end('ok');
  }
  const name = url === '/' ? 'index.html' : url.slice(1);
  const file = FILES[name] && locate(name);
  if (!file) {
    res.writeHead(404, { 'content-type': 'text/plain' });
    return res.end('not found');
  }
  res.writeHead(200, { 'content-type': FILES[name], 'cache-control': 'no-cache' });
  fs.createReadStream(file).pipe(res);
});

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 1 << 20 });
const rooms = new Map();
const CH = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const newCode = () => {
  let c;
  do c = Array.from(crypto.randomBytes(4), b => CH[b % CH.length]).join('');
  while (rooms.has(c));
  return c;
};
const tok = () => crypto.randomBytes(12).toString('hex');
const clean = s => String(s || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 8);
const send = (ws, o) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); };
const makeRoom = code => {
  const r = { code, names: ['', ''], tokens: [null, null], socks: [null, null], v: 0, sess: null, t: Date.now(), created: Date.now() };
  rooms.set(code, r);
  return r;
};
const roomInfo = r => ({ t: 'room', code: r.code, names: r.names, online: r.socks.map(Boolean) });
const bcast = r => r.socks.forEach(s => send(s, roomInfo(r)));
const fail = (ws, msg, fatal) => send(ws, { t: 'error', msg, fatal: !!fatal });

function attach(ws, r, seat, name) {
  if (name) r.names[seat] = clean(name);
  const old = r.socks[seat];
  if (old && old !== ws) old.close(4000, 'replaced');
  r.socks[seat] = ws;
  ws.room = r;
  ws.seat = seat;
  r.t = Date.now();
  send(ws, { t: 'joined', code: r.code, seat, token: r.tokens[seat], v: r.v, sess: r.sess });
  bcast(r);
}

wss.on('connection', ws => {
  ws.alive = true;
  ws.on('pong', () => { ws.alive = true; });
  ws.on('message', raw => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m !== 'object') return;

    if (m.t === 'create') {
      const r = makeRoom(newCode());
      r.tokens[0] = tok();
      r.sess = m.sess || null;
      attach(ws, r, 0, m.name);
    } else if (m.t === 'join') {
      const code = String(m.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
      let r = rooms.get(code);
      if (m.token) {
        // 再接続。サーバーが再起動して部屋が消えていたら、クライアントの盤面から作り直す
        if (!r) {
          if (!m.sess || ![0, 1].includes(m.seat) || code.length !== 4) return fail(ws, '部屋が見つかりません', true);
          r = makeRoom(code);
          // 相手の名前も戻して、知らない人が空いた席に入れないようにする
          if (Array.isArray(m.names)) r.names = [clean(m.names[0]), clean(m.names[1])];
        }
        let seat = r.tokens.indexOf(m.token);
        if (seat < 0) {
          if ([0, 1].includes(m.seat) && !r.tokens[m.seat]) { seat = m.seat; r.tokens[seat] = m.token; }
          else return fail(ws, 'この部屋には戻れませんでした', true);
        }
        if (m.sess && (m.v | 0) > r.v) { r.v = m.v | 0; r.sess = m.sess; }
        attach(ws, r, seat, m.name);
      } else {
        if (!r) return fail(ws, 'その部屋は見つかりません。コードを確かめてください');
        if (r.tokens[1] || r.names[1]) return fail(ws, 'この部屋はもう満員です');
        r.tokens[1] = tok();
        attach(ws, r, 1, m.name);
      }
    } else if (m.t === 'state') {
      const r = ws.room;
      if (!r) return;
      if ((m.v | 0) !== r.v + 1) return send(ws, { t: 'state', v: r.v, sess: r.sess });
      r.v = m.v | 0;
      r.sess = m.sess;
      r.t = Date.now();
      send(r.socks[1 - ws.seat], { t: 'state', v: r.v, sess: r.sess });
    } else if (m.t === 'leave') {
      const r = ws.room;
      if (!r) return;
      r.socks[ws.seat] = null;
      ws.room = null;
      if (!r.socks.some(Boolean)) rooms.delete(r.code);
      else bcast(r);
    }
    // m.t === 'ping' は何もしない（受信そのものが Render の休止を防ぐ）
  });
  ws.on('close', () => {
    const r = ws.room;
    if (r && r.socks[ws.seat] === ws) {
      r.socks[ws.seat] = null;
      r.t = Date.now();
      bcast(r);
    }
  });
});

// 切れた接続の掃除と、放置された部屋の削除
setInterval(() => {
  wss.clients.forEach(ws => {
    if (!ws.alive) return ws.terminate();
    ws.alive = false;
    ws.ping();
  });
}, 25000);
setInterval(() => {
  const now = Date.now();
  for (const [code, r] of rooms) {
    const empty = !r.socks.some(Boolean);
    if ((empty && now - r.t > 3 * 3600e3) || now - r.t > 24 * 3600e3) rooms.delete(code);
  }
}, 10 * 60e3);

server.listen(PORT, () => console.log(`boardgame-box listening on ${PORT}`));
