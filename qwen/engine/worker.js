// Qwen3-TTS 0.6B 브라우저 엔진 워커 (CrispASR WASM, PROXY_TO_PTHREAD 멀티스레드 빌드)
// CrispASR 예제(examples/wasm-tts/tts-worker.js)의 두 규칙을 그대로 따름(어기면 멈춤):
//   1) pthread 워커(self.name === 'em-pthread')는 importScripts(loader) 만 함
//   2) 모듈은 최상위에서 만들고, onmessage 안에서 처음 만들지 않음
// 받는 메시지: { id, type: 'load', urls: { model, codec }, sizes: { model, codec }, threads }
//             { id, type: 'voice', key, wav: ArrayBuffer, text }
//             { id, type: 'synth', text, lang }
// 보내는 메시지: { id, ok, ... } | { id, error } | { type: 'progress', label, got, total, cached } | { type: 'log', msg }
//
// 메모리: 모델 파일은 한 번에 하나만, 사본 없이 다룸(휴대폰에서도 돌도록)
//   - 받기: 미리 잡은 버퍼 하나에 바로 채움. 기기 보관(Cache Storage)은 같은 흐름을 나눠(tee) 동시에 저장
//   - 엔진에 넘기기: 가상 파일이 그 버퍼를 그대로 씀(canOwn, 복사 없음)
//   - 엔진이 가중치를 자기 메모리로 읽은 뒤 가상 파일을 지워 버퍼를 놓음
//   - 모델을 열고 지운 다음에 코덱을 받음(두 파일이 동시에 메모리에 있지 않게)
'use strict';
const LOADER = './libwhisper.js';
const MODEL_CACHE = 'tts-studio-qwen3';
const MODEL_PATH = '/models/qwen3-tts-12hz-0.6b-base.gguf';
const CODEC_PATH = '/models/qwen3-tts-tokenizer-12hz.gguf';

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
  const ready = whisper_factory({
    print: (msg) => post({ type: 'log', msg }),
    printErr: (msg) => post({ type: 'log', msg }),
  }).then((m) => { M = m; });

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
    // 1) 모델: 받기 → 열기(가중치를 엔진 메모리로 읽음) → 파일 지우기
    put(MODEL_PATH, await fetchFile(urls.model, 'model', sizes.model));
    post({ type: 'progress', label: 'open', got: 0, total: 0 });
    const ok = await new Promise((resolve) => M.ttsOpenExplicitAsync(MODEL_PATH, 'qwen3-tts', threads, resolve));
    drop(MODEL_PATH);
    if (!ok) throw new Error('ttsOpenExplicitAsync failed');
    // 2) 코덱: 받기 → 불러오기 → 파일 지우기
    put(CODEC_PATH, await fetchFile(urls.codec, 'codec', sizes.codec));
    post({ type: 'progress', label: 'open', got: 0, total: 0 });
    const rc = M.ttsSetCodecPath(CODEC_PATH);
    drop(CODEC_PATH);
    if (rc !== 0) throw new Error(`ttsSetCodecPath failed (${rc})`);
    opened = true;
    return {};
  }

  async function voice({ key, wav, text }) {
    if (!opened) throw new Error('engine not loaded');
    if (voiceKey === key) return {};
    put('/voices/ref.wav', new Uint8Array(wav));
    const rc = M.ttsSetVoice('/voices/ref.wav', text);
    drop('/voices/ref.wav');
    if (rc !== 0) throw new Error(`ttsSetVoice failed (${rc})`);
    voiceKey = key;
    return {};
  }

  async function synth({ text, lang }) {
    if (!opened) throw new Error('engine not loaded');
    if (M.sessionSetTargetLanguage) M.sessionSetTargetLanguage(lang);
    const t0 = Date.now();
    const pcm = await new Promise((resolve) => M.ttsSynthesizeAsync(text, resolve));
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
  post({ type: 'log', msg: 'worker started' });
}
