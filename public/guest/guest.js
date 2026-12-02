// The artist's side. Join, then send any mix of: a screen or window, a camera,
// pictures, a sketch pad, or sound. Live feeds travel straight to the VJ's computer
// over WebRTC; if that can't connect, they fall back to sending snapshots through
// the host's server ("the slow way") so the show goes on.

const $ = (sel, root = document) => root.querySelector(sel);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') el.className = v;
    else if (k === 'style') el.style.cssText = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, '');
    else if (v !== false && v != null) el.setAttribute(k, v);
  }
  for (const kid of kids.flat()) if (kid != null) el.append(kid);
  return el;
}

const GELS = ['#ff5fa2', '#ffd23f', '#3ddbb4', '#5cc8ff', '#ff8a3d', '#fff4e0'];
const BG = '#0f0b1e';
const touch = matchMedia('(pointer: coarse)').matches;
const media = navigator.mediaDevices;

const me = {
  id: null,
  name: localStorage.getItem('mishmash-name') || '',
  code: (new URLSearchParams(location.search).get('k') || '').toUpperCase(),
};
const needsCode = location.protocol === 'https:'; // on the host computer itself (http://localhost) no code is needed

let es = null;
let retry = 0;
let hostOnline = false;
let pc = null;
let gen = 0; // counts connection attempts so late replies to an old one are ignored
let makingOffer = false;
let needOffer = false;
let linkTimer = 0;
let slowLane = false;
let wasLive = false;
const feeds = new Map();
const tally = { live: new Set(), next: new Set() };

function deviceName() {
  const ua = navigator.userAgent;
  return /iPhone/.test(ua) ? 'an iPhone' : /iPad/.test(ua) ? 'an iPad' : /Android/.test(ua) ? 'an Android' : /Mac/.test(ua) ? 'a Mac' : /Windows/.test(ua) ? 'a PC' : /Linux/.test(ua) ? 'Linux' : '';
}

// ── talking to the host's server ───────────────────────────────────────────
function connect() {
  if (es) es.close();
  const p = new URLSearchParams({ role: 'guest', name: me.name, k: me.code, device: deviceName() });
  if (me.id) p.set('resume', me.id);
  es = new EventSource(`/api/events?${p}`);
  es.onmessage = (e) => handle(JSON.parse(e.data));
  es.onerror = () => {
    es.close();
    setStatus('is-bad', 'Lost the connection. Trying again…');
    clearTimeout(retry);
    retry = setTimeout(connect, 1200);
  };
}

const outbox = [];
let pumping = null;
function send(msg) {
  outbox.push(msg);
  return flush();
}
/** Post queued messages in order. Resolves when the queue is empty. */
function flush() {
  if (pumping) return pumping;
  pumping = (async () => {
    while (outbox.length && me.id) {
      const batch = outbox.splice(0);
      try {
        const res = await fetch(`/api/send?id=${me.id}`, { method: 'POST', body: JSON.stringify(batch) });
        if (res.status === 410) { me.id = null; connect(); } // the server forgot us: rejoin from scratch
      } catch {
        outbox.unshift(...batch);
        await sleep(800);
      }
    }
    pumping = null;
  })();
  return pumping;
}

async function handle(m) {
  switch (m.t) {
    case 'denied':
      es.close();
      showDoor(m.reason === 'full' ? 'The show is full right now.' : "That join code didn't match. Check the VJ's screen and try again.");
      if (m.reason !== 'full') { me.code = ''; $('#codeField').hidden = false; }
      break;
    case 'welcome':
      me.id = m.id;
      hostOnline = m.hostOnline;
      showRoom();
      if (!m.resumed) republishAll(); // new seat: tell the host about everything we're sending
      flush();
      paintStatus();
      paintTally();
      break;
    case 'host':
      hostOnline = m.online;
      if (m.online) republishAll();
      else closeLink();
      paintStatus();
      paintTally();
      break;
    case 'answer':
      if (!pc || m.gen !== gen) break;
      try { await pc.setRemoteDescription({ type: 'answer', sdp: tuneOpus(m.sdp) }); } catch (err) { console.warn(err); }
      makingOffer = false;
      if (needOffer) negotiate();
      break;
    case 'ice':
      if (pc) pc.addIceCandidate(m.c).catch(() => {});
      break;
    case 'tally':
      tally.live = new Set(m.live);
      tally.next = new Set(m.next);
      paintTally();
      break;
    case 'beat': {
      const dot = $('#beat');
      dot.style.background = m.n === 0 ? 'var(--pink)' : 'var(--yuzu)';
      dot.animate([{ transform: 'scale(1.7, 0.7)' }, { transform: 'scale(0.9, 1.15)', offset: 0.45 }, { transform: 'scale(1)' }], { duration: 300, easing: 'ease-out' });
      $('#bpm').textContent = `${m.bpm} bpm`;
      break;
    }
  }
}

// ── the direct link to the VJ's computer ───────────────────────────────────
function link() {
  if (pc) return pc;
  pc = new RTCPeerConnection({ iceServers: [] }); // same network, so no relay servers needed
  pc.onicecandidate = (e) => e.candidate && send({ t: 'ice', c: e.candidate.toJSON() });
  pc.onnegotiationneeded = negotiate;
  pc.onconnectionstatechange = () => {
    if (!pc) return;
    if (pc.connectionState === 'connected') {
      clearTimeout(linkTimer);
      for (const f of feeds.values()) (f.senders || []).forEach(tuneSender);
    } else if (pc.connectionState === 'failed') takeSlowLane();
  };
  clearTimeout(linkTimer);
  linkTimer = setTimeout(() => { if (pc && pc.connectionState !== 'connected') takeSlowLane(); }, 9000);
  return pc;
}

async function negotiate() {
  if (!pc) return;
  if (makingOffer) { needOffer = true; return; }
  makingOffer = true;
  needOffer = false;
  try {
    await pc.setLocalDescription(await pc.createOffer());
    send({ t: 'offer', sdp: pc.localDescription.sdp, gen });
  } catch (err) {
    console.warn(err);
    makingOffer = false;
  }
}

function closeLink() {
  clearTimeout(linkTimer);
  if (pc) {
    pc.onnegotiationneeded = pc.onconnectionstatechange = pc.onicecandidate = null;
    pc.close();
    pc = null;
  }
  makingOffer = needOffer = false;
  gen++;
}

/** Ask for music-grade stereo instead of the default phone-call voice settings. */
function tuneOpus(sdp) {
  const map = /a=rtpmap:(\d+) opus\/48000\/2/i.exec(sdp);
  if (!map) return sdp;
  return sdp.replace(new RegExp(`a=fmtp:${map[1]} ([^\\r\\n]*)`), (line, params) => (/stereo=/.test(params) ? line : `${line};stereo=1;maxaveragebitrate=192000`));
}

async function tuneSender(sender) {
  if (!sender.track || sender.track.kind !== 'video') return;
  try {
    const p = sender.getParameters();
    if (!p.encodings || !p.encodings.length) return;
    p.encodings[0].maxBitrate = 6_000_000;
    p.degradationPreference = 'maintain-framerate';
    await sender.setParameters(p);
  } catch { /* the browser's defaults are fine */ }
}

function takeSlowLane() {
  if (slowLane) return;
  slowLane = true;
  republishAll();
  paintStatus();
}

// ── publishing feeds ───────────────────────────────────────────────────────
const describe = (f) => ({
  t: 'src-add', sid: f.sid, kind: f.kind, label: f.label, mode: f.mode,
  streamId: f.stream ? f.stream.id : null,
  video: f.kind !== 'audio',
  audio: Boolean(f.mode === 'rtc' && f.stream && f.stream.getAudioTracks().length),
});

function publish(f) {
  if (!me.id || !hostOnline) return;
  f.mode = f.kind === 'image' ? 'still' : slowLane ? 'frames' : 'rtc';
  if (f.mode === 'frames' && f.kind === 'audio') { f.mode = null; return; } // sound can't go the slow way
  send(describe(f));
  if (f.mode === 'rtc') {
    link();
    f.senders = f.stream.getTracks().map((t) => pc.addTrack(t, f.stream));
  } else if (f.mode === 'still') uploadStill(f);
  else startSnapshots(f);
}

function republishAll() {
  closeLink();
  if (!me.id || !hostOnline) return;
  send({ t: 'reset' });
  for (const f of feeds.values()) {
    clearInterval(f.timer);
    f.senders = null;
    publish(f);
  }
  paintTally();
}

async function uploadStill(f) {
  await flush(); // the host has to hear about the feed before its picture arrives
  for (let i = 0; i < 4; i++) {
    try {
      const res = await fetch(`/api/frame?id=${me.id}&sid=${f.sid}`, { method: 'POST', headers: { 'Content-Type': 'image/jpeg' }, body: f.blob });
      if (res.ok) return;
    } catch { /* try again */ }
    await sleep(500);
  }
}

function startSnapshots(f) {
  const canvas = document.createElement('canvas');
  const g = canvas.getContext('2d');
  let busy = false;
  clearInterval(f.timer);
  f.timer = setInterval(() => {
    const v = f.view;
    const w = v.videoWidth || v.width;
    const hh = v.videoHeight || v.height;
    if (!w || busy || !me.id || document.hidden) return;
    const s = Math.min(1, 960 / w);
    canvas.width = Math.round(w * s);
    canvas.height = Math.round(hh * s);
    g.drawImage(v, 0, 0, canvas.width, canvas.height);
    busy = true;
    canvas.toBlob(async (blob) => {
      try { await fetch(`/api/frame?id=${me.id}&sid=${f.sid}`, { method: 'POST', headers: { 'Content-Type': 'image/jpeg' }, body: blob }); } catch { /* skip this one */ }
      busy = false;
    }, 'image/jpeg', 0.7);
  }, 100);
}

function makeFeed({ kind, label, stream = null, view, blob = null, wide = false, bar = [], below = null, cleanup = null }) {
  const sid = (crypto.randomUUID ? crypto.randomUUID() : String(Math.random())).replace(/\D/g, '').slice(0, 6) + Date.now().toString(36);
  const tallyEl = h('span', { class: 'tally' });
  const f = { sid, kind, label, stream, view, blob, cleanup, tallyEl, senders: null, mode: null, timer: 0 };
  const name = h('input', {
    value: label, maxlength: 40, 'aria-label': 'Name the VJ sees for this',
    onchange: () => { f.label = name.value.trim() || label; if (f.mode) send(describe(f)); },
  });
  f.el = h('article', { class: `feed${wide ? ' is-wide' : ''}` },
    h('div', { class: `feed-view${kind === 'audio' ? ' is-sound' : ''}` }, view, tallyEl),
    h('div', { class: 'feed-bar' }, name, bar, h('button', { class: 'press small', type: 'button', onclick: () => removeFeed(f) }, 'Stop')),
    below);
  feeds.set(sid, f);
  $('#feeds').prepend(f.el);
  publish(f);
  paintTally();
  stayAwake();
  return f;
}

function removeFeed(f) {
  if (!feeds.delete(f.sid)) return;
  clearInterval(f.timer);
  if (f.senders && pc) for (const s of f.senders) { try { pc.removeTrack(s); } catch { /* already gone */ } }
  if (f.stream) f.stream.getTracks().forEach((t) => t.stop());
  if (f.cleanup) f.cleanup();
  f.el.remove();
  if (f.mode) send({ t: 'src-remove', sid: f.sid });
  paintTally();
}

function preview(stream) {
  const v = document.createElement('video');
  v.muted = true;
  v.playsInline = true;
  v.autoplay = true;
  v.srcObject = stream;
  v.play().catch(() => {});
  return v;
}

/** Swap one live track for another without interrupting the link. */
async function swapTrack(f, old, fresh) {
  const sender = (f.senders || []).find((s) => s.track === old);
  if (sender) await sender.replaceTrack(fresh);
  f.stream.removeTrack(old);
  f.stream.addTrack(fresh);
}

function complain(err, what) {
  if (err && err.name === 'AbortError') return;
  const text = err && err.name === 'NotAllowedError' ? `The browser didn't allow ${what}. Allow it for this page and try again.`
    : err && err.name === 'NotFoundError' ? `Couldn't find ${what} on this device.`
    : `Couldn't start ${what}: ${err && err.message ? err.message : 'unknown problem'}`;
  setStatus('is-bad', text);
  setTimeout(paintStatus, 5000);
}

// ── the five things you can send ───────────────────────────────────────────
$('#addScreen').onclick = async () => {
  let stream;
  try { stream = await media.getDisplayMedia({ video: { frameRate: { ideal: 30 } }, audio: true }); } catch (err) { return complain(err, 'screen sharing'); }
  const track = stream.getVideoTracks()[0];
  track.contentHint = 'motion';
  const f = makeFeed({ kind: 'screen', label: 'Screen', stream, view: preview(stream) });
  track.addEventListener('ended', () => removeFeed(f));
};

$('#addCamera').onclick = async () => {
  let facing = touch ? 'environment' : 'user';
  const open = () => media.getUserMedia({ video: { facingMode: facing, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false });
  let stream;
  try { stream = await open(); } catch (err) { return complain(err, 'the camera'); }
  const view = preview(stream);
  const flip = touch ? h('button', { class: 'press small', type: 'button' }, 'Flip') : null;
  const f = makeFeed({ kind: 'camera', label: 'Camera', stream, view, bar: [flip] });
  if (flip) {
    flip.onclick = async () => {
      const old = stream.getVideoTracks()[0];
      old.stop(); // phones can't open both cameras at once
      facing = facing === 'user' ? 'environment' : 'user';
      try {
        await swapTrack(f, old, (await open()).getVideoTracks()[0]);
        view.srcObject = stream;
      } catch (err) { complain(err, 'the other camera'); }
    };
  }
};

async function addPictures(files) {
  for (const file of files) {
    if (!file.type.startsWith('image/')) continue;
    try {
      const bmp = await createImageBitmap(file);
      const s = Math.min(1, 1920 / Math.max(bmp.width, bmp.height));
      const c = document.createElement('canvas');
      c.width = Math.round(bmp.width * s);
      c.height = Math.round(bmp.height * s);
      c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
      const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.9));
      const img = h('img', { alt: '', src: URL.createObjectURL(blob) });
      const label = (file.name || 'Picture').replace(/\.[^.]+$/, '').slice(0, 40) || 'Picture';
      makeFeed({ kind: 'image', label, view: img, blob, cleanup: () => URL.revokeObjectURL(img.src) });
    } catch (err) { complain(err, file.name || 'that picture'); }
  }
}
$('#addPictures').onclick = () => $('#pickPictures').click();
$('#pickPictures').onchange = (e) => { addPictures(e.target.files); e.target.value = ''; };
addEventListener('paste', (e) => { if (!$('#room').hidden && e.clipboardData.files.length) addPictures(e.clipboardData.files); });
addEventListener('dragover', (e) => e.preventDefault());
addEventListener('drop', (e) => { e.preventDefault(); if (!$('#room').hidden) addPictures(e.dataTransfer.files); });

$('#addSketch').onclick = () => {
  const W = 1280;
  const H = 720;
  const pad = h('canvas', { class: 'pad', width: W, height: H });
  const g = pad.getContext('2d');
  const wipe = () => { g.fillStyle = BG; g.fillRect(0, 0, W, H); };
  wipe();
  const brush = { color: GELS[0], size: 14, copies: 1, fade: false };
  const last = new Map();
  let alive = true;

  const point = (e) => {
    const r = pad.getBoundingClientRect();
    return [((e.clientX - r.left) / r.width) * W, ((e.clientY - r.top) / r.height) * H];
  };
  const stroke = (a, b) => {
    g.strokeStyle = brush.color === 'rainbow' ? `hsl(${(performance.now() / 6) % 360} 95% 62%)` : brush.color;
    g.lineWidth = brush.size;
    g.lineCap = 'round';
    for (let k = 0; k < brush.copies; k++) {
      g.save();
      g.translate(W / 2, H / 2);
      g.rotate((k / brush.copies) * Math.PI * 2);
      g.beginPath();
      g.moveTo(a[0] - W / 2, a[1] - H / 2);
      g.lineTo(b[0] - W / 2, b[1] - H / 2);
      g.stroke();
      g.restore();
    }
  };
  pad.addEventListener('pointerdown', (e) => {
    pad.setPointerCapture(e.pointerId);
    const p = point(e);
    last.set(e.pointerId, p);
    stroke(p, [p[0] + 0.01, p[1]]);
    e.preventDefault();
  });
  pad.addEventListener('pointermove', (e) => {
    const from = last.get(e.pointerId);
    if (!from) return;
    let a = from;
    for (const ev of e.getCoalescedEvents ? e.getCoalescedEvents() : [e]) {
      const b = point(ev);
      stroke(a, b);
      a = b;
    }
    last.set(e.pointerId, a);
  });
  const lift = (e) => last.delete(e.pointerId);
  pad.addEventListener('pointerup', lift);
  pad.addEventListener('pointercancel', lift);

  // repaint a little every frame: fading if asked, and always enough to keep video flowing
  (function tick() {
    if (!alive) return;
    if (brush.fade) { g.fillStyle = 'rgba(15, 11, 30, 0.045)'; g.fillRect(0, 0, W, H); }
    else { g.fillStyle = BG; g.fillRect(0, 0, 1, 1); }
    requestAnimationFrame(tick);
  })();

  const inks = [...GELS, 'rainbow'].map((c, i) => h('button', {
    class: 'ink', type: 'button', 'aria-label': c === 'rainbow' ? 'Rainbow ink' : `Ink ${i + 1}`, 'aria-pressed': String(i === 0),
    style: `--c:${c === 'rainbow' ? 'conic-gradient(#ff5fa2, #ffd23f, #3ddbb4, #5cc8ff, #ff5fa2)' : c}`,
    onclick: (e) => { brush.color = c; inks.forEach((b) => b.setAttribute('aria-pressed', String(b === e.currentTarget))); },
  }));
  const sizes = [['Fine', 5], ['Medium', 14], ['Fat', 38]].map(([name, px]) => h('button', {
    class: 'press', type: 'button', 'aria-pressed': String(px === 14),
    onclick: (e) => { brush.size = px; sizes.forEach((b) => b.setAttribute('aria-pressed', String(b === e.currentTarget))); },
  }, name));
  const copies = [1, 2, 4, 6, 8];
  const tools = h('div', { class: 'tools' }, inks, sizes,
    h('button', { class: 'press', type: 'button', onclick: (e) => { brush.copies = copies[(copies.indexOf(brush.copies) + 1) % copies.length]; e.currentTarget.textContent = brush.copies === 1 ? 'Symmetry off' : `Symmetry ×${brush.copies}`; } }, 'Symmetry off'),
    h('button', { class: 'press', type: 'button', 'aria-pressed': 'false', onclick: (e) => { brush.fade = !brush.fade; e.currentTarget.setAttribute('aria-pressed', String(brush.fade)); } }, 'Fade away'),
    h('button', { class: 'press', type: 'button', onclick: wipe }, 'Wipe clean'));

  const stream = pad.captureStream(30);
  stream.getVideoTracks()[0].contentHint = 'motion';
  makeFeed({ kind: 'sketch', label: 'Sketch', stream, view: pad, wide: true, below: tools, cleanup: () => { alive = false; } });
};

$('#addSound').onclick = async () => {
  const open = (deviceId) => media.getUserMedia({
    audio: { deviceId: deviceId ? { exact: deviceId } : undefined, echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: { ideal: 2 } },
  });
  let stream;
  try { stream = await open(); } catch (err) { return complain(err, 'the microphone or line in'); }

  // a level meter, so you can see something is going out
  const fill = h('i');
  const actx = new AudioContext();
  const analyser = actx.createAnalyser();
  analyser.fftSize = 1024;
  let node = actx.createMediaStreamSource(stream);
  node.connect(analyser);
  const buf = new Float32Array(1024);
  let alive = true;
  (function meter() {
    if (!alive) return;
    analyser.getFloatTimeDomainData(buf);
    let peak = 0;
    for (let i = 0; i < buf.length; i++) peak = Math.max(peak, Math.abs(buf[i]));
    fill.style.transform = `scaleX(${Math.min(1, peak * 1.3)})`;
    requestAnimationFrame(meter);
  })();

  const picker = h('select', { class: 'press small', 'aria-label': 'Which input' });
  const current = stream.getAudioTracks()[0];
  for (const d of (await media.enumerateDevices()).filter((x) => x.kind === 'audioinput' && x.label)) {
    picker.append(h('option', { value: d.deviceId, selected: d.deviceId === current.getSettings().deviceId }, d.label));
  }
  const f = makeFeed({
    kind: 'audio', label: 'Sound', stream, view: h('div', { class: 'level' }, fill), bar: [picker],
    below: h('p', { class: 'feed-note' }, 'The VJ picks this under "Music from". Plug the mixer into this device\'s line in for the cleanest beat.'),
    cleanup: () => { alive = false; actx.close(); },
  });
  picker.onchange = async () => {
    const old = stream.getAudioTracks()[0];
    try {
      const fresh = (await open(picker.value)).getAudioTracks()[0];
      await swapTrack(f, old, fresh);
      old.stop();
      node.disconnect();
      node = actx.createMediaStreamSource(stream);
      node.connect(analyser);
    } catch (err) { complain(err, 'that input'); }
  };
};

// ── what the page shows ────────────────────────────────────────────────────
function setStatus(tone, text, button) {
  const el = $('#status');
  el.className = `status ${tone}`;
  el.replaceChildren(text, button || '');
}

function paintStatus() {
  if (!hostOnline) return setStatus('', "You're in. Waiting for the VJ to open the console.");
  if (slowLane) {
    return setStatus('', 'Connected the slow way: about ten pictures a second, and no sound.',
      h('button', { class: 'press small', type: 'button', onclick: () => { slowLane = false; republishAll(); paintStatus(); } }, 'Try the fast way again'));
  }
  setStatus('is-good', "You're in the show. The VJ can see whatever you send.");
}

function paintTally() {
  let anyLive = false;
  for (const f of feeds.values()) {
    const live = hostOnline && tally.live.has(f.sid);
    const next = hostOnline && !live && tally.next.has(f.sid);
    f.el.classList.toggle('is-live', live);
    f.el.classList.toggle('is-next', next);
    f.tallyEl.textContent = !hostOnline ? 'Waiting for the VJ'
      : f.kind === 'audio' ? (slowLane ? 'Not sending' : live ? 'Driving the beat' : 'Sending')
      : live ? 'On screen now' : next ? 'Up next' : 'In the wings';
    if (live && f.kind !== 'audio') anyLive = true;
  }
  $('#onair').hidden = !anyLive;
  if (anyLive && !wasLive && navigator.vibrate) navigator.vibrate(60);
  wasLive = anyLive;
  $('#emptyHint').hidden = feeds.size > 0;
}

let wakeLock = null;
async function stayAwake() {
  try {
    if ('wakeLock' in navigator && !wakeLock) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    }
  } catch { /* not allowed right now */ }
}
document.addEventListener('visibilitychange', () => { if (!document.hidden && feeds.size) stayAwake(); });

function showDoor(error) {
  $('#door').hidden = false;
  $('#room').hidden = true;
  $('#doorError').hidden = !error;
  $('#doorError').textContent = error || '';
  $('#nameInput').value = me.name;
}
function showRoom() {
  $('#door').hidden = true;
  $('#room').hidden = false;
  $('#renameBtn').textContent = me.name;
}

$('#joinForm').onsubmit = (e) => {
  e.preventDefault();
  me.name = $('#nameInput').value.trim().slice(0, 24) || 'Guest';
  localStorage.setItem('mishmash-name', me.name);
  if (!$('#codeField').hidden) me.code = $('#codeInput').value.trim().toUpperCase();
  if (me.id) { send({ t: 'rename', name: me.name }); return showRoom(); } // already in: just a new name
  connect();
};
$('#renameBtn').onclick = () => showDoor();
addEventListener('pagehide', () => { if (me.id) navigator.sendBeacon(`/api/bye?id=${me.id}`); });

for (const id of ['#wordmark', '#wordmarkSmall']) $(id).append(...[...'mishmash'].map((ch) => h('span', {}, ch)));
$('#codeField').hidden = !needsCode || Boolean(me.code);
$('#nameInput').value = me.name;
if (!media || !media.getDisplayMedia || touch) $('#addScreen').hidden = true;
if (!media) { $('#addCamera').hidden = true; $('#addSound').hidden = true; }

// handy when poking around in dev tools
window.mishmashGuest = { me, feeds, get pc() { return pc; }, get slowLane() { return slowLane; }, takeSlowLane };
