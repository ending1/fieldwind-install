// FieldWind web UI: Bottom sheets: model and mode, usage, MCP, account, update, changed files, health check.
// One of several classic scripts (ui/js/, order in index.html) sharing one global scope.
'use strict';

// ------------------------------------------------------------------ model, effort, permission mode

const EFFORT_KO = { low: tr('낮음'), medium: tr('중간'), high: tr('높음'), xhigh: tr('매우 높음'), max: tr('최대') };
const MODES = [
  { id: 'manual', short: tr('항상 묻기'), name: tr('항상 묻기'), desc: tr('도구를 쓸 때마다 앱에서 승인합니다') },
  { id: 'acceptEdits', short: tr('편집 자동'), name: tr('편집 자동 승인'), desc: tr('파일 수정은 바로 하고, 명령 실행은 묻습니다') },
  { id: 'plan', short: tr('계획'), name: tr('계획 모드'), desc: tr('살펴보고 계획만 세웁니다. 아무것도 바꾸지 않습니다') },
  { id: 'auto', short: tr('자동'), name: tr('자동'), desc: tr('Claude가 판단해 진행하고, 위험해 보이는 것만 묻습니다') },
  { id: 'bypassPermissions', short: tr('모두 허용'), name: tr('모든 권한 허용'), desc: tr('하나도 묻지 않고 바로 실행합니다. 지우기 같은 되돌리기 어려운 명령도 그대로 하니 주의하세요'), userOnly: true },
];
// Who Claude runs as: the open session's, or what a new session would use.
function runAsNow() {
  if (state.sessionId && state.status !== 'exited' && state.curRunAs) return state.curRunAs;
  const ra = state.info && state.info.runAs;
  if (!ra) return 'user';
  return ra.choice ? (prefs.runAs || ra.default) : ra.default;
}
const modeInfo = (id) => MODES.find((m) => m.id === id) || { id, short: id, name: id, desc: '' };

// What the chips show: the open session's settings, or the defaults for a new one.
function shown() {
  if (state.sessionId && state.cur) return state.cur;
  return { model: prefs.model || null, resolvedModel: null, effort: prefs.effort || null, permissionMode: prefs.mode || 'manual' };
}

function selectedModel(cur) {
  const want = cur.model || 'default';
  return state.models.find((m) => m.value === want)
    || state.models.find((m) => m.resolvedModel === want || m.resolvedModel === cur.resolvedModel) || null;
}

// "Default (recommended)" is shown by the model it stands for, e.g. "Opus 5.5".
function modelName(cur) {
  const m = selectedModel(cur);
  const resolved = cur.resolvedModel || (m && m.resolvedModel);
  if (m && m.value !== 'default') return m.displayName;
  const same = resolved && state.models.find((x) => x.value !== 'default' && x.resolvedModel === resolved);
  if (same) return same.displayName;
  if (resolved) return resolved.replace(/^claude-/, '');
  return m ? tr('기본 모델') : (cur.model || tr('기본 모델'));
}

function renderChips() {
  const cur = shown();
  const m = selectedModel(cur);
  const effort = m && !m.supportsEffort ? null : cur.effort;
  const chip = $('#chip-model');
  chip.replaceChildren(h('b', null, modelName(cur)), effort ? ' ' + (EFFORT_KO[effort] || effort) : '', ' ▾');
  const mode = modeInfo(cur.permissionMode || 'manual');
  const cm = $('#chip-mode');
  cm.replaceChildren(tr('권한') + ': ', h('b', null, mode.short), ' ▾');
  cm.classList.toggle('warn', cur.permissionMode && cur.permissionMode !== 'manual');
}

async function loadModels() {
  try { state.models = (await api('GET', '/api/models')).models || []; } catch { /* keep what we have */ }
  renderChips();
  if (sheetKind === 'model') renderSheet();
}

// Changes go to the running session right away (from its next turn) and are kept
// as the defaults for new sessions too.
async function applySetting(change) {
  const keep = () => {
    if (change.model != null) prefs.model = change.model;
    if (change.effort != null) prefs.effort = change.effort;
    if (change.permissionMode != null) prefs.mode = change.permissionMode;
    savePrefs();
  };
  if (!state.sessionId || state.status === 'exited' || !state.cur) { keep(); renderChips(); return true; }
  const id = state.sessionId; // the user may switch sessions while this runs
  const take = (s) => {
    if (id !== state.sessionId) return;
    state.cur = { model: s.model, resolvedModel: s.resolvedModel, effort: s.effort, permissionMode: s.permissionMode };
    renderChips();
  };
  try {
    take(await api('POST', `/api/sessions/${id}/settings`, change));
    keep();
    return true;
  } catch (e) {
    toast(tr('바꾸지 못했습니다') + ': ' + e.message);
    // Part of the change may still have happened: show what the session really uses.
    try { take(await api('GET', '/api/sessions/' + id)); } catch { renderChips(); }
    return false;
  }
}

// ------------------------------------------------------------------ sheet (bottom sheet on the phone, popover when wide)

let sheetKind = null; let sheetAnchor = null;
function openSheet(kind, anchor) {
  if (sheetKind === 'handoff' && kind !== 'handoff') closeHandoff();
  sheetKind = kind; sheetAnchor = anchor;
  // Wide screens place the sheet beside its drawer row: unfold the settings if the row is folded away.
  if (isWide() && anchor && anchor.closest && anchor.closest('#foot-more')) setFootOpen(true);
  renderSheet();
  $('#sheet').classList.remove('hidden'); $('#sheet-scrim').classList.remove('hidden');
  for (const c of document.querySelectorAll('.chip, .ring')) c.classList.toggle('on', c === anchor);
  placeSheet();
}
function closeSheet() {
  if (askResolve) { const r = askResolve; askResolve = null; r(false); } // closed without an answer: no
  if (sheetKind === 'handoff') closeHandoff();
  sheetKind = null;
  $('#sheet').classList.add('hidden'); $('#sheet-scrim').classList.add('hidden');
  for (const c of document.querySelectorAll('.chip, .ring')) c.classList.remove('on');
}
// A question in the app's own sheet instead of the browser's confirm(): large text that can be
// read without glasses, the risky parts in bold, two big buttons. Closing it means no.
let askResolve = null;
// alt: a third choice (resolves 'alt'), e.g. the riskier way, kept apart from the main one
function askSheet({ title, lines, ok, cancel, danger, alt, altDanger }) {
  return new Promise((resolve) => {
    if (askResolve) { const r = askResolve; askResolve = null; r(false); }
    const done = (v) => { askResolve = null; closeSheet(); resolve(v); };
    fx.view = () => [h('div', { class: 'sheet-title ask-title' }, title),
      ...lines.filter(Boolean).map((l) => h('div', { class: 'sheet-note ask-line' + (l.warn ? ' warn' : '') + (l.small ? ' small' : '') }, typeof l === 'string' ? l : l.text)),
      h('div', { class: 'sheet-btns ask-btns' }, h('button', { class: 'btn', onclick: () => done(false) }, cancel || tr('취소')),
        alt ? h('button', { class: 'btn' + (altDanger ? ' danger' : ''), onclick: () => done('alt') }, alt) : null,
        h('button', { class: 'btn ' + (danger ? 'danger' : 'primary'), onclick: () => done(true) }, ok))];
    clearTimeout(toastTimer); $('#toast').classList.add('hidden'); // nothing over the question
    openSheet('fx');
    askResolve = resolve;
  });
}
function placeSheet() {
  const sh = $('#sheet');
  if (isWide() && sheetAnchor && sheetAnchor.classList && sheetAnchor.classList.contains('fx-anchor')) {
    // A right-click menu (explorer.js): at the pointer, kept on screen.
    const r = sheetAnchor.getBoundingClientRect();
    const hgt = sh.offsetHeight;
    const top = Math.max(8, Math.min(window.innerHeight - hgt - 8, r.top));
    sh.style.bottom = Math.round(window.innerHeight - top - hgt) + 'px';
    sh.style.left = Math.round(Math.max(8, Math.min(window.innerWidth - 348, r.left))) + 'px';
    return;
  }
  if (!isWide() || !sheetAnchor || !sheetAnchor.offsetParent) { sh.style.left = sh.style.bottom = sh.style.maxHeight = ''; return; }
  const r = sheetAnchor.getBoundingClientRect();
  // A long sheet (the status check has a dozen rows) was cut at 70% of the window with the rest
  // behind a scroll nobody saw (사용자 2026-12-21): it takes the room above its row, and when even
  // that is too little, the whole window height.
  sh.style.maxHeight = '';
  const want = sh.scrollHeight, room = r.top - 16;
  if (want > room) { sh.style.maxHeight = (window.innerHeight - 16) + 'px'; sh.style.bottom = '8px'; }
  else { sh.style.maxHeight = want + 'px'; sh.style.bottom = Math.round(window.innerHeight - r.top + 8) + 'px'; }
  const w = sh.offsetWidth || 340;
  sh.style.left = Math.round(Math.max(8, Math.min(window.innerWidth - w - 8, r.right - w))) + 'px';
}
// A sheet's parts without the empty ones (a null or false spread into replaceChildren would show as text).
const sheetParts = (parts) => parts.filter((x) => x != null && x !== false);
function renderSheet() {
  const el = $('#sheet');
  if (sheetKind === 'model') el.replaceChildren(...sheetParts(modelSheet()));
  else if (sheetKind === 'mode') el.replaceChildren(...sheetParts(modeSheet()));
  else if (sheetKind === 'usage') el.replaceChildren(...sheetParts(usageSheet()));
  else if (sheetKind === 'mcp') el.replaceChildren(...sheetParts(mcpSheet()));
  else if (sheetKind === 'account') el.replaceChildren(...sheetParts(accountSheet()));
  else if (sheetKind === 'outline') el.replaceChildren(...sheetParts(outlineSheet()));
  else if (sheetKind === 'edmore') el.replaceChildren(...sheetParts(edMoreSheet()));
  else if (sheetKind === 'hits') el.replaceChildren(...sheetParts(hitsSheet()));
  else if (sheetKind === 'attach') el.replaceChildren(...sheetParts(attachSheet()));
  else if (sheetKind === 'update') el.replaceChildren(...sheetParts(updateSheet()));
  else if (sheetKind === 'lspinfo') el.replaceChildren(...sheetParts(lspInfoSheet()));
  else if (sheetKind === 'changes') el.replaceChildren(...sheetParts(changesSheet()));
  else if (sheetKind === 'doctor') el.replaceChildren(...sheetParts(doctorSheet()));
  else if (sheetKind === 'confirm') el.replaceChildren(...sheetParts(confirmSheet()));
  else if (sheetKind === 'lang') el.replaceChildren(...sheetParts(langSheet()));
  else if (sheetKind === 'sessmenu') el.replaceChildren(...sheetParts(sessMenuSheet()));
  else if (sheetKind === 'fx') el.replaceChildren(...sheetParts(fxSheet()));
  else if (sheetKind === 'handoff') el.replaceChildren(...sheetParts(handoffSheet()));
  else if (sheetKind === 'debug') el.replaceChildren(...sheetParts(debugSheet()));
  else if (sheetKind === 'dbgstart') el.replaceChildren(...sheetParts(dbgStartSheet()));
  else if (sheetKind === 'dbgsnap') el.replaceChildren(...sheetParts(dbgSnapSheet()));
  else if (sheetKind === 'dbconns') el.replaceChildren(...dbConnsSheet().filter((x) => x != null && x !== false));
  else if (sheetKind === 'dbedit') el.replaceChildren(...dbEditSheet().filter((x) => x != null && x !== false));
  else if (sheetKind === 'dbpw') el.replaceChildren(...dbPwSheet().filter((x) => x != null && x !== false));
  else if (sheetKind === 'dbconfirm') el.replaceChildren(...dbConfirmSheet().filter((x) => x != null && x !== false));
  else if (sheetKind === 'dbtables') el.replaceChildren(...dbTablesSheet().filter((x) => x != null && x !== false));
  else if (sheetKind === 'dbcell') el.replaceChildren(...dbCellSheet().filter((x) => x != null && x !== false));
  else if (sheetKind === 'dbcsv') el.replaceChildren(...dbCsvSheet().filter((x) => x != null && x !== false));
  el.classList.toggle('two-col', sheetKind === 'doctor');
  if (!el.classList.contains('hidden')) placeSheet(); // the content changed (the status check fills in later): fit again
}

let showMoreModels = false;
function modelSheet() {
  const cur = shown();
  const sel = selectedModel(cur);
  const live = Boolean(state.sessionId && state.status !== 'exited');
  const out = [h('div', { class: 'sheet-title' }, tr('모델'), h('span', { class: 'muted' }, live ? tr('다음 요청부터 적용') : tr('새 세션에 적용')))];
  if (!state.models.length) {
    out.push(h('div', { class: 'sheet-note' }, tr('세션을 한 번 시작하면 모델 목록이 나옵니다.')));
    return out;
  }
  const row = (m) => h('button', { class: 'opt-row' + (sel === m ? ' sel' : ''), onclick: async () => {
    if (sel !== m && await applySetting({ model: m.value })) renderSheet();
  } },
  h('span', { class: 'check' }, sel === m ? '✓' : ''),
  h('div', { class: 'grow' }, h('div', { class: 'main' }, m.value === 'default' ? tr('기본값 ({name})', { name: modelName({ model: 'default', resolvedModel: m.resolvedModel }) }) : m.displayName),
    m.description ? h('div', { class: 'sub' }, m.description) : null));
  const main = state.models.filter((m) => !m.overflow);
  const more = state.models.filter((m) => m.overflow);
  out.push(...main.map(row));
  if (more.length) {
    const open = showMoreModels || more.includes(sel);
    out.push(h('button', { class: 'opt-row', onclick: () => { showMoreModels = !open; renderSheet(); } },
      h('span', { class: 'check' }, ''), h('div', { class: 'grow' }, h('div', { class: 'main' }, tr('더 많은 모델'))), h('span', { class: 'key' }, open ? '▴' : '▾')));
    if (open) out.push(...more.map(row));
  }
  const levels = sel && sel.supportsEffort ? sel.supportedEffortLevels : [];
  if (levels.length) {
    out.push(h('div', { class: 'sheet-sep' }), h('div', { class: 'sheet-label' }, h('span', null, tr('노력')), h('span', null, tr('높을수록 깊이 생각하고 느려집니다'))));
    const curEffort = cur.effort; // unknown: nothing marked, so every level can be picked
    out.push(h('div', { class: 'seg' }, ...levels.map((l) => h('button', { class: l === curEffort ? 'sel' : '', onclick: async () => {
      if (l !== curEffort && await applySetting({ effort: l })) renderSheet();
    } }, EFFORT_KO[l] || l))));
  }
  return out;
}

// Language: automatic (the phone's), Korean or English. The page reloads in the new one.
function langSheet() {
  let pick = null; try { pick = localStorage.getItem('pocketLang'); } catch { /* private mode */ }
  const cur = pick === 'ko' || pick === 'en' ? pick : 'auto';
  const out = [h('div', { class: 'sheet-title' }, 'Language · 언어')];
  for (const [id, name] of [['auto', tr('자동 (휴대폰 언어)')], ['ko', '한국어'], ['en', 'English']]) {
    out.push(h('button', { class: 'opt-row' + (cur === id ? ' sel' : ''), onclick: () => {
      if (id === cur) return;
      store('pocketLang', id === 'auto' ? null : id);
      sqlSaveText(); location.reload();
    } }, h('span', { class: 'check' }, cur === id ? '✓' : ''), h('div', { class: 'grow' }, h('div', { class: 'main' }, name))));
  }
  out.push(h('div', { class: 'sheet-note' }, tr('언어를 바꾸면 화면을 다시 불러옵니다')));
  return out;
}

// 승인 전 확인: making it less strict needs the prompt itself, or anyone could switch it off.
function confirmSheet() {
  const cur = confirmMode();
  const out = [h('div', { class: 'sheet-title' }, tr('승인 전 지문 확인'), h('span', { class: 'muted' }, tr('알림의 허용 버튼도 따름')))];
  for (const m of CONFIRM_MODES) {
    out.push(h('button', { class: 'opt-row' + (cur === m.id ? ' sel' : ''), onclick: async () => {
      if (m.id === cur) return;
      if (CONFIRM_RANK[m.id] < CONFIRM_RANK[cur]) {
        const r = await confirmUser(tr('승인 전 확인 설정 바꾸기'), tr("'{name}'(으)로 바꿉니다", { name: m.name }));
        if (r.result !== 'ok' && r.result !== 'none') { toast(tr('확인하지 않아 바꾸지 않았습니다')); return; }
      }
      NATIVE.setConfirmMode(m.id); renderConfirmRow(); renderSheet();
    } }, h('span', { class: 'check' }, cur === m.id ? '✓' : ''),
    h('div', { class: 'grow' }, h('div', { class: 'main' }, m.name), h('div', { class: 'sub' }, m.desc))));
  }
  let secure = true; try { secure = NATIVE.canConfirmUser(); } catch { /* old app */ }
  out.push(h('div', { class: 'sheet-note' }, secure
    ? tr('지문·얼굴이 없으면 화면 잠금 PIN·패턴으로 확인합니다. 거부는 확인 없이 됩니다.')
    : tr('이 휴대폰에 화면 잠금이 없어 확인할 수 없습니다. 설정 > 잠금 화면에서 잠금을 켜면 동작합니다.')));
  return out;
}

function modeSheet() {
  const cur = shown();
  const live = Boolean(state.sessionId && state.status !== 'exited');
  const out = [h('div', { class: 'sheet-title' }, tr('권한 모드'), h('span', { class: 'muted' }, live ? tr('바로 적용') : tr('새 세션에 적용')))];
  for (const m of MODES) {
    if (m.userOnly && runAsNow() === 'root' && cur.permissionMode !== m.id) continue;
    out.push(h('button', { class: 'opt-row' + (cur.permissionMode === m.id ? ' sel' : ''), onclick: async () => {
      if (cur.permissionMode === m.id) return;
      if (m.id === 'bypassPermissions' && !await confirmAllow(tr('모든 권한 허용 모드로 바꾸기'), tr('이후 명령을 묻지 않고 실행합니다'))) return;
      if (await applySetting({ permissionMode: m.id })) renderSheet();
    } }, h('span', { class: 'check' }, cur.permissionMode === m.id ? '✓' : ''),
    h('div', { class: 'grow' }, h('div', { class: 'main' }, m.name), h('div', { class: 'sub' }, m.desc))));
  }
  if (cur.permissionMode && !MODES.some((m) => m.id === cur.permissionMode)) {
    out.push(h('div', { class: 'sheet-note' }, tr('지금 모드') + ': ' + cur.permissionMode));
  }
  const ra = state.info && state.info.runAs;
  if (ra && ra.choice) {
    const who = runAsNow();
    out.push(h('div', { class: 'sheet-title' }, tr('Claude 실행 계정'), h('span', { class: 'muted' }, live ? tr('이 세션') + ': ' + (who === 'root' ? 'root' : tr('일반 사용자')) : tr('새 세션에 적용'))));
    if (live) out.push(h('div', { class: 'sheet-note' }, tr('실행 계정은 새 세션부터 바꿀 수 있습니다.')));
    else {
      for (const [id, name, desc] of [['user', tr('일반 사용자') + ' (' + (ra.user || 'uid 1000') + ')', tr('권장. 모든 권한 허용 모드를 쓸 수 있습니다. apt 같은 root 전용 명령은 앱 터미널에서 직접 하세요')],
        ['root', 'root', tr('apt 설치처럼 root가 필요한 일을 Claude가 직접 합니다. 모든 권한 허용 모드는 쓸 수 없습니다')]]) {
        out.push(h('button', { class: 'opt-row' + (who === id ? ' sel' : ''), onclick: () => {
          prefs.runAs = id;
          if (id === 'root' && prefs.mode === 'bypassPermissions') prefs.mode = 'manual';
          savePrefs(); renderChips(); renderSheet();
        } }, h('span', { class: 'check' }, who === id ? '✓' : ''), h('div', { class: 'grow' }, h('div', { class: 'main' }, name), h('div', { class: 'sub' }, desc))));
      }
    }
  }
  if (state.info && typeof state.info.promptSuggestions === 'boolean') {
    const on = state.info.promptSuggestions;
    out.push(h('div', { class: 'sheet-title' }, tr('다음 요청 제안'), h('span', { class: 'muted' }, tr('화면은 바로, 사용량은 새 세션부터'))));
    for (const [val, name, desc] of [[true, tr('켜기'), tr('Claude가 답한 뒤 다음에 보낼 만한 요청을 입력창에 흐리게 보여 줍니다. ↵ 버튼이나 입력창을 오른쪽으로 쓸어서(키보드는 Tab) 넣고, 고치거나 그대로 보냅니다. 끈 채로 시작한 대화는 세션을 닫고 이어가면 나옵니다')],
      [false, tr('끄기'), tr('제안이 화면에서 바로 사라집니다. 답변마다 제안을 만드는 짧은 요청은 새로 시작하는 세션부터 나가지 않아 사용량이 조금 줄어듭니다')]]) {
      out.push(h('button', { class: 'opt-row' + (on === val ? ' sel' : ''), onclick: async () => {
        if (on === val) return;
        try {
          const r = await api('POST', '/api/prefs', { promptSuggestions: val });
          state.info.promptSuggestions = r.promptSuggestions;
        } catch (e) { toast(tr('바꾸지 못했습니다') + ': ' + e.message); return; }
        renderSuggestion(); renderSheet();
      } }, h('span', { class: 'check' }, on === val ? '✓' : ''), h('div', { class: 'grow' }, h('div', { class: 'main' }, name), h('div', { class: 'sub' }, desc))));
    }
  }
  return out;
}

// ------------------------------------------------------------------ plan usage

const LIMIT_KO = { session: tr('5시간 제한'), weekly_all: tr('주간 · 모든 모델'), weekly_opus: tr('주간 · Opus'), weekly_sonnet: tr('주간 · Sonnet') };
const limitName = (l) => LIMIT_KO[l.kind] || String(l.kind || tr('제한')).replace(/_/g, ' ');

function fmtReset(iso) {
  if (!iso) return '';
  const d = new Date(iso); if (isNaN(d)) return '';
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  const day = tr('일,월,화,수,목,금,토').split(',')[d.getDay()];
  return tr('{when}에 초기화', { when: (sameDay ? '' : `${d.getMonth() + 1}/${d.getDate()}(${day}) `) + fmtClock(d) });
}
const pctClass = (p) => (p >= 100 ? 'full' : p >= 80 ? 'warn' : '');

let usageBusy = false;
async function fetchUsage() {
  if (usageBusy || !state.info) return;
  usageBusy = true;
  try {
    const r = await api('GET', '/api/usage' + (state.sessionId ? '?' + q({ session: state.sessionId }) : ''));
    if (r.data) state.usage = r;
  } catch { /* keep the last numbers */ }
  finally { usageBusy = false; }
  renderUsage();
  if (sheetKind === 'usage') renderSheet();
}

function renderUsage() {
  const d = state.usage && state.usage.data;
  const ring = $('#btn-usage');
  const sess = d && d.limits.find((l) => l.kind === 'session');
  const p = sess ? Math.max(0, Math.min(100, sess.percent)) : 0;
  $('#ring-fg').style.strokeDasharray = `${(p * 0.88).toFixed(1)} 88`;
  ring.className = 'ring ' + (sess ? pctClass(p) : 'unknown');
  ring.title = sess ? tr('5시간 제한') + ` ${Math.round(p)}%` : tr('사용량');
  $('#usage-mini').textContent = d ? d.limits.slice(0, 2).map((l) => (l.kind === 'session' ? tr('5시간') + ' ' : l.group === 'weekly' ? tr('주간') + ' ' : '') + Math.round(l.percent) + '%').join(' · ') : '';
}

function usageSheet() {
  const u = state.usage; const d = u && u.data;
  const plan = d && d.plan ? d.plan.charAt(0).toUpperCase() + d.plan.slice(1) : '';
  const out = [h('div', { class: 'sheet-title' }, tr('사용량') + (plan ? ' · ' + plan : ''),
    h('button', { class: 'btn small', onclick: () => { fetchUsage(); toast(tr('새로 고치는 중…')); } }, tr('새로 고침')))];
  if (!d) {
    out.push(h('div', { class: 'sheet-note' }, tr('세션이 실행 중일 때 Claude에게서 받아 옵니다. 세션을 시작한 뒤 다시 열어 보세요.')));
    return out;
  }
  if (!d.limits.length) out.push(h('div', { class: 'sheet-note' }, tr('이 계정은 사용량 제한 정보가 없습니다.')));
  for (const l of d.limits) {
    const p = Math.max(0, Math.min(100, l.percent));
    const bar = h('span'); bar.style.width = p + '%'; // CSSOM: the page CSP blocks style attributes
    out.push(h('div', { class: 'usage-row' },
      h('div', { class: 'top' }, h('span', null, limitName(l)), h('span', { class: 'muted' }, fmtReset(l.resetsAt) + '  ' + Math.round(l.percent) + '%')),
      h('div', { class: 'bar ' + pctClass(p) }, bar)));
  }
  out.push(h('div', { class: 'sheet-note' }, (u.stale ? tr('실행 중인 세션이 없어 마지막으로 받은 값입니다') + ' · ' : '') + tr('{ago} 기준', { ago: fmtAgo(u.at) })));
  return out;
}

// ------------------------------------------------------------------ connected services (MCP)

const MCP_STATUS = {
  connected: { name: tr('연결됨'), cls: 'ok' }, pending: { name: tr('연결 중'), cls: 'warn' },
  'needs-auth': { name: tr('인증 필요'), cls: 'warn' }, failed: { name: tr('실패'), cls: 'bad' }, disabled: { name: tr('꺼짐'), cls: 'off' },
};
const CONNECTORS_URL = 'https://claude.ai/settings/connectors';
const mcpLabel = (s) => s.name.replace(/^claude\.ai /, '');
const mcpIsConnector = (s) => s.source === 'claudeai' || s.transport === 'claudeai-proxy';

let mcpBusy = false; let mcpAgain = false; let mcpPendingRetries = 0; let mcpRetryTimer = null;
const mcpActing = new Set(); // server names with an action on the way
const mcpOpen = new Set(); // server names whose tool list is shown

// Another session on screen: the old list must not show (nor its count in the drawer).
function resetMcp() {
  state.mcp = null; clearTimeout(mcpRetryTimer); mcpPendingRetries = 0;
  renderMcpMini();
  if (sheetKind === 'mcp') renderSheet();
}

async function fetchMcp() {
  if (!state.info) return;
  if (mcpBusy) { mcpAgain = true; return; } // asked while a read is on the way: read again after it
  mcpBusy = true;
  const sid = state.sessionId;
  try {
    const r = await api('GET', '/api/mcp' + (sid ? '?' + q({ session: sid }) : ''));
    if (sid === state.sessionId) state.mcp = r; else mcpAgain = true; // the session changed meanwhile
  } catch (e) { if (sheetKind === 'mcp') toast(tr('서비스 목록을 못 받았습니다') + ': ' + e.message); }
  finally { mcpBusy = false; }
  if (mcpAgain) { mcpAgain = false; fetchMcp(); return; }
  renderMcpMini();
  if (sheetKind === 'mcp') renderSheet();
  // Connectors come up a few seconds after a session starts: look again while any is pending.
  clearTimeout(mcpRetryTimer);
  const pending = state.mcp && !state.mcp.stale && (!state.mcp.servers.length || state.mcp.servers.some((s) => s.status === 'pending'));
  if (pending && sheetKind === 'mcp' && mcpPendingRetries < 5) { mcpPendingRetries++; mcpRetryTimer = setTimeout(fetchMcp, 3000); }
}

function renderMcpMini() {
  const m = state.mcp;
  const n = m ? m.servers.filter((s) => s.status === 'connected').length : 0;
  $('#mcp-mini').textContent = m && m.servers.length ? tr('{n}개 연결', { n }) : '';
}

// Toggles and reconnects need the session the list came from, still running, on screen.
function mcpCanAct() {
  const m = state.mcp;
  return Boolean(m && !m.stale && m.sessionId && m.sessionId === state.sessionId && state.status !== 'exited');
}

async function mcpAction(s, action) {
  const sid = state.sessionId;
  if (!mcpCanAct() || mcpActing.has(s.name)) return;
  mcpActing.add(s.name); renderSheet();
  try {
    const r = await api('POST', '/api/sessions/' + sid + '/mcp', { action, name: s.name });
    if (sid === state.sessionId && r.servers) state.mcp = r;
    const now = r.servers && r.servers.find((x) => x.name === s.name); // no list: done, but the re-read failed
    toast(mcpLabel(s) + ': ' + (now ? (MCP_STATUS[now.status] || { name: now.status }).name : tr('완료')));
  } catch (e) { toast(tr('{name} 실패', { name: mcpLabel(s) }) + ': ' + e.message); }
  finally { mcpActing.delete(s.name); }
  renderMcpMini();
  if (sheetKind === 'mcp') renderSheet();
  mcpPendingRetries = 0; setTimeout(fetchMcp, action === 'disable' ? 500 : 2000);
}

function mcpRow(s, canAct) {
  const st = MCP_STATUS[s.status] || { name: s.status, cls: 'off' };
  const busy = mcpActing.has(s.name);
  const btn = (label, action) => h('button', { class: 'btn small', disabled: !canAct || busy, onclick: (e) => { e.stopPropagation(); mcpAction(s, action); } }, busy ? '…' : label);
  let act = null;
  if (s.status === 'connected') act = btn(tr('끄기'), 'disable');
  else if (s.status === 'disabled') act = btn(tr('켜기'), 'enable');
  else if (s.status === 'failed' || s.status === 'pending') act = btn(tr('다시 연결'), 'reconnect');
  else if (s.status === 'needs-auth' && mcpIsConnector(s)) {
    act = h('a', { class: 'btn small', href: CONNECTORS_URL, target: '_blank', rel: 'noopener noreferrer' }, tr('claude.ai에서 연결'));
  }
  const sub = [st.name, s.tools.length ? tr('도구 {n}개', { n: s.tools.length }) : null, mcpIsConnector(s) ? 'claude.ai' : tr('직접 추가')].filter(Boolean).join(' · ');
  const open = mcpOpen.has(s.name) && s.tools.length;
  const row = h('div', { class: 'svc-row', onclick: () => { if (!s.tools.length) return; if (mcpOpen.has(s.name)) mcpOpen.delete(s.name); else mcpOpen.add(s.name); renderSheet(); } },
    h('span', { class: 'svc-dot ' + st.cls }),
    h('div', { class: 'grow' }, h('div', { class: 'main' }, mcpLabel(s)), h('div', { class: 'sub' }, sub),
      s.error ? h('div', { class: 'sub err' }, s.error) : null,
      s.status === 'needs-auth' && !mcpIsConnector(s) ? h('div', { class: 'sub' }, tr('Termux에서 claude를 실행해 /mcp로 인증하세요')) : null),
    act);
  return open ? [row, h('div', { class: 'svc-tools' }, s.tools.join(', '))] : [row];
}

function mcpSheet() {
  const m = state.mcp;
  const out = [h('div', { class: 'sheet-title' }, tr('연결된 서비스'),
    h('button', { class: 'btn small', onclick: () => { mcpPendingRetries = 0; fetchMcp(); toast(tr('새로 고치는 중…')); } }, tr('새로 고침')))];
  if (!m || !m.servers.length) {
    out.push(h('div', { class: 'sheet-note' }, m && m.at
      ? tr('아직 불러오는 중이거나 연결된 서비스가 없습니다. claude.ai의 커넥터 설정에서 지라, 구글 드라이브 같은 서비스를 연결할 수 있습니다.')
      : tr('세션이 실행 중일 때 Claude에게서 받아 옵니다. 세션을 시작한 뒤 다시 열어 보세요.')));
    out.push(h('div', { class: 'sheet-note' }, h('a', { href: CONNECTORS_URL, target: '_blank', rel: 'noopener noreferrer' }, tr('claude.ai 커넥터 설정 열기'))));
    return out;
  }
  const canAct = mcpCanAct();
  const order = { connected: 0, pending: 1, failed: 2, 'needs-auth': 3, disabled: 4 };
  const list = [...m.servers].sort((a, b) => (order[a.status] ?? 5) - (order[b.status] ?? 5));
  for (const s of list) out.push(...mcpRow(s, canAct));
  out.push(h('div', { class: 'sheet-note' },
    m.stale ? tr('실행 중인 세션이 없어 마지막으로 받은 목록입니다') + ' · ' + tr('{ago} 기준', { ago: fmtAgo(m.at) })
      : (canAct ? tr('끄면 이 작업 폴더의 다음 세션에서도 꺼져 있습니다(PC의 Claude Code와 같은 설정). 항목을 누르면 도구 목록이 보입니다.') : tr('다른 세션에서 받은 목록입니다. 켜고 끄려면 그 세션을 여세요.'))));
  out.push(h('div', { class: 'sheet-note' }, tr('새 서비스는') + ' ', h('a', { href: CONNECTORS_URL, target: '_blank', rel: 'noopener noreferrer' }, tr('claude.ai 커넥터 설정')),
    tr('에서 연결하거나 Termux에서 claude mcp add로 추가합니다. 추가한 뒤에는 새 세션부터 쓸 수 있습니다.')));
  return out;
}

// ------------------------------------------------------------------ Claude account (sign in from the app)
//
// The bridge runs `claude auth login` and hands over the sign-in URL. The phone's
// browser opens it; after sign-in the page shows a code, which is pasted here and
// sent back. If the browser hands the code over by itself, the poll sees "done".

const LOGIN_ACTIVE = new Set(['starting', 'waiting', 'checking']);
const AUTH_METHOD_KO = { 'claude.ai': tr('Claude 구독'), console_api_key: 'Console', oauth_token: tr('토큰'), api_key: tr('API 키') };
let authPollTimer = null; let authShown = '';
let loginCode = ''; let loginWanted = false; // loginWanted: "다시 로그인" pressed while signed in

// Every read and every action bumps authSeq; an answer that left before the latest
// change is dropped, so a slow poll cannot put back an older sign-in step.
let authSeq = 0;
async function fetchAuth(fresh) {
  if (!state.info) return;
  const my = ++authSeq;
  const before = state.auth && state.auth.login.state;
  try {
    const r = await api('GET', '/api/auth' + (fresh ? '?fresh=1' : ''));
    if (my !== authSeq) return; // a newer read or action owns the screen
    state.auth = r;
  } catch (e) { if (my === authSeq && sheetKind === 'account') toast(tr('계정 상태를 못 받았습니다') + ': ' + e.message); if (my !== authSeq) return; }
  const a = state.auth;
  if (a && before && before !== 'done' && a.login.state === 'done') {
    loginWanted = false; loginCode = '';
    toast(tr('Claude에 로그인했습니다'));
  }
  renderAuth();
  clearTimeout(authPollTimer);
  if (a && LOGIN_ACTIVE.has(a.login.state) && !document.hidden) authPollTimer = setTimeout(() => fetchAuth(), 2000);
}

function renderAuth() {
  const a = state.auth;
  $('#account-mini').textContent = !a ? '' : a.loggedIn ? (a.subscriptionType ? cap(a.subscriptionType) : tr('로그인됨')) : a.loggedIn === false ? tr('로그인 필요') : '';
  $('#btn-account').classList.toggle('warn', Boolean(a && a.loggedIn === false));
  if (sheetKind !== 'account') return;
  // Re-render only on a change, so a poll does not wipe the code field while typing.
  const key = JSON.stringify([a, loginWanted]);
  if (key === authShown) return;
  authShown = key;
  renderSheet();
}
const cap = (s) => String(s).charAt(0).toUpperCase() + String(s).slice(1);

async function loginStart(method) {
  authSeq++; loginCode = '';
  state.auth = { ...(state.auth || {}), login: { state: 'starting' } };
  renderAuth();
  try {
    const l = await api('POST', '/api/auth/login', method ? { method } : {});
    state.auth = { ...state.auth, login: l };
    if (l.state === 'starting') toast(tr('로그인 주소를 아직 못 받았습니다. 잠시 뒤 다시 확인합니다'));
  } catch (e) { toast(tr('로그인을 시작하지 못했습니다') + ': ' + e.message); }
  fetchAuth(true);
}

async function loginSendCode() {
  const code = loginCode.trim();
  if (!code) { toast(tr('코드를 붙여 넣으세요')); return; }
  authSeq++;
  try {
    const l = await api('POST', '/api/auth/code', { code });
    loginCode = '';
    state.auth = { ...state.auth, login: l };
    renderAuth();
  } catch (e) { toast(tr('코드를 보내지 못했습니다') + ': ' + e.message); }
  fetchAuth();
}

async function loginCancel() {
  authSeq++; loginWanted = false; loginCode = '';
  try { await api('POST', '/api/auth/cancel'); } catch { /* the next read shows the state */ }
  fetchAuth(true);
}

// ------------------------------------------------------------------ update
// Bridge (server + screens), Claude Code and app: no apt, no tools. The bridge downloads its
// new files from the install repo (version.json, hashed); the app restarts it through
// Termux. The app downloads its own APK and the system installer asks the user. Claude Code
// comes in the background (bridge lib/cliupdate.js): running conversations go on, and closing
// this sheet does not stop it.

const upd = { info: null, checking: false, busy: '', note: '' };
function appVer() { try { return JSON.parse((NATIVE && NATIVE.appVersion && NATIVE.appVersion()) || 'null'); } catch { return null; } }
function updState() {
  const i = upd.info; const a = appVer();
  return {
    bridge: Boolean(i && i.bridge.newer),
    claude: Boolean(i && i.claude && i.claude.newer),
    app: Boolean(i && i.app && a && i.app.versionCode > a.versionCode),
    appUnknown: Boolean(NATIVE && !a), // an app older than 0.5.0 cannot tell its version
  };
}
function renderUpdateMini() {
  const u = updState();
  const el = $('#update-mini');
  const j = cliJob();
  el.textContent = j ? 'Claude ' + (cliPct(j) ? cliPct(j) + '%' : '…') : u.bridge || u.app || u.claude ? tr('새 버전') : upd.info ? tr('최신') : '';
  $('#btn-update').classList.toggle('new', u.bridge || u.app || u.claude);
}
async function checkUpdate(quiet) {
  if (upd.checking) return;
  upd.checking = true; if (sheetKind === 'update') renderSheet();
  try { upd.info = await api('GET', '/api/update'); store('pocketUpdateAt', String(Date.now())); upd.note = ''; if (cliJob()) watchCli(); }
  catch (e) { if (!quiet) upd.note = tr('확인하지 못했습니다') + ': ' + e.message; }
  finally { upd.checking = false; renderUpdateMini(); if (sheetKind === 'update') renderSheet(); }
}
async function updateBridgeNow() {
  let live = [];
  try { live = (await api('GET', '/api/sessions')).sessions.filter((s) => s.status !== 'exited'); } catch { /* ask anyway */ }
  const busy = live.filter((s) => s.status === 'busy' || (s.pendingPermissions || []).length);
  if (busy.length && !confirm(tr('작업 중인 세션이 {n}개 있습니다. 브리지를 다시 시작하면 끊깁니다. 계속할까요?', { n: busy.length }))) return;
  upd.busy = 'bridge'; upd.note = tr('브리지 파일을 내려받는 중…'); renderSheet();
  try {
    const r = await api('POST', '/api/update/bridge', {});
    if (!r.updated) { upd.note = tr('이미 최신입니다'); return; }
    if (NATIVE && NATIVE.restartBridge) {
      upd.note = tr('브리지 {v} 설치됨. 다시 시작합니다…', { v: r.version }); renderSheet();
      setTimeout(() => NATIVE.restartBridge(), 600); // the app reloads the page when the bridge is back
    } else {
      upd.note = tr('브리지 {v} 설치됨. Termux에서 pocket-bridge restart 를 실행하면 적용됩니다.', { v: r.version });
    }
  } catch (e) { upd.note = tr('업데이트 실패') + ': ' + e.message; }
  finally { if (upd.busy === 'bridge') upd.busy = ''; renderSheet(); }
}
// ---- Claude Code
const CLI_STEP = { download: tr('내려받는 중'), verify: tr('공식 파일인지 확인하는 중…'), install: tr('설치하는 중…'), check: tr('새 버전이 시작되는지 확인하는 중…') };
// The running job, or null.
function cliJob() { const j = upd.info && upd.info.claude && upd.info.claude.job; return j && CLI_STEP[j.state] ? j : null; }
const cliPct = (j) => (j.state === 'download' && j.total ? Math.floor((j.done || 0) / j.total * 100) : 0);
const toMB = (n) => Math.round((n || 0) / 1048576);
function cliStepText(j) {
  return j.state === 'download' ? `${CLI_STEP.download} ${toMB(j.done)} / ${toMB(j.total)} MB (${cliPct(j)}%)` : CLI_STEP[j.state];
}
async function updateClaudeNow() {
  const c = upd.info.claude;
  if (!confirm(tr('Claude Code {v} 버전을 받습니다{mb}. 모바일 데이터라면 Wi-Fi에서 하는 것이 좋습니다. 계속할까요?', { v: c.latest, mb: c.mb ? tr(' (약 {n}MB)', { n: c.mb }) : '' }))) return;
  upd.note = '';
  try {
    const r = await api('POST', '/api/update/claude', {});
    if (r.updated === false) { await checkUpdate(false); return; } // done meanwhile (another page, the installer)
    cliSet(r); watchCli();
  } catch (e) { upd.note = tr('업데이트 실패') + ': ' + e.message; }
  renderUpdateMini(); if (sheetKind === 'update') renderSheet();
}
async function cancelClaudeUpdate() {
  try { cliSet(await api('DELETE', '/api/update/claude')); } catch (e) { upd.note = e.message; }
  watchCli();
}
function cliSet(j) { if (upd.info && upd.info.claude) upd.info.claude.job = j; }
// Asks how far it is until it ends, sheet open or not.
let cliTimer = null;
function watchCli() {
  if (cliTimer) return;
  let lost = 0;
  const tick = async () => {
    cliTimer = null;
    let j = null;
    try { j = await api('GET', '/api/update/claude'); lost = 0; } catch { if (++lost < 60) { cliTimer = setTimeout(tick, 2000); return; } }
    cliSet(j || { state: 'idle' });
    if (j && CLI_STEP[j.state]) cliTimer = setTimeout(tick, 1000);
    else await cliEnded(j);
    renderUpdateMini(); if (sheetKind === 'update') renderSheet();
  };
  cliTimer = setTimeout(tick, 1000);
}
async function cliEnded(j) {
  if (j && j.state === 'done') {
    upd.info.claude = { ...upd.info.claude, current: j.to, newer: false };
    upd.note = tr('Claude Code {v} 버전으로 바꿨습니다. 새로 여는 대화부터 쓰고, 열려 있는 대화는 닫았다 다시 열면 바뀝니다.', { v: j.to });
    loadModels(); // a new version may bring new models
  } else if (j && j.state === 'failed') upd.note = tr('업데이트 실패') + ': ' + j.error;
  else if (j && j.state === 'cancelled') upd.note = tr('취소했습니다. 받은 데까지는 남아 있어, 다시 누르면 이어서 받습니다.');
  else upd.note = tr('브리지가 다시 시작되어 멈췄습니다. 다시 누르면 받던 곳부터 이어집니다.'); // idle: the job was in the old bridge
  if (sheetKind !== 'update') toast(upd.note);
}
function updateAppNow() {
  const i = upd.info;
  if (!i || !i.app) return;
  if (NATIVE && NATIVE.updateApp) {
    upd.busy = 'app'; upd.note = tr('앱을 내려받는 중…'); renderSheet();
    NATIVE.updateApp(i.app.url, i.app.sha256);
  } else if (NATIVE) {
    // Apps before 0.5.0: the link opens in the phone's browser, which downloads the APK.
    upd.note = tr('브라우저에서 내려받은 FieldWind.apk 를 눌러 설치하세요.'); renderSheet();
    location.assign(i.app.url);
  } else {
    upd.note = tr('휴대폰에서 설치 페이지의 FieldWind.apk 를 받으세요.'); renderSheet();
  }
}
window.pocketOnAppUpdate = function (r) {
  upd.note = r.message || '';
  if (r.state !== 'confirm') upd.busy = '';
  if (sheetKind === 'update') renderSheet(); else if (r.message) toast(r.message);
};
function updateSheet() {
  const i = upd.info; const u = updState(); const a = appVer();
  const out = [h('div', { class: 'sheet-title' }, tr('업데이트'),
    h('button', { class: 'btn small', disabled: upd.checking || Boolean(upd.busy), onclick: () => checkUpdate(false) }, upd.checking ? tr('확인 중…') : tr('다시 확인')))];
  if (!i) { out.push(h('div', { class: 'sheet-note' }, upd.note || (upd.checking ? tr('최신 버전을 확인하는 중…') : ''))); return out; }
  const row = (name, cur, latest, newer, onclick, busy, extra) => h('div', { class: 'svc-row' },
    h('span', { class: 'svc-dot ' + (newer ? 'warn' : 'ok') }),
    h('div', { class: 'grow' }, h('div', { class: 'main' }, name),
      h('div', { class: 'sub' }, newer ? `${cur} → ${latest}` : `${cur} · ` + tr('최신'), extra ? ' · ' + extra : '')),
    newer ? h('button', { class: 'btn small primary', disabled: Boolean(upd.busy), onclick }, busy ? tr('진행 중…') : tr('업데이트')) : null);
  out.push(row(tr('브리지 (서버·화면)'), i.bridge.current, i.bridge.latest, u.bridge, updateBridgeNow, upd.busy === 'bridge', u.bridge ? tr('다시 시작함') : ''));
  const c = i.claude; const j = cliJob();
  if (c) {
    const r = row('Claude Code', c.current || '?', c.latest, c.newer, updateClaudeNow, Boolean(j),
      j ? '' : c.newer ? (u.bridge ? tr('브리지를 먼저 업데이트하세요') : c.mb ? tr('약 {n}MB', { n: c.mb }) : '') : '');
    const b = r.querySelector('button');
    if (b && (j || u.bridge)) b.disabled = true;
    out.push(r);
    const bar = h('i', { class: j && j.state !== 'download' ? 'busy' : '' });
    if (j && j.state === 'download') bar.style.width = cliPct(j) + '%'; // (a style attribute is refused by the page's CSP)
    if (j) out.push(h('div', { class: 'sheet-note upd-cli' }, h('div', { class: 'grow' }, cliStepText(j),
      h('div', { class: 'upd-bar' }, bar)),
    j.canCancel ? h('button', { class: 'btn small', onclick: cancelClaudeUpdate }, tr('취소')) : null));
  }
  if (NATIVE && i.app) {
    if (u.appUnknown) out.push(row(tr('앱'), tr('버전 확인 불가'), i.app.versionName, true, updateAppNow, upd.busy === 'app', tr('브라우저로 받기')));
    else out.push(row(tr('앱'), a.versionName, i.app.versionName, u.app, updateAppNow, upd.busy === 'app'));
  }
  // a failure while this page was closed
  const failed = c && !upd.note && c.newer && c.job && c.job.state === 'failed' ? tr('업데이트 실패') + ': ' + c.job.error : '';
  if (upd.note || failed) out.push(h('div', { class: 'sheet-note' }, upd.note || failed));
  out.push(h('div', { class: 'sheet-note muted' }, c ? tr('개발 도구는 건드리지 않습니다. 브리지, Claude Code, 앱 순서로 업데이트하세요. Claude Code는 FieldWind에서 시험을 마친 버전만 나옵니다.') : tr('apt나 개발 도구 설치 없이 브리지와 앱만 바꿉니다. 브리지를 먼저, 앱은 그다음에 업데이트하세요.')));
  return out;
}

// ------------------------------------------------------------------ changed files (±) and going back
// From Claude Code's own file checkpoints (bridge: /changes, /rewind). Only files changed
// with Claude's Edit/Write tools are known; shell commands are not tracked by the CLI.

const chg = { data: null, sid: null, loading: false, err: '', busy: '', scope: load('pocketChgScope') === 'all' ? 'all' : 'last' };
const CHG_KO = { created: tr('새 파일'), modified: LANG === 'en' ? 'Modified' : '수정', deleted: tr('없어짐'), unknown: tr('확인 불가') };

// Easy mode: a path as the user knows it (inside the conversation's folder), not from /data/…
function easyPath(p) {
  const c = state.sessionCwd;
  return c && p.startsWith(c + '/') ? p.slice(c.length + 1) : shortPath(p);
}
const DIFF_HINT = () => h('div', { class: 'chg-hint' }, tr('빨간 줄은 지워진 내용, 초록 줄은 새로 들어간 내용입니다.'));

function changeError(e) {
  if (e.body && e.body.busy) return tr('Claude가 작업 중입니다. 끝난 뒤 다시 해 주세요.');
  if (e.body && e.body.notRunning) return tr('대화가 실행 중이 아닙니다. 이어가기 후 다시 해 주세요.');
  if (e.body && e.body.unknown) return tr('이 대화 전의 사본이 없어 원래 상태를 알 수 없습니다. 직접 확인해 주세요.');
  if (e.body && e.body.canRewind === false) return tr('이 요청 시점의 파일 기록이 없습니다 (이 기능이 생기기 전의 요청일 수 있습니다).');
  if (e.status === 404) return tr('목록이 바뀌었습니다. 새로 고친 뒤 다시 해 주세요.');
  return tr('실패') + ': ' + e.message;
}

function refreshOpenTabs(paths) { for (const p of paths) { const t = tabFor(p); if (t) checkTab(t); } }

async function loadChanges() {
  const sid = state.sessionId;
  if (!sid) return;
  chg.loading = true; chg.err = ''; if (sheetKind === 'changes') renderSheet();
  try { chg.data = await api('GET', `/api/sessions/${sid}/changes?` + q({ scope: chg.scope })); chg.sid = sid; }
  catch (e) { chg.data = null; chg.err = changeError(e); }
  finally { chg.loading = false; if (sheetKind === 'changes') renderSheet(); }
}

function changesSheet() {
  const out = [h('div', { class: 'sheet-title' }, tr('이 대화에서 바뀐 파일'),
    h('button', { class: 'btn small', disabled: chg.loading, onclick: loadChanges }, chg.loading ? tr('불러오는 중…') : tr('새로 고침')))];
  // the last request only (one turn's review) or the whole conversation
  out.push(h('div', { class: 'seg fx-seg' }, ...[['last', '마지막 요청 이후'], ['all', '대화 전체']].map(([k, label]) =>
    h('button', { class: chg.scope === k ? 'sel' : '', onclick: () => { if (chg.scope === k) return; chg.scope = k; store('pocketChgScope', k); chg.data = null; loadChanges(); } }, tr(label)))));
  const d = chg.sid === state.sessionId ? chg.data : null;
  if (chg.err) out.push(h('div', { class: 'sheet-note err' }, chg.err));
  else if (!d) out.push(h('div', { class: 'sheet-note' }, tr('불러오는 중…')));
  else if (!d.files.length) out.push(h('div', { class: 'sheet-note' }, d.last ? tr('마지막 요청 뒤로 Claude가 바꾼 파일이 없습니다.') : tr('Claude가 바꾼 파일이 없습니다.')));
  else {
    // easy mode: what to do, before the list (the rest of the note stays below)
    if (easyOn()) out.push(h('div', { class: 'sheet-note' }, d.last
      ? tr('Claude가 마지막 요청에서 고친 파일입니다. 하나씩 보고, 마음에 들지 않으면 맨 아래 "이 요청 전으로 모두 되돌리기" 버튼을 누르세요.')
      : tr('Claude가 이 대화에서 고친 파일입니다. 하나씩 보고, 파일마다 "되돌리기"로 고치기 전으로 돌릴 수 있습니다.')));
    out.push(h('button', { class: 'btn primary chg-review', onclick: () => { closeSheet(); reviewChanges(d.files, 0, d.last); } }, tr('차례로 검토 ({n}개)', { n: d.files.length })));
    // The CLI counts lines for the rewind (what going back would add/remove): the other way round for "Claude changed".
    out.push(h('div', { class: 'sheet-note' }, easyOn() ? tr(d.last ? '{n}개 파일 · 마지막 요청 "{text}" 이후' : '{n}개 파일 · 첫 요청 "{text}" 이후', { n: d.files.length, text: (d.since.text || '').slice(0, 30) })
      : tr(d.last ? '{n}개 파일 · 줄 +{add} −{del} · 마지막 요청 "{text}" 이후' : '{n}개 파일 · 줄 +{add} −{del} · 첫 요청 "{text}" 이후', { n: d.files.length, add: d.deletions, del: d.insertions, text: (d.since.text || '').slice(0, 30) })));
    for (const f of d.files) {
      out.push(h('div', { class: 'svc-row chg-row' },
        h('span', { class: 'chg-badge ' + f.status }, CHG_KO[f.status] || f.status),
        h('div', { class: 'grow', onclick: () => openChange(f) }, h('div', { class: 'main' }, baseName(f.path)), h('div', { class: 'sub' }, easyOn() ? easyPath(f.path) : f.path)),
        h('button', { class: 'btn small', onclick: () => openChange(f) }, tr('비교')),
        f.canRevert && !d.last ? h('button', { class: 'btn small', disabled: Boolean(chg.busy), onclick: () => revertChange(f) }, chg.busy === f.path ? '…' : tr('되돌리기')) : null));
    }
    // one file back works to the conversation's start; the last request as a whole goes back together
    out.push(h('div', { class: 'sheet-btns' },
      h('button', { class: 'btn small danger', disabled: Boolean(chg.busy), onclick: () => rewindAsk(d.since.id, d.since.text) }, d.last ? tr('이 요청 전으로 모두 되돌리기') : tr('전부 대화 시작 전으로'))));
  }
  if (state.sessionCwd && !easyOn()) out.push(h('button', { class: 'opt-row', onclick: () => { closeSheet(); openFiles(true); openVcs(state.sessionCwd); } },
    h('span', { class: 'check' }, ''), h('div', { class: 'grow' }, h('div', { class: 'main' }, tr('작업 폴더 전체 변경 (SVN/git)')),
      h('div', { class: 'sub' }, tr('명령으로 바뀐 파일까지 저장소 기준으로 보고, 직접 커밋합니다')))));
  const hasUnknown = Boolean(d && d.files.some((f) => f.status === 'unknown'));
  if (easyOn() && !(d && d.files.length)) return out; // nothing listed: no note to read
  out.push(h('div', { class: 'sheet-note muted' }, easyOn() ? (d.last ? tr('파일 하나씩 되돌리려면 위에서 "대화 전체"를 고르세요.') + ' ' : '')
    + tr('Claude가 프로그램을 실행해서 생긴 파일은 여기 나오지 않습니다. 그런 파일은 📁 폴더에서 보세요.')
    + (hasUnknown ? ' ' + tr('"확인 불가"는 고치기 전 사본이 없는 파일이라 하나씩 되돌릴 수 없습니다.') : '') : tr('Claude가 Edit·Write 도구로 바꾼 파일입니다. 명령(Bash)으로 바뀐 파일은 나오지 않습니다. 대화의 내 메시지를 누르면 그 요청 전으로 되돌릴 수도 있습니다. "확인 불가"는 대화 전 사본이 없는 파일이라 하나씩 되돌리기를 하지 않습니다.')));
  return out;
}

async function openChange(f) {
  const sid = state.sessionId;
  closeSheet();
  const key = 'sess-change:' + f.path;
  const old = state.tabs.find((x) => x.changeKey === key);
  if (old) closeTab(old, true);
  const t = newTab(f.path, 'diff', tr('변경') + ' ' + baseName(f.path));
  t.changeKey = key;
  t.el.append(h('div', { class: 'note' }, tr('불러오는 중…')));
  openFiles(true); showViewer(); activateTab(t);
  try { await loadCM(); } catch { /* plain fallback */ }
  let r;
  try { r = await api('GET', `/api/sessions/${sid}/changes/file?` + q({ path: f.path, scope: chg.scope })); }
  catch (e) { t.el.replaceChildren(h('div', { class: 'note' }, changeError(e))); return; }
  if (r.outside) { t.el.replaceChildren(h('div', { class: 'note' }, tr('허용된 폴더 밖의 파일이라 여기서는 열 수 없습니다.'))); return; }
  if (r.binary || r.tooBig) { t.el.replaceChildren(h('div', { class: 'note' }, r.binary ? tr('바이너리 파일이라 비교할 수 없습니다.') : tr('파일이 커서(1 MB 넘음) 비교할 수 없습니다.'))); return; }
  t.title = (r.base === 'last' ? tr('마지막 요청 전 → 지금') : tr('대화 시작 전 → 지금')) + ' · ' + (easyOn() ? easyPath(f.path) : f.path) + (r.created ? ' ' + tr('(새 파일)') : '') + (r.unknown ? ' ' + tr('(이전 사본 없음)') : '') + (r.after == null ? ' ' + tr('(지금은 없음)') : '');
  t.el.replaceChildren();
  if (easyOn()) t.el.append(DIFF_HINT());
  const host = h('div', { class: 'ed-host' }); t.el.append(host);
  t.diff = makeDiff(host, r.before || '', r.after || '', f.path);
  renderBar();
}

// One tab for going through changed files one by one: ◀ ▶ (or a swipe on its bar) and the diff
// of each. load(f) → { before, after, tooBig, binary, outside }; act(f) → an extra button or null.
async function reviewTab(key, title, files, i, load, act, label) {
  const old = state.tabs.find((x) => x.changeKey === key);
  if (old) closeTab(old, true);
  const t = newTab(key, 'diff', title);
  t.changeKey = key;
  openFiles(true); showViewer(); activateTab(t);
  try { await loadCM(); } catch { /* plain fallback */ }
  const show = async (k) => {
    if (!files.length) { closeTab(t, true); return; }
    i = (k + files.length) % files.length;
    const f = files[i];
    if (t.diff) { t.diff.destroy(); t.diff = null; }
    const nav = h('div', { class: 'chg-nav' },
      h('button', { class: 'btn small', onclick: () => show(i - 1) }, '◀'),
      h('div', { class: 'grow' }, h('div', { class: 'main' }, (i + 1) + '/' + files.length + ' · ' + baseName(f.path) + ' ', f.badge ? h('span', { class: 'chg-badge ' + (f.status || '') }, f.badge) : null), h('div', { class: 'sub mono' }, easyOn() ? easyPath(f.path) : shortPath(f.path))),
      act ? act(f, () => { files.splice(i, 1); show(i); }) : null,
      h('button', { class: 'btn small', onclick: () => show(i + 1) }, '▶'));
    let x0 = null;
    nav.addEventListener('touchstart', (e) => { x0 = e.touches[0].clientX; }, { passive: true });
    nav.addEventListener('touchend', (e) => { if (x0 == null) return; const dx = e.changedTouches[0].clientX - x0; x0 = null; if (Math.abs(dx) > 60) show(dx < 0 ? i + 1 : i - 1); });
    t.el.replaceChildren(nav, h('div', { class: 'note' }, tr('불러오는 중…')));
    let r;
    try { r = await load(f); } catch (e) { t.el.replaceChildren(nav, h('div', { class: 'note' }, e.message)); return; }
    if (files[i] !== f) return; // moved on meanwhile
    if (r.outside || r.binary || r.tooBig) { t.el.replaceChildren(nav, h('div', { class: 'note' }, r.outside ? tr('허용된 폴더 밖의 파일이라 여기서는 열 수 없습니다.') : r.binary ? tr('바이너리 파일이라 비교할 수 없습니다.') : tr('파일이 커서(1 MB 넘음) 비교할 수 없습니다.'))); return; }
    t.title = (typeof label === 'function' ? label(f) : label) + ' · ' + (easyOn() ? easyPath(f.path) : f.path);
    const host = h('div', { class: 'ed-host' });
    t.el.replaceChildren(...[nav, easyOn() ? DIFF_HINT() : null, host].filter(Boolean));
    t.diff = makeDiff(host, r.before || '', r.after || '', f.path);
    renderBar();
  };
  await show(i);
}

// The conversation's changed files, one by one (conversation start → now); a file can be put
// back from the whole-conversation list.
function reviewChanges(files, i, last) {
  const sid = state.sessionId;
  const list = files.map((f) => ({ ...f, badge: CHG_KO[f.status] || f.status }));
  return reviewTab('sess-review', tr('변경 검토'), list, i,
    (f) => api('GET', `/api/sessions/${sid}/changes/file?` + q({ path: f.path, scope: last ? 'last' : 'all' })).then((r) => { f.base = r.base; return r; }).catch((e) => { throw new Error(changeError(e)); }),
    (f, gone) => (f.canRevert && !last ? h('button', { class: 'btn small', onclick: async () => { await revertChange(f); gone(); } }, tr('되돌리기')) : null),
    (f) => (f.base === 'last' ? tr('마지막 요청 전 → 지금') : last ? tr('대화 시작 전 → 지금 (요청 직전 사본 없음)') : tr('대화 시작 전 → 지금')));
}

async function revertChange(f) {
  const msg = f.status === 'created'
    ? tr('{name} 은(는) 이 대화에서 Claude가 새로 만든 파일입니다. 치울까요? (브리지 휴지통 ~/.pocket-bridge/trash 로 옮기며 30일 동안 보관합니다)', { name: baseName(f.path) })
    : tr('{name} 을(를) 이 대화를 시작하기 전 내용으로 되돌릴까요?', { name: baseName(f.path) });
  if (!confirm(`${msg}\n\n${f.path}\n\n` + tr('다음 메시지에서 Claude에게 되돌린 사실을 알려 줍니다.'))) return;
  chg.busy = f.path; renderSheet();
  try { await api('POST', `/api/sessions/${state.sessionId}/changes/revert`, { path: f.path }); toast(tr('되돌렸습니다')); }
  catch (e) { toast(changeError(e)); }
  finally { chg.busy = ''; await loadChanges(); }
}

async function rewindAsk(id, text, btn) {
  if (!state.sessionId || state.status === 'exited') { toast(tr('대화를 이어간 뒤에 되돌릴 수 있습니다')); return; }
  const sid = state.sessionId;
  if (btn) btn.disabled = true;
  try {
    const d = await api('POST', `/api/sessions/${sid}/rewind`, { id, dryRun: true });
    const files = d.filesChanged || [];
    if (!files.length) { toast(tr('이 요청 뒤로 바뀐 파일이 없습니다')); return; }
    const list = files.slice(0, 8).map((f) => '· ' + shortPath(f)).join('\n') + (files.length > 8 ? '\n… ' + tr('외 {n}개', { n: files.length - 8 }) : '');
    if (!confirm(tr('"{text}" 요청 직전 상태로 파일 {n}개를 되돌립니다 (그 뒤로 바뀐 줄 +{add} −{del}).', { text: String(text || '').slice(0, 40), n: files.length, add: d.deletions || 0, del: d.insertions || 0 })
      + `\n\n${list}\n\n` + tr('대화 내용은 그대로 남고, 다음 메시지에서 Claude에게 되돌린 사실을 알려 줍니다. 명령(Bash)으로 바뀐 파일은 되돌리지 않습니다.') + '\n\n' + tr('계속할까요?'))) return;
    const r = await api('POST', `/api/sessions/${sid}/rewind`, { id });
    toast(tr('파일 {n}개를 되돌렸습니다', { n: r.files.length }));
    for (const o of log().querySelectorAll('.msg-acts')) o.remove();
  } catch (e) { toast(changeError(e)); }
  finally { if (btn) btn.disabled = false; }
}

// ------------------------------------------------------------------ 상태 점검
// The bridge checks network, clock, login, limits, disk, memory, sessions and version;
// the app adds what only Android knows (notifications, battery optimisation).

const doc = { data: null, running: false, err: '', at: 0 };
const DOC_DOT = { ok: 'ok', warn: 'warn', fail: 'bad', info: 'off' };
const DOC_ICON = { ok: '✅', warn: '⚠️', fail: '❌', info: 'ℹ️' };
const FIX_LABEL = { login: tr('로그인'), update: tr('업데이트'), usage: tr('사용량'), 'lsp-stop': tr('언어 서버 끄기'), sessions: tr('대화 보기'), tools: tr('도구 관리'),
  'n-notif': tr('켜기'), 'n-batt-app': tr('제외하기'), 'n-batt-termux': tr('설정 열기') };

function nativeHealth() { try { return JSON.parse((NATIVE && NATIVE.healthInfo && NATIVE.healthInfo()) || 'null'); } catch { return null; } }

function nativeChecks() {
  const n = nativeHealth();
  if (!n) return [];
  const out = [{ id: 'n-notif', label: tr('알림'), status: n.notifications ? 'ok' : 'warn',
    detail: n.notifications ? tr('다른 앱을 쓰는 동안에도 승인 요청과 작업 완료를 알려 줍니다') : tr('꺼져 있습니다. 다른 앱을 쓰는 동안 승인 요청을 놓칠 수 있습니다.'), fix: n.notifications ? null : 'n-notif' },
  { id: 'n-batt-app', label: tr('배터리 최적화 (FieldWind)'), status: n.batteryApp ? 'ok' : 'warn',
    detail: n.batteryApp ? tr('제외됨') : tr('최적화 대상이면 화면이 꺼진 동안 알림이 늦거나 오지 않을 수 있습니다.'), fix: n.batteryApp ? null : 'n-batt-app' }];
  if (n.batteryTermux != null) {
    out.push({ id: 'n-batt-termux', label: tr('배터리 최적화 (Termux)'), status: n.batteryTermux ? 'ok' : 'warn',
      detail: n.batteryTermux ? tr('제외됨') : tr('최적화 대상이면 Android가 Termux(브리지·Claude)를 멈출 수 있습니다. Termux를 "제한 없음"으로 두세요.'), fix: n.batteryTermux ? null : 'n-batt-termux' });
  }
  out.push({ id: 'n-app', label: tr('앱'), status: 'info', detail: `FieldWind ${n.app || '?'} · Android ${n.android || '?'}${n.termux ? ' · Termux ' + n.termux : ''}` });
  return out;
}

function doctorAll() { return [...nativeChecks(), ...((doc.data && doc.data.checks) || [])]; }

function renderDoctorMini() {
  if (!doc.data) return;
  const all = doctorAll();
  const bad = all.filter((c) => c.status === 'fail').length; const warn = all.filter((c) => c.status === 'warn').length;
  $('#doctor-mini').textContent = bad ? tr('문제 {n}', { n: bad }) : warn ? tr('주의 {n}', { n: warn }) : tr('정상');
  $('#btn-doctor').classList.toggle('new', bad + warn > 0);
}

async function runDoctor() {
  if (doc.running) return;
  doc.running = true; doc.err = ''; if (sheetKind === 'doctor') renderSheet();
  try { doc.data = await api('GET', '/api/doctor'); doc.at = Date.now(); }
  catch (e) { doc.err = tr('브리지에 물어보지 못했습니다') + ': ' + e.message; }
  finally { doc.running = false; renderDoctorMini(); if (sheetKind === 'doctor') renderSheet(); }
}

function doctorFixAvailable(f) {
  if (f.startsWith('n-')) return Boolean(NATIVE && NATIVE.fixSetting);
  if (f === 'tools') return Boolean(NATIVE && NATIVE.openTools);
  return Boolean(FIX_LABEL[f]);
}

async function doctorFix(f) {
  switch (f) {
    case 'login': openAccount(); break;
    case 'update': closeSheet(); $('#btn-update').click(); break;
    case 'usage': openSheet('usage', $('#btn-usage')); fetchUsage(); break;
    case 'sessions': closeSheet(); openDrawer(true); refreshSessions(); break;
    case 'tools': NATIVE.openTools(); break;
    case 'lsp-stop':
      try { const r = await api('POST', '/api/lsp/stopall', {}); toast(tr('언어 서버 {n}개를 껐습니다', { n: r.stopped })); } catch (e) { toast(e.message); }
      runDoctor(); break;
    case 'n-notif': NATIVE.fixSetting('notifications'); break;
    case 'n-batt-app': NATIVE.fixSetting('battery-app'); break;
    case 'n-batt-termux': NATIVE.fixSetting('battery-termux'); break;
    default: break;
  }
}

async function restartBridgeAsk() {
  let busy = [];
  try { busy = (await api('GET', '/api/sessions')).sessions.filter((s) => s.status === 'busy' || (s.pendingPermissions || []).length); } catch { /* ask anyway */ }
  if (!confirm((busy.length ? tr('작업 중인 대화가 {n}개 있습니다.', { n: busy.length }) + ' ' : '') + tr('브리지를 다시 시작할까요? 실행 중인 대화는 끊기지만, 내용은 남아 있어 이어가기로 계속할 수 있습니다.'))) return;
  closeSheet();
  NATIVE.restartBridge(); // the app reloads the page when the bridge is back
}

function copyDoctor() {
  const lines = doctorAll().map((c) => `${DOC_ICON[c.status] || ''} ${c.label}: ${c.detail}`);
  copyText(tr('FieldWind 상태 점검') + ` (${new Date(doc.at || Date.now()).toLocaleString(LANG === 'ko' ? 'ko-KR' : undefined)})\n` + lines.join('\n'));
}

function doctorSheet() {
  const out = [h('div', { class: 'sheet-title' }, tr('상태 점검'), h('span', { class: 'title-btns' },
    h('button', { class: 'btn small', disabled: doc.running || !doc.data, onclick: copyDoctor }, tr('복사')),
    h('button', { class: 'btn small', disabled: doc.running, onclick: runDoctor }, doc.running ? tr('점검 중…') : tr('다시 점검'))))];
  if (doc.err) out.push(h('div', { class: 'sheet-note err' }, doc.err));
  if (!doc.data && doc.running) out.push(h('div', { class: 'sheet-note' }, tr('휴대폰과 브리지를 점검하는 중… (길면 30초)')));
  const all = doctorAll();
  if (doc.data) {
    const bad = all.filter((c) => c.status === 'fail').length; const warn = all.filter((c) => c.status === 'warn').length;
    out.push(h('div', { class: 'doc-sum ' + (bad ? 'bad' : warn ? 'warn' : 'ok') },
      bad ? (warn ? tr('문제 {bad}개, 주의 {warn}개가 있습니다. 오른쪽 버튼이 있는 것부터 고쳐 보세요.', { bad, warn }) : tr('문제 {bad}개가 있습니다. 오른쪽 버튼이 있는 것부터 고쳐 보세요.', { bad }))
        : warn ? tr('주의할 점이 {n}개 있습니다.', { n: warn }) : tr('모두 정상입니다.')));
  }
  const order = { fail: 0, warn: 1, ok: 2, info: 3 };
  const list = h('div', { class: 'doc-list' }); // two columns on a wide screen (CSS), so the dozen rows fit
  out.push(list);
  for (const c of [...all].sort((a, b) => order[a.status] - order[b.status])) {
    const can = c.fix && doctorFixAvailable(c.fix);
    list.append(h('div', { class: 'svc-row doc-row' },
      h('span', { class: 'svc-dot ' + (DOC_DOT[c.status] || 'off') }),
      h('div', { class: 'grow' }, h('div', { class: 'main' }, c.label), h('div', { class: 'sub' + (c.status === 'fail' ? ' err' : '') }, c.detail)),
      can ? h('button', { class: 'btn small' + (c.status === 'fail' ? ' primary' : ''), onclick: () => doctorFix(c.fix) }, FIX_LABEL[c.fix]) : null));
  }
  if (NATIVE && NATIVE.restartBridge) {
    out.push(h('div', { class: 'sheet-sep' }), h('div', { class: 'sheet-btns' }, h('button', { class: 'btn small', onclick: restartBridgeAsk }, tr('브리지 다시 시작'))),
      h('div', { class: 'sheet-note muted' }, tr('대화가 응답하지 않거나 화면이 이상할 때 써 보세요. 브리지가 아예 꺼지면 앱이 처음 화면에서 다시 켜 줍니다.')));
  }
  if (doc.at) out.push(h('div', { class: 'sheet-note muted' }, tr('점검 시각 {time} · "복사"로 결과를 다른 사람에게 보낼 수 있습니다', { time: fmtClock(new Date(doc.at)) })));
  return out;
}

// From the app: a tapped notification opens its session; settings changed outside the page.
window.pocketOpenSession = function (id) {
  if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/.test(id)) return;
  if (!state.info) { state.pendingOpen = id; return; } // the page is still starting: start() opens it
  closeOverlays();
  if (id !== state.sessionId) connect(id);
};
window.pocketHealthChanged = function () { renderDoctorMini(); if (sheetKind === 'doctor') renderSheet(); };

function accountSheet() {
  const a = state.auth;
  const out = [h('div', { class: 'sheet-title' }, tr('Claude 계정'),
    h('button', { class: 'btn small', onclick: () => { fetchAuth(true); toast(tr('새로 고치는 중…')); } }, tr('새로 고침')))];
  if (!a) { out.push(h('div', { class: 'sheet-note' }, tr('계정 상태를 확인하는 중…'))); return out; }
  const l = a.login || { state: 'idle' };
  if (a.loggedIn) {
    const org = a.orgName && !/'s Organization$/.test(a.orgName) ? a.orgName : null; // the default personal org says nothing new
    const sub = [a.subscriptionType ? tr('{plan} 플랜', { plan: cap(a.subscriptionType) }) : null, AUTH_METHOD_KO[a.authMethod] || a.authMethod, org].filter(Boolean).join(' · ');
    out.push(h('div', { class: 'svc-row' }, h('span', { class: 'svc-dot ok' }),
      h('div', { class: 'grow' }, h('div', { class: 'main' }, a.email || tr('로그인됨')), h('div', { class: 'sub' }, sub)),
      LOGIN_ACTIVE.has(l.state) || loginWanted ? null : h('button', { class: 'btn small', onclick: () => { loginWanted = true; renderAuth(); } }, tr('다시 로그인'))));
    if (l.state === 'done' && state.sessionId) {
      out.push(h('div', { class: 'sheet-note' }, tr('로그인 전에 시작한 세션은 예전 계정 상태 그대로입니다.') + ' ',
        h('button', { class: 'btn small', onclick: () => { closeSheet(); startNew(currentCwd()); } }, tr('새 세션'))));
    }
    if (!loginWanted && !LOGIN_ACTIVE.has(l.state)) return out;
  } else if (a.loggedIn === false) {
    out.push(h('div', { class: 'svc-row' }, h('span', { class: 'svc-dot bad' }),
      h('div', { class: 'grow' }, h('div', { class: 'main' }, tr('로그인되어 있지 않습니다')), h('div', { class: 'sub' }, tr('로그인해야 Claude와 대화할 수 있습니다')))));
  } else {
    out.push(h('div', { class: 'sheet-note' }, tr('상태를 확인하지 못했습니다') + (a.error ? ': ' + a.error : '')));
  }
  out.push(h('div', { class: 'sheet-sep' }), ...loginSteps(l));
  return out;
}

// The CLI's usual answers in Korean; anything else is shown as it came.
function loginMsgKo(m) {
  if (/full code|including the #/i.test(m)) return tr('코드가 잘렸습니다. 가운데 # 을 포함해 전체를 복사해 붙여 넣으세요.');
  if (/wasn.t accepted|expired|already used/i.test(m)) return tr('코드가 맞지 않거나 만료되었습니다. 다시 로그인해 새 코드를 받으세요.');
  if (/within 10 minutes/i.test(m)) return tr('10분 안에 코드를 받지 못했습니다.');
  if (/did not finish/i.test(m)) return tr('로그인이 끝나지 않았습니다.');
  return m;
}

function loginSteps(l) {
  if (l.state === 'starting') return [h('div', { class: 'sheet-note' }, tr('로그인 주소를 받는 중…'))];
  if (l.state === 'checking') return [h('div', { class: 'sheet-note' }, tr('확인 중…'))];
  if (l.state === 'waiting') {
    const input = h('input', { class: 'code-input', type: 'text', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', placeholder: tr('여기에 코드 붙여넣기'),
      oninput: (e) => { loginCode = e.target.value; }, onkeydown: (e) => { if (e.key === 'Enter' && !e.isComposing) loginSendCode(); } });
    input.value = loginCode;
    return [
      l.message ? h('div', { class: 'sheet-note err' }, loginMsgKo(l.message)) : null,
      h('div', { class: 'login-step' }, h('span', { class: 'num' }, '1'), h('div', { class: 'grow' }, tr('브라우저에서 Claude 계정으로 로그인하고 승인합니다.')),
        h('a', { class: 'btn small primary', href: l.url, target: '_blank', rel: 'noopener noreferrer' }, tr('브라우저 열기'))),
      h('div', { class: 'login-step' }, h('span', { class: 'num' }, '2'), h('div', { class: 'grow' }, tr('화면에 나온 코드를 복사해 아래에 붙여 넣습니다. 브라우저가 알아서 끝내면 이 화면이 저절로 바뀝니다.'))),
      h('div', { class: 'code-row' }, input, h('button', { class: 'btn small primary', onclick: loginSendCode }, tr('확인'))),
      h('div', { class: 'sheet-note' }, h('button', { class: 'btn small', onclick: loginCancel }, tr('취소')), '  ' + tr('10분 안에 마쳐야 합니다')),
    ].filter(Boolean); // spread into the sheet's children: a null there would show as the word "null"
  }
  const out = [];
  // A cancel needs no note: the person pressed it (or it was an earlier attempt).
  const why = { failed: tr('로그인하지 못했습니다'), timeout: tr('시간이 지나 로그인을 멈췄습니다') }[l.state];
  if (why) out.push(h('div', { class: 'sheet-note err' }, why + (l.message ? ' — ' + loginMsgKo(l.message) : '')));
  out.push(h('div', { class: 'login-actions' },
    h('button', { class: 'btn primary', onclick: () => loginStart('claudeai') }, why ? tr('다시 로그인') : tr('Claude 구독으로 로그인')),
    h('button', { class: 'btn small', onclick: () => loginStart('console') }, tr('Console(API) 계정'))));
  if (state.auth && state.auth.loggedIn) out.push(h('div', { class: 'sheet-note' }, h('button', { class: 'btn small', onclick: () => { loginWanted = false; renderAuth(); } }, tr('그만두기')), '  ' + tr('새로 로그인하면 지금 계정을 대신합니다')));
  else out.push(h('div', { class: 'sheet-note' }, tr('Pro·Max 구독이면 위 버튼, API 요금제라면 Console을 고르세요.')));
  return out;
}
