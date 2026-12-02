// The picture engine: takes up to three sources (what's live, what's coming in, and a
// layer on top) plus a frame's worth of numbers, and draws the stage with WebGL.

import { FX } from './fx.js';
import { VERT, MIX_FRAG, POST_FRAG } from './shaders.js';

const hexToRgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);

export class Engine {
  /** @param {HTMLCanvasElement} canvas */
  constructor(canvas) {
    this.canvas = canvas;
    const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, powerPreference: 'high-performance' });
    if (!gl) throw new Error('This browser has no WebGL2. Try a current Chrome, Edge or Safari.');
    this.gl = gl;
    this.mix = this.#program(VERT, MIX_FRAG);
    this.post = this.#program(VERT, POST_FRAG);

    const quad = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    this.black = this.#texture();
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));

    /** source id → { tex, w, h, version } */
    this.cache = new Map();
    this.main = null; // source that's live
    this.next = null; // source arriving in a transition
    this.layer = null; // source blended on top
    this.flip = 0;
    this.setSize(canvas.width, canvas.height);
  }

  #program(vsSrc, fsSrc) {
    const gl = this.gl;
    const compile = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(`Shader: ${gl.getShaderInfoLog(s)}`);
      return s;
    };
    const p = gl.createProgram();
    gl.attachShader(p, compile(gl.VERTEX_SHADER, vsSrc));
    gl.attachShader(p, compile(gl.FRAGMENT_SHADER, fsSrc));
    gl.bindAttribLocation(p, 0, 'aPos');
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(`Program: ${gl.getProgramInfoLog(p)}`);
    const uniforms = {};
    const count = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < count; i++) {
      const name = gl.getActiveUniform(p, i).name.replace(/\[0\]$/, '');
      uniforms[name] = gl.getUniformLocation(p, name);
    }
    return { p, u: uniforms };
  }

  #texture() {
    const gl = this.gl;
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  }

  setSize(w, h) {
    const gl = this.gl;
    this.canvas.width = w;
    this.canvas.height = h;
    this.w = w;
    this.h = h;
    for (const t of this.fbo || []) { gl.deleteTexture(t.tex); gl.deleteFramebuffer(t.fb); }
    this.fbo = [0, 1].map(() => {
      const tex = this.#texture();
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      const fb = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      gl.clearColor(0, 0, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      return { tex, fb };
    });
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  /** Copy a source's newest frame to the GPU if it changed. Returns its cache record. */
  #upload(src) {
    if (!src) return null;
    const gl = this.gl;
    let rec = this.cache.get(src.id);
    if (!rec) {
      rec = { tex: this.#texture(), w: 0, h: 0, version: -1 };
      this.cache.set(src.id, rec);
    }
    const el = src.el;
    if (!el || src.lost) return rec; // gone: keep showing its last frame
    const w = el.videoWidth || el.width;
    const h = el.videoHeight || el.height;
    const isVideo = el instanceof HTMLVideoElement;
    const ready = isVideo ? el.readyState >= 2 && w > 0 : w > 0;
    // some browsers stop announcing new video frames for off-screen elements;
    // if a video has gone quiet, just copy it every frame
    const quiet = isVideo && performance.now() - (src.lastTick || 0) > 120;
    if (!ready || (rec.version === src.version && !quiet)) return rec;
    gl.bindTexture(gl.TEXTURE_2D, rec.tex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    try {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, el);
      rec.w = w;
      rec.h = h;
      rec.version = src.version;
    } catch { /* frame not decodable yet — try again next time */ }
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    return rec;
  }

  /** Free GPU memory for a source that's left and isn't on stage. */
  forget(id) {
    if ([this.main, this.next, this.layer].some((s) => s && s.id === id)) return;
    const rec = this.cache.get(id);
    if (rec) { this.gl.deleteTexture(rec.tex); this.cache.delete(id); }
  }

  #fit(rec) {
    if (!rec || !rec.w) return [1, 1];
    const canvasAspect = this.w / this.h;
    const srcAspect = rec.w / rec.h;
    return srcAspect > canvasAspect ? [canvasAspect / srcAspect, 1] : [1, srcAspect / canvasAspect];
  }

  /**
   * Draw one frame.
   * @param {object} f  numbers for this frame — see frame() in main.js
   */
  render(f) {
    const gl = this.gl;
    const a = this.#upload(this.main);
    const b = f.trans > 0 ? this.#upload(this.next) : null;
    const c = f.overlay > 0 ? this.#upload(this.layer) : null;
    const tex = (rec) => (rec && rec.w ? rec.tex : this.black);
    const has = (rec) => (rec && rec.w ? 1 : 0);
    const cur = this.fbo[this.flip];
    const prev = this.fbo[1 - this.flip];
    gl.bindVertexArray(this.vao);
    gl.viewport(0, 0, this.w, this.h);

    // pass 1: mix
    let u = this.mix.u;
    gl.useProgram(this.mix.p);
    gl.bindFramebuffer(gl.FRAMEBUFFER, cur.fb);
    [tex(a), tex(b), tex(c), prev.tex].forEach((t, i) => { gl.activeTexture(gl.TEXTURE0 + i); gl.bindTexture(gl.TEXTURE_2D, t); });
    gl.uniform1i(u.uA, 0);
    gl.uniform1i(u.uB, 1);
    gl.uniform1i(u.uC, 2);
    gl.uniform1i(u.uPrev, 3);
    gl.uniform2fv(u.uFitA, this.#fit(a));
    gl.uniform2fv(u.uFitB, this.#fit(b));
    gl.uniform2fv(u.uFitC, this.#fit(c));
    gl.uniform3f(u.uHas, has(a), has(b), has(c));
    gl.uniform4fv(u.uFx, f.fx);
    gl.uniform2f(u.uRes, this.w, this.h);
    gl.uniform1f(u.uAspect, this.w / this.h);
    gl.uniform1f(u.uTrans, f.trans);
    gl.uniform1i(u.uTransType, f.transType);
    gl.uniform1f(u.uOverlay, f.overlay);
    gl.uniform1i(u.uBlend, f.blend);
    gl.uniform1f(u.uPulse, f.pulse);
    gl.uniform1f(u.uZoom, f.zoom);
    gl.uniform1f(u.uRot, f.rot);
    gl.uniform1f(u.uHueAdd, f.hue);
    gl.uniform1f(u.uKal, f.kal);
    gl.uniform1f(u.uFb, f.fb);
    gl.uniform1f(u.uFbZoom, f.fbZoom);
    gl.uniform1f(u.uFbRot, f.fbRot);
    gl.uniform3fv(u.uDuoA, hexToRgb(f.duo[0]));
    gl.uniform3fv(u.uDuoB, hexToRgb(f.duo[1]));
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

    // pass 2: post → screen
    u = this.post.u;
    gl.useProgram(this.post.p);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, cur.tex);
    gl.uniform1i(u.uSrc, 0);
    gl.uniform4fv(u.uFx, f.fx);
    gl.uniform2f(u.uRes, this.w, this.h);
    gl.uniform1f(u.uAspect, this.w / this.h);
    gl.uniform1f(u.uTime, f.time);
    gl.uniform2f(u.uShake, f.shake[0], f.shake[1]);
    gl.uniform1f(u.uFlash, f.flash);
    gl.uniform1f(u.uBlack, f.black);
    gl.uniform1f(u.uInvert, f.invert);
    gl.uniform1f(u.uDim, f.dim);
    gl.uniform1f(u.uGlitch, f.glitch);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

    this.flip = 1 - this.flip;
  }
}

export const FX_COUNT = FX.length;
