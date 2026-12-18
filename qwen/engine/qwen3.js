// Qwen3-TTS 0.6B 브라우저 엔진 (화면 쪽). 실제 계산은 worker.js(CrispASR WASM)가 함.
// qwen.js 와의 약속:
//   createQwen3({ base, model, urls?, maxThreads?, onProgress, onLog? })
//   synthesize({ ..., refPack? }): refPack(보이스 팩 GGUF ArrayBuffer)이 있으면 refAudio 대신 그것을 씀  (urls: 시험용으로 모델 주소를 바꿀 때, maxThreads: 휴대폰은 4) → { load(), synthesize({ text, language, refAudio, refText, voiceKey, signal }) }
//   synthesize 는 { pcm: Float32Array, sampleRate } 를 돌려줌
// 긴 글은 문장으로 나눠 하나씩 읽고 사이에 짧은 쉼을 넣음(멈추기는 문장 사이에서 됨)
const SAMPLE_RATE = 24000;
const GAP_SEC = 0.25;
const LANG_ISO = { Korean: 'ko', English: 'en', ko: 'ko', en: 'en' };

export const MODELS = {
  // 모델 파일은 Hugging Face(cstr, Apache-2.0)에서 직접 받음(CORS 허용). 받은 뒤에는 기기에 보관
  q4: {
    model: 'https://huggingface.co/cstr/qwen3-tts-0.6b-base-GGUF/resolve/main/qwen3-tts-12hz-0.6b-base-q4_k.gguf',
    bytes: 532862784,
  },
  q8: {
    model: 'https://huggingface.co/cstr/qwen3-tts-0.6b-base-GGUF/resolve/main/qwen3-tts-12hz-0.6b-base-q8_0.gguf',
    bytes: 985716544,
  },
  codec: { url: 'https://huggingface.co/cstr/qwen3-tts-tokenizer-12hz-GGUF/resolve/main/qwen3-tts-tokenizer-12hz.gguf', bytes: 358453280 },
};
export const CACHE_NAME = 'tts-studio-qwen3';

// 스레드 상한. 목소리 넣기(ttsSetVoice)는 워커의 주 스레드에서 동기로 돌며 자기 계산 스레드를 따로 띄우는데,
// 미리 만들어 둔 스레드(8개)를 엔진 쪽과 나눠 쓰다 모자라면 새 스레드가 뜨지 못해 멈춤.
// 시험: 6개는 멈춤, 5개·4개는 목소리를 바꿔 가며 여러 번 해도 됨 → 여유를 두고 4
const MAX_THREADS = 4;
// 워커가 이 시간 동안 아무 소식이 없으면 멈춘 것으로 봄(일하는 동안 5초마다 소식을 보냄)
const WATCHDOG_MS = 60000;

// 한 조각이 길면 소리도 길어져 코덱 메모리가 크게 늘고(23초 ≈ 1.9GB) 끝맺음을 놓치기 쉬움 → 짧게 나눔
const MAX_PART = 48;
function cutLong(p) {
  if (p.length <= MAX_PART) return [p];
  const out = [];
  let cur = '';
  // 쉼표·쌍점 같은 곳에서 먼저, 그래도 길면 띄어쓰기에서 자름
  for (const piece of p.split(/(?<=[,，、;:])(?=\s)/)) {
    for (const w of piece.length > MAX_PART ? piece.split(/(?<=\s)/) : [piece]) {
      if (cur && (cur + w).length > MAX_PART) { out.push(cur.trim()); cur = ''; }
      cur += w;
    }
    if (cur.length > MAX_PART * 0.6) { out.push(cur.trim()); cur = ''; }
  }
  if (cur.trim()) out.push(cur.trim());
  // 끝에 남은 아주 짧은 토막(예: '주세요.')은 앞 조각에 붙임
  if (out.length > 1 && out[out.length - 1].length < 10) { const tail = out.pop(); out[out.length - 1] += ` ${tail}`; }
  return out;
}
export function splitText(text) {
  const parts = text.split(/(?<=[.!?。！？…])\s+|\n+/).map((s) => s.trim()).filter(Boolean).flatMap(cutLong);
  const out = [];
  for (const p of parts) {
    if (out.length && out[out.length - 1].length + p.length < 40) out[out.length - 1] += ` ${p}`;
    else out.push(p);
  }
  return out.length ? out : [text.trim()];
}

// 기준 녹음을 엔진이 받는 형식(24kHz 모노 16bit WAV)으로 바꿈. 이미 그 형식이면 그대로 둠
export async function toWav24k(buf) {
  const dv = new DataView(buf);
  const isWav = buf.byteLength > 44 && dv.getUint32(0, false) === 0x52494646 && dv.getUint32(8, false) === 0x57415645;
  if (isWav && dv.getUint32(24, true) === SAMPLE_RATE && dv.getUint16(22, true) === 1 && dv.getUint16(34, true) === 16) return buf;
  const ctx = new OfflineAudioContext(1, 1, SAMPLE_RATE);
  const decoded = await ctx.decodeAudioData(buf.slice(0));
  const off = new OfflineAudioContext(1, Math.ceil(decoded.duration * SAMPLE_RATE), SAMPLE_RATE);
  const src = off.createBufferSource();
  src.buffer = decoded; src.connect(off.destination); src.start();
  const pcm = (await off.startRendering()).getChannelData(0);
  const out = new ArrayBuffer(44 + pcm.length * 2);
  const w = new DataView(out);
  const str = (o, t) => { for (let i = 0; i < t.length; i++) w.setUint8(o + i, t.charCodeAt(i)); };
  str(0, 'RIFF'); w.setUint32(4, 36 + pcm.length * 2, true); str(8, 'WAVE'); str(12, 'fmt ');
  w.setUint32(16, 16, true); w.setUint16(20, 1, true); w.setUint16(22, 1, true); w.setUint32(24, SAMPLE_RATE, true);
  w.setUint32(28, SAMPLE_RATE * 2, true); w.setUint16(32, 2, true); w.setUint16(34, 16, true); str(36, 'data'); w.setUint32(40, pcm.length * 2, true);
  for (let i = 0; i < pcm.length; i++) { const v = Math.max(-1, Math.min(1, pcm[i])); w.setInt16(44 + i * 2, v < 0 ? v * 0x8000 : v * 0x7fff, true); }
  return out;
}

// 기기에 이미 받아 둔 모델이 있는지(처음 받기 안내에 씀)
export async function isCached(model = 'q4') {
  try {
    const c = await caches.open(CACHE_NAME);
    return !!(await c.match(MODELS[model].model)) && !!(await c.match(MODELS.codec.url));
  } catch (_) { return false; }
}

export async function createQwen3({ base, model = 'q4', urls = null, maxThreads = MAX_THREADS, onProgress = () => {}, onLog = () => {} }) {
  const worker = new Worker(new URL('worker.js', base));
  const jobs = new Map();
  let seq = 0;
  let heard = Date.now();
  const api = { dead: false };
  const fail = (msg) => {
    for (const j of jobs.values()) j.reject(new Error(msg));
    jobs.clear();
  };
  // 멈춤 감시: 일을 맡겼는데 오래 소식이 없으면 워커를 끄고 실패로 알림(다음에 누르면 새로 시작)
  const watchdog = setInterval(() => {
    if (!jobs.size || Date.now() - heard < WATCHDOG_MS) return;
    onLog(`watchdog: no response for ${WATCHDOG_MS / 1000}s → engine stopped`);
    api.dead = true;
    clearInterval(watchdog);
    worker.terminate();
    fail('engine not responding');
  }, 5000);
  worker.onmessage = (e) => {
    heard = Date.now();
    const m = e.data;
    if (m.type === 'progress') { onProgress(m); return; }
    if (m.type === 'log') { console.debug('[qwen3]', m.msg); onLog(m.msg); return; }
    if (m.type === 'beat') { onLog(`… ${m.busy} ${m.sec}s`); return; }
    const job = jobs.get(m.id);
    if (!job) return;
    jobs.delete(m.id);
    if (m.error) job.reject(new Error(m.error)); else job.resolve(m);
  };
  worker.onerror = (e) => {
    onLog(`worker onerror: ${e.message || 'unknown'} ${e.filename || ''}:${e.lineno || ''}`);
    fail(e.message || 'worker error');
  };
  const call = (type, data = {}, transfer = []) => new Promise((resolve, reject) => {
    if (api.dead) { reject(new Error('engine not responding')); return; }
    heard = Date.now();
    const id = ++seq;
    jobs.set(id, { resolve, reject });
    worker.postMessage({ id, type, ...data }, transfer);
  });

  const threads = Math.max(2, Math.min(maxThreads, (navigator.hardwareConcurrency || 4) - 1));
  let loaded = null;
  return Object.assign(api, {
    threads,
    load() {
      loaded ||= call('load', {
        urls: urls || { model: MODELS[model].model, codec: MODELS.codec.url },
        sizes: { model: MODELS[model].bytes, codec: MODELS.codec.bytes },
        threads,
      })
        .catch((e) => { loaded = null; throw e; });
      return loaded;
    },
    async synthesize({ text, language, refAudio, refText, refPack = null, voiceKey, signal, onPart = () => {} }) {
      await this.load();
      const lang = LANG_ISO[language] || 'ko';
      if (refPack) {
        const pack = refPack.slice(0); // 워커로 넘기면 원본이 비므로 복사본을 넘김
        await call('voice', { key: `pack:${voiceKey || pack.byteLength}`, pack }, [pack]);
      } else {
        const wav = (await toWav24k(refAudio)).slice(0);
        await call('voice', { key: voiceKey || `${refText}:${wav.byteLength}`, wav, text: refText }, [wav]);
      }
      const parts = splitText(text);
      onLog(`synthesize ${language} ${text.length} chars → ${parts.length} parts, threads ${threads}`);
      const chunks = [];
      for (let i = 0; i < parts.length; i++) {
        if (signal?.aborted) throw new DOMException('aborted', 'AbortError');
        onPart(i + 1, parts.length);
        const r = await call('synth', { text: parts[i], lang });
        const sec = r.pcm.length / SAMPLE_RATE;
        onLog(`part ${i + 1}/${parts.length} "${parts[i].slice(0, 24)}" → ${sec.toFixed(2)}s audio in ${(r.ms / 1000).toFixed(1)}s (x${(r.ms / 1000 / sec).toFixed(1)})`);
        chunks.push(r.pcm);
      }
      if (signal?.aborted) throw new DOMException('aborted', 'AbortError');
      const gap = Math.round(SAMPLE_RATE * GAP_SEC);
      const pcm = new Float32Array(chunks.reduce((n, c) => n + c.length, 0) + gap * (chunks.length - 1));
      let o = 0;
      chunks.forEach((c, i) => { if (i) o += gap; pcm.set(c, o); o += c.length; });
      return { pcm, sampleRate: SAMPLE_RATE };
    },
    dispose() { clearInterval(watchdog); worker.terminate(); api.dead = true; },
  });
}
