// The console's side of the network: who has joined, what they're sending, and the
// WebRTC handshakes that bring their live video and audio straight to this computer.

import { videoSource, canvasSource } from './sources.js';

export class HostNet extends EventTarget {
  /**
   * @param {import('./sources.js').Sources} sources
   * @param {import('./audio.js').AudioEngine} audio
   */
  constructor(sources, audio) {
    super();
    this.sources = sources;
    this.audio = audio;
    /** guest id → { id, name, device, pc, ice, streams, metas, chain } */
    this.peers = new Map();
    this.info = { code: '', urls: [] };
    this.outbox = [];
    this.sending = false;
  }

  connect() {
    const es = new EventSource('/api/events?role=host');
    es.onmessage = (e) => this.#handle(JSON.parse(e.data));
    es.onopen = () => this.#emit('status', { online: true });
    es.onerror = () => this.#emit('status', { online: false });
    this.es = es;
  }

  #emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }

  /** Queue a message for one guest (or '*' for everyone) and send in order. */
  send(to, msg) {
    this.outbox.push({ to, ...msg });
    if (this.sending) return;
    this.sending = true;
    queueMicrotask(async () => {
      while (this.outbox.length) {
        const batch = this.outbox.splice(0);
        try {
          await fetch('/api/send?id=host', { method: 'POST', body: JSON.stringify(batch) });
        } catch { /* server gone; the stream's error handler reports it */ }
      }
      this.sending = false;
    });
  }

  #peer(id, card) {
    let p = this.peers.get(id);
    if (!p) {
      p = { id, name: 'Guest', device: '', pc: null, ice: [], streams: new Map(), metas: new Map(), chain: Promise.resolve() };
      this.peers.set(id, p);
    }
    if (card) { p.name = card.name; p.device = card.device; }
    return p;
  }

  #handle(m) {
    switch (m.t) {
      case 'welcome':
        this.info = { code: m.code, urls: m.urls };
        // after a server restart, guests come back under new ids: drop anyone it no longer knows
        for (const p of [...this.peers.values()]) {
          if (!m.guests.some((g) => g.id === p.id)) { this.#clear(p); this.peers.delete(p.id); }
        }
        for (const g of m.guests) this.#peer(g.id, g);
        this.#emit('info', this.info);
        this.#emit('guests');
        break;
      case 'replaced':
        this.es.close();
        this.#emit('replaced');
        break;
      case 'guest-join':
      case 'guest-update': {
        const p = this.#peer(m.from, m.guest);
        for (const meta of p.metas.values()) {
          const src = this.sources.get(meta.sid);
          if (src) { src.owner = p.name; this.sources.touch(src); }
        }
        this.#emit('guests', m.t === 'guest-join' ? { joined: p } : undefined);
        break;
      }
      case 'guest-leave': {
        const p = this.peers.get(m.from);
        if (!p) break;
        this.#clear(p);
        this.peers.delete(m.from);
        this.#emit('guests', { left: p });
        break;
      }
      case 'reset':
        this.#clear(this.#peer(m.from));
        break;
      case 'src-add': {
        const p = this.#peer(m.from);
        p.metas.set(m.sid, { sid: m.sid, kind: m.kind, label: String(m.label || m.kind).slice(0, 40), mode: m.mode, streamId: m.streamId, video: !!m.video, audio: !!m.audio });
        const known = this.sources.get(m.sid);
        if (known && known.label !== p.metas.get(m.sid).label) { known.label = p.metas.get(m.sid).label; this.sources.touch(known); } // renamed
        this.#attach(p, p.metas.get(m.sid));
        break;
      }
      case 'src-remove': {
        const p = this.#peer(m.from);
        p.metas.delete(m.sid);
        this.sources.remove(m.sid);
        this.audio.removeGuestInput(m.sid);
        break;
      }
      case 'frame':
        this.#loadFrame(m.sid, m.v);
        break;
      case 'offer': {
        const p = this.#peer(m.from);
        p.chain = p.chain.then(() => this.#answer(p, m.sdp, m.gen)).catch((err) => console.warn('WebRTC answer failed', err));
        break;
      }
      case 'ice': {
        const p = this.#peer(m.from);
        if (p.pc && p.pc.remoteDescription) p.pc.addIceCandidate(m.c).catch(() => {});
        else p.ice.push(m.c);
        break;
      }
    }
  }

  #clear(p) {
    for (const sid of p.metas.keys()) {
      this.sources.remove(sid);
      this.audio.removeGuestInput(sid);
    }
    p.metas.clear();
    p.streams.clear();
    p.ice = [];
    if (p.pc) { p.pc.close(); p.pc = null; }
  }

  async #answer(p, sdp, gen) {
    if (!p.pc) {
      // no STUN/TURN: everyone is on the same network, so direct addresses are enough
      const pc = (p.pc = new RTCPeerConnection({ iceServers: [] }));
      pc.onicecandidate = (e) => e.candidate && this.send(p.id, { t: 'ice', c: e.candidate.toJSON() });
      pc.ontrack = (e) => {
        const stream = e.streams[0];
        if (!stream) return;
        p.streams.set(stream.id, stream);
        for (const meta of p.metas.values()) if (meta.streamId === stream.id) this.#attach(p, meta);
      };
    }
    await p.pc.setRemoteDescription({ type: 'offer', sdp });
    for (const c of p.ice.splice(0)) p.pc.addIceCandidate(c).catch(() => {});
    const answer = await p.pc.createAnswer();
    await p.pc.setLocalDescription(answer);
    this.send(p.id, { t: 'answer', sdp: p.pc.localDescription.sdp, gen });
  }

  /** Turn a guest's announcement (+ its stream, once it lands) into a source on the list. */
  #attach(p, meta) {
    const base = { id: meta.sid, label: meta.label, owner: p.name, ownerId: p.id, kind: meta.kind };
    if (meta.mode !== 'rtc') {
      if (meta.video && !this.sources.get(meta.sid)) this.sources.add(canvasSource({ ...base, width: 16, height: 9 }));
      return;
    }
    const stream = p.streams.get(meta.streamId);
    if (!stream) return; // announcement arrived first; ontrack will call back
    if (meta.video && stream.getVideoTracks().length && !this.sources.get(meta.sid)) {
      this.sources.add(videoSource({ ...base, stream: new MediaStream(stream.getVideoTracks()) }));
    }
    if (meta.audio && stream.getAudioTracks().length && !this.audio.guestInputs.has(meta.sid)) {
      this.audio.addGuestInput(meta.sid, `${p.name} · ${meta.label}`, new MediaStream(stream.getAudioTracks()));
    }
  }

  /** Stills and slow-lane frames come through the server; fetch only the newest. */
  async #loadFrame(sid, v) {
    const src = this.sources.get(sid);
    if (!src || !src.show) return;
    src.wantFrame = v;
    if (src.loadingFrame) return;
    src.loadingFrame = true;
    try {
      while (src.gotFrame !== src.wantFrame && !src.lost) {
        const want = src.wantFrame;
        const res = await fetch(`/api/frame?sid=${encodeURIComponent(sid)}&v=${want}`);
        if (!res.ok) break;
        const bitmap = await createImageBitmap(await res.blob());
        src.show(bitmap);
        bitmap.close();
        src.gotFrame = want;
        this.sources.touch(src);
      }
    } catch { /* a bad image; skip it */ }
    src.loadingFrame = false;
  }
}
