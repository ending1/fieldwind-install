// FieldWind web UI: Session handoff with a PC (bridge lib/handoff.js), two ways:
//  - 같은 Wi-Fi: the phone opens a listener and shows its address and a one-time code;
//    on the PC, pocket-handoff.js connects.
//  - GitHub: packages go through a private repository the user owns (setup once on both sides).
// One of several classic scripts (ui/js/, order in index.html) sharing one global scope.
'use strict';

const HANDOFF_GET = 'irm https://raw.githubusercontent.com/ending1/fieldwind-install/main/pocket-bridge/lib/handoff.js -OutFile $HOME/pocket-handoff.js';
const HANDOFF_CMD = 'node $HOME/pocket-handoff.js';
const BROAD_NOTE = '이 토큰은 저장소 하나가 아니라 GitHub 계정 전체에 접근할 수 있습니다 (GitHub CLI 로그인 토큰이나 classic 토큰). 이 저장소만 쓰는 Fine-grained 토큰을 만들어 설정 > 토큰 칸에 넣으면 더 안전합니다.';
let ho = null; // { mode, via, s, st (Wi-Fi listener), gh (GitHub config), items, result, error, busy }

async function openHandoff(mode, s) {
  ho = { mode, via: prefs.handoffVia === 'github' ? 'github' : 'wifi', s: s || null };
  openSheet('handoff');
  await startHandoff();
}

async function startHandoff() {
  const cur = ho;
  Object.assign(cur, { st: null, error: null, busy: true, result: null, items: null, editing: false, pair: false });
  renderSheet();
  try {
    if (cur.via === 'wifi') {
      cur.st = await api('POST', '/api/handoff', cur.mode === 'send' ? { mode: 'send', id: cur.s.id } : { mode: 'receive', cwd: currentCwd() });
    } else {
      cur.gh = await api('GET', '/api/handoff/github');
      if (cur.gh.configured && cur.mode === 'receive') cur.items = (await api('GET', '/api/handoff/github/list')).items;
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
    if (!ho || sheetKind !== 'handoff' || (ho.via !== 'wifi' && !ho.pair)) return;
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
  out.push(h('div', { class: 'seg ho-seg' }, seg('wifi', tr('같은 Wi-Fi')), seg('github', 'GitHub')));
  if (ho.busy) { out.push(hoP(send && ho.via === 'wifi' ? tr('대화 기록과 바뀐 소스를 묶는 중…') : ho.via === 'github' && ho.pushing ? tr('GitHub에 올리는 중…') : tr('준비하는 중…'), 'muted')); return out; }
  if (ho.result) return out.concat(resultView(ho.result));
  out.push(...(ho.via === 'wifi' ? wifiView() : githubView()));
  return out;
}

// After a transfer, whichever way it went.
function resultView(r) {
  const out = [];
  if (ho.mode === 'send') {
    out.push(hoP(ho.via === 'github' ? tr('GitHub({repo})에 올렸습니다.', { repo: r.repo || '' }) : tr('보냈습니다. PC에서 이어서 작업하세요.')));
    if (ho.via === 'github') { out.push(hoP(tr('PC의 프로젝트 폴더에서 받으세요:'), 'muted')); out.push(cmdRow(HANDOFF_CMD + ' pull')); }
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
  out.push(hoP(tr('회사 Wi-Fi처럼 기기끼리 연결을 막는 곳에서는 위의 GitHub 방식을 쓰세요.'), 'muted'));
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

// GitHub setup copied over the same Wi-Fi, to whichever device lacks it.
async function startPair() {
  const cur = ho;
  Object.assign(cur, { pair: true, busy: true, error: null, st: null });
  renderSheet();
  try { cur.st = await api('POST', '/api/handoff', { mode: 'github' }); } catch (e) { cur.error = e.message; }
  if (ho !== cur) return;
  cur.busy = false;
  renderSheet();
  if (cur.st) pollHandoff();
}
function endPair() {
  if (!ho) return;
  clearTimeout(ho.timer);
  if (ho.st && ho.st.state === 'waiting') api('DELETE', '/api/handoff').catch(() => {});
  startHandoff();
}
function pairView() {
  const st = ho.st;
  const out = [h('div', { class: 'ho-p' }, h('b', null, tr('PC와 GitHub 설정 맞추기')))];
  if (ho.error || !st) { out.push(hoP(ho.error || tr('열지 못했습니다'), 'err'), hoBtns(hoBtn(tr('돌아가기'), endPair))); return out; }
  if (st.state === 'done') {
    const r = st.result || {};
    out.push(hoP(r.github === 'in' ? tr('PC의 GitHub 설정을 받았습니다 ({repo}).', { repo: r.repo }) : tr('PC에 GitHub 설정을 보냈습니다 ({repo}).', { repo: r.repo })));
    if (r.broadToken) out.push(hoP('! ' + tr(BROAD_NOTE), 'warn'));
    out.push(hoP(tr('이제 두 기기가 같은 저장소와 암호 키를 씁니다. 다른 곳에 있어도 GitHub 방식으로 주고받을 수 있습니다.'), 'muted'));
    out.push(hoBtns(hoBtn(tr('확인'), endPair, true)));
    return out;
  }
  if (st.state === 'error' || st.state === 'expired' || st.state === 'closed') {
    out.push(hoP(st.state === 'expired' ? tr('10분이 지나 연결을 닫았습니다.') : (st.error || tr('연결을 닫았습니다.')), 'err'));
    out.push(hoBtns(hoBtn(tr('돌아가기'), endPair), hoBtn(tr('다시 열기'), () => startPair(), true)));
    return out;
  }
  out.push(hoP(ho.gh && ho.gh.configured
    ? tr('이 휴대폰의 설정({repo}, 토큰과 암호 키)을 PC에 넘깁니다. PC에 이미 다른 설정이 있으면 PC에서 어느 쪽을 쓸지 고릅니다.', { repo: ho.gh.repo }) + (ho.gh.broadToken ? ' ' + tr('이 토큰은 계정 전체 권한이라, 넘기기 전에 Fine-grained 토큰으로 바꾸는 편이 안전합니다.') : '')
    : tr('PC에 저장된 GitHub 설정(저장소, 토큰, 암호 키)을 이 휴대폰으로 가져옵니다. 토큰을 따로 만들 필요가 없습니다.'), 'muted'));
  out.push(...codeBox(st, tr('PC에서 실행하세요 (PowerShell, 어느 폴더든):')));
  out.push(hoP(tr('같은 Wi-Fi에 있어야 합니다. 내용은 화면의 코드로 암호화해서 보냅니다.'), 'muted'));
  out.push(hoBtns(hoBtn(tr('취소'), endPair)));
  return out;
}

// Open until the user closes it; remembered, because the Wi-Fi view redraws every second.
function getToolHelp() {
  return h('details', { class: 'ho-more', open: ho.toolOpen !== false, ontoggle: (e) => { if (ho) ho.toolOpen = e.target.open; } }, h('summary', null, tr('PC에 pocket-handoff.js가 없다면 (처음 한 번)')),
    hoP(tr('Node.js가 설치된 PC에서 한 번만 받아 두면 됩니다 (PowerShell):'), 'muted'), cmdRow(HANDOFF_GET));
}

function githubView() {
  if (ho.pair) return pairView();
  const out = [];
  if (ho.error) out.push(hoP(ho.error, 'err'));
  const gh = ho.gh;
  if (!gh) { out.push(hoBtns(hoBtn(tr('닫기'), () => closeSheet()), hoBtn(tr('다시 시도'), () => startHandoff(), true))); return out; }
  if (!gh.configured || ho.editing) return out.concat(githubSetup());
  out.push(h('div', { class: 'ho-repo' }, h('span', { class: 'grow' }, h('span', { class: 'muted' }, tr('저장소') + ' '), h('b', null, gh.repo)),
    h('button', { class: 'btn small', onclick: () => { ho.editing = true; ho.error = null; renderSheet(); } }, tr('설정'))));
  if (gh.broadToken) out.push(hoP('! ' + tr(BROAD_NOTE), 'warn'));
  let btns;
  if (ho.mode === 'send') {
    out.push(hoP(tr('대화 기록과 바뀐 소스를 암호화해서 이 저장소에 올립니다. PC가 꺼져 있어도 되고, 나중에 PC에서 받으면 저장소에서 지웁니다.'), 'muted'));
    btns = hoBtns(hoBtn(tr('취소'), () => closeSheet()), hoBtn(tr('GitHub로 올리기'), () => ghPushNow(), true));
  } else {
    out.push(hoP(tr('받을 폴더:') + ' ' + currentCwd(), 'mono'));
    const items = ho.items || [];
    if (!items.length) {
      out.push(hoP(tr('올라온 세션이 없습니다. PC의 프로젝트 폴더에서 올리세요:'), 'muted'));
      out.push(cmdRow(HANDOFF_CMD + ' push'));
    }
    for (const it of items) {
      if (it.unreadable) { out.push(hoP(tr('열 수 없는 꾸러미 하나 (다른 설정 코드로 올린 것)'), 'muted')); continue; }
      out.push(h('div', { class: 'row ho-item' },
        h('div', { class: 'grow' }, h('div', { class: 'main' }, it.prompt || tr('(내용 없음)')),
          h('div', { class: 'sub' }, [(it.from && it.from.host) || '?', it.from && it.from.folder, it.count > 1 ? tr('세션 {n}개', { n: it.count }) : '', fmtAgo(it.at), it.size ? (it.size / 1048576).toFixed(1) + ' MB' : ''].filter(Boolean).join(' · '))),
        h('button', { class: 'btn small primary', onclick: () => ghPullNow(it.sessionId) }, tr('받기'))));
    }
    btns = hoBtns(hoBtn(tr('닫기'), () => closeSheet()), hoBtn(tr('새로 고침'), () => startHandoff()));
  }
  out.push(h('details', { class: 'ho-more' }, h('summary', null, tr('PC 연결 (처음 한 번)')),
    hoP(tr('PC에서 이 설정 코드로 연결하세요. 토큰은 PC에서 따로 묻습니다 (GitHub CLI에 로그인돼 있으면 그 토큰을 씁니다):'), 'muted'),
    cmdRow(HANDOFF_CMD + ' setup ' + gh.setupCode),
    hoP(tr('설정 코드에는 암호 키가 들어 있습니다. 다른 사람에게 보내지 마세요.'), 'muted'),
    hoP(tr('PC와 같은 Wi-Fi에 있으면 토큰까지 한 번에 넘길 수 있습니다:'), 'muted'),
    hoBtns(hoBtn(tr('같은 Wi-Fi로 PC에 설정 넘기기'), () => startPair())),
    getToolHelp()));
  out.push(btns);
  return out;
}

function githubSetup() {
  const gh = ho.gh || {};
  const d = ho.draft || {}; // what was typed, kept when saving fails (the form is drawn again)
  const repo = h('input', { type: 'text', class: 'ho-in', placeholder: tr('저장소 이름 (예: pocket-sessions)'), value: d.repo != null ? d.repo : gh.repo || '', autocapitalize: 'off', autocomplete: 'off', spellcheck: 'false' });
  const token = h('input', { type: 'password', class: 'ho-in', placeholder: gh.configured ? tr('토큰 (바꿀 때만)') : tr('GitHub 토큰'), value: d.token || '', autocomplete: 'off' });
  const code = h('input', { type: 'text', class: 'ho-in', placeholder: tr('PC에서 만든 설정 코드 (있으면)'), value: d.code || '', autocapitalize: 'off', autocomplete: 'off', spellcheck: 'false' });
  const save = async () => {
    ho.draft = { repo: repo.value, token: token.value, code: code.value };
    ho.busy = true; renderSheet();
    try {
      ho.gh = await api('POST', '/api/handoff/github', { repo: repo.value.trim(), token: token.value.trim(), code: code.value.trim() });
      ho.editing = false; ho.error = null; ho.draft = null;
      if (ho.mode === 'receive') ho.items = (await api('GET', '/api/handoff/github/list')).items;
    } catch (e) { ho.error = e.message; }
    ho.busy = false; renderSheet();
  };
  const out = [
    hoP(tr('비공개 GitHub 저장소를 거쳐 주고받습니다. 두 기기가 같은 곳에 없어도 되고, PC가 꺼져 있어도 됩니다. 내용은 두 기기만 아는 키로 암호화해서 올립니다.'), 'muted'),
    ...(gh.configured ? [] : [
      hoP(tr('PC에 이미 설정이 있고 같은 Wi-Fi에 있으면, 토큰을 새로 만들지 않고 가져올 수 있습니다:'), 'muted'),
      hoBtns(hoBtn(tr('PC에서 설정 가져오기 (같은 Wi-Fi)'), () => startPair(), true)),
      hoP(tr('또는 직접 입력:'), 'muted'),
    ]),
    h('label', { class: 'ho-label' }, tr('저장소')), repo,
    h('label', { class: 'ho-label' }, tr('토큰')), token,
    h('label', { class: 'ho-label' }, tr('설정 코드 (선택)')), code,
    h('details', { class: 'ho-more' }, h('summary', null, tr('저장소와 토큰 만들기')),
      hoP(tr('1. GitHub에서 비공개(Private) 저장소를 하나 만듭니다 (예: pocket-sessions). 공개 저장소는 거부합니다.'), 'muted'),
      hoP(tr('2. GitHub > Settings > Developer settings > Fine-grained tokens > Generate new token. Repository access는 그 저장소만, Permissions > Contents를 Read and write로 고릅니다.'), 'muted'),
      hoP(tr('3. PC에서 먼저 설정했다면 PC에 나온 설정 코드(ph1:…)를 붙여 넣으세요. 비워 두면 새 설정 코드를 만들어 PC에 알려 줍니다.'), 'muted')),
  ];
  out.push(hoBtns(gh.configured ? hoBtn(tr('연결 끊기'), async () => {
    if (!confirm(tr('이 휴대폰의 GitHub 설정(토큰과 키)을 지울까요? 저장소 내용은 그대로 둡니다.'))) return;
    try { ho.gh = await api('DELETE', '/api/handoff/github'); ho.editing = false; } catch (e) { ho.error = e.message; }
    renderSheet();
  }) : null, gh.configured ? hoBtn(tr('취소'), () => { ho.editing = false; ho.error = null; renderSheet(); }) : hoBtn(tr('닫기'), () => closeSheet()), hoBtn(tr('저장'), save, true)));
  return out;
}

async function ghPushNow() {
  const cur = ho;
  cur.busy = true; cur.pushing = true; cur.error = null; renderSheet();
  try {
    cur.result = await api('POST', '/api/handoff/github/push', { id: cur.s.id });
    refreshSessions();
  } catch (e) { cur.error = e.message; }
  cur.busy = false; cur.pushing = false;
  if (ho === cur) renderSheet();
}

async function ghPullNow(id) {
  const cur = ho;
  cur.busy = true; cur.error = null; renderSheet();
  try {
    cur.result = await api('POST', '/api/handoff/github/pull', { id, cwd: currentCwd() });
    refreshSessions();
  } catch (e) { cur.error = e.message; }
  cur.busy = false;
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
