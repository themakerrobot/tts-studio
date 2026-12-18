// Qwen3 화면 디버그 기록
// - 기록은 늘 남김(최근 500줄, localStorage). 페이지가 강제로 닫혀도 다음에 열면 남아 있음
// - 주소에 ?debug 를 붙이면 화면 아래에 기록 창이 뜸(복사·지우기·접기)
const KEY = 'tts-studio:qwen-debug';
const MAX_LINES = 500;

export function createDebug() {
  const show = new URLSearchParams(location.search).has('debug');
  const t0 = performance.now();
  let lines = [];
  try { lines = JSON.parse(localStorage.getItem(KEY)) || []; } catch (_) { lines = []; }
  if (!Array.isArray(lines)) lines = [];
  let saveTimer = 0;
  let pre = null;

  const save = () => {
    saveTimer = 0;
    try { localStorage.setItem(KEY, JSON.stringify(lines)); } catch (_) { /* 공간 없음 */ }
  };
  const stamp = () => {
    const d = new Date();
    const p = (n, w = 2) => String(n).padStart(w, '0');
    return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())} +${((performance.now() - t0) / 1000).toFixed(1)}s`;
  };
  let lastMsg = '', repeat = 0;
  function log(msg, now = false) {
    // 같은 줄이 이어지면 한 줄로 묶음(예: 엔진의 반복 경고)
    if (msg === lastMsg && lines.length) {
      repeat++;
      lines[lines.length - 1] = lines[lines.length - 1].replace(/ \(×\d+\)$/, '') + ` (×${repeat + 1})`;
    } else {
      lastMsg = msg; repeat = 0;
      lines.push(`${stamp()} ${msg}`);
    }
    if (lines.length > MAX_LINES) lines.splice(0, lines.length - MAX_LINES);
    if (pre) {
      const stick = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 8;
      pre.textContent = lines.join('\n');
      if (stick) pre.scrollTop = pre.scrollHeight;
    }
    if (now) { clearTimeout(saveTimer); save(); } else if (!saveTimer) saveTimer = setTimeout(save, 500);
  }
  const text = () => lines.join('\n');

  async function copy() {
    try { await navigator.clipboard.writeText(text()); return true; } catch (_) { /* 아래 방법 */ }
    const ta = document.createElement('textarea');
    ta.value = text(); ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.append(ta); ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (_) { ok = false; }
    ta.remove();
    return ok;
  }

  function mount() {
    const box = document.createElement('section');
    box.className = 'q-dbg';
    box.innerHTML = `<div class="q-dbg-bar"><b>디버그 기록</b><span class="q-dbg-sp"></span>
      <button type="button" data-a="copy">복사</button><button type="button" data-a="clear">지우기</button>
      <button type="button" data-a="fold">접기</button></div><pre></pre>`;
    pre = box.querySelector('pre');
    pre.textContent = text();
    box.querySelector('.q-dbg-bar').addEventListener('click', async (e) => {
      const a = e.target.closest('button')?.dataset.a;
      if (a === 'copy') { const b = e.target; b.textContent = (await copy()) ? '복사됨' : '복사 실패'; setTimeout(() => { b.textContent = '복사'; }, 1500); }
      if (a === 'clear') { lines = []; pre.textContent = ''; save(); }
      if (a === 'fold') { box.classList.toggle('folded'); e.target.textContent = box.classList.contains('folded') ? '펴기' : '접기'; }
    });
    document.body.append(box);
    document.body.classList.add('has-dbg');
    pre.scrollTop = pre.scrollHeight;
  }

  // 시작 표시 + 기기 정보
  log('──── page open ────');
  log(`url ${location.pathname}${location.search}`);
  log(`ua ${navigator.userAgent}`);
  log(`cores ${navigator.hardwareConcurrency} · deviceMemory ${navigator.deviceMemory ?? '?'}GB · isolated ${window.crossOriginIsolated} · SAB ${typeof SharedArrayBuffer !== 'undefined'}`);
  log(`screen ${screen.width}x${screen.height} @${devicePixelRatio} · viewport ${innerWidth}x${innerHeight}`);
  if (performance.memory) log(`jsHeapLimit ${Math.round(performance.memory.jsHeapSizeLimit / 1e6)}MB`);
  navigator.storage?.estimate?.().then((e) => log(`storage used ${Math.round(e.usage / 1e6)}MB / quota ${Math.round(e.quota / 1e6)}MB`)).catch(() => {});
  navigator.storage?.persisted?.().then((p) => log(`storage persisted ${p}`)).catch(() => {});
  window.addEventListener('error', (e) => log(`window error: ${e.message} @ ${e.filename}:${e.lineno}`, true));
  window.addEventListener('unhandledrejection', (e) => log(`unhandled: ${e.reason?.stack || e.reason}`, true));
  document.addEventListener('visibilitychange', () => log(`visibility ${document.visibilityState}`, true));
  window.addEventListener('pagehide', () => log('pagehide', true));

  if (show) {
    if (document.body) mount(); else document.addEventListener('DOMContentLoaded', mount);
  }
  return { log, show, text };
}
