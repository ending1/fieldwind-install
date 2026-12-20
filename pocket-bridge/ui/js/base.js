// FieldWind web UI: Start-up state, preferences and small helpers (load first).
// One of several classic scripts (ui/js/, order in index.html) sharing one global scope.
'use strict';
// FieldWind web UI. Served by pocket-bridge from the same origin; works in the
// Android WebView (token comes from window.PocketNative) and in a phone browser
// (token pasted once, kept in localStorage).

// The DOM writes a null, undefined or false child as that word ("null" beside the drawer's
// folder buttons in 0.68.0, on the sign-in sheet in 0.66.0): every screen leaves such
// children out, so `cond ? h(...) : null` is safe anywhere.
(function dropEmptyKids() {
  const keep = (k) => k != null && k !== false;
  for (const P of [Element.prototype, DocumentFragment.prototype]) {
    for (const m of ['append', 'prepend', 'replaceChildren', 'before', 'after', 'replaceWith']) {
      const orig = P[m];
      if (typeof orig !== 'function' || orig.fwKeep) continue;
      const f = function (...kids) { return orig.apply(this, kids.filter(keep)); };
      f.fwKeep = true;
      P[m] = f;
    }
  }
})();

const NATIVE = window.PocketNative || null;
const $ = (s, el = document) => el.querySelector(s);
// The tools screen exists only in the app (newer APKs); a browser or an older app hides the button.
if (NATIVE && NATIVE.openTools) {
  const b = $('#btn-tools');
  b.hidden = false; b.onclick = () => NATIVE.openTools();
}

const state = {
  token: null, info: null,
  sessionId: null, es: null, status: null,
  toolCards: new Map(), permCards: new Map(), subSteps: new Map(), todos: null, seenUuids: new Set(),
  filesPath: null,
  models: [], usage: null,
  cur: null, // settings of the open session: { model, resolvedModel, effort, permissionMode }
  sessionCwd: null, newCwd: null,
};

// Model / effort / permission mode for new sessions; also updated when changed in a session.
const prefs = (() => { try { return JSON.parse(load('pocketPrefs')) || {}; } catch { return {}; } })();
if (!prefs.mode) prefs.mode = load('pocketMode') || 'manual';
if (prefs.mode === 'bypassPermissions') prefs.mode = 'manual';
function savePrefs() { store('pocketPrefs', JSON.stringify(prefs)); }

// 승인 전 확인 (app 0.10.0+): Android's fingerprint / screen lock prompt before allowing a
// risky request (the bridge marks those: lib/risk.js) or every request. The setting is kept
// by the app, so the approval notifications follow it too.
const nativeConfirm = Boolean(NATIVE && NATIVE.confirmUser && NATIVE.confirmMode);
const CONFIRM_MODES = [
  { id: 'risky', name: tr('위험한 승인만'), desc: tr('git push, rm -rf, 커밋, DB 삭제, 키·설정 파일 수정, 계속 허용 같은 승인 전에 확인') },
  { id: 'all', name: tr('모든 승인'), desc: tr('허용할 때마다 확인') },
  { id: 'off', name: tr('끔'), desc: tr('확인 없이 바로 허용') },
];
const CONFIRM_RANK = { off: 0, risky: 1, all: 2 };
function confirmMode() { try { return (nativeConfirm && NATIVE.confirmMode()) || 'off'; } catch { return 'off'; } }
const confirmWaits = new Map(); let confirmSeq = 0;
window.pocketOnConfirm = (r) => { const f = r && confirmWaits.get(r.id); if (f) { confirmWaits.delete(r.id); f(r); } };
// -> { result: 'ok' | 'cancel' | 'none' (no screen lock) | 'error' }
function confirmUser(title, sub) {
  if (!nativeConfirm) return Promise.resolve({ result: 'none' });
  const id = 'c' + (++confirmSeq);
  return new Promise((resolve) => { confirmWaits.set(id, resolve); NATIVE.confirmUser(id, title, sub || ''); });
}
function renderConfirmRow() {
  $('#btn-confirm').hidden = !nativeConfirm;
  if (nativeConfirm) $('#confirm-mini').textContent = (CONFIRM_MODES.find((m) => m.id === confirmMode()) || {}).name || '';
}
// For an allow: true to go ahead (confirmed, not needed, or nothing to confirm with).
async function confirmAllow(why, what) {
  const m = confirmMode();
  if (!(m === 'all' || (m === 'risky' && why))) return true;
  const r = await confirmUser(why ? tr('위험한 승인') + ' · ' + why : tr('승인 확인'), what);
  if (r.result === 'ok') return true;
  if (r.result === 'none') { toast(tr('화면 잠금이 없어 확인 없이 허용합니다')); return true; }
  toast(r.result === 'error' ? tr('확인 창을 띄우지 못했습니다') + (r.message ? ': ' + r.message : '') + '. ' + tr('앱을 업데이트하거나 설정을 끄세요.') : tr('확인하지 않아 허용하지 않았습니다'));
  return false;
}

// Keep the screen on while Claude works or waits for an approval, so a request is
// not missed with the screen off. The app sets the window flag; a browser uses the
// Screen Wake Lock API when it has one.
const nativeKeepOn = Boolean(NATIVE && NATIVE.keepScreenOn);
const keepOn = { supported: nativeKeepOn || Boolean(navigator.wakeLock), enabled: load('pocketKeepOn') !== '0', active: false, lock: null };
function updateKeepOn() {
  const want = keepOn.enabled && state.status === 'busy';
  if (want === keepOn.active) return;
  keepOn.active = want;
  if (nativeKeepOn) { NATIVE.keepScreenOn(want); return; }
  if (!navigator.wakeLock) return;
  if (want) {
    navigator.wakeLock.request('screen').then((l) => { if (keepOn.active) keepOn.lock = l; else l.release().catch(() => {}); })
      .catch(() => { keepOn.active = false; });
  } else if (keepOn.lock) { keepOn.lock.release().catch(() => {}); keepOn.lock = null; }
}
function renderKeepOn() {
  $('#btn-keepon').hidden = !keepOn.supported;
  $('#keepon-switch').classList.toggle('on', keepOn.enabled);
}

// 앱 검사 허용: for an hour (30 minutes before app 0.15.2) the app opens this screen to fw-inspect, so Claude (in Termux)
// can see and use it without ADB. Claude could then press anything here, so turning it on
// asks for the screen lock, like making approvals less strict does.
const nativeInspect = Boolean(NATIVE && NATIVE.setInspect && NATIVE.inspectState);
function inspectMin() { return inspectNow().min || 30; } // older apps do not say
function inspectNow() { try { return JSON.parse(NATIVE.inspectState() || '{}'); } catch { return {}; } }
// 빠르게 실행 (app 0.15.3 on): the app starts the bridge with Termux on screen for a moment, so it
// gets all the cores (Android keeps a background app on the small ones). The row says what the
// running bridge got (/api/info cpus: "0-7").
function cpuCount(list) { return String(list || '').split(',').reduce((n, r) => { const [a, b] = r.split('-').map(Number); return n + (Number.isInteger(a) ? (Number.isInteger(b) ? b - a + 1 : 1) : 0); }, 0); }
function renderBigCores() {
  const ok = Boolean(NATIVE && NATIVE.setBigCores && NATIVE.bigCores);
  $('#btn-bigcores').hidden = !ok;
  if (!ok) return;
  $('#bigcores-switch').classList.toggle('on', Boolean(NATIVE.bigCores()));
  const n = cpuCount(state.info && state.info.cpus);
  $('#bigcores-mini').textContent = n ? tr('지금 코어 {n}개', { n }) : '';
}
function renderInspect() {
  $('#btn-inspect').hidden = !nativeInspect;
  if (!nativeInspect) return;
  const s = inspectNow();
  $('#inspect-switch').classList.toggle('on', Boolean(s.on));
  $('#inspect-mini').textContent = s.on ? tr('{n}분 남음', { n: Math.max(1, Math.ceil((s.until - Date.now()) / 60000)) }) : '';
}
// The bridge keeps what fw-inspect needs; tell it again after it restarted, too.
async function syncInspect() {
  if (!nativeInspect) return;
  const s = inspectNow();
  try { if (s.on) await api('POST', '/api/inspect', { port: s.port, key: s.key, until: s.until }); else await api('DELETE', '/api/inspect'); }
  catch { /* the next start or toggle tries again */ }
}
window.pocketInspectOff = () => { renderInspect(); syncInspect(); }; // the app: time is up
async function toggleInspect() {
  if (inspectNow().on) {
    NATIVE.setInspect(false);
    toast(tr('앱 검사를 껐습니다'));
  } else {
    if (!confirm(tr('앱 검사를 켜면 {n}분 동안 Claude가 fw-inspect 명령으로 이 앱 화면을 보고 누를 수 있습니다. 승인 카드는 누르지 못하게 막지만 완전한 차단은 아니니, 화면 확인이 필요한 작업에서만 켜세요.\n\n켤까요?', { n: inspectMin() }))) return;
    const r = await confirmUser(tr('앱 검사 허용'), tr('{n}분 동안 Claude가 이 앱 화면을 조작할 수 있습니다', { n: inspectMin() }));
    if (r.result !== 'ok' && r.result !== 'none') { toast(tr('확인하지 않아 켜지 않았습니다')); return; }
    let s = {};
    try { s = JSON.parse(NATIVE.setInspect(true) || '{}'); } catch { /* below */ }
    if (!s.on) { toast(s.error === 'port' ? tr('포트 {port}를 다른 프로그램이 쓰고 있어 켜지 못했습니다', { port: s.port }) : tr('앱 검사를 켜지 못했습니다')); return; }
    toast(tr('앱 검사를 켰습니다. {n}분 뒤 저절로 꺼집니다.', { n: s.min || 30 }));
  }
  renderInspect();
  await syncInspect();
}
// Also re-sends the key while on: a missed report (or a restarted bridge) heals by itself.
if (nativeInspect) setInterval(() => { renderInspect(); if (inspectNow().on) syncInspect(); }, 30000);

// ------------------------------------------------------------------ utils

function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat()) if (k != null && k !== false) el.append(k instanceof Node ? k : String(k));
  return el;
}

function store(k, v) { try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch { /* private mode */ } }
function load(k) { try { return localStorage.getItem(k); } catch { return null; } }

let toastTimer;
function toast(msg, ms) {
  const t = $('#toast'); t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.add('hidden'), ms || 3500);
}

// In the app, re-check (at most every 5 s, and always after a network error) that
// the server on the port still proves it knows the token, before sending it again.
// Another app could take the port if the bridge dies while this page is open.
const VERIFY_EVERY_MS = 5000;
state.verifiedAt = Date.now(); // the app verified right before loading this page
function verified() {
  if (!NATIVE) return true;
  if (Date.now() - state.verifiedAt < VERIFY_EVERY_MS) return true;
  if (NATIVE.verify()) { state.verifiedAt = Date.now(); return true; }
  return false;
}

async function api(method, p, body, { raw = false } = {}) {
  if (!verified()) throw Object.assign(new Error(tr('브리지를 확인할 수 없습니다 (중지되었거나 다른 프로그램이 포트를 사용 중)')), { status: 0 });
  const headers = { Authorization: 'Bearer ' + state.token, 'X-Pocket-Lang': LANG };
  let payload;
  if (body instanceof Blob || body instanceof ArrayBuffer) payload = body;
  else if (body !== undefined) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  let r;
  try { r = await fetch(p, { method, headers, body: payload }); }
  catch (e) { state.verifiedAt = 0; throw e; }
  if (raw) { if (!r.ok) throw Object.assign(new Error('HTTP ' + r.status), { status: r.status }); return r; }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error || 'HTTP ' + r.status), { status: r.status, body: j });
  return j;
}
const q = (o) => Object.entries(o).map(([k, v]) => k + '=' + encodeURIComponent(v)).join('&');

function fmtSize(n) { return n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : (n / 1048576).toFixed(1) + ' MB'; }
const pad2 = (x) => String(x).padStart(2, '0');
function fmtTime(ms) { const d = new Date(ms); return `${d.getMonth() + 1}/${d.getDate()} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`; }
function fmtClock(d) { const hr = d.getHours(); return LANG === 'en' ? `${hr % 12 || 12}:${pad2(d.getMinutes())} ${hr < 12 ? 'AM' : 'PM'}` : `${hr < 12 ? '오전' : '오후'} ${hr % 12 || 12}:${pad2(d.getMinutes())}`; }
function fmtAgo(ms) {
  const m = Math.floor((Date.now() - ms) / 60000);
  if (m < 1) return tr('방금'); if (m < 60) return tr('{n}분 전', { n: m }); if (m < 1440) return tr('{n}시간 전', { n: Math.floor(m / 60) });
  return fmtTime(ms);
}
const baseName = (p) => (p || '').replace(/\/+$/, '').split('/').pop() || p;

// renderMarkdown() is in markdown.js.
