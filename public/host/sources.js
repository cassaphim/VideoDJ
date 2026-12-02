// A source is anything that can be put on stage: a guest's screen, a camera, a still,
// a file from this computer, or one of the built-in animations.
//   { id, label, owner, ownerId, kind, el, version }
// `el` is a <video> or <canvas>; `version` goes up whenever there's a new frame.

export class Sources extends EventTarget {
  constructor() {
    super();
    this.list = [];
  }
  get(id) { return this.list.find((s) => s.id === id); }
  add(src) {
    this.remove(src.id);
    this.list.push(src);
    this.dispatchEvent(new CustomEvent('add', { detail: src }));
    return src;
  }
  remove(id) {
    const i = this.list.findIndex((s) => s.id === id);
    if (i < 0) return;
    const [src] = this.list.splice(i, 1);
    src.lost = true;
    if (src.el instanceof HTMLVideoElement) {
      src.el.pause();
      src.el.srcObject = null;
    }
    this.dispatchEvent(new CustomEvent('remove', { detail: src }));
  }
  touch(src) { this.dispatchEvent(new CustomEvent('update', { detail: src })); }
}

export function videoSource({ id, label, owner = '', ownerId = '', kind, stream, url }) {
  const el = document.createElement('video');
  el.muted = true;
  el.playsInline = true;
  el.autoplay = true;
  el.loop = true;
  if (stream) el.srcObject = stream;
  else el.src = url;
  const src = { id, label, owner, ownerId, kind, el, version: 0, lastTick: 0 };
  if (el.requestVideoFrameCallback) {
    const tick = () => {
      src.version++;
      src.lastTick = performance.now();
      if (!src.lost) el.requestVideoFrameCallback(tick);
    };
    el.requestVideoFrameCallback(tick);
  }
  el.play().catch(() => {});
  return src;
}

export function canvasSource({ id, label, owner = '', ownerId = '', kind, width = 16, height = 9 }) {
  const el = document.createElement('canvas');
  el.width = width;
  el.height = height;
  const src = { id, label, owner, ownerId, kind, el, version: 0, ctx: el.getContext('2d') };
  /** Replace the picture with an ImageBitmap / image / video frame. */
  src.show = (image) => {
    const w = image.width || image.videoWidth;
    const h = image.height || image.videoHeight;
    if (el.width !== w || el.height !== h) { el.width = w; el.height = h; }
    src.ctx.drawImage(image, 0, 0);
    src.version++;
  };
  return src;
}

// ── built-in animations, so the stage is never empty ───────────────────────
const GELS = ['#ff5fa2', '#ffd23f', '#3ddbb4', '#5cc8ff', '#ff8a3d'];
const W = 960;
const H = 540;

const BUILT_IN = [
  {
    id: 'lava',
    label: 'Lava',
    draw(c, t, a) {
      c.globalCompositeOperation = 'source-over';
      c.fillStyle = '#140e2b';
      c.fillRect(0, 0, W, H);
      c.globalCompositeOperation = 'lighter';
      for (let i = 0; i < 9; i++) {
        const x = W * (0.5 + 0.42 * Math.sin(t * (0.21 + i * 0.037) + i * 2.1));
        const y = H * (0.5 + 0.4 * Math.cos(t * (0.17 + i * 0.045) + i * 1.3));
        const r = H * (0.2 + 0.07 * Math.sin(t * 0.4 + i) + 0.14 * a.pulse * (i % 2 ? 1 : 0.4));
        const g = c.createRadialGradient(x, y, 0, x, y, r);
        g.addColorStop(0, GELS[i % 5]);
        g.addColorStop(0.55, GELS[i % 5] + '99');
        g.addColorStop(1, GELS[i % 5] + '00');
        c.fillStyle = g;
        c.beginPath();
        c.arc(x, y, r, 0, 7);
        c.fill();
      }
    },
  },
  {
    id: 'sunburst',
    label: 'Sunburst',
    draw(c, t, a) {
      const bar = Math.floor(a.beat / 4);
      const [c1, c2, c3] = [GELS[bar % 5], GELS[(bar + 2) % 5], GELS[(bar + 3) % 5]];
      c.globalCompositeOperation = 'source-over';
      c.fillStyle = c1;
      c.fillRect(0, 0, W, H);
      c.save();
      c.translate(W / 2, H / 2);
      c.rotate(t * 0.25 + a.beat * 0.12);
      c.fillStyle = c2;
      const rays = 14;
      for (let i = 0; i < rays; i++) {
        c.beginPath();
        c.moveTo(0, 0);
        c.arc(0, 0, W, (i / rays) * 6.2832, ((i + 0.5) / rays) * 6.2832);
        c.fill();
      }
      c.restore();
      const r = H * (0.16 + 0.1 * a.pulse);
      c.fillStyle = '#140e2b';
      c.beginPath();
      c.arc(W / 2, H / 2, r + 14, 0, 7);
      c.fill();
      c.fillStyle = c3;
      c.beginPath();
      c.arc(W / 2, H / 2, r, 0, 7);
      c.fill();
    },
  },
  {
    id: 'confetti',
    label: 'Confetti',
    bits: null,
    lastBeat: -1,
    draw(c, t, a, dt) {
      if (!this.bits) {
        this.bits = Array.from({ length: 110 }, (_, i) => ({
          x: Math.random() * W, y: Math.random() * H, vx: 0, vy: 0, r: Math.random() * 7, spin: (Math.random() - 0.5) * 6,
          size: 10 + Math.random() * 26, color: GELS[i % 5], shape: i % 3,
        }));
      }
      const beat = Math.floor(a.beat);
      const kicked = beat !== this.lastBeat;
      this.lastBeat = beat;
      c.globalCompositeOperation = 'source-over';
      c.fillStyle = 'rgba(20,14,43,0.35)';
      c.fillRect(0, 0, W, H);
      for (const b of this.bits) {
        // every beat, whatever has landed gets thrown back up from the floor
        if (kicked && b.y >= H + 30) { b.vy = -(450 + Math.random() * 700); b.vx = (Math.random() - 0.5) * 340; b.x = Math.random() * W; }
        b.vy += 900 * dt;
        b.x += b.vx * dt;
        b.y += b.vy * dt;
        b.r += b.spin * dt;
        if (b.y > H + 30) { b.y = H + 30; b.vy = 0; b.vx = 0; }
        c.save();
        c.translate(b.x, b.y);
        c.rotate(b.r);
        c.fillStyle = b.color;
        const s = b.size;
        if (b.shape === 0) c.fillRect(-s / 2, -s / 4, s, s / 2);
        else if (b.shape === 1) { c.beginPath(); c.arc(0, 0, s / 2.4, 0, 7); c.fill(); }
        else { c.beginPath(); c.moveTo(0, -s / 2); c.lineTo(s / 2, s / 2); c.lineTo(-s / 2, s / 2); c.fill(); }
        c.restore();
      }
    },
  },
  {
    id: 'stripes',
    label: 'Stripes',
    draw(c, t, a) {
      c.globalCompositeOperation = 'source-over';
      c.fillStyle = '#140e2b';
      c.fillRect(0, 0, W, H);
      c.save();
      c.translate(W / 2, H / 2);
      c.rotate(-0.5);
      const gap = 90;
      const shift = ((a.beat * gap) / 2) % (gap * 5);
      for (let i = -12; i < 14; i++) {
        const band = [a.bass, a.mid, a.high][((i % 3) + 3) % 3];
        c.fillStyle = GELS[((i % 5) + 5) % 5];
        const thick = gap * (0.25 + 0.6 * band);
        c.fillRect(-W, i * gap + shift - gap * 2.5 - thick / 2, W * 2, thick);
      }
      c.restore();
    },
  },
];

export function builtInSources() {
  return BUILT_IN.map((g) => {
    const src = canvasSource({ id: `built-in:${g.id}`, label: g.label, owner: 'Built in', kind: 'built-in', width: W, height: H });
    src.animate = (t, audio, dt) => {
      g.draw(src.ctx, t, audio, dt);
      src.version++;
    };
    return src;
  });
}
