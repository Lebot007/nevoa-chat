// Teste de integração da chamada. Uso: CHROME=/caminho/chromium node tests/voice.e2e.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startBroker } from './broker.mjs';
import { serve } from './serve.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function until(why, probe, ms = 15_000) {
  const deadline = Date.now() + ms;
  do {
    const value = await probe();
    if (value) return value;
    await sleep(80);
  } while (Date.now() < deadline);
  throw new Error(why);
}

async function freePort() {
  const srv = createServer();
  srv.listen(0);
  await once(srv, 'listening');
  const { port } = srv.address();
  await new Promise((resolve, reject) => srv.close(error => error ? reject(error) : resolve()));
  return port;
}

// O Chromium fornece o WAV como microfone. Nenhum microfone físico é usado.
function microphoneWav() {
  const rate = 48_000;
  const samples = rate * 2;
  const wav = Buffer.alloc(44 + samples * 2);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) {
    const t = i / rate;
    wav.writeInt16LE(Math.round(3800 * Math.sin(2 * Math.PI * 440 * t) + 900 * Math.sin(2 * Math.PI * 660 * t)), 44 + 2 * i);
  }
  return wav;
}

async function cdp(url, onEvent = () => {}) {
  const ws = new WebSocket(url);
  const outstanding = new Map();
  let id = 0;
  ws.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    if (!message.id) return onEvent(message);
    const reply = outstanding.get(message.id);
    if (!reply) return;
    clearTimeout(reply.timeout);
    outstanding.delete(message.id);
    if (message.error) reply.reject(new Error(reply.method + ': ' + message.error.message));
    else reply.resolve(message.result);
  });
  ws.addEventListener('close', () => {
    for (const reply of outstanding.values()) {
      clearTimeout(reply.timeout);
      reply.reject(new Error('Chromium fechou durante ' + reply.method));
    }
    outstanding.clear();
  });
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      ws.close();
      reject(new Error('Tempo excedido ao conectar ao Chromium'));
    }, 8000);
    ws.addEventListener('open', () => { clearTimeout(timeout); resolve(); }, { once: true });
    ws.addEventListener('error', () => { clearTimeout(timeout); reject(new Error('Não foi possível conectar ao Chromium')); }, { once: true });
  });
  return {
    send(method, params = {}) {
      return new Promise((resolve, reject) => {
        const key = ++id;
        const timeout = setTimeout(() => {
          outstanding.delete(key);
          reject(new Error('Tempo excedido: ' + method));
        }, 8000);
        outstanding.set(key, { resolve, reject, timeout, method });
        try { ws.send(JSON.stringify({ id: key, method, params })); }
        catch (error) { clearTimeout(timeout); outstanding.delete(key); reject(error); }
      });
    },
    close: () => ws.close()
  };
}

function installProbe(mobile) {
  const qa = window.__voiceQa = {
    rtc: 0, gum: [], apply: [], tracks: [], deny: false, fallback: 0, frames: 0, tones: [],
    epochs: new Set(), snapshots: [], writes: []
  };
  // O construtor não pode ser usado nem substituído. Logo, ?nop2p não é necessário.
  // O perfil sem suporte devolve undefined; o perfil com API bloqueada lança, como extensões.
  for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'mozRTCPeerConnection']) {
    if (mobile) {
      Object.defineProperty(window, name, { value: undefined, configurable: false });
    } else {
      Object.defineProperty(window, name, { value: function BlockedRTC() {
        qa.rtc++;
        throw new DOMException('WebRTC bloqueado no teste', 'NotSupportedError');
      }, configurable: false });
    }
  }
  if (mobile) {
    for (const name of ['RTCRtpSender', 'RTCRtpReceiver', 'RTCDataChannel', 'AudioWorkletNode']) {
      Object.defineProperty(window, name, { value: undefined, configurable: false });
    }
    // Fixa só a identidade da aba de teste. Chaves continuam geradas pelo Web Crypto real.
    const room = new URLSearchParams(location.hash.slice(1)).get('r');
    if (/^[0-9a-f]{24}$/.test(room || '')) {
      sessionStorage.setItem('nevoa:me:' + room, JSON.stringify({ id: 'ffffffffffffffff', joinedAt: Date.now() }));
    }
    const legacy = AudioContext.prototype.createScriptProcessor;
    AudioContext.prototype.createScriptProcessor = function (...args) {
      qa.fallback++;
      return legacy.apply(this, args);
    };
  }
  const get = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia = async options => {
    qa.gum.push(JSON.parse(JSON.stringify(options ?? {})));
    if (qa.deny) throw new DOMException('Microfone negado no teste', 'NotAllowedError');
    const stream = await get(options);
    qa.tracks.push(...stream.getAudioTracks());
    return stream;
  };
  const apply = MediaStreamTrack.prototype.applyConstraints;
  MediaStreamTrack.prototype.applyConstraints = function (options) {
    if (this.kind === 'audio') qa.apply.push(JSON.parse(JSON.stringify(options ?? {})));
    return apply.call(this, options);
  };
  // Observa buffers que o app de fato agenda para tocar, não só o contador de pacotes.
  const start = AudioBufferSourceNode.prototype.start;
  AudioBufferSourceNode.prototype.start = function (...args) {
    const b = this.buffer;
    if (b && b.duration >= .025 && b.duration <= .08) {
      const x = b.getChannelData(0);
      let energy = 0;
      for (const sample of x) energy += sample * sample;
      if (Math.sqrt(energy / x.length) > .008) {
        qa.frames++;
        if (qa.frames % 3 === 0) {
          let best = { power: -1, hz: 0 };
          for (let hz = 270; hz <= 650; hz += 5) {
            const c = 2 * Math.cos(2 * Math.PI * hz / b.sampleRate);
            let z1 = 0, z2 = 0;
            for (const sample of x) {
              const z = sample + c * z1 - z2;
              z2 = z1; z1 = z;
            }
            const power = z1*z1 + z2*z2 - c*z1*z2;
            if (power > best.power) best = { power, hz };
          }
          qa.tones.push({ frame: qa.frames, hz: best.hz });
          if (qa.tones.length > 30) qa.tones.shift();
        }
      }
    }
    return start.apply(this, args);
  };
  // Registra só estruturas sintéticas em RAM, antes da cifra, para separar
  // os identificadores transmitidos do que o app decide gravar localmente.
  const encrypt = SubtleCrypto.prototype.encrypt;
  const decoder = new TextDecoder();
  SubtleCrypto.prototype.encrypt = function (algorithm, key, value) {
    if (ArrayBuffer.isView(value) && value.byteLength) {
      const x = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      try {
        if (x[0] === 1 && algorithm.additionalData) {
          const msg = JSON.parse(decoder.decode(x.subarray(1)));
          if (msg.t === 'call-state' && /^[0-9a-f]{16}$/.test(msg.id)) qa.epochs.add(msg.id);
        } else if (x[0] === 123 && !algorithm.additionalData) {
          const entry = JSON.parse(decoder.decode(x));
          if (Array.isArray(entry.messages)) qa.snapshots.push(entry);
        }
      } catch {}
    }
    return encrypt.call(this, algorithm, key, value);
  };
  const set = Storage.prototype.setItem;
  Storage.prototype.setItem = function (key, value) {
    qa.writes.push([String(key), String(value)]);
    return set.call(this, key, value);
  };
  if (mobile) {
    // Chromium emulado não abre teclado físico; simulamos só a geometria do visualViewport.
    const viewport = new EventTarget();
    Object.assign(viewport, { width: 390, height: 844, offsetLeft: 0, offsetTop: 0, scale: 1 });
    Object.defineProperty(window, 'visualViewport', { value: viewport, configurable: true });
    qa.keyboard = (height, offsetTop = 0) => {
      Object.assign(viewport, { height, offsetTop });
      viewport.dispatchEvent(new Event('resize'));
      viewport.dispatchEvent(new Event('scroll'));
    };
  }
}

let chrome, browser, site, main, spare, profile;
const pages = [];
let chromeLog = '';
let phase = 'preparar Chromium';

async function openPage(debugRoot, mobile) {
  const { browserContextId } = await browser.send('Target.createBrowserContext', { disposeOnDetach: true });
  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank', browserContextId });
  const target = await until('Aba de teste não encontrada', async () => {
    return (await (await fetch(debugRoot + '/json/list')).json()).find(x => x.id === targetId);
  });
  const errors = [];
  const connection = await cdp(target.webSocketDebuggerUrl, m => {
    if (m.method === 'Runtime.exceptionThrown') {
      const data = m.params.exceptionDetails;
      errors.push(data.exception?.description?.split('\n')[0] || data.text);
    }
  });
  pages.push(connection);
  const { send } = connection;
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Network.enable');
  // O teste não usa os relays públicos nem fontes da internet.
  await send('Network.setBlockedURLs', { urls: ['https://*', 'wss://*'] });
  await send('Emulation.setFocusEmulationEnabled', { enabled: true });
  if (mobile) {
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await send('Emulation.setTouchEmulationEnabled', { enabled: true });
  }
  await send('Page.addScriptToEvaluateOnNewDocument', { source: '(' + installProbe.toString() + ')(' + mobile + ')' });
  const evalJs = async expression => {
    const out = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (out.exceptionDetails) throw new Error(out.exceptionDetails.exception?.description || out.exceptionDetails.text);
    return out.result?.value;
  };
  async function click(selector) {
    const center = await until('Controle visível não encontrado: ' + selector, () => evalJs(
      '(s=>{const e=document.querySelector(s);if(!e||e.disabled||!e.getClientRects().length)return null;' +
      'e.scrollIntoView({block:"nearest",inline:"nearest"});const r=e.getBoundingClientRect();' +
      'const x=r.x+r.width/2,y=r.y+r.height/2,hit=document.elementFromPoint(x,y);' +
      'return r.width&&r.height&&(hit===e||e.contains(hit))?{x,y}:null;})(' + JSON.stringify(selector) + ')'
    ));
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...center });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...center });
  }
  return {
    errors, click, evalJs,
    go: url => send('Page.navigate', { url }),
    stats: () => evalJs('window.__nevoa?.voice?.stats?.() ?? null'),
    state: () => evalJs('document.querySelector("#call-bar")?.dataset.callState'),
    locallyReady: n => evalJs('(window.__nevoa?.R?.links ?? []).filter(l=>l.ready).length===' + n),
    members: () => evalJs('document.querySelector("#member-count")?.textContent'),
    messages: text => evalJs('[...document.querySelectorAll("#msg-list .msg .txt")].filter(e=>e.textContent===' + JSON.stringify(text) + ').length'),
    sendText: async text => {
      await evalJs('(v=>{const i=document.querySelector("#input");i.value=v;i.dispatchEvent(new Event("input",{bubbles:true}));})(' + JSON.stringify(text) + ')');
      await click('#btn-send');
    }
  };
}

const agcOff = x => x === false || x?.exact === false || x?.ideal === false;
const rec = p => p.evalJs('({gum:__voiceQa.gum,apply:__voiceQa.apply,rtc:__voiceQa.rtc,tracks:__voiceQa.tracks.map(t=>t.readyState),settings:__voiceQa.tracks.map(t=>t.getSettings())})');

async function checkPersistence(peers, marker) {
  const ids = [...new Set((await Promise.all(peers.map(p => p.evalJs('[...__voiceQa.epochs]')))).flat())];
  assert(ids.length >= 2, 'Não foram observados dois identificadores de chamada reais para conferir persistência');
  for (const page of peers) {
    await until('O snapshot cifrado normal do chat não foi observado', () => page.evalJs(
      '__voiceQa.snapshots.some(s=>s.messages.some(m=>m.text===' + JSON.stringify(marker) + '))'
    ));
    const storage = await page.evalJs('(async()=>({' +
      'writes:__voiceQa.writes,snapshots:__voiceQa.snapshots,keys:[...Object.keys(localStorage),...Object.keys(sessionStorage)],' +
      'db:(await indexedDB.databases()).length,caches:(await caches.keys()).length}))()');
    const field = /(^|[-_:])(voice|call|rtc|audio|transcript|recording)([-_:]|$)|^call[A-Z]|^voice[A-Z]/i;
    const shapeHasVoice = value => !!value && typeof value === 'object' &&
      Object.entries(value).some(([k,v])=>field.test(k)||shapeHasVoice(v));
    assert(!storage.keys.some(k=>field.test(k)) && !storage.writes.some(([k])=>field.test(k)), 'A chamada criou uma chave de armazenamento persistente');
    assert(!storage.snapshots.some(shapeHasVoice), 'O histórico cifrado contém campos de chamada/áudio');
    assert(!ids.some(id=>JSON.stringify(storage).includes(id)), 'Um identificador efêmero apareceu em dados gravados');
    assert.equal(storage.db + storage.caches, 0, 'A origem criou armazenamento adicional durante a chamada');
  }
}

try {
  profile = await mkdtemp(join(tmpdir(), 'nevoa-voice-e2e-'));
  const wav = join(profile, 'mic.wav');
  await writeFile(wav, microphoneWav());
  const ports = new Set();
  while (ports.size < 2) ports.add(await freePort());
  const [a, b] = ports;
  main = startBroker(a);
  spare = startBroker(b);
  site = serve(root, 0);
  if (!site.listening) await once(site, 'listening');

  chrome = spawn(process.env.CHROME || 'chromium', [
    '--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu',
    '--disable-background-networking', '--disable-renderer-backgrounding', '--disable-background-timer-throttling',
    '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--use-file-for-fake-audio-capture=' + wav,
    '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank'
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  chrome.on('error', error => { chromeLog += error.message; });
  chrome.stderr.on('data', data => { chromeLog = (chromeLog + data).slice(-2400); });
  const port = await until('Chromium não abriu o endpoint de teste', async () => {
    if (chrome.exitCode !== null || chrome.signalCode !== null) throw new Error('Chromium encerrou: ' + (chrome.exitCode ?? chrome.signalCode) + '\n' + chromeLog);
    try { return (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]; }
    catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
  }, 20_000);
  const debugRoot = 'http://127.0.0.1:' + port;
  const info = await (await fetch(debugRoot + '/json/version')).json();
  browser = await cdp(info.webSocketDebuggerUrl);
  const host = await openPage(debugRoot, false);
  const guest = await openPage(debugRoot, true);

  phase = 'sala local sem WebRTC utilizável';
  const landing = new URL('http://127.0.0.1:' + site.address().port + '/index.html');
  landing.searchParams.set('relays', 'ws://127.0.0.1:' + a + '/mqtt,ws://127.0.0.1:' + b + '/mqtt');
  await host.go(landing.href);
  await host.click('#btn-create');
  const invite = await until('Convite não gerado', async () => {
    const href = await host.evalJs('location.href');
    return href.includes('#r=') ? href : null;
  });
  await guest.go(invite);
  await guest.click('#btn-preview-go');
  await until('O par não entrou nos dois relays', async () =>
    await host.members() === '2/10' && await guest.members() === '2/10' &&
    await host.locallyReady(2) && await guest.locallyReady(2)
  );
  assert.equal(await guest.evalJs('window.__nevoa.S.myId'), 'ffffffffffffffff');

  phase = 'chamada e mídia bidirecional';
  await host.click('#call-trigger');
  await until('Não apareceu o convite de voz', async () => await host.state() === 'active' && await guest.state() === 'incoming');
  await guest.click('#call-join');
  await until('A voz não chegou em ambos os sentidos', async () => {
    const [h, g] = await Promise.all([host.stats(), guest.stats()]);
    return h?.active && g?.active && h.tx >= 3 && g.tx >= 3 && h.rx >= 3 && g.rx >= 3;
  });
  assert.equal(await guest.evalJs('typeof RTCPeerConnection'), 'undefined');
  assert(await host.evalJs('__voiceQa.rtc > 0'), 'O cenário com construtor WebRTC bloqueado não foi exercitado');
  assert(await guest.evalJs('__voiceQa.fallback > 0'), 'O celular sem AudioWorklet não exercitou o fallback de captura');
  for (const [page, label] of [[host, 'desktop'], [guest, 'celular']]) {
    const r = await rec(page);
    assert(r.gum.length && r.tracks.includes('live'), label + ': captura sintética ativa');
    for (const c of r.gum) {
      assert(agcOff(c.audio?.autoGainControl), label + ': getUserMedia não desativou ganho automático');
      assert(!c.video, label + ': pediu câmera numa chamada de voz');
    }
    assert(!r.apply.some(c => c.autoGainControl !== undefined && !agcOff(c.autoGainControl)), label + ': reativou ganho automático depois da captura');
    for (const cfg of r.settings) if (cfg.autoGainControl !== undefined) assert.equal(cfg.autoGainControl, false);
    assert.equal(await page.evalJs('window.__nevoa.directPeers().length'), 0, label + ': inesperado canal direto');
    await until(label + ': PCM remoto não chegou ao grafo de reprodução', async () => await page.evalJs('__voiceQa.frames >= 3'));
  }
  console.log('OK PCM reproduzido nos dois sentidos, sem WebRTC/AGC e com fallback de captura no celular');

  phase = 'chat e controles com teclado mobile simulado';
  await guest.evalJs('document.querySelector("#input").focus();__voiceQa.keyboard(508)');
  await host.sendText('texto do desktop durante a chamada');
  await until('Celular não recebeu o texto durante a chamada', async () => await guest.messages('texto do desktop durante a chamada') === 1);
  await guest.sendText('resposta do celular durante a chamada');
  await until('Desktop não recebeu o texto durante a chamada', async () => await host.messages('resposta do celular durante a chamada') === 1);
  await until('Compositor ou controles fora da área visível com teclado', () => guest.evalJs(
    '(()=>{const v=visualViewport;return [".composer","#call-mute","#call-end"].every(s=>{' +
    'const e=document.querySelector(s),r=e?.getBoundingClientRect();return r&&r.width>0&&r.height>0&&' +
    'r.left>=-1&&r.right<=v.width+1&&r.top>=v.offsetTop-1&&r.bottom<=v.offsetTop+v.height+1;});})()'
  ));
  await guest.evalJs('__voiceQa.keyboard(844)');
  console.log('OK chat durante chamada e compositor/controles visíveis no celular emulado');

  phase = 'tom de voz e mute';
  const tones = {};
  for (const [pitch, low, high] of [['grave',290,400], ['aguda',510,620], ['normal',415,465]]) {
    await host.evalJs('(p=>{const e=document.querySelector("#call-pitch");e.value=p;e.dispatchEvent(new Event("change",{bubbles:true}));})(' + JSON.stringify(pitch) + ')');
    await until('Tom não mudou para ' + pitch, async () => (await host.stats())?.pitch === pitch);
    const first = await guest.evalJs('__voiceQa.frames');
    let last = [];
    try {
      tones[pitch] = await until('O PCM remoto não mudou de frequência para ' + pitch, async () => {
        last = (await guest.evalJs('__voiceQa.tones')).filter(x=>x.frame>first+4).slice(-5).map(x=>x.hz);
        const good = last.filter(hz=>hz>=low&&hz<=high);
        return last.length>=4 && good.length>=3 ? good.sort((a,b)=>a-b)[Math.floor(good.length/2)] : null;
      }, 8000);
    } catch (error) { throw new Error(error.message + ' (Hz observados: ' + last.join(',') + ')'); }
  }
  await host.click('#call-mute');
  await until('Estado de mudo não entrou', async () => (await host.stats())?.muted === true);
  // Esgota quadros que já estavam cifrando ou no relay antes do clique.
  await sleep(400);
  const mutedAt = await host.stats();
  const mutedRx = await guest.stats();
  await sleep(600);
  assert.equal((await host.stats()).tx, mutedAt.tx, 'O microfone mudo continuou transmitindo áudio');
  assert.equal((await guest.stats()).rx, mutedRx.rx, 'O remoto continuou recebendo áudio de quem estava mudo');
  await host.click('#call-mute');
  await until('Áudio não voltou após tirar o mudo', async () => {
    const [h,g] = await Promise.all([host.stats(),guest.stats()]);
    return h?.muted === false && h.tx > mutedAt.tx && g.rx > mutedRx.rx;
  });
  console.log('OK tons no PCM remoto (Hz): ' + JSON.stringify(tones) + '; mudo sem mídia e retomada');

  phase = 'relay reserva sem interromper mídia e chat';
  main.kill();
  main = null;
  await until('Não restou exatamente um relay local', async () => await host.locallyReady(1) && await guest.locallyReady(1));
  const [h0,g0] = await Promise.all([host.stats(),guest.stats()]);
  await until('Áudio não continuou no relay reserva', async () => {
    const [h,g] = await Promise.all([host.stats(),guest.stats()]);
    return h?.active && g?.active && h.rx >= h0.rx + 3 && g.rx >= g0.rx + 3;
  });
  await host.sendText('texto depois da queda do relay principal');
  await until('Texto não passou pelo relay reserva', async () => await guest.messages('texto depois da queda do relay principal') === 1);
  console.log('OK áudio bidirecional e chat após queda do primeiro relay');

  phase = 'nenhum identificador ou histórico de chamada na persistência';
  await checkPersistence([host, guest], 'texto depois da queda do relay principal');
  console.log('OK chat cifrado salva normalmente, sem identificadores ou histórico de chamada');

  phase = 'encerrar e recusar permissão de microfone';
  await guest.click('#call-end');
  if ((await host.stats())?.active) await host.click('#call-end');
  for (const p of [host, guest]) await until('A chamada deixou captura ligada após sair', async () =>
    !(await p.stats())?.active && (await rec(p)).tracks.every(s => s === 'ended')
  );
  const requestsBefore = (await rec(guest)).gum.length;
  await guest.evalJs('__voiceQa.deny=true');
  await guest.click('#call-trigger');
  await until('O teste não chegou à negativa simulada do microfone', async () => (await rec(guest)).gum.length > requestsBefore);
  assert(!(await guest.stats())?.active, 'Mic negado não pode deixar chamada ativa');
  await guest.sendText('chat disponível sem permissão de microfone');
  await until('A negativa do microfone bloqueou o chat', async () => await host.messages('chat disponível sem permissão de microfone') === 1);
  await checkPersistence([host, guest], 'chat disponível sem permissão de microfone');
  assert.deepEqual([...host.errors, ...guest.errors], [], 'Erros JavaScript não tratados nas duas abas');
  console.log('OK encerramento libera o microfone e negativa mantém o chat');
} catch (error) {
  console.error('FALHA na etapa [' + phase + ']: ' + error.message);
  if (phase === 'preparar Chromium' && chromeLog) console.error(chromeLog.trim());
  process.exitCode = 1;
} finally {
  for (const p of pages) p.close();
  browser?.close();
  main?.close();
  spare?.close();
  site?.close();
  if (chrome?.pid && chrome.exitCode === null && chrome.signalCode === null) {
    const exited = once(chrome, 'exit').catch(() => {});
    chrome.kill();
    const stopped = await Promise.race([exited.then(() => true), sleep(2500).then(() => false)]);
    if (!stopped) {
      chrome.kill('SIGKILL');
      await exited;
    }
  }
  if (profile) await rm(profile, { recursive: true, force: true, maxRetries: 3 });
}
