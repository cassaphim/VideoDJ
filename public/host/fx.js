// The effects rack, described as data. The console builds its knobs from this
// list and the shaders read each effect as one vec4: (wet, knob 1, knob 2, knob 3).
//
// Knob options:
//   react   – this is the knob the music pushes when "React" is on
//   rate    – [min, max] speed; the shader gets a running phase instead of the raw value,
//             so turning the knob never makes the picture jump
//   bipolar – centre is neutral (pairs with rate for "spin left / spin right")
//   steps   – number of click-stops; names gives each stop a label

const K = (id, name, def, opts = {}) => ({ id, name, def, ...opts });

export const CATEGORIES = [
  { id: 'distort', name: 'Distort', token: 'pink', color: 'var(--pink)' },
  { id: 'color', name: 'Color', token: 'yuzu', color: 'var(--yuzu)' },
  { id: 'pattern', name: 'Pattern', token: 'mint', color: 'var(--mint)' },
  { id: 'tess', name: 'Tessellate', token: 'sky', color: 'var(--sky)' },
];

export const FX = [
  // ── distort ──
  { id: 'ripple', cat: 'distort', name: 'Ripple', knobs: [K('amt', 'Amount', 0.5, { react: true }), K('waves', 'Waves', 0.3), K('speed', 'Speed', 0.4, { rate: [0.3, 8] })] },
  { id: 'swirl', cat: 'distort', name: 'Swirl', knobs: [K('amt', 'Twist', 0.5, { react: true }), K('radius', 'Reach', 0.6)] },
  { id: 'bulge', cat: 'distort', name: 'Bulge', knobs: [K('amt', 'Amount', 0.6, { react: true }), K('radius', 'Reach', 0.5)] },
  { id: 'melt', cat: 'distort', name: 'Melt', knobs: [K('amt', 'Amount', 0.5, { react: true }), K('scale', 'Grain', 0.35), K('speed', 'Speed', 0.3, { rate: [0.05, 2.5] })] },
  { id: 'glitch', cat: 'distort', name: 'Glitch', knobs: [K('amt', 'Amount', 0.5, { react: true }), K('rate', 'Rate', 0.5, { rate: [2, 30] })] },
  { id: 'trails', cat: 'distort', name: 'Trails', knobs: [K('amt', 'Length', 0.6), K('zoom', 'Push', 0.62, { bipolar: true, react: true }), K('twist', 'Twist', 0.5, { bipolar: true })] },

  // ── color ──
  { id: 'hue', cat: 'color', name: 'Hue', knobs: [K('shift', 'Shift', 0.3, { react: true }), K('cycle', 'Cycle', 0.5, { rate: [-0.6, 0.6], bipolar: true })] },
  { id: 'vivid', cat: 'color', name: 'Vivid', knobs: [K('amt', 'Color', 0.6, { react: true }), K('contrast', 'Contrast', 0.3)] },
  { id: 'poster', cat: 'color', name: 'Poster', knobs: [K('amt', 'Crunch', 0.7, { react: true })] },
  { id: 'duotone', cat: 'color', name: 'Duotone', knobs: [K('amt', 'Amount', 1, { react: true }), K('contrast', 'Contrast', 0.3)], colors: true },
  { id: 'invert', cat: 'color', name: 'Invert', knobs: [K('amt', 'Amount', 1, { react: true })] },
  { id: 'rgbsplit', cat: 'color', name: 'RGB split', knobs: [K('amt', 'Amount', 0.4, { react: true }), K('angle', 'Angle', 0)] },

  // ── pattern ──
  { id: 'halftone', cat: 'pattern', name: 'Halftone', knobs: [K('amt', 'Amount', 1), K('size', 'Dot size', 0.35, { react: true })] },
  { id: 'scan', cat: 'pattern', name: 'Scanlines', knobs: [K('amt', 'Amount', 0.7, { react: true }), K('density', 'Lines', 0.4), K('scroll', 'Scroll', 0.6, { rate: [-3, 3], bipolar: true })] },
  { id: 'checker', cat: 'pattern', name: 'Checker', knobs: [K('amt', 'Amount', 1, { react: true }), K('size', 'Squares', 0.3)] },
  { id: 'edges', cat: 'pattern', name: 'Neon edges', knobs: [K('amt', 'Amount', 1, { react: true }), K('width', 'Width', 0.3)] },
  { id: 'grain', cat: 'pattern', name: 'Grain', knobs: [K('amt', 'Amount', 0.5, { react: true })] },

  // ── tessellate ──
  { id: 'kaleido', cat: 'tess', name: 'Kaleido', knobs: [K('seg', 'Slices', 0.4, { steps: 11, names: (v) => `${(2 + Math.round(v * 10)) * 2}` }), K('spin', 'Spin', 0.6, { rate: [-1.5, 1.5], bipolar: true }), K('zoom', 'Zoom', 0.4, { react: true })] },
  { id: 'tile', cat: 'tess', name: 'Tile', knobs: [K('count', 'Count', 0.17, { steps: 7, names: (v) => `${2 + Math.round(v * 6)}×` }), K('drift', 'Drift', 0.5, { rate: [-0.8, 0.8], bipolar: true })] },
  { id: 'mirror', cat: 'tess', name: 'Mirror', knobs: [K('mode', 'Fold', 0, { steps: 3, names: (v) => ['Sides', 'Top', 'Four'][Math.round(v * 2)] }), K('shift', 'Shift', 0.2, { react: true })] },
  { id: 'mosaic', cat: 'tess', name: 'Mosaic', knobs: [K('shape', 'Shape', 0.5, { steps: 3, names: (v) => ['Square', 'Hex', 'Triangle'][Math.round(v * 2)] }), K('size', 'Size', 0.35, { react: true }), K('edge', 'Outline', 0.5)] },
];

export const FX_INDEX = Object.fromEntries(FX.map((f, i) => [f.id, i]));

/** Fresh, everything-off state for the rack. */
export function makeFxState() {
  return FX.map((f) => ({
    on: false,
    react: false,
    wet: 0,
    v: f.knobs.map((k) => k.def),
    phase: f.knobs.map(() => 0),
    colors: f.colors ? ['#2b1a6b', '#ffd23f'] : null,
  }));
}

/**
 * Advance the rack one frame and fill `out` (Float32Array, 4 per effect).
 * `env` is 0..1: how hard the music is hitting right now.
 */
export function packFx(state, dt, env, out) {
  const push = 0.3 + 0.7 * env;
  for (let i = 0; i < FX.length; i++) {
    const def = FX[i];
    const s = state[i];
    s.wet += ((s.on ? 1 : 0) - s.wet) * Math.min(1, dt * 16);
    if (s.wet < 0.002 && !s.on) s.wet = 0;
    out[i * 4] = s.wet;
    for (let k = 0; k < 3; k++) {
      const knob = def.knobs[k];
      let v = 0;
      if (knob) {
        v = s.v[k];
        if (knob.react && s.react) v = knob.bipolar ? 0.5 + (v - 0.5) * (0.3 + 1.2 * env) : v * push;
        if (knob.rate) {
          s.phase[k] += dt * (knob.rate[0] + (knob.rate[1] - knob.rate[0]) * s.v[k]);
          v = s.phase[k];
        }
      }
      out[i * 4 + 1 + k] = v;
    }
  }
  return out;
}
