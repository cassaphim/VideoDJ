// Everything that listens: picks where the music comes from, keeps a rolling picture
// of the waveform, follows the beat, and reports how hard the low / mid / high end is hitting.

import { BeatClock, TempoTracker } from './beat.js';

const RING_SECONDS = 24;
const clamp01 = (v) => Math.max(0, Math.min(1, v));

export class AudioEngine extends EventTarget {
  constructor() {
    super();
    this.clock = new BeatClock(120);
    this.auto = true; // follow the music's tempo automatically
    this.mult = 1; // run at half (0.5) or double (2) the tempo that's heard
    this.offset = 0; // seconds; shifts visuals earlier (−) or later (+) than the detected beat
    this.rate = 200;
    this.ring = null;
    this.head = 0;
    this.tHead = 0;
    this.bass = this.mid = this.high = this.level = this.kick = this.presence = 0;
    this.lock = 0; // 0…1 how sure the tracker is
    this.input = { kind: 'none', label: 'Nothing' };
    this.guestInputs = new Map();
    this.monitorOn = false;
    this.timeOffset = 0;
    this.#makeRing();
  }

  #makeRing() {
    const n = Math.round(this.rate * RING_SECONDS);
    this.ring = { n, min: new Float32Array(n), max: new Float32Array(n), low: new Float32Array(n), mid: new Float32Array(n), high: new Float32Array(n) };
    this.head = 0;
  }

  /** Must be called from a click: browsers only start audio on a user gesture. */
  async start() {
    if (this.ctx) return this.ctx.resume();
    const ctx = (this.ctx = new AudioContext({ latencyHint: 'interactive' }));
    await ctx.audioWorklet.addModule('/host/worklet.js');
    this.trim = ctx.createGain();
    this.monitor = ctx.createGain();
    this.monitor.gain.value = 0;
    this.analyzer = new AudioWorkletNode(ctx, 'mishmash-analyzer', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 2, channelCountMode: 'explicit' });
    const mute = ctx.createGain();
    mute.gain.value = 0;
    this.trim.connect(this.analyzer).connect(mute).connect(ctx.destination); // keeps the analyzer running
    this.trim.connect(this.monitor).connect(ctx.destination);
    this.analyzer.port.onmessage = (e) => this.#ingest(e.data);
    this.peak = [1e-4, 1e-4, 1e-4];
    this.comp = [[0, 0], [0, 0], [0, 0]];
    this.strikes = 0;
    setInterval(() => this.#follow(), 500);
    await ctx.resume();
  }

  /** "Now" on the audio clock, smooth enough to animate with. */
  now() {
    const perf = performance.now() / 1000;
    if (this.ctx && this.ctx.state === 'running') {
      const target = this.ctx.currentTime - perf;
      if (Math.abs(target - this.timeOffset) > 0.05) this.timeOffset = target;
      else this.timeOffset += (target - this.timeOffset) * 0.02;
    }
    return perf + this.timeOffset;
  }

  /** Beat position the visuals should use right now. */
  beat() { return this.clock.pos(this.now() - this.offset); }

  #ingest(msg) {
    if (msg.rate) {
      if (Math.abs(msg.rate - this.rate) > 0.01) { this.rate = msg.rate; this.#makeRing(); }
      this.tracker = new TempoTracker(this.rate);
      return;
    }
    const { data, t } = msg;
    const r = this.ring;
    const hops = data.length / 5;
    const release = Math.exp(-1 / (this.rate * 0.14));
    const agc = Math.exp(-1 / (this.rate * 8));
    for (let h = 0; h < hops; h++) {
      const o = h * 5;
      const i = this.head;
      r.min[i] = data[o];
      r.max[i] = data[o + 1];
      const band = [Math.sqrt(data[o + 2]), Math.sqrt(data[o + 3]), Math.sqrt(data[o + 4])];
      let onset = 0;
      let lowRise = 0;
      const norm = [0, 0, 0];
      for (let b = 0; b < 3; b++) {
        // automatic gain: remember recent loudness so quiet and hot inputs behave alike
        this.peak[b] = Math.max(this.peak[b] * agc, band[b], 2e-4);
        norm[b] = band[b] / this.peak[b];
        const c = Math.log1p(40 * norm[b]);
        const rise = c - this.comp[b][0];
        if (b === 0) lowRise = rise;
        if (rise > 0) onset += rise * (b === 0 ? 1.6 : b === 1 ? 1 : 0.6);
        this.comp[b][0] = this.comp[b][1];
        this.comp[b][1] = c;
      }
      r.low[i] = norm[0];
      r.mid[i] = norm[1];
      r.high[i] = norm[2];
      this.head = (i + 1) % r.n;
      this.bass = Math.max(this.bass * release, norm[0]);
      this.mid = Math.max(this.mid * release, norm[1]);
      this.high = Math.max(this.high * release, norm[2]);
      const loud = Math.max(Math.abs(data[o]), Math.abs(data[o + 1]));
      this.level = Math.max(this.level * release, loud);
      this.presence += ((loud > 0.004 ? 1 : 0) - this.presence) * 0.01;
      this.kick = Math.max(this.kick * release, clamp01(lowRise * 0.9));
      if (this.tracker) this.tracker.push(onset, t - (hops - 1 - h) / this.rate);
    }
    this.tHead = t;
  }

  /** Twice a second: ask the tracker what it hears and ease the clock toward it. */
  #follow() {
    if (!this.tracker) return;
    const est = this.tracker.analyze();
    this.lock = est ? est.confidence : 0;
    this.estimate = est;
    if (!est || !this.auto || est.confidence < 0.3) return;
    const diff = est.bpm * this.mult - this.clock.bpm;
    if (Math.abs(diff) > 0.04) this.clock.setBpm(Math.abs(diff) < 4 ? this.clock.bpm + diff * 0.5 : est.bpm * this.mult, est.beatTime);
    const err = Math.abs(this.clock.errorAt(est.beatTime, this.mult));
    // small errors: ease. big ones: wait until they repeat, then jump (stops flip-flopping)
    if (err < 0.12) { this.strikes = 0; this.clock.pullToward(est.beatTime, 0.4, this.mult); }
    else if (++this.strikes >= 3) { this.strikes = 0; this.clock.pullToward(est.beatTime, 1, this.mult); }
  }

  /** Run at half or double the tempo that's heard (or scale a hand-set tempo). */
  scaleTempo(factor) {
    if (this.auto) {
      const m = Math.max(0.5, Math.min(2, this.mult * factor));
      if (m === this.mult) return;
      this.mult = m;
    }
    this.clock.setBpm(this.clock.bpm * factor, this.now());
  }

  // ── tempo by hand ────────────────────────────────────────────────────────
  tap() {
    const t = this.now() - this.offset;
    this.taps = (this.taps || []).filter((x) => t - x < 2.5);
    this.taps.push(t);
    if (this.taps.length >= 3) {
      const span = (this.taps.at(-1) - this.taps[0]) / (this.taps.length - 1);
      this.auto = false;
      this.clock.setBpm(60 / span, t);
    }
    if (this.taps.length >= 2) this.clock.pullToward(t, 1);
    return this.taps.length;
  }
  setBpm(bpm) { this.clock.setBpm(bpm, this.now()); }

  // ── where the music comes from ───────────────────────────────────────────
  #swap(node, input, monitor, cleanup) {
    if (this.cleanup) this.cleanup();
    if (this.node) this.node.disconnect();
    this.node = node;
    this.cleanup = cleanup || null;
    if (node) node.connect(this.trim);
    this.input = input;
    this.setMonitor(monitor);
    if (this.tracker) this.tracker.reset();
    this.dispatchEvent(new Event('input'));
  }

  setMonitor(on) {
    this.monitorOn = on;
    if (this.monitor) this.monitor.gain.setTargetAtTime(on ? 1 : 0, this.ctx.currentTime, 0.02);
    this.dispatchEvent(new Event('monitor'));
  }

  useNothing() { this.#swap(null, { kind: 'none', label: 'Nothing' }, false); }

  useDemo() {
    const out = this.ctx.createGain();
    out.gain.value = 0.8;
    const stop = demoBeat(this.ctx, out, 124);
    this.#swap(out, { kind: 'demo', label: 'Demo beat' }, true, stop);
  }

  async useDevice(deviceId) {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { deviceId: deviceId ? { exact: deviceId } : undefined, echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: { ideal: 2 } },
    });
    const track = stream.getAudioTracks()[0];
    this.#swap(this.ctx.createMediaStreamSource(stream), { kind: 'device', id: track.getSettings().deviceId || deviceId, label: track.label || 'Audio input' }, false, () => stream.getTracks().forEach((t) => t.stop()));
  }

  async useDisplay() {
    const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
    if (!stream.getAudioTracks().length) {
      stream.getTracks().forEach((t) => t.stop());
      throw new Error('That share had no sound. Pick a tab and tick "Also share tab audio".');
    }
    this.#swap(this.ctx.createMediaStreamSource(new MediaStream(stream.getAudioTracks())), { kind: 'display', label: 'Tab or system audio' }, false, () => stream.getTracks().forEach((t) => t.stop()));
  }

  async useFile(file) {
    const el = new Audio(URL.createObjectURL(file));
    el.loop = true;
    await el.play();
    this.#swap(this.ctx.createMediaElementSource(el), { kind: 'file', label: file.name }, true, () => { el.pause(); URL.revokeObjectURL(el.src); });
  }

  useGuest(id) {
    const g = this.guestInputs.get(id);
    if (!g) return;
    // Chrome only feeds a remote stream into Web Audio once an element is playing it
    const sink = new Audio();
    sink.muted = true;
    sink.srcObject = g.stream;
    sink.play().catch(() => {});
    this.#swap(this.ctx.createMediaStreamSource(g.stream), { kind: 'guest', id, label: g.label }, false, () => { sink.srcObject = null; });
  }

  addGuestInput(id, label, stream) {
    this.guestInputs.set(id, { label, stream });
    this.dispatchEvent(new CustomEvent('guest-audio', { detail: { id, label, added: true } }));
  }
  removeGuestInput(id) {
    if (!this.guestInputs.delete(id)) return;
    if (this.input.kind === 'guest' && this.input.id === id) this.useNothing();
    this.dispatchEvent(new CustomEvent('guest-audio', { detail: { id, added: false } }));
  }

  async devices() {
    const all = await navigator.mediaDevices.enumerateDevices();
    return all.filter((d) => d.kind === 'audioinput' && d.label && d.deviceId !== 'default' && d.deviceId !== 'communications');
  }
}

// A small built-in drum machine so there's something to pulse to before the DJ shows up.
function demoBeat(ctx, out, bpm) {
  const beat = 60 / bpm;
  const noise = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate);
  const nd = noise.getChannelData(0);
  for (let i = 0; i < nd.length; i++) nd[i] = Math.random() * 2 - 1;

  const env = (t, peak, dur) => {
    const g = ctx.createGain();
    g.gain.setValueAtTime(peak, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + dur);
    g.connect(out);
    return g;
  };
  const kick = (t) => {
    const o = ctx.createOscillator();
    o.frequency.setValueAtTime(160, t);
    o.frequency.exponentialRampToValueAtTime(44, t + 0.11);
    o.connect(env(t, 1, 0.28));
    o.start(t);
    o.stop(t + 0.3);
  };
  const hiss = (t, freq, type, peak, dur) => {
    const s = ctx.createBufferSource();
    s.buffer = noise;
    const f = ctx.createBiquadFilter();
    f.type = type;
    f.frequency.value = freq;
    s.connect(f).connect(env(t, peak, dur));
    s.start(t, Math.random() * 0.5);
    s.stop(t + dur + 0.02);
  };
  const tone = (t, freq, type, peak, dur, cutoff) => {
    const o = ctx.createOscillator();
    o.type = type;
    o.frequency.value = freq;
    const f = ctx.createBiquadFilter();
    f.frequency.value = cutoff;
    o.connect(f).connect(env(t, peak, dur));
    o.start(t);
    o.stop(t + dur + 0.02);
  };
  const bassLine = [55, 55, 65.41, 49];
  const arp = [440, 523.25, 659.25, 783.99, 659.25, 523.25, 880, 659.25];

  let step = 0; // sixteenth notes
  let nextTime = ctx.currentTime + 0.08;
  const timer = setInterval(() => {
    while (nextTime < ctx.currentTime + 0.2) {
      const s = step % 16;
      const bar = Math.floor(step / 16);
      if (s % 4 === 0) kick(nextTime);
      if (s % 4 === 2) hiss(nextTime, 8000, 'highpass', 0.22, 0.05);
      if (s === 4 || s === 12) hiss(nextTime, 1900, 'bandpass', 0.5, 0.13);
      if (s % 4 === 2) tone(nextTime, bassLine[bar % 4], 'sawtooth', 0.5, 0.2, 380);
      if (bar % 8 >= 4 && s % 2 === 0) tone(nextTime, arp[(step / 2) % 8], 'triangle', 0.12, 0.16, 3000);
      nextTime += beat / 4;
      step++;
    }
  }, 40);
  return () => clearInterval(timer);
}
