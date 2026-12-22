// Qwen3-TTS 0.6B 브라우저 엔진 (화면 쪽). 실제 계산은 worker.js(CrispASR WASM)가 함.
// qwen.js 와의 약속:
//   createQwen3({ base, model, urls?, maxThreads?, gpu?, onProgress, onLog? }) → { load(), synthesize(...), dispose(), dead }
//   synthesize({ text, language, refAudio, refText, refPack?, voiceKey, signal, onStart?, onPart, onPartDone?, seeds?, whole? }) → { pcm: Float32Array, sampleRate }
//     onStart(parts) 나눈 조각 글 · onPart(i, n) i번째 시작 · onPartDone(i, n, pcm, ms) i번째 끝 · seeds 시도할 시드 · whole 나누지 않고 한 조각으로
//     refPack(보이스 팩 GGUF ArrayBuffer)이 있으면 refAudio 대신 그것을 씀
//     urls: 시험용으로 모델 주소를 바꿀 때
// 긴 글은 문장으로 나눠 하나씩 읽고 사이에 짧은 쉼을 넣음(멈추기는 문장 사이에서 됨)
//
// 끝맺음 실패(폭주) 대책
//   모델은 확률적으로 말을 끝내지 못하고 계속 이어 갈 때가 있음(같은 문장·목소리·시드면 늘 같은 결과).
//   그대로 두면 엔진 기본 상한(240프레임 ≈ 19초)까지 가고, 그 긴 소리를 복원하다 메모리가 넘쳐 엔진이 죽음.
//   1) 조각마다 글자 수에 맞춘 프레임 상한을 줌(정상은 글자당 1.3~3프레임) → 폭주해도 짧게 끊김
//   2) 상한에 닿으면 시드를 바꿔 그 조각만 다시 만듦
//   3) 그래도 엔진(워커)이 죽거나 멈추면 새로 띄우고(모델은 기기에 저장돼 있어 다시 읽기만) 다른 시드로 다시 함
const SAMPLE_RATE = 24000;
const FRAME = 1920; // 12.5Hz 코덱 한 프레임 = 24000 / 12.5 샘플
const GAP_SEC = 0.25;
const LANG_ISO = { Korean: 'ko', English: 'en', ko: 'ko', en: 'en' };
const SEEDS = [42, 4242, 777]; // 첫 시도는 엔진 기본값(42)과 같음
const MAX_RESTARTS = 2; // 한 번 만들기에서 엔진을 다시 띄우는 최대 횟수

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

// 스레드 상한. 기준 녹음(WAV)으로 목소리를 넣을 때(ttsSetVoice) 워커의 주 스레드에서 동기로 돌며 자기 계산 스레드를 따로 띄우는데,
// 미리 만들어 둔 스레드(8개)를 엔진 쪽과 나눠 쓰다 모자라면 새 스레드가 뜨지 못해 멈춤.
// 시험: 6개는 멈춤, 5개·4개는 목소리를 바꿔 가며 여러 번 해도 됨 → 여유를 두고 4
const MAX_THREADS = 4;
// 워커가 이 시간 동안 아무 소식이 없으면 멈춘 것으로 봄(일하는 동안 5초마다 소식을 보냄)
const WATCHDOG_MS = 60000;

// 한 조각이 길면 소리도 길어져 코덱 메모리가 크게 늘고 끝맺음을 놓치기 쉬움 → 짧게 나눔
const MAX_PART = 40;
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
    if (out.length && out[out.length - 1].length + p.length < MAX_PART) out[out.length - 1] += ` ${p}`;
    else out.push(p);
  }
  return out.length ? out : [text.trim()];
}

// 조각의 프레임 상한. 정상 발화는 글자당 1.3~3프레임(아이·노인 목소리가 느린 쪽) → 4배 + 여유 30프레임(2.4초)
// 200프레임(16초)을 넘기지 않음: 복원 메모리가 그 이상이면 휴대폰에서 위험
export function frameCap(text) {
  return Math.min(200, [...text].length * 4 + 30);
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

// 새로 받아야 하는 양(바이트)과, 예전에 쓰던 다른 모델이 남아 있는지(모델을 바꾼 뒤 안내에 씀)
export async function cacheInfo(model = 'q4') {
  let need = MODELS[model].bytes + MODELS.codec.bytes, old = false;
  try {
    const c = await caches.open(CACHE_NAME);
    if (await c.match(MODELS[model].model)) need -= MODELS[model].bytes;
    if (await c.match(MODELS.codec.url)) need -= MODELS.codec.bytes;
    for (const [k, v] of Object.entries(MODELS)) if (k !== model && k !== 'codec' && await c.match(v.model)) old = true;
  } catch (_) { /* 저장소 못 씀 */ }
  return { need, old };
}
// 조각 소리를 짧은 쉼으로 이음
export function joinParts(chunks) {
  const gap = Math.round(SAMPLE_RATE * GAP_SEC);
  const pcm = new Float32Array(chunks.reduce((n, c) => n + c.length, 0) + gap * Math.max(0, chunks.length - 1));
  let o = 0;
  chunks.forEach((c, i) => { if (i) o += gap; pcm.set(c, o); o += c.length; });
  return pcm;
}

// 기기에 받아 둔 다른 모델 파일을 지움(PC 를 q4 → q8 로 바꾼 뒤 남은 533MB 등). 지운 개수를 돌려줌
export async function dropOtherModels(keep) {
  let n = 0;
  try {
    const c = await caches.open(CACHE_NAME);
    for (const [k, v] of Object.entries(MODELS)) {
      if (k === keep || k === 'codec' || !v.model) continue;
      if (await c.delete(v.model)) n++;
    }
  } catch (_) { /* 저장소 못 씀 */ }
  return n;
}

// 엔진이 죽거나 멈춘 경우의 오류(다시 띄우면 이어서 할 수 있음)
function engineError(msg) {
  const e = new Error(msg);
  e.engine = true;
  return e;
}

export async function createQwen3({ base, model = 'q4', urls = null, maxThreads = MAX_THREADS, gpu = false, onProgress = () => {}, onLog = () => {} }) {
  const threads = Math.max(2, Math.min(maxThreads, (navigator.hardwareConcurrency || 4) - 1));
  const api = { dead: false, threads };
  let cur = null; // 지금 쓰는 워커
  let spawned = 0;

  // 워커 하나를 띄움. 죽거나 멈추면 그 워커에 걸린 일을 모두 실패로 돌리고 버림(다음 요청 때 새로 띄움)
  function startWorker() {
    const worker = new Worker(new URL(gpu ? 'worker.js?gpu=1' : 'worker.js', base)); // gpu: WebGPU 실험 빌드
    const st = { worker, jobs: new Map(), seq: 0, heard: Date.now(), dead: false, loaded: null, n: ++spawned };
    const kill = (msg) => {
      if (st.dead) return;
      st.dead = true;
      clearInterval(st.watchdog);
      worker.terminate();
      for (const j of st.jobs.values()) j.reject(engineError(msg));
      st.jobs.clear();
    };
    st.kill = kill;
    // 멈춤 감시: 일을 맡겼는데 오래 소식이 없으면 워커를 끔
    st.watchdog = setInterval(() => {
      if (!st.jobs.size || Date.now() - st.heard < WATCHDOG_MS) return;
      onLog(`watchdog: no response for ${WATCHDOG_MS / 1000}s → engine stopped`);
      kill('engine not responding');
    }, 5000);
    worker.onmessage = (e) => {
      st.heard = Date.now();
      const m = e.data;
      if (m.type === 'progress') { onProgress(m); return; }
      if (m.type === 'log') { console.debug('[qwen3]', m.msg); onLog(m.msg); return; }
      if (m.type === 'beat') { onLog(`… ${m.busy} ${m.sec}s`); return; }
      if (m.type === 'fatal') { onLog(`engine crashed: ${m.msg}`); kill('engine crashed'); return; }
      const job = st.jobs.get(m.id);
      if (!job) return;
      st.jobs.delete(m.id);
      if (m.error) job.reject(new Error(m.error)); else job.resolve(m);
    };
    worker.onerror = (e) => {
      onLog(`worker onerror: ${e.message || 'unknown'} ${e.filename || ''}:${e.lineno || ''}`);
      kill('engine crashed');
    };
    st.call = (type, data = {}, transfer = []) => new Promise((resolve, reject) => {
      if (st.dead) { reject(engineError('engine crashed')); return; }
      st.heard = Date.now();
      const id = ++st.seq;
      st.jobs.set(id, { resolve, reject });
      worker.postMessage({ id, type, ...data }, transfer);
    });
    if (st.n > 1) onLog(`engine restart #${st.n - 1}`);
    return st;
  }

  function worker() {
    if (!cur || cur.dead) cur = startWorker();
    return cur;
  }

  function loadOn(st) {
    st.loaded ||= st.call('load', {
      urls: urls || { model: MODELS[model].model, codec: MODELS.codec.url },
      sizes: { model: MODELS[model].bytes, codec: MODELS.codec.bytes },
      threads,
    }).catch((e) => { st.loaded = null; throw e; });
    return st.loaded;
  }

  return Object.assign(api, {
    load() {
      if (api.dead) return Promise.reject(engineError('engine crashed'));
      return loadOn(worker());
    },
    async synthesize({ text, language, refAudio, refText, refPack = null, voiceKey, signal, seeds = SEEDS, whole = false, onStart = () => {}, onPart = () => {}, onPartDone = () => {} }) {
      const lang = LANG_ISO[language] || 'ko';
      // 목소리 자료는 한 번만 준비(워커로 넘길 때마다 복사본을 넘김: 넘기면 원본이 비므로)
      const wav = refPack ? null : await toWav24k(refAudio);
      const key = refPack ? `pack:${voiceKey || refPack.byteLength}` : (voiceKey || `${refText}:${wav.byteLength}`);
      // 지금 워커에 모델과 목소리가 올라가 있게 함(이미 있으면 바로 끝남)
      const ready = async () => {
        const st = worker();
        await loadOn(st);
        if (refPack) {
          const pack = refPack.slice(0);
          await st.call('voice', { key, pack }, [pack]);
        } else {
          const w = wav.slice(0);
          await st.call('voice', { key, wav: w, text: refText }, [w]);
        }
        return st;
      };

      const parts = whole ? [text.trim()] : splitText(text);
      onStart(parts);
      onLog(`synthesize ${language} ${text.length} chars → ${parts.length} parts, threads ${threads}`);
      const chunks = [];
      let restarts = 0;
      for (let i = 0; i < parts.length; i++) {
        const cap = frameCap(parts[i]);
        let best = null;
        for (let a = 0; a < seeds.length && !best?.ok; a++) {
          if (signal?.aborted) throw new DOMException('aborted', 'AbortError');
          onPart(i + 1, parts.length);
          try {
            const st = await ready();
            const r = await st.call('synth', { text: parts[i], lang, seed: seeds[a], maxFrames: cap });
            const sec = r.pcm.length / SAMPLE_RATE;
            const frames = Math.round(r.pcm.length / FRAME);
            r.ok = frames < cap - 1;
            onLog(`part ${i + 1}/${parts.length} "${parts[i].slice(0, 24)}" seed ${seeds[a]} → ${sec.toFixed(2)}s audio (${frames}/${cap} frames) in ${(r.ms / 1000).toFixed(1)}s (x${(r.ms / 1000 / sec).toFixed(1)})${r.ok ? '' : ' RUNAWAY'}`);
            if (!best || r.ok) best = r;
          } catch (e) {
            if (!e?.engine || restarts >= MAX_RESTARTS) throw e;
            restarts++;
            onLog(`part ${i + 1} failed (${e.message}) → restarting engine, retry with another seed`);
          }
        }
        if (!best) throw engineError('engine crashed');
        if (!best.ok) onLog(`part ${i + 1}: every seed hit the frame cap, keeping the cut-off audio`);
        chunks.push(best.pcm);
        onPartDone(i + 1, parts.length, best.pcm, best.ms);
      }
      if (signal?.aborted) throw new DOMException('aborted', 'AbortError');
      return { pcm: joinParts(chunks), sampleRate: SAMPLE_RATE };
    },
    dispose() {
      api.dead = true;
      if (cur) cur.kill('disposed');
      cur = null;
    },
  });
}
