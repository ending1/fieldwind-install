// FieldWind: files on servers (SFTP, lib/remote.js). Servers sheet, folder tab, open a server
// file (a copy under ~/remote/<server>/; saving puts it back if the server still has what we took).

const RM_LOG = /\.(log|out|txt\.\d+|log\.\d+)$|catalina|nohup/i;

async function openRemote(anchor) {
  let r;
  try { r = await api('GET', '/api/remote/hosts'); } catch (e) { toast(e.message); return; }
  const row = (main, sub, onclick, extra) => h('div', { class: 'svc-row fx-place' }, h('span', { class: 'icon' }, '🖥'),
    h('div', { class: 'grow', onclick }, h('div', { class: 'main' }, main), sub ? h('div', { class: 'sub mono' }, sub) : null), extra || null);
  const addr = (x) => (x.user ? x.user + '@' : '') + (x.hostName || x.host) + (x.port && x.port !== 22 ? ':' + x.port : '');
  fx.view = () => [h('div', { class: 'sheet-title' }, tr('서버 (SFTP)')),
    ...(r.hosts.length ? r.hosts.map((x) => row(x.name, addr(x) + (x.from === 'config' ? ' · ~/.ssh/config' : ''), () => { closeSheet(); rmBrowse(x.name, load('pocketRmDir:' + x.name) || ''); },
      x.from === 'app' ? h('button', { class: 'btn small', title: tr('목록에서 빼기'), onclick: async () => { if (!confirm(tr("'{n}' 서버를 목록에서 뺄까요?", { n: x.name }))) return; await api('POST', '/api/remote/remove-host', { name: x.name }); closeSheet(); openRemote(); } }, '✕') : null))
      : [h('div', { class: 'sheet-note' }, tr('아직 서버가 없습니다. "서버 추가"를 누르세요.'))]),
    h('div', { class: 'sheet-note' }, r.key.exists ? tr('이 휴대폰의 SSH 키로 접속합니다. 처음 접속하는 서버는 "키 등록"부터 하세요.') : tr('SSH 키가 아직 없습니다. "키 등록"에서 만들 수 있습니다.')),
    h('div', { class: 'sheet-btns' },
      h('button', { class: 'btn', onclick: () => rmKeySheet(null) }, tr('키 등록')),
      h('button', { class: 'btn', onclick: () => rmAddHost() }, tr('서버 추가')),
      h('button', { class: 'btn primary', onclick: () => closeSheet() }, tr('닫기')))];
  openSheet('fx', anchor);
}

function rmAddHost() {
  const f = (ph, extra) => h('input', { class: 'sheet-input', placeholder: ph, autocapitalize: 'off', spellcheck: 'false', ...(extra || {}) });
  const name = f(tr('이름 (예: 운영WAS1)')); const host = f(tr('주소 (예: 10.0.0.5)')); const user = f(tr('계정 (예: jeus)')); const port = f(tr('포트 (기본 22)'), { inputmode: 'numeric' });
  const go = async () => {
    try { await api('POST', '/api/remote/hosts', { name: name.value.trim() || host.value.trim(), host: host.value.trim(), user: user.value.trim(), port: port.value.trim() || 22 }); closeSheet(); openRemote(); }
    catch (e) { toast(tr('추가하지 못했습니다') + ': ' + e.message); }
  };
  fx.view = () => [h('div', { class: 'sheet-title' }, tr('서버 추가')), name, host, user, port,
    h('div', { class: 'sheet-note' }, tr('비밀번호는 여기 저장하지 않습니다. 추가한 뒤 "키 등록"으로 이 휴대폰의 키를 서버에 한 번 등록하면 그다음부터 비밀번호 없이 접속합니다.')),
    h('div', { class: 'sheet-btns' }, h('button', { class: 'btn', onclick: () => openRemote() }, tr('취소')), h('button', { class: 'btn primary', onclick: go }, tr('추가')))];
  openSheet('fx');
  setTimeout(() => name.focus(), 50);
}

// The phone's public key, and ssh-copy-id typed into a terminal (the user types the password there).
async function rmKeySheet(hostName) {
  let r; let k;
  try { r = await api('GET', '/api/remote/hosts'); k = r.key; } catch (e) { toast(e.message); return; }
  const make = async () => { try { k = await api('POST', '/api/remote/key'); renderSheet(); } catch (e) { toast(e.message); } };
  const copyId = async (x) => {
    const cmd = 'ssh-copy-id ' + (x.from === 'app' ? (x.port && x.port !== 22 ? '-p ' + x.port + ' ' : '') + (x.user ? x.user + '@' : '') + x.host : x.name);
    closeSheet(); closeViewer();
    await openTermView();
    const t = termActive();
    setTimeout(() => { if (t) termSend(t, cmd); toast(tr('명령을 넣어 두었습니다. Enter를 누르고 서버 비밀번호를 입력하세요')); }, 600);
  };
  fx.view = () => [h('div', { class: 'sheet-title' }, tr('키 등록')),
    k.exists ? h('div', { class: 'sheet-note' }, tr('이 휴대폰의 공개 키입니다. 서버의 ~/.ssh/authorized_keys에 들어가면 비밀번호 없이 접속합니다.')) : h('div', { class: 'sheet-note' }, tr('먼저 이 휴대폰의 키를 만듭니다 (~/.ssh/id_ed25519, 암호 없음: 휴대폰 잠금이 보호합니다).')),
    k.exists ? h('pre', { class: 'rm-pub mono' }, k.pub) : null,
    k.exists ? h('div', { class: 'sheet-btns' }, h('button', { class: 'btn', onclick: () => copyText(k.pub) }, tr('공개 키 복사'))) : h('div', { class: 'sheet-btns' }, h('button', { class: 'btn primary', onclick: make }, tr('키 만들기'))),
    k.exists ? h('div', { class: 'sheet-title fx-sub-title' }, tr('터미널에서 서버에 등록 (비밀번호 한 번)')) : null,
    ...(k.exists ? r.hosts.filter((x) => !hostName || x.name === hostName).map((x) => h('button', { class: 'opt-row', onclick: () => copyId(x) }, h('span', { class: 'check' }, '›'),
      h('div', { class: 'grow' }, h('div', { class: 'main' }, x.name), h('div', { class: 'sub mono' }, 'ssh-copy-id …')))) : []),
    h('div', { class: 'sheet-btns' }, h('button', { class: 'btn primary', onclick: () => closeSheet() }, tr('닫기')))];
  openSheet('fx');
}

function rmError(e, host) {
  if (e.body && e.body.auth) { toast(tr('서버가 키를 받지 않습니다. 키를 먼저 등록하세요')); rmKeySheet(host); return; }
  if (e.body && e.body.hostKey) { toast(tr('서버의 호스트 키가 바뀌었습니다. 서버를 바꾼 게 아니라면 접속하지 마세요') + ': ' + e.message); return; }
  if (e.body && e.body.network) { toast(tr('서버에 닿지 않습니다 (VPN·주소·포트 확인)') + ': ' + e.message); return; }
  toast(e.message);
}

// A server folder in a tab: up, refresh, folders first, tap a file to open it.
async function rmBrowse(host, dir) {
  let t = state.tabs.find((x) => x.kind === 'remote' && x.rmHost === host);
  if (!t) { t = newTab('remote://' + host, 'remote', host); t.rmHost = host; }
  t.title = '🖥 ' + host; showViewer(); activateTab(t);
  t.el.replaceChildren(h('div', { class: 'sheet-note' }, tr('불러오는 중…')));
  let r;
  try { r = await api('GET', '/api/remote/ls?' + q({ host, path: dir || '' })); } catch (e) { rmError(e, host); t.el.replaceChildren(h('div', { class: 'sheet-note warn-text' }, e.message)); return; }
  t.rmPath = r.path; store('pocketRmDir:' + host, r.path);
  const up = r.path.replace(/\/[^/]+\/?$/, '') || '/';
  const pathIn = h('input', { class: 'sheet-input mono', value: r.path, autocapitalize: 'off', spellcheck: 'false' });
  pathIn.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') rmBrowse(host, pathIn.value.trim()); });
  const list = r.entries.slice().sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name));
  const join = (n) => (r.path === '/' ? '' : r.path) + '/' + n;
  t.el.replaceChildren(h('div', { class: 'log-view rm-view' },
    h('div', { class: 'vcs-head' }, h('div', { class: 'grow' }, pathIn),
      h('button', { class: 'btn small', onclick: () => rmBrowse(host, up) }, '↑ ' + tr('위로')),
      h('button', { class: 'btn small', onclick: () => rmBrowse(host, r.path) }, '↻')),
    h('div', { class: 'rm-list' }, ...(list.length ? list.map((e) => h('div', { class: 'entry rm-row', onclick: () => (e.dir || (e.link && !/\.\w+$/.test(e.name)) ? rmBrowse(host, join(e.name)) : rmOpen(host, join(e.name), e)) },
      h('span', { class: 'icon' }, e.dir ? '📁' : e.link ? '🔗' : '📄'),
      h('div', { class: 'grow' }, h('div', { class: 'main' }, e.name + (e.target ? ' → ' + e.target : '')),
        h('div', { class: 'sub mono' }, (e.dir ? '' : fmtSize(e.size) + ' · ') + new Date(e.mtime * 1000).toLocaleString() + ' · ' + e.perms + ' ' + e.owner))))
      : [h('div', { class: 'sheet-note' }, tr('빈 폴더'))]))));
}

async function rmOpen(host, rpath, e) {
  const big = e && e.size > 5 * 1024 * 1024;
  if (big && !confirm(tr('{s} 파일입니다. 통째로 받아서 로그 보기로 열까요? (읽기만 됩니다)', { s: fmtSize(e.size) }))) return;
  toast(tr('받는 중…'));
  let r;
  try { r = await api('POST', '/api/remote/get', { host, path: rpath, big }); }
  catch (err) {
    if (err.body && err.body.unpushed) {
      await openFile(err.body.local);
      const t = tabFor(err.body.local);
      if (t) { t.remote = { host, path: rpath }; rmAfterSave(t, { ok: false, error: tr('이 사본에 서버에 아직 올리지 않은 수정이 있습니다') }); }
      return;
    }
    if (err.body && err.body.tooBig) { if (confirm(tr('{s} 파일입니다. 통째로 받아서 로그 보기로 열까요? (읽기만 됩니다)', { s: fmtSize(err.body.size) }))) { try { r = await api('POST', '/api/remote/get', { host, path: rpath, big: true }); } catch (e2) { rmError(e2, host); return; } } else return; }
    else { rmError(err, host); return; }
  }
  if (!r.editable || RM_LOG.test(rpath)) { openLog(r.local); if (!r.editable) toast(tr('큰 파일은 읽기만 됩니다')); return; }
  await openFile(r.local);
  const t = tabFor(r.local);
  if (t) { t.remote = { host, path: rpath }; toast(tr('서버 파일 사본을 열었습니다. 저장하면 {h}에도 올라갑니다', { h: host })); }
}

// After a save of a server copy (the bridge put it back, or could not).
function rmAfterSave(t, rem) {
  if (!rem) return false;
  if (rem.ok) { toast(tr('저장됨 · 서버({h})에도 올렸습니다', { h: rem.host })); return true; }
  const retry = async (force) => {
    try { const r = await api('POST', '/api/remote/push', { local: t.path, force }); setNote(t, null); toast(tr('서버({h})에 올렸습니다', { h: r.host })); }
    catch (e) { if (e.body && e.body.remoteChanged) rmAfterSave(t, { ok: false, ...e.body, error: e.message }); else rmError(e, (t.remote || {}).host); }
  };
  if (rem.remoteChanged) {
    const actions = [];
    if (rem.theirs != null) actions.push([tr('차이 보기'), () => showDiff(t, rem.theirs.replace(/\r\n/g, '\n'), t.ed.getText(), tr('서버(지금) → 내 편집'))]);
    actions.push([tr('서버에 덮어쓰기'), () => { if (confirm(tr('서버에서 바뀐 내용을 내 것으로 덮을까요?'))) retry(true); }, true]);
    actions.push([tr('서버 것 불러오기'), async () => {
      if (!confirm(tr('내 편집을 버리고 서버의 지금 내용을 불러올까요?'))) return;
      try { const i = (await api('GET', '/api/remote/info?' + q({ path: t.path }))).info; await api('POST', '/api/remote/get', { host: i.host, path: i.path, overwrite: true }); setNote(t, null); t.dirty = false; await checkTab(t); toast(tr('서버 것을 불러왔습니다')); }
      catch (e) { rmError(e, (t.remote || {}).host); }
    }]);
    setNote(t, { kind: 'warn', text: tr('휴대폰에는 저장했지만 서버에는 올리지 않았습니다: 연 뒤에 서버 파일이 바뀌었습니다 (다른 사람 또는 배포).'), actions });
  } else {
    setNote(t, { kind: 'warn', text: tr('휴대폰에는 저장했지만 서버에 올리지 못했습니다') + ': ' + rem.error, actions: [[tr('다시 올리기'), () => retry(false), true]] });
  }
  return true;
}
