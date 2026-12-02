// GLSL for the two render passes.
//   MIX  – bends space (tessellate + distort), blends the sources, grades color, adds trails
//   POST – anything that needs to look at neighbouring pixels (mosaic, halftone, edges,
//          RGB split, glitch) plus the full-field hits (flash, blackout, invert …)

import { FX } from './fx.js';

const DEFINES = FX.map((f, i) => `#define FX_${f.id.toUpperCase()} ${i}`).join('\n');

export const VERT = `#version 300 es
in vec2 aPos;
out vec2 vUv;
void main() {
  vUv = aPos * 0.5 + 0.5;
  gl_Position = vec4(aPos, 0.0, 1.0);
}`;

const COMMON = `#version 300 es
precision highp float;
#define PI 3.14159265359
#define TAU 6.28318530718
${DEFINES}
uniform vec4 uFx[${FX.length}];
uniform vec2 uRes;
uniform float uAspect;
uniform float uTime;
in vec2 vUv;
out vec4 outColor;

float hash11(float n) { return fract(sin(n * 127.1) * 43758.5453); }
float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}
float vnoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash21(i), hash21(i + vec2(1, 0)), f.x), mix(hash21(i + vec2(0, 1)), hash21(i + vec2(1, 1)), f.x), f.y);
}
mat2 rot(float a) { float c = cos(a), s = sin(a); return mat2(c, -s, s, c); }
float luma(vec3 c) { return dot(c, vec3(0.299, 0.587, 0.114)); }
`;

export const MIX_FRAG = `${COMMON}
uniform sampler2D uA, uB, uC, uPrev;
uniform vec2 uFitA, uFitB, uFitC;
uniform vec3 uHas;
uniform float uTrans;
uniform int uTransType;
uniform float uOverlay;
uniform int uBlend;
uniform float uPulse, uZoom, uRot, uHueAdd, uKal;
uniform float uFb, uFbZoom, uFbRot;
uniform vec3 uDuoA, uDuoB;

vec2 mrep(vec2 u) { return 1.0 - abs(mod(u, 2.0) - 1.0); }
vec3 srcA(vec2 uv) { return texture(uA, (mrep(uv) - 0.5) * uFitA + 0.5).rgb * uHas.x; }
vec3 srcB(vec2 uv) { return texture(uB, (mrep(uv) - 0.5) * uFitB + 0.5).rgb * uHas.y; }
vec3 srcC(vec2 uv) { return texture(uC, (mrep(uv) - 0.5) * uFitC + 0.5).rgb * uHas.z; }

vec3 hueRot(vec3 c, float a) {
  const vec3 k = vec3(0.57735);
  float ca = cos(a), sa = sin(a);
  return c * ca + cross(k, c) * sa + k * dot(k, c) * (1.0 - ca);
}

// What's on stage at this point of the frame: A, B, or somewhere in a transition between
// them, with the layer blended on top.
vec3 scene(vec2 uv) {
  vec3 col;
  float t = uTrans;
  if (t <= 0.0) col = srcA(uv);
  else if (t >= 1.0) col = srcB(uv);
  else if (uTransType == 1) {                       // fade
    col = mix(srcA(uv), srcB(uv), t);
  } else if (uTransType == 2) {                     // wipe
    float e = t * 1.3 - 0.15;
    float m = smoothstep(e - 0.04, e + 0.04, uv.x + (uv.y - 0.5) * 0.2);
    col = mix(srcB(uv), srcA(uv), m);
  } else if (uTransType == 3) {                     // iris
    float d = length((uv - 0.5) * vec2(uAspect, 1.0));
    float r = t * 0.62 * length(vec2(uAspect, 1.0));
    col = mix(srcB(uv), srcA(uv), smoothstep(r - 0.015, r + 0.015, d));
  } else if (uTransType == 4) {                     // zoom through
    vec2 c = uv - 0.5;
    vec3 a = srcA(c / (1.0 + 4.0 * t * t) + 0.5);
    vec3 b = srcB(c / (1.0 + 3.0 * (1.0 - t) * (1.0 - t)) + 0.5);
    col = mix(a, b, smoothstep(0.25, 0.75, t));
  } else if (uTransType == 5) {                     // dice
    float r = hash21(floor(uv * vec2(16.0, 9.0))) * 0.8;
    col = mix(srcA(uv), srcB(uv), smoothstep(r, r + 0.2, t));
  } else if (uTransType == 6) {                     // slide
    float dir = mod(floor(uv.y * 8.0), 2.0) * 2.0 - 1.0;
    float x = uv.x + dir * t;
    col = (x < 0.0 || x > 1.0) ? srcB(vec2(x - dir, uv.y)) : srcA(vec2(x, uv.y));
  } else {                                          // luma: bright parts of B arrive first
    vec3 b = srcB(uv);
    float thr = 1.0 - t * 1.25;
    float m = max(smoothstep(thr - 0.12, thr + 0.12, luma(b)), smoothstep(0.85, 1.0, t));
    col = mix(srcA(uv), b, m);
  }
  if (uOverlay > 0.0) {
    vec3 c = srcC(uv);
    vec3 o;
    if (uBlend == 0) o = 1.0 - (1.0 - col) * (1.0 - c);            // screen
    else if (uBlend == 1) o = col + c;                              // add
    else if (uBlend == 2) o = col * c;                              // multiply
    else if (uBlend == 3) o = abs(col - c);                         // difference
    else o = mix(col, c, smoothstep(0.25, 0.6, luma(c)));           // key out the dark
    col = mix(col, o, uOverlay);
  }
  return col;
}

void main() {
  vec2 asp = vec2(uAspect, 1.0);
  vec2 p = (vUv - 0.5) * asp;
  p = rot(uRot) * p / (uZoom * (1.0 + uPulse * 0.07));
  vec4 f;

  // ── tessellate ──
  f = uFx[FX_MIRROR];
  if (f.x > 0.0) {
    vec2 q = p;
    float mode = floor(f.y * 2.0 + 0.5);
    if (mode != 1.0) q.x = abs(q.x) - f.z * 0.4;
    if (mode != 0.0) q.y = abs(q.y) - f.z * 0.25;
    p = mix(p, q, f.x);
  }
  f = uFx[FX_KALEIDO];
  float kw = max(f.x, uKal);
  if (kw > 0.0) {
    float n = uKal > f.x ? 6.0 : 2.0 + floor(f.y * 10.0 + 0.5);
    float w = PI / n;
    float a = abs(mod(atan(p.y, p.x) + f.z, 2.0 * w) - w);
    vec2 q = rot(f.z * 0.6) * (length(p) * vec2(cos(a), sin(a))) * mix(1.4, 0.45, f.w);
    p = mix(p, q, kw);
  }
  f = uFx[FX_TILE];
  if (f.x > 0.0) {
    float n = 2.0 + floor(f.y * 6.0 + 0.5);
    vec2 q = (mrep((p / asp + 0.5) * n + vec2(f.z, f.z * 0.37)) - 0.5) * asp;
    p = mix(p, q, f.x);
  }

  // ── distort ──
  f = uFx[FX_SWIRL];
  if (f.x > 0.0) {
    float k = 1.0 - smoothstep(0.0, mix(0.25, 1.2, f.z), length(p));
    p = rot(f.x * f.y * 6.0 * k * k) * p;
  }
  f = uFx[FX_BULGE];
  if (f.x > 0.0) {
    float r = length(p) / mix(0.3, 1.2, f.z);
    if (r < 1.0) p = mix(p, p * pow(max(r, 1e-4), f.y * 1.4), f.x * (1.0 - smoothstep(0.75, 1.0, r)));
  }
  f = uFx[FX_RIPPLE];
  if (f.x > 0.0) {
    float fr = mix(3.0, 36.0, f.z);
    p += f.x * f.y * 0.09 * vec2(sin(p.y * fr + f.w), cos(p.x * fr * 1.31 + f.w * 1.17));
  }
  f = uFx[FX_MELT];
  if (f.x > 0.0) {
    float sc = mix(1.0, 9.0, f.z);
    p += f.x * f.y * 0.5 * (vec2(vnoise(p * sc + vec2(0.0, f.w)), vnoise(p * sc + vec2(31.7, -f.w))) - 0.5);
  }

  vec3 col = scene(p / asp + 0.5);

  // ── color ──
  f = uFx[FX_HUE];
  float hue = f.x * (f.y + f.z) + uHueAdd;
  if (hue != 0.0) col = hueRot(col, hue * TAU);
  f = uFx[FX_VIVID];
  if (f.x > 0.0) {
    vec3 c = mix(vec3(luma(col)), col, 1.0 + f.y * 2.0);
    col = mix(col, (c - 0.5) * (1.0 + f.z * 1.2) + 0.5, f.x);
  }
  f = uFx[FX_POSTER];
  if (f.x > 0.0) {
    float lv = mix(10.0, 2.0, f.y);
    col = mix(col, floor(col * lv + 0.5) / lv, f.x);
  }
  f = uFx[FX_DUOTONE];
  if (f.x > 0.0) {
    float l = clamp((luma(col) - 0.5) * (1.0 + f.z * 2.0) + 0.5, 0.0, 1.0);
    col = mix(col, mix(uDuoA, uDuoB, l), f.x * f.y);
  }
  f = uFx[FX_INVERT];
  if (f.x > 0.0) col = mix(col, 1.0 - col, f.x * f.y);

  col = clamp(col, 0.0, 1.0) * (1.0 + uPulse * 0.22);

  // ── trails: fold a little of the last frame back in ──
  if (uFb > 0.0) {
    vec2 q = rot(uFbRot) * ((vUv - 0.5) * asp) / uFbZoom;
    col = mix(col, texture(uPrev, q / asp + 0.5).rgb, uFb);
  }
  outColor = vec4(col, 1.0);
}`;

export const POST_FRAG = `${COMMON}
uniform sampler2D uSrc;
uniform vec2 uShake;
uniform float uFlash, uBlack, uInvert, uDim, uGlitch;

vec3 tap(vec2 uv) { return texture(uSrc, uv).rgb; }

void main() {
  vec2 asp = vec2(uAspect, 1.0);
  vec2 uv = vUv + uShake;
  vec4 f;

  // ── glitch: shove random bands sideways ──
  f = uFx[FX_GLITCH];
  float g = max(f.x * f.y, uGlitch);
  float tear = 0.0;
  if (g > 0.0) {
    float tick = floor(f.z);
    float band = floor(uv.y * mix(5.0, 48.0, hash11(tick * 1.7)));
    if (hash21(vec2(band, tick)) < g * 0.55) {
      uv.x = fract(uv.x + (hash21(vec2(band, tick + 7.0)) - 0.5) * g * 0.6);
      tear = g * 0.02;
    }
  }

  // ── mosaic: snap every pixel to the middle of its cell ──
  float outline = 1.0;
  f = uFx[FX_MOSAIC];
  if (f.x > 0.0) {
    float shape = floor(f.y * 2.0 + 0.5);
    float s = mix(0.012, 0.16, f.z * f.z);
    vec2 p = uv * asp, c;
    float ed;
    if (shape == 0.0) {
      vec2 q = p / s, fr = fract(q);
      c = (floor(q) + 0.5) * s;
      ed = min(min(fr.x, 1.0 - fr.x), min(fr.y, 1.0 - fr.y));
    } else if (shape == 1.0) {
      vec2 r = vec2(1.0, 1.7320508), h = r * 0.5, q = p / s;
      vec2 a = mod(q, r) - h, b = mod(q - h, r) - h;
      vec2 gv = dot(a, a) < dot(b, b) ? a : b;
      c = (q - gv) * s;
      ed = 0.5 - max(abs(gv.x), abs(gv.x) * 0.5 + abs(gv.y) * 0.8660254);
    } else {
      vec2 q = vec2(p.x - p.y * 0.5773503, p.y * 1.1547005) / s;
      vec2 i = floor(q), fr = fract(q);
      float up = step(fr.x + fr.y, 1.0);
      vec2 cc = i + mix(vec2(2.0 / 3.0), vec2(1.0 / 3.0), up);
      c = vec2(cc.x + cc.y * 0.5, cc.y * 0.8660254) * s;
      ed = up > 0.5 ? min(min(fr.x, fr.y), 1.0 - fr.x - fr.y) : min(min(1.0 - fr.x, 1.0 - fr.y), fr.x + fr.y - 1.0);
    }
    uv = mix(uv, c / asp, f.x);
    outline = mix(1.0, smoothstep(0.0, 0.08, ed), f.w * f.x);
  }

  // ── base color, with the channels pulled apart if RGB split is on ──
  vec3 col;
  f = uFx[FX_RGBSPLIT];
  float sp = f.x * f.y * 0.035 + tear;
  if (sp > 0.0) {
    vec2 d = sp * vec2(cos(f.z * TAU), sin(f.z * TAU));
    col = vec3(tap(uv + d).r, tap(uv).g, tap(uv - d).b);
  } else col = tap(uv);

  // ── neon edges ──
  f = uFx[FX_EDGES];
  if (f.x > 0.0) {
    vec2 w = mix(1.0, 4.0, f.z) / uRes;
    float gx = luma(tap(uv + vec2(w.x, 0.0))) - luma(tap(uv - vec2(w.x, 0.0)));
    float gy = luma(tap(uv + vec2(0.0, w.y))) - luma(tap(uv - vec2(0.0, w.y)));
    float e = smoothstep(0.04, 0.3, length(vec2(gx, gy)) * 1.5);
    col = mix(col, e * normalize(col + 0.08) * 1.6, f.x * f.y);
  }

  // ── halftone ──
  f = uFx[FX_HALFTONE];
  if (f.x > 0.0) {
    float s = mix(0.008, 0.06, f.z);
    vec2 p = rot(0.5) * (uv * asp);
    vec2 cell = (floor(p / s) + 0.5) * s;
    vec3 c0 = tap((rot(-0.5) * cell) / asp);
    float rad = sqrt(clamp(luma(c0), 0.0, 1.0)) * 0.72;
    float m = smoothstep(rad + 0.06, rad - 0.06, length(p - cell) / s);
    col = mix(col, c0 * m * 1.15, f.x * f.y);
  }

  // ── checker: flip every other square ──
  f = uFx[FX_CHECKER];
  if (f.x > 0.0) {
    vec2 q = floor(vUv * asp * mix(2.0, 20.0, f.z));
    col = mix(col, 1.0 - col, mod(q.x + q.y, 2.0) * f.x * f.y);
  }

  // ── scanlines ──
  f = uFx[FX_SCAN];
  if (f.x > 0.0) {
    float s = 0.5 + 0.5 * sin((vUv.y * mix(30.0, 300.0, f.z) + f.w) * TAU);
    col *= 1.0 - f.x * f.y * 0.9 * smoothstep(0.3, 0.7, s);
  }

  col *= outline;

  f = uFx[FX_GRAIN];
  if (f.x > 0.0) col += (hash21(vUv * uRes + fract(uTime) * 91.7) - 0.5) * f.x * f.y * 0.6;

  // ── hits ──
  col = mix(col, 1.0 - col, uInvert);
  col *= 1.0 - uDim;
  col += uFlash;
  col *= 1.0 - uBlack;
  outColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}`;
