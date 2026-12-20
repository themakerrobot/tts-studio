// 내 목소리: 마이크로 녹음(또는 소리 파일)한 기준 녹음 + 대본을 이 기기(IndexedDB)에만 저장하고, Qwen3 0.6B 가 그 목소리로 읽음
// - 서버로 보내 저장하지 않음. GPU 서버에 연결해 만들 때만 그 요청에 녹음을 담아 보냄(서버도 디스크에 쓰지 않음)
// - 녹음은 24kHz 모노 16bit WAV 로 바꿔 저장: 앞뒤 무음을 자르고, 크기를 맞추고, 20초를 넘으면 자름
// - 본인 목소리이거나 녹음된 사람의 동의를 받았다는 확인을 받아야 저장됨
// - 내보내기·가져오기: 목소리 하나를 JSON 파일 하나로(녹음 WAV 는 base64). 다른 기기·브라우저에서 다시 씀
//   { type: 'tts-studio-qwen-voice', version: 1, name, lang, text, sec, created, consent: true, wav }
import { t } from './i18n.js';

const DB_NAME = 'tts-studio-qwen-my';
const STORE = 'voices';
const SR = 24000;
const MIN_SEC = 3;
const MAX_SEC = 20;
const GOOD = [5, 15]; // 알맞은 길이(초)

/* ================= 저장소(IndexedDB) ================= */
function openDb() {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(DB_NAME, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE, { keyPath: 'id' });
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
async function run(mode, fn) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const req = fn(tx.objectStore(STORE));
    let out;
    if (req) req.onsuccess = () => { out = req.result; };
    tx.oncomplete = () => { db.close(); resolve(out); };
    tx.onerror = tx.onabort = () => { db.close(); reject(tx.error); };
  });
}
// 항목: { id, name, lang, text, wav: ArrayBuffer(24kHz WAV), sec, created, consent: true }
export const myStore = {
  async list() {
    try { return ((await run('readonly', (s) => s.getAll())) || []).sort((a, b) => a.created - b.created); }
    catch (e) { console.warn('[qwen] 내 목소리를 읽지 못함', e); return []; }
  },
  put: (v) => run('readwrite', (s) => s.put(v)),
  del: (id) => run('readwrite', (s) => s.delete(id)),
};

/* ================= 내보내기 · 가져오기 ================= */
const FILE_TYPE = 'tts-studio-qwen-voice';
function toB64(buf) {
  const u8 = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  return btoa(s);
}
function fromB64(b64) {
  const s = atob(b64);
  const u8 = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) u8[i] = s.charCodeAt(i);
  return u8.buffer;
}
const isVoiceWav = (buf) => {
  if (buf.byteLength < 44) return false;
  const dv = new DataView(buf);
  return dv.getUint32(0, false) === 0x52494646 && dv.getUint32(8, false) === 0x57415645
    && dv.getUint16(22, true) === 1 && dv.getUint32(24, true) === SR && dv.getUint16(34, true) === 16;
};
// 파일 이름은 ASCII 만(일부 브라우저가 한글 이름을 바꾸거나 버림)
export function exportVoice(r) {
  const data = { type: FILE_TYPE, version: 1, name: r.name, lang: r.lang, text: r.text, sec: r.sec, created: r.created, consent: true, wav: toB64(r.wav) };
  const d = new Date(r.created);
  const p2 = (n) => String(n).padStart(2, '0');
  const name = `qwen3-voice-${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}.json`;
  return { blob: new Blob([JSON.stringify(data)], { type: 'application/json' }), name };
}
// 내보낸 파일(하나 또는 { voices: [...] })을 읽어 저장. 저장한 항목들을 돌려줌
export async function importVoices(file) {
  let j;
  try { j = JSON.parse(await file.text()); } catch (_) { throw new Error('format'); }
  const items = Array.isArray(j?.voices) ? j.voices : [j];
  const out = [];
  for (const x of items) {
    if (x?.type !== FILE_TYPE || typeof x.text !== 'string' || !x.text.trim() || typeof x.wav !== 'string' || x.consent !== true) throw new Error('format');
    let wav;
    try { wav = fromB64(x.wav); } catch (_) { throw new Error('format'); }
    let sec = (wav.byteLength - 44) / 2 / SR;
    if (!isVoiceWav(wav)) ({ wav, sec } = await toVoiceWav(wav)); // 형식이 다르면 다시 다듬음
    if (sec < 1 || sec > MAX_SEC + 1) throw new Error('format');
    const v = {
      id: `my_${Date.now().toString(36)}${out.length}`,
      name: String(x.name || '').trim().slice(0, 30) || 'voice',
      lang: x.lang === 'en' ? 'en' : 'ko',
      text: x.text.trim().replace(/\s+/g, ' ').slice(0, 400),
      wav, sec,
      created: Number(x.created) || Date.now(),
      consent: true,
    };
    await myStore.put(v);
    out.push(v);
  }
  return out;
}

/* ================= 소리 다듬기 ================= */
function encodeWav16(pcm) {
  const buf = new ArrayBuffer(44 + pcm.length * 2);
  const dv = new DataView(buf);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) dv.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); dv.setUint32(4, 36 + pcm.length * 2, true); str(8, 'WAVE');
  str(12, 'fmt '); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
  dv.setUint32(24, SR, true); dv.setUint32(28, SR * 2, true); dv.setUint16(32, 2, true); dv.setUint16(34, 16, true);
  str(36, 'data'); dv.setUint32(40, pcm.length * 2, true);
  for (let i = 0; i < pcm.length; i++) {
    const s = Math.max(-1, Math.min(1, pcm[i]));
    dv.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return buf;
}

// 아무 소리 파일 → 24kHz 모노, 앞뒤 무음 자르기(0.15초 여유), 최대 크기 0.9, 20초까지
export async function toVoiceWav(input) {
  const probe = new OfflineAudioContext(1, 1, SR);
  const decoded = await probe.decodeAudioData(input.slice(0));
  const off = new OfflineAudioContext(1, Math.max(1, Math.ceil(decoded.duration * SR)), SR);
  const src = off.createBufferSource();
  src.buffer = decoded; src.connect(off.destination); src.start();
  const all = (await off.startRendering()).getChannelData(0);
  // 20ms 마다 크기(RMS)를 재서 말소리가 있는 구간을 찾음
  const win = Math.round(SR * 0.02);
  const rms = [];
  for (let i = 0; i + win <= all.length; i += win) {
    let s = 0;
    for (let j = i; j < i + win; j++) s += all[j] * all[j];
    rms.push(Math.sqrt(s / win));
  }
  const loud = Math.max(0, ...rms);
  const th = Math.max(0.004, loud * 0.06);
  let a = rms.findIndex((v) => v > th);
  let b = rms.length - 1 - [...rms].reverse().findIndex((v) => v > th);
  if (a < 0) { a = 0; b = rms.length - 1; }
  const pad = Math.round(SR * 0.15);
  const start = Math.max(0, a * win - pad);
  const end = Math.min(all.length, (b + 1) * win + pad, start + MAX_SEC * SR);
  const pcm = all.slice(start, end);
  let peak = 0;
  for (let i = 0; i < pcm.length; i++) peak = Math.max(peak, Math.abs(pcm[i]));
  if (peak > 0.001) { const g = 0.9 / peak; for (let i = 0; i < pcm.length; i++) pcm[i] *= g; }
  return { wav: encodeWav16(pcm), sec: pcm.length / SR, quiet: loud < 0.01, cut: (b + 1) * win + pad - start > MAX_SEC * SR };
}

/* ================= 녹음 창 ================= */
const SCRIPTS = { ko: ['q.my.script.ko1', 'q.my.script.ko2', 'q.my.script.ko3'], en: ['q.my.script.en1', 'q.my.script.en2', 'q.my.script.en3'] };

// openRecorder({ lang, count, onSaved(v), log }) — 창을 열고, 저장하면 onSaved 로 새 항목을 넘김
export function setupRecorder({ log = () => {} } = {}) {
  const $ = (id) => document.getElementById(id);
  const el = Object.fromEntries(['myDlg', 'myClose', 'myScript', 'myNext', 'myFile', 'myFileIn', 'myRec', 'myRecLabel', 'myRecNote',
    'myMeter', 'myAudio', 'myName', 'myConsent', 'myCancel', 'mySave', 'myLangNote', 'myImport', 'myImportIn'].map((id) => [id, $(id)]));
  let ctx = null; // { lang, onSaved }
  let take = null; // { wav, sec, url }
  let rec = null; // { mr, stream, ac, raf, t0, timer }
  let scriptIdx = 0;
  let busy = false;

  const fmt = (s) => t('q.sec', { s: s.toFixed(1) });
  function setNote(msg, warn = false) { el.myRecNote.textContent = msg; el.myRecNote.dataset.state = warn ? 'warn' : ''; }
  function render() {
    const on = !!rec;
    el.myRec.classList.toggle('rec', on);
    el.myRec.querySelector('use').setAttribute('href', on ? '#i-stop' : busy ? '#i-spinner' : '#i-mic');
    el.myRec.classList.toggle('preparing', busy);
    el.myRecLabel.textContent = t(on ? 'q.my.stop' : take ? 'q.my.again' : 'q.my.rec');
    el.myRec.setAttribute('aria-label', el.myRecLabel.textContent);
    el.myRec.disabled = busy;
    el.myFile.disabled = on || busy;
    el.myAudio.hidden = !take;
    el.mySave.disabled = !take || on || busy || !el.myConsent.checked || !el.myName.value.trim() || !el.myScript.value.trim();
  }
  function setTake(r) {
    if (take?.url) URL.revokeObjectURL(take.url);
    take = r ? { ...r, url: URL.createObjectURL(new Blob([r.wav], { type: 'audio/wav' })) } : null;
    el.myAudio.src = take ? take.url : '';
    if (!take) { setNote(t('q.my.recHint', { min: GOOD[0], max: GOOD[1] })); render(); return; }
    log(`my voice take ${take.sec.toFixed(2)}s quiet=${r.quiet} cut=${r.cut}`);
    if (take.sec < MIN_SEC) setNote(t('q.my.short', { s: fmt(take.sec), min: MIN_SEC }), true);
    else if (r.quiet) setNote(t('q.my.quiet'), true);
    else if (r.cut) setNote(t('q.my.cut', { max: MAX_SEC }), true);
    else setNote(t('q.my.ok', { s: fmt(take.sec) }));
    render();
  }
  async function useAudio(buf) {
    busy = true; render(); setNote(t('q.my.processing'));
    try {
      const r = await toVoiceWav(buf);
      setTake(r.sec < 1 ? null : r);
      if (r.sec < 1) setNote(t('q.my.short', { s: fmt(r.sec), min: MIN_SEC }), true);
    } catch (e) {
      log(`my voice decode failed: ${e?.message || e}`);
      setNote(t('q.my.decodeFail'), true);
    } finally { busy = false; render(); }
  }

  // 높은 비트레이트로 녹음(기본값은 브라우저마다 낮게 잡히기도 함)
  function makeRecorder(stream) {
    const types = ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/mp4'];
    const mimeType = types.find((m) => window.MediaRecorder?.isTypeSupported?.(m));
    try {
      return new MediaRecorder(stream, { audioBitsPerSecond: 128000, ...(mimeType ? { mimeType } : {}) });
    } catch (_) {
      return new MediaRecorder(stream);
    }
  }

  async function startRec() {
    let stream;
    try {
      // 잡음 제거·자동 음량·에코 제거를 끄고 원음 그대로 받음(켜면 목소리 결이 뭉개져 복제 품질이 떨어짐)
      stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
    } catch (e) {
      log(`mic failed: ${e?.name} ${e?.message || e}`);
      setNote(t(e?.name === 'NotAllowedError' ? 'q.my.micDenied' : 'q.my.micFail'), true);
      return;
    }
    const chunks = [];
    const mr = makeRecorder(stream);
    const ts = stream.getAudioTracks()[0]?.getSettings?.() || {};
    log(`mic ${ts.sampleRate || '?'}Hz ec=${ts.echoCancellation} ns=${ts.noiseSuppression} agc=${ts.autoGainControl} ${mr.mimeType} ${mr.audioBitsPerSecond || '?'}bps`);
    mr.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    mr.onstop = async () => {
      const blob = new Blob(chunks, { type: mr.mimeType || 'audio/webm' });
      log(`recorded ${blob.size}B ${mr.mimeType}`);
      await useAudio(await blob.arrayBuffer());
    };
    // 소리 크기 막대와 시간
    const ac = new AudioContext();
    const an = ac.createAnalyser();
    an.fftSize = 1024;
    ac.createMediaStreamSource(stream).connect(an);
    const data = new Float32Array(an.fftSize);
    rec = { mr, stream, ac, t0: performance.now() };
    const loop = () => {
      if (!rec) return;
      an.getFloatTimeDomainData(data);
      let peak = 0;
      for (const v of data) peak = Math.max(peak, Math.abs(v));
      el.myMeter.style.width = `${Math.min(100, Math.round(Math.sqrt(peak) * 100))}%`;
      const sec = (performance.now() - rec.t0) / 1000;
      setNote(t('q.my.recording', { s: fmt(sec), max: MAX_SEC }));
      if (sec >= MAX_SEC) { stopRec(); return; }
      rec.raf = requestAnimationFrame(loop);
    };
    mr.start();
    setTake(null);
    render();
    loop();
  }
  function stopRec(discard = false) {
    if (!rec) return;
    const r = rec;
    rec = null;
    cancelAnimationFrame(r.raf);
    if (discard) r.mr.onstop = null;
    try { r.mr.state !== 'inactive' && r.mr.stop(); } catch (_) { /* 이미 멈춤 */ }
    r.stream.getTracks().forEach((tr) => tr.stop());
    r.ac.close().catch(() => {});
    el.myMeter.style.width = '0';
    render();
  }

  function close() {
    stopRec(true);
    setTake(null);
    el.myAudio.pause();
    if (el.myDlg.open) el.myDlg.close();
    ctx = null;
  }

  el.myRec.onclick = () => { if (rec) stopRec(); else startRec(); };
  el.myFile.onclick = () => el.myFileIn.click();
  el.myFileIn.onchange = async () => {
    const f = el.myFileIn.files?.[0];
    el.myFileIn.value = '';
    if (!f) return;
    log(`my voice file ${f.type} ${f.size}B`);
    await useAudio(await f.arrayBuffer());
  };
  // 내보낸 목소리 파일 가져오기: 저장하고 바로 창을 닫음
  el.myImport.onclick = () => el.myImportIn.click();
  el.myImportIn.onchange = async () => {
    const f = el.myImportIn.files?.[0];
    el.myImportIn.value = '';
    if (!f) return;
    try {
      const got = await importVoices(f);
      log(`my voice imported ${got.length} from ${f.size}B`);
      const done = ctx?.onImported;
      close();
      done?.(got);
    } catch (e) {
      log(`my voice import failed: ${e?.message || e}`);
      setNote(t(e?.message === 'format' ? 'q.my.importBad' : 'q.my.saveFail'), true);
    }
  };
  el.myNext.onclick = () => {
    const keys = SCRIPTS[ctx?.lang || 'ko'];
    scriptIdx = (scriptIdx + 1) % keys.length;
    el.myScript.value = t(keys[scriptIdx]);
    render();
  };
  for (const x of [el.myName, el.myScript]) x.addEventListener('input', render);
  el.myConsent.onchange = render;
  el.myClose.onclick = el.myCancel.onclick = close;
  el.myDlg.addEventListener('cancel', (e) => { e.preventDefault(); close(); });
  el.mySave.onclick = async () => {
    if (el.mySave.disabled || !take) return;
    const v = {
      id: `my_${Date.now().toString(36)}`,
      name: el.myName.value.trim().slice(0, 30),
      lang: ctx.lang,
      text: el.myScript.value.trim().replace(/\s+/g, ' '),
      wav: take.wav,
      sec: take.sec,
      created: Date.now(),
      consent: true,
    };
    try {
      await myStore.put(v);
      log(`my voice saved ${v.id} ${v.sec.toFixed(2)}s`);
      const done = ctx.onSaved;
      close();
      done?.(v);
    } catch (e) {
      log(`my voice save failed: ${e?.message || e}`);
      setNote(t('q.my.saveFail'), true);
    }
  };

  return {
    open({ lang, count = 0, onSaved, onImported }) {
      ctx = { lang, onSaved, onImported };
      scriptIdx = 0;
      el.myScript.value = t(SCRIPTS[lang][0]);
      el.myName.value = t('q.my.defName', { n: count + 1 });
      el.myConsent.checked = false;
      el.myLangNote.textContent = t('q.my.langNote', { lang: t(`q.lang.${lang}`) });
      setTake(null);
      el.myDlg.showModal();
      render();
    },
  };
}
