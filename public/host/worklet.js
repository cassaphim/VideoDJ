// Runs on the audio thread. Boils the incoming sound down to ~200 tiny summaries a
// second (waveform peaks plus low / mid / high energy) and posts them to the page.

const FIELDS = 5; // min, max, low, mid, high
const BATCH = 2; // hops per message

class MishmashAnalyzer extends AudioWorkletProcessor {
  constructor() {
    super();
    this.hop = Math.round(sampleRate / 200);
    this.aLow = 1 - Math.exp((-2 * Math.PI * 160) / sampleRate);
    this.aHigh = 1 - Math.exp((-2 * Math.PI * 2500) / sampleRate);
    this.l1 = this.l2 = this.h1 = this.h2 = 0;
    this.n = 0;
    this.k = 0;
    this.out = new Float32Array(FIELDS * BATCH);
    this.clear();
    this.port.postMessage({ rate: sampleRate / this.hop });
  }

  clear() {
    this.min = 0;
    this.max = 0;
    this.low = this.mid = this.high = 0;
  }

  process(inputs) {
    const input = inputs[0];
    const left = input && input[0];
    const right = input && input[1];
    for (let i = 0; i < 128; i++) {
      const x = left ? (right ? (left[i] + right[i]) * 0.5 : left[i]) : 0;
      // two one-pole filters in a row per split: gentle, cheap, good enough to tell kick from hat
      this.l1 += this.aLow * (x - this.l1);
      this.l2 += this.aLow * (this.l1 - this.l2);
      this.h1 += this.aHigh * (x - this.h1);
      this.h2 += this.aHigh * (this.h1 - this.h2);
      const low = this.l2;
      const high = x - this.h2;
      const mid = this.h2 - low;
      if (x < this.min) this.min = x;
      if (x > this.max) this.max = x;
      this.low += low * low;
      this.mid += mid * mid;
      this.high += high * high;
      if (++this.n === this.hop) {
        const o = this.k * FIELDS;
        this.out[o] = this.min;
        this.out[o + 1] = this.max;
        this.out[o + 2] = this.low / this.hop;
        this.out[o + 3] = this.mid / this.hop;
        this.out[o + 4] = this.high / this.hop;
        this.n = 0;
        this.clear();
        if (++this.k === BATCH) {
          this.k = 0;
          this.port.postMessage({ t: currentTime + (i + 1) / sampleRate, data: this.out.slice() });
        }
      }
    }
    return true;
  }
}

registerProcessor('mishmash-analyzer', MishmashAnalyzer);
