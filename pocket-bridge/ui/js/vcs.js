// FieldWind web UI: Version control by hand (SVN / git): the changes of a working copy, each
// file against the repository, commit with your own message, revert, update, log.
// One of several classic scripts (ui/js/, order in index.html) sharing one global scope.
'use strict';

const VCS_CODE = { M: '수정', A: '추가', D: '삭제', '?': '새 파일', '!': '없어짐', C: '충돌', R: '이름 바뀜' };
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
    return h('div', { class: 'entry vcs-row' + (on ? ' sel' : ''), onclick: () => vcsDiff(f) }, ck,
      h('span', { class: 'vcs-mark', 'data-code': f.code }, f.code),
      h('span', { class: 'name' }, f.rel), h('span', { class: 'meta' }, tr(VCS_CODE[f.code] || '')));
  });
  t.el.replaceChildren(h('div', { class: 'vcs-view' },
    h('div', { class: 'vcs-head' },
      h('div', { class: 'grow' }, h('div', { class: 'main' }, (st.kind === 'svn' ? 'SVN' : 'git') + (st.revision ? ' r' + st.revision : '') + (st.kind === 'git' && st.branch ? ' · ' + st.branch : '')),
        h('div', { class: 'sub mono' }, st.kind === 'svn' && st.branch ? st.branch : st.root)),
      h('button', { class: 'btn small', onclick: reload }, '↻'),
      h('button', { class: 'btn small', onclick: () => vcsUpdate(t, st, reload) }, st.kind === 'svn' ? tr('업데이트') : tr('받기 (pull)')),
      h('button', { class: 'btn small', onclick: () => vcsLog(st.root) }, tr('기록'))),
    st.files.length ? h('div', { class: 'vcs-tools' },
      h('button', { class: 'btn small', onclick: () => { t.vcsTouched = true; st.files.forEach((f) => t.vcsSel.add(f.path)); vcsRender(t, st); } }, tr('모두 선택')),
      h('button', { class: 'btn small', onclick: () => { t.vcsTouched = true; t.vcsSel.clear(); vcsRender(t, st); } }, tr('선택 해제')),
      h('span', { class: 'muted grow' }, tr('{n}개 변경 · {s}개 선택', { n: st.files.length, s: n }))) : null,
    h('div', { class: 'vcs-list' }, ...(rows.length ? rows : [h('div', { class: 'sys' }, tr('바뀐 파일이 없습니다'))])),
    st.files.length ? h('div', { class: 'vcs-commit' }, msg,
      h('div', { class: 'sheet-btns' },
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
  ? tr('저장소 비밀번호가 필요합니다. 터미널에서 한 번 {cmd}를 실행해 비밀번호를 저장한 뒤 다시 하세요.', { cmd: st.kind === 'svn' ? 'svn update' : 'git pull' })
  : e.message);

async function vcsCommit(t, st, reload) {
  const message = t.vcsMsg.value.trim();
  if (!message) { toast(tr('커밋 메시지를 쓰세요')); t.vcsMsg.focus(); return; }
  const files = [...t.vcsSel];
  const unsaved = state.tabs.filter((x) => x.dirty && files.includes(x.path));
  if (unsaved.length && !confirm(tr('저장하지 않은 편집이 있는 파일이 {n}개 있습니다. 저장된 내용으로 커밋할까요?', { n: unsaved.length }))) return;
  const names = files.map((f) => f.slice(st.root.length + 1));
  if (!confirm(tr('{n}개 파일을 커밋할까요?\n\n{msg}', { n: files.length, msg: message }) + '\n\n' + names.slice(0, 15).join('\n') + (names.length > 15 ? '\n…' : ''))) return;
  try {
    const r = await api('POST', '/api/vcs/commit', { root: st.root, files, message });
    t.vcsMsg.value = ''; t.vcsTouched = false; t.vcsSel.clear();
    toast(tr('커밋했습니다') + (r.out ? ': ' + r.out.split('\n').pop() : ''));
    vcsCache.clear(); await reload();
  } catch (e) { toast(tr('커밋하지 못했습니다') + ': ' + vcsAuthNote(e, st)); }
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
  toast(tr('받는 중…'));
  try { const r = await api('POST', '/api/vcs/update', { root: st.root }); toast((r.out || '').split('\n').pop() || tr('받았습니다')); vcsCache.clear(); await reload(); refreshDir(); }
  catch (e) { toast(tr('받지 못했습니다') + ': ' + vcsAuthNote(e, st)); }
}

async function vcsLog(root) {
  fx.view = () => [h('div', { class: 'sheet-title' }, tr('기록')), h('div', { class: 'sheet-note' }, tr('불러오는 중…'))];
  openSheet('fx');
  try {
    const r = await api('GET', '/api/vcs/log?' + q({ path: root, n: 50 }));
    fx.view = () => [h('div', { class: 'sheet-title' }, tr('기록'), h('span', { class: 'muted' }, tr('최근 {n}개', { n: r.entries.length }))),
      ...r.entries.map((e) => h('div', { class: 'svc-row vcs-log' }, h('div', { class: 'grow' },
        h('div', { class: 'main' }, e.msg.split('\n')[0] || tr('(메시지 없음)')),
        h('div', { class: 'sub mono' }, `${e.rev} · ${e.author} · ${e.date}`)))),
      h('div', { class: 'sheet-btns' }, h('button', { class: 'btn primary', onclick: () => closeSheet() }, tr('닫기')))];
  } catch (e) { fx.view = () => [h('div', { class: 'sheet-title' }, tr('기록')), h('div', { class: 'sheet-note' }, vcsAuthNote(e, { kind: 'svn' }))]; }
  if (sheetKind === 'fx') renderSheet();
}
