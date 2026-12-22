// Qwen3 화면: 프리셋 목소리 고르기·미리 듣기 → 글 읽히기(0.6B), 보이스 디자인(1.7B)
// 엔진(먼저 되는 것을 씀)
//   1) GPU 서버: tools/qwen3/server.py (FastAPI). 서버 주소를 넣고 연결하면 서버의 프리셋 목록·미리 듣기·합성·디자인을 씀
//      https 사이트에서는 http://localhost(SSH 터널)만 연결 가능(혼합 콘텐츠 차단 예외)
//   2) 브라우저 엔진(PC, Android 휴대폰은 실험): qwen/engine/ (CrispASR WASM + Qwen3-TTS 0.6B GGUF). 모델은 처음 만들 때 한 번 받아 기기에 보관.
//      manifest.json 의 entry 모듈 약속: createQwen3({ base, model, onProgress }) →
//        { load(), synthesize({ text, language, refAudio, refText, voiceKey, signal, onStart, onPart, onPartDone }) → { pcm, sampleRate } }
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
// 이 화면을 서버(server.py --site)가 직접 띄웠으면 그 서버에 바로 붙음
const OWN_SERVER = location.protocol === 'http:' && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname) ? location.origin : '';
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
  'qSave', 'qProg', 'qPartsBox', 'qParts', 'dInstruct', 'dChips', 'dText', 'dMake', 'dMakeLabel', 'dMakeNote', 'dResult', 'dAudio', 'dSave',
  'srvCard', 'srvSum', 'srvUrl', 'srvBtn', 'srvMsg', 'toast', 'myAdd'].map((id) => [id, $(id)]));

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
let making = null;            // { ctl, kind: 'synth' | 'design', t0, step, dl?, job? } (dl: 모델 받기 진행, job: 문장별 진행)
let take = null;              // 브라우저 엔진 결과 { v, lang, parts: [{ text, pcm, url, tries }], now } (문장별 듣기·다시 만들기)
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
  if (tab === 'design' && engine?.kind !== 'server') el.srvCard.open = true; // 보이스 디자인은 서버가 있어야 됨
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
function stopPreview() { stopPart(); if (previewing) { previewing = ''; previewAudio.pause(); markPreview(); } }
function playPreview(v) {
  if (previewing === v.id) { stopPreview(); return; }
  stopPart(); el.qAudio.pause(); el.dAudio.pause();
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
  // 좁은 화면에서 '목소리 바꾸기'로 내려왔으면 고른 뒤 글 쓰는 곳으로 되돌아감
  if (jumped && !focus) { jumped = false; el.qMake.closest('.q-card').scrollIntoView({ behavior: smooth(), block: 'start' }); }
}
let jumped = false;
const smooth = () => (matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth');
el.selName.onclick = () => {
  const c = el.voiceGrid.querySelector('.q-voice[aria-checked="true"]');
  if (!c) return;
  jumped = matchMedia('(max-width: 899px)').matches;
  c.scrollIntoView({ behavior: smooth(), block: 'center' });
  c.focus({ preventScroll: true });
};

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
    pv.onclick = (e) => { e.stopPropagation(); const j = jumped; jumped = false; selectVoice(v.id); jumped = j; playPreview(v); }; // 미리 듣기로는 되돌아가지 않음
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
  document.title = pageTitle;
  renderEngine(); renderDesign(); renderParts();
}
const pageTitle = document.title;
const fmtSize = (bytes) => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(2)}GB` : `${Math.round(bytes / 1e6)}MB`);
const fmtTime = (sec) => {
  const s = Math.max(5, Math.ceil(sec / 5) * 5); // 어림값이라 5초 단위로
  return s < 60 ? t('q.sec', { s }) : t('q.min', { m: Math.floor(s / 60), s: s % 60 });
};
// 이 기기의 합성 속도(글자당 초). 문장을 하나 만들 때마다 고쳐서 남은 시간을 어림함. 짧은 문장도 기본 시간이 있어 8글자를 더해 셈
const RATE_KEY = 'tts-studio:qwen-rate';
const weight = (text) => [...text].length + 8;
const rateOf = () => store.get(RATE_KEY, {})[engine?.model] || 0;
function learnRate(text, ms) {
  const now = ms / 1000 / weight(text), old = rateOf();
  store.set(RATE_KEY, { ...store.get(RATE_KEY, {}), [engine.model]: old ? old * 0.6 + now * 0.4 : now });
}
// 지금 진행 상황 → { pct: 0~100 또는 null(모름), left: 남은 초 또는 0(모름) }
function progress() {
  const { dl, job } = making;
  if (job) {
    const rate = rateOf(), all = job.parts.reduce((n, x) => n + weight(x), 0);
    const w = weight(job.parts[job.i] || '');
    const cur = Math.min(0.95, (performance.now() - job.t0) / 1000 / ((rate || 0.9) * w));
    const done = job.parts.slice(0, job.i).reduce((n, x) => n + weight(x), 0) + cur * w;
    return { pct: (done / all) * 100, left: rate ? rate * (all - done) : 0 };
  }
  if (dl) {
    const sec = (performance.now() - dl.t0) / 1000, got = dl.got - dl.from;
    return { pct: (dl.got / dl.total) * 100, left: !dl.cached && sec > 3 && got > 0 ? ((dl.total - dl.got) * sec) / got : 0 };
  }
  return { pct: null, left: 0 };
}
function renderProgress() {
  const on = making?.kind === 'synth' && engine?.kind === 'browser';
  el.qProg.hidden = !on;
  if (!on) return '';
  const { pct, left } = progress();
  el.qProg.classList.toggle('wait', pct === null);
  el.qProg.firstElementChild.style.width = pct === null ? '' : `${pct.toFixed(1)}%`;
  if (pct === null) el.qProg.removeAttribute('aria-valuenow'); else el.qProg.setAttribute('aria-valuenow', Math.round(pct));
  document.title = pct === null ? pageTitle : `${Math.round(pct)}% · ${pageTitle}`;
  return left ? t('q.left', { t: fmtTime(left) }) : '';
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
function showResult(kind, blob, name, play = true) {
  const r = results[kind];
  if (r) URL.revokeObjectURL(r.url);
  results[kind] = { url: URL.createObjectURL(blob), name };
  const audio = kind === 'synth' ? el.qAudio : el.dAudio;
  (kind === 'synth' ? el.qResult : el.dResult).hidden = false;
  audio.src = results[kind].url;
  if (play) audio.play().catch(() => {});
}
/* 문장별 결과: 먼저 된 문장부터 듣고, 마음에 안 드는 문장만 다른 시드로 다시 만듦 */
const partAudio = new Audio();
let partOn = -1;
partAudio.onended = partAudio.onpause = () => { if (partAudio.ended || partAudio.paused) { partOn = -1; markPart(); } };
function stopPart() { if (partOn >= 0) { partOn = -1; partAudio.pause(); markPart(); } }
function playPart(i) {
  if (partOn === i) { stopPart(); return; }
  stopPreview(); el.qAudio.pause(); el.dAudio.pause();
  partOn = i; partAudio.src = take.parts[i].url;
  partAudio.play().catch(() => { partOn = -1; markPart(); });
  markPart();
}
function markPart() {
  for (const b of el.qParts.querySelectorAll('.q-part-play')) {
    const on = +b.dataset.i === partOn;
    b.classList.toggle('on', on);
    b.querySelector('use').setAttribute('href', on ? '#i-stop' : '#i-play');
  }
}
function setPart(i, pcm) {
  const p = take.parts[i];
  if (p.url) URL.revokeObjectURL(p.url);
  p.pcm = pcm; p.url = URL.createObjectURL(encodeWav(pcm, 24000));
}
function dropTake(tk) { for (const p of tk?.parts || []) if (p.url) URL.revokeObjectURL(p.url); }
function renderParts() {
  el.qPartsBox.hidden = !take?.parts.length;
  el.qParts.textContent = '';
  if (el.qPartsBox.hidden) return;
  const btn = (cls, icon, label, i, fn) => {
    const b = document.createElement('button');
    b.type = 'button'; b.className = cls; b.dataset.i = i; b.title = label; b.setAttribute('aria-label', label);
    b.innerHTML = `<svg class="ic"><use href="#${icon}"/></svg>`;
    b.onclick = fn;
    return b;
  };
  take.parts.forEach((p, i) => {
    const li = document.createElement('li');
    const now = !!making && take.now === i;
    li.className = now ? 'now' : p.pcm ? 'done' : '';
    const play = btn('q-part-play', 'i-play', t('q.part.play', { i: i + 1 }), i, () => playPart(i));
    play.disabled = !p.pcm || now;
    const txt = document.createElement('span'); txt.className = 'q-part-txt'; txt.textContent = p.text;
    const st = document.createElement('span'); st.className = 'q-part-st';
    st.textContent = now ? t('q.part.now') : p.pcm ? t('q.sec', { s: (p.pcm.length / 24000).toFixed(1) }) : t('q.part.wait');
    const redo = btn('q-part-redo', 'i-redo', t('q.part.redo', { i: i + 1 }), i, () => redoPart(i));
    redo.disabled = !!making || !p.pcm || engine?.kind !== 'browser';
    li.append(play, txt, st, redo);
    el.qParts.append(li);
  });
  markPart();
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
  const left = renderProgress();
  if (making?.kind === 'synth' && making.ctl.signal.aborted) note = t('q.stopping');
  else if (making?.kind === 'synth') note = [making.step, left].filter(Boolean).join(' · ') || (engine?.kind === 'server' && !engine.loaded.clone ? t('q.firstLoad') : t('q.stopHint'));
  else if (engineState === 'mobile') note = t('q.make.mobile');
  else if (engineState === 'lowmem') note = t('q.make.lowmem');
  else if (engineState === 'iso') note = t('q.make.iso');
  else if (engineState === 'off' || engineState === 'error') note = t('q.make.notReady');
  else if (engineState === 'checking' || engineState === 'loading') note = t(engineState === 'loading' ? 'q.eng.loading' : 'q.eng.checking');
  else if (!v || !isReady(v)) note = t('q.make.noVoice');
  else if (!state.text.trim()) note = t('q.make.noText');
  else if (engine?.kind === 'server') note = t('q.make.server');
  else if (engine?.kind === 'browser' && MOBILE) note = engine.cached ? t('q.make.browserMobile') : t('q.make.browserMobileFirst', { size: fmtSize(engine.need) });
  else if (engine?.kind === 'browser') {
    const r = rateOf();
    note = !engine.cached ? t(engine.old ? 'q.make.browserNew' : 'q.make.browserFirst', { size: fmtSize(engine.need) })
      : (r ? `${t('q.est', { t: fmtTime(engine.mod.splitText(state.text).reduce((n, x) => n + weight(x), 0) * r + (engine.inst ? 0 : 15)) })} · ` : '') + t('q.make.browser');
  }
  el.qMakeNote.textContent = note;
  el.qMake.disabled = making ? making.kind !== 'synth' || making.ctl.signal.aborted : engineState !== 'ready';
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

// 멈추기: 모델을 받거나 여는 중이면 바로 끄고, 만드는 중이면 그 문장까지만 끝냄(엔진을 다시 여는 것보다 빠름)
function stopMaking() {
  making.ctl.abort();
  if (engine?.kind === 'browser' && !making.job && engine.inst && !engine.inst.ready) { engine.inst.dispose(); engine.inst = null; }
  renderCompose();
}
// 브라우저 엔진으로 합성(처음 만들기와 문장 다시 만들기가 함께 씀)
async function browserSynth(v, lang, text, signal, opts) {
  store.set(CRASH_KEY, Date.now());
  const inst = await browserInstance(signal);
  making.dl = null; making.step = t('q.br.prep'); renderCompose();
  let src;
  if (v.my) {
    src = { refAudio: v.rec.wav, refText: v.rec.text, voiceKey: `my:${v.id}` };
    dbg.log(`voice source my ${v.id} ${v.rec.wav.byteLength}B ${v.rec.sec.toFixed(1)}s`);
  } else {
    const ref = v.refs[lang];
    // 보이스 팩(미리 계산한 목소리)이 있으면 그것을, 없으면 기준 녹음을 받음
    const refPack = ref.pack ? await (await fetch(voicesBase + ref.pack, { cache: 'no-cache' })).arrayBuffer() : null;
    const refAudio = refPack ? null : await (await fetch(voicesBase + ref.audio)).arrayBuffer();
    src = { refAudio, refText: ref.text, refPack, voiceKey: `${voicesBase}${v.id}:${lang}` };
    dbg.log(`voice source ${refPack ? `pack ${ref.pack} ${refPack.byteLength}B` : `wav ${ref.audio}`}`);
  }
  return inst.synthesize({ text, language: LANG_NAME[lang], ...src, signal, ...opts });
}
const donePcm = () => take.parts.filter((p) => p.pcm).map((p) => p.pcm);
function showTake(play) {
  const pcm = engine.mod.joinParts(donePcm());
  showResult('synth', encodeWav(pcm, 24000), `qwen3-${take.v.id}-${take.lang}-${stamp()}.wav`, play);
  return pcm.length / 24000;
}
function makeFailed(e, signal) {
  if (signal.aborted) return;
  dbg.log(`make failed: ${e?.name} ${e?.message || e}`, true);
  if (e?.message === 'engine not responding') toast(t('q.br.hung'), true);
  else if (e?.message === 'engine crashed') toast(t('q.br.crash'), true);
  else if (e?.name !== 'AbortError') toast(t('q.make.fail', { msg: e?.message || e }), true);
}
// 문장 하나만 다른 시드로 다시 만들어 끼워 넣음
async function redoPart(i) {
  if (making || !take?.parts[i]?.pcm || engine?.kind !== 'browser') return;
  const p = take.parts[i];
  p.tries++;
  const seeds = [1, 2, 3].map((k) => k * 1000 + p.tries * 17);
  dbg.log(`redo part ${i + 1}/${take.parts.length} seeds ${seeds}`, true);
  const signal = startMaking('synth');
  try {
    await browserSynth(take.v, take.lang, p.text, signal, {
      whole: true, seeds,
      onPart: () => {
        if (!making.job) making.job = { parts: [p.text], i: 0, t0: performance.now() };
        take.now = i; making.step = t('q.br.part', { i: i + 1, n: take.parts.length }); renderCompose(); renderParts();
      },
      onPartDone: (_, __, pcm, ms) => { learnRate(p.text, ms); setPart(i, pcm); },
    });
    showTake(false);
    toast(t('q.part.redone', { i: i + 1 }));
    playPart(i);
  } catch (e) {
    makeFailed(e, signal);
  } finally {
    try { localStorage.removeItem(CRASH_KEY); } catch (_) { /* 없음 */ }
    take.now = -1;
    endMaking();
  }
}

el.qMake.onclick = async () => {
  if (making) { stopMaking(); return; }
  const v = current();
  if (!v || !isReady(v)) { toast(t('q.make.noVoice'), true); return; }
  const text = state.text.trim();
  if (!text) { toast(t('q.make.noText'), true); el.qText.focus(); return; }
  const lang = state.lang;
  dbg.log(`make ${engine.kind} voice=${v.id} lang=${lang} chars=${text.length} cached=${!!engine.cached}`, true);
  // 브라우저 엔진을 처음 쓰면 모델을 받는다고 먼저 묻기(용량이 큼)
  if (engine.kind === 'browser' && !engine.inst && !engine.cached
    && !confirm(t(MOBILE ? 'q.br.confirmMobile' : engine.old ? 'q.br.confirmNew' : 'q.br.confirm', { size: fmtSize(engine.need) }))) return;
  const signal = startMaking('synth');
  const before = take; // 한 문장도 못 만들고 끝나면 앞 결과를 되돌림
  take = null; el.qResult.hidden = true; renderParts();
  try {
    let blob = null, secs;
    if (engine.kind === 'server' && v.my) {
      if (!engine.custom) throw new Error(t('q.my.srvOld'));
      ({ blob, secs } = await engine.synthRef({ wav: v.rec.wav, refText: v.rec.text, lang, text, signal }));
      engine.loaded.clone = true;
    } else if (engine.kind === 'server') {
      ({ blob, secs } = await engine.synth({ voice: v.id, lang, text, signal }));
      engine.loaded.clone = true;
    } else {
      await browserSynth(v, lang, text, signal, {
        onStart: (parts) => {
          making.job = { parts, i: 0, t0: performance.now() };
          take = { v, lang, now: 0, parts: parts.map((x) => ({ text: x, pcm: null, url: '', tries: 0 })) };
        },
        onPart: (i, n) => {
          if (making.job.i !== i - 1 || !making.step.startsWith(t('q.br.part', { i, n }))) making.job.t0 = performance.now();
          making.job.i = i - 1; take.now = i - 1;
          making.step = t('q.br.part', { i, n }); renderCompose(); renderParts();
        },
        onPartDone: (i, n, pcm, ms) => {
          learnRate(take.parts[i - 1].text, ms);
          setPart(i - 1, pcm); take.now = i;
          renderParts();
          if (i === 1 && n > 1 && !signal.aborted) playPart(0); // 첫 문장은 되는 대로 들려줌
        },
      });
      secs = showTake(true);
    }
    if (blob) showResult('synth', blob, `qwen3-${v.id}-${lang}-${stamp()}.wav`);
    toast(t('q.made', { s: secs.toFixed(1) }));
    dbg.log(`done ${secs.toFixed(2)}s audio, total ${elapsed()}s`, true);
  } catch (e) {
    makeFailed(e, signal);
    // 멈추거나 실패해도 만든 문장은 남김
    const n = take ? donePcm().length : 0;
    if (n) {
      take.parts = take.parts.filter((p) => p.pcm);
      showTake(false);
      if (signal.aborted) toast(t('q.stopped', { n }));
    } else { take = before; el.qResult.hidden = !results.synth; }
  } finally {
    try { localStorage.removeItem(CRASH_KEY); } catch (_) { /* 없음 */ }
    if (take) take.now = -1;
    if (before && before !== take) dropTake(before);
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
  el.srvSum.textContent = on ? t('q.eng.server', { device: engine.device }) : t('q.srv.sumOff');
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
      ...await mod.cacheInfo(model), // need: 새로 받을 바이트, old: 예전 모델이 남아 있음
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
        if (p.label === 'open') { making.dl = null; making.step = t('q.br.open'); renderCompose(); return; }
        // 막대 하나로: 모델 → 코덱 순서로 받는 양을 합쳐 보여 줌
        const M = be.mod.MODELS, total = M[be.model].bytes + M.codec.bytes;
        const got = p.got + (p.label === 'codec' ? M[be.model].bytes : 0);
        if (!making.dl || making.dl.cached !== !!p.cached) making.dl = { t0: performance.now(), from: got, total, cached: !!p.cached };
        making.dl.got = got;
        making.step = t(p.cached ? 'q.br.read' : 'q.br.dl', { got: fmtSize(got), total: fmtSize(total) });
        renderCompose();
      },
    });
  }
  try {
    const t0 = performance.now();
    await be.inst.load();
    be.inst.ready = true;
    dbg.log(`engine loaded ${Math.round(performance.now() - t0)}ms`, true);
  } catch (e) {
    dbg.log(`engine load failed: ${e?.message || e}`, true);
    be.inst?.dispose(); be.inst = null;
    if (signal.aborted) throw new DOMException('aborted', 'AbortError');
    throw e;
  }
  if (signal.aborted) throw new DOMException('aborted', 'AbortError');
  be.cached = true; be.old = false;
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
  renderParts();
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
const own = OWN_SERVER && await connectServer(OWN_SERVER, true);
if (own) el.srvUrl.value = OWN_SERVER;
else if (MOBILE || !(srvSaved.auto && await connectServer(srvSaved.url, true))) {
  await probeBrowserEngine();
  renderAll();
}
