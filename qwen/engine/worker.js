// Qwen3-TTS 0.6B 브라우저 엔진 워커 (CrispASR WASM, PROXY_TO_PTHREAD 멀티스레드 빌드)
// CrispASR 예제(examples/wasm-tts/tts-worker.js)의 두 규칙을 그대로 따름(어기면 멈춤):
//   1) pthread 워커(self.name === 'em-pthread')는 importScripts(loader) 만 함
//   2) 모듈은 최상위에서 만들고, onmessage 안에서 처음 만들지 않음
// 받는 메시지: { id, type: 'load', urls: { model, codec }, threads }
//             { id, type: 'voice', key, wav: ArrayBuffer, text }
//             { id, type: 'synth', text, lang }
// 보내는 메시지: { id, ok, ... } | { id, error } | { type: 'progress', label, got, total, cached } | { type: 'log', msg }
'use strict';
const LOADER = './libwhisper.js';
const MODEL_CACHE = 'tts-studio-qwen3';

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

  // 큰 모델 파일: Cache Storage 에 보관해 두고 다음부터는 거기서 읽음. 받는 동안 진행률을 알림
  async function fetchCached(url, label) {
    let cache = null;
    try { cache = await caches.open(MODEL_CACHE); } catch (_) { /* 저장소 못 씀 */ }
    let res = cache ? await cache.match(url) : null;
    const cached = !!res;
    if (!res) {
      res = await fetch(url, { mode: 'cors' });
      if (!res.ok) throw new Error(`HTTP ${res.status} · ${url}`);
    }
    const total = Number(res.headers.get('content-length')) || 0;
    const reader = res.clone().body.getReader();
    const parts = [];
    let got = 0, last = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value); got += value.length;
      const now = Date.now();
      if (now - last > 200) { last = now; post({ type: 'progress', label, got, total, cached }); }
    }
    post({ type: 'progress', label, got, total: total || got, cached });
    if (!cached && cache) { try { await cache.put(url, res); } catch (_) { /* 공간 부족: 다음에 다시 받음 */ } }
    const out = new Uint8Array(got);
    let o = 0;
    for (const p of parts) { out.set(p, o); o += p.length; }
    return out;
  }
  function write(dir, name, bytes) {
    try { M.FS_createPath('/', dir, true, true); } catch (_) { /* 있음 */ }
    try { M.FS_unlink(`/${dir}/${name}`); } catch (_) { /* 없음 */ }
    M.FS_createDataFile(`/${dir}`, name, bytes, true, true);
  }

  async function load({ urls, threads }) {
    if (opened) return {};
    // 파일 이름을 원래 이름으로 두면 코덱(tokenizer)을 같은 폴더에서 스스로 찾음. 아래 ttsSetCodecPath 는 확인용
    const modelPath = '/models/qwen3-tts-12hz-0.6b-base.gguf';
    const codecPath = '/models/qwen3-tts-tokenizer-12hz.gguf';
    write('models', 'qwen3-tts-12hz-0.6b-base.gguf', await fetchCached(urls.model, 'model'));
    write('models', 'qwen3-tts-tokenizer-12hz.gguf', await fetchCached(urls.codec, 'codec'));
    post({ type: 'progress', label: 'open', got: 0, total: 0 });
    const ok = await new Promise((resolve) => M.ttsOpenExplicitAsync(modelPath, 'qwen3-tts', threads, resolve));
    if (!ok) throw new Error('ttsOpenExplicitAsync failed');
    if (M.ttsSetCodecPath) M.ttsSetCodecPath(codecPath);
    opened = true;
    return {};
  }

  async function voice({ key, wav, text }) {
    if (!opened) throw new Error('engine not loaded');
    if (voiceKey === key) return {};
    write('voices', 'ref.wav', new Uint8Array(wav));
    const rc = M.ttsSetVoice('/voices/ref.wav', text);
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
