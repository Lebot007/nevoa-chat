import assert from 'node:assert/strict';
import { VoiceCapture } from '../voice-capture.mjs';
import { VOICE_RATE } from '../voice-wire.mjs';

for (const rate of [44100, 48000]) {
  for (const [pitch, [min, max]] of Object.entries({ grave: [175, 202], normal: [244, 256], aguda: [307, 348] })) {
    const frames = [], dsp = new VoiceCapture(rate, frame => frames.push(frame));
    const src = Float32Array.from({ length: rate * 2 }, (_, i) => .6 * Math.sin(i * 250 * 2 * Math.PI / rate));
    for (let i = 0; i < src.length; i += 128) dsp.feed(src.subarray(i, i + 128), pitch);
    const samples = frames.flatMap(a => Array.from(a)).slice(VOICE_RATE / 2);
    let crossings = 0;
    for (let i = 1; i < samples.length; i++) if (samples[i] > 0 && samples[i - 1] <= 0) crossings++;
    const hz = crossings / (samples.length / VOICE_RATE);
    assert.ok(hz >= min && hz <= max, pitch + ': ' + hz + ' Hz');
    assert.equal(frames.length, 50, 'A modulação deve preservar a duração.');
    console.log(rate, pitch, hz.toFixed(1) + ' Hz', '50 quadros');
  }
}
