// FieldWind: files on servers (SFTP, lib/remote.js). Servers sheet, folder tab, open a server
// file (a copy under ~/remote/<server>/; saving puts it back if the server still has what we took).

let rmHostsCache = null;
const RM_LOG = /\.(log|out|txt\.\d+|log\.\d+)$|catalina|nohup/i;

async function openRemote(anchor) {
  let r;
  try { r = await api('GET', '/api/remote/hosts'); rmHostsCache = r.hosts; } catch (e) { toast(e.message); return; }
  const row = (main, sub, onclick, extra) => h('div', { class: 'svc-row fx-place' }, h('span', { class: 'icon' }, '🖥'),
    h('div', { class: 'grow', onclick }, h('div', { class: 'main' }, main), sub ? h('div', { class: 'sub mono' }, sub) : null), extra || null);
  const addr = (x) => (x.user ? x.user + '@' : '') + (x.hostName || x.host) + (x.port && x.port !== 22 ? ':' + x.port : '');
  fx.view = () => [h('div', { class: 'sheet-title' }, tr('서버 (SFTP)')),
    ...(r.hosts.length ? r.hosts.map((x) => row(x.name, addr(x) + (x.from === 'config' ? ' · ~/.ssh/config' : '') + rmTags(x), () => { closeSheet(); rmBrowse(x.name, load('pocketRmDir:' + x.name) || ''); },
      h('button', { class: 'btn small', title: tr('설정'), onclick: () => rmAddHost(x) }, '⚙')))
      : [h('div', { class: 'sheet-note' }, tr('아직 서버가 없습니다. "서버 추가"를 누르세요.'))]),
    h('div', { class: 'sheet-note' }, r.key.exists ? tr('이 휴대폰의 SSH 키로 접속합니다. 처음 접속하는 서버는 "키 등록"부터 하세요.') : tr('SSH 키가 아직 없습니다. "키 등록"에서 만들 수 있습니다.')),
    h('div', { class: 'sheet-note' }, tr('안 되는 것: sudo가 필요한 파일(root·tomcat 소유), OTP·메뉴를 거치는 접근제어 게이트웨이. 이런 곳은 터미널에서 ssh로 하세요.')),
    h('div', { class: 'sheet-btns' },
      h('button', { class: 'btn', onclick: () => rmKeySheet(null) }, tr('키 등록')),
      h('button', { class: 'btn', onclick: () => rmAddHost() }, tr('서버 추가')),
      h('button', { class: 'btn primary', onclick: () => closeSheet() }, tr('닫기')))];
  openSheet('fx', anchor);
}

const rmTags = (x) => [x.auth === 'password' ? ' · ' + tr('비밀번호') + (x.loggedIn ? ' ✓' : '') : '', x.legacy ? ' · ' + tr('옛 서버') : '', x.jump ? ' · ' + tr('경유') + ' ' + x.jump : '', x.encoding === 'euc-kr' ? ' · EUC-KR' : ''].join('');

// Add a server, or change one (⚙): how it logs in, old-server compatibility, jump host, file names.
function rmAddHost(x) {
  const edit = Boolean(x);
  const f = (ph, extra) => h('input', { class: 'sheet-input', placeholder: ph, autocapitalize: 'off', spellcheck: 'false', ...(extra || {}) });
  const name = f(tr('이름 (예: 운영WAS1)'), { value: edit ? x.name : '' }); const host = f(tr('주소 (예: 10.0.0.5)'), { value: edit ? x.host : '' });
  const user = f(tr('계정 (예: jeus)'), { value: edit && x.user ? x.user : '' }); const port = f(tr('포트 (기본 22)'), { inputmode: 'numeric', value: edit && x.port && x.port !== 22 ? String(x.port) : '' });
  const jump = f(tr('경유 서버 (예: admin@10.0.0.1:22, 없으면 비움)'), { value: edit && x.jump ? x.jump : '' });
  const auth = h('select', { class: 'sheet-input' }, h('option', { value: 'key' }, tr('키로 접속 (권장)')), h('option', { value: 'password' }, tr('비밀번호로 접속 (키 등록이 막힌 서버)')));
  auth.value = edit && x.auth === 'password' ? 'password' : 'key';
  const enc = h('select', { class: 'sheet-input' }, h('option', { value: '' }, tr('파일 이름: 자동')), h('option', { value: 'utf-8' }, tr('파일 이름: UTF-8')), h('option', { value: 'euc-kr' }, tr('파일 이름: EUC-KR (옛 한글 서버)')));
  enc.value = edit && x.encoding ? x.encoding : '';
  const legacy = h('input', { type: 'checkbox' }); legacy.checked = Boolean(edit && x.legacy);
  const jumpAuth = h('select', { class: 'sheet-input' }, h('option', { value: 'key' }, tr('경유 서버: 키로 접속')), h('option', { value: 'password' }, tr('경유 서버: 비밀번호 따로')));
  jumpAuth.value = edit && x.jumpAuth === 'password' ? 'password' : 'key';
  const backup = h('select', { class: 'sheet-input' }, h('option', { value: 'home' }, tr('서버 백업: 접속 계정 홈의 .fw-backup (권장)')), h('option', { value: 'beside' }, tr('서버 백업: 원본 옆 (웹 폴더면 홈으로)')));
  backup.value = edit && x.backup === 'beside' ? 'beside' : 'home';
  const besideDeploy = h('input', { type: 'checkbox' }); besideDeploy.checked = Boolean(edit && x.deployBeside);
  const noShell = h('input', { type: 'checkbox' }); noShell.checked = Boolean(edit && x.noShell);
  const config = edit && x.from === 'config';
  if (config) for (const i of [name, host, user, port]) i.disabled = true;
  const go = async () => {
    const b = { name: name.value.trim() || host.value.trim(), auth: auth.value, legacy: legacy.checked, jump: jump.value.trim(), encoding: enc.value, backup: backup.value, jumpAuth: jumpAuth.value, deployBeside: besideDeploy.checked, noShell: noShell.checked };
    try {
      if (config) await api('POST', '/api/remote/prefs', b);
      else {
        if (edit && x.name !== b.name) await api('POST', '/api/remote/remove-host', { name: x.name });
        await api('POST', '/api/remote/hosts', { ...b, host: host.value.trim(), user: user.value.trim(), port: port.value.trim() || 22 });
      }
      closeSheet(); openRemote();
    } catch (e) { toast(tr('저장하지 못했습니다') + ': ' + e.message); }
  };
  const cleanup = () => rmBackupsSheet(x.name);
  const remove = async () => { if (!confirm(tr("'{n}' 서버를 목록에서 뺄까요?", { n: x.name }))) return; await api('POST', '/api/remote/remove-host', { name: x.name }); closeSheet(); openRemote(); };
  fx.view = () => [h('div', { class: 'sheet-title' }, edit ? x.name : tr('서버 추가'), config ? h('span', { class: 'muted' }, '~/.ssh/config') : null), name, host, user, port, auth, jump, jumpAuth, enc, backup,
    edit && x.deployBeside ? h('label', { class: 'opt-row' }, besideDeploy, h('div', { class: 'grow' }, h('div', { class: 'main' }, tr('배포 백업: 원본 옆 (기억됨)')), h('div', { class: 'sub' }, tr('홈이 다른 디스크라 배포 때 원래 파일을 같은 배포 폴더에 숨긴 이름으로 남깁니다. 끄면 다음 배포에서 다시 홈을 먼저 씁니다.')))) : null,
    // a new server: say once, before the first deploy, that this exists (audited customer servers)
    edit ? null : h('div', { class: 'sheet-note' }, tr('고객사 운영 서버처럼 명령 감사가 있는 서버라면 아래 "서버에서 명령 실행 안 함"을 켜 두세요. 파일 올리기와 배포는 그대로 됩니다.')),
    h('label', { class: 'opt-row' }, noShell, h('div', { class: 'grow' }, h('div', { class: 'main' }, tr('서버에서 명령 실행 안 함 (SFTP만)')), h('div', { class: 'sub' }, tr('앱이 이 서버에서 명령을 실행하지 않습니다. 배포 뒤 소유자 이름 확인(stat)과 20MB 넘는 파일의 내용 대조(sha256sum)를 건너뛰고(소유자는 번호로, 큰 파일은 크기로만 확인), PC 세션 보기(ls, stat, head, cut, tail, tmux, 넘겨받을 때 claude·pgrep·kill, 연결 점검 uname·claude --version)에도 쓰지 않습니다. 명령 감사가 있는 고객사 운영 서버나 SFTP 전용 계정이면 켜 두기를 권합니다.')))),
    h('label', { class: 'opt-row' }, legacy, h('div', { class: 'grow' }, h('div', { class: 'main' }, tr('옛 서버 호환')), h('div', { class: 'sub' }, tr('옛 AIX·Solaris·SunSSH: ssh-rsa, SHA1 키 교환, CBC 암호를 켭니다. 접속이 "no matching ..."로 실패할 때만')))),
    h('div', { class: 'sheet-note' }, tr('비밀번호는 저장하지 않습니다. 키로 접속하면 "키 등록"으로 한 번 등록하고, 비밀번호로 접속하면 브리지가 켜져 있는 동안만 기억합니다.')),
    edit ? h('button', { class: 'opt-row', onclick: cleanup }, h('span', { class: 'check' }, '🗄'), h('div', { class: 'grow' }, h('div', { class: 'main' }, tr('서버 백업 정리')), h('div', { class: 'sub' }, tr('~/.fw-backup에 쌓인 백업 보기·지우기')))) : null,
    h('div', { class: 'sheet-btns' }, edit && !config ? h('button', { class: 'btn', onclick: remove }, tr('목록에서 빼기')) : null, h('button', { class: 'btn', onclick: () => openRemote() }, tr('취소')), h('button', { class: 'btn primary', onclick: go }, edit ? tr('저장') : tr('추가')))];
  openSheet('fx');
  if (!edit) setTimeout(() => name.focus(), 50);
}

// Passwords for this session (memory in the bridge only): the server's, and the jump host's
// when it has its own; then the same action again.
function rmPasswordSheet(host, retry, expired) {
  const x = (rmHostsCache || []).find((y) => y.name === host) || {};
  const needJump = x.jump && x.jumpAuth === 'password';
  const needMain = x.auth === 'password' || !needJump;
  const pass = needMain ? h('input', { class: 'sheet-input', type: 'password', placeholder: tr('서버 비밀번호'), autocomplete: 'current-password' }) : null;
  const jpass = needJump ? h('input', { class: 'sheet-input', type: 'password', placeholder: tr('경유 서버 비밀번호 ({j})', { j: x.jump }), autocomplete: 'off' }) : null;
  const go = async () => {
    if ((pass && !pass.value) || (jpass && !jpass.value)) return;
    const b = { host, pass: pass ? pass.value : '', jumpPass: jpass ? jpass.value : '' };
    if (pass) pass.value = ''; if (jpass) jpass.value = '';
    try { await api('POST', '/api/remote/login', b); closeSheet(); toast(tr('접속했습니다 (비밀번호는 브리지가 켜져 있는 동안만 기억)')); if (retry) retry(); }
    catch (e) {
      if (e.body && e.body.expired) { rmPasswordSheet(host, retry, true); return; }
      if (e.body && e.body.hostKeyNew) { closeSheet(); rmHostKeySheet(host, retry); return; } // (the password is kept meanwhile)
      toast(e.body && e.body.auth ? tr('비밀번호가 맞지 않습니다') : e.message); }
  };
  for (const i of [pass, jpass]) if (i) i.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') go(); });
  fx.view = () => [h('div', { class: 'sheet-title' }, tr('서버 비밀번호'), h('span', { class: 'muted' }, host)),
    expired ? h('div', { class: 'sheet-note warn-text' }, tr('비밀번호가 만료된 것 같습니다. 터미널에서 ssh로 한 번 접속해 새 비밀번호로 바꾼 뒤 여기에 새 비밀번호를 넣으세요.')) : null,
    pass, jpass,
    h('div', { class: 'sheet-note' }, tr('휴대폰에 저장하지 않습니다. 브리지를 다시 켜면 다시 묻습니다. OTP를 따로 묻는 서버는 터미널에서 접속하세요.')),
    h('div', { class: 'sheet-btns' }, h('button', { class: 'btn', onclick: () => { closeSheet(); rmKeySheet(host); } }, tr('대신 키 등록')), h('button', { class: 'btn', onclick: () => closeSheet() }, tr('취소')), h('button', { class: 'btn primary', onclick: go }, tr('접속')))];
  openSheet('fx');
  setTimeout(() => (pass || jpass).focus(), 50);
}

// The phone's public key, and ssh-copy-id typed into a terminal (the user types the password there).
async function rmKeySheet(hostName) {
  let r; let k;
  try { r = await api('GET', '/api/remote/hosts'); k = r.key; } catch (e) { toast(e.message); return; }
  const make = async () => { try { k = await api('POST', '/api/remote/key'); renderSheet(); } catch (e) { toast(e.message); } };
  const copyId = async (x) => {
    // ssh-copy-id itself runs a command on the server (it edits authorized_keys there)
    if (x.noShell && !confirm(tr("'{n}' 서버는 \"서버에서 명령 실행 안 함\"으로 설정되어 있습니다. 키 등록(ssh-copy-id)은 서버에서 명령을 한 번 실행합니다(~/.ssh/authorized_keys에 키 추가). 계속할까요?", { n: x.name }))) return;
    const cmd = 'ssh-copy-id ' + (x.from === 'app' ? (x.port && x.port !== 22 ? '-p ' + x.port + ' ' : '') + (x.user ? x.user + '@' : '') + x.host : x.name);
    closeSheet(); closeViewer();
    await openTermView();
    const t = termActive();
    setTimeout(() => { if (t) termSend(t, cmd); toast(tr('명령을 넣어 두었습니다. Enter를 누르고 서버 비밀번호를 입력하세요')); }, 600);
  };
  fx.view = () => [h('div', { class: 'sheet-title' }, tr('키 등록')),
    k.exists ? h('div', { class: 'sheet-note' }, tr('이 휴대폰의 공개 키입니다. 서버의 ~/.ssh/authorized_keys에 들어가면 비밀번호 없이 접속합니다.')) : h('div', { class: 'sheet-note' }, tr('먼저 이 휴대폰의 키를 만듭니다 (~/.ssh/id_ed25519, 암호 없음: 휴대폰 잠금이 보호합니다).')),
    k.exists ? h('pre', { class: 'rm-pub mono' }, k.pub) : null,
    ...(k.exists ? k.keys.slice(1).map((x) => h('pre', { class: 'rm-pub mono' }, x.pub)) : []),
    k.exists ? h('div', { class: 'sheet-btns' },
      k.keys.some((x) => x.type === 'rsa') ? null : h('button', { class: 'btn', onclick: async () => { try { k = await api('POST', '/api/remote/key', { type: 'rsa' }); renderSheet(); } catch (e) { toast(e.message); } } }, tr('옛 서버용 RSA 키')),
      h('button', { class: 'btn', onclick: () => copyText(k.keys.map((x) => x.pub).join('\n')) }, tr('공개 키 복사'))) : h('div', { class: 'sheet-btns' }, h('button', { class: 'btn primary', onclick: make }, tr('키 만들기'))),
    k.exists ? h('div', { class: 'sheet-note' }, tr('OpenSSH 6.5보다 옛 서버(옛 AIX·Solaris)는 ed25519 키를 모릅니다. 그런 서버에는 RSA 키도 만들어 등록하세요.')) : null,
    k.exists ? h('div', { class: 'sheet-title fx-sub-title' }, tr('터미널에서 서버에 등록 (비밀번호 한 번)')) : null,
    ...(k.exists ? r.hosts.filter((x) => !hostName || x.name === hostName).map((x) => h('button', { class: 'opt-row', onclick: () => copyId(x) }, h('span', { class: 'check' }, '›'),
      h('div', { class: 'grow' }, h('div', { class: 'main' }, x.name), h('div', { class: 'sub mono' }, 'ssh-copy-id …')))) : []),
    h('div', { class: 'sheet-btns' }, h('button', { class: 'btn primary', onclick: () => closeSheet() }, tr('닫기')))];
  openSheet('fx');
}

// A server (or its jump host) seen for the first time: its key's fingerprint, saved only when the
// user says it is the right one; then the same action again.
async function rmHostKeySheet(host, retry) {
  let r;
  try { r = await api('POST', '/api/remote/hostkey-probe', { host }); } catch (e) { if (e.body && e.body.hostKeyNew) toast(e.message); else rmError(e, host, retry); return; }
  if (!r.id) { if (retry) retry(); return; } // saved meanwhile
  const save = async () => {
    try { await api('POST', '/api/remote/hostkey-accept', { id: r.id }); closeSheet(); toast(tr('서버 지문을 저장했습니다')); if (retry) retry(); }
    catch (e) { toast(e.message); }
  };
  fx.view = () => [h('div', { class: 'sheet-title' }, tr('처음 접속하는 서버'), h('span', { class: 'muted' }, host)),
    h('div', { class: 'sheet-note' }, tr('이 휴대폰이 처음 보는 서버입니다. 아래 지문이 서버 담당자가 알려 준 것과 같은지 확인하세요. 같으면 저장하고, 다음부터는 지문이 바뀌면 접속을 막습니다.')),
    ...r.keys.map((k) => h('div', { class: 'rm-hostkey' }, h('div', { class: 'main' }, k.host + '  ' + k.type), h('pre', { class: 'rm-pub mono' }, k.fp))),
    h('div', { class: 'sheet-note muted' }, tr('서버에서 확인하는 명령: ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub (종류가 ECDSA·RSA면 그 이름의 파일)')),
    h('div', { class: 'sheet-btns' }, h('button', { class: 'btn', onclick: () => closeSheet() }, tr('취소')), h('button', { class: 'btn primary', onclick: save }, tr('저장하고 접속')))];
  openSheet('fx');
}

function rmError(e, host, retry) {
  if (e.body && e.body.hostKeyNew) { rmHostKeySheet(host, retry); return; }
  if (e.body && e.body.profileNoise) { toast(tr('서버의 로그인 스크립트(.profile, .bashrc)가 글자를 출력해 sftp가 깨졌습니다. 그 출력(echo, stty 등)을 [ -t 0 ] 조건 안에 넣어 달라고 서버 담당자에게 요청하세요') + ': ' + e.message); return; }
  if (e.body && e.body.auth) {
    const x = (rmHostsCache || []).find((y) => y.name === host);
    if (e.body.expired) { rmPasswordSheet(host, retry, true); return; }
    if (e.body.password || (x && (x.auth === 'password' || x.jumpAuth === 'password'))) { rmPasswordSheet(host, retry); return; }
    toast(tr('서버가 키를 받지 않습니다. 키를 등록하거나 서버 설정(⚙)에서 비밀번호 접속을 고르세요')); rmKeySheet(host); return;
  }
  if (e.body && e.body.legacy) { toast(tr('서버가 옛 방식만 압니다. 서버 설정(⚙)에서 "옛 서버 호환"을 켜세요') + ': ' + e.message); return; }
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
  if (!rmHostsCache) { try { rmHostsCache = (await api('GET', '/api/remote/hosts')).hosts; } catch { /* later */ } }
  try { r = await api('GET', '/api/remote/ls?' + q({ host, path: dir || '' })); } catch (e) { rmError(e, host, () => rmBrowse(host, dir)); t.el.replaceChildren(h('div', { class: 'sheet-note warn-text' }, e.body && e.body.hostKeyNew ? tr('처음 접속하는 서버라 지문 확인을 기다립니다') : e.message)); return; }
  t.rmPath = r.path; store('pocketRmDir:' + host, r.path);
  const up = r.path.replace(/\/[^/]+\/?$/, '') || '/';
  const pathIn = h('input', { class: 'sheet-input mono', value: r.path, autocapitalize: 'off', spellcheck: 'false' });
  pathIn.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') rmBrowse(host, pathIn.value.trim()); });
  const list = r.entries.slice().sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name));
  const join = (n) => (r.path === '/' ? '' : r.path) + '/' + n;
  t.el.replaceChildren(h('div', { class: 'log-view rm-view' },
    h('div', { class: 'vcs-head' }, h('div', { class: 'grow' }, pathIn),
      h('button', { class: 'btn small', onclick: () => rmBrowse(host, up) }, tr('↑ 위로')),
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
      if (t) { t.remote = { host, path: rpath }; rmAfterSave(t, err.body.pending ? { ok: false, pending: true, backup: err.body.backup, error: '' } : { ok: false, error: tr('이 사본에 서버에 아직 올리지 않은 수정이 있습니다') }); }
      return;
    }
    if (err.body && err.body.tooBig) { if (confirm(tr('{s} 파일입니다. 통째로 받아서 로그 보기로 열까요? (읽기만 됩니다)', { s: fmtSize(err.body.size) }))) { try { r = await api('POST', '/api/remote/get', { host, path: rpath, big: true }); } catch (e2) { rmError(e2, host, () => rmOpen(host, rpath, e)); return; } } else return; }
    else { rmError(err, host, () => rmOpen(host, rpath, e)); return; }
  }
  if (!r.editable || RM_LOG.test(rpath)) { openLog(r.local); if (!r.editable) toast(tr('큰 파일은 읽기만 됩니다')); return; }
  await openFile(r.local);
  const t = tabFor(r.local);
  if (t) { t.remote = { host, path: rpath, owner: e && e.owner, perms: e && e.perms }; toast(tr('서버 파일 사본을 열었습니다. 저장하면 {h}에도 올라갑니다', { h: host })); }
}

// After a save of a server copy (the bridge put it back, or could not).
function rmAfterSave(t, rem) {
  if (!rem) return false;
  const bakName = (b) => (b ? (/^\//.test(b) ? b.split('/').pop() : '~/' + b) : '');
  if (rem.ok) { toast(tr('저장됨 · 서버({h})에도 올렸습니다', { h: rem.host }) + (rem.backup ? ' · ' + tr('서버 백업: {b}', { b: bakName(rem.backup) }) : '')); setNote(t, null); return true; }
  const host = (t.remote || {}).host;
  const retry = async (opts) => {
    try { const r = await api('POST', '/api/remote/push', { local: t.path, ...(opts || {}) }); rmAfterSave(t, r); }
    catch (e) { if (e.body && (e.body.remoteChanged || e.body.backupFailed || e.body.backupFallback || e.body.pending || e.body.perm || e.body.verifyFailed)) rmAfterSave(t, { ok: false, ...e.body, error: e.message }); else rmError(e, host, () => retry(opts)); }
  };
  const bak = rem.backup ? ' ' + tr('서버 백업: {b}', { b: bakName(rem.backup) }) : '';
  if (rem.remoteChanged) {
    const actions = [];
    if (rem.theirs != null) actions.push([tr('차이 보기'), () => showDiff(t, rem.theirs.replace(/\r\n/g, '\n'), t.ed.getText(), tr('서버(지금) → 내 편집'))]);
    actions.push([tr('서버에 덮어쓰기'), () => { if (confirm(tr('서버에서 바뀐 내용을 내 것으로 덮을까요? (서버의 지금 파일은 .bak으로 남깁니다)'))) retry({ force: true }); }, true]);
    actions.push([tr('서버 것 불러오기'), async () => {
      if (!confirm(tr('내 편집을 버리고 서버의 지금 내용을 불러올까요?'))) return;
      try { const i = (await api('GET', '/api/remote/info?' + q({ path: t.path }))).info; await api('POST', '/api/remote/get', { host: i.host, path: i.path, overwrite: true }); setNote(t, null); t.dirty = false; await checkTab(t); toast(tr('서버 것을 불러왔습니다')); }
      catch (e) { rmError(e, host); }
    }]);
    setNote(t, { kind: 'warn', text: tr('휴대폰에는 저장했지만 서버에는 올리지 않았습니다: 연 뒤에 서버 파일이 바뀌었습니다 (다른 사람 또는 배포).'), actions });
  } else if (rem.backupFallback) {
    setNote(t, { kind: 'warn', text: tr('서버 홈(~/.fw-backup)에 백업을 만들 수 없어 아직 올리지 않았습니다 ({r}). 원본 옆에 백업을 만들고 올릴까요? 웹 서버가 이 폴더를 보여 준다면 백업 파일을 누구나 받을 수 있으니 주의하세요.', { r: rem.reason || '' }) + ' ' + rem.backupFallback.split('/').pop(),
      actions: [[tr('원본 옆에 백업하고 올리기'), () => { if (confirm(tr('이 위치에 백업을 만들고 올릴까요?\n{p}', { p: rem.backupFallback }))) retry({ allowBeside: true }); }, true]] });
  } else if (rem.backupFailed && rem.diskFull && rem.maybe) {
    setNote(t, { kind: 'error', text: '⚠ ' + tr('서버가 백업 쓰기를 거부해서 올리지 않았습니다 (디스크가 꽉 찼거나 권한 문제일 수 있음). 서버 파일은 그대로입니다. 서버 설정(⚙)에서 백업 위치를 바꾸거나 원인을 확인한 뒤 다시 올리세요.'), actions: [[tr('다시 올리기'), () => retry(), true]] });
  } else if (rem.backupFailed && rem.diskFull) {
    setNote(t, { kind: 'error', text: '⚠ ' + tr('서버 디스크가 꽉 차서 백업도 만들 수 없어 올리지 않았습니다. 서버 파일은 그대로입니다. 디스크를 비운 뒤 다시 올리세요 (백업 없이 올리면 파일이 잘릴 수 있어 막아 두었습니다).'), actions: [[tr('다시 올리기'), () => retry(), true]] });
  } else if (rem.backupFailed) {
    setNote(t, { kind: 'warn', text: tr('서버에 백업(.bak)을 만들 수 없어 올리지 않았습니다 (폴더에 쓰기 권한 없음).'), actions: [[tr('백업 없이 올리기'), () => { if (confirm(tr('되돌릴 백업 없이 서버 파일을 덮을까요?'))) retry({ noBackup: true }); }, true]] });
  } else if (rem.perm) {
    setNote(t, { kind: 'warn', text: tr('접속 계정으로는 이 파일을 쓸 수 없습니다 (소유자 {o}, 권한 {p}). root·tomcat 소유 파일은 터미널에서 sudo로 고치세요. 휴대폰 사본에는 저장되어 있습니다.', { o: (t.remote && t.remote.owner) || rem.owner || '?', p: rem.perms || (t.remote && t.remote.perms) || '?' }) });
  } else if (rem.uploadFailed && rem.restored) {
    setNote(t, { kind: 'warn', text: (rem.diskFull ? tr('서버 디스크가 꽉 차서 올리지 못했습니다.') : tr('올리는 중에 실패했습니다.')) + ' ' + tr('서버 파일은 원래 내용으로 되돌려 두었습니다. 휴대폰 사본에는 저장되어 있습니다.') + bak, actions: [[tr('다시 올리기'), () => retry(), true]] });
  } else if (rem.uploadFailed) {
    setNote(t, { kind: 'error', text: '⚠ ' + tr('서버 파일이 지금 반쪽(잘린) 상태일 수 있습니다. 되돌리지도 못했습니다. 연결되면 바로 "다시 올리기"를 누르거나, 서버에서 백업으로 되돌리세요.') + bak, actions: [[tr('다시 올리기'), () => retry(), true]] });
  } else if (rem.pending) {
    setNote(t, { kind: 'warn', text: tr('올리는 중에 연결이 끊겼습니다. 서버 파일이 잘린 채일 수 있습니다. 연결되면 바로 다시 올리세요.') + bak, actions: [[tr('다시 올리기'), () => retry(), true]] });
  } else if (rem.verifyFailed) {
    setNote(t, { kind: 'warn', text: (rem.restored ? tr('올린 뒤 서버 파일이 내 것과 달라 원래 내용으로 되돌렸습니다.') : tr('올린 뒤 서버 파일이 내 것과 다릅니다. 되돌리지도 못했습니다.')) + bak, actions: [[tr('다시 올리기'), () => retry(), true]] });
  } else {
    setNote(t, { kind: 'warn', text: tr('휴대폰에는 저장했지만 서버에 올리지 못했습니다') + ': ' + rem.error, actions: [[tr('다시 올리기'), () => retry(), true]] });
  }
  return true;
}

// After a folder deploy: files on the server that the folder does not have (left-over classes).
function rmServerOnly(u) {
  if (!u || !u.serverOnlyCount) return;
  alert(tr('서버에만 있는 파일이 {n}개 있습니다. 휴대폰에서 지운 class나 JSP라면 서버에 그대로 남아 실행될 수 있으니 확인하세요 (자동으로 지우지 않습니다).', { n: u.serverOnlyCount }) + '\n\n' + u.serverOnly.slice(0, 30).join('\n') + (u.serverOnlyCount > 30 ? '\n…' : ''));
}

// ~/.fw-backup on a server: newest first, choose and remove, or everything older than 30 days.
async function rmBackupsSheet(host) {
  let r;
  try { r = await api('GET', '/api/remote/backups?' + q({ host })); } catch (e) { rmError(e, host, () => rmBackupsSheet(host)); return; }
  const sel = new Set();
  const old = r.items.filter((b) => Date.now() / 1000 - b.mtime > 30 * 86400).map((b) => b.name);
  const del = async (names) => {
    if (!names.length || !confirm(tr('서버 백업 {n}개를 지울까요? 되돌릴 수 없습니다.', { n: names.length }))) return;
    try { await api('POST', '/api/remote/remove-backups', { host, names }); toast(tr('{n}개를 지웠습니다', { n: names.length })); rmBackupsSheet(host); } catch (e) { rmError(e, host); }
  };
  fx.view = () => [h('div', { class: 'sheet-title' }, tr('서버 백업'), h('span', { class: 'muted' }, host + ' · ~/.fw-backup · ' + tr('배포 폴더의 숨긴 백업'))),
    ...(r.items.length ? r.items.slice(0, 300).map((b) => { const ck = h('input', { type: 'checkbox', onchange: (e) => { if (e.target.checked) sel.add(b.name); else sel.delete(b.name); } });
      return h('label', { class: 'opt-row' }, ck, h('div', { class: 'grow' }, h('div', { class: 'main mono' }, b.beside || b.temp ? b.name : b.name.replace(/__/g, '/')), h('div', { class: 'sub' }, fmtSize(b.size) + ' · ' + new Date(b.mtime * 1000).toLocaleString() + (b.temp ? ' · ' + tr('연결이 끊긴 배포가 남긴 임시 파일') : b.beside ? ' · ' + tr('배포 폴더의 숨긴 백업') : '')))); })
      : [h('div', { class: 'sheet-note' }, tr('백업이 없습니다.'))]),
    h('div', { class: 'sheet-btns' },
      old.length ? h('button', { class: 'btn', onclick: () => del(old) }, tr('30일 지난 것 ({n}개)', { n: old.length })) : null,
      r.items.length ? h('button', { class: 'btn danger', onclick: () => del([...sel]) }, tr('고른 것 지우기')) : null,
      h('button', { class: 'btn primary', onclick: () => closeSheet() }, tr('닫기')))];
  openSheet('fx');
}

// Deploy: a file on this phone (a build's war or class, a script) onto a server folder. A file of
// that name there is moved to ~/.fw-backup first (on the server), and moved back if it fails.
// opts.folder: the files of that folder keep their places under the server folder (sub-folders made).
// A long upload, followed at the bottom of the screen: how much is on the server, about how long
// is left, and [취소] (the bridge stops it and takes the temporary files away; not once the files
// are being put in place). Shown only when it takes more than a few seconds.
function uploadBar(jobId) {
  let el = null; let timer = null; let stopped = false;
  const mb = (n) => (n / 1048576).toFixed(1);
  const tick = async () => {
    let p; try { p = await api('GET', '/api/remote/upload-progress?' + q({ id: jobId })); } catch { return; }
    if (stopped || !p.known) return;
    if (!el) {
      el = h('div', { class: 'upload-bar' }, h('span', { class: 'grow' }), h('button', { class: 'btn small danger', onclick: async (ev) => { ev.target.disabled = true; try { const r = await api('POST', '/api/remote/upload-cancel', { id: jobId }); if (!r.ok) toast(tr('이미 바꿔 넣는 중이라 취소할 수 없습니다')); } catch (e) { toast(e.message); } } }, tr('취소')));
      document.body.append(el);
    }
    const left = p.sent > 0 && p.phase === 'upload' ? Math.max(0, Math.round((p.total - p.sent) / (p.sent / p.ms) / 1000)) : null;
    el.firstChild.textContent = p.phase === 'upload'
      ? (p.sent > 0 ? tr('올리는 중 {a} / {b} MB', { a: mb(p.sent), b: mb(p.total) }) + (left != null ? ' · ' + tr('약 {m}분 남음', { m: Math.max(1, Math.round(left / 60)) }) : '')
        : tr('서버에 연결해 올리는 중 ({b} MB)', { b: mb(p.total) }))
      : p.phase === 'verify' ? tr('서버에서 내용 대조 중…') : p.phase === 'swap' ? tr('바꿔 넣는 중…') : tr('준비 중…');
    el.lastChild.style.display = p.phase === 'upload' || p.phase === 'prepare' ? '' : 'none'; // not while checking or putting in place (it would not stop at once)
  };
  const start = setTimeout(() => { if (!stopped) { tick(); timer = setInterval(tick, 3000); } }, 3000);
  return { stop: () => { stopped = true; clearTimeout(start); clearInterval(timer); if (el) el.remove(); } };
}

async function rmUploadSheet(localOrList, opts = {}) {
  const locals = opts.folder ? [] : Array.isArray(localOrList) ? localOrList : [localOrList];
  const local = opts.folder || locals[0];
  const changed = h('input', { type: 'checkbox' }); changed.checked = load('pocketRmChangedOnly') === '1';
  let r;
  try { r = await api('GET', '/api/remote/hosts'); rmHostsCache = r.hosts; } catch (e) { toast(e.message); return; }
  if (!r.hosts.length) { toast(tr('서버가 없습니다. ★ → 서버 (SFTP)에서 먼저 추가하세요')); return; }
  const sel = h('select', { class: 'sheet-input' }, ...r.hosts.map((x) => h('option', { value: x.name }, x.name)));
  // the server chosen last time first (a deploy is usually to the same server again)
  const lastUp = load('pocketRmUpHost');
  if (opts.host) sel.value = opts.host; else if (lastUp && r.hosts.some((x) => x.name === lastUp)) sel.value = lastUp;
  const dir = h('input', { class: 'sheet-input mono', placeholder: tr('서버 폴더 (예: /app/tomcat/webapps)'), autocapitalize: 'off', spellcheck: 'false' });
  const fill = () => { dir.value = opts.rdir || load('pocketRmUpDir:' + sel.value) || load('pocketRmDir:' + sel.value) || ''; };
  sel.onchange = () => { opts.rdir = null; fill(); };
  fill();
  const go = async (allowBeside, gapOk) => {
    const rdir = dir.value.trim();
    if (!rdir.startsWith('/')) { toast(tr('서버 폴더는 /로 시작하는 전체 경로로 넣으세요')); return; }
    store('pocketRmUpDir:' + sel.value, rdir);
    store('pocketRmUpHost', sel.value);
    closeSheet(); toast(tr('올리는 중…'));
    const jobId = 'up-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    const bar = uploadBar(jobId);
    try {
      const u = await api('POST', '/api/remote/upload', { jobId, host: sel.value, ...(opts.folder ? { folder: opts.folder, changedOnly: changed.checked } : { locals }), rdir, allowBeside: Boolean(allowBeside), gapOk: Boolean(gapOk) });
      bar.stop();
      if (opts.folder) store('pocketRmChangedOnly', changed.checked ? '1' : '0');
      if (!(u.files || []).length) { toast(tr('바뀐 파일이 없어 올리지 않았습니다 ({n}개 같음)', { n: u.skipped || 0 }) + (u.compared && u.compared.n ? ' · ' + tr('비교하려고 {n}개 {s} 받음', { n: u.compared.n, s: fmtSize(u.compared.bytes) }) : '')); rmServerOnly(u); return; }
      const files = u.files || [u];
      const bk = (b) => (b && !b.startsWith('/') ? '~/' + b : b);
      const owners = files.filter((f) => f.ownerChanged);
      const modeBad = u.modeFailed || [];
      setTimeout(() => rmServerOnly(u), 600);
      toast((files.length > 1 ? tr('{n}개 파일을 올렸습니다 (바꾼 것 {r}개는 서버에 백업)', { n: files.length, r: files.filter((f) => f.replaced).length }) + ((u.made || []).length ? ' · ' + tr('새 폴더 {n}개', { n: u.made.length }) : '') + (u.skipped ? ' · ' + tr('같은 파일 {n}개는 건너뜀', { n: u.skipped }) : '') + (u.compared && u.compared.n ? ' · ' + tr('비교하려고 {n}개 {s} 받음', { n: u.compared.n, s: fmtSize(u.compared.bytes) }) : '') + (u.oldBackupsRemoved ? ' · ' + tr('이전 원본 옆 백업 {n}개 지움', { n: u.oldBackupsRemoved }) : '')
        : files[0].replaced ? tr('올렸습니다: {p} · 원래 파일은 백업: {b}', { p: files[0].path, b: bk(files[0].backup) }) : tr('올렸습니다: {p}', { p: files[0].path }))
        + (modeBad.length ? ' · ⚠ ' + tr('권한을 맞추지 못한 파일 {n}개: {p}', { n: modeBad.length, p: modeBad.slice(0, 3).join(', ') }) : '')
        + (owners.length ? ' · ⚠ ' + tr('파일 소유자가 바뀌었습니다 ({a} → {b}). WAS가 다른 계정으로 돈다면 읽지 못할 수 있으니 확인하세요', { a: owners[0].oldOwnerName || tr('계정 번호 {n}', { n: owners[0].oldOwner }), b: owners[0].ownerName || tr('계정 번호 {n}', { n: owners[0].owner }) }) : ''));
    } catch (e) {
      bar.stop();
      if (e.body && e.body.canceled) { toast(tr('올리기를 취소했습니다. 서버의 파일은 그대로입니다.')); return; }
      if (e.body && e.body.backupFallback) {
        const yes = await askSheet({ title: tr('서버 홈에 백업할 수 없습니다'), ok: tr('옆에 백업하고 바꿔 넣기'),
          lines: [tr('서버 홈(~/.fw-backup)으로 원래 파일을 옮길 수 없습니다. 홈이 다른 디스크이거나 가득 찼을 수 있습니다.'),
            tr('같은 폴더에 숨긴 백업 이름으로 남기고 바꿔 넣을까요? 이미 올린 파일은 다시 올리지 않습니다.'),
            { text: e.body.backupFallback, warn: false }, e.body.reason ? tr('이유') + ': ' + e.body.reason : null] });
        if (yes) go(true, gapOk);
        return;
      }
      // hard links refused (protected_hardlinks: the old file belongs to another account):
      // replacing then leaves a moment without the file, which a WAS can notice
      if (e.body && e.body.linkRefused) {
        const yes = await askSheet({ title: tr('잠깐 파일이 없는 순간이 생깁니다'), ok: tr('알고 바꿔 넣기'), danger: true,
          lines: [tr('이 서버는 접속 계정이 원래 파일에 하드 링크를 만들지 못하게 합니다. 다른 계정(tomcat 등) 소유 파일이면 흔한 일입니다.'),
            { text: tr('바꿔 넣는 동안 아주 짧은 순간(실측 약 0.05초) 파일이 없습니다. 그 순간 회선이 끊기면 다시 붙어 되돌릴 때까지 없습니다(보통 몇 초. 25초 안에 회선이 돌아오지 않으면, 앱이 알려 주는 백업에서 직접 되돌려야 합니다).'), warn: true },
            { text: tr('autoDeploy가 켜진 WAS는 그동안 앱을 내렸다 다시 올릴 수 있습니다. 운영 서버라면 WAS를 멈추고 하세요.'), warn: true },
            tr('올린 뒤 파일 소유자는 접속 계정이 됩니다. WAS가 다른 계정으로 돈다면 읽을 수 있는지 확인하세요(다음 배포부터는 틈 없이 바뀝니다).'),
            tr('이미 올린 파일은 다시 올리지 않습니다.'), e.body.reason ? tr('이유') + ': ' + e.body.reason : null] });
        if (yes) go(allowBeside || Boolean(e.body.beside), true);
        return;
      }
      if (e.body && e.body.perm) { toast(tr('이 서버 폴더에는 접속 계정으로 쓸 수 없습니다. root·tomcat 소유 폴더는 터미널에서 sudo로 하세요')); return; }
      if (e.body && e.body.uploadFailed && e.body.restored === false) { alert(tr('올리지 못했고, 아래 파일은 원래대로 되돌리지 못했습니다. 서버의 백업에서 직접 되돌리세요.') + '\n\n' + (e.body.files || []).join('\n') + (e.body.backup ? '\n\n' + tr('백업') + ': ' + e.body.backup : '') + '\n\n' + e.message); return; }
      if (e.body && e.body.uploadFailed && e.body.network) {
        // the line dropped: in the app's own large sheet, like the other deploy questions
        const b = e.body;
        const again = await askSheet({ title: tr('연결이 끊겨 올리지 못했습니다'), ok: tr('다시 올리기'),
          lines: [{ text: b.phase === 'swap' ? tr('바꿔 넣는 도중 연결이 끊겼습니다. 다시 연결해서 서버의 파일을 모두 원래대로 되돌려 두었습니다.')
            : b.phase === 'verify' ? tr('파일은 다 올렸지만, 바꿔 넣기 전에 연결이 끊겼습니다. 서버의 파일은 바뀌지 않았습니다.')
              : tr('올리는 도중 연결이 끊겼습니다. 서버의 파일은 바뀌지 않았습니다.'), warn: true },
          b.tempLeft ? tr('서버에 임시 파일이 남았습니다(다음에 올릴 때 덮어씁니다): {f}', { f: (b.temps || []).slice(0, 3).join(', ') }) : null,
          tr('회사 VPN으로 접속했다면 VPN이 다시 연결됐는지 먼저 확인하세요.'),
          tr('회선이 돌아왔으면 다시 올리세요. 처음부터 다시 올립니다.') + (b.bytes ? ' (' + fmtSize(b.bytes) + ')' : '')] });
        if (again) go(allowBeside, gapOk);
        return;
      }
      if (e.body && e.body.uploadFailed) {
        // in the large sheet, not a notice that is gone in seconds (a long upload failed)
        const again = await askSheet({ title: tr('올리지 못했습니다'), ok: tr('다시 올리기'),
          lines: [{ text: tr('올리지 못해 서버의 파일을 모두 원래대로 되돌려 두었습니다'), warn: true }, e.message] });
        if (again) go(allowBeside, gapOk);
        return;
      }
      rmError(e, sel.value, () => go(allowBeside, gapOk));
    }
  };
  fx.view = () => [h('div', { class: 'sheet-title' }, tr('서버에 올리기'), h('span', { class: 'muted mono' }, opts.folder ? tr('{f} 폴더째', { f: opts.folder.split('/').pop() }) : locals.length > 1 ? tr('{n}개 파일', { n: locals.length }) : local.split('/').pop())),
    sel, dir,
    opts.folder ? h('label', { class: 'opt-row' }, changed, h('div', { class: 'grow' }, h('div', { class: 'main' }, tr('바뀐 파일만 올리기')), h('div', { class: 'sub' }, tr('서버의 파일을 받아 내용이 똑같은 것만 건너뜁니다(시각으로는 판단하지 않습니다). 20MB가 넘는 파일은 늘 올립니다.')))) : null,
    opts.folder ? h('div', { class: 'sheet-note' }, tr('class가 많으면 바꿔 넣는 동안 WAS가 옛 class와 새 class를 섞어 읽을 수 있습니다. 운영 서버는 WAS를 멈추고 올리거나 war로 배포하세요.')) : null,
    h('div', { class: 'sheet-note' }, tr('먼저 숨긴 임시 이름으로 모두 올리고 내용을 맞춰 본 뒤, 한 번의 접속 안에서 같은 이름의 파일을 서버의 ~/.fw-backup으로 옮기고 새 파일로 바꿔 넣습니다. 올리는 동안 서버의 파일은 그대로입니다. 권한은 원래 파일(새 파일은 폴더의 다른 파일)을 따릅니다. WAS 재기동은 터미널에서 ssh -t로 하세요.')),
    h('div', { class: 'sheet-btns' }, h('button', { class: 'btn', onclick: () => closeSheet() }, tr('취소')), h('button', { class: 'btn primary', onclick: () => go(false) }, tr('올리기')))];
  openSheet('fx');
}
