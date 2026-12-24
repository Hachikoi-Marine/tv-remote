import http from 'node:http';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import dgram from 'node:dgram';
import crypto from 'node:crypto';
import WebSocket from 'ws';

const PORT = 8090;
const here = (f) => new URL(f, import.meta.url);
const KEYS = new Set(['POWER', 'VOLUP', 'VOLDOWN', 'MUTE', 'CHUP', 'CHDOWN', 'UP', 'DOWN',
  'LEFT', 'RIGHT', 'ENTER', 'RETURN', 'HOME', 'SOURCE'].map((k) => 'KEY_' + k));

// state.json remembers the TV's address and the pairing token it issues.
let state = {};
try { state = JSON.parse(fs.readFileSync(here('state.json'), 'utf8')); } catch {}
const save = () => fs.writeFileSync(here('state.json'), JSON.stringify(state, null, 2));

function lanAddresses() {
  return Object.values(os.networkInterfaces()).flat()
    .filter((a) => a.family === 'IPv4' && !a.internal).map((a) => a.address);
}

function portOpen(host, port, ms = 1200) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    const end = (ok) => { s.destroy(); resolve(ok); };
    s.setTimeout(ms, () => end(false));
    s.on('connect', () => end(true)).on('error', () => end(false));
  });
}

async function identify(ip) {
  try {
    const r = await fetch(`http://${ip}:8001/api/v2/`, { signal: AbortSignal.timeout(3000) });
    const { device } = await r.json();
    if (device?.type !== 'Samsung SmartTV') return false;
    if (state.id && state.id !== device.id) return false; // a different Samsung TV
    Object.assign(state, { ip, id: device.id, mac: device.wifiMac });
    save();
    return true;
  } catch { return false; }
}

// Use the last known address; scan the local /24 if the router moved the TV.
async function findTv() {
  if (state.ip && await portOpen(state.ip, 8001) && await identify(state.ip)) return true;
  const hosts = lanAddresses().flatMap((a) => {
    const base = a.slice(0, a.lastIndexOf('.'));
    return Array.from({ length: 254 }, (_, i) => `${base}.${i + 1}`);
  });
  const open = await Promise.all(hosts.map(async (h) => (await portOpen(h, 8001)) && h));
  for (const h of open) if (h && await identify(h)) return true;
  return false;
}

let socket = null;
let connecting = null;

function openSocket() {
  return new Promise((resolve, reject) => {
    const q = new URLSearchParams({ name: Buffer.from('TV Remote').toString('base64') });
    if (state.token) q.set('token', state.token);
    // The TV uses a self-signed certificate, so it cannot be verified normally.
    const ws = new WebSocket(`wss://${state.ip}:8002/api/v2/channels/samsung.remote.control?${q}`,
      { rejectUnauthorized: false, handshakeTimeout: 5000 });
    const fail = (msg) => { clearTimeout(timer); reject(new Error(msg)); ws.terminate(); };
    const timer = setTimeout(() => fail('Not accepted on the TV. Try again and choose Allow.'), 40000);
    ws.on('message', (raw) => {
      let m;
      try { m = JSON.parse(raw); } catch { return; }
      if (m.event === 'ms.channel.connect') {
        clearTimeout(timer);
        if (m.data?.token) { state.token = String(m.data.token); save(); }
        socket = ws;
        resolve(ws);
      } else if (m.event === 'ms.channel.unauthorized') {
        delete state.token; save();
        fail('The TV refused. Allow "TV Remote" in its Device Connection Manager.');
      } else if (m.event === 'ms.channel.timeOut') {
        fail('Not accepted on the TV. Try again and choose Allow.');
      }
    });
    ws.on('error', () => fail('Could not connect to the TV.'));
    ws.on('close', () => { if (socket === ws) socket = null; fail('The TV closed the connection.'); });
  });
}

function connect() {
  if (socket?.readyState === WebSocket.OPEN) return Promise.resolve(socket);
  connecting ??= (async () => {
    if (!await findTv()) throw Object.assign(new Error('TV is off or not on this network.'), { offline: true });
    return openSocket();
  })().finally(() => { connecting = null; });
  return connecting;
}

function wake() {
  if (!state.mac) throw new Error('Turn the TV on once by hand first.');
  const mac = Buffer.from(state.mac.replace(/[^0-9a-f]/gi, ''), 'hex');
  const packet = Buffer.concat([Buffer.alloc(6, 0xff), ...Array(16).fill(mac)]);
  const targets = ['255.255.255.255', ...lanAddresses().map((a) => a.replace(/\d+$/, '255'))];
  const udp = dgram.createSocket('udp4');
  udp.on('error', () => {});
  udp.bind(() => {
    udp.setBroadcast(true);
    for (const t of targets) udp.send(packet, 9, t);
    setTimeout(() => udp.close(), 500);
  });
}

async function press(key) {
  // A TV that lost power leaves a dead socket behind, so check before a power press.
  if (key === 'KEY_POWER' && socket && !await portOpen(state.ip, 8002)) { socket.terminate(); socket = null; }
  let ws;
  try { ws = await connect(); } catch (e) {
    if (key === 'KEY_POWER' && e.offline) { wake(); return 'Wake signal sent'; }
    throw e;
  }
  await new Promise((resolve, reject) => ws.send(JSON.stringify({
    method: 'ms.remote.control',
    params: { Cmd: 'Click', DataOfCmd: key, Option: 'false', TypeOfRemote: 'SendRemoteKey' },
  }), (e) => (e ? reject(new Error('Lost the TV. Try again.')) : resolve())));
  return '';
}

// Password: this PC never needs one and is the only place it can be set.
const isLocal = (req) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(a, b);
const hash = (password, salt) => crypto.scryptSync(password, salt, 32).toString('hex');
// The cookie is derived from the hash, so changing the password signs everyone out.
const session = () => crypto.createHmac('sha256', state.password.hash).update('session').digest('hex');

function signedIn(req) {
  if (isLocal(req)) return true;
  if (!state.password) return false;
  const cookie = req.headers.cookie?.match(/(?:^|;\s*)tv=([0-9a-f]+)/)?.[1] ?? '';
  return same(Buffer.from(cookie), Buffer.from(session()));
}

const failures = new Map(); // address -> { count, until }
function checkPassword(req, password) {
  const ip = req.socket.remoteAddress;
  const f = failures.get(ip) ?? { count: 0, until: 0 };
  if (f.until > Date.now()) return 'Too many tries. Wait a minute.';
  if (same(Buffer.from(hash(password, state.password.salt)), Buffer.from(state.password.hash))) {
    failures.delete(ip);
    return '';
  }
  f.count++;
  if (f.count >= 5) { f.count = 0; f.until = Date.now() + 60000; }
  failures.set(ip, f);
  return 'Wrong password.';
}

async function readPassword(req) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 2000) throw new Error('Too long');
  }
  const { password } = JSON.parse(body);
  if (typeof password !== 'string') throw new Error('Missing password');
  return password;
}

const server = http.createServer(async (req, res) => {
  const json = (code, body) => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  // Answer only to localhost or a bare IP, so other websites cannot reach this server.
  const host = (req.headers.host ?? '').replace(/:\d+$/, '');
  if (host !== 'localhost' && !net.isIPv4(host)) return json(403, { error: 'Forbidden' });

  if (req.method === 'GET' && req.url === '/') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
    return res.end(fs.readFileSync(here('index.html')));
  }
  if (req.method === 'GET' && req.url === '/session') {
    return json(200, { local: isLocal(req), signedIn: signedIn(req), hasPassword: !!state.password });
  }
  if (req.method === 'POST' && req.headers['x-remote'] === '1' && ['/login', '/password'].includes(req.url)) {
    let password;
    try { password = await readPassword(req); } catch { return json(400, { error: 'Bad request' }); }
    if (req.url === '/password') {
      if (!isLocal(req)) return json(403, { error: 'Set the password on the PC.' });
      if (password.length < 6) return json(400, { error: 'Use at least 6 characters.' });
      const salt = crypto.randomBytes(16).toString('hex');
      state.password = { salt, hash: hash(password, salt) };
      save();
      return json(200, { message: 'Password saved.' });
    }
    if (!state.password) return json(403, { error: 'Set a password on the PC first.' });
    const error = checkPassword(req, password);
    if (error) return json(401, { error });
    res.setHeader('set-cookie', `tv=${session()}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000`);
    return json(200, { message: '' });
  }
  if (!signedIn(req)) return json(401, { error: 'Sign in first.' });
  const key = req.url.match(/^\/key\/(KEY_[A-Z]+)$/)?.[1];
  if (req.method === 'POST' && req.headers['x-remote'] === '1' && KEYS.has(key)) {
    try { return json(200, { message: await press(key) }); }
    catch (e) { return json(502, { error: e.message }); }
  }
  json(404, { error: 'Not found' });
});

server.listen(PORT, () => {
  console.log(`TV remote running.\n  This PC:  http://localhost:${PORT}`);
  for (const a of lanAddresses()) console.log(`  Phone:    http://${a}:${PORT}`);
});
