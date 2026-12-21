// FieldWind web UI: Session handoff with a PC (bridge lib/handoff.js), two ways:
//  - 같은 Wi-Fi: the phone opens a listener and shows its address and a one-time code;
//    on the PC, pocket-handoff.js connects.
//  - git 저장소: packages go through a private repository both devices push to with their own
//    git sign-in (no token here); the sender shows a one-time code, the receiver types it.
// One of several classic scripts (ui/js/, order in index.html) sharing one global scope.
'use strict';

const HANDOFF_GET = 'irm https://raw.githubusercontent.com/ending1/fieldwind-install/main/pocket-bridge/lib/handoff.js -OutFile $HOME/pocket-handoff.js';
const HANDOFF_CMD = 'node $HOME/pocket-handoff.js';
let ho = null; // { mode, via, s, st (Wi-Fi listener), repo (repository setting), items, result, error, busy }

async function openHandoff(mode, s) {
  // 'github' is what 0.74 saved for the same choice
  ho = { mode, via: prefs.handoffVia === 'repo' || prefs.handoffVia === 'github' ? 'repo' : 'wifi', s: s || null };
  openSheet('handoff');
  await startHandoff();
}

async function startHandoff() {
  const cur = ho;
  Object.assign(cur, { st: null, error: null, busy: true, result: null, items: null, editing: false, taking: null });
  renderSheet();
  try {
    if (cur.via === 'wifi') {
      cur.st = await api('POST', '/api/handoff', cur.mode === 'send' ? { mode: 'send', id: cur.s.id } : { mode: 'receive', cwd: currentCwd() });
    } else {
      cur.repo = await api('GET', '/api/handoff/repo');
      if (cur.repo.configured && cur.mode === 'receive') cur.items = (await api('GET', '/api/handoff/repo/list')).items;
    }
  } catch (e) { cur.error = e.message; }
  if (ho !== cur) return;
  cur.busy = false;
  renderSheet();
  if (cur.via === 'wifi') pollHandoff();
}

async function switchVia(via) {
  if (!ho || ho.via === via || ho.busy) return;
  if (ho.st && ho.st.state === 'waiting') api('DELETE', '/api/handoff').catch(() => {});
  clearTimeout(ho.timer);
  ho.via = via; prefs.handoffVia = via; savePrefs();
  await startHandoff();
}

function pollHandoff() {
  if (!ho) return;
  clearTimeout(ho.timer);
  ho.timer = setTimeout(async () => {
    if (!ho || sheetKind !== 'handoff' || ho.via !== 'wifi') return;
    try { ho.st = await api('GET', '/api/handoff'); } catch { /* keep the last */ }
    if (sheetKind === 'handoff') renderSheet();
    const done = ho.st && ho.st.state === 'done';
    if (done && !ho.refreshed) { ho.refreshed = true; refreshSessions(); }
    if (ho.st && (ho.st.state === 'waiting' || ho.st.state === 'working')) pollHandoff();
  }, 1000);
}

// The sheet closed (✕, scrim, another sheet): stop listening if nothing happened yet.
function closeHandoff() {
  if (!ho) return;
  clearTimeout(ho.timer);
  const st = ho.st;
  ho = null;
  if (st && st.state === 'waiting') api('DELETE', '/api/handoff').catch(() => {});
}

const hoP = (text, cls) => h('div', { class: 'ho-p' + (cls ? ' ' + cls : '') }, text);
const hoBtns = (...b) => h('div', { class: 'sheet-btns' }, ...b);
const hoBtn = (label, fn, primary) => h('button', { class: 'btn' + (primary ? ' primary' : ''), onclick: fn }, label);

function handoffSheet() {
  if (!ho) return [];
  const send = ho.mode === 'send';
  const out = [h('div', { class: 'sheet-title' }, send ? tr('PC로 보내기') : tr('PC에서 받기'))];
  const seg = (v, label) => h('button', { class: ho.via === v ? 'sel' : '', onclick: () => switchVia(v) }, label);
  out.push(h('div', { class: 'seg ho-seg' }, seg('wifi', tr('같은 Wi-Fi')), seg('repo', tr('git 저장소'))));
  if (ho.busy) { out.push(hoP(ho.busyText || (send && ho.via === 'wifi' ? tr('대화 기록과 바뀐 소스를 묶는 중…') : tr('준비하는 중…')), 'muted')); return out; }
  if (ho.result) return out.concat(resultView(ho.result));
  out.push(...(ho.via === 'wifi' ? wifiView() : repoView()));
  return out;
}

// After a transfer, whichever way it went.
function resultView(r) {
  const out = [];
  if (ho.mode === 'send') {
    if (ho.via === 'repo') {
      out.push(hoP(tr('저장소({repo})에 올렸습니다.', { repo: r.repo || '' })));
      out.push(h('div', { class: 'ho-code' }, h('div', null, h('span', { class: 'muted' }, tr('코드') + ' '), h('b', null, r.code))));
      out.push(hoP(tr('PC의 프로젝트 폴더에서 받으세요 (코드가 들어 있는 명령):'), 'muted'));
      out.push(cmdRow(HANDOFF_CMD + ' pull ' + String(r.sessionId || '').slice(0, 8) + ' --code ' + r.code));
      out.push(hoP(tr('코드는 이 화면에만 나옵니다. 잊으면 다시 올리면 됩니다 (앞의 것은 바뀝니다).'), 'muted'));
    } else out.push(hoP(tr('보냈습니다. PC에서 이어서 작업하세요.')));
    out.push(hoP(tr('PC에서 이어가기: Claude 데스크톱 앱이면 프로젝트 폴더로 새 세션을 열고 입력창에 /resume 을 입력해 고릅니다. 터미널이면 프로젝트 폴더에서:'), 'muted'));
    out.push(cmdRow('claude --resume ' + r.sessionId));
    out.push(hoP(tr('작업이 끝나면 여기서 "PC에서 받기"로 돌려받으세요. 그 전에 이 휴대폰에서 이어가면 두 기기의 기록이 갈라집니다.'), 'muted'));
    out.push(hoBtns(hoBtn(tr('확인'), () => closeSheet(), true)));
  } else {
    out.push(hoP(tr('받았습니다') + (r.prompt ? ': ' + r.prompt : '')));
    for (const n of r.notes || []) out.push(hoP('· ' + n, 'muted'));
    out.push(hoBtns(hoBtn(tr('닫기'), () => closeSheet()),
      hoBtn(tr('이어가기'), () => { closeSheet(); handedOff.delete(r.sessionId); resumeSession(r.sessionId, false, r.root); }, true)));
  }
  return out;
}

function wifiView() {
  const send = ho.mode === 'send';
  const st = ho.st;
  const out = [];
  if (ho.error || !st) {
    out.push(hoP(ho.error || tr('열지 못했습니다'), 'err'));
    out.push(hoBtns(hoBtn(tr('닫기'), () => closeSheet())));
    return out;
  }
  if (st.state === 'done') return resultView(send ? { sessionId: (st.result && st.result.sessionId) || st.id } : (st.result || {}));
  if (st.state === 'error' || st.state === 'expired' || st.state === 'closed') {
    out.push(hoP(st.state === 'expired' ? tr('10분이 지나 연결을 닫았습니다.') : (st.error || tr('연결을 닫았습니다.')), 'err'));
    out.push(hoBtns(hoBtn(tr('닫기'), () => closeSheet()), hoBtn(tr('다시 열기'), () => startHandoff(), true)));
    return out;
  }
  if (send) {
    const v = st.vcs || {};
    out.push(hoP(v.type === 'git' ? (v.ahead ? tr('git 변경을 함께 보냅니다 (원격에 없는 커밋 {n}개 포함).', { n: v.ahead }) : tr('git 변경을 함께 보냅니다.'))
      : v.type === 'svn' ? tr('SVN 변경 파일 {n}개를 함께 보냅니다.', { n: v.files }) : tr('버전 관리를 쓰지 않는 폴더라 대화 기록만 보냅니다.'), 'muted'));
    if (v.skipped && v.skipped.length) out.push(hoP(tr('너무 커서 빼는 파일:') + ' ' + v.skipped.slice(0, 3).join(', ') + (v.skipped.length > 3 ? tr(' 외') : ''), 'muted'));
  } else {
    out.push(hoP(tr('받을 폴더:') + ' ' + st.cwd, 'mono'));
    out.push(hoP(tr('PC의 같은 프로젝트(같은 git/SVN 저장소)에서 보내야 합니다. 다른 폴더로 받으려면 그 폴더를 먼저 여세요.'), 'muted'));
  }
  out.push(...codeBox(st, tr('PC의 프로젝트 폴더에서 실행하세요 (PowerShell):')));
  out.push(hoP(tr('회사 Wi-Fi처럼 기기끼리 연결을 막는 곳이나 다른 곳에 있을 때는 위의 git 저장소 방식을 쓰세요.'), 'muted'));
  out.push(hoBtns(hoBtn(tr('취소'), () => closeSheet())));
  return out;
}

// Address, one-time code and the PC command for an open listener.
function codeBox(st, lead) {
  const out = [];
  const addrs = st.addresses || [];
  if (!addrs.length) out.push(hoP(tr('이 휴대폰의 주소를 찾지 못했습니다. Wi-Fi에 연결돼 있는지 확인하세요.'), 'err'));
  const port = st.port && st.port !== st.defaultPort ? ':' + st.port : '';
  out.push(h('div', { class: 'ho-code' },
    h('div', null, h('span', { class: 'muted' }, tr('주소') + ' '), h('b', null, (addrs[0] || '?') + port)),
    h('div', null, h('span', { class: 'muted' }, tr('코드') + ' '), h('b', null, st.display))));
  out.push(hoP(lead, 'muted'));
  out.push(cmdRow(HANDOFF_CMD + ' ' + (addrs[0] || '<' + tr('주소') + '>') + port + ' ' + st.display));
  if (addrs.length > 1) out.push(hoP(tr('연결이 안 되면 다른 주소:') + ' ' + addrs.slice(1).join(', '), 'muted'));
  out.push(getToolHelp());
  out.push(hoP(st.state === 'working' ? tr('주고받는 중…') : tr('PC를 기다리는 중…') + ' ' + leftTime(st.expiresAt), 'muted'));
  return out;
}

// Open until the user closes it; remembered, because the Wi-Fi view redraws every second.
function getToolHelp() {
  return h('details', { class: 'ho-more', open: ho.toolOpen !== false, ontoggle: (e) => { if (ho) ho.toolOpen = e.target.open; } }, h('summary', null, tr('PC에 pocket-handoff.js가 없다면 (처음 한 번)')),
    hoP(tr('Node.js가 설치된 PC에서 한 번만 받아 두면 됩니다 (PowerShell):'), 'muted'), cmdRow(HANDOFF_GET));
}

function repoView() {
  const out = [];
  if (ho.error) out.push(hoP(ho.error, 'err'));
  const rp = ho.repo;
  if (!rp) { out.push(hoBtns(hoBtn(tr('닫기'), () => closeSheet()), hoBtn(tr('다시 시도'), () => startHandoff(), true))); return out; }
  if (!rp.configured || ho.editing) return out.concat(repoSetup());
  out.push(h('div', { class: 'ho-repo' }, h('span', { class: 'grow' }, h('span', { class: 'muted' }, tr('저장소') + ' '), h('b', null, rp.repo)),
    h('button', { class: 'btn small', onclick: () => { ho.editing = true; ho.error = null; renderSheet(); } }, tr('설정'))));
  let btns;
  if (ho.mode === 'send') {
    out.push(hoP(tr('대화 기록과 바뀐 소스를 암호화해서 이 저장소에 올리고, 받을 때 넣을 코드를 보여 줍니다. PC가 꺼져 있어도 되고, PC에서 받으면 저장소에서 지웁니다.'), 'muted'));
    btns = hoBtns(hoBtn(tr('취소'), () => closeSheet()), hoBtn(tr('저장소에 올리기'), () => repoPushNow(), true));
  } else {
    out.push(hoP(tr('받을 폴더:') + ' ' + currentCwd(), 'mono'));
    const items = ho.items || [];
    if (!items.length) {
      out.push(hoP(tr('올라온 세션이 없습니다. PC의 프로젝트 폴더에서 올리면 코드가 나옵니다:'), 'muted'));
      out.push(cmdRow(HANDOFF_CMD + ' push'));
    }
    for (const it of items) {
      if (it.unreadable) { out.push(hoP(tr('FieldWind 꾸러미가 아닌 항목 하나 (건너뜀)'), 'muted')); continue; }
      const open = ho.taking === it.sessionId;
      out.push(h('div', { class: 'row ho-item' },
        h('div', { class: 'grow' }, h('div', { class: 'main' }, [(it.from && it.from.host) || '?', it.from && it.from.folder].filter(Boolean).join(' · ')),
          h('div', { class: 'sub' }, [it.count > 1 ? tr('세션 {n}개', { n: it.count }) : '', fmtAgo(it.at), it.size ? (it.size / 1048576).toFixed(1) + ' MB' : ''].filter(Boolean).join(' · '))),
        open ? null : h('button', { class: 'btn small primary', onclick: () => { ho.taking = it.sessionId; ho.codeDraft = ''; ho.error = null; renderSheet(); } }, tr('받기'))));
      if (open) out.push(...codeEntry(it.sessionId));
    }
    btns = hoBtns(hoBtn(tr('닫기'), () => closeSheet()), hoBtn(tr('새로 고침'), () => startHandoff()));
  }
  out.push(h('details', { class: 'ho-more' }, h('summary', null, tr('PC 연결 (처음 한 번)')),
    hoP(tr('PC에도 같은 저장소를 정해 두세요. PC의 git 로그인을 그대로 씁니다:'), 'muted'),
    cmdRow(HANDOFF_CMD + ' setup ' + rp.repo),
    getToolHelp()));
  out.push(btns);
  return out;
}

// The code the sender showed, typed here; the package opens only with it.
function codeEntry(id) {
  const inp = h('input', { type: 'text', class: 'ho-in', placeholder: tr('보낸 쪽 화면의 코드 (예: K7QM-4XPA-R2D8)'), value: ho.codeDraft || '', maxlength: '16',
    autocapitalize: 'characters', autocomplete: 'off', spellcheck: 'false', oninput: (e) => { if (ho) ho.codeDraft = e.target.value; },
    onkeydown: (e) => { if (e.key === 'Enter') go(); } });
  const go = () => { const v = inp.value.trim(); if (v) repoPullNow(id, v); };
  setTimeout(() => { try { inp.focus(); } catch { /* gone */ } }, 0);
  return [h('label', { class: 'ho-label' }, tr('코드')), inp,
    hoBtns(hoBtn(tr('취소'), () => { ho.taking = null; ho.codeDraft = ''; ho.error = null; renderSheet(); }), hoBtn(tr('받기'), go, true))];
}

function repoSetup() {
  const rp = ho.repo || {};
  const d = ho.draft; // what was typed, kept when saving fails (the form is drawn again)
  const repo = h('input', { type: 'text', class: 'ho-in', placeholder: tr('계정/저장소 (예: ending1/fw-sessions)'),
    value: d != null ? d : rp.repo || rp.legacyRepo || '', autocapitalize: 'off', autocomplete: 'off', spellcheck: 'false' });
  const save = async () => {
    ho.draft = repo.value;
    ho.busy = true; ho.busyText = tr('저장소를 확인하는 중… (이 휴대폰의 git 로그인으로 쓰기 권한과 비공개 여부)'); renderSheet();
    try {
      ho.repo = await api('POST', '/api/handoff/repo', { repo: repo.value.trim() });
      ho.editing = false; ho.error = null; ho.draft = null;
      if (ho.mode === 'receive') ho.items = (await api('GET', '/api/handoff/repo/list')).items;
    } catch (e) { ho.error = e.message; }
    ho.busy = false; ho.busyText = null; renderSheet();
  };
  const out = [
    hoP(tr('비공개 git 저장소를 거쳐 주고받습니다. 두 기기가 다른 곳에 있어도 되고 PC가 꺼져 있어도 됩니다. 로그인은 각 기기의 git이 하므로 토큰을 따로 넣지 않습니다. 보낼 때마다 새 코드로 암호화합니다.'), 'muted'),
    ...(rp.legacyRepo && !rp.configured ? [hoP(tr('전에 쓰던 GitHub 저장소를 채워 두었습니다. 이제 토큰 대신 이 휴대폰의 git 로그인을 씁니다.'), 'muted')] : []),
    h('label', { class: 'ho-label' }, tr('저장소')), repo,
    h('details', { class: 'ho-more' }, h('summary', null, tr('처음 한 번 준비')),
      hoP(tr('1. GitHub에서 빈 비공개(Private) 저장소를 하나 만듭니다 (예: fw-sessions). 공개 저장소는 쓰지 않습니다.'), 'muted'),
      hoP(tr('2. 이 휴대폰에서 그 저장소로 git push가 되어야 합니다. 안 되면 Termux에서 한 번:'), 'muted'),
      cmdRow('pkg install -y gh && (gh auth status || gh auth login) && gh auth setup-git'),
      hoP(tr('3. PC에도 같은 저장소를 정합니다 (PC의 평소 git 로그인을 씀):'), 'muted'),
      cmdRow(HANDOFF_CMD + ' setup <' + tr('계정/저장소') + '>'),
      hoP(tr('GitHub 말고 다른 git 서버도 됩니다. 그때는 git 주소(https://… 또는 git@…)를 적으세요.'), 'muted')),
  ];
  out.push(hoBtns(rp.configured ? hoBtn(tr('연결 끊기'), async () => {
    if (!confirm(tr('이 휴대폰의 저장소 설정을 지울까요? 저장소 내용은 그대로 둡니다.'))) return;
    try { ho.repo = await api('DELETE', '/api/handoff/repo'); ho.editing = false; } catch (e) { ho.error = e.message; }
    renderSheet();
  }) : null, rp.configured ? hoBtn(tr('취소'), () => { ho.editing = false; ho.error = null; ho.draft = null; renderSheet(); }) : hoBtn(tr('닫기'), () => closeSheet()), hoBtn(tr('저장'), save, true)));
  return out;
}

async function repoPushNow() {
  const cur = ho;
  cur.busy = true; cur.busyText = tr('묶어서 저장소에 올리는 중…'); cur.error = null; renderSheet();
  try {
    cur.result = await api('POST', '/api/handoff/repo/push', { id: cur.s.id });
    refreshSessions();
  } catch (e) { cur.error = e.message; }
  cur.busy = false; cur.busyText = null;
  if (ho === cur) renderSheet();
}

async function repoPullNow(id, code) {
  const cur = ho;
  cur.busy = true; cur.busyText = tr('내려받아 푸는 중…'); cur.error = null; renderSheet();
  try {
    cur.result = await api('POST', '/api/handoff/repo/pull', { id, code, cwd: currentCwd() });
    cur.codeDraft = ''; cur.taking = null;
    refreshSessions();
  } catch (e) { cur.error = e.message; }
  cur.busy = false; cur.busyText = null;
  if (ho === cur) renderSheet();
}

function cmdRow(text) {
  return h('div', { class: 'ho-cmd' }, h('code', null, text), h('button', { class: 'btn small', onclick: () => copyText(text) }, tr('복사'))
);
}
function leftTime(at) {
  const s = Math.max(0, Math.round((at - Date.now()) / 1000));
  return '(' + Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0') + ')';
}

// After 세션 종료 the CLI takes a moment to exit; the bridge packs only a finished session.
async function waitExited(id) {
  for (let i = 0; i < 40; i++) {
    const live = await api('GET', '/api/sessions').then((r) => r.sessions.find((x) => x.id === id)).catch(() => null);
    if (!live || live.status === 'exited') return;
    await new Promise((r) => setTimeout(r, 250));
  }
}

$('#btn-handoff-in').onclick = (e) => { e.stopPropagation(); if (state.info) openHandoff('receive'); };
