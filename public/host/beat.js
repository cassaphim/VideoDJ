// Beat keeping. No browser APIs in here, so it can be tested on its own.
//
//   BeatClock    – the metronome everything else follows: "what beat is it right now?"
//   TempoTracker – listens to a stream of onset strengths and estimates tempo and
//                  where the beats fall, which the clock then eases toward.

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

export class BeatClock {
  constructor(bpm = 120) {
    this.bpm = bpm;
    this.t0 = 0; // the moment (in seconds) of beat 0
  }
  get period() { return 60 / this.bpm; }
  /** Beat position at time t — 7.25 is a quarter of the way through beat 7. */
  pos(t) { return (t - this.t0) / this.period; }
  /** The time at which a beat position happens. */
  timeOf(beat) { return this.t0 + beat * this.period; }
  /** Change tempo without the beat position jumping. */
  setBpm(bpm, t) {
    const p = this.pos(t);
    this.bpm = clamp(bpm, 30, 320);
    this.t0 = t - p * this.period;
  }
  /** Slide the grid by a fraction of a beat (positive = later). */
  nudge(beats) { this.t0 += beats * this.period; }
  /**
   * How far off the grid is if there was a beat at time tb? In beats, −grain/2…grain/2.
   * `grain` lets the clock run at half or double the heard tempo (0.5 or 2) and still line up.
   */
  errorAt(tb, grain = 1) {
    const q = this.pos(tb) / grain;
    return (q - Math.round(q)) * grain;
  }
  /** Pull the grid toward "there was a beat at time tb". `gain` 1 snaps, smaller values ease. */
  pullToward(tb, gain, grain = 1) {
    const err = this.errorAt(tb, grain);
    this.t0 += err * this.period * gain;
    return err;
  }
  /** Rename the beats so the one nearest t is beat 1 of a bar. Returns the shift. */
  setDownbeat(t) {
    const nearest = Math.round(this.pos(t));
    const k = ((nearest % 4) + 4) % 4;
    this.t0 += k * this.period;
    return k;
  }
}

export class TempoTracker {
  /**
   * @param {number} rate  onset samples per second
   * @param {{min?: number, max?: number, window?: number}} [opts]  tempo range in BPM, seconds of history
   */
  constructor(rate, { min = 70, max = 180, window = 8 } = {}) {
    this.rate = rate;
    this.min = min;
    this.max = max;
    this.size = Math.round(window * rate);
    this.buf = new Float32Array(this.size);
    this.head = 0; // next write position
    this.count = 0;
    this.tHead = 0; // time of the newest sample
    this.recent = []; // last few tempo estimates, for agreement
    this.bpm = 0;
    this.confidence = 0;
  }

  push(onset, t) {
    this.buf[this.head] = onset;
    this.head = (this.head + 1) % this.size;
    this.count = Math.min(this.count + 1, this.size);
    this.tHead = t;
  }

  reset() {
    this.count = 0;
    this.recent = [];
    this.confidence = 0;
  }

  /**
   * @returns {{bpm: number, confidence: number, beatTime: number} | null}
   *   beatTime is the time of a recent beat; confidence is 0…1.
   */
  analyze() {
    const n = this.count;
    const rate = this.rate;
    if (n < rate * 3.5) return null;

    // unroll the ring, flatten slow swells, keep only the bumps
    const x = new Float32Array(n);
    for (let i = 0; i < n; i++) x[i] = this.buf[(this.head - n + i + this.size * 2) % this.size];
    const half = Math.round(rate * 0.25);
    let run = 0;
    const prefix = new Float64Array(n + 1);
    for (let i = 0; i < n; i++) prefix[i + 1] = prefix[i] + x[i];
    let energy = 0;
    for (let i = 0; i < n; i++) {
      const lo = Math.max(0, i - half);
      const hi = Math.min(n, i + half + 1);
      run = x[i] - (prefix[hi] - prefix[lo]) / (hi - lo);
      x[i] = run > 0 ? run : 0;
      energy += x[i] * x[i];
    }
    if (energy < 1e-9) return null; // silence

    // autocorrelation out to four beats of the slowest tempo
    const maxLag = Math.min(Math.ceil((60 / this.min) * rate * 4) + 2, n >> 1);
    const acf = new Float32Array(maxLag + 1);
    for (let lag = 1; lag <= maxLag; lag++) {
      let s = 0;
      for (let i = lag; i < n; i++) s += x[i] * x[i - lag];
      acf[lag] = s / (n - lag);
    }
    const at = (lag) => {
      if (lag >= maxLag) return 0;
      const i = Math.floor(lag);
      return acf[i] + (acf[i + 1] - acf[i]) * (lag - i);
    };

    // score each tempo by how well 1, 2, 3 and 4 beats line up, with a gentle
    // preference for the middle of the range to settle double/half-time ties
    let best = 0;
    let bestScore = -1;
    let sum = 0;
    let tested = 0;
    const score = (bpm) => {
      const p = (60 / bpm) * rate;
      const comb = at(p) + 0.7 * at(2 * p) + 0.5 * at(3 * p) + 0.5 * at(4 * p);
      const prior = Math.exp(-0.5 * Math.pow(Math.log2(bpm / 122) / 0.55, 2));
      return comb * (0.35 + 0.65 * prior);
    };
    for (let bpm = this.min; bpm <= this.max; bpm += 0.5) {
      const s = score(bpm);
      sum += s;
      tested++;
      if (s > bestScore) { bestScore = s; best = bpm; }
    }
    // refine around the winner
    for (let bpm = best - 0.5; bpm <= best + 0.5; bpm += 0.02) {
      const s = score(bpm);
      if (s > bestScore) { bestScore = s; best = bpm; }
    }
    const mean = sum / tested;
    const sharp = bestScore > 0 ? clamp((bestScore - mean) / bestScore, 0, 1) : 0;

    // agreement between consecutive estimates is the best sign we've really locked
    this.recent.push(best);
    if (this.recent.length > 6) this.recent.shift();
    const agree = this.recent.filter((b) => Math.abs(b - best) < 1.5).length / 6;
    this.bpm = best;
    this.confidence = clamp(sharp * 1.4, 0, 1) * agree;

    // phase: slide a comb of beats over the recent past and see where it catches the most
    const period = (60 / best) * rate;
    const beats = Math.min(16, Math.floor((n - 1) / period) - 1);
    let bestPhase = 0;
    let bestSum = -1;
    for (let phase = 0; phase < period; phase++) {
      let s = 0;
      for (let k = 0; k < beats; k++) {
        const i = Math.round(n - 1 - phase - k * period);
        // a little width so near-misses still count
        s += (x[i] + 0.5 * (x[i - 1] + x[i + 1] || 0)) * (1 - k / (beats * 1.5));
      }
      if (s > bestSum) { bestSum = s; bestPhase = phase; }
    }
    return { bpm: best, confidence: this.confidence, beatTime: this.tHead - bestPhase / rate };
  }
}
