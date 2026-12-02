// The strip along the bottom: music that has just played scrolls off to the left,
// the beats that are about to happen wait on the right with any queued cues pinned
// to them, and a ball bounces along so you can see each beat land.

const PAST_SECONDS = 6;
const NOW_AT = 0.6; // playhead position, as a fraction of the width
const COLORS = {
  ink: '#0f0b1e', dusk: '#261d44', plum: '#33285a', haze: '#4a3c7a', fog: '#b9aee0', cream: '#fff4e0',
  pink: '#ff5fa2', yuzu: '#ffd23f', mint: '#3ddbb4', sky: '#5cc8ff', tang: '#ff8a3d',
};

export class Timeline {
  /** @param {HTMLCanvasElement} canvas @param {import('./audio.js').AudioEngine} audio */
  constructor(canvas, audio) {
    this.canvas = canvas;
    this.audio = audio;
    this.ctx = canvas.getContext('2d');
    this.gain = 1;
    new ResizeObserver(() => this.#fit()).observe(canvas);
    this.#fit();
  }

  #fit() {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    this.w = Math.max(50, this.canvas.clientWidth);
    this.h = Math.max(30, this.canvas.clientHeight);
    this.canvas.width = Math.round(this.w * dpr);
    this.canvas.height = Math.round(this.h * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  /**
   * @param {number} now   audio-clock time
   * @param {Array} cues   upcoming: { beat, label, color, span? }
   * @param {Array} fired  recent:   { beat, label, color }
   */
  draw(now, cues, fired) {
    const { ctx: c, w, h, audio } = this;
    const clock = audio.clock;
    const nowX = Math.round(w * NOW_AT);
    const pps = nowX / PAST_SECONDS;
    const xOfBeat = (b) => nowX + (clock.timeOf(b) + audio.offset - now) * pps;
    const beatNow = audio.beat();
    const mid = h * 0.56;

    c.clearRect(0, 0, w, h);
    c.fillStyle = COLORS.dusk;
    c.fillRect(0, 0, nowX, h);
    c.fillStyle = COLORS.plum;
    c.fillRect(nowX, 0, w - nowX, h);

    // beat grid
    const first = Math.ceil(clock.pos(now - audio.offset - PAST_SECONDS));
    const last = Math.floor(clock.pos(now - audio.offset + (w - nowX) / pps));
    c.font = '700 11px "Atkinson Next", system-ui, sans-serif';
    c.textBaseline = 'top';
    for (let b = first; b <= last; b++) {
      const x = Math.round(xOfBeat(b)) + 0.5;
      const downbeat = ((b % 4) + 4) % 4 === 0;
      const ahead = b > beatNow;
      c.strokeStyle = downbeat ? (ahead ? COLORS.fog : COLORS.haze) : ahead ? COLORS.haze : 'rgba(74,60,122,0.55)';
      c.lineWidth = downbeat ? 2 : 1;
      c.beginPath();
      c.moveTo(x, downbeat ? 0 : h * 0.22);
      c.lineTo(x, h);
      c.stroke();
      if (downbeat && ahead) {
        c.fillStyle = COLORS.fog;
        c.fillText('1', x + 4, 3);
      }
    }

    // waveform, tinted by what's in it: lows pink, mids yellow, highs blue
    const r = audio.ring;
    if (r && audio.tHead) {
      const rate = audio.rate;
      let peak = 0.02;
      const cols = nowX;
      const perCol = rate / pps;
      const newest = (audio.tHead - now) * rate; // ≤ 0: how many samples behind "now" the data ends
      const amp = h * 0.42;
      for (let x = 0; x < cols; x++) {
        const from = Math.floor((x - nowX) * perCol - newest);
        const to = Math.floor((x + 1 - nowX) * perCol - newest);
        if (from > 0) break;
        let lo = 0, hi = 0, L = 0, M = 0, Hh = 0, n = 0;
        for (let s = from; s <= Math.min(to, 0); s++) {
          const i = (((audio.head - 1 + s) % r.n) + r.n) % r.n;
          if (-s >= r.n) continue;
          if (r.min[i] < lo) lo = r.min[i];
          if (r.max[i] > hi) hi = r.max[i];
          L += r.low[i]; M += r.mid[i]; Hh += r.high[i]; n++;
        }
        if (!n) continue;
        peak = Math.max(peak, hi, -lo);
        const sum = L + M + Hh + 1e-6;
        const R = (L * 255 + M * 255 + Hh * 92) / sum;
        const G = (L * 95 + M * 210 + Hh * 200) / sum;
        const B = (L * 162 + M * 63 + Hh * 255) / sum;
        c.fillStyle = `rgb(${R | 0},${G | 0},${B | 0})`;
        const y0 = mid - hi * this.gain * amp;
        const y1 = mid - lo * this.gain * amp;
        c.fillRect(x, y0, 1, Math.max(1.5, y1 - y0));
      }
      this.gain += (Math.min(12, 0.95 / peak) - this.gain) * 0.05;
    }

    // what already happened
    c.textBaseline = 'bottom';
    for (const f of fired) {
      const x = xOfBeat(f.beat);
      if (x < -80) continue;
      c.fillStyle = COLORS[f.color] || COLORS.cream;
      c.globalAlpha = 0.75;
      c.fillRect(Math.round(x), h - 16, 2, 16);
      c.fillText(f.label, x + 5, h - 2);
      c.globalAlpha = 1;
    }

    // what's queued
    c.textBaseline = 'middle';
    const rows = [];
    for (const q of cues) {
      const x = xOfBeat(q.beat);
      if (x > w + 4) continue;
      const color = COLORS[q.color] || COLORS.cream;
      if (q.span) {
        c.fillStyle = color;
        c.globalAlpha = 0.22;
        c.fillRect(x, 0, q.span * clock.period * pps, h);
        c.globalAlpha = 1;
      }
      const tw = c.measureText(q.label).width + 14;
      let row = 0;
      while (rows[row] !== undefined && rows[row] > x - 4) row++;
      rows[row] = x + tw;
      const y = 6 + row * 20;
      c.fillStyle = color;
      c.fillRect(Math.round(x) - 1, 0, 3, h);
      c.beginPath();
      c.roundRect(x, y, tw, 17, 6);
      c.fill();
      c.fillStyle = COLORS.ink;
      c.fillText(q.label, x + 7, y + 9);
    }

    // playhead and the bouncing ball
    c.fillStyle = COLORS.cream;
    c.fillRect(nowX - 1, 0, 3, h);
    const frac = beatNow - Math.floor(beatNow);
    const hop = 4 * frac * (1 - frac); // 0 on the beat, 1 halfway between
    const squash = Math.max(0, 1 - frac * 9); // flat for an instant as it lands
    const by = h - 9 - hop * (h - 24);
    c.fillStyle = Math.floor(beatNow) % 4 === 0 ? COLORS.pink : COLORS.yuzu;
    c.strokeStyle = COLORS.ink;
    c.lineWidth = 2;
    c.beginPath();
    c.ellipse(nowX, by + squash * 3, 8 + squash * 4, 8 - squash * 3, 0, 0, 7);
    c.fill();
    c.stroke();
  }
}
