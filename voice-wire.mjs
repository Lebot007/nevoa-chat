export const VOICE_RATE = 12000;
export const VOICE_SAMPLES = 480;
export const VOICE_SECONDS = VOICE_SAMPLES / VOICE_RATE;
const BYTES = 12 + VOICE_SAMPLES;
const MU = 255, LOG = Math.log1p(MU);
export function encodeVoiceFrame(epoch, seq, pcm) {
  if (!(epoch instanceof Uint8Array) || epoch.length !== 8 || !Number.isInteger(seq) || seq < 0 || seq > 0xffffffff || !(pcm instanceof Float32Array) || pcm.length !== VOICE_SAMPLES) return null;
  const out = new Uint8Array(BYTES);
  out.set(epoch);
  new DataView(out.buffer).setUint32(8, seq);
  for (let i = 0; i < pcm.length; i++) {
    const raw = Number.isFinite(pcm[i]) ? pcm[i] : 0;
    const x = Math.max(-1, Math.min(1, raw));
    out[i + 12] = Math.round(128 + Math.sign(x) * 127 * Math.log1p(MU * Math.abs(x)) / LOG);
  }
  return out;
}
export function decodeVoiceFrame(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length !== BYTES) return null;
  const samples = new Float32Array(VOICE_SAMPLES);
  for (let i = 0; i < samples.length; i++) {
    const y = Math.max(-1, (bytes[i + 12] - 128) / 127);
    samples[i] = Math.sign(y) * Math.expm1(Math.abs(y) * LOG) / MU;
  }
  return {
    epoch: Array.from(bytes.subarray(0, 8), b => b.toString(16).padStart(2, '0')).join(''),
    seq: new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(8), samples
  };
}
export class TalkQueue {
  constructor() { this.pending = new Map(); this.reset(); }
  reset() { this.pending.clear(); this.next = null; this.started = false; this.wait = 0; }
  get size() { return this.pending.size; }
  push(seq, samples) {
    if (!Number.isInteger(seq) || seq < 0 || seq > 0xffffffff || !(samples instanceof Float32Array) || samples.length !== VOICE_SAMPLES || (this.started && seq < this.next) || this.pending.has(seq)) return false;
    if (this.next !== null && this.started && seq > this.next + 32) this.reset();
    this.pending.set(seq, samples);
    if (this.pending.size > 10) {
      this.pending.delete(Math.min(...this.pending.keys()));
      this.next = Math.min(...this.pending.keys()); this.started = false; this.wait = 0;
    }
    if (!this.started) this.next = Math.min(...this.pending.keys());
    return true;
  }
  pull() {
    if (!this.size) return null;
    let value = this.pending.get(this.next);
    if (!value) {
      if (this.wait++ < 2 && this.size < 4) return null;
      this.next = Math.min(...this.pending.keys());
      value = this.pending.get(this.next);
    }
    this.pending.delete(this.next++);
    this.started = true; this.wait = 0;
    return value;
  }
}
