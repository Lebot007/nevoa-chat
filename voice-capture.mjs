import { VOICE_RATE, VOICE_SAMPLES } from './voice-wire.mjs';

// Two overlapping delay taps keep the duration of speech unchanged while shifting its pitch.
export class VoiceCapture {
  constructor(rate, deliver) {
    this.step = rate / VOICE_RATE; this.deliver = deliver;
    this.grain = Math.round(rate * .045); this.ring = new Float32Array(1 << Math.ceil(Math.log2(this.grain + 16)));
    this.mask = this.ring.length - 1; this.reset();
  }
  reset() {
    this.ring.fill(0); this.pos = 0; this.phase = 0; this.prev = 0; this.time = 0; this.next = 1;
    this.frame = new Float32Array(VOICE_SAMPLES); this.used = 0;
  }
  feed(samples, pitch) {
    const ratio = pitch === 'grave' ? .77 : pitch === 'aguda' ? 1.30 : 1;
    for (let i = 0; i < samples.length; i++) {
      const input = samples[i]; this.ring[this.pos & this.mask] = input;
      let shifted = input;
      if (ratio !== 1) {
        this.phase = (this.phase + (1 - ratio) / this.grain + 1) % 1;
        const a = this.phase, b = (a + .5) % 1;
        const tap = p => {
          const position = this.pos - 2 - p * this.grain;
          const j = Math.floor(position), f = position - j;
          return this.ring[j & this.mask] * (1 - f) + this.ring[(j + 1) & this.mask] * f;
        };
        const w = .5 - .5 * Math.cos(a * Math.PI * 2);
        shifted = w * tap(a) + (1 - w) * tap(b);
      }
      this.pos++; this.time++;
      while (this.next <= this.time) {
        const f = this.next - this.time + 1;
        this.frame[this.used++] = this.prev + (shifted - this.prev) * f;
        this.next += this.step;
        if (this.used === VOICE_SAMPLES) {
          this.deliver(this.frame); this.frame = new Float32Array(VOICE_SAMPLES); this.used = 0;
        }
      }
      this.prev = shifted;
    }
  }
}
