#!/usr/bin/env node
'use strict';
/*
 * Mishmash — a networked VJ rig.
 *
 * This file is the whole backend. It runs on the host computer and does three jobs:
 *   1. serves the VJ console to this computer only        → http://localhost:4747
 *   2. serves the join page to everyone on the network    → https://<lan-ip>:4748
 *   3. passes messages between the console and the guests (who's here, WebRTC
 *      handshakes, still images) — live video and audio then flow peer-to-peer.
 *
 * No npm install: everything here is Node built-ins.
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { makeCert } = require('./lib/cert');
const qr = require('./lib/qr');

const PUBLIC = path.join(__dirname, 'public');
const STATE_DIR = path.join(__dirname, '.mishmash');
const HOST_PORT = Number(process.env.HOST_PORT || 4747);
const GUEST_PORT = Number(process.env.GUEST_PORT || 4748);
const FLAGS = new Set(process.argv.slice(2));

const MAX_GUESTS = 40;
const MAX_SOURCES_PER_GUEST = 12;
const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const GUEST_GRACE_MS = 6000; // how long a dropped guest keeps its seat

// ── network + session ──────────────────────────────────────────────────────
function lanAddresses() {
  const found = [];
  for (const list of Object.values(os.networkInterfaces()))
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) found.push(a.address);
  const rank = (a) =>
    /^192\.168\./.test(a) ? 0 : /^10\./.test(a) ? 1 : /^172\.(1[6-9]|2\d|3[01])\./.test(a) ? 2 : /^169\.254\./.test(a) ? 4 : 3;
  return [...new Set(found)].sort((x, y) => rank(x) - rank(y));
}

function newCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no look-alikes
  return Array.from(crypto.randomBytes(4), (b) => alphabet[b % alphabet.length]).join('');
}

function loadSession() {
  const file = path.join(STATE_DIR, 'session.json');
  let s = {};
  try { s = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* first run */ }
  const ips = lanAddresses();
  const expiring = !s.notAfter || new Date(s.notAfter) - Date.now() < 30 * 24 * 3600e3;
  const missingIp = ips.some((ip) => !(s.ips || []).includes(ip));
  if (!s.key || !s.cert || expiring || missingIp) {
    const made = makeCert({ dns: ['localhost', os.hostname()].filter((n) => /^[\w.-]+$/.test(n)), ips: ['127.0.0.1', ...ips] });
    Object.assign(s, made, { ips });
  }
  if (!s.code || FLAGS.has('--new-code')) s.code = newCode();
  if (process.env.CODE) s.code = String(process.env.CODE).toUpperCase();
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(s, null, 2), { mode: 0o600 });
  return s;
}

const session = loadSession();
const joinUrls = () => lanAddresses().map((ip) => `https://${ip}:${GUEST_PORT}/?k=${session.code}`);
const cleanIp = (a) => String(a || '').replace(/^::ffff:/, '');
const isLoopback = (a) => ['127.0.0.1', '::1'].includes(cleanIp(a));

// ── live state ─────────────────────────────────────────────────────────────
/** @type {{res: http.ServerResponse} | null} */
let host = null;
/** id → guest */
const guests = new Map();
/** sid → latest still/frame a guest uploaded */
const frames = new Map();

const push = (res, msg) => { if (res && !res.writableEnded) res.write(`data: ${JSON.stringify(msg)}\n\n`); };
const toHost = (msg) => host && push(host.res, msg);
const guestCard = (g) => ({ id: g.id, name: g.name, device: g.device });

function openStream(res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  if (res.socket) res.socket.setNoDelay(true);
  res.write('retry: 1200\n\n');
}

function attachHost(req, res) {
  openStream(res);
  if (host) { push(host.res, { t: 'replaced' }); host.res.end(); }
  const me = { res };
  host = me;
  push(res, { t: 'welcome', code: session.code, urls: joinUrls(), guests: [...guests.values()].map(guestCard) });
  for (const g of guests.values()) push(g.res, { t: 'host', online: true });
  req.on('close', () => {
    if (host !== me) return;
    host = null;
    for (const g of guests.values()) push(g.res, { t: 'host', online: false });
  });
}

function dropGuest(g) {
  clearTimeout(g.timer);
  if (!guests.delete(g.id)) return;
  for (const sid of g.sids) frames.delete(sid);
  if (g.res && !g.res.writableEnded) g.res.end();
  toHost({ t: 'guest-leave', from: g.id });
}

function attachGuest(req, res, q, isLocal) {
  openStream(res);
  if (!isLocal && String(q.get('k') || '').toUpperCase() !== session.code) {
    push(res, { t: 'denied', reason: 'code' });
    return res.end();
  }
  const name = String(q.get('name') || 'Guest').slice(0, 24);
  const device = String(q.get('device') || '').slice(0, 24);
  let g = guests.get(q.get('resume') || '');
  const resumed = Boolean(g);
  if (g) {
    clearTimeout(g.timer);
    if (g.res && !g.res.writableEnded) g.res.end();
  } else {
    if (guests.size >= MAX_GUESTS) { push(res, { t: 'denied', reason: 'full' }); return res.end(); }
    g = { id: crypto.randomBytes(12).toString('hex'), sids: new Set() };
    guests.set(g.id, g);
  }
  // addr: where the guest is; hostAddr: this computer as that guest sees it.
  // Used to make WebRTC addresses work on networks that block mDNS.
  let addr = cleanIp(req.socket.remoteAddress);
  let hostAddr = cleanIp(req.socket.localAddress);
  if (isLoopback(addr)) addr = hostAddr = lanAddresses()[0] || '';
  Object.assign(g, { name, device, res, addr, hostAddr });
  push(res, { t: 'welcome', id: g.id, resumed, hostOnline: Boolean(host) });
  toHost({ t: resumed ? 'guest-update' : 'guest-join', from: g.id, guest: guestCard(g) });
  req.on('close', () => {
    if (g.res !== res) return; // already replaced by a newer stream
    g.timer = setTimeout(() => dropGuest(g), GUEST_GRACE_MS);
  });
}

// Browsers hide local IPs behind random *.local names. Those names only resolve
// where mDNS works, so we also send a copy with the address we can see ourselves.
function withRealAddress(msg, ip) {
  const c = msg.c && msg.c.candidate;
  if (!c || !ip || !/ [0-9a-f-]+\.local /i.test(c)) return [msg];
  return [msg, { ...msg, c: { ...msg.c, candidate: c.replace(/ [0-9a-f-]+\.local /i, ` ${ip} `) } }];
}

const GUEST_SAYS = new Set(['src-add', 'src-remove', 'reset', 'offer', 'ice', 'rename']);
const HOST_SAYS = new Set(['answer', 'ice', 'tally', 'beat']);

function fromGuest(g, m) {
  if (!m || !GUEST_SAYS.has(m.t)) return;
  if (m.t === 'src-add') {
    if (typeof m.sid !== 'string' || (g.sids.size >= MAX_SOURCES_PER_GUEST && !g.sids.has(m.sid))) return;
    g.sids.add(m.sid);
  } else if (m.t === 'src-remove') {
    g.sids.delete(m.sid);
    frames.delete(m.sid);
  } else if (m.t === 'reset') {
    for (const sid of g.sids) frames.delete(sid);
    g.sids.clear();
  } else if (m.t === 'rename') {
    g.name = String(m.name || 'Guest').slice(0, 24);
    return toHost({ t: 'guest-update', from: g.id, guest: guestCard(g) });
  }
  const out = m.t === 'ice' ? withRealAddress(m, g.addr) : [m];
  for (const o of out) toHost({ ...o, from: g.id });
}

function fromHost(m) {
  if (!m || !HOST_SAYS.has(m.t)) return;
  const { to, ...rest } = m;
  const targets = to === '*' ? [...guests.values()] : [guests.get(to)].filter(Boolean);
  for (const g of targets) {
    const out = rest.t === 'ice' ? withRealAddress(rest, g.hostAddr) : [rest];
    for (const o of out) push(g.res, o);
  }
}

// ── http plumbing ──────────────────────────────────────────────────────────
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.json': 'application/json', '.txt': 'text/plain; charset=utf-8', '.ico': 'image/x-icon',
};
const json = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
};
const text = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(body);
};

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('Body too large'), { status: 413 })); req.destroy(); }
      else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendFile(res, rel) {
  const file = path.normalize(path.join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC + path.sep)) return text(res, 404, 'Not found');
  fs.readFile(file, (err, data) => {
    if (err) return text(res, 404, 'Not found');
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
}

async function api(req, res, url, isLocal) {
  const p = url.pathname;
  const q = url.searchParams;
  const hostOnly = () => (isLocal ? false : (text(res, 403, 'Only the host computer can do that.'), true));

  if (p === '/api/events') {
    if (q.get('role') === 'host') return hostOnly() || attachHost(req, res);
    return attachGuest(req, res, q, isLocal);
  }
  if (p === '/api/send' && req.method === 'POST') {
    const id = q.get('id');
    const g = guests.get(id);
    if (id === 'host' ? hostOnly() : false) return;
    if (id !== 'host' && !g) return json(res, 410, { error: 'gone' });
    const body = JSON.parse((await readBody(req, 512 * 1024)).toString('utf8'));
    for (const m of Array.isArray(body) ? body : [body]) id === 'host' ? fromHost(m) : fromGuest(g, m);
    return json(res, 200, { ok: true });
  }
  if (p === '/api/frame' && req.method === 'POST') {
    const g = guests.get(q.get('id'));
    const sid = q.get('sid');
    if (!g) return json(res, 410, { error: 'gone' });
    if (!g.sids.has(sid)) return json(res, 404, { error: 'unknown source' });
    const buf = await readBody(req, MAX_FRAME_BYTES);
    const v = ((frames.get(sid) || {}).v || 0) + 1;
    frames.set(sid, { buf, v, type: String(req.headers['content-type'] || 'image/jpeg').slice(0, 40) });
    toHost({ t: 'frame', sid, v, from: g.id });
    return json(res, 200, { ok: true });
  }
  if (p === '/api/frame' && req.method === 'GET') {
    if (hostOnly()) return;
    const f = frames.get(q.get('sid'));
    if (!f) return text(res, 404, 'No frame');
    res.writeHead(200, { 'Content-Type': f.type, 'Cache-Control': 'no-store' });
    return res.end(f.buf);
  }
  if (p === '/api/bye') {
    const g = guests.get(q.get('id'));
    if (g) dropGuest(g);
    return json(res, 200, { ok: true });
  }
  if (p === '/api/info') {
    if (hostOnly()) return;
    return json(res, 200, { code: session.code, urls: joinUrls(), guestPort: GUEST_PORT });
  }
  if (p === '/api/qr.svg') {
    if (hostOnly()) return;
    const u = q.get('u') || '';
    if (!/^https:\/\/[\w.:-]+\/\?k=\w+$/.test(u)) return text(res, 400, 'Bad link');
    res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' });
    return res.end(qr.toSvg(u));
  }
  text(res, 404, 'Not found');
}

function handler(localServer) {
  return (req, res) => {
    const url = new URL(req.url, 'http://x');
    const isLocal = localServer && isLoopback(req.socket.remoteAddress);
    let p;
    try { p = decodeURIComponent(url.pathname); } catch { return text(res, 400, 'Bad request'); }
    if (p.includes('\0')) return text(res, 400, 'Bad request');

    if (p.startsWith('/api/')) {
      return api(req, res, url, isLocal).catch((err) => {
        if (!res.headersSent) json(res, err.status || 400, { error: err.message });
        else res.end();
      });
    }
    if (p === '/') return sendFile(res, isLocal ? 'host.html' : 'guest.html');
    if (p === '/guest') return sendFile(res, 'guest.html');
    if (p === '/host' || p === '/output') {
      if (!isLocal) return text(res, 403, `The console only opens on the host computer, at http://localhost:${HOST_PORT}`);
      return sendFile(res, p === '/host' ? 'host.html' : 'output.html');
    }
    sendFile(res, p);
  };
}

// ── go ─────────────────────────────────────────────────────────────────────
const lanServer = https.createServer({ key: session.key, cert: session.cert }, handler(false));
const localServers = ['127.0.0.1', '::1'].map((addr) => ({ addr, server: http.createServer(handler(true)) }));

function listen(server, port, addr, label, optional) {
  return new Promise((resolve) => {
    server.once('error', (err) => {
      if (optional) return resolve(false);
      console.error(`\n  Couldn't open port ${port} for ${label}: ${err.code || err.message}.`);
      console.error(`  Close whatever is using it, or pick another with ${label === 'guests' ? 'GUEST_PORT' : 'HOST_PORT'}=5000 node server.js\n`);
      process.exit(1);
    });
    server.listen(port, addr, () => resolve(true));
  });
}

(async () => {
  await listen(localServers[0].server, HOST_PORT, '127.0.0.1', 'the console');
  await listen(localServers[1].server, HOST_PORT, '::1', 'the console', true);
  await listen(lanServer, GUEST_PORT, '0.0.0.0', 'guests');

  const consoleUrl = `http://localhost:${HOST_PORT}`;
  const urls = joinUrls();
  console.log('\n  Mishmash is up.\n');
  console.log(`  Your console     ${consoleUrl}`);
  if (urls.length) {
    console.log(`  Artists join at  ${urls[0]}`);
    for (const u of urls.slice(1)) console.log(`                   ${u}`);
    console.log(`  Join code        ${session.code}\n`);
    try { console.log(qr.toTerminal(urls[0]).replace(/^/gm, '  ') + '\n'); } catch { /* link too long for a QR */ }
    console.log('  Guests see a "not private" warning the first time (the certificate is');
    console.log('  home-made). They choose Advanced, then Proceed.\n');
  } else {
    console.log('\n  No network found — connect to Wi-Fi or a router so artists can join.\n');
  }

  if (!FLAGS.has('--no-open') && !process.env.NO_OPEN) {
    const [cmd, cmdArgs] =
      process.platform === 'darwin' ? ['open', [consoleUrl]]
      : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', consoleUrl]]
      : ['xdg-open', [consoleUrl]];
    execFile(cmd, cmdArgs, () => {});
  }
})();

// keep every stream warm so dropped guests are noticed quickly
setInterval(() => {
  if (host) host.res.write(': ping\n\n');
  for (const g of guests.values()) if (g.res && !g.res.writableEnded) g.res.write(': ping\n\n');
}, 15000).unref();

process.on('SIGINT', () => { console.log('\n  Show\'s over. Bye!\n'); process.exit(0); });
