// Qwen3-TTS 0.6B 브라우저 엔진 워커 (CrispASR WASM, PROXY_TO_PTHREAD 멀티스레드 빌드)
// CrispASR 예제(examples/wasm-tts/tts-worker.js)의 두 규칙을 그대로 따름(어기면 멈춤):
//   1) pthread 워커(self.name === 'em-pthread')는 importScripts(loader) 만 함
//   2) 모듈은 최상위에서 만들고, onmessage 안에서 처음 만들지 않음
// 주소: worker.js(CPU) 또는 worker.js?gpu=1(WebGPU 실험 빌드, gpu/libwhisper.*)
// 받는 메시지: { id, type: 'load', urls: { model, codec }, sizes: { model, codec }, threads }
//             { id, type: 'voice', key, pack: ArrayBuffer }        (보이스 팩 GGUF: 미리 계산한 목소리. 계산 없이 읽기만 함)
//             { id, type: 'voice', key, wav: ArrayBuffer, text }   (기준 녹음: 그 자리에서 계산. 내 목소리 녹음도 이 길)
//               목소리 넣기는 계산 스레드에서 비동기로 함(ttsSetVoiceAsync, 이 저장소의 CrispASR 패치).
//               예전 동기 ttsSetVoice 는 워커 주 스레드를 막은 채 계산 스레드를 새로 띄우려다 기기에 따라 멈췄음
//             { id, type: 'synth', text, lang, seed?, maxFrames? }   (seed: 샘플링 시드, maxFrames: 이 조각의 프레임 상한)
// 보내는 메시지: { id, ok, ... } | { id, error } | { type: 'progress', label, got, total, cached } | { type: 'log', msg }
//             { type: 'beat', busy, sec }  (일하는 동안 5초마다. 디버그 기록에서 멈춤과 느림을 가름)
//             { type: 'fatal', msg }       (엔진이 Aborted 로 죽음. 이 워커는 더 못 씀 → 화면 쪽이 새로 띄움)
//
// 메모리: 모델 파일은 한 번에 하나만, 사본 없이 다룸(휴대폰에서도 돌도록)
//   - 받기: 미리 잡은 버퍼 하나에 바로 채움. 기기 보관(Cache Storage)은 같은 흐름을 나눠(tee) 동시에 저장
//   - 엔진에 넘기기: 가상 파일이 그 버퍼를 그대로 씀(canOwn, 복사 없음)
//   - 엔진이 가중치를 자기 메모리로 읽은 뒤 가상 파일을 지워 버퍼를 놓음
//   - 모델을 열고 지운 다음에 코덱을 받음(두 파일이 동시에 메모리에 있지 않게)
'use strict';
// 실험: worker.js?gpu=1 이면 WebGPU 빌드(gpu/)를 씀. 계산 스레드 워커도 같은 주소로 뜨므로 같은 빌드를 읽음
const GPU = /[?&]gpu=1\b/.test(self.location.search);
const LOADER = GPU ? './gpu/libwhisper.js' : './libwhisper.js';
const MODEL_CACHE = 'tts-studio-qwen3';
const MODEL_PATH = '/models/qwen3-tts-12hz-0.6b-base.gguf';
const CODEC_PATH = '/models/qwen3-tts-tokenizer-12hz.gguf';
const START_TIMEOUT_MS = 90000; // 엔진(WASM + 스레드) 시작이 이보다 길면 실패로 봄
const MAX_CORES = 4; // qwen3.js 의 MAX_THREADS 와 같음

// 엔진에게 보이는 코어 수를 최대 4로 줄임(이 워커와 계산 스레드 모두).
// 코덱을 불러올 때 가중치 재배열이 '코어 수만큼' 스레드를 만들고 기다리는데, 이 일은 워커 주 스레드에서 동기로 돎.
// 코어가 많은 PC(예: 20)에서는 미리 만든 스레드(8개)를 넘겨 새 스레드가 필요해지고,
// 새 스레드는 바로 그 막혀 있는 주 스레드가 만들어야 해서 영영 끝나지 않음(코덱 열기에서 멈춤 → 1분 감시로 꺼짐)
{
  const real = (self.navigator && navigator.hardwareConcurrency) || MAX_CORES;
  const cores = Math.max(1, Math.min(MAX_CORES, real));
  try { Object.defineProperty(WorkerNavigator.prototype, 'hardwareConcurrency', { get: () => cores, configurable: true }); } catch (_) { /* 못 바꾸는 브라우저 */ }
}

if (self.name === 'em-pthread') {
  importScripts(LOADER);
} else {
  main();
}

function main() {
  importScripts(LOADER); // 전역 whisper_factory 를 만듦

  let M = null;
  let opened = false;
  let voiceKey = null;
  const post = (m, t) => self.postMessage(m, t || []);
  let fatal = false;
  const log = (msg) => {
    post({ type: 'log', msg });
    // 엔진이 죽으면(메모리 부족으로 스레드를 못 띄움 등) 'Aborted(' 로 시작하는 줄을 남김 → 바로 알림
    if (!fatal && typeof msg === 'string' && msg.startsWith('Aborted(')) { fatal = true; post({ type: 'fatal', msg }); }
  };
  self.addEventListener('error', (e) => log(`worker error: ${e.message}`));
  self.addEventListener('unhandledrejection', (e) => log(`worker unhandled: ${e.reason?.message || e.reason}`));
  const tStart = Date.now();
  const ready = Promise.race([
    whisper_factory({ print: log, printErr: log, locateFile: (f, dir) => dir + (GPU ? 'gpu/' : '') + f }).then((m) => { M = m; log(`wasm ready ${Date.now() - tStart}ms`); }),
    new Promise((_, rej) => setTimeout(() => rej(new Error(`engine start timeout (${START_TIMEOUT_MS / 1000}s)`)), START_TIMEOUT_MS)),
  ]);
  ready.catch((e) => log(`wasm start failed: ${e?.message || e}`));

  // 일하는 동안 5초마다 살아 있음을 알림(계산은 다른 스레드라 이 스레드는 비어 있음)
  let busy = null, busySince = 0;
  const setBusy = (what) => { busy = what; busySince = Date.now(); };
  setInterval(() => { if (busy) post({ type: 'beat', busy, sec: Math.round((Date.now() - busySince) / 1000) }); }, 5000);

  // 큰 모델 파일: 기기에 있으면 거기서, 없으면 받으면서 기기에 저장. 버퍼 하나에만 담아 돌려줌
  async function fetchFile(url, label, size) {
    let cache = null;
    try { cache = await caches.open(MODEL_CACHE); } catch (_) { /* 저장소 못 씀 */ }
    let res = cache ? await cache.match(url) : null;
    const cached = !!res;
    let body;
    let saving = Promise.resolve();
    if (res) {
      body = res.body;
    } else {
      res = await fetch(url, { mode: 'cors' });
      if (!res.ok) throw new Error(`HTTP ${res.status} · ${url}`);
      if (cache) {
        // 한쪽은 기기에 저장, 한쪽은 버퍼로. 둘 다 동시에 읽으므로 흐름이 쌓이지 않음
        const [toCache, toMem] = res.body.tee();
        saving = cache.put(url, new Response(toCache, { headers: res.headers }))
          .catch(() => { /* 공간 부족·시크릿 창: 다음에 다시 받음 */ });
        body = toMem;
      } else {
        body = res.body;
      }
    }
    const total = Number(res.headers.get('content-length')) || size || 0;
    let buf = new Uint8Array(total || 64 * 1024 * 1024);
    let got = 0, last = 0;
    const reader = body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (got + value.length > buf.length) { // 크기를 몰랐거나 달랐을 때만
        const bigger = new Uint8Array(Math.max(got + value.length, Math.round(buf.length * 1.5)));
        bigger.set(buf.subarray(0, got)); buf = bigger;
      }
      buf.set(value, got); got += value.length;
      const now = Date.now();
      if (now - last > 200) { last = now; post({ type: 'progress', label, got, total: total || got, cached }); }
    }
    post({ type: 'progress', label, got, total: got, cached });
    await saving;
    return got === buf.length ? buf : buf.subarray(0, got);
  }

  // 가상 파일로 넣기. canOwn=true: 버퍼를 복사하지 않고 그대로 씀
  function put(path, bytes) {
    const dir = path.slice(0, path.lastIndexOf('/'));
    const name = path.slice(path.lastIndexOf('/') + 1);
    try { M.FS_createPath('/', dir.slice(1), true, true); } catch (_) { /* 있음 */ }
    drop(path);
    M.FS_createDataFile(dir, name, bytes, true, false, true);
  }
  function drop(path) { try { M.FS_unlink(path); } catch (_) { /* 없음 */ } }

  async function load({ urls, sizes = {}, threads }) {
    if (opened) return {};
    let t = Date.now();
    // 1) 모델: 받기 → 열기(가중치를 엔진 메모리로 읽음) → 파일 지우기
    setBusy('model fetch');
    put(MODEL_PATH, await fetchFile(urls.model, 'model', sizes.model));
    log(`model fetched ${Date.now() - t}ms`); t = Date.now();
    post({ type: 'progress', label: 'open', got: 0, total: 0 });
    setBusy('model open');
    const ok = await new Promise((resolve) => M.ttsOpenExplicitAsync(MODEL_PATH, 'qwen3-tts', threads, resolve));
    drop(MODEL_PATH);
    log(`model open ${ok ? 'ok' : 'FAILED'} ${Date.now() - t}ms (threads ${threads})`); t = Date.now();
    if (!ok) { setBusy(null); throw new Error('ttsOpenExplicitAsync failed'); }
    // 2) 코덱: 받기 → 불러오기 → 파일 지우기
    setBusy('codec fetch');
    put(CODEC_PATH, await fetchFile(urls.codec, 'codec', sizes.codec));
    log(`codec fetched ${Date.now() - t}ms`); t = Date.now();
    post({ type: 'progress', label: 'open', got: 0, total: 0 });
    setBusy('codec open');
    const rc = M.ttsSetCodecPath(CODEC_PATH);
    drop(CODEC_PATH);
    log(`codec open rc=${rc} ${Date.now() - t}ms`);
    setBusy(null);
    if (rc !== 0) throw new Error(`ttsSetCodecPath failed (${rc})`);
    opened = true;
    return {};
  }

  async function voice({ key, pack, wav, text }) {
    if (!opened) throw new Error('engine not loaded');
    if (voiceKey === key) return {};
    setBusy('voice');
    // 보이스 팩이 있으면 그것을 씀: 목소리 계산(엔진 주 스레드에서 동기로 돌아 멈출 수 있음)을 건너뜀
    const path = pack ? '/voices/voice.gguf' : '/voices/ref.wav';
    const bytes = new Uint8Array(pack || wav);
    put(path, bytes);
    const t = Date.now();
    let rc;
    if (M.ttsSetVoiceAsync) {
      const r = await new Promise((resolve) => M.ttsSetVoiceAsync(path, pack ? '' : text, resolve));
      if (r && typeof r === 'object' && r.error) { drop(path); setBusy(null); throw new Error(`ttsSetVoiceAsync: ${r.error}`); }
      rc = r;
    } else {
      rc = M.ttsSetVoice(path, pack ? '' : text);
    }
    log(`voice ${pack ? 'pack' : 'wav'} rc=${rc} ${Date.now() - t}ms (${bytes.byteLength} bytes)`);
    drop(path);
    setBusy(null);
    if (rc !== 0) throw new Error(`ttsSetVoice failed (${rc})`);
    voiceKey = key;
    return {};
  }

  async function synth({ text, lang, seed = 0, maxFrames = 0 }) {
    if (!opened) throw new Error('engine not loaded');
    if (M.sessionSetTargetLanguage) M.sessionSetTargetLanguage(lang);
    if (seed && M.sessionSetTtsSeed) M.sessionSetTtsSeed(seed);
    // 프레임 상한(0 = 엔진 기본). 폭주해도 짧게 끊겨 코덱 복원 메모리가 넘치지 않음
    if (M.sessionSetMaxNewTokens) M.sessionSetMaxNewTokens(maxFrames);
    const t0 = Date.now();
    setBusy(`synth ${text.length} chars`);
    const pcm = await new Promise((resolve) => M.ttsSynthesizeAsync(text, resolve));
    setBusy(null);
    if (!pcm || !pcm.length) throw new Error('no audio');
    const out = new Float32Array(pcm);
    return { pcm: out, ms: Date.now() - t0, transfer: [out.buffer] };
  }

  // 요청은 한 번에 하나씩(엔진은 동시에 하나만 돌릴 수 있음)
  let chain = Promise.resolve();
  self.onmessage = (e) => {
    const msg = e.data;
    chain = chain.then(async () => {
      try {
        await ready;
        const fn = { load, voice, synth }[msg.type];
        if (!fn) throw new Error(`unknown ${msg.type}`);
        const { transfer, ...r } = await fn(msg);
        post({ id: msg.id, ok: true, ...r }, transfer);
      } catch (err) {
        post({ id: msg.id, error: (err && err.message) || String(err) });
      }
    });
  };
  log(`worker started${GPU ? ' (webgpu build)' : ''}`);
}
