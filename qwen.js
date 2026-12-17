// Qwen3 화면: 프리셋 목소리 고르기·미리 듣기 → 글 읽히기(0.6B), 보이스 디자인(1.7B, 시험 중)
// 목소리 목록: qwen/voices/index.json (tools/qwen3/make_presets.py finalize 가 만드는 파일)
// 합성 엔진: qwen/engine/manifest.json 이 있으면 그 entry 모듈을 불러 씀. 없으면 "연결 전"으로 두고 미리 듣기만 함.
//   엔진 모듈 약속: export async function createQwen3({ base, onStatus }) →
//     { load(), synthesize({ text, language, refAudio, refText, signal }) → { pcm: Float32Array, sampleRate } }
import { t, setUiLang, uiLang, applyDom } from './i18n.js';
import { isMobileDevice } from './tts-client.js';

const VOICES_URL = 'qwen/voices/';
const ENGINE_URL = 'qwen/engine/';
const MAX_CHARS = 300;
const UI_KEY = 'tts-studio:ui';
const THEME_KEY = 'tts-studio:theme';
const STATE_KEY = 'tts-studio:qwen';
const LANG_NAME = { ko: 'Korean', en: 'English' };
const MOBILE = isMobileDevice();

const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch (_) { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (_) { /* 공간 없음 */ } },
};
const $ = (id) => document.getElementById(id);
const root = document.documentElement;
const el = Object.fromEntries(['engine', 'uiBtn', 'themeBtn', 'tabSynth', 'tabDesign', 'panelSynth', 'panelDesign', 'enNote',
  'pendingNote', 'voiceGrid', 'selName', 'qText', 'qCount', 'qExample', 'qMake', 'qMakeLabel', 'qMakeNote', 'qResult', 'qAudio',
  'qSave', 'dInstruct', 'dChips', 'dText', 'dMake', 'toast'].map((id) => [id, $(id)]));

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
let voices = [];
let engine = null;          // 붙은 엔진 객체
let engineState = 'checking'; // checking | off | mobile | loading | ready | error
let making = null;          // 만드는 중인 AbortController
let resultWav = null;       // 마지막 결과 { blob, url, name }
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

async function loadVoices() {
  try {
    const r = await fetch(`${VOICES_URL}index.json`, { cache: 'no-cache' });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const data = await r.json();
    voices = Array.isArray(data.voices) ? data.voices : [];
  } catch (e) {
    console.warn('[qwen] 목소리 목록을 받지 못함', e);
    voices = [];
  }
  if (!voices.some((v) => v.id === state.voice)) state.voice = (voices.find(isReady) || voices[0])?.id || '';
}

// 미리 듣기: 한 번에 하나. 같은 카드를 다시 누르면 멈춤
const previewAudio = new Audio();
let previewing = '';
previewAudio.onended = previewAudio.onpause = () => { if (previewAudio.ended || previewAudio.paused) { previewing = ''; markPreview(); } };
previewAudio.onerror = () => { if (previewing) { previewing = ''; markPreview(); toast(t('q.previewFail'), true); } };
function stopPreview() { if (previewing) { previewing = ''; previewAudio.pause(); markPreview(); } }
function playPreview(v) {
  if (previewing === v.id) { stopPreview(); return; }
  el.qAudio.pause();
  previewing = v.id;
  previewAudio.src = VOICES_URL + v.previews[state.lang];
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
  voices.forEach((v) => {
    const [cat, detail] = nameOf(v).split(/\s*[·,]\s*/);
    const ready = isReady(v);
    const card = document.createElement('div');
    card.className = 'q-voice';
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
    card.append(pv, txt);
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

/* ================= 글 쓰기 · 만들기 ================= */
function renderCompose() {
  const v = current();
  el.selName.textContent = v ? nameOf(v) : '';
  if (el.qText.value !== state.text) el.qText.value = state.text;
  el.qCount.textContent = t('q.chars', { n: state.text.length, max: MAX_CHARS });
  el.qExample.hidden = !!state.text.trim();
  el.qMakeLabel.textContent = making ? t('q.making') : t('q.make');
  el.qMake.classList.toggle('preparing', !!making);
  el.qMake.querySelector('use').setAttribute('href', making ? '#i-spinner' : '#i-play');
  let note = '';
  if (engineState === 'mobile') note = t('q.make.mobile');
  else if (engineState === 'off' || engineState === 'error') note = t('q.make.notReady');
  else if (engineState === 'checking' || engineState === 'loading') note = t(engineState === 'loading' ? 'q.eng.loading' : 'q.eng.checking');
  else if (!v || !isReady(v)) note = t('q.make.noVoice');
  else if (!state.text.trim()) note = t('q.make.noText');
  el.qMakeNote.textContent = note;
  el.qMake.disabled = !making && engineState !== 'ready';
}
el.qText.addEventListener('input', () => {
  state.text = el.qText.value.slice(0, MAX_CHARS);
  el.qCount.textContent = t('q.chars', { n: state.text.length, max: MAX_CHARS });
  el.qExample.hidden = !!state.text.trim();
  if (engineState === 'ready') renderCompose();
  persist();
});
el.qExample.onclick = () => { state.text = t(`q.example.${state.lang}`); renderCompose(); persist(); el.qText.focus(); };
el.qText.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.isComposing) { e.preventDefault(); if (!el.qMake.disabled) el.qMake.click(); }
});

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
const stamp = () => new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '').replace(/^(\d{8})/, '$1-');

el.qMake.onclick = async () => {
  if (making) { making.abort(); return; }
  const v = current();
  if (!v || !isReady(v)) { toast(t('q.make.noVoice'), true); return; }
  const text = state.text.trim();
  if (!text) { toast(t('q.make.noText'), true); el.qText.focus(); return; }
  stopPreview();
  making = new AbortController();
  renderCompose();
  setEngine('busy', t('q.making'));
  try {
    const ref = v.refs[state.lang];
    const refAudio = await (await fetch(VOICES_URL + ref.audio)).arrayBuffer();
    const { pcm, sampleRate } = await engine.synthesize({
      text, language: LANG_NAME[state.lang], refAudio, refText: ref.text, signal: making.signal,
    });
    if (resultWav) URL.revokeObjectURL(resultWav.url);
    const blob = encodeWav(pcm, sampleRate);
    resultWav = { blob, url: URL.createObjectURL(blob), name: `qwen3-${v.id}-${state.lang}-${stamp()}.wav` };
    el.qAudio.src = resultWav.url;
    el.qResult.hidden = false;
    el.qAudio.play().catch(() => {});
    toast(t('q.made', { s: (pcm.length / sampleRate).toFixed(1) }));
  } catch (e) {
    if (e?.name !== 'AbortError') toast(t('q.make.fail', { msg: e?.message || e }), true);
  } finally {
    making = null;
    setEngine('ok', t('q.eng.ready'));
    renderCompose();
  }
};
el.qSave.onclick = () => {
  if (!resultWav) return;
  const a = document.createElement('a');
  a.href = resultWav.url; a.download = resultWav.name;
  document.body.append(a); a.click(); a.remove();
  toast(t('toast.saved', { name: resultWav.name }));
};
el.qAudio.addEventListener('play', stopPreview);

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
}
el.dInstruct.addEventListener('input', () => { state.instruct = el.dInstruct.value; persist(); });
el.dText.addEventListener('input', () => { state.dText = el.dText.value; persist(); });

/* ================= 엔진 ================= */
function setEngine(st, msg) { el.engine.dataset.state = st; el.engine.textContent = msg; }
function engineMsg() {
  return {
    checking: ['load', t('q.eng.checking')], loading: ['load', t('q.eng.loading')], ready: ['ok', t('q.eng.ready')],
    mobile: ['off', t('q.eng.mobile')], off: ['off', t('q.eng.notReady')], error: ['off', t('q.eng.notReady')],
  }[engineState];
}
async function probeEngine() {
  if (MOBILE) { engineState = 'mobile'; return; }
  let manifest = null;
  try {
    const r = await fetch(`${ENGINE_URL}manifest.json`, { cache: 'no-cache' });
    if (r.ok) manifest = await r.json();
  } catch (_) { /* 없음 */ }
  if (!manifest?.entry) { engineState = 'off'; return; }
  engineState = 'loading'; renderEngine();
  try {
    const mod = await import(new URL(manifest.entry, new URL(ENGINE_URL, location.href)).href);
    engine = await mod.createQwen3({ base: new URL(ENGINE_URL, location.href).href, onStatus: (m) => setEngine('load', m) });
    await engine.load();
    engineState = 'ready';
  } catch (e) {
    console.warn('[qwen] 엔진을 불러오지 못함', e);
    engine = null; engineState = 'error';
  }
}
function renderEngine() { const [st, msg] = engineMsg(); setEngine(st, msg); renderCompose(); }

/* ================= 전체 그리기 ================= */
function renderAll() {
  applyDom();
  applyTheme(store.get(THEME_KEY, 'auto'));
  setTab(state.tab);
  setLang(state.lang);
  renderEngine();
}

window.addEventListener('hashchange', () => {
  const h = location.hash.slice(1);
  if (h === 'synth' || h === 'design') setTab(h);
});

renderAll();
await loadVoices();
renderAll();
await probeEngine();
renderEngine();
