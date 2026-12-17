import { VoiceCapture } from './voice-capture.mjs';
class NevoaCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.pitch = 'normal';
    this.muted = false;
    this.capture = new VoiceCapture(sampleRate, frame => this.port.postMessage(frame, [frame.buffer]));
    this.port.onmessage = ({ data }) => {
      this.muted = !!data.muted;
      this.pitch = data.pitch;
      this.capture.reset();
    };
  }
  process(inputs) {
    const input = inputs[0]?.[0];
    if (input && !this.muted) this.capture.feed(input, this.pitch);
    return true;
  }
}
registerProcessor('nevoa-capture', NevoaCapture);
