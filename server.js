// 二人零和有限確定完全情報ゲーム — オンライン対戦用の中継サーバー
// ・決められたファイルだけを配信（セキュリティヘッダー付き）
// ・/ws で WebSocket を受け、4文字の部屋コードごとに2人の盤面を中継
// ・部屋はメモリ上にだけ持つ（再起動で消えても、署名つきの合言葉を持つクライアントだけが作り直せる）
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
// 合言葉（トークン）の署名に使う秘密の値。Render では環境変数 SECRET に設定する（render.yaml で自動生成）。
// 未設定のときは起動ごとにランダムになり、再起動後の部屋の復元だけができなくなる。
const SECRET = process.env.SECRET || crypto.randomBytes(32).toString('hex');
if (!process.env.SECRET) console.warn('SECRET が未設定です。再起動すると対局中の部屋を復元できません。');

const LIMIT = {
  payload: 256 * 1024,   // 1メッセージの最大サイズ
  rooms: 2000,           // サーバー全体の部屋数
  connPerIp: 24,         // 1つのIPからの同時接続数
  createPerIp: 30,       // 1つのIPが10分間に作れる部屋数
  msgPer10s: 60,         // 1接続が10秒間に送れるメッセージ数
};

// 配信するのはここに挙げたファイルだけ。リポジトリの一番上に置いたものを優先し、なければ public/ の中を探す
const FILES = { 'index.html': 'text/html; charset=utf-8', 'manifest.webmanifest': 'application/manifest+json', 'favicon.png': 'image/png', 'apple-touch-icon.png': 'image/png', 'icon-192.png': 'image/png', 'icon-512.png': 'image/png', 'icon.svg': 'image/svg+xml' };
const locate = name => [path.join(__dirname, name), path.join(__dirname, 'public', name)].find(f => fs.existsSync(f));

// index.html の中のスクリプトだけを実行許可する CSP（ハッシュで指定するので、注入されたスクリプトや onerror= などは動かない）
let scriptHashes = [];
function loadHashes() {
  const f = locate('index.html');
  if (!f) return;
  const html = fs.readFileSync(f, 'utf8');
  scriptHashes = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => `'sha256-${crypto.createHash('sha256').update(m[1], 'utf8').digest('base64')}'`);
}
loadHashes();
const safeHost = h => (/^[A-Za-z0-9.:-]{1,255}$/.test(h || '') ? h : '');
function secHeaders(req, type) {
  const h = {
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'x-frame-options': 'DENY',
    'cross-origin-opener-policy': 'same-origin',
    'cross-origin-resource-policy': 'same-origin',
    'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  };
  if ((req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https') h['strict-transport-security'] = 'max-age=31536000';
  if (type.startsWith('text/html')) {
    const host = safeHost(req.headers.host);
    h['content-security-policy'] = [
      "default-src 'self'",
      `script-src ${scriptHashes.join(' ') || "'none'"}`,
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "font-src 'self' https://fonts.gstatic.com data:",
      "img-src 'self' data: blob:",
      `connect-src 'self'${host ? ` wss://${host} ws://${host}` : ''}`,
      "manifest-src 'self'",
      "object-src 'none'",
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
    ].join('; ');
  }
  return h;
}

// 接続元IP（Render の前段プロキシが付けるヘッダーを優先）
const ipOf = req => String(req.headers['true-client-ip'] || (req.headers['x-forwarded-for'] || '').split(',').pop() || req.socket.remoteAddress || '').trim().slice(0, 64);

const server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { allow: 'GET, HEAD', 'content-type': 'text/plain' });
    return res.end('method not allowed');
  }
  if (url === '/api/rooms') {
    // 参加者を待っている部屋の一覧（ホストが接続中で、2人目の席が空いている部屋）
    const list = [...rooms.values()]
      .filter(r => r.socks[0] && !r.joined && !r.names[1] && r.sess)
      .sort((a, b) => b.created - a.created)
      .slice(0, 50)
      .map(r => ({ code: r.code, gid: r.sess.gid, host: r.names[0], since: r.created }));
    res.writeHead(200, { ...secHeaders(req, 'application/json'), 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(JSON.stringify({ now: Date.now(), rooms: list }));
  }
  if (url === '/healthz') {
    res.writeHead(200, { 'content-type': 'text/plain', 'cache-control': 'no-store' });
    return res.end('ok');
  }
  const name = url === '/' ? 'index.html' : url.slice(1);
  const file = Object.prototype.hasOwnProperty.call(FILES, name) && locate(name);
  if (!file) {
    res.writeHead(404, { ...secHeaders(req, 'text/plain'), 'content-type': 'text/plain' });
    return res.end('not found');
  }
  res.writeHead(200, { ...secHeaders(req, FILES[name]), 'content-type': FILES[name], 'cache-control': 'no-cache' });
  if (req.method === 'HEAD') return res.end();
  const st = fs.createReadStream(file);
  st.on('error', () => { res.destroy(); });
  st.pipe(res);
});

const rooms = new Map();
const CH = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const newCode = () => {
  let c;
  do c = Array.from(crypto.randomBytes(4), b => CH[b % CH.length]).join('');
  while (rooms.has(c));
  return c;
};
// 合言葉 = 部屋の作成時刻 + HMAC署名。部屋が消えても、正しい署名がなければ席を名乗れない
const sign = (code, seat, created) => `${created.toString(36)}.${crypto.createHmac('sha256', SECRET).update(`${code}|${seat}|${created}`).digest('base64url').slice(0, 32)}`;
function verify(code, seat, token) {
  if (typeof token !== 'string' || token.length > 64 || ![0, 1].includes(seat)) return 0;
  const created = parseInt(token.split('.')[0], 36);
  if (!Number.isSafeInteger(created) || created <= 0) return 0;
  const a = Buffer.from(sign(code, seat, created)), b = Buffer.from(token);
  return a.length === b.length && crypto.timingSafeEqual(a, b) ? created : 0;
}
const clean = s => String(typeof s === 'string' ? s : '').replace(/[\u0000-\u001f\u007f<>"'`&\\]/g, '').trim().slice(0, 8);
// 盤面データは中身を解釈せずに中継する。形と大きさだけを確かめる（中身はクライアント側で検査）
const okSess = s => s && typeof s === 'object' && !Array.isArray(s) && typeof s.gid === 'string' && /^[a-z0-9]{1,16}$/.test(s.gid) && s.s && typeof s.s === 'object' && Array.isArray(s.hist);
const send = (ws, o) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); };
const makeRoom = (code, created) => {
  const r = { code, names: ['', ''], socks: [null, null], joined: false, v: 0, sess: null, t: Date.now(), created: created || Date.now() };
  rooms.set(code, r);
  return r;
};
const roomInfo = r => ({ t: 'room', code: r.code, names: r.names, online: r.socks.map(Boolean) });
const bcast = r => r.socks.forEach(s => send(s, roomInfo(r)));
const fail = (ws, msg, fatal) => send(ws, { t: 'error', msg, fatal: !!fatal });

function detach(ws) {
  const r = ws.room;
  if (!r) return;
  if (r.socks[ws.seat] === ws) r.socks[ws.seat] = null;
  ws.room = null;
  r.t = Date.now();
  if (!r.socks.some(Boolean) && !r.joined) rooms.delete(r.code);
  else bcast(r);
}
function attach(ws, r, seat, name) {
  if (ws.room && ws.room !== r) detach(ws);
  if (name) r.names[seat] = clean(name);
  const old = r.socks[seat];
  if (old && old !== ws) { old.room = null; old.close(4000, 'replaced'); }
  r.socks[seat] = ws;
  ws.room = r;
  ws.seat = seat;
  r.t = Date.now();
  send(ws, { t: 'joined', code: r.code, seat, token: sign(r.code, seat, r.created), v: r.v, sess: r.sess });
  bcast(r);
}

// IPごとの接続数・部屋作成数
const conns = new Map(), creates = new Map();
const wss = new WebSocketServer({
  server, path: '/ws', maxPayload: LIMIT.payload,
  verifyClient: ({ req }, cb) => {
    const ip = ipOf(req);
    if ((conns.get(ip) || 0) >= LIMIT.connPerIp) return cb(false, 429, 'too many connections');
    // 別のサイトに埋め込まれたページからの接続は断る（Origin が同じホストか、Origin なし＝アプリ以外のツール）
    const origin = req.headers.origin;
    if (origin) {
      let oh = '';
      try { oh = new URL(origin).host; } catch { oh = ''; }
      if (oh !== req.headers.host && !/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(oh)) return cb(false, 403, 'forbidden origin');
    }
    cb(true);
  },
});

wss.on('connection', (ws, req) => {
  const ip = ipOf(req);
  conns.set(ip, (conns.get(ip) || 0) + 1);
  ws.ip = ip;
  ws.alive = true;
  ws.bucket = { n: 0, t: Date.now() };
  ws.on('pong', () => { ws.alive = true; });
  ws.on('message', (raw, isBinary) => {
    // 送りすぎる接続は切る
    const now = Date.now();
    if (now - ws.bucket.t > 10000) ws.bucket = { n: 0, t: now };
    if (++ws.bucket.n > LIMIT.msgPer10s) return ws.close(4008, 'rate limit');
    if (isBinary) return;
    let m;
    try { m = JSON.parse(raw.toString('utf8')); } catch { return; }
    if (!m || typeof m !== 'object' || Array.isArray(m)) return;
    try { handle(ws, m); } catch (e) { console.error('message error', e && e.message); }
  });
  ws.on('close', () => {
    const n = (conns.get(ip) || 1) - 1;
    if (n > 0) conns.set(ip, n); else conns.delete(ip);
    const r = ws.room;
    if (r && r.socks[ws.seat] === ws) {
      // 部屋は残す（電波が切れただけなら合言葉で戻れる）。放置された部屋は定期的に掃除する
      r.socks[ws.seat] = null;
      r.t = Date.now();
      bcast(r);
    }
  });
  ws.on('error', () => {});
});

function handle(ws, m) {
  if (m.t === 'create') {
    if (rooms.size >= LIMIT.rooms) return fail(ws, 'サーバーが混み合っています。しばらくしてからもう一度試してください', true);
    const now = Date.now(), c = (creates.get(ws.ip) || []).filter(t => now - t < 600e3);
    if (c.length >= LIMIT.createPerIp) return fail(ws, '部屋を作りすぎです。しばらく待ってください', true);
    if (m.sess != null && !okSess(m.sess)) return fail(ws, '盤面のデータが正しくありません', true);
    c.push(now); creates.set(ws.ip, c);
    const r = makeRoom(newCode());
    r.sess = m.sess || null;
    attach(ws, r, 0, m.name);
  } else if (m.t === 'join') {
    const code = String(m.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
    if (code.length !== 4) return fail(ws, 'その部屋は見つかりません。コードを確かめてください');
    let r = rooms.get(code);
    if (m.token) {
      // 再接続：署名を確かめてから席に戻す。部屋が消えていたら（サーバー再起動）、正しい署名を持つ人だけが作り直せる
      const seat = [0, 1].includes(m.seat) ? m.seat : -1;
      const created = verify(code, seat, m.token);
      if (!created || (r && r.created !== created)) return fail(ws, 'この部屋には戻れませんでした', true);
      if (!r) {
        if (!okSess(m.sess) || rooms.size >= LIMIT.rooms) return fail(ws, '部屋が見つかりません', true);
        r = makeRoom(code, created);
        if (Array.isArray(m.names)) r.names = [clean(m.names[0]), clean(m.names[1])];
        r.joined = !!r.names[1];
      }
      if (seat === 1) r.joined = true;
      if (okSess(m.sess) && (m.v | 0) > r.v) { r.v = m.v | 0; r.sess = m.sess; }
      attach(ws, r, seat, m.name);
    } else {
      if (!r) return fail(ws, 'その部屋は見つかりません。コードを確かめてください');
      if (r.joined || r.names[1]) return fail(ws, 'この部屋はもう満員です');
      r.joined = true;
      attach(ws, r, 1, m.name);
    }
  } else if (m.t === 'state') {
    const r = ws.room;
    if (!r || r.socks[ws.seat] !== ws) return;
    if (!okSess(m.sess)) return;
    if ((m.v | 0) !== r.v + 1) return send(ws, { t: 'state', v: r.v, sess: r.sess });
    r.v = m.v | 0;
    r.sess = m.sess;
    r.t = Date.now();
    send(r.socks[1 - ws.seat], { t: 'state', v: r.v, sess: r.sess });
  } else if (m.t === 'leave') {
    const r = ws.room;
    if (!r) return;
    if (r.socks[ws.seat] === ws) r.socks[ws.seat] = null;
    ws.room = null;
    if (!r.socks.some(Boolean)) rooms.delete(r.code);
    else bcast(r);
  }
  // m.t === 'ping' は何もしない（受信そのものが Render の休止を防ぐ）
}

// 切れた接続の掃除と、放置された部屋・記録の削除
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
  for (const [ip, c] of creates) { const k = c.filter(t => now - t < 600e3); if (k.length) creates.set(ip, k); else creates.delete(ip); }
}, 10 * 60e3);

process.on('uncaughtException', e => console.error('uncaught', e && e.stack));
server.listen(PORT, () => console.log(`boardgame-box listening on ${PORT}`));
