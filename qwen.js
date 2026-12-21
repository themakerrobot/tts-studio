// Qwen3 화면: 프리셋 목소리 고르기·미리 듣기 → 글 읽히기(0.6B), 보이스 디자인(1.7B)
// 엔진(먼저 되는 것을 씀)
//   1) GPU 서버: tools/qwen3/server.py (FastAPI). 서버 주소를 넣고 연결하면 서버의 프리셋 목록·미리 듣기·합성·디자인을 씀
//      https 사이트에서는 http://localhost(SSH 터널)만 연결 가능(혼합 콘텐츠 차단 예외)
//   2) 브라우저 엔진(PC, Android 휴대폰은 실험): qwen/engine/ (CrispASR WASM + Qwen3-TTS 0.6B GGUF). 모델은 처음 만들 때 한 번 받아 기기에 보관.
//      manifest.json 의 entry 모듈 약속: createQwen3({ base, model, onProgress }) →
//        { load(), synthesize({ text, language, refAudio, refText, voiceKey, signal, onPart }) → { pcm, sampleRate } }
//      보이스 디자인(1.7B)은 브라우저에서 돌리기에 커서 서버에서만 씀
// 목소리 목록(서버 연결 전): qwen/voices/index.json (tools/qwen3/make_presets.py finalize 결과를 올린 것)
// 내 목소리: 마이크로 녹음해 이 기기(IndexedDB)에만 저장한 목소리(qwen-my.js). 목록 맨 앞에 붙음
//   브라우저 엔진은 녹음 WAV 로 그 자리에서 목소리를 계산, GPU 서버는 /synth_ref 로 녹음을 함께 보냄
import { t, setUiLang, uiLang, applyDom } from './i18n.js';
import { isMobileDevice } from './tts-client.js';
import { createDebug } from './qwen-debug.js';
import { myStore, setupRecorder, exportVoice } from './qwen-my.js';

// 디버그 기록(늘 남김). 주소에 ?debug 를 붙이면 화면 아래에 기록 창이 뜸
const dbg = createDebug();

const SITE_VOICES = 'qwen/voices/';
const ENGINE_URL = 'qwen/engine/';
const DEFAULT_SERVER = 'http://localhost:9880';
const UI_KEY = 'tts-studio:ui';
const THEME_KEY = 'tts-studio:theme';
const STATE_KEY = 'tts-studio:qwen';
const SERVER_KEY = 'tts-studio:qwen-server';
const LANG_NAME = { ko: 'Korean', en: 'English' };
const MOBILE = isMobileDevice();
// 휴대폰: Android 만 실험으로 브라우저 엔진을 엶(메모리 약 2.6GB 필요). iPhone·iPad 는 미리 듣기만
const IOS = /iPhone|iPad|iPod/i.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
const MOBILE_EXP = MOBILE && !IOS && /Android/i.test(navigator.userAgent);
const LOW_MEM = typeof navigator.deviceMemory === 'number' && navigator.deviceMemory < 4; // Chrome 이 알려 주는 대략의 RAM(GB)
const CRASH_KEY = 'tts-studio:qwen-busy'; // 엔진을 쓰는 동안만 남는 표시. 다음에 열 때 남아 있으면 탭이 닫혔던 것
dbg.log(`mobile ${MOBILE} · ios ${IOS} · androidExp ${MOBILE_EXP} · lowMem ${LOW_MEM}`);

const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch (_) { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (_) { /* 공간 없음 */ } },
};
const $ = (id) => document.getElementById(id);
const root = document.documentElement;
const el = Object.fromEntries(['engine', 'uiBtn', 'themeBtn', 'tabSynth', 'tabDesign', 'panelSynth', 'panelDesign', 'enNote',
  'pendingNote', 'voiceGrid', 'selName', 'qText', 'qCount', 'qExample', 'qMake', 'qMakeLabel', 'qMakeNote', 'qResult', 'qAudio',
  'qSave', 'dInstruct', 'dChips', 'dText', 'dMake', 'dMakeLabel', 'dMakeNote', 'dResult', 'dAudio', 'dSave',
  'srvCard', 'srvUrl', 'srvBtn', 'srvMsg', 'toast', 'myAdd'].map((id) => [id, $(id)]));

/* ================= 상태 ================= */
const saved = store.get(STATE_KEY, {});
const state = {
  tab: ['synth', 'design'].includes(location.hash.slice(1)) ? location.hash.slice(1) : (saved.tab === 'design' ? 'design' : 'synth'),
  lang: saved.lang === 'en' ? 'en' : 'ko',
  voice: typeof saved.voice === 'string' ? saved.voice : '',
  text: typeof saved.text === 'string' ? saved.text : '',
  instruct: typeof saved.instruct === 'string' ? saved.instruct : '',
  dText: typeof saved.dText === 'string' ? saved.dText : '',
};
const srvSaved = store.get(SERVER_KEY, {});
let voices = [];               // 화면에 보이는 목록 = 내 목소리 + 사이트(또는 서버) 프리셋
let siteVoices = [];
let myVoices = [];
let voicesBase = SITE_VOICES;
let engine = null;            // { kind: 'server' | 'browser', ... }
let browserEngine = null;     // 브라우저 엔진 정보(서버를 끊었을 때 되돌아갈 곳)
let engineState = 'checking'; // checking | off | mobile | lowmem | loading | ready | error
let maxChars = 300;
let making = null;            // { ctl, kind: 'synth' | 'design', t0, step }
let tick = 0;
const results = { synth: null, design: null }; // { url, name }
const persist = () => store.set(STATE_KEY, {
  tab: state.tab, lang: state.lang, voice: state.voice, text: state.text, instruct: state.instruct, dText: state.dText,
});

/* ================= 화면 언어 · 테마 ================= */
setUiLang(store.get(UI_KEY, null) || root.lang || 'ko');
const THEMES = ['auto', 'light', 'dark'];
function applyTheme(th) {
  const k = THEMES.includes(th) ? th : 'auto';
  if (k === 'auto') delete root.dataset.theme; else root.dataset.theme = k;
  el.themeBtn.innerHTML = `<svg class="ic"><use href="#i-theme-${k}"/></svg>`;
  el.themeBtn.title = t('theme.title', { name: t(`theme.${k}`) });
  el.themeBtn.setAttribute('aria-label', el.themeBtn.title);
}
el.themeBtn.onclick = () => {
  const next = THEMES[(THEMES.indexOf(store.get(THEME_KEY, 'auto')) + 1) % THEMES.length];
  store.set(THEME_KEY, next); applyTheme(next);
};
el.uiBtn.onclick = () => {
  const next = uiLang() === 'ko' ? 'en' : 'ko';
  store.set(UI_KEY, next); setUiLang(next); renderAll();
};

/* ================= 알림 ================= */
let toastTimer = 0;
function toast(msg, isError = false) {
  if (isError) dbg.log(`toast error: ${msg}`, true);
  el.toast.textContent = msg;
  el.toast.dataset.state = isError ? 'error' : '';
  el.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.toast.hidden = true; }, isError ? 6000 : 3200);
}

/* ================= 탭 ================= */
function setTab(tab) {
  state.tab = tab;
  for (const b of [el.tabSynth, el.tabDesign]) {
    const on = b.dataset.tab === tab;
    b.setAttribute('aria-selected', on); b.setAttribute('aria-pressed', on); b.tabIndex = on ? 0 : -1;
  }
  el.panelSynth.hidden = tab !== 'synth';
  el.panelDesign.hidden = tab !== 'design';
  if (location.hash.slice(1) !== tab) history.replaceState(null, '', `#${tab}`);
  persist();
}
for (const b of [el.tabSynth, el.tabDesign]) {
  b.onclick = () => setTab(b.dataset.tab);
  b.onkeydown = (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    const other = b === el.tabSynth ? el.tabDesign : el.tabSynth;
    setTab(other.dataset.tab); other.focus(); e.preventDefault();
  };
}

/* ================= 읽을 언어 ================= */
function setLang(lang) {
  state.lang = lang;
  for (const b of document.querySelectorAll('.q-lang button')) b.setAttribute('aria-pressed', b.dataset.lang === lang);
  el.enNote.hidden = !(lang === 'en' && voices.some((v) => v.en_source === 'design'));
  stopPreview();
  renderVoices(); renderChips(); renderCompose(); renderDesign();
  persist();
}
for (const b of document.querySelectorAll('.q-lang button')) b.onclick = () => setLang(b.dataset.lang);

/* ================= 목소리 목록 ================= */
const nameOf = (v) => v.name?.[uiLang()] || v.name?.ko || v.id;
const isReady = (v) => !v.pending && v.previews?.[state.lang] && v.refs?.[state.lang];
const current = () => voices.find((v) => v.id === state.voice) || null;

async function loadVoices(base) {
  try {
    const r = await fetch(`${base}index.json`, { cache: 'no-cache' });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const data = await r.json();
    siteVoices = Array.isArray(data.voices) ? data.voices : [];
    voicesBase = base;
  } catch (e) {
    console.warn('[qwen] 목소리 목록을 받지 못함', e);
    siteVoices = []; voicesBase = base;
  }
  mergeVoices();
}
function mergeVoices() {
  voices = [...myVoices, ...siteVoices];
  if (!voices.some((v) => v.id === state.voice && isReady(v))) {
    state.voice = (voices.find(isReady) || voices.find((v) => v.id === state.voice) || voices[0])?.id || '';
  }
}
// 내 목소리(기기 저장) → 목록 항목. 녹음한 언어의 대본으로 두 언어 모두 읽음(녹음한 언어가 가장 자연스러움)
async function loadMyVoices() {
  for (const v of myVoices) URL.revokeObjectURL(v.previews.ko);
  const list = await myStore.list();
  myVoices = list.map((r) => {
    const url = URL.createObjectURL(new Blob([r.wav], { type: 'audio/wav' }));
    return {
      id: r.id, my: true, rec: r, name: { ko: r.name, en: r.name }, instruct: {},
      refs: { ko: { text: r.text }, en: { text: r.text } }, previews: { ko: url, en: url },
    };
  });
  dbg.log(`my voices ${myVoices.length}`);
  mergeVoices();
}

// 미리 듣기: 한 번에 하나. 같은 카드를 다시 누르면 멈춤.
// crossOrigin: 이 페이지는 교차 출처 격리 상태라, 다른 주소(서버·HF)의 소리는 CORS 로 받아야 재생됨
const previewAudio = new Audio();
previewAudio.crossOrigin = 'anonymous';
let previewing = '';
previewAudio.onended = previewAudio.onpause = () => { if (previewAudio.ended || previewAudio.paused) { previewing = ''; markPreview(); } };
previewAudio.onerror = () => { if (previewing) { previewing = ''; markPreview(); toast(t('q.previewFail'), true); } };
function stopPreview() { if (previewing) { previewing = ''; previewAudio.pause(); markPreview(); } }
function playPreview(v) {
  if (previewing === v.id) { stopPreview(); return; }
  el.qAudio.pause(); el.dAudio.pause();
  previewing = v.id;
  previewAudio.src = v.my ? v.previews[state.lang] : voicesBase + v.previews[state.lang];
  previewAudio.play().catch(() => { previewing = ''; markPreview(); });
  markPreview();
}
function markPreview() {
  for (const b of el.voiceGrid.querySelectorAll('.q-pv')) {
    const on = b.dataset.id === previewing;
    b.classList.toggle('on', on);
    b.querySelector('use').setAttribute('href', on ? '#i-stop' : '#i-speaker');
  }
}

function selectVoice(id, focus = false) {
  state.voice = id;
  for (const c of el.voiceGrid.querySelectorAll('.q-voice')) {
    const on = c.dataset.id === id;
    c.setAttribute('aria-checked', on); c.tabIndex = on ? 0 : -1;
    if (on && focus) c.focus();
  }
  renderCompose(); persist();
}

function renderVoices() {
  el.voiceGrid.textContent = '';
  const anyReady = voices.some(isReady);
  el.pendingNote.hidden = !voices.length || anyReady;
  if (!voices.some((v) => v.id === state.voice) && voices[0]) state.voice = voices[0].id;
  // 두 묶음: 업로드한 목소리(녹음·가져오기, 이 기기에만) → 기본 목소리(사이트·서버 프리셋)
  const head = (key, n) => {
    const h = document.createElement('div');
    h.className = 'q-group'; h.setAttribute('role', 'presentation');
    const b = document.createElement('b'); b.textContent = t(key);
    const c = document.createElement('span'); c.textContent = n;
    h.append(b, c);
    el.voiceGrid.append(h);
  };
  const canAdd = !el.myAdd.hidden;
  if (myVoices.length || canAdd) head('q.grp.mine', myVoices.length);
  if (!myVoices.length && canAdd) {
    const e = document.createElement('button');
    e.type = 'button'; e.className = 'q-empty';
    e.innerHTML = '<svg class="ic"><use href="#i-mic"/></svg>';
    const s = document.createElement('span'); s.textContent = t('q.grp.mineEmpty');
    e.append(s);
    e.onclick = () => el.myAdd.click();
    el.voiceGrid.append(e);
  }
  let baseHead = false;
  voices.forEach((v) => {
    if (!v.my && !baseHead) { baseHead = true; head('q.grp.base', voices.length - myVoices.length); }
    const [cat, detail] = v.my ? [nameOf(v), ''] : nameOf(v).split(/\s*[·,]\s*/);
    const ready = isReady(v);
    const card = document.createElement('div');
    card.className = v.my ? 'q-voice mine' : 'q-voice';
    card.dataset.id = v.id;
    card.setAttribute('role', 'radio');
    card.setAttribute('aria-checked', v.id === state.voice);
    card.tabIndex = v.id === state.voice ? 0 : -1;
    card.title = v.instruct?.[state.lang] || '';
    const pv = document.createElement('button');
    pv.type = 'button';
    pv.className = 'q-pv';
    pv.dataset.id = v.id;
    pv.tabIndex = -1;
    pv.disabled = !ready;
    pv.title = t('q.preview', { name: nameOf(v) });
    pv.setAttribute('aria-label', pv.title);
    pv.innerHTML = '<svg class="ic"><use href="#i-speaker"/></svg>';
    pv.onclick = (e) => { e.stopPropagation(); selectVoice(v.id); playPreview(v); };
    const txt = document.createElement('span');
    txt.className = 'q-vtxt';
    const b = document.createElement('b'); b.textContent = cat;
    txt.append(b);
    if (detail) { const s = document.createElement('span'); s.textContent = detail; txt.append(s); }
    // 일부만 준비됐을 때만 카드마다 '준비 중' 표시(모두 준비 중이면 위 안내 한 줄로 충분)
    if (!ready && anyReady) { const p = document.createElement('span'); p.className = 'q-tag'; p.textContent = t('q.pending'); txt.append(p); }
    if (v.my) { const m = document.createElement('span'); m.className = 'q-mine'; m.textContent = t('q.my.tag', { lang: t(`q.lang.${v.rec.lang}`) }); txt.append(m); }
    card.append(pv, txt);
    if (v.my) {
      const exp = document.createElement('button');
      exp.type = 'button'; exp.className = 'q-del q-exp'; exp.tabIndex = -1;
      exp.title = t('q.my.export', { name: nameOf(v) }); exp.setAttribute('aria-label', exp.title);
      exp.innerHTML = '<svg class="ic"><use href="#i-download"/></svg>';
      exp.onclick = (e) => { e.stopPropagation(); exportMyVoice(v); };
      card.append(exp);
      const del = document.createElement('button');
      del.type = 'button'; del.className = 'q-del'; del.tabIndex = -1;
      del.title = t('q.my.del', { name: nameOf(v) }); del.setAttribute('aria-label', del.title);
      del.innerHTML = '<svg class="ic"><use href="#i-x"/></svg>';
      del.onclick = (e) => { e.stopPropagation(); deleteMyVoice(v); };
      card.append(del);
    }
    const chk = document.createElement('span'); chk.className = 'q-chk'; chk.innerHTML = '<svg class="ic"><use href="#i-check"/></svg>';
    card.append(chk);
    card.onclick = () => selectVoice(v.id);
    el.voiceGrid.append(card);
  });
  markPreview();
}
// 방향키로 목소리 이동, 스페이스·Enter 로 미리 듣기
el.voiceGrid.addEventListener('keydown', (e) => {
  const cards = [...el.voiceGrid.querySelectorAll('.q-voice')];
  const i = cards.findIndex((c) => c.dataset.id === state.voice);
  if (i < 0) return;
  const cols = Math.max(1, Math.round(el.voiceGrid.clientWidth / cards[0].offsetWidth));
  const move = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: cols, ArrowUp: -cols, Home: -i, End: cards.length - 1 - i }[e.key];
  if (move !== undefined) {
    const j = Math.min(cards.length - 1, Math.max(0, i + move));
    selectVoice(cards[j].dataset.id, true); e.preventDefault();
  } else if (e.key === ' ' || e.key === 'Enter') {
    const v = current();
    if (v && isReady(v)) playPreview(v);
    e.preventDefault();
  }
});

/* ================= 내 목소리 ================= */
const recorder = setupRecorder({ log: (m) => dbg.log(m) });
el.myAdd.hidden = MOBILE && !MOBILE_EXP; // iPhone·iPad 는 합성이 안 되므로 녹음도 감춤
el.myAdd.onclick = () => {
  stopPreview();
  recorder.open({
    lang: state.lang, count: myVoices.length,
    onSaved: async (r) => {
      await loadMyVoices();
      state.voice = r.id;
      renderVoices(); renderCompose(); persist();
      toast(t('q.my.saved', { name: r.name }));
    },
    onImported: async (list) => {
      await loadMyVoices();
      if (list[0]) state.voice = list[0].id;
      renderVoices(); renderCompose(); persist();
      toast(t('q.my.imported', { n: list.length, name: list[0]?.name || '' }));
    },
  });
};
// 내보내기: 녹음·대본·이름을 JSON 파일 하나로(다른 기기·브라우저에서 '목소리 파일 가져오기')
function exportMyVoice(v) {
  const { blob, name } = exportVoice(v.rec);
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  dbg.log(`my voice exported ${v.id} ${blob.size}B`);
  toast(t('q.my.exported', { name: nameOf(v) }));
}
async function deleteMyVoice(v) {
  if (making || !confirm(t('q.my.delConfirm', { name: nameOf(v) }))) return;
  stopPreview();
  try { await myStore.del(v.id); } catch (e) { toast(t('q.my.saveFail'), true); return; }
  dbg.log(`my voice deleted ${v.id}`);
  await loadMyVoices();
  renderVoices(); renderCompose(); persist();
  toast(t('q.my.deleted', { name: nameOf(v) }));
}

/* ================= 만드는 중 표시 ================= */
function startMaking(kind) {
  making = { ctl: new AbortController(), kind, t0: performance.now() };
  stopPreview(); el.qAudio.pause(); el.dAudio.pause();
  clearInterval(tick);
  tick = setInterval(() => { renderCompose(); renderDesign(); }, 1000);
  setEngine('busy', t('q.making'));
  renderCompose(); renderDesign();
  return making.ctl.signal;
}
function endMaking() {
  making = null; clearInterval(tick);
  renderEngine(); renderDesign();
}
const elapsed = () => Math.round((performance.now() - making.t0) / 1000);
function setMakeButton(btn, labelEl, kind, idleIcon, idleLabel) {
  const busy = making?.kind === kind;
  btn.classList.toggle('preparing', busy);
  btn.querySelector('use').setAttribute('href', busy ? '#i-spinner' : idleIcon);
  labelEl.textContent = busy ? `${t('q.making')} ${t('q.sec', { s: elapsed() })}` : t(idleLabel);
  btn.title = busy ? t('q.stop') : t(idleLabel);
  btn.setAttribute('aria-label', btn.title);
}

/* ================= 결과 ================= */
const stamp = () => new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '').replace(/^(\d{8})/, '$1-');
function showResult(kind, blob, name) {
  const r = results[kind];
  if (r) URL.revokeObjectURL(r.url);
  results[kind] = { url: URL.createObjectURL(blob), name };
  const audio = kind === 'synth' ? el.qAudio : el.dAudio;
  (kind === 'synth' ? el.qResult : el.dResult).hidden = false;
  audio.src = results[kind].url;
  audio.play().catch(() => {});
}
function saveResult(kind) {
  const r = results[kind];
  if (!r) return;
  const a = document.createElement('a');
  a.href = r.url; a.download = r.name;
  document.body.append(a); a.click(); a.remove();
  toast(t('toast.saved', { name: r.name }));
}
el.qSave.onclick = () => saveResult('synth');
el.dSave.onclick = () => saveResult('design');
el.qAudio.addEventListener('play', () => { stopPreview(); el.dAudio.pause(); });
el.dAudio.addEventListener('play', () => { stopPreview(); el.qAudio.pause(); });

function encodeWav(pcm, sampleRate) {
  const buf = new ArrayBuffer(44 + pcm.length * 2);
  const dv = new DataView(buf);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) dv.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); dv.setUint32(4, 36 + pcm.length * 2, true); str(8, 'WAVE');
  str(12, 'fmt '); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
  dv.setUint32(24, sampleRate, true); dv.setUint32(28, sampleRate * 2, true); dv.setUint16(32, 2, true); dv.setUint16(34, 16, true);
  str(36, 'data'); dv.setUint32(40, pcm.length * 2, true);
  for (let i = 0; i < pcm.length; i++) {
    const s = Math.max(-1, Math.min(1, pcm[i]));
    dv.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Blob([buf], { type: 'audio/wav' });
}

/* ================= 음성 합성 ================= */
function renderCompose() {
  const v = current();
  el.selName.textContent = v ? nameOf(v) : '';
  el.qText.maxLength = maxChars;
  if (el.qText.value !== state.text) el.qText.value = state.text;
  el.qCount.textContent = t('q.chars', { n: state.text.length, max: maxChars });
  el.qExample.hidden = !!state.text.trim();
  setMakeButton(el.qMake, el.qMakeLabel, 'synth', '#i-play', 'q.make');
  let note = '';
  if (making?.kind === 'synth') note = making.step || (engine?.kind === 'server' && !engine.loaded.clone ? t('q.firstLoad') : t('q.stopHint'));
  else if (engineState === 'mobile') note = t('q.make.mobile');
  else if (engineState === 'lowmem') note = t('q.make.lowmem');
  else if (engineState === 'iso') note = t('q.make.iso');
  else if (engineState === 'off' || engineState === 'error') note = t('q.make.notReady');
  else if (engineState === 'checking' || engineState === 'loading') note = t(engineState === 'loading' ? 'q.eng.loading' : 'q.eng.checking');
  else if (!v || !isReady(v)) note = t('q.make.noVoice');
  else if (!state.text.trim()) note = t('q.make.noText');
  else if (engine?.kind === 'server') note = t('q.make.server');
  else if (engine?.kind === 'browser' && MOBILE) note = engine.cached ? t('q.make.browserMobile') : t('q.make.browserMobileFirst', { mb: engine.mb });
  else if (engine?.kind === 'browser') note = engine.cached ? t('q.make.browser') : t('q.make.browserFirst', { mb: engine.mb });
  el.qMakeNote.textContent = note;
  el.qMake.disabled = making ? making.kind !== 'synth' : engineState !== 'ready';
}
el.qText.addEventListener('input', () => {
  state.text = el.qText.value.slice(0, maxChars);
  renderCompose();
  persist();
});
el.qExample.onclick = () => { state.text = t(`q.example.${state.lang}`); renderCompose(); persist(); el.qText.focus(); };
el.qText.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.isComposing) { e.preventDefault(); if (!el.qMake.disabled) el.qMake.click(); }
});

el.qMake.onclick = async () => {
  if (making) { making.ctl.abort(); return; }
  const v = current();
  if (!v || !isReady(v)) { toast(t('q.make.noVoice'), true); return; }
  const text = state.text.trim();
  if (!text) { toast(t('q.make.noText'), true); el.qText.focus(); return; }
  const lang = state.lang;
  dbg.log(`make ${engine.kind} voice=${v.id} lang=${lang} chars=${text.length} cached=${!!engine.cached}`, true);
  // 브라우저 엔진을 처음 쓰면 모델을 받는다고 먼저 묻기(용량이 큼)
  if (engine.kind === 'browser' && !engine.inst && !engine.cached
    && !confirm(t(MOBILE ? 'q.br.confirmMobile' : 'q.br.confirm', { mb: engine.mb }))) return;
  const signal = startMaking('synth');
  try {
    let blob, secs;
    if (engine.kind === 'server' && v.my) {
      if (!engine.custom) throw new Error(t('q.my.srvOld'));
      ({ blob, secs } = await engine.synthRef({ wav: v.rec.wav, refText: v.rec.text, lang, text, signal }));
      engine.loaded.clone = true;
    } else if (engine.kind === 'server') {
      ({ blob, secs } = await engine.synth({ voice: v.id, lang, text, signal }));
      engine.loaded.clone = true;
    } else if (v.my) {
      store.set(CRASH_KEY, Date.now());
      const inst = await browserInstance(signal);
      making.step = t('q.br.prep');
      dbg.log(`voice source my ${v.id} ${v.rec.wav.byteLength}B ${v.rec.sec.toFixed(1)}s`);
      const { pcm, sampleRate } = await inst.synthesize({
        text, language: LANG_NAME[lang], refAudio: v.rec.wav, refText: v.rec.text, voiceKey: `my:${v.id}`, signal,
        onPart: (i, n) => { making.step = t('q.br.part', { i, n }); renderCompose(); },
      });
      blob = encodeWav(pcm, sampleRate); secs = pcm.length / sampleRate;
    } else {
      const ref = v.refs[lang];
      store.set(CRASH_KEY, Date.now());
      const inst = await browserInstance(signal);
      making.step = t('q.br.prep');
      // 보이스 팩(미리 계산한 목소리)이 있으면 그것을, 없으면 기준 녹음을 받음
      const refPack = ref.pack ? await (await fetch(voicesBase + ref.pack, { cache: 'no-cache' })).arrayBuffer() : null;
      const refAudio = refPack ? null : await (await fetch(voicesBase + ref.audio)).arrayBuffer();
      dbg.log(`voice source ${refPack ? `pack ${ref.pack} ${refPack.byteLength}B` : `wav ${ref.audio}`}`);
      const { pcm, sampleRate } = await inst.synthesize({
        text, language: LANG_NAME[lang], refAudio, refText: ref.text, refPack, voiceKey: `${voicesBase}${v.id}:${lang}`, signal,
        onPart: (i, n) => { making.step = t('q.br.part', { i, n }); renderCompose(); },
      });
      blob = encodeWav(pcm, sampleRate); secs = pcm.length / sampleRate;
    }
    showResult('synth', blob, `qwen3-${v.id}-${lang}-${stamp()}.wav`);
    toast(t('q.made', { s: secs.toFixed(1) }));
    dbg.log(`done ${secs.toFixed(2)}s audio, total ${elapsed()}s`, true);
  } catch (e) {
    dbg.log(`make failed: ${e?.name} ${e?.message || e}`, true);
    if (e?.message === 'engine not responding') toast(t('q.br.hung'), true);
    else if (e?.message === 'engine crashed') toast(t('q.br.crash'), true);
    else if (e?.name !== 'AbortError') toast(t('q.make.fail', { msg: e?.message || e }), true);
  } finally {
    try { localStorage.removeItem(CRASH_KEY); } catch (_) { /* 없음 */ }
    endMaking();
  }
};

/* ================= 보이스 디자인 ================= */
function renderChips() {
  el.dChips.textContent = '';
  for (const v of voices) {
    const ins = v.instruct?.[state.lang];
    if (!ins) continue;
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'q-chip';
    b.textContent = nameOf(v);
    b.title = ins;
    b.onclick = () => { state.instruct = ins; renderDesign(); persist(); el.dInstruct.focus(); };
    el.dChips.append(b);
  }
}
function renderDesign() {
  if (el.dInstruct.value !== state.instruct) el.dInstruct.value = state.instruct;
  const dt = state.dText || t(`q.example.${state.lang}`);
  if (el.dText.value !== dt) el.dText.value = dt;
  const server = engine?.kind === 'server';
  setMakeButton(el.dMake, el.dMakeLabel, 'design', '#i-wand', 'q.d.make');
  el.dMake.disabled = making ? making.kind !== 'design' : !server;
  if (making?.kind === 'design') el.dMakeNote.textContent = !engine.loaded.design ? t('q.firstLoad') : t('q.stopHint');
  else el.dMakeNote.textContent = server ? t('q.d.server') : (MOBILE ? t('q.d.mobile') : t('q.d.notReady'));
}
el.dInstruct.addEventListener('input', () => { state.instruct = el.dInstruct.value; persist(); });
el.dText.addEventListener('input', () => { state.dText = el.dText.value; persist(); });
el.dMake.onclick = async () => {
  if (making) { making.ctl.abort(); return; }
  const instruct = state.instruct.trim();
  const text = (state.dText || t(`q.example.${state.lang}`)).trim();
  if (!instruct) { toast(t('q.d.noInstruct'), true); el.dInstruct.focus(); return; }
  const lang = state.lang;
  const signal = startMaking('design');
  try {
    const { blob, secs } = await engine.design({ instruct, lang, text, signal });
    engine.loaded.design = true;
    showResult('design', blob, `qwen3-design-${lang}-${stamp()}.wav`);
    toast(t('q.made', { s: secs.toFixed(1) }));
  } catch (e) {
    if (e?.name !== 'AbortError') toast(t('q.make.fail', { msg: e?.message || e }), true);
  } finally {
    endMaking();
  }
};

/* ================= GPU 서버 ================= */
function normUrl(u) {
  u = (u || '').trim().replace(/\/+$/, '');
  if (u && !/^https?:\/\//i.test(u)) u = `http://${u}`;
  return u;
}
// https 사이트에서 http 주소는 localhost·127.0.0.1 만 연결됨(혼합 콘텐츠 차단 예외)
const blockedByMixed = (u) => location.protocol === 'https:' && /^http:\/\//i.test(u)
  && !/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(u);

async function readError(r) {
  try { const j = await r.json(); return j.detail || `HTTP ${r.status}`; } catch (_) { return `HTTP ${r.status}`; }
}
function serverEngine(url, health) {
  const post = async (path, body, signal) => {
    const r = await fetch(url + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal,
    });
    if (!r.ok) throw new Error(await readError(r));
    const blob = await r.blob();
    return { blob, secs: Number(r.headers.get('X-Duration')) || 0 };
  };
  const b64 = (buf) => {
    const u8 = new Uint8Array(buf);
    let s = '';
    for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
    return btoa(s);
  };
  return {
    kind: 'server', url, device: health.device, loaded: { ...health.loaded }, custom: !!health.custom,
    synth: ({ voice, lang, text, signal }) => post('/synth', { voice, lang, text }, signal),
    synthRef: ({ wav, refText, lang, text, signal }) => post('/synth_ref', { audio: b64(wav), ref_text: refText, lang, text }, signal),
    design: ({ instruct, lang, text, signal }) => post('/design', { instruct, lang, text, seed: Math.floor(Math.random() * 1e6) }, signal),
  };
}

let srvBusy = false;
async function connectServer(url, quiet = false) {
  url = normUrl(url);
  if (!url) return false;
  if (blockedByMixed(url)) { if (!quiet) srvMsg(t('q.srv.mixed'), 'error'); return false; }
  srvBusy = true; renderServer(); srvMsg(t('q.srv.connecting'));
  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 4000);
    const r = await fetch(`${url}/health`, { signal: ctl.signal, cache: 'no-store' });
    clearTimeout(timer);
    const h = await r.json();
    if (!r.ok || !h.ok || h.name !== 'qwen3-tts-server') throw new Error('not a qwen3 server');
    engine = serverEngine(url, h);
    engineState = 'ready';
    maxChars = Math.min(2000, h.max_chars || 600);
    store.set(SERVER_KEY, { url, auto: true });
    await loadVoices(`${url}/voices/`);
    srvMsg(t('q.srv.ok', { device: h.device, n: voices.length }), 'ok');
    return true;
  } catch (e) {
    console.warn('[qwen] 서버 연결 실패', e);
    if (!quiet) srvMsg(t('q.srv.fail'), 'error'); else srvMsg('');
    return false;
  } finally {
    srvBusy = false; renderAll();
  }
}
async function disconnectServer() {
  store.set(SERVER_KEY, { url: el.srvUrl.value, auto: false });
  engine = null; maxChars = 300; engineState = 'checking';
  srvMsg('');
  await loadVoices(SITE_VOICES);
  await probeBrowserEngine();
  renderAll();
}
function srvMsg(msg, st = '') { el.srvMsg.textContent = msg; el.srvMsg.dataset.state = st; }
function renderServer() {
  el.srvCard.hidden = MOBILE;
  const on = engine?.kind === 'server';
  el.srvBtn.textContent = t(on ? 'q.srv.disconnect' : 'q.srv.connect');
  el.srvBtn.classList.toggle('primary', !on);
  el.srvBtn.disabled = srvBusy;
  el.srvUrl.disabled = on || srvBusy;
  el.srvCard.classList.toggle('on', on);
}
el.srvBtn.onclick = () => (engine?.kind === 'server' ? disconnectServer() : connectServer(el.srvUrl.value));
el.srvUrl.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); el.srvBtn.click(); } });

/* ================= 엔진 상태 ================= */
function setEngine(st, msg) { el.engine.dataset.state = st; el.engine.textContent = msg; }
let lastEngineMsg = '';
function renderEngine() {
  const [st, msg] = engine?.kind === 'server' && engineState === 'ready'
    ? ['ok', t('q.eng.server', { device: engine.device })]
    : engine?.kind === 'browser' && engineState === 'ready'
      ? (MOBILE ? ['ok', t(engine.cached ? 'q.eng.browserExp' : 'q.eng.browserExpNew')] : ['ok', t(engine.cached ? 'q.eng.browser' : 'q.eng.browserNew')])
      : {
      checking: ['load', t('q.eng.checking')], loading: ['load', t('q.eng.loading')], ready: ['ok', t('q.eng.ready')],
      mobile: ['off', t('q.eng.mobile')], lowmem: ['off', t('q.eng.lowmem')], off: ['off', t('q.eng.notReady')], error: ['off', t('q.eng.notReady')], iso: ['off', t('q.eng.iso')],
    }[engineState];
  if (!making) setEngine(st, msg);
  if (msg !== lastEngineMsg) { lastEngineMsg = msg; dbg.log(`engine: ${engineState} · ${msg}`); }
  renderCompose();
}
async function probeBrowserEngine() {
  if (MOBILE && !MOBILE_EXP) { engineState = 'mobile'; return; }
  if (MOBILE && LOW_MEM) { engineState = 'lowmem'; return; }
  if (browserEngine) { engine = browserEngine; engineState = 'ready'; return; }
  let manifest = null;
  try {
    const r = await fetch(`${ENGINE_URL}manifest.json`, { cache: 'no-cache' });
    if (r.ok) manifest = await r.json();
  } catch (_) { /* 없음 */ }
  if (!manifest?.entry) { engineState = 'off'; return; }
  // WASM 멀티스레드는 교차 출처 격리가 켜져야 됨(coi-sw.js 가 처음 한 번 새로고침으로 켬)
  if (!window.crossOriginIsolated || typeof SharedArrayBuffer === 'undefined') { dbg.log(`not cross-origin isolated (sw controller ${!!navigator.serviceWorker?.controller})`); engineState = 'iso'; return; }
  try {
    const base = new URL(ENGINE_URL, location.href).href;
    const mod = await import(new URL(manifest.entry, base).href);
    // 모델: PC 는 q8(4비트보다 목소리가 덜 흔들림: 음높이가 기준에 더 가깝고 다른 성별로 튀지 않음. 브라우저 메모리 최대 약 3.3GB)
    // 휴대폰과 RAM 8GB 미만 PC 는 q4(최대 약 2.6GB). deviceMemory 는 크롬 계열만 알려 주며 8 이 최댓값
    const small = MOBILE || (typeof navigator.deviceMemory === 'number' && navigator.deviceMemory < 8);
    const model = (small ? manifest.model : manifest.modelPc || manifest.model) || 'q4';
    dbg.log(`browser model ${model}`);
    // 실험: 주소에 ?gpu=1 을 붙이면 그래픽카드(WebGPU)로 계산하는 엔진을 씀. JSPI(WebAssembly.Suspending)와 WebGPU 가 있어야 함
    // GPU 가 shader-f16 을 지원하지 않으면 엔진이 알아서 CPU 로 계산함(기록의 qwen3_tts: backend= 줄로 확인)
    const jspi = typeof WebAssembly.Suspending === 'function';
    const gpu = /[?&]gpu=1\b/.test(location.search) && jspi && !!navigator.gpu;
    if (/[?&]gpu=1\b/.test(location.search)) dbg.log(`gpu engine ${gpu ? 'on' : 'off'} (jspi ${jspi} · webgpu ${!!navigator.gpu})`, true);
    browserEngine = {
      kind: 'browser', mod, base, model, gpu, inst: null,
      cached: await mod.isCached(model),
      mb: Math.round((mod.MODELS[model].bytes + mod.MODELS.codec.bytes) / 1e6),
    };
    engine = browserEngine;
    engineState = 'ready';
  } catch (e) {
    console.warn('[qwen] 브라우저 엔진을 불러오지 못함', e);
    dbg.log(`probe failed: ${e?.message || e}`, true);
    engine = null; engineState = 'error';
  }
}
// 브라우저 엔진을 처음 쓸 때 만들고 모델을 받음(진행률은 만들기 버튼 옆에 표시)
let lastProg = { key: '', got: 0 };
async function browserInstance(signal) {
  const be = browserEngine;
  if (be.inst?.dead) { be.inst.dispose(); be.inst = null; } // 버린 엔진은 새로 만듦(멈춘 워커는 엔진 안에서 다시 띄움)
  if (!be.inst) {
    be.inst = await be.mod.createQwen3({
      base: be.base, model: be.model, gpu: be.gpu,
      onLog: (msg) => dbg.log(msg),
      onProgress: (p) => {
        const mb = (n) => Math.round(n / 1e6);
        // 기록: 단계가 바뀔 때와 50MB 마다
        const key = `${p.label}:${p.cached}`;
        if (key !== lastProg.key || p.got - lastProg.got >= 50e6 || (p.total && p.got === p.total)) {
          dbg.log(`progress ${p.label} ${mb(p.got)}/${mb(p.total)}MB cached=${p.cached ?? '-'}`, p.label === 'open');
          lastProg = { key, got: p.got };
        }
        if (!making) return;
        making.step = p.label === 'open' ? t('q.br.open')
          : t(p.cached ? 'q.br.read' : 'q.br.dl', { what: t(p.label === 'codec' ? 'q.br.codec' : 'q.br.model'), got: mb(p.got), total: mb(p.total) });
        renderCompose();
      },
    });
  }
  try {
    const t0 = performance.now();
    await be.inst.load();
    dbg.log(`engine loaded ${Math.round(performance.now() - t0)}ms`, true);
  } catch (e) {
    dbg.log(`engine load failed: ${e?.message || e}`, true);
    be.inst.dispose(); be.inst = null;
    throw e;
  }
  if (signal.aborted) throw new DOMException('aborted', 'AbortError');
  be.cached = true;
  // 예전에 받아 둔 다른 모델(예: PC 의 q4)은 지움. 지금 모델을 다 받고 연 뒤에만
  if (be.mod.dropOtherModels) be.mod.dropOtherModels(be.model).then((n) => { if (n) dbg.log(`dropped ${n} old model file(s)`, true); });
  return be.inst;
}

/* ================= 전체 그리기 ================= */
function renderAll() {
  applyDom();
  applyTheme(store.get(THEME_KEY, 'auto'));
  setTab(state.tab);
  setLang(state.lang);
  renderServer();
  renderEngine();
}

window.addEventListener('hashchange', () => {
  const h = location.hash.slice(1);
  if (h === 'synth' || h === 'design') setTab(h);
});

el.srvUrl.value = srvSaved.url || DEFAULT_SERVER;
renderAll();
// 사용자가 직접 닫거나 다른 페이지로 가면 표시를 지움(강제로 꺼질 때는 이 이벤트가 오지 않음)
window.addEventListener('pagehide', () => { try { localStorage.removeItem(CRASH_KEY); } catch (_) { /* 없음 */ } });
// 지난번에 엔진을 쓰다 탭이 닫혔으면(메모리 부족일 가능성이 큼) 알려 줌
if (store.get(CRASH_KEY, 0)) {
  try { localStorage.removeItem(CRASH_KEY); } catch (_) { /* 없음 */ }
  setTimeout(() => toast(t(MOBILE ? 'q.br.crashedMobile' : 'q.br.crashed'), true), 800);
}
await loadMyVoices();
await loadVoices(SITE_VOICES);
renderAll();
// 전에 연결했던 서버가 있으면 조용히 다시 연결해 봄(안 되면 사이트 프리셋 + 브라우저 엔진)
if (MOBILE || !(srvSaved.auto && await connectServer(srvSaved.url, true))) {
  await probeBrowserEngine();
  renderAll();
}
