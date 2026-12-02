// The VJ console. This file wires the pieces together:
//   audio.js    listens and keeps the beat          engine.js   draws the stage
//   net.js      talks to the guests                 sources.js  everything you can put on stage
//   fx.js       the effects rack                    timeline.js the strip along the bottom
//
// The one rule that shapes most of it: nothing changes on stage except on a beat.
// Every tap becomes a "cue" pinned to a beat number, and frame() fires cues as they come due.

import { AudioEngine } from './audio.js';
import { Engine } from './engine.js';
import { FX, FX_INDEX, CATEGORIES, makeFxState, packFx } from './fx.js';
import { Sources, videoSource, canvasSource, builtInSources } from './sources.js';
import { HostNet } from './net.js';
import { Timeline } from './timeline.js';
import { makeKnob } from './knob.js';

// ── small helpers ──────────────────────────────────────────────────────────
const $ = (sel, root = document) => root.querySelector(sel);
const clamp01 = (v) => Math.max(0, Math.min(1, v));
const smooth = (x) => x * x * (3 - 2 * x);

function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') el.className = v;
    else if (k === 'style') el.style.cssText = v;
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, '');
    else if (v !== false && v != null) el.setAttribute(k, v);
  }
  for (const kid of kids.flat()) if (kid != null) el.append(kid);
  return el;
}

function toast(message, tone = '') {
  const el = h('div', { class: `toast ${tone}` }, message);
  $('#toasts').append(el);
  setTimeout(() => el.remove(), 4200);
}

/** A row of mutually exclusive buttons. options: [value, label, title?] */
function segmented(el, options, initial, onPick) {
  el.classList.add('seg');
  options.forEach(([value, label, title]) => {
    el.append(h('button', {
      type: 'button', class: 'seg-btn', title, 'aria-pressed': String(value === initial),
      onclick: () => {
        [...el.querySelectorAll('.seg-btn')].forEach((b, i) => b.setAttribute('aria-pressed', String(options[i][0] === value)));
        onPick(value);
      },
    }, label));
  });
}

// ── the show's vocabulary ──────────────────────────────────────────────────
const TRANSITIONS = ['Cut', 'Fade', 'Wipe', 'Iris', 'Zoom', 'Dice', 'Slide', 'Luma'];
const BLENDS = ['Screen', 'Add', 'Multiply', 'Difference', 'Key'];
const HITS = [
  { id: 'flash', name: 'Flash', beats: 1, code: 'KeyQ' },
  { id: 'blackout', name: 'Blackout', beats: 1, code: 'KeyW' },
  { id: 'invert', name: 'Invert', beats: 1, code: 'KeyE' },
  { id: 'punch', name: 'Punch', beats: 1, code: 'KeyR' },
  { id: 'shake', name: 'Shake', beats: 1, code: 'KeyT' },
  { id: 'glitch', name: 'Glitch', beats: 1, code: 'KeyY' },
  { id: 'spin', name: 'Spin', beats: 4, code: 'KeyU' },
  { id: 'freeze', name: 'Freeze', beats: 2, code: 'KeyI' },
  { id: 'strobe', name: 'Strobe', beats: 4, code: 'KeyO' },
  { id: 'tunnel', name: 'Tunnel', beats: 4, code: 'KeyP' },
  { id: 'rainbow', name: 'Rainbow', beats: 4, code: 'BracketLeft' },
  { id: 'kaleido', name: 'Kaleido', beats: 4, code: 'BracketRight' },
];
const KIND_WORD = { screen: 'screen', camera: 'camera', sketch: 'sketch', image: 'picture', file: 'file', audio: 'audio' };

// ── state ──────────────────────────────────────────────────────────────────
const audio = new AudioEngine();
const sources = new Sources();
const net = new HostNet(sources, audio);
const engine = new Engine($('#out'));
const timeline = new Timeline($('#timeline'), audio);
const fx = makeFxState();
const fxOut = new Float32Array(FX.length * 4);

const state = {
  transType: 1, // index into TRANSITIONS
  transBeats: 1,
  quant: 4, // sources land on every beat (1) or every bar (4)
  stack: false, // "Queue taps": line cues up instead of firing on the next beat
  pulse: 0.6,
  blend: 0,
  layerMix: 0.85,
  guard: true,
  tab: 'distort',
};
const show = { trans: null, layerAmt: 0, layerFade: null };
let cues = []; // upcoming, sorted by beat
let fired = []; // recent, for the timeline
let hits = []; // full-field hits currently playing
let cueId = 0;
let shiftHeld = false;

// ── cues: everything lands on a beat ───────────────────────────────────────
function addCue(kind, data, label, color) {
  const bp = audio.beat();
  const stacked = state.stack || shiftHeld;
  const step = stacked || kind === 'main' || kind === 'layer' ? state.quant : 1;
  let beat = (Math.floor(bp / step) + 1) * step;
  if (stacked) {
    const lastStacked = cues.filter((c) => c.stacked).at(-1);
    if (lastStacked) beat = Math.max(beat, lastStacked.beat + state.quant);
  } else {
    // a fresh tap replaces an un-fired tap of the same sort
    cues = cues.filter((c) => c.stacked || c.kind !== kind || (kind === 'hit' && c.hit !== data.hit) || (kind === 'fx' && c.fx !== data.fx));
  }
  const span = kind === 'main' ? (data.transType ? data.transBeats : 0) : kind === 'hit' ? data.beats : 0;
  cues.push({ id: ++cueId, kind, beat, step, stacked, label, color, span, ...data });
  cues.sort((a, b) => a.beat - b.beat);
  renderQueue();
  refreshTally();
  refreshFx();
}

function cueSource(src) {
  if (!state.stack && !shiftHeld && engine.main === src && !show.trans && !cues.some((c) => c.kind === 'main')) return;
  addCue('main', { srcId: src.id, transType: state.transType, transBeats: state.transBeats }, src.label, 'pink');
}

function cueLayer(src) {
  const dropping = !src || (engine.layer === src && !(show.layerFade && show.layerFade.to === 0));
  addCue('layer', { srcId: dropping ? null : src.id, transBeats: state.transBeats }, dropping ? 'Layer off' : `+ ${src.label}`, 'sky');
}

function cueHit(hit) {
  addCue('hit', { hit: hit.id, beats: hit.beats }, hit.name, 'tang');
}

function toggleFx(i) {
  const stacked = state.stack || shiftHeld;
  const pending = cues.filter((c) => c.kind === 'fx' && c.fx === i);
  if (!stacked && pending.some((c) => !c.stacked)) {
    cues = cues.filter((c) => !(c.kind === 'fx' && c.fx === i && !c.stacked)); // second tap = never mind
    renderQueue();
    return refreshFx();
  }
  const on = !(pending.length ? pending.at(-1).on : fx[i].on);
  const cat = CATEGORIES.find((c) => c.id === FX[i].cat);
  addCue('fx', { fx: i, on }, `${FX[i].name} ${on ? 'on' : 'off'}`, cat.token);
}

function fire(cue) {
  switch (cue.kind) {
    case 'main': {
      const src = sources.get(cue.srcId);
      if (!src) break;
      if (show.trans) finishTransition();
      if (engine.main === src) break;
      engine.next = src;
      show.trans = { start: cue.beat, beats: cue.transType ? cue.transBeats : 0, type: cue.transType };
      if (!show.trans.beats) finishTransition();
      break;
    }
    case 'layer': {
      const beats = Math.max(0.5, cue.transBeats);
      if (cue.srcId) {
        const src = sources.get(cue.srcId);
        if (!src) break;
        engine.layer = src;
        show.layerFade = { start: cue.beat, beats, from: 0, to: 1 };
      } else if (engine.layer) {
        show.layerFade = { start: cue.beat, beats, from: show.layerAmt, to: 0 };
      }
      break;
    }
    case 'hit':
      hits.push({ id: cue.hit, start: cue.beat, beats: cue.beats });
      pressFlash(padEls.get(cue.hit));
      break;
    case 'fx':
      fx[cue.fx].on = cue.on;
      break;
  }
  fired.push({ beat: cue.beat, label: cue.label, color: cue.color });
  if (fired.length > 24) fired.shift();
}

function finishTransition() {
  const old = engine.main;
  engine.main = engine.next || engine.main;
  engine.next = null;
  show.trans = null;
  if (old && old.lost) engine.forget(old.id);
  refreshTally();
}

/** Work out the full-field hits for this instant. */
function evalHits(bp) {
  const H = { flash: 0, black: 0, invert: 0, dim: 0, glitch: 0, zoom: 1, rot: 0, shake: 0, fb: 0, fbZoom: 1, hue: 0, kal: 0 };
  const soft = state.guard;
  hits = hits.filter((hit) => bp < hit.start + hit.beats);
  for (const hit of hits) {
    const x = clamp01((bp - hit.start) / hit.beats);
    switch (hit.id) {
      case 'flash': H.flash = Math.max(H.flash, (1 - x) ** 2 * (soft ? 0.5 : 0.95)); break;
      case 'blackout': H.black = x < 0.85 ? 1 : (1 - x) / 0.15; break;
      case 'invert': H.invert = x < 0.92 ? 1 : (1 - x) / 0.08; break;
      case 'punch': H.zoom *= 1 + 0.5 * (1 - x) ** 3; break;
      case 'shake': H.shake = Math.max(H.shake, (1 - x) * 0.04); break;
      case 'glitch': H.glitch = Math.max(H.glitch, 0.25 + 0.75 * (1 - x)); break;
      case 'spin': H.rot += smooth(x) * Math.PI * 2; break;
      case 'freeze': H.fb = 1; H.fbZoom = 1; break;
      case 'strobe': {
        const lit = (((bp - hit.start) * (soft ? 1 : 2)) % 1) < 0.5;
        if (!lit) H.dim = Math.max(H.dim, soft ? 0.6 : 1);
        break;
      }
      case 'tunnel': {
        const amt = 0.9 * (x > 0.85 ? (1 - x) / 0.15 : 1);
        if (H.fb < amt) { H.fb = amt; H.fbZoom = 1.05; }
        break;
      }
      case 'rainbow': H.hue += x; break;
      case 'kaleido': H.kal = Math.max(H.kal, Math.sin(x * Math.PI) ** 0.6); break;
    }
  }
  return H;
}

// ── frame loop ─────────────────────────────────────────────────────────────
const builtIns = builtInSources();
let lastPerf = performance.now();
let lastBeat = NaN;
let frameNo = 0;

function frame() {
  requestAnimationFrame(frame);
  const perf = performance.now();
  const dt = Math.min(0.1, (perf - lastPerf) / 1000);
  lastPerf = perf;
  frameNo++;
  const now = audio.now();
  const bp = audio.beat();
  const whole = Math.floor(bp);

  // fire whatever has come due
  let firedAny = false;
  while (cues.length && bp >= cues[0].beat) { fire(cues.shift()); firedAny = true; }
  if (firedAny) { renderQueue(); refreshTally(); refreshFx(); }
  if (whole !== lastBeat) { lastBeat = whole; onBeat(whole); }

  // transition and layer fades run on beats too, so they end on the grid
  let trans = 0;
  if (show.trans) {
    const x = (bp - show.trans.start) / show.trans.beats;
    if (x >= 1) finishTransition();
    else trans = show.trans.type === 6 ? smooth(clamp01(x)) : clamp01(x);
  }
  if (show.layerFade) {
    const f = show.layerFade;
    const x = clamp01((bp - f.start) / f.beats);
    show.layerAmt = f.from + (f.to - f.from) * smooth(x);
    if (x >= 1) {
      if (f.to === 0) {
        const old = engine.layer;
        engine.layer = null;
        if (old && old.lost) engine.forget(old.id);
      }
      show.layerFade = null;
      refreshTally();
    }
  }

  // how hard is the music hitting? the real kick, or the beat clock while music is playing
  const beatPulse = Math.exp(-5 * (bp - whole));
  const env = clamp01(Math.max(audio.kick, beatPulse * audio.presence));
  const feel = { bass: audio.bass, mid: audio.mid, high: audio.high, pulse: env, beat: bp };

  // built-in animations: every frame while on stage, now and then for their thumbnails
  builtIns.forEach((src, i) => {
    const onStage = src === engine.main || src === engine.next || src === engine.layer;
    if (onStage || (frameNo + i) % 6 === 0) src.animate(now, feel, onStage ? dt : 0.1);
  });

  packFx(fx, dt, env, fxOut);
  const H = evalHits(bp);
  const t = FX_INDEX.trails * 4;
  let fb = fxOut[t] * (0.5 + 0.47 * fxOut[t + 1]);
  let fbZoom = 1 + (fxOut[t + 2] - 0.5) * 0.12;
  let fbRot = (fxOut[t + 3] - 0.5) * 0.2;
  if (H.fb > fb) { fb = H.fb; fbZoom = H.fbZoom; fbRot = 0; }

  engine.render({
    time: now,
    fx: fxOut,
    trans,
    transType: show.trans ? show.trans.type : 0,
    overlay: engine.layer ? show.layerAmt * state.layerMix : 0,
    blend: state.blend,
    pulse: env * state.pulse,
    zoom: H.zoom,
    rot: H.rot,
    hue: H.hue,
    kal: H.kal,
    fb, fbZoom, fbRot,
    duo: fx[FX_INDEX.duotone].colors,
    shake: [(Math.random() - 0.5) * 2 * H.shake, (Math.random() - 0.5) * 2 * H.shake],
    flash: H.flash,
    black: H.black,
    invert: H.invert,
    dim: H.dim,
    glitch: H.glitch,
  });

  timeline.draw(now, cues, fired);
  if (frameNo % 3 === 0) paintMeters();
  if (frameNo % 12 === 0) paintTempo();
}

// ── on every beat ──────────────────────────────────────────────────────────
const hop = [{ transform: 'translateY(0) scaleY(1)' }, { transform: 'translateY(-22%) scaleY(1.12)', offset: 0.3 }, { transform: 'translateY(0) scaleY(0.9)', offset: 0.75 }, { transform: 'translateY(0) scaleY(1)' }];
const squish = [{ transform: 'scale(1.5, 0.7)' }, { transform: 'scale(0.9, 1.15)', offset: 0.45 }, { transform: 'scale(1)' }];
const quiet = matchMedia('(prefers-reduced-motion: reduce)');

function onBeat(n) {
  const inBar = ((n % 4) + 4) % 4;
  const ms = Math.min(420, audio.clock.period * 800);
  [...$('#beats').children].forEach((dot, i) => dot.classList.toggle('is-now', i === inBar));
  if (!quiet.matches) {
    $('#beats').children[inBar].animate(squish, { duration: ms, easing: 'ease-out' });
    // the wordmark is an eight-step sequencer: one letter hops per beat
    const letter = ((n % 8) + 8) % 8;
    for (const mark of [$('#wordmark'), $('#lobby').hidden ? null : $('#wordmarkBig')]) {
      if (mark && mark.children[letter]) mark.children[letter].animate(hop, { duration: ms, easing: 'ease-out' });
    }
  }
  for (const el of document.querySelectorAll('.cue-in')) {
    const left = Math.max(0, Math.ceil(Number(el.dataset.beat) - audio.beat() - 0.02));
    el.textContent = left <= 1 ? 'next' : `in ${left}`;
  }
  if (net.peers.size) net.send('*', { t: 'beat', n: inBar, bpm: Math.round(audio.clock.bpm * 10) / 10 });
}

function pressFlash(el) {
  if (!el) return;
  el.classList.add('is-firing');
  setTimeout(() => el.classList.remove('is-firing'), 180);
}

// ── sources panel ──────────────────────────────────────────────────────────
const tiles = new Map();

function ownerLine(src) {
  if (src.kind === 'built-in') return 'Built in';
  if (!src.ownerId) return 'This computer';
  return `${src.owner}'s ${KIND_WORD[src.kind] || 'feed'}`;
}

function addTile(src) {
  const tile = h('div', { class: 'tile', dataset: { id: src.id } },
    h('button', { class: 'tile-thumb', type: 'button', title: 'Put on stage', onclick: () => cueSource(src) }, src.el, h('span', { class: 'tile-flag' })),
    h('div', { class: 'tile-meta' },
      h('b', { class: 'tile-name' }, src.label),
      h('span', { class: 'tile-owner' }, ownerLine(src))),
    h('button', { class: 'press tiny tile-layer', type: 'button', title: "Blend on top of what's live", onclick: () => cueLayer(src) }, 'Layer'),
    h('kbd', { class: 'tile-key' }));
  tiles.set(src.id, tile);
  $('#tiles').append(tile);
  if (src.el instanceof HTMLVideoElement) src.el.play().catch(() => {});
  renumberTiles();
  refreshTally();
}

function renumberTiles() {
  [...tiles.values()].forEach((tile, i) => { $('.tile-key', tile).textContent = i < 9 ? String(i + 1) : ''; });
}

sources.addEventListener('add', (e) => addTile(e.detail));
sources.addEventListener('update', (e) => {
  const tile = tiles.get(e.detail.id);
  if (tile) { $('.tile-name', tile).textContent = e.detail.label; $('.tile-owner', tile).textContent = ownerLine(e.detail); }
});
sources.addEventListener('remove', (e) => {
  const src = e.detail;
  const tile = tiles.get(src.id);
  if (tile) tile.remove();
  tiles.delete(src.id);
  cues = cues.filter((c) => c.srcId !== src.id);
  const onStage = [engine.main, engine.next, engine.layer].includes(src);
  if (onStage) toast(`${src.label} left. Holding its last frame until you pick something else.`);
  else engine.forget(src.id);
  renumberTiles();
  renderQueue();
  refreshTally();
});

let lastTally = '';
function refreshTally() {
  const live = new Set();
  const next = new Set();
  const layer = new Set();
  if (engine.main) live.add(engine.main.id);
  if (audio.input.kind === 'guest') live.add(audio.input.id); // lets a DJ's page say "driving the beat"
  if (engine.next) next.add(engine.next.id);
  if (engine.layer && !(show.layerFade && show.layerFade.to === 0)) layer.add(engine.layer.id);
  for (const c of cues) if ((c.kind === 'main' || c.kind === 'layer') && c.srcId) next.add(c.srcId);
  for (const [id, tile] of tiles) {
    const isLive = live.has(id);
    tile.classList.toggle('is-live', isLive);
    tile.classList.toggle('is-layer', layer.has(id));
    tile.classList.toggle('is-next', next.has(id) && !isLive);
    $('.tile-flag', tile).textContent = isLive ? 'Live' : layer.has(id) ? 'Layer' : next.has(id) ? 'Next' : '';
    $('.tile-layer', tile).setAttribute('aria-pressed', String(layer.has(id)));
  }
  $('#liveTag').textContent = engine.main ? `Live: ${engine.main.label}` : 'Nothing live';
  const upcoming = engine.next || sources.get((cues.find((c) => c.kind === 'main') || {}).srcId);
  $('#nextTag').hidden = !upcoming;
  if (upcoming) $('#nextTag').textContent = `Next: ${upcoming.label}`;
  $('#layerTag').hidden = !layer.size;
  if (engine.layer) $('#layerTag').textContent = `Layer: ${engine.layer.label}`;
  $('#dropLayer').disabled = !layer.size;

  // tell the artists who's on (their page shows a tally light)
  const msg = { t: 'tally', live: [...live, ...layer], next: [...next] };
  const key = JSON.stringify(msg);
  if (key !== lastTally && net.peers.size) { lastTally = key; net.send('*', msg); }
}

// files from this computer
async function addLocalFiles(files) {
  for (const file of files) {
    const id = `local:${crypto.randomUUID().slice(0, 8)}`;
    const label = file.name.replace(/\.[^.]+$/, '').slice(0, 40);
    if (file.type.startsWith('video/')) {
      sources.add(videoSource({ id, label, kind: 'file', url: URL.createObjectURL(file) }));
    } else if (file.type.startsWith('image/')) {
      try {
        const src = canvasSource({ id, label, kind: 'file' });
        src.show(await createImageBitmap(file));
        sources.add(src);
      } catch { toast(`Couldn't open ${file.name}.`, 'is-warn'); }
    } else toast(`${file.name} isn't a picture or a video.`, 'is-warn');
  }
}
$('#addFileBtn').onclick = () => $('#filePick').click();
$('#filePick').onchange = (e) => { addLocalFiles(e.target.files); e.target.value = ''; };
const panel = $('#sourcesPanel');
panel.addEventListener('dragover', (e) => { e.preventDefault(); panel.classList.add('is-drop'); });
panel.addEventListener('dragleave', () => panel.classList.remove('is-drop'));
panel.addEventListener('drop', (e) => { e.preventDefault(); panel.classList.remove('is-drop'); addLocalFiles(e.dataTransfer.files); });

// ── transitions, hits, layer ───────────────────────────────────────────────
const padEls = new Map();

function buildMixbar() {
  const types = h('div', { 'aria-label': 'Transition' });
  segmented(types, TRANSITIONS.map((name, i) => [i, name]), state.transType, (v) => { state.transType = v; });
  const lengths = h('div', { 'aria-label': 'Transition length in beats' });
  segmented(lengths, [[0.5, '½'], [1, '1'], [2, '2'], [4, '4']], state.transBeats, (v) => { state.transBeats = v; });
  $('#mixbar').append(h('span', { class: 'label' }, 'Change with'), types, h('span', { class: 'label' }, 'over'), lengths, h('span', { class: 'label' }, 'beats'));

  for (const hit of HITS) {
    const key = hit.code.startsWith('Key') ? hit.code.slice(3) : hit.code === 'BracketLeft' ? '[' : ']';
    const pad = h('button', { class: 'pad', type: 'button', onclick: () => cueHit(hit) }, hit.name, h('kbd', {}, key));
    padEls.set(hit.id, pad);
    $('#pads').append(pad);
  }

  const blend = h('select', { class: 'press', 'aria-label': 'How the layer blends', onchange: (e) => { state.blend = Number(e.target.value); } },
    BLENDS.map((name, i) => h('option', { value: i }, name)));
  $('#side').append(
    h('div', { class: 'side-cell' }, makeKnob({ label: 'Pulse', value: state.pulse, def: 0.6, color: 'var(--tang)', onInput: (v) => { state.pulse = v; } })),
    h('div', { class: 'side-layer' },
      h('span', { class: 'label' }, 'Layer'),
      blend,
      h('button', { class: 'press small', id: 'dropLayer', type: 'button', disabled: true, onclick: () => cueLayer(null) }, 'Drop')),
    h('div', { class: 'side-cell' }, makeKnob({ label: 'Layer mix', value: state.layerMix, def: 0.85, color: 'var(--sky)', onInput: (v) => { state.layerMix = v; } })));
}

// ── effects rack ───────────────────────────────────────────────────────────
const fxRows = [];

function buildRack() {
  for (const cat of CATEGORIES) {
    $('#rackTabs').append(h('button', {
      class: 'rack-tab', type: 'button', role: 'tab', style: `--c:${cat.color}`, dataset: { cat: cat.id },
      'aria-selected': String(cat.id === state.tab), onclick: () => showTab(cat.id),
    }, cat.name, h('i', { class: 'count' })));
  }
  FX.forEach((def, i) => {
    const s = fx[i];
    const cat = CATEGORIES.find((c) => c.id === def.cat);
    const knobs = h('div', { class: 'fx-knobs' }, def.knobs.map((k, ki) => makeKnob({
      label: k.name, value: s.v[ki], def: k.def, steps: k.steps || 0, bipolar: !!k.bipolar, color: cat.color, format: k.names,
      onInput: (v) => { s.v[ki] = v; },
    })));
    if (def.colors) {
      [0, 1].forEach((ci) => knobs.append(h('input', {
        type: 'color', class: 'swatch', value: s.colors[ci], 'aria-label': ci ? 'Light color' : 'Dark color',
        oninput: (e) => { s.colors[ci] = e.target.value; },
      })));
    }
    const react = def.knobs.some((k) => k.react)
      ? h('button', {
        class: 'press tiny fx-react', type: 'button', 'aria-pressed': 'false', title: 'Let the music push this effect',
        onclick: (e) => { s.react = !s.react; e.currentTarget.setAttribute('aria-pressed', String(s.react)); },
      }, 'React')
      : null;
    const row = h('div', { class: 'fx', style: `--c:${cat.color}`, dataset: { cat: def.cat } },
      h('button', { class: 'fx-power', type: 'button', 'aria-pressed': 'false', onclick: () => toggleFx(i) }, h('i', { class: 'led' }), def.name),
      knobs, react);
    fxRows[i] = row;
    $('#rackBody').append(row);
  });
  $('#fxOffBtn').onclick = () => {
    fx.forEach((s) => { s.on = false; });
    cues = cues.filter((c) => c.kind !== 'fx');
    renderQueue();
    refreshFx();
  };
  showTab(state.tab);
}

function showTab(id) {
  state.tab = id;
  for (const tab of $('#rackTabs').children) tab.setAttribute('aria-selected', String(tab.dataset.cat === id));
  fxRows.forEach((row) => { row.hidden = row.dataset.cat !== id; });
}

function refreshFx() {
  const counts = {};
  const chips = [];
  FX.forEach((def, i) => {
    const pending = cues.some((c) => c.kind === 'fx' && c.fx === i);
    fxRows[i].classList.toggle('is-on', fx[i].on);
    fxRows[i].classList.toggle('is-pending', pending);
    $('.fx-power', fxRows[i]).setAttribute('aria-pressed', String(fx[i].on));
    if (fx[i].on) {
      counts[def.cat] = (counts[def.cat] || 0) + 1;
      const cat = CATEGORIES.find((c) => c.id === def.cat);
      chips.push(h('button', { class: 'on-chip', type: 'button', style: `--c:${cat.color}`, title: 'Show this effect', onclick: () => showTab(def.cat) }, def.name));
    }
  });
  for (const tab of $('#rackTabs').children) $('.count', tab).textContent = counts[tab.dataset.cat] || '';
  $('#rackOn').replaceChildren(...(chips.length ? [h('span', { class: 'label' }, 'On now'), ...chips] : [h('span', { class: 'label' }, 'No effects on. Tap one and it starts on the next beat.')]));
}

// ── queue strip ────────────────────────────────────────────────────────────
function renderQueue() {
  const bp = audio.beat();
  const chips = cues.map((c) => {
    const left = Math.max(0, Math.ceil(c.beat - bp - 0.02));
    return h('span', { class: 'cue', style: `--c:var(--${c.color})` },
      h('b', {}, c.label),
      h('i', { class: 'cue-in', dataset: { beat: c.beat } }, left <= 1 ? 'next' : `in ${left}`),
      h('button', { type: 'button', 'aria-label': `Remove ${c.label}`, onclick: () => { cues = cues.filter((x) => x !== c); renderQueue(); refreshTally(); refreshFx(); } }, '×'));
  });
  if (cues.length > 1) chips.push(h('button', { class: 'press tiny', type: 'button', onclick: clearQueue }, 'Clear'));
  $('#queue').replaceChildren(...(chips.length ? chips : [h('span', { class: 'label' }, 'Nothing queued')]));
}
function clearQueue() { cues = []; renderQueue(); refreshTally(); refreshFx(); }

// ── tempo + music input ────────────────────────────────────────────────────
function paintTempo() {
  $('#bpm').textContent = audio.clock.bpm.toFixed(1);
  const speed = audio.mult === 2 ? ' · double time' : audio.mult === 0.5 ? ' · half time' : '';
  $('#bpmNote').textContent = !audio.auto ? 'Set by hand'
    : audio.presence < 0.2 ? 'Waiting for music'
    : audio.lock > 0.45 ? `Locked to the music${speed}` : 'Finding the beat';
  $('#bpmNote').classList.toggle('is-locked', audio.auto && audio.lock > 0.45 && audio.presence >= 0.2);
  $('#autoBtn').setAttribute('aria-pressed', String(audio.auto));
}

function paintMeters() {
  const bars = $('#meters').children;
  bars[0].style.transform = `scaleY(${Math.max(0.04, audio.bass)})`;
  bars[1].style.transform = `scaleY(${Math.max(0.04, audio.mid)})`;
  bars[2].style.transform = `scaleY(${Math.max(0.04, audio.high)})`;
}

function tap() {
  audio.tap();
  pressFlash($('#tapBtn'));
  paintTempo();
}

function buildTransport() {
  $('#tapBtn').onclick = tap;
  $('#autoBtn').onclick = () => { audio.auto = !audio.auto; if (audio.auto) audio.mult = 1; paintTempo(); };
  $('#halfBtn').onclick = () => { audio.scaleTempo(0.5); paintTempo(); };
  $('#dblBtn').onclick = () => { audio.scaleTempo(2); paintTempo(); };
  $('#oneBtn').onclick = () => {
    const k = audio.clock.setDownbeat(audio.now() - audio.offset);
    if (!k) return;
    // beat numbers just shifted by k: move everything pinned to the old numbers
    for (const c of cues) { c.beat -= k; if (c.step === 4) c.beat = Math.ceil(c.beat / 4) * 4; }
    for (const f of fired) f.beat -= k;
    for (const hit of hits) hit.start -= k;
    if (show.trans) show.trans.start -= k;
    if (show.layerFade) show.layerFade.start -= k;
    lastBeat -= k;
    cues.sort((a, b) => a.beat - b.beat);
    renderQueue();
  };
  segmented($('#quantSeg'), [[1, 'Beat', 'Sources change on the next beat'], [4, 'Bar', 'Sources change on the next bar']], state.quant, (v) => { state.quant = v; });
  $('#quantSeg').prepend(h('span', { class: 'label' }, 'Sources land on the next'));
  $('#stackBtn').onclick = (e) => { state.stack = !state.stack; e.currentTarget.setAttribute('aria-pressed', String(state.stack)); };

  $('#knobTrim').replaceWith(makeKnob({
    label: 'Input level', value: 0.5, def: 0.5, color: 'var(--mint)', format: (v) => `${(v * 4).toFixed(1)}×`,
    onInput: (v) => { if (audio.trim) audio.trim.gain.value = v * v * 4; },
  }));
  $('#knobSync').replaceWith(makeKnob({
    label: 'Sync', value: 0.5, def: 0.5, bipolar: true, color: 'var(--mint)', format: (v) => `${Math.round((v - 0.5) * 500)} ms`,
    onInput: (v) => { audio.offset = (v - 0.5) * 0.5; },
  }));
  $('#monBtn').onclick = () => audio.setMonitor(!audio.monitorOn);
  audio.addEventListener('monitor', () => $('#monBtn').setAttribute('aria-pressed', String(audio.monitorOn)));
  audio.addEventListener('input', () => { refreshAudioMenu(); refreshTally(); });
  audio.addEventListener('guest-audio', (e) => {
    const { id, label, added } = e.detail;
    const lobbyPick = $('#lobbyAudio');
    const old = [...lobbyPick.options].find((o) => o.value === `guest:${id}`);
    if (old) old.remove();
    if (added && !audio.ctx) {
      // still in the lobby: offer this sound as the thing to start with
      lobbyPick.prepend(h('option', { value: `guest:${id}` }, label));
      lobbyPick.value = `guest:${id}`;
      toast(`${label} is ready to drive the beat.`);
    } else if (added) {
      const idle = ['none', 'demo'].includes(audio.input.kind);
      if (idle) audio.useGuest(id);
      toast(idle ? `Now listening to ${label}.` : `${label} is ready under "Music from".`);
    }
    refreshAudioMenu();
  });
  $('#audioSel').onchange = (e) => pickAudio(e.target.value);
  $('#audioPick').onchange = async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return refreshAudioMenu();
    try { await audio.useFile(file); } catch { toast(`Couldn't play ${file.name}.`, 'is-warn'); refreshAudioMenu(); }
  };
  if (navigator.mediaDevices) navigator.mediaDevices.addEventListener('devicechange', refreshAudioMenu);
}

async function refreshAudioMenu() {
  const sel = $('#audioSel');
  const opt = (value, label) => h('option', { value }, label);
  const options = [opt('demo', 'Demo beat'), opt('file', 'An audio file…')];
  let devices = [];
  try { devices = await audio.devices(); } catch { /* no permission yet */ }
  if (devices.length) for (const d of devices) options.push(opt(`device:${d.deviceId}`, d.label));
  else options.push(opt('mic', 'A mic or line in…'));
  options.push(opt('display', 'A browser tab or system audio…'));
  for (const [id, g] of audio.guestInputs) options.push(opt(`guest:${id}`, g.label));
  options.push(opt('none', 'Nothing'));
  const cur = audio.input;
  let value = cur.kind === 'demo' ? 'demo' : cur.kind === 'none' ? 'none' : cur.kind === 'device' ? `device:${cur.id}` : cur.kind === 'guest' ? `guest:${cur.id}` : 'current';
  if (value === 'current' || !options.some((o) => o.value === value)) { value = 'current'; options.unshift(opt('current', cur.label)); }
  sel.replaceChildren(...options);
  sel.value = value;
}

async function pickAudio(value) {
  try {
    if (value === 'demo') audio.useDemo();
    else if (value === 'none') audio.useNothing();
    else if (value === 'file') return $('#audioPick').click();
    else if (value === 'mic') await audio.useDevice('');
    else if (value === 'display') await audio.useDisplay();
    else if (value.startsWith('device:')) await audio.useDevice(value.slice(7));
    else if (value.startsWith('guest:')) audio.useGuest(value.slice(6));
  } catch (err) {
    toast(err.name === 'NotAllowedError' ? "The browser didn't get permission for that input." : err.message, 'is-warn');
    refreshAudioMenu();
  }
}

// ── invite, lobby, guests ──────────────────────────────────────────────────
function buildInvite(el) {
  const { urls, code } = net.info;
  if (!urls.length) {
    el.replaceChildren(h('h2', {}, 'No network yet'), h('p', { class: 'hint' }, 'Connect this computer to Wi-Fi or a router, then restart Mishmash so artists have somewhere to join.'));
    return;
  }
  const pick = Math.min(Number(el.dataset.pick || 0), urls.length - 1);
  const url = urls[pick];
  el.replaceChildren(
    h('img', { class: 'qr', alt: 'QR code for the join link', src: `/api/qr.svg?u=${encodeURIComponent(url)}` }),
    h('div', { class: 'invite-text' },
      h('h2', {}, 'Artists join here'),
      h('p', { class: 'join-url' }, url.replace(/\?k=.*/, ''), h('wbr'), h('span', {}, `?k=${code}`)),
      h('p', { class: 'hint' }, 'Same Wi-Fi as this computer. The first visit shows a "not private" warning because the certificate is home-made: choose Advanced, then Proceed.'),
      urls.length > 1
        ? h('p', { class: 'hint' }, 'On more than one network? ', urls.map((u, i) => h('button', {
          class: 'link', type: 'button', 'aria-pressed': String(i === pick), onclick: () => { el.dataset.pick = i; buildInvite(el); },
        }, new URL(u).hostname)))
        : null));
}

function refreshGuests(detail) {
  const n = net.peers.size;
  $('#guestCount').textContent = n === 0 ? 'No artists yet' : n === 1 ? '1 artist here' : `${n} artists here`;
  $('#lobbyGuests').replaceChildren(...[...net.peers.values()].map((p) => h('li', {}, h('b', {}, p.name), p.device ? ` on ${p.device}` : '')));
  $('#lobbyEmpty').hidden = n > 0;
  if (detail && detail.joined) { toast(`${detail.joined.name} joined.`); lastTally = ''; refreshTally(); }
  if (detail && detail.left) toast(`${detail.left.name} left.`);
}

net.addEventListener('info', () => { buildInvite($('#lobbyInvite')); buildInvite($('#dialogInvite')); });
net.addEventListener('guests', (e) => refreshGuests(e.detail));
net.addEventListener('status', (e) => document.body.classList.toggle('is-offline', !e.detail.online));
net.addEventListener('replaced', () => toast('The console was opened in another window. This one has stopped receiving.', 'is-warn'));

$('#inviteBtn').onclick = () => $('#inviteDialog').showModal();
$('#inviteClose').onclick = () => $('#inviteDialog').close();

$('#startBtn').onclick = async () => {
  $('#startBtn').disabled = true;
  try {
    await audio.start();
    const pick = $('#lobbyAudio').value;
    if (pick === 'demo') audio.useDemo();
    else if (pick.startsWith('guest:') && audio.guestInputs.has(pick.slice(6))) audio.useGuest(pick.slice(6));
    else audio.useNothing();
  } catch (err) {
    toast(`Audio couldn't start: ${err.message}`, 'is-warn');
  }
  refreshAudioMenu();
  $('#lobby').hidden = true;
};

// ── output ─────────────────────────────────────────────────────────────────
$('#fullBtn').onclick = () => $('#stage').requestFullscreen().catch(() => {});
$('#popoutBtn').onclick = () => {
  const win = window.open('/output', 'mishmash-output', 'popup,width=960,height=540');
  if (!win) toast('The browser blocked the projector window. Allow pop-ups for this page and try again.', 'is-warn');
};
$('#resSel').onchange = (e) => {
  const [w, hh] = e.target.value.split('x').map(Number);
  engine.setSize(w, hh);
};
$('#guard').onchange = (e) => { state.guard = e.target.checked; };

// ── keyboard ───────────────────────────────────────────────────────────────
window.addEventListener('keydown', (e) => {
  if (e.key === 'Shift') shiftHeld = true;
  if (e.metaKey || e.ctrlKey || e.altKey || e.repeat) return;
  if (e.target.closest('input, select, textarea, dialog')) return;
  if (!$('#lobby').hidden) return;
  if (e.code === 'Space') { e.preventDefault(); return tap(); }
  if (e.code === 'Escape') return clearQueue();
  if (e.code === 'Backquote') return cueLayer(null);
  const digit = /^Digit([1-9])$/.exec(e.code);
  if (digit) {
    const tile = [...tiles.keys()][Number(digit[1]) - 1];
    const src = tile && sources.get(tile);
    if (src) cueSource(src);
    return;
  }
  const hit = HITS.find((x) => x.code === e.code);
  if (hit) { e.preventDefault(); cueHit(hit); }
});
window.addEventListener('keyup', (e) => { if (e.key === 'Shift') shiftHeld = false; });
window.addEventListener('blur', () => { shiftHeld = false; });

// ── go ─────────────────────────────────────────────────────────────────────
for (const id of ['#wordmark', '#wordmarkBig']) $(id).append(...[...'mishmash'].map((ch) => h('span', {}, ch)));
buildMixbar();
buildRack();
buildTransport();
builtIns.forEach((src) => sources.add(src));
engine.main = builtIns[0];
refreshFx();
renderQueue();
refreshTally();
refreshAudioMenu();
refreshGuests();
net.connect();
requestAnimationFrame(frame);

// handy when poking around in the browser's dev tools
window.mishmash = { audio, engine, sources, net, state, show, fx, get cues() { return cues; }, cueSource, cueLayer, cueHit, toggleFx };
