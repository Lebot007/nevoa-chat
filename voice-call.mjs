import { encodeVoiceFrame, decodeVoiceFrame, TalkQueue, VOICE_RATE, VOICE_SECONDS } from './voice-wire.mjs';
import { VoiceCapture } from './voice-capture.mjs';

const HEARTBEAT = 3500;
const EXPIRY = 12000;
export function createVoice({ control, packet, allowed, peer, online, notify }) {
  const byId = id => document.getElementById(id);
  const ui = Object.fromEntries(['bar','trigger','join','mute','end','pitch','title','status'].map(k => [k, byId('call-' + k)]));
  const Audio = window.AudioContext || window.webkitAudioContext;
  const peers = new Map();
  let local = null, pending = false, generation = 0, pitch = 'normal', muted = false;
  let tx = 0, rx = 0, lastBeat = 0, lastAgc = null;
  const running = () => !!local && !!local.capture;
  function show() {
    const active = running(), n = peers.size;
    const state = pending ? 'connecting' : active ? 'active' : n ? 'incoming' : 'idle';
    ui.bar.hidden = state === 'idle';
    ui.bar.dataset.callState = state;
    ui.trigger.disabled = !allowed() || pending;
    ui.trigger.setAttribute('aria-expanded', String(state !== 'idle'));
    ui.trigger.setAttribute('aria-pressed', String(active));
    ui.title.textContent = pending ? 'Abrindo microfone…' : active ? 'Chamada de voz' : 'Chamada na sala';
    ui.status.textContent = pending ? 'Aguardando o navegador' : active
      ? (!online() ? 'Reconectando… · chat permanece disponível' :
           [n ? n + 1 + ' na chamada' : 'Aguardando outras pessoas', muted ? 'Microfone mudo' : (lastAgc === false ? 'Ganho automático desligado' : 'Ganho automático não confirmado')].join(' · '))
      : n + (n === 1 ? ' pessoa na chamada' : ' pessoas na chamada');
    ui.join.hidden = state !== 'incoming'; ui.mute.hidden = !active;
    ui.pitch.closest('.call-pitch').hidden = !active;
    ui.end.hidden = !active && !pending;
    ui.mute.textContent = muted ? 'Ativar microfone' : 'Silenciar';
    ui.mute.setAttribute('aria-pressed', String(muted));
  }
  function dispose(room) {
    if (!room) return;
    for (const track of room.stream?.getTracks() || []) track.stop();
    try { room.capture?.port?.close(); room.capture?.disconnect(); room.source?.disconnect(); room.filter?.disconnect(); } catch {}
    room.ctx.close().catch(() => {});
  }
  function stop(announce = true) {
    generation++;
    const room = local;
    local = null; pending = false; muted = false; lastAgc = null;
    if (announce && room?.epoch) control({ t: 'call-state', id: room.epoch, on: false });
    dispose(room);
    for (const p of peers.values()) stopPlayback(p);
    show();
  }
  function stopPlayback(p) {
    p.q.reset(); p.at = 0;
    for (const source of p.sources) { try { source.stop(); } catch {} }
    p.sources.clear();
  }
  function forget(id) {
    const p = peers.get(id);
    if (p) { stopPlayback(p); peers.delete(id); show(); }
  }
  function reset() {
    stop(false);
    for (const id of peers.keys()) forget(id);
    tx = rx = 0;
  }
  const hex = bytes => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  function heartbeat() {
    if (!running() || !online()) return;
    lastBeat = Date.now();
    control({ t: 'call-state', id: local.epoch, on: true, mute: muted });
  }
  function setCaptureState() {
    if (!running()) return;
    const track = local.stream.getAudioTracks()[0];
    if (track) track.enabled = !muted;
    local.capture.port?.postMessage({ pitch, muted });
    local.fallback?.reset();
    heartbeat();
    show();
  }
  async function start() {
    if (pending || running() || !allowed()) return;
    if (!Audio || !navigator.mediaDevices?.getUserMedia) { notify('warn', 'Este navegador não disponibiliza microfone neste contexto. O chat continua funcionando.'); return; }
    const gen = ++generation;
    pitch = ui.pitch.value;
    pending = true;
    show();
    let room, stream;
    try {
      // Retomar o áudio ainda no gesto de clique funciona também em navegadores móveis.
      const ctx = new Audio({ latencyHint: 'interactive' });
      room = { ctx, seq: 0, inFlight: 0 };
      local = room;
      const resumed = ctx.resume();
      resumed.catch(() => {});
      const constraints = { channelCount: 1, autoGainControl: false, echoCancellation: true, noiseSuppression: false };
      stream = await navigator.mediaDevices.getUserMedia({ audio: constraints, video: false });
      if (gen !== generation) { stream.getTracks().forEach(t => t.stop()); return; }
      room.stream = stream;
      await resumed;
      if (gen !== generation) return;
      const track = stream.getAudioTracks()[0];
      if (!track) throw new Error('missing-track');
      lastAgc = track.getSettings?.().autoGainControl ?? null;
      if (lastAgc === true) {
        try { await track.applyConstraints({ autoGainControl: { exact: false } }); } catch {}
        lastAgc = track.getSettings?.().autoGainControl ?? null;
        if (lastAgc === true) throw new Error('auto-gain');
      }
      if (gen !== generation) return;
      room.epochBytes = crypto.getRandomValues(new Uint8Array(8));
      room.epoch = hex(room.epochBytes);
      room.source = ctx.createMediaStreamSource(stream);
      room.filter = ctx.createBiquadFilter(); room.filter.type = 'lowpass'; room.filter.frequency.value = 4600;
      room.source.connect(room.filter);
      const submit = frame => {
        if (local !== room || muted || !online() || !peers.size || room.inFlight >= 3) return;
        const f = encodeVoiceFrame(room.epochBytes, room.seq++, frame);
        if (!f) return;
        room.inFlight++;
        Promise.resolve(packet(f, () => room === local && !muted)).then(sent => { if (sent && local === room) tx++; }, () => {}).finally(() => room.inFlight--);
      };
      let capture;
      if (ctx.audioWorklet && typeof AudioWorkletNode === 'function') {
        try {
          await ctx.audioWorklet.addModule(new URL('./voice-worklet.mjs', import.meta.url));
          if (gen !== generation) return;
          capture = new AudioWorkletNode(ctx, 'nevoa-capture', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
          capture.port.onmessage = ({ data }) => submit(data);
        } catch {}
      }
      if (gen !== generation) return;
      if (!capture && typeof ctx.createScriptProcessor === 'function') {
        capture = ctx.createScriptProcessor(1024, 1, 1);
        room.fallback = new VoiceCapture(ctx.sampleRate, submit);
        capture.onaudioprocess = event => {
          event.outputBuffer.getChannelData(0).fill(0);
          if (!muted && room === local) room.fallback.feed(event.inputBuffer.getChannelData(0), pitch);
        };
      }
      if (!capture) throw new Error('no-processor');
      room.capture = capture;
      room.filter.connect(capture);
      // Capture emits silence at its graph output; the local microphone is never played back.
      capture.connect(ctx.destination);
      track.addEventListener('ended', () => { if (local === room) { stop(); notify('warn', 'O navegador interrompeu o microfone.'); } }, { once: true });
      pending = false;
      tx = rx = 0;
      setCaptureState();
    } catch (e) {
      if (gen !== generation) return;
      stop(false);
      const message = e.message === 'auto-gain' ? 'O navegador manteve o ganho automático ligado. A chamada não foi aberta.'
        : e.name === 'NotAllowedError' ? 'Microfone não autorizado. Você pode continuar pelo chat.'
        : 'Não deu pra abrir o microfone. Confira o dispositivo e tente de novo.';
      notify('warn', message);
    }
  }
  function receiveState(o, from) {
    if (!peer(from) || typeof o.id !== 'string' || !/^[0-9a-f]{16}$/.test(o.id) || typeof o.on !== 'boolean') return;
    const old = peers.get(from);
    if (!o.on) { if (old?.epoch === o.id) forget(from); return; }
    if (old?.epoch !== o.id) {
      if (old) stopPlayback(old);
      peers.set(from, { epoch: o.id, q: new TalkQueue(), at: 0, sources: new Set() });
      heartbeat();
    }
    const p = peers.get(from);
    p.seen = Date.now();
    if (p.muted !== !!o.mute) {
      p.muted = !!o.mute;
      if (p.muted) stopPlayback(p);
    }
    show();
  }
  function receivePacket(bytes, from) {
    if (!running() || !peer(from)) return;
    const p = peers.get(from);
    if (!p || p.muted) return;
    const frame = decodeVoiceFrame(bytes);
    if (!frame || p.epoch !== frame.epoch) return;
    if (p.q.push(frame.seq, frame.samples)) {
      p.seen = Date.now();
      rx++;
    }
  }
  function tick() {
    const now = Date.now();
    for (const [id, p] of peers) if (now - p.seen > EXPIRY || !peer(id)) forget(id);
    if (!running()) return;
    if (now - lastBeat >= HEARTBEAT) heartbeat();
    const { ctx } = local;
    if (ctx.state !== 'running') return;
    for (const p of peers.values()) {
      if (p.muted || !p.q.size || p.at > ctx.currentTime + .075) continue;
      if (p.at < ctx.currentTime) {
        if (p.q.size < 2) continue;
        p.at = ctx.currentTime + .018;
      }
      const pcm = p.q.pull();
      if (!pcm) continue;
      const b = ctx.createBuffer(1, pcm.length, VOICE_RATE); b.copyToChannel(pcm, 0);
      const source = ctx.createBufferSource(), gain = ctx.createGain();
      source.buffer = b; gain.gain.value = Math.min(.92, 1 / Math.sqrt(Math.max(1, peers.size)));
      source.connect(gain); gain.connect(ctx.destination);
      p.sources.add(source);
      source.onended = () => { p.sources.delete(source); source.disconnect(); gain.disconnect(); };
      source.start(p.at); p.at += VOICE_SECONDS;
    }
  }
  ui.trigger.addEventListener('click', () => { if (ui.bar.hidden || !running()) start(); else ui.mute.focus(); });
  ui.join.addEventListener('click', start);
  ui.end.addEventListener('click', () => { stop(); ui.trigger.focus(); });
  ui.mute.addEventListener('click', () => { muted = !muted; setCaptureState(); });
  ui.pitch.addEventListener('change', () => { pitch = ui.pitch.value; setCaptureState(); });
  function update() { show(); }
  setInterval(tick, 25);
  addEventListener('pagehide', () => stop(false));
  show();
  return { reset, update, forget, receiveState, receivePacket, stats: () => ({ active: running(), tx, rx, muted, pitch, members: peers.size }) };
}
