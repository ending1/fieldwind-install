// FieldWind web UI: File browser actions, like a desktop file explorer: long-press (right-click
// on a PC) menus, selection, cut/copy/paste, rename, delete to the trash, properties, sorting.
// One of several classic scripts (ui/js/, order in index.html) sharing one global scope.
'use strict';

const fx = {
  path: null, parent: null, entries: [], // the open folder as the bridge listed it
  sel: new Set(), selMode: false, // selected names
  clip: null, // { paths, move, from }
  view: null, // the sheet's content: () => nodes
  versioned: {}, // files saved over from another app: path -> backups kept ([이전 판])
};
const FX_SORTS = [['name', '이름'], ['mtime', '수정한 날짜'], ['type', '유형'], ['size', '크기']];
function fxPrefs() {
  let p = {}; try { p = JSON.parse(load('pocketFileView') || '{}'); } catch { /* reset */ }
  return { by: FX_SORTS.some(([k]) => k === p.by) ? p.by : 'name', desc: Boolean(p.desc), hidden: p.hidden !== false };
}
function fxSavePrefs(change) { store('pocketFileView', JSON.stringify({ ...fxPrefs(), ...change })); renderFileList(); }

const fxJoin = (dir, name) => dir.replace(/\/$/, '') + '/' + name;
const fxIsDir = (e) => e.type === 'dir' || e.type === 'dir-link';
const fxSize = (n) => (n >= 1073741824 ? (n / 1073741824).toFixed(1) + ' GB' : fmtSize(n));
const fxExt = (n) => { const i = n.lastIndexOf('.'); return i > 0 ? n.slice(i + 1).toLowerCase() : ''; };

function fxSorted() {
  const { by, desc, hidden } = fxPrefs();
  // easy mode: the start folders' CLAUDE.md (instructions for Claude) is not shown
  const list = fx.entries.filter((e) => (hidden || !e.name.startsWith('.')) && !(typeof easyOn === 'function' && easyOn() && e.name === 'CLAUDE.md'));
  const cmpName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  const key = {
    name: cmpName,
    mtime: (a, b) => (a.mtime - b.mtime) || cmpName(a, b),
    size: (a, b) => (a.size - b.size) || cmpName(a, b),
    type: (a, b) => fxExt(a.name).localeCompare(fxExt(b.name)) || cmpName(a, b),
  }[by];
  // Folders stay on top, as in Explorer; the order applies inside each group.
  return list.sort((a, b) => (fxIsDir(b) - fxIsDir(a)) || (desc ? -key(a, b) : key(a, b)));
}

// Called by openDir with a fresh listing.
function fxShow(r) {
  if (fx.path !== r.path) { fx.sel.clear(); fx.selMode = false; }
  fx.path = r.path; fx.parent = r.parent; fx.entries = r.entries;
  for (const n of [...fx.sel]) if (!r.entries.some((e) => e.name === n)) fx.sel.delete(n);
  renderFileList();
}

// A tap opens (or selects in selection mode); a long press or a right-click opens the menu.
function fxPress(el, onTap, onMenu) {
  let timer = null; let fired = false; let sx = 0; let sy = 0; let startTarget = null;
  const menu = (e) => { if (fired) return; fired = true; clearTimeout(timer); timer = null; if (navigator.vibrate) navigator.vibrate(15); onMenu(e); };
  el.addEventListener('pointerdown', () => { fired = false; });
  el.addEventListener('touchstart', (e) => {
    const t = e.touches[0]; sx = t.clientX; sy = t.clientY; startTarget = e.target;
    timer = setTimeout(() => menu({ target: startTarget, clientX: sx, clientY: sy, touch: true }), 480);
  }, { passive: true });
  el.addEventListener('touchmove', (e) => { const t = e.touches[0]; if (timer && Math.hypot(t.clientX - sx, t.clientY - sy) > 10) { clearTimeout(timer); timer = null; } }, { passive: true });
  el.addEventListener('touchend', (e) => { clearTimeout(timer); timer = null; if (fired) e.preventDefault(); });
  el.addEventListener('touchcancel', () => { clearTimeout(timer); timer = null; });
  el.addEventListener('contextmenu', (e) => { e.preventDefault(); e.stopPropagation(); menu(e); });
  el.addEventListener('click', (e) => { if (fired) { fired = false; return; } onTap(e); });
}

function renderFileList() {
  const list = $('#file-list');
  if (!fx.path) return;
  const shown = fxSorted();
  const hiddenCount = fx.entries.length - shown.length;
  list.replaceChildren(...shown.map((e) => {
    const isDir = fxIsDir(e);
    const full = fxJoin(fx.path, e.name);
    const on = fx.sel.has(e.name);
    const row = h('div', { class: 'entry' + (on ? ' sel' : '') + (e.name.startsWith('.') ? ' dim' : ''), tabindex: '-1', 'data-name': e.name },
      fx.selMode ? h('span', { class: 'ck' + (on ? ' on' : '') }, on ? '✓' : '') : null,
      h('span', { class: 'icon' }, isDir ? '📁' : '📄'),
      h('span', { class: 'name' }, e.name + (e.type.endsWith('link') ? ' ↪' : '')),
      h('span', { class: 'meta' }, isDir ? '' : fmtSize(e.size), h('br'), e.mtime ? fmtTime(e.mtime) : ''));
    fxPress(row, (ev) => {
      if (fx.selMode || ev.ctrlKey || ev.metaKey) { fxToggle(e.name); return; }
      if (isDir) openDir(full); else openFile(full, e.size);
    }, (ev) => {
      if (!fx.sel.has(e.name)) { if (!fx.selMode) fx.sel.clear(); fx.sel.add(e.name); }
      renderFileList();
      openFxMenu(fx.sel.size > 1 ? fxSelMenu() : fxItemMenu(e), fxAnchor(ev) || row);
    });
    return row;
  }));
  if (!shown.length) list.append(h('div', { class: 'sys' }, hiddenCount ? tr('숨긴 항목만 있습니다') : tr('빈 폴더')));
  renderFileBar(shown.length, hiddenCount);
  if (typeof vcsMarkList === 'function') vcsMarkList(fx.path); // vcs.js: M / ? marks, cached a few seconds
}

// A right-click places the menu at the pointer on a wide screen.
function fxAnchor(ev) {
  if (!isWide() || ev.touch) return null;
  const a = h('span', { class: 'fx-anchor' }); a.style.left = ev.clientX + 'px'; a.style.top = ev.clientY + 'px';
  document.body.append(a); setTimeout(() => a.remove(), 2000);
  return a;
}

function fxToggle(name) {
  if (fx.sel.has(name)) fx.sel.delete(name); else fx.sel.add(name);
  fx.selMode = fx.sel.size > 0;
  renderFileList();
}
function fxSelectAll() { fxSorted().forEach((e) => fx.sel.add(e.name)); fx.selMode = true; renderFileList(); }
function fxClearSel() { fx.sel.clear(); fx.selMode = false; renderFileList(); }
const fxSelPaths = () => [...fx.sel].map((n) => fxJoin(fx.path, n));

function renderFileBar(count, hiddenCount) {
  const bar = $('#file-bar');
  const { by, desc } = fxPrefs();
  const sortName = tr(FX_SORTS.find(([k]) => k === by)[1]) + (desc ? ' ▼' : ' ▲');
  if (fx.selMode) {
    const n = fx.sel.size;
    bar.replaceChildren(
      h('button', { class: 'btn small', title: tr('선택 해제'), onclick: fxClearSel }, '✕'),
      h('span', { class: 'fx-count' }, tr('{n}개 선택', { n })),
      h('button', { class: 'btn small', disabled: !n, onclick: () => fxCut(fxSelPaths(), true) }, tr('잘라내기')),
      h('button', { class: 'btn small', disabled: !n, onclick: () => fxCut(fxSelPaths(), false) }, tr('복사')),
      h('button', { class: 'btn small danger', disabled: !n, onclick: () => fxDelete(fxSelPaths()) }, tr('삭제')),
      h('button', { class: 'btn small', title: tr('더 보기'), onclick: (e) => openFxMenu(fxSelMenu(), e.currentTarget) }, '⋯'));
  } else {
    bar.replaceChildren(
      h('button', { class: 'btn small', title: tr('바로가기·최근 파일'), onclick: (e) => fxPlaces(e.currentTarget) }, '★'),
      h('button', { class: 'btn small', title: tr('정렬'), onclick: (e) => openFxMenu(fxSortMenu(), e.currentTarget) }, '⇅ ' + sortName),
      h('span', { class: 'fx-count muted' }, tr('항목 {n}개', { n: count }) + (hiddenCount ? ' · ' + tr('숨긴 항목 {n}개', { n: hiddenCount }) : '')),
      ...(fx.vcs ? [h('button', { class: 'btn small vcs-btn', title: tr('버전 관리: 바뀐 파일, 비교, 커밋'), onclick: () => openVcs(fx.path) }, (fx.vcs.kind === 'svn' ? 'SVN' : 'git') + (fx.vcs.files.length ? ' ' + fx.vcs.files.length : ' ✓'))] : []), // replaceChildren would print a null
      h('button', { class: 'btn small', title: tr('선택'), onclick: () => { fx.selMode = true; renderFileList(); } }, tr('선택')),
      h('button', { class: 'btn small', title: tr('이 폴더 메뉴'), onclick: (e) => openFxMenu(fxFolderMenu(), e.currentTarget) }, '⋯'));
  }
  const clip = $('#clip-bar');
  if (fx.clip) {
    clip.classList.remove('hidden');
    clip.replaceChildren(h('span', { class: 'grow' }, tr(fx.clip.move ? '{n}개 잘라냄' : '{n}개 복사함', { n: fx.clip.paths.length })),
      h('button', { class: 'btn small primary', onclick: () => fxPaste(fx.path) }, tr('여기에 붙여넣기')),
      h('button', { class: 'btn small', onclick: () => { fx.clip = null; renderFileList(); } }, tr('취소')));
  } else clip.classList.add('hidden');
}

// ------------------------------------------------------------------ menus (a bottom sheet; a popover when wide)

function openFxMenu(view, anchor) { fx.view = view; openSheet('fx', anchor); }
function fxSheet() { return fx.view ? fx.view().filter((x) => x != null && x !== false) : []; }
function fxItems(title, sub, items) {
  return () => [h('div', { class: 'sheet-title' }, h('span', { class: 'sess-menu-name' }, title), sub ? h('span', { class: 'muted' }, sub) : null),
    ...items.filter(Boolean).map((it) => it === '-' ? h('div', { class: 'fx-sep' }) : h('button', { class: 'opt-row' + (it.danger ? ' danger' : ''), disabled: it.disabled, onclick: () => { if (!it.keep) closeSheet(); it.fn(); } },
      h('span', { class: 'check' }, it.check ? '✓' : ''), h('div', { class: 'grow' }, h('div', { class: 'main' }, it.label), it.sub ? h('div', { class: 'sub' }, it.sub) : null),
      it.key ? h('span', { class: 'muted fx-key' }, it.key) : null))];
}

function fxItemMenu(e) {
  const isDir = fxIsDir(e); const full = fxJoin(fx.path, e.name);
  return fxItems(e.name, isDir ? tr('폴더') : fxSize(e.size), [
    { label: tr('열기'), fn: () => { fxClearSel(); if (isDir) openDir(full); else openFile(full, e.size); } },
    !isDir && canView(full) ? { label: tr('보기'), sub: tr('만든 페이지를 앱 안 브라우저로 엽니다'), fn: () => { fxClearSel(); viewFile(full); } } : null,
    !isDir && canRun(full) ? { label: tr('실행'), sub: tr('이 프로그램을 실행하고 결과를 보여 줍니다'), fn: () => { fxClearSel(); runFile(full); } } : null,
    !isDir ? { label: NATIVE ? tr('다른 앱으로 열기') : tr('내려받기'), fn: () => openExternal(full) } : null,
    isDir && !easyOn() ? { label: tr('서버에 폴더째 올리기…'), sub: tr('안의 파일을 같은 구조로 서버 폴더에 (classes, exploded 앱). 한 번에 바꿔 넣고, 있던 파일은 서버에 백업'), fn: () => { fxClearSel(); rmUploadSheet(null, { folder: full }); } } : null,
    !isDir && !easyOn() ? { label: tr('서버에 올리기…'), sub: tr('빌드 결과(war, class)나 파일을 SFTP 서버 폴더로. 있던 파일은 서버에 백업'), fn: () => { fxClearSel(); rmUploadSheet(full); } } : null,
    { label: tr('공유'), sub: isDir ? tr('zip으로 묶어 카카오톡, 메일 같은 앱으로 보냅니다') : tr('카카오톡, 메일 같은 앱으로 보냅니다'), keep: isDir, fn: () => fxShare([full]) },
    !isDir && !easyOn() ? { label: tr('로그로 보기'), sub: tr('끝부분부터 보고, 새 줄을 따라가고, 전체에서 찾습니다'), fn: () => { fxClearSel(); openLog(full); } } : null,
    isDir ? { label: tr('여기서 새 세션'), sub: tr('이 폴더에서 Claude와 대화를 시작합니다'), fn: () => { fxClearSel(); fxNewSessionIn(full); } } : null,
    isDir && !easyOn() ? { label: tr('여기서 터미널'), fn: () => { fxClearSel(); fxTerminalIn(full); } } : null,
    isDir ? fxPinItem(full) : null,
    '-',
    { label: tr('잘라내기'), key: 'Ctrl+X', fn: () => fxCut([full], true) },
    { label: tr('복사'), key: 'Ctrl+C', fn: () => fxCut([full], false) },
    isDir && fx.clip ? { label: tr('이 폴더에 붙여넣기'), key: '', fn: () => fxPaste(full) } : null,
    !isDir && !easyOn() ? (fx.cmpA && fx.cmpA !== full
      ? { label: tr("'{a}'와 비교", { a: baseName(fx.cmpA) }), sub: fxShort(fx.cmpA), fn: () => { const a = fx.cmpA; fx.cmpA = null; fxClearSel(); compareFiles(a, full); } }
      : { label: tr('비교할 파일로 고르기'), sub: tr('다른 파일을 길게 눌러 비교합니다 (운영본과 내 소스 등)'), fn: () => { fx.cmpA = full; fxClearSel(); toast(tr('비교할 다른 파일을 길게 눌러 "와 비교"를 고르세요')); } }) : null,
    !isDir && fx.versioned[full] ? { label: tr('이전 판'), sub: tr('다른 앱에서 저장하기 전 판 {n}개. 골라서 되돌립니다', { n: fx.versioned[full] }), keep: true, fn: () => fxVersions(full) } : null,
    { label: tr('복제'), sub: tr('같은 폴더에 사본을 만듭니다'), fn: () => fxDuplicate([full]) },
    { label: tr('압축하기'), sub: tr('zip 파일로 묶습니다'), keep: true, fn: () => fxZip([full]) },
    /\.zip$/i.test(e.name) ? { label: tr('압축 풀기'), sub: tr('"{name}" 폴더에 풉니다', { name: fxFreeName(fxStem(e.name)) }), fn: () => fxUnzip(full) } : null,
    { label: tr('이름 바꾸기'), key: 'F2', keep: true, fn: () => fxRename(e) },
    { label: tr('삭제'), key: 'Del', danger: true, fn: () => fxDelete([full]) },
    '-',
    { label: tr('경로 복사'), fn: () => { copyText(full); fxClearSel(); } },
    { label: tr('입력창에 경로 넣기'), sub: tr('Claude에게 이 파일을 가리킬 때'), fn: () => { fxClearSel(); insertText(full + ' '); } },
    { label: tr('선택'), sub: tr('여러 항목을 골라 한 번에 처리합니다'), fn: () => { fx.selMode = true; renderFileList(); } },
    { label: tr('속성'), keep: true, fn: () => fxProps(full) },
  ]);
}

function fxSelMenu() {
  const paths = fxSelPaths(); const n = paths.length;
  const one = n === 1 ? fx.entries.find((e) => e.name === [...fx.sel][0]) : null;
  return fxItems(tr('{n}개 선택', { n }), null, [
    { label: tr('잘라내기'), key: 'Ctrl+X', disabled: !n, fn: () => fxCut(paths, true) },
    { label: tr('복사'), key: 'Ctrl+C', disabled: !n, fn: () => fxCut(paths, false) },
    { label: tr('복제'), disabled: !n, fn: () => fxDuplicate(paths) },
    n > 1 && !easyOn() && paths.every((p) => { const e = fx.entries.find((x) => fxJoin(fx.path, x.name) === p); return e && !fxIsDir(e); }) ? { label: tr('서버에 올리기…'), sub: tr('고른 파일을 한 서버 폴더로, 한 번에 바꿔 넣습니다'), fn: () => { fxClearSel(); rmUploadSheet(paths); } } : null,
    n === 2 && paths.every((p) => { const e = fx.entries.find((x) => fxJoin(fx.path, x.name) === p); return e && !fxIsDir(e); }) ? { label: tr('두 파일 비교'), fn: () => { fxClearSel(); compareFiles(paths[0], paths[1]); } } : null,
    { label: tr('압축하기'), disabled: !n, keep: true, fn: () => fxZip(paths) },
    { label: tr('공유'), disabled: !n, keep: true, fn: () => fxShare(paths) },
    one ? { label: tr('이름 바꾸기'), key: 'F2', keep: true, fn: () => fxRename(one) } : null,
    { label: tr('삭제'), key: 'Del', danger: true, disabled: !n, fn: () => fxDelete(paths) },
    '-',
    { label: tr('경로 복사'), disabled: !n, fn: () => copyText(paths.join('\n')) },
    { label: tr('입력창에 경로 넣기'), disabled: !n, fn: () => { insertText(paths.join(' ') + ' '); fxClearSel(); } },
    one ? { label: tr('속성'), keep: true, fn: () => fxProps(paths[0]) } : null,
    '-',
    { label: tr('모두 선택'), key: 'Ctrl+A', fn: fxSelectAll },
    { label: tr('선택 해제'), fn: fxClearSel },
  ]);
}

function fxFolderMenu() {
  const { hidden } = fxPrefs();
  return fxItems(baseName(fx.path) || fx.path, tr('이 폴더'), [
    { label: tr('새 폴더'), keep: true, fn: () => fxNewItem('dir') },
    { label: tr('빈 파일 만들기'), keep: true, fn: () => fxNewItem('file') },
    fx.clip ? { label: tr('붙여넣기'), key: 'Ctrl+V', fn: () => fxPaste(fx.path) } : null,
    { label: tr('업로드'), sub: tr('휴대폰의 파일을 이 폴더로 올립니다'), fn: () => $('#upload').click() },
    '-',
    { label: tr('모두 선택'), key: 'Ctrl+A', fn: fxSelectAll },
    { label: tr('정렬'), keep: true, fn: () => openFxMenu(fxSortMenu()) },
    { label: tr('숨긴 항목 보기'), sub: tr('이름이 점(.)으로 시작하는 파일과 폴더'), check: hidden, fn: () => fxSavePrefs({ hidden: !hidden }) },
    { label: tr('새로 고침'), fn: refreshDir },
    '-',
    easyOn() ? null : { label: tr('빌드·실행…'), sub: tr('mvn, ant, gradle, npm … 출력의 파일:줄을 누르면 그 줄로'), keep: true, fn: () => openBuildMenu(fx.path) },
    fx.vcs && fx.vcs.kind === 'git' && !easyOn() ? { label: tr('새 git worktree에서 새 세션…'), sub: tr('이 저장소의 새 작업 트리(새 브랜치)에서 Claude가 일합니다. 지금 작업 중인 파일은 건드리지 않습니다'), fn: () => fxWorktreeSession(fx.path) } : null,
    fx.vcs && fx.vcs.kind === 'git' && !easyOn() ? { label: tr('git worktree 목록…'), sub: tr('작업 트리별 브랜치, 커밋 안 한 파일, main과의 차이, 지우기'), fn: () => worktreesSheet(fx.path) } : null,
    fx.vcs && !easyOn() ? { label: tr('버전 관리 ({kind})', { kind: fx.vcs.kind === 'svn' ? 'SVN' : 'git' }), sub: tr('바뀐 파일, 저장소 버전과 비교, 커밋, 되돌리기, 업데이트'), fn: () => openVcs(fx.path) } : null,
    fxPinItem(fx.path),
    { label: tr('여기서 새 세션'), fn: () => fxNewSessionIn(fx.path) },
    easyOn() ? null : { label: tr('여기서 터미널'), fn: () => fxTerminalIn(fx.path) },
    { label: tr('이 폴더 공유'), sub: tr('작업한 폴더를 zip으로 묶어 다른 사람에게 보냅니다'), keep: true, fn: () => fxShare([fx.path]) },
    { label: tr('경로 복사'), fn: () => copyText(fx.path) },
    { label: tr('휴지통'), sub: tr('지운 항목은 {n}일 동안 여기서 되살릴 수 있습니다', { n: 30 }), keep: true, fn: fxTrash },
    { label: tr('속성'), keep: true, fn: () => fxProps(fx.path) },
  ]);
}

function fxSortMenu() {
  const { by, desc } = fxPrefs();
  return fxItems(tr('정렬'), tr('폴더는 항상 위에'), [
    ...FX_SORTS.map(([k, label]) => ({ label: tr(label), check: by === k, fn: () => fxSavePrefs({ by: k }) })),
    '-',
    { label: tr('오름차순'), check: !desc, fn: () => fxSavePrefs({ desc: false }) },
    { label: tr('내림차순'), check: desc, fn: () => fxSavePrefs({ desc: true }) },
  ]);
}

// ------------------------------------------------------------------ actions

function fxNewSessionIn(dir) { if (closeViewer()) startNew(dir); }
function fxTerminalIn(dir) { if (!closeViewer()) return; closeOverlays(); openTermView(dir); }

function fxCut(paths, move) {
  fx.clip = { paths, move, from: fx.path };
  toast(tr(move ? '{n}개를 잘라냈습니다. 붙여넣을 폴더에서 "여기에 붙여넣기"를 누르세요' : '{n}개를 복사했습니다. 붙여넣을 폴더에서 "여기에 붙여넣기"를 누르세요', { n: paths.length }));
  fxClearSel();
}

// Open editor tabs follow a rename or a move; tabs of deleted files close unless they hold edits.
function fxTabsMoved(from, to) {
  fxRecentMoved(from, to);
  for (const t of state.tabs) {
    if (!t.path || !(t.path === from || t.path.startsWith(from + '/'))) continue;
    t.path = to + t.path.slice(from.length);
    t.label = baseName(t.path);
  }
  if (state.tabs.length) renderTabs();
}
function fxTabsGone(paths) {
  for (const t of [...state.tabs]) {
    if (t.path && paths.some((p) => t.path === p || t.path.startsWith(p + '/')) && !t.dirty) closeTab(t, true);
  }
}

async function fxPaste(dest, conflict = 'ask') {
  const c = fx.clip; if (!c) return;
  try {
    const r = await api('POST', '/api/fs/paste', { paths: c.paths, dest, move: c.move, conflict });
    if (c.move) {
      r.done.forEach((to, i) => { const from = c.paths.find((p) => baseName(p) === baseName(to)) || c.paths[i]; if (from) fxTabsMoved(from, to); });
      fx.clip = null;
    }
    toast(tr(c.move ? '{n}개를 옮겼습니다' : '{n}개를 붙여넣었습니다', { n: r.done.length }) + (r.skipped.length ? ' · ' + tr('건너뜀 {n}개', { n: r.skipped.length }) : ''));
    await refreshDir();
  } catch (e) {
    if (e.status === 409 && e.body && e.body.conflicts) { fxAskConflict(e.body.conflicts, (how) => fxPaste(dest, how)); return; }
    toast(tr('붙여넣지 못했습니다') + ': ' + e.message);
  }
}

function fxAskConflict(names, go) {
  const list = names.slice(0, 5).join(', ') + (names.length > 5 ? ' …' : '');
  openFxMenu(fxItems(tr('같은 이름이 {n}개 있습니다', { n: names.length }), list, [
    { label: tr('둘 다 유지'), sub: tr('새 항목 이름에 (2)처럼 번호를 붙입니다'), fn: () => go('rename') },
    { label: tr('덮어쓰기'), sub: tr('있던 항목은 휴지통으로 갑니다 (내장 저장공간은 바로 지움)'), danger: true, fn: () => go('overwrite') },
    { label: tr('건너뛰기'), sub: tr('같은 이름인 항목은 그대로 둡니다'), fn: () => go('skip') },
    { label: tr('취소'), fn: () => {} },
  ]));
}

async function fxDuplicate(paths) {
  try {
    const r = await api('POST', '/api/fs/paste', { paths, dest: fx.path, move: false, conflict: 'rename' });
    toast(tr('사본 {n}개를 만들었습니다', { n: r.done.length }));
    fxClearSel(); await refreshDir();
  } catch (e) { toast(tr('복제하지 못했습니다') + ': ' + e.message); }
}

async function fxDelete(paths) {
  const n = paths.length;
  const what = n === 1 ? '"' + baseName(paths[0]) + '"' : tr('{n}개 항목', { n });
  if (!confirm(tr('{what}을(를) 휴지통으로 옮길까요?', { what }))) return;
  let mode = 'trash';
  for (;;) {
    try {
      const r = await api('POST', '/api/fs/delete', { paths, mode });
      fxTabsGone(paths);
      toast(r.trashed ? tr('{n}개를 휴지통으로 옮겼습니다', { n: r.trashed }) : tr('{n}개를 지웠습니다', { n: r.deleted }));
      fxClearSel(); await refreshDir();
      return;
    } catch (e) {
      if (e.status === 409 && e.body && e.body.code === 'no_trash' && mode === 'trash') {
        if (!confirm(tr('이 위치(내장 저장공간 등)는 휴지통을 쓸 수 없습니다. {what}을(를) 바로 지울까요? 되살릴 수 없습니다.', { what }))) return;
        mode = 'permanent'; continue;
      }
      toast(tr('지우지 못했습니다') + ': ' + e.message); return;
    }
  }
}

function fxNameInput(value, selectStem) {
  const input = h('input', { class: 'rename-input', type: 'text', maxlength: '255', value, autocapitalize: 'off', autocomplete: 'off', spellcheck: 'false' });
  setTimeout(() => {
    input.focus();
    const dot = value.lastIndexOf('.');
    if (selectStem && dot > 0) input.setSelectionRange(0, dot); else input.select();
  }, 50);
  return input;
}

function fxRename(e) {
  const full = fxJoin(fx.path, e.name);
  const input = fxNameInput(e.name, !fxIsDir(e));
  const save = async () => {
    const name = input.value.trim();
    if (!name || name === e.name) { closeSheet(); return; }
    try {
      const r = await api('POST', '/api/fs/rename', { path: full, name });
      closeSheet(); fxTabsMoved(full, r.path); fx.sel.clear(); fx.selMode = false;
      await refreshDir();
    } catch (er) { toast(tr('이름을 바꾸지 못했습니다') + ': ' + er.message); }
  };
  input.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' && !ev.isComposing) { ev.preventDefault(); save(); } if (ev.key === 'Escape') closeSheet(); });
  fx.view = () => [h('div', { class: 'sheet-title' }, tr('이름 바꾸기')), h('div', { class: 'rename-box' }, input),
    h('div', { class: 'sheet-btns' }, h('button', { class: 'btn', onclick: () => closeSheet() }, tr('취소')), h('button', { class: 'btn primary', onclick: save }, tr('바꾸기')))];
  if (sheetKind === 'fx') renderSheet(); else openSheet('fx');
}

function fxNewItem(kind) {
  const input = fxNameInput(kind === 'dir' ? tr('새 폴더') : 'new.txt', kind !== 'dir');
  const save = async () => {
    const name = input.value.trim(); if (!name) return;
    const p = fxJoin(fx.path, name);
    try {
      await api('POST', kind === 'dir' ? '/api/fs/mkdir' : '/api/fs/newfile', { path: p });
      closeSheet(); await refreshDir();
      if (kind === 'file') openFile(p, 0);
    } catch (er) { toast(tr('만들지 못했습니다') + ': ' + er.message); }
  };
  input.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' && !ev.isComposing) { ev.preventDefault(); save(); } if (ev.key === 'Escape') closeSheet(); });
  fx.view = () => [h('div', { class: 'sheet-title' }, kind === 'dir' ? tr('새 폴더') : tr('빈 파일 만들기')), h('div', { class: 'rename-box' }, input),
    h('div', { class: 'sheet-btns' }, h('button', { class: 'btn', onclick: () => closeSheet() }, tr('취소')), h('button', { class: 'btn primary', onclick: save }, tr('만들기')))];
  if (sheetKind === 'fx') renderSheet(); else openSheet('fx');
}

const fxStem = (n) => n.replace(/\.[^.]+$/, '') || n;
// "name", or "name (2)" when the open folder has it (the bridge checks again).
function fxFreeName(name) {
  const taken = new Set(fx.entries.map((e) => e.name.toLowerCase()));
  if (!taken.has(name.toLowerCase())) return name;
  const dot = name.lastIndexOf('.'); const hasExt = dot > 0 && /\.zip$/i.test(name);
  const stem = hasExt ? name.slice(0, dot) : name; const ext = hasExt ? name.slice(dot) : '';
  for (let n = 2; n < 10000; n++) { const c = `${stem} (${n})${ext}`; if (!taken.has(c.toLowerCase())) return c; }
  return name;
}

function fxZip(paths) {
  const first = baseName(paths[0]);
  const isFile = paths.length === 1 && fx.entries.some((e) => e.name === first && !fxIsDir(e));
  const input = fxNameInput(fxFreeName((paths.length === 1 ? (isFile ? fxStem(first) : first) : baseName(fx.path)) + '.zip'), true);
  const save = async () => {
    let name = input.value.trim(); if (!name) return;
    if (!/\.zip$/i.test(name)) name += '.zip';
    closeSheet(); toast(tr('압축하는 중…'));
    try {
      const r = await api('POST', '/api/fs/zip', { paths, dest: fxJoin(fx.path, name) });
      toast(tr('{name} ({size}, 파일 {n}개)을 만들었습니다', { name: baseName(r.path), size: fxSize(r.size), n: r.files }));
      fxClearSel(); await refreshDir();
    } catch (er) { toast(tr('압축하지 못했습니다') + ': ' + er.message); }
  };
  input.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' && !ev.isComposing) { ev.preventDefault(); save(); } if (ev.key === 'Escape') closeSheet(); });
  fx.view = () => [h('div', { class: 'sheet-title' }, tr('압축하기'), h('span', { class: 'muted' }, tr('{n}개 항목', { n: paths.length }))), h('div', { class: 'rename-box' }, input),
    h('div', { class: 'sheet-note' }, tr('같은 폴더에 zip 파일을 만듭니다. 바로가기(링크)는 넣지 않습니다.')),
    h('div', { class: 'sheet-btns' }, h('button', { class: 'btn', onclick: () => closeSheet() }, tr('취소')), h('button', { class: 'btn primary', onclick: save }, tr('압축하기')))];
  if (sheetKind === 'fx') renderSheet(); else openSheet('fx');
}

async function fxUnzip(p) {
  const dir = p.replace(/\/[^/]*$/, '');
  if (fx.path !== dir) await openDir(dir); // the free name comes from that folder's list
  const dest = fxJoin(dir, fxFreeName(fxStem(baseName(p))));
  toast(tr('압축 푸는 중…'));
  try {
    const r = await api('POST', '/api/fs/unzip', { path: p, dest });
    toast(tr('"{name}" 폴더에 파일 {n}개를 풀었습니다', { name: baseName(r.path), n: r.files }) + (r.skipped ? ' · ' + tr('폴더 밖을 가리키거나 링크인 {n}개는 건너뜀', { n: r.skipped }) : ''));
    fxClearSel(); await refreshDir();
  } catch (er) { toast(tr('압축을 풀지 못했습니다') + ': ' + er.message); }
}

// Opening a .zip: what is inside, and buttons to extract it or hand it to another app.
function zipNote(p, sizeText) {
  const box = h('div', { class: 'note open-note' });
  const list = h('div', { class: 'sub mono fx-ziplist' }, tr('불러오는 중…'));
  box.append(h('div', null, tr('zip 압축 파일') + sizeText), list,
    h('button', { class: 'btn primary', onclick: () => { closeViewer(); fxUnzip(p); } }, tr('압축 풀기')),
    h('button', { class: 'btn', onclick: () => openExternal(p) }, NATIVE ? tr('다른 앱으로 열기') : tr('내려받기')));
  api('GET', '/api/fs/ziplist?' + q({ path: p })).then((r) => {
    const shown = r.entries.filter((e) => !e.dir);
    list.replaceChildren(...[h('div', null, tr('파일 {f}개 · 풀면 {size}', { f: shown.length + (r.count > r.entries.length ? '+' : ''), size: fxSize(r.size) }) + (r.encrypted ? ' · ' + tr('암호가 걸려 있어 여기서는 풀 수 없습니다') : '')),
      ...shown.slice(0, 60).map((e) => h('div', null, e.name + '  ' + fxSize(e.size))),
      shown.length > 60 ? h('div', null, tr('… 외 {n}개', { n: shown.length - 60 })) : null].filter(Boolean));
  }).catch((e) => { list.textContent = e.message; });
  return box;
}

// ------------------------------------------------------------------ compare two files

async function fxReadText(p) {
  const f = await api('GET', '/api/fs/read?' + q({ path: p }));
  if (f.binary) throw new Error(tr('바이너리 파일은 비교할 수 없습니다') + ': ' + baseName(p));
  if (f.utf8 !== false) return f.content;
  const b = await fetchRaw(p, 4 * 1024 * 1024); // EUC-KR: decode the bytes here
  return b ? new TextDecoder('euc-kr').decode(await b.arrayBuffer()) : f.content;
}

async function compareFiles(a, b) {
  let ta; let tb;
  try { [ta, tb] = await Promise.all([fxReadText(a), fxReadText(b)]); } catch (e) { toast(e.status === 413 ? tr('2MB가 넘는 파일은 비교할 수 없습니다') : e.message); return; }
  const t = newTab(b, 'cmp', baseName(a) + ' ↔ ' + baseName(b));
  t.title = fxShort(a) + '  →  ' + fxShort(b);
  showViewer(); activateTab(t);
  const ea = eolOf(ta); const eb = eolOf(tb);
  const name = (e) => (e.mixed ? tr('섞임') : e.eol === '\r\n' ? 'CRLF' : 'LF');
  const A = ta.replace(/\r\n/g, '\n'); const B = tb.replace(/\r\n/g, '\n');
  const host = h('div', { class: 'ed-host diff-host' });
  const warn = name(ea) !== name(eb) ? ' · ⚠ ' + tr('줄바꿈 다름: {a} → {b}', { a: name(ea), b: name(eb) }) : '';
  t.el.replaceChildren(h('div', { class: 'diff-wrap' }, h('div', { class: 'diff-title' + (warn ? ' warn' : '') }, fxShort(a) + ' → ' + fxShort(b) + (A === B ? ' · ' + tr('차이 없음') : '') + warn), host));
  await loadCM().catch(() => null);
  t.diff = makeDiff(host, A, B, b);
  renderBar();
}

// ------------------------------------------------------------------ shortcuts and recent files (★)

const FX_RECENT_MAX = 60;
const fxJsonLoad = (k) => { try { return JSON.parse(load(k) || '[]'); } catch { return []; } };
const fxRecentList = () => fxJsonLoad('pocketRecent');
const fxPins = () => fxJsonLoad('pocketPins');

// by: 'me' (opened or saved here; line = where the cursor was) or 'claude' (Claude's Edit/Write).
function fxRecentTouch(p, by, line) {
  if (!p || typeof p !== 'string') return;
  const list = fxRecentList();
  const prev = list.find((r) => r.path === p && r.by === by);
  const rest = list.filter((r) => !(r.path === p && r.by === by));
  rest.unshift({ path: p, by, t: Date.now(), line: line || (prev && prev.line) || null });
  store('pocketRecent', JSON.stringify(rest.slice(0, FX_RECENT_MAX)));
}
function fxRecentMoved(from, to) {
  const list = fxRecentList().map((r) => (r.path === from || r.path.startsWith(from + '/') ? { ...r, path: to + r.path.slice(from.length) } : r));
  store('pocketRecent', JSON.stringify(list));
}

function fxPinItem(p) {
  const pinned = fxPins().some((x) => x.path === p);
  return pinned
    ? { label: tr('바로가기에서 빼기'), fn: () => { store('pocketPins', JSON.stringify(fxPins().filter((x) => x.path !== p))); toast(tr('바로가기에서 뺐습니다')); } }
    : { label: tr('바로가기에 추가'), sub: tr('★ 메뉴에서 바로 엽니다'), fn: () => { store('pocketPins', JSON.stringify([...fxPins(), { path: p }].slice(-30))); toast(tr('바로가기에 추가했습니다')); fxClearSel(); } };
}

const FX_PLACE = {
  work: ['💼', '작업 폴더'], inbox: ['📥', '받은 파일 (FieldWind로 공유한 파일)'], download: ['⬇️', '다운로드'],
  kakao: ['💬', '카카오톡 받은 파일'], documents: ['📄', '문서'], camera: ['📷', '카메라'], screenshots: ['🖼️', '스크린샷'], root: ['🗂️', ''],
};
const fxShort = (p) => { const home = (state.info && state.info.roots && state.info.roots[0]) || ''; return home && p.startsWith(home + '/') ? '~' + p.slice(home.length) : p; };

async function fxPlaces(anchor) {
  let places = [];
  try { places = (await api('GET', '/api/fs/places')).places; } catch (e) { toast(e.message); }
  // what Claude made, as the bridge keeps it (the same on every device, also files made by commands)
  let made = [];
  try { made = (await api('GET', '/api/claude-made/recent?limit=60')).files.map((f) => ({ path: f.path, t: f.t, by: 'claude' })); } catch { /* older bridge */ }
  if (fx.recentFilter == null) fx.recentFilter = 'all';
  const go = (p) => { closeSheet(); openFiles(true); openDir(p); };
  const row = (icon, main, sub, onclick, extra) => h('div', { class: 'svc-row fx-place' },
    h('span', { class: 'icon' }, icon),
    h('div', { class: 'grow', onclick }, h('div', { class: 'main' }, main), sub ? h('div', { class: 'sub' }, sub) : null), extra || null);
  fx.view = () => {
    const local = fxRecentList();
    const merged = [...local, ...made.filter((m) => !local.some((r) => r.path === m.path) && (!officeOn() || isDocFile(m.path)) /* office: documents, not Claude's work scripts */)].sort((a, b) => (b.t || 0) - (a.t || 0));
    const recent = merged.filter((r) => fx.recentFilter === 'all' || r.by === fx.recentFilter);
    const seg = h('div', { class: 'seg fx-seg' }, ...[['all', '전체'], ['me', '내가 연 파일'], ['claude', 'Claude가 바꾼 파일']].map(([k, label]) =>
      h('button', { class: fx.recentFilter === k ? 'sel' : '', onclick: () => { fx.recentFilter = k; renderSheet(); } }, tr(label))));
    return [h('div', { class: 'sheet-title' }, tr('바로가기')),
      ...places.map((pl) => { const [icon, label] = FX_PLACE[pl.key] || ['📁', '']; return row(icon, label ? tr(label) : pl.path, fxShort(pl.path), () => go(pl.path)); }),
      ...fxPins().map((pin) => row('★', baseName(pin.path) || pin.path, fxShort(pin.path), () => go(pin.path),
        h('button', { class: 'btn small', title: tr('바로가기에서 빼기'), onclick: () => { store('pocketPins', JSON.stringify(fxPins().filter((x) => x.path !== pin.path))); renderSheet(); } }, '✕'))),
      easyOn() ? null : row('🖥', tr('서버 (SFTP)'), tr('운영 서버의 로그·설정 파일 열기와 저장'), () => { closeSheet(); openRemote(); }),
      h('div', { class: 'sheet-note' }, tr('폴더를 길게 눌러 "바로가기에 추가"를 고르면 여기에 고정됩니다.')),
      h('div', { class: 'sheet-title fx-sub-title' }, tr('최근 파일')), seg,
      ...(recent.length ? recent.slice(0, 40).map((r) => row(r.by === 'claude' ? '🤖' : '✎', baseName(r.path),
        fxShort(r.path.replace(/\/[^/]*$/, '')) + ' · ' + fmtAgo(r.t) + (r.line ? ' · ' + tr('{n}줄', { n: r.line }) : '') + (r.by === 'claude' ? ' · ' + tr('Claude가 바꿈') : ''),
        () => { closeSheet(); openFiles(true); openFile(r.path, undefined, r.line || undefined); }))
        : [h('div', { class: 'sheet-note' }, tr('아직 없습니다. 파일을 열거나 Claude가 파일을 고치면 여기에 남습니다.'))]),
      h('div', { class: 'sheet-btns' },
        fxRecentList().length ? h('button', { class: 'btn', onclick: () => { if (confirm(tr('최근 파일 기록을 지울까요? (파일은 그대로입니다)'))) { store('pocketRecent', '[]'); renderSheet(); } } }, tr('기록 지우기')) : null,
        h('button', { class: 'btn primary', onclick: () => closeSheet() }, tr('닫기')))];
  };
  openSheet('fx', anchor);
}

// ------------------------------------------------------------------ share (Android share sheet, app 0.14.0+)

const FX_SKIP_BUILD = ['node_modules', 'target', 'build', 'dist', 'out', '.gradle', '__pycache__', '.venv', 'venv', '.idea', '.next'];
const FX_SHARE_MAX = 300 * 1024 * 1024; // the app copies at most this much
const fxCanShare = () => Boolean(NATIVE && NATIVE.share);

function fxShare(paths) {
  if (!NATIVE) { toast(tr('공유는 휴대폰 앱에서 됩니다. 여기서는 내려받기를 쓰세요')); if (paths.length === 1) openExternal(paths[0]); return; }
  if (!fxCanShare()) { closeSheet(); toast(tr('공유는 앱 0.14.0부터 됩니다. 설정과 도구에서 앱을 업데이트하세요')); return; }
  const kinds = paths.map((p) => { const e = fx.entries.find((x) => fxJoin(fx.path, x.name) === p); return e ? fxIsDir(e) : p === fx.path; });
  if (!kinds.some(Boolean) && paths.length <= 20) {
    closeSheet();
    // Easy mode: what the receiver does with a page or a program.
    if (easyOn() && paths.some((p) => /\.html?$/i.test(p))) toast(tr('받은 사람에게 "파일을 눌러 크롬 같은 브라우저로 여세요"라고 함께 알려 주세요'));
    else if (easyOn() && paths.some((p) => /\.py$/i.test(p))) toast(tr('파이썬 프로그램은 받은 사람의 PC에 Python이 있어야 실행됩니다'));
    else toast(tr('공유할 파일을 준비하는 중…'));
    NATIVE.share(JSON.stringify(paths));
    return;
  }
  // Folders (or many files): one zip.
  const one = paths.length === 1;
  const input = fxNameInput((one ? baseName(paths[0]) : baseName(fx.path)) + '.zip', true);
  const box = (label, sub, on) => { const c = h('input', { type: 'checkbox' }); c.checked = on; return { c, el: h('label', { class: 'db-check' }, c, ' ' + label, sub ? h('div', { class: 'sub' }, sub) : null) }; };
  const skipBuild = box(tr('빌드 결과·라이브러리 폴더 빼기 (권장)'), FX_SKIP_BUILD.slice(0, 6).join(', ') + ' …', true);
  const skipGit = box(tr('.git 폴더 빼기'), tr('받는 사람이 같은 저장소를 쓰면 빼도 됩니다'), true);
  const go = async () => {
    const exclude = [...(skipBuild.c.checked ? FX_SKIP_BUILD : []), ...(skipGit.c.checked ? ['.git'] : []), ...(easyOn() ? ['CLAUDE.md'] : [])];
    closeSheet(); toast(tr('압축하는 중…'));
    try {
      const r = await api('POST', '/api/fs/sharezip', { paths, name: input.value.trim() || 'shared', exclude });
      if (r.size > FX_SHARE_MAX) { toast(tr('zip이 {size}로 너무 큽니다 (300MB까지). 빼는 폴더를 늘리거나 나눠서 보내세요. 파일: {p}', { size: fxSize(r.size), p: r.path })); return; }
      toast(tr('{name} ({size}, 파일 {n}개)을 공유합니다', { name: baseName(r.path), size: fxSize(r.size), n: r.files }));
      NATIVE.share(JSON.stringify([r.path]));
    } catch (er) { toast(tr('공유할 zip을 만들지 못했습니다') + ': ' + er.message); }
  };
  input.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' && !ev.isComposing) { ev.preventDefault(); go(); } if (ev.key === 'Escape') closeSheet(); });
  fx.view = () => [h('div', { class: 'sheet-title' }, tr('공유'), h('span', { class: 'muted' }, tr('{n}개 항목', { n: paths.length }))),
    h('div', { class: 'sheet-note' }, tr('폴더는 zip 파일 하나로 묶어서 보냅니다. 받은 파일 폴더의 shared에 하루 동안 남습니다.')),
    h('div', { class: 'rename-box' }, input), skipBuild.el, skipGit.el,
    h('div', { class: 'sheet-btns' }, h('button', { class: 'btn', onclick: () => closeSheet() }, tr('취소')), h('button', { class: 'btn primary', onclick: go }, tr('공유')))];
  if (sheetKind === 'fx') renderSheet(); else openSheet('fx');
}

// [이전 판]: which files have backups from a save over them (lib/roundtrip.js), asked again when a
// folder opens and after a save or a restore; the menu item shows only for those files.
let fxVersionsTimer = null;
function fxVersionsSoon() {
  clearTimeout(fxVersionsTimer);
  fxVersionsTimer = setTimeout(() => api('GET', '/api/roundtrip/versions').then((r) => { fx.versioned = r.files || {}; }).catch(() => {}), 300);
}

async function fxVersions(p) {
  const name = baseName(p);
  fx.view = () => [h('div', { class: 'sheet-title' }, tr('이전 판')), h('div', { class: 'sheet-note' }, tr('불러오는 중…'))];
  if (sheetKind === 'fx') renderSheet(); else openSheet('fx');
  let r;
  try { r = await api('GET', '/api/roundtrip/versions?' + q({ path: p })); } catch (e) { toast(e.message); closeSheet(); return; }
  const why = (w) => (w === 'undo' ? tr('되돌리기 전 판') : tr('다른 앱에서 저장하기 전 판'));
  fx.view = () => [h('div', { class: 'sheet-title' }, h('span', { class: 'sess-menu-name' }, name), h('span', { class: 'muted' }, tr('이전 판'))),
    h('div', { class: 'sheet-note' }, tr('누르면 그 판으로 되돌립니다. 지금 판도 여기에 남으니 다시 되돌릴 수 있습니다. 파일마다 최근 {n}개까지 둡니다.', { n: r.keep })),
    ...(r.versions.length ? r.versions.map((v) => h('button', { class: 'opt-row', onclick: async () => {
      const ok = await askSheet({ title: tr('이 판으로 되돌릴까요?'), lines: [name, new Date(v.at).toLocaleString() + ' · ' + why(v.why) + (v.size != null ? ' · ' + fxSize(v.size) : '')], cancel: tr('취소'), ok: tr('되돌리기') });
      if (ok === true && await restoreVersion(v.backup, name)) await refreshDir();
    } }, h('span', { class: 'check' }, ''), h('div', { class: 'grow' }, h('div', { class: 'main' }, new Date(v.at).toLocaleString() + ' (' + fmtAgo(v.at) + ')'),
      h('div', { class: 'sub' }, why(v.why) + (v.size != null ? ' · ' + fxSize(v.size) : ''))))) : [h('div', { class: 'sheet-note' }, tr('이전 판이 없습니다'))]),
    h('div', { class: 'sheet-btns' }, h('button', { class: 'btn primary', onclick: () => closeSheet() }, tr('닫기')))];
  if (sheetKind === 'fx') renderSheet();
}

async function fxProps(p) {
  fx.view = () => [h('div', { class: 'sheet-title' }, tr('속성')), h('div', { class: 'sheet-note' }, tr('불러오는 중…'))];
  if (sheetKind === 'fx') renderSheet(); else openSheet('fx');
  let r;
  try { r = await api('GET', '/api/fs/props?' + q({ path: p })); } catch (e) { toast(e.message); closeSheet(); return; }
  const row = (k, v) => (v == null || v === '' ? null : h('div', { class: 'fx-prop' }, h('span', { class: 'muted' }, k), h('span', { class: 'mono' }, v)));
  const when = (ms) => (ms ? new Date(ms).toLocaleString() : '');
  const kind = r.type === 'dir' ? tr('폴더') : r.type === 'file' ? (fxExt(r.name) ? tr('{ext} 파일', { ext: fxExt(r.name).toUpperCase() }) : tr('파일')) : tr('기타');
  fx.view = () => [h('div', { class: 'sheet-title' }, h('span', { class: 'sess-menu-name' }, r.name || r.path), h('span', { class: 'muted' }, tr('속성'))),
    h('div', { class: 'fx-props' },
      row(tr('종류'), kind),
      row(tr('위치'), r.path.replace(/\/[^/]*$/, '') || '/'),
      row(tr('크기'), `${fxSize(r.size)} (${r.size.toLocaleString()} B)` + (r.partial ? ' ' + tr('이상') : '')),
      r.type === 'dir' ? row(tr('내용'), tr('파일 {f}개, 폴더 {d}개', { f: r.files.toLocaleString(), d: r.dirs.toLocaleString() }) + (r.partial ? ' ' + tr('(너무 많아 일부만 셌습니다)') : '')) : null,
      row(tr('수정한 날짜'), when(r.mtime)),
      row(tr('바뀐 날짜(속성)'), when(r.ctime)),
      row(tr('권한'), r.mode),
      row(tr('링크 대상'), r.link),
      r.total ? row(tr('저장 공간'), tr('{free} 남음 / 전체 {total}', { free: fxSize(r.free), total: fxSize(r.total) })) : null),
    h('div', { class: 'sheet-btns' }, h('button', { class: 'btn', onclick: () => copyText(r.path) }, tr('경로 복사')), h('button', { class: 'btn primary', onclick: () => closeSheet() }, tr('닫기')))];
  if (sheetKind === 'fx') renderSheet();
}

async function fxTrash() {
  let r;
  try { r = await api('GET', '/api/fs/trash'); } catch (e) { toast(e.message); return; }
  const restore = async (ids) => {
    try { const x = await api('POST', '/api/fs/trash-restore', { ids }); toast(tr('{n}개를 되살렸습니다', { n: x.restored.length })); await refreshDir(); fxTrash(); } catch (e) { toast(e.message); }
  };
  const purge = async (ids) => {
    if (!confirm(ids ? tr('이 항목을 영구 삭제할까요? 되살릴 수 없습니다.') : tr('휴지통을 비울까요? 되살릴 수 없습니다.'))) return;
    try { await api('POST', '/api/fs/trash-empty', ids ? { ids } : {}); fxTrash(); } catch (e) { toast(e.message); }
  };
  fx.view = () => [h('div', { class: 'sheet-title' }, tr('휴지통'), h('span', { class: 'muted' }, tr('{n}일 뒤 저절로 지움', { n: r.days }))),
    ...(r.items.length ? r.items.map((it) => h('div', { class: 'svc-row fx-trash-row' },
      h('span', { class: 'icon' }, it.dir ? '📁' : '📄'),
      h('div', { class: 'grow' }, h('div', { class: 'main' }, it.name), h('div', { class: 'sub' }, it.path + ' · ' + fxSize(it.size) + ' · ' + fmtTime(it.deleted))),
      h('button', { class: 'btn small', onclick: () => restore([it.id]) }, tr('되살리기')),
      h('button', { class: 'btn small danger', onclick: () => purge([it.id]) }, tr('삭제'))))
      : [h('div', { class: 'sheet-note' }, tr('휴지통이 비어 있습니다.'))]),
    h('div', { class: 'sheet-note' }, tr('내장 저장공간(/sdcard)의 항목은 휴지통을 거치지 않고 바로 지워집니다.')),
    h('div', { class: 'sheet-btns' },
      r.items.length ? h('button', { class: 'btn danger', onclick: () => purge(null) }, tr('휴지통 비우기')) : null,
      h('button', { class: 'btn primary', onclick: () => closeSheet() }, tr('닫기')))];
  if (sheetKind === 'fx') renderSheet(); else openSheet('fx');
}

// ------------------------------------------------------------------ keyboard (PC / a keyboard on the phone)

document.addEventListener('keydown', (e) => {
  if (!fx.path || !filesOpen() || !$('#viewer').classList.contains('hidden') || sheetKind) return;
  const t = e.target;
  if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
  const ctrl = e.ctrlKey || e.metaKey;
  const sel = fxSelPaths();
  let done = true;
  if (ctrl && e.key.toLowerCase() === 'a') fxSelectAll();
  else if (ctrl && e.key.toLowerCase() === 'c' && sel.length) fxCut(sel, false);
  else if (ctrl && e.key.toLowerCase() === 'x' && sel.length) fxCut(sel, true);
  else if (ctrl && e.key.toLowerCase() === 'v' && fx.clip) fxPaste(fx.path);
  else if (e.key === 'Delete' && sel.length) fxDelete(sel);
  else if (e.key === 'F2' && sel.length === 1) { const one = fx.entries.find((x) => x.name === [...fx.sel][0]); if (one) fxRename(one); } else if (e.key === 'Escape' && fx.selMode) fxClearSel();
  else if (e.key === 'Backspace' && fx.parent && !ctrl) openDir(fx.parent);
  else done = false;
  if (done) e.preventDefault();
});

// Long press or right-click on the empty part of the list: the folder menu.
fxPress($('#file-list'), () => {}, (ev) => {
  if (ev.target && ev.target.closest && ev.target.closest('.entry')) return; // the row has its own menu
  openFxMenu(fxFolderMenu(), fxAnchor(ev) || $('#file-bar'));
});

// A new session in a new git worktree (claude --worktree [name]): the next message starts it.
function fxWorktreeSession(dir) {
  const name = h('input', { class: 'sheet-input', placeholder: tr('이름 (비우면 Claude가 정함, 예: fix-login)'), autocapitalize: 'off', spellcheck: 'false' });
  fx.view = () => [h('div', { class: 'sheet-title' }, tr('새 git worktree에서 새 세션'), h('span', { class: 'muted mono' }, fxShort(dir))), name,
    h('div', { class: 'sheet-note' }, tr('Claude Code가 이 저장소 옆에 새 작업 트리와 브랜치를 만들고 그 안에서 일합니다. 끝나면 그 브랜치를 합치거나 지우면 됩니다.')),
    h('div', { class: 'sheet-btns' }, h('button', { class: 'btn', onclick: () => closeSheet() }, tr('취소')), h('button', { class: 'btn primary', onclick: () => {
      const v = name.value.trim();
      if (v && !/^[\w.-]{1,40}$/.test(v)) { toast(tr('이름은 영문, 숫자, . _ - 만 쓸 수 있습니다')); return; }
      closeSheet(); fxClearSel(); fxNewSessionIn(dir); state.newWorktree = v || true;
      toast(tr('첫 메시지를 보내면 새 worktree에서 세션이 시작됩니다'));
    } }, tr('시작')))];
  openSheet('fx');
  setTimeout(() => name.focus(), 50);
}
