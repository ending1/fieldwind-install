// FieldWind web UI: Version control by hand (SVN / git): the changes of a working copy, each
// file against the repository, commit with your own message, revert, update, log.
// One of several classic scripts (ui/js/, order in index.html) sharing one global scope.
'use strict';

const VCS_CODE = { M: '수정', A: '추가', D: '삭제', '?': '새 파일', '!': '없어짐', C: '충돌', R: '이름 바뀜' };
const VCS_UP = { U: '바뀜', G: '내 수정과 합쳐짐', A: '추가됨', D: '삭제됨', C: '충돌', R: '바뀜' };
const vcsCache = new Map(); // dir -> { at, data } (status for the file list marks)

// For the file list: the status of the working copy the folder is in (null outside one).
async function vcsStatusFor(dir, fresh) {
  const c = vcsCache.get(dir);
  if (!fresh && c && Date.now() - c.at < 5000) return c.data;
  let data = null;
  try { data = await api('GET', '/api/vcs/status?' + q({ path: dir })); } catch { data = null; }
  vcsCache.set(dir, { at: Date.now(), data });
  return data;
}

// Marks in the file list: "M" beside a changed file, "•" beside a folder with changes inside.
async function vcsMarkList(dir) {
  const st = await vcsStatusFor(dir);
  fx.vcs = st && st.kind ? st : null;
  if (!fx.vcs || fx.path !== dir) return;
  const marks = new Map();
  for (const f of st.files) {
    if (f.path.startsWith(dir + '/')) {
      const rest = f.path.slice(dir.length + 1);
      const first = rest.split('/')[0];
      marks.set(first, rest.includes('/') ? (marks.get(first) || '•') : f.code);
    }
  }
  for (const row of document.querySelectorAll('#file-list .entry')) {
    const name = row.dataset.name; const m = name && marks.get(name);
    let tag = row.querySelector('.vcs-mark');
    if (!m) { if (tag) tag.remove(); continue; }
    if (!tag) { tag = h('span', { class: 'vcs-mark' }); row.querySelector('.name').after(tag); }
    tag.textContent = m; tag.dataset.code = m; tag.title = tr(VCS_CODE[m] || '변경 있음');
  }
  renderFileBar(fxSorted().length, fx.entries.length - fxSorted().length);
}

// ------------------------------------------------------------------ the changes tab

async function openVcs(dir) {
  let st;
  try { st = await api('GET', '/api/vcs/status?' + q({ path: dir })); } catch (e) {
    toast(e.body && e.body.noVcs ? tr('SVN이나 git 작업 사본이 아닙니다 (.svn, .git 폴더가 없음)') : e.message); return;
  }
  let t = state.tabs.find((x) => x.kind === 'vcs' && x.path === st.root);
  if (!t) { t = newTab(st.root, 'vcs', (st.kind === 'svn' ? 'SVN' : 'git') + ' · ' + baseName(st.root)); t.title = tr('버전 관리') + ' · ' + st.root; }
  t.vcsSel = t.vcsSel || new Set();
  showViewer(); activateTab(t);
  vcsRender(t, st);
}

function vcsRender(t, st) {
  t.vcs = st;
  for (const p of [...t.vcsSel]) if (!st.files.some((f) => f.path === p)) t.vcsSel.delete(p);
  if (!t.vcsTouched) st.files.forEach((f) => { if (f.code !== '?') t.vcsSel.add(f.path); }); // new files are left out until picked
  const msg = t.vcsMsg || h('textarea', { class: 'vcs-msg', rows: '3', placeholder: tr('커밋 메시지 (직접 씁니다)') });
  t.vcsMsg = msg;
  const reload = async () => { try { vcsRender(t, await api('GET', '/api/vcs/status?' + q({ path: st.root }))); } catch (e) { toast(e.message); } };
  const n = t.vcsSel.size;
  const rows = st.files.map((f) => {
    const on = t.vcsSel.has(f.path);
    const ck = h('span', { class: 'ck' + (on ? ' on' : ''), onclick: (ev) => { ev.stopPropagation(); t.vcsTouched = true; if (on) t.vcsSel.delete(f.path); else t.vcsSel.add(f.path); vcsRender(t, st); } }, on ? '✓' : '');
    return h('div', { class: 'entry vcs-row' + (on ? ' sel' : ''), onclick: () => (f.code === 'C' ? vcsConflict(t, st, f, reload) : vcsDiff(f)) }, ck,
      h('span', { class: 'vcs-mark', 'data-code': f.code }, f.code),
      h('span', { class: 'name' }, f.rel), h('span', { class: 'meta' }, tr(VCS_CODE[f.code] || '')));
  });
  t.el.replaceChildren(h('div', { class: 'vcs-view' },
    h('div', { class: 'vcs-head' },
      h('div', { class: 'grow' }, h('div', { class: 'main' }, (st.kind === 'svn' ? 'SVN' : 'git') + (st.revision ? ' r' + st.revision : '') + (st.kind === 'git' && st.branch ? ' · ' + st.branch : '')),
        h('div', { class: 'sub mono' }, st.kind === 'svn' && st.branch ? st.branch : st.root)),
      h('button', { class: 'btn small', onclick: reload }, '↻'),
      h('button', { class: 'btn small', onclick: () => vcsUpdate(t, st, reload) }, st.kind === 'svn' ? tr('업데이트') : tr('받기 (pull)')),
      h('button', { class: 'btn small', onclick: () => vcsLog(st.root) }, tr('기록')),
      st.kind === 'svn' ? h('button', { class: 'btn small', title: tr('svn 로그인'), onclick: () => vcsLoginSheet(st, () => reload()) }, st.login && st.login.memory ? '🔓' : '🔑') : null),
    st.files.length ? h('div', { class: 'vcs-tools' },
      h('button', { class: 'btn small', onclick: () => { t.vcsTouched = true; st.files.forEach((f) => t.vcsSel.add(f.path)); vcsRender(t, st); } }, tr('모두 선택')),
      h('button', { class: 'btn small', onclick: () => { t.vcsTouched = true; t.vcsSel.clear(); vcsRender(t, st); } }, tr('선택 해제')),
      h('span', { class: 'muted grow' }, tr('{n}개 변경 · {s}개 선택', { n: st.files.length, s: n }))) : null,
    h('div', { class: 'vcs-list' }, ...(rows.length ? rows : [h('div', { class: 'sys' }, tr('바뀐 파일이 없습니다'))])),
    st.files.length ? h('div', { class: 'vcs-commit' }, msg,
      h('div', { class: 'vcs-commit-btns' }, // not .sheet-btns: that one is laid out for sheets and spilled below the screen here
        h('button', { class: 'btn danger', disabled: !n, onclick: () => vcsRevert(t, st, reload) }, tr('되돌리기')),
        h('button', { class: 'btn primary', disabled: !n, onclick: () => vcsCommit(t, st, reload) }, tr('선택한 {n}개 커밋', { n })))) : null));
  renderBar();
}

// One file against the repository: the file opens, and the compare view shows base -> now.
async function vcsDiff(f) {
  let base;
  try { base = await api('GET', '/api/vcs/base?' + q({ path: f.path })); } catch (e) { toast(e.message); return; }
  if (f.code === 'D' || f.code === '!') { // gone from disk: show what the repository has
    const t = newTab(f.path, 'error', baseName(f.path) + ' (' + tr('삭제') + ')'); showViewer(); activateTab(t);
    t.el.replaceChildren(h('pre', { class: 'log-text' }, base.text)); return;
  }
  await openFile(f.path);
  const t = tabFor(f.path);
  if (!t || !t.ed) return;
  showDiff(t, base.text, t.ed.getText(), (base.exists ? (base.kind === 'svn' ? 'BASE' : 'HEAD') : tr('새 파일')) + ' → ' + tr('지금'),
    { eols: base.exists && base.text.includes('\n') ? [eolOf(base.text), { eol: t.eol, mixed: t.eolMixed }] : null });
}

// From the editor menu: this file against the repository.
async function vcsCompareTab(t) {
  try {
    const base = await api('GET', '/api/vcs/base?' + q({ path: t.path }));
    showDiff(t, base.text, t.ed.getText(), (base.exists ? (base.kind === 'svn' ? 'BASE' : 'HEAD') : tr('새 파일')) + ' → ' + tr('지금'),
      { eols: base.exists && base.text.includes('\n') ? [eolOf(base.text), { eol: t.eol, mixed: t.eolMixed }] : null });
  } catch (e) { toast(e.body && e.body.noVcs ? tr('SVN이나 git 작업 사본이 아닙니다 (.svn, .git 폴더가 없음)') : e.message); }
}

const vcsAuthNote = (e, st) => (e.body && e.body.auth
  ? (st.kind === 'svn' ? tr('저장소 아이디와 비밀번호가 필요합니다 (🔑 버튼)') : tr('저장소 비밀번호가 필요합니다. 터미널에서 한 번 git pull을 실행해 저장하거나 SSH 키를 쓰세요.'))
  : e.message);

// svn asked for a password: the login sheet, then the same action again.
function vcsNeedLogin(e, st, retry) {
  if (!(e.body && e.body.auth) || st.kind !== 'svn') return false;
  vcsLoginSheet(st, retry, e.message);
  return true;
}

function vcsLoginSheet(st, after, why) {
  const key = 'pocketSvnUser:' + st.root;
  const user = h('input', { class: 'sheet-input', placeholder: tr('아이디'), autocapitalize: 'off', autocomplete: 'username', value: load(key) || '' });
  const pass = h('input', { class: 'sheet-input', type: 'password', placeholder: tr('비밀번호'), autocomplete: 'current-password' });
  const save = h('input', { type: 'checkbox' });
  const go = async () => {
    if (!user.value.trim() || !pass.value) { toast(tr('아이디와 비밀번호를 넣으세요')); return; }
    const b = { root: st.root, user: user.value.trim(), pass: pass.value, save: save.checked };
    pass.value = '';
    try {
      await api('POST', '/api/vcs/login', b);
      store(key, b.user); closeSheet();
      toast(b.save ? tr('로그인했습니다 (이 기기에 저장)') : tr('로그인했습니다 (브리지를 다시 켜면 다시 물어봅니다)'));
      if (after) after();
    } catch (e) { toast(e.body && e.body.auth ? tr('아이디나 비밀번호가 맞지 않습니다') : e.message); }
  };
  const forget = async () => {
    if (!confirm(tr('이 저장소의 svn 로그인(기억한 것과 이 기기에 저장된 것)을 지울까요?'))) return;
    try { const r = await api('POST', '/api/vcs/logout', { root: st.root }); closeSheet(); toast(tr('지웠습니다 (저장된 로그인 {n}개)', { n: r.removed })); } catch (e) { toast(e.message); }
  };
  pass.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') go(); });
  fx.view = () => [h('div', { class: 'sheet-title' }, tr('svn 로그인'), h('span', { class: 'muted mono' }, st.branch || '')),
    why ? h('div', { class: 'sheet-note warn-text' }, tr('저장소가 아이디와 비밀번호를 요구합니다')) : null,
    user, pass,
    h('label', { class: 'opt-row' }, save, h('div', { class: 'grow' }, h('div', { class: 'main' }, tr('이 기기에 저장')),
      h('div', { class: 'sub' }, tr('svn이 ~/.subversion에 평문으로 저장합니다 (Termux 밖의 앱은 못 읽고, Claude도 못 읽게 막아 둡니다). 끄면 브리지가 켜져 있는 동안만 기억합니다.')))),
    h('div', { class: 'sheet-btns' }, h('button', { class: 'btn', onclick: forget }, tr('로그인 지우기')), h('button', { class: 'btn', onclick: () => closeSheet() }, tr('취소')), h('button', { class: 'btn primary', onclick: go }, tr('로그인')))];
  openSheet('fx');
  setTimeout(() => (user.value ? pass : user).focus(), 50);
}

async function vcsCommit(t, st, reload) {
  const message = t.vcsMsg.value.trim();
  if (!message) { toast(tr('커밋 메시지를 쓰세요')); t.vcsMsg.focus(); return; }
  const files = [...t.vcsSel];
  const unsaved = state.tabs.filter((x) => x.dirty && files.includes(x.path));
  if (unsaved.length && !confirm(tr('저장하지 않은 편집이 있는 파일이 {n}개 있습니다. 저장된 내용으로 커밋할까요?', { n: unsaved.length }))) return;
  const dirs = st.files.filter((f) => f.dir && f.code === '?' && files.includes(f.path));
  if (dirs.length && !confirm(tr('새 폴더를 통째로 추가합니다 (안의 파일 모두): {d}\n빌드 결과(target, classes)라면 선택을 빼세요. 계속할까요?', { d: dirs.map((f) => f.rel).join(', ') }))) return;
  if (st.files.some((f) => f.code === 'C' && files.includes(f.path))) { toast(tr('충돌(C) 파일은 먼저 해결해야 커밋할 수 있습니다')); return; }
  const names = files.map((f) => f.slice(st.root.length + 1));
  if (!confirm(tr('{n}개 파일을 커밋할까요?\n\n{msg}', { n: files.length, msg: message }) + '\n\n' + names.slice(0, 15).join('\n') + (names.length > 15 ? '\n…' : ''))) return;
  const send = async () => {
    try {
      const r = await api('POST', '/api/vcs/commit', { root: st.root, files, message });
      t.vcsMsg.value = ''; t.vcsTouched = false; t.vcsSel.clear();
      toast(tr('커밋했습니다') + (r.out ? ': ' + r.out.split('\n').pop() : ''));
      vcsCache.clear(); await reload();
    } catch (e) { if (!vcsNeedLogin(e, st, send)) toast(tr('커밋하지 못했습니다') + ': ' + vcsAuthNote(e, st)); }
  };
  await send();
}

async function vcsRevert(t, st, reload) {
  const files = [...t.vcsSel];
  if (!confirm(tr('{n}개 파일을 저장소 버전으로 되돌릴까요? 지금 내용은 휴지통에 남깁니다 (새 파일은 휴지통으로 옮깁니다).', { n: files.length }))) return;
  try {
    const r = await api('POST', '/api/vcs/revert', { root: st.root, files });
    toast(tr('{n}개를 되돌렸습니다. 이전 내용은 휴지통에 있습니다', { n: r.reverted }));
    for (const x of state.tabs) if (files.includes(x.path) && x.kind === 'text' && !x.dirty) checkTab(x);
    t.vcsTouched = false; vcsCache.clear(); await reload();
  } catch (e) { toast(tr('되돌리지 못했습니다') + ': ' + e.message); }
}

async function vcsUpdate(t, st, reload) {
  if (!confirm(st.kind === 'svn' ? tr('svn update로 저장소의 최신 내용을 받을까요?') : tr('git pull (fast-forward만)로 최신 내용을 받을까요?'))) return;
  await vcsUpdateNow(t, st, reload);
}

async function vcsUpdateNow(t, st, reload) {
  toast(tr('받는 중…'));
  try {
    const r = await api('POST', '/api/vcs/update', { root: st.root });
    vcsCache.clear(); await reload(); refreshDir();
    for (const x of state.tabs) if (x.kind === 'text' && !x.dirty && r.items.some((i) => i.path === x.path)) checkTab(x);
    const last = (r.out || '').split('\n').filter(Boolean).pop() || tr('받았습니다');
    fx.view = () => [h('div', { class: 'sheet-title' }, tr('받은 결과'), h('span', { class: 'muted' }, last)),
      r.conflicts ? h('div', { class: 'sheet-note warn-text' }, tr('충돌 {n}개: 변경 탭에서 C 파일을 눌러 해결하세요', { n: r.conflicts })) : null,
      ...(r.items.length ? r.items.slice(0, 200).map((i) => h('button', { class: 'opt-row', onclick: () => { closeSheet(); if (i.code !== 'D') openFile(i.path); } },
        h('span', { class: 'vcs-mark', 'data-code': i.code }, i.code), h('div', { class: 'grow' }, h('div', { class: 'main mono' }, i.rel), h('div', { class: 'sub' }, tr(VCS_UP[i.code] || ''))))) : [h('div', { class: 'sheet-note' }, tr('바뀐 파일이 없습니다 (이미 최신)'))]),
      h('div', { class: 'sheet-btns' }, h('button', { class: 'btn primary', onclick: () => closeSheet() }, tr('닫기')))];
    openSheet('fx');
  } catch (e) { if (!vcsNeedLogin(e, st, () => vcsUpdateNow(t, st, reload))) toast(tr('받지 못했습니다') + ': ' + vcsAuthNote(e, st)); }
}

async function vcsLog(root) {
  fx.view = () => [h('div', { class: 'sheet-title' }, tr('기록')), h('div', { class: 'sheet-note' }, tr('불러오는 중…'))];
  openSheet('fx');
  try {
    const r = await api('GET', '/api/vcs/log?' + q({ path: root, n: 50 }));
    fx.view = () => [h('div', { class: 'sheet-title' }, tr('기록'), h('span', { class: 'muted' }, tr('최근 {n}개', { n: r.entries.length }))),
      ...r.entries.map((e) => h('div', { class: 'svc-row vcs-log', onclick: () => { closeSheet(); vcsShowRevision(r.root, e.rev); } }, h('div', { class: 'grow' },
        h('div', { class: 'main' }, e.msg.split('\n')[0] || tr('(메시지 없음)')),
        h('div', { class: 'sub mono' }, `${e.rev} · ${e.author} · ${e.date}`)))),
      h('div', { class: 'sheet-btns' }, h('button', { class: 'btn primary', onclick: () => closeSheet() }, tr('닫기')))];
  } catch (e) {
    if (vcsNeedLogin(e, { kind: 'svn', root }, () => vcsLog(root))) return;
    fx.view = () => [h('div', { class: 'sheet-title' }, tr('기록')), h('div', { class: 'sheet-note' }, vcsAuthNote(e, { kind: 'svn' }))];
  }
  if (sheetKind === 'fx') renderSheet();
}

// A conflicted file: keep mine, take the repository's, or say I fixed it by hand.
function vcsConflict(t, st, f, reload) {
  const go = async (how, what, force) => {
    if (!force && !confirm(what)) return;
    closeSheet();
    try { await api('POST', '/api/vcs/resolve', { root: st.root, files: [f.path], how, force: Boolean(force) }); toast(tr('해결했습니다')); vcsCache.clear(); await reload();
      const x = tabFor(f.path); if (x && !x.dirty) checkTab(x); }
    catch (e) {
      if (e.status === 409 && e.body && e.body.markers) {
        if (confirm(tr('파일에 충돌 표시(<<<<<<< >>>>>>>)가 아직 남아 있습니다. 그대로 해결 표시하면 표시까지 커밋됩니다. 그래도 할까요?'))) go(how, what, true);
        else { const x = tabFor(f.path); openFile(f.path); if (x) x.ed && x.ed.toggleSearch && x.ed.toggleSearch(); }
        return;
      }
      toast(tr('해결하지 못했습니다') + ': ' + e.message);
    }
  };
  const svn = st.kind === 'svn';
  fx.view = () => [h('div', { class: 'sheet-title' }, tr('충돌'), h('span', { class: 'muted mono' }, f.rel)),
    h('div', { class: 'sheet-note' }, tr('파일 안에 <<<<<<< ======= >>>>>>> 표시로 양쪽 내용이 들어 있습니다.')),
    h('button', { class: 'opt-row', onclick: () => { closeSheet(); openFile(f.path); } }, h('span', { class: 'check' }, ''), h('div', { class: 'grow' }, h('div', { class: 'main' }, tr('파일 열어서 직접 고치기')), h('div', { class: 'sub' }, tr('고친 뒤 여기서 "직접 고쳤음"을 누릅니다')))),
    h('button', { class: 'opt-row', onclick: () => go('working', tr('지금 파일 내용으로 충돌을 해결된 것으로 표시할까요?')) }, h('span', { class: 'check' }, ''), h('div', { class: 'grow' }, h('div', { class: 'main' }, tr('직접 고쳤음 (해결 표시)')), h('div', { class: 'sub' }, tr('지금 파일 그대로')))),
    svn ? h('button', { class: 'opt-row', onclick: () => go('mine-conflict', tr('충돌 난 부분만 내 것으로 하고, 충돌 없는 저장소 변경은 살릴까요?')) }, h('span', { class: 'check' }, ''), h('div', { class: 'grow' }, h('div', { class: 'main' }, tr('충돌 부분만 내 것으로')), h('div', { class: 'sub' }, tr('저장소 변경 중 충돌 안 난 곳은 살립니다 (mine-conflict)')))) : null,
    svn ? h('button', { class: 'opt-row', onclick: () => go('theirs-conflict', tr('충돌 난 부분만 저장소 것으로 하고, 충돌 없는 내 수정은 살릴까요?')) }, h('span', { class: 'check' }, ''), h('div', { class: 'grow' }, h('div', { class: 'main' }, tr('충돌 부분만 저장소 것으로')), h('div', { class: 'sub' }, tr('내 수정 중 충돌 안 난 곳은 살립니다 (theirs-conflict)')))) : null,
    h('button', { class: 'opt-row', onclick: () => go('mine', tr('내 수정으로 덮고 저장소 쪽 변경을 버릴까요?')) }, h('span', { class: 'check' }, ''), h('div', { class: 'grow' }, h('div', { class: 'main' }, tr('파일 전체를 내 것으로')), h('div', { class: 'sub' }, tr('저장소 쪽 변경을 버립니다')))),
    h('button', { class: 'opt-row danger', onclick: () => go('theirs', tr('저장소 것으로 덮고 내 수정을 버릴까요?')) }, h('span', { class: 'check' }, ''), h('div', { class: 'grow' }, h('div', { class: 'main' }, tr('파일 전체를 저장소 것으로')), h('div', { class: 'sub' }, tr('내 수정을 버립니다')))),
    h('div', { class: 'sheet-btns' }, h('button', { class: 'btn', onclick: () => closeSheet() }, tr('취소')))];
  openSheet('fx');
}

// One revision from the log: message, files, and the diff (read only, diff colouring).
async function vcsShowRevision(root, rev) {
  let r;
  try { r = await api('GET', '/api/vcs/revision?' + q({ path: root, rev })); } catch (e) { if (!vcsNeedLogin(e, { kind: 'svn', root }, () => vcsShowRevision(root, rev))) toast(vcsAuthNote(e, { kind: 'svn' })); return; }
  const t = newTab(root, 'rev', r.rev); t.title = r.rev + ' · ' + (r.msg || '').split('\n')[0];
  showViewer(); activateTab(t);
  const host = h('div', { class: 'ed-host rev-diff' });
  t.el.replaceChildren(h('div', { class: 'log-view' },
    h('div', { class: 'vcs-head' }, h('div', { class: 'grow' }, h('div', { class: 'main' }, r.msg || tr('(메시지 없음)')), h('div', { class: 'sub mono' }, `${r.rev} · ${r.author} · ${r.date}`))),
    h('div', { class: 'rev-files' }, ...r.files.map((f) => h('span', { class: 'rev-file' + (f.outside ? ' outside' : ''), title: f.outside ? tr('이 작업 사본 밖의 경로') : '',
      onclick: () => { if (f.outside || f.code === 'D') return; openFile(root.replace(/\/$/, '') + '/' + f.rel.replace(/^\//, '')); } }, h('span', { class: 'vcs-mark', 'data-code': f.code }, f.code), ' ' + f.rel))),
    r.cut ? h('div', { class: 'sheet-note' }, tr('차이가 커서 앞 2MB만 보입니다')) : null,
    host));
  const CM = await loadCM().catch(() => null);
  if (CM) t.ed = CM.createEditor({ parent: host, doc: r.diff || '', path: 'rev.diff', readOnly: true, wrap: wrapPref() });
  else host.append(h('pre', { class: 'log-text' }, r.diff));
  t.kind = 'rev';
  renderBar();
}


// ------------------------------------------------------------------ git worktrees
// The repository's worktrees: branch, uncommitted files, commits ahead/behind the main branch;
// open the folder, start a session there, see what it changed, remove it (and its branch).
const WT_ST = { M: '수정', A: '추가', D: '삭제', R: '이름 바뀜', C: '복사', T: '종류 바뀜', '?': '새 파일(추적 안 함)' };
async function worktreesSheet(dir) {
  let r;
  try { r = await api('GET', '/api/vcs/worktrees?' + q({ path: dir })); } catch (e) { toast(e.message); return; }
  const remove = async (w) => {
    const delBranch = w.branch && w.branch !== r.mainBranch && confirm(tr("브랜치 '{b}'도 지울까요? (main에 합쳐지지 않은 커밋이 있으면 지우지 않고 남깁니다)", { b: w.branch }));
    if (!confirm(tr('worktree를 지울까요? 폴더가 없어집니다.') + '\n\n' + w.path + (w.dirty ? '\n\n' + tr('커밋 안 한 파일 {n}개', { n: w.dirty }) : ''))) return;
    let force = false; let bigOk = false; let noCopy = false;
    for (;;) {
      try {
        const x = await api('POST', '/api/vcs/worktree-remove', { root: r.root, wt: w.path, force, bigOk, noCopy, deleteBranch: delBranch });
        toast(tr('지웠습니다') + (x.branch && x.branch.removed ? ' · ' + tr('브랜치도 지움') : '') + (x.trashed ? ' · ' + tr('파일 {n}개는 휴지통에 사본', { n: x.trashed }) : ''));
        // the branch has commits not in main: kept; dropping them is a separate, explicit choice
        if (x.branch && x.branch.kept && confirm(tr("브랜치 '{b}'는 남겼습니다: main에 없는 커밋 {n}개가 있습니다. 이 커밋까지 버리고 브랜치를 지울까요? 되돌리기 어렵습니다.", { b: x.branch.name, n: x.branch.unmerged == null ? '?' : x.branch.unmerged }))) {
          try { await api('POST', '/api/vcs/branch-drop', { root: r.root, branch: x.branch.name }); toast(tr('브랜치를 지웠습니다')); } catch (e2) { toast(e2.message); }
        }
        worktreesSheet(dir); return;
      } catch (e) {
        if (e.body && e.body.inUse) { toast(tr('이 worktree에서 일하는 세션이 있습니다. 그 세션을 먼저 끝내세요')); return; }
        if (!force && e.body && e.body.dirty) {
          const fl = e.body.files || []; const n = e.body.count || fl.length;
          const list = fl.slice(0, 12).join('\n') + (n > 12 ? '\n' + tr('… 외 {n}개', { n: n - 12 }) : '');
          const ig = e.body.ignoredCount ? '\n\n' + tr('git이 무시하는 파일 {n}개(.env 같은 로컬 설정)도 사본을 남깁니다: {l}', { n: e.body.ignoredCount, l: (e.body.ignored || []).slice(0, 5).join(', ') }) : '';
          const sk = (e.body.skipped || []).length ? '\n' + tr('빌드 폴더는 사본 없이 지워집니다: {l}', { l: e.body.skipped.join(', ') }) : '';
          if (confirm(tr('커밋 안 한 파일 {n}개가 있습니다. 사본을 휴지통에 남기고 worktree를 지울까요? (브랜치의 커밋은 건드리지 않습니다)', { n }) + (list ? '\n\n' + list : '') + ig + sk)) { force = true; continue; }
          return;
        }
        if (e.body && e.body.statusFailed) { toast(tr('git이 이 worktree의 파일 목록을 주지 못해 지우지 않았습니다. 터미널에서 git status를 확인하세요')); return; }
        if (!bigOk && e.body && e.body.tooBig && confirm(tr('휴지통에 남길 사본이 {s} MB입니다(파일 {n}개). 그래도 사본을 남기고 지울까요?', { s: Math.round(e.body.tooBig / 1048576), n: e.body.files }))) { bigOk = true; continue; }
        if (e.body && e.body.tooBig) return;
        if (!noCopy && e.body && e.body.tooMany) {
          // too many to copy: say where they are; removing without copies takes two yeses
          const big = (e.body.biggest || []).map((b) => b.path + ' (' + (b.files > 2000 ? '2000+' : b.files) + ')').join('\n');
          if (confirm(tr('사본을 남길 파일이 너무 많습니다({n}개 넘음). 많은 곳:', { n: e.body.tooMany - 1 }) + '\n' + big + '\n\n' + tr('사본 없이 지울 수 있습니다. 이 파일들은 되찾을 수 없습니다. 계속할까요? (아니오: 먼저 정리하거나 커밋)'))
            && confirm(tr('정말 사본 없이 지울까요? 위 파일들은 휴지통에도 남지 않습니다.'))) { noCopy = true; continue; }
          return;
        }
        toast(e.message); return;
      }
    }
  };
  fx.view = () => [h('div', { class: 'sheet-title' }, tr('git worktree'), h('span', { class: 'muted mono' }, fxShort(r.root))),
    ...r.worktrees.map((w) => h('div', { class: 'svc-row wt-row' },
      h('div', { class: 'grow' },
        h('div', { class: 'main' }, (w.main ? '★ ' : '') + (w.branch || (w.detached ? tr('(브랜치 없음)') : '?')) + (w.locked ? ' 🔒' : '') + (w.prunable ? ' ' + tr('(폴더 없음)') : '')),
        h('div', { class: 'sub mono' }, fxShort(w.path)),
        h('div', { class: 'sub' }, [w.main ? tr('기본 작업 트리') : null, w.ahead != null ? tr('main보다 커밋 +{a} −{b}', { a: w.ahead, b: w.behind }) : null, w.dirty ? tr('커밋 안 한 파일 {n}개', { n: w.dirty }) : w.dirty === 0 ? tr('깨끗함') : null, w.inside ? null : tr('허용된 폴더 밖')].filter(Boolean).join(' · '))),
      w.inside && !w.prunable ? h('button', { class: 'btn small', onclick: () => { closeSheet(); openDir(w.path); } }, tr('열기')) : null,
      w.inside && !w.prunable ? h('button', { class: 'btn small', onclick: () => { closeSheet(); fxNewSessionIn(w.path); } }, tr('새 세션')) : null,
      !w.main && w.inside && !w.prunable ? h('button', { class: 'btn small', onclick: () => worktreeDiffSheet(r.root, w, dir) }, tr('차이')) : null,
      !w.main && w.inside ? h('button', { class: 'btn small danger', onclick: () => remove(w) }, tr('지우기')) : null)),
    h('div', { class: 'sheet-note muted' }, tr('차이는 main 브랜치와 갈라진 지점부터 지금까지입니다 (커밋 안 한 파일 포함). 커밋·합치기는 그 worktree에서 Claude에게 맡기거나 터미널에서 하세요.')),
    h('div', { class: 'sheet-btns' }, h('button', { class: 'btn primary', onclick: () => closeSheet() }, tr('닫기')))];
  openSheet('fx');
}
async function worktreeDiffSheet(root, w, dir) {
  let d;
  try { d = await api('GET', '/api/vcs/worktree-diff?' + q({ path: root, wt: w.path })); } catch (e) { toast(e.message); return; }
  const files = d.files.map((f) => ({ path: d.wt + '/' + f.path, rel: f.path, status: f.status, badge: tr(WT_ST[f.status] || f.status) }));
  const review = (i) => { closeSheet(); reviewTab('wt-review', tr('worktree 차이'), files, i, (f) => api('GET', '/api/vcs/worktree-file?' + q({ path: root, wt: d.wt, base: d.base, file: f.rel })), null, tr('{m}와 갈라진 지점 → 지금', { m: d.mainBranch })); };
  fx.view = () => [h('div', { class: 'sheet-title' }, tr('worktree 차이'), h('span', { class: 'muted mono' }, (d.branch || '') + ' ← ' + d.mainBranch)),
    files.length ? h('button', { class: 'btn primary chg-review', onclick: () => review(0) }, tr('차례로 검토 ({n}개)', { n: files.length })) : h('div', { class: 'sheet-note' }, tr('main과 다른 파일이 없습니다.')),
    ...files.slice(0, 300).map((f, i) => h('button', { class: 'opt-row', onclick: () => review(i) }, h('span', { class: 'check' }, f.status), h('div', { class: 'grow' }, h('div', { class: 'main' }, baseName(f.rel)), h('div', { class: 'sub mono' }, f.rel)))),
    h('div', { class: 'sheet-btns' }, h('button', { class: 'btn', onclick: () => worktreesSheet(dir) }, tr('뒤로')), h('button', { class: 'btn primary', onclick: () => closeSheet() }, tr('닫기')))];
  openSheet('fx');
}
