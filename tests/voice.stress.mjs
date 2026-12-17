import assert from 'node:assert/strict';
import { encodeVoiceFrame, decodeVoiceFrame, TalkQueue } from '../voice-wire.mjs';

const bytes = Uint8Array.from([0, 1, 2, 3, 117, 128, 254, 255]);
const epoch = '000102037580feff';
const n = 480;
const expected = 10860;
// Conservative absolute full-scale bound for an 8-bit companded stream.
const maxError = 0.06;
let completed = 0;
let observedMax = 0;
for (let id = 0; id < expected; id++) {
  const src = new Float32Array(n);
  let random = (0x9e3779b9 ^ id) >>> 0;
  for (let i = 0; i < n; i++) {
    random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
    const r = random / 0xffffffff * 2 - 1;
    switch (id % 5) {
      case 0: src[i] = 0.94 * Math.sin(i * (0.017 + (id % 97) / 1000)); break;
      case 1: src[i] = r; break;
      case 2: src[i] = 0.02 * r; break;
      case 3: src[i] = i % 2 ? -1 : 1; break;
      case 4: src[i] = 2 * (i % (12 + id % 24)) / (11 + id % 24) - 1; break;
    }
  }
  // Distinct PCM vectors independent of the sequence metadata.
  for (let bit = 0; bit < 14; bit++) src[bit] = (id >>> bit) & 1 ? 0.25 : -0.25;
  const seq = (id * 391939) >>> 0;
  const packet = encodeVoiceFrame(bytes, seq, src);
  assert.ok(packet instanceof Uint8Array, 'packet type');
  assert.equal(packet.length, 492, 'packet length');
  const decoded = decodeVoiceFrame(packet);
  assert.ok(decoded, 'valid packet must decode');
  assert.equal(decoded.epoch, epoch, 'epoch roundtrip');
  assert.equal(decoded.seq, seq, 'uint32 sequence roundtrip');
  assert.ok(decoded.samples instanceof Float32Array, 'PCM type');
  assert.equal(decoded.samples.length, n, 'PCM length');
  for (let i = 0; i < n; i++) {
    const error = Math.abs(src[i] - decoded.samples[i]);
    assert.ok(Number.isFinite(error) && error <= maxError, 'PCM error: case ' + id + ' sample ' + i + ': ' + error);
    observedMax = Math.max(observedMax, error);
  }
  const queue = new TalkQueue();
  assert.equal(queue.push(seq, decoded.samples), true, 'first arrival accepted');
  const mirror = decodeVoiceFrame(packet.slice());
  assert.equal(queue.push(seq, mirror.samples), false, 'duplicate rejected');
  assert.deepEqual(queue.pull(), decoded.samples, 'one correct payload delivered');
  assert.equal(queue.pull(), null, 'no second copy');
  completed++;
}
assert.equal(completed, expected);

const zero = new Float32Array(n);
const code = encodeVoiceFrame(bytes, 0, zero);
const payload = new Float32Array(n).fill(0.5);
const negative = new Float32Array(n).fill(-0.5);
const boundary = [
  ['zero sequence', () => assert.equal(decodeVoiceFrame(code).seq, 0)],
  ['maximum sequence', () => assert.equal(decodeVoiceFrame(encodeVoiceFrame(bytes, 0xffffffff, zero)).seq, 0xffffffff)],
  ['high-bit sequence', () => assert.equal(decodeVoiceFrame(encodeVoiceFrame(bytes, 0x80000000, zero)).seq, 0x80000000)],
  ['silence near zero', () => assert.ok(decodeVoiceFrame(code).samples.every(x => Math.abs(x) <= maxError))],
  ['empty packet', () => assert.equal(decodeVoiceFrame(new Uint8Array(0)), null)],
  ['short packet', () => assert.equal(decodeVoiceFrame(code.subarray(0, 491)), null)],
  ['long packet', () => assert.equal(decodeVoiceFrame(new Uint8Array(493)), null)],
  ['subarray with nonzero byte offset', () => {
    const wrapped = new Uint8Array(500);
    wrapped.set(code, 4);
    assert.equal(decodeVoiceFrame(wrapped.subarray(4, 496)).epoch, epoch);
  }],
  ['small reorder before drain', () => {
    const q = new TalkQueue();
    assert.equal(q.push(10, zero), true);
    assert.equal(q.push(12, negative), true);
    assert.equal(q.push(11, payload), true);
    assert.deepEqual(q.pull(), zero);
    assert.deepEqual(q.pull(), payload);
    assert.deepEqual(q.pull(), negative);
    assert.equal(q.pull(), null);
  }],
  ['queue bound', () => {
    const q = new TalkQueue();
    for (let i = 0; i < 1024; i++) q.push(i, zero);
    let drained = 0;
    while (drained < 1024 && q.pull() !== null) drained++;
    assert.ok(drained > 0 && drained < 1024, 'deferred backlog must be bounded and nonempty');
  }],
  ['reset clears queue and dedup state', () => {
    const q = new TalkQueue();
    assert.equal(q.push(123, zero), true);
    q.reset();
    assert.equal(q.pull(), null);
    assert.equal(q.push(123, payload), true);
    assert.deepEqual(q.pull(), payload);
  }],
];
for (const [name, run] of boundary) {
  try { run(); } catch (err) { throw new Error('Boundary failed: ' + name, { cause: err }); }
}
console.log(JSON.stringify({ completed, distinctPayloads: completed, boundariesPassed: boundary.length, observedMax }, null, 2));
