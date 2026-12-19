// FieldWind: a Claude Code session running on a PC, watched live (bridge: lib/pcwatch.js).
// Pick a server (the PC), pick one of its recent sessions, and a tab follows it as it grows.
// When the CLI runs in tmux on the PC, the tab can also type into it and press keys for the
// CLI's own questions, looking at the pane's screen. Without tmux it only shows.

const PC_POLL_MS = 1500;

async function openPcView() {
  let r;
  try { r = await api('GET', '/api/remote/hosts'); rmHostsCache = r.hosts; } catch (e) { toast(e.message); return; }
  if (!r.hosts.length) { toast(tr('먼저 ★ → 서버 (SFTP)에서 PC를 서버로 추가하세요 (SSH가 켜진 PC: Linux, Mac, Windows의 WSL)')); return; }
  const sel = h('select', { class: 'sheet-input' }, ...r.hosts.map((x) => h('option', { value: x.name }, x.name)));
  sel.value = load('pocketPcHost') && r.hosts.some((x) => x.name === load('pocketPcHost')) ? load('pocketPcHost') : r.hosts[0].name;
  const list = h('div', { class: 'pc-list' }, h('div', { class: 'sheet-note' }, tr('불러오는 중…')));
  const fill = async () => {
    store('pocketPcHost', sel.value);
    list.replaceChildren(h('div', { class: 'sheet-note' }, tr('PC의 세션 목록을 읽는 중…')));
    let s;
    try { s = await api('GET', '/api/pc/sessions?' + q({ host: sel.value })); } catch (e) {
      list.replaceChildren(h('div', { class: 'sheet-note warn-text' }, e.body && e.body.noShell ? tr('이 서버는 "서버에서 명령 실행 안 함"으로 설정되어 있어 PC 세션 보기에 쓸 수 없습니다.') : e.message));
      if (!(e.body && e.body.noShell)) rmError(e, sel.value, fill);
      return;
    }
    if (s.noClaude || !s.sessions.length) { list.replaceChildren(h('div', { class: 'sheet-note' }, tr('이 PC에서 Claude Code 세션을 찾지 못했습니다 (~/.claude/projects).'))); return; }
    list.replaceChildren(...s.sessions.map((x) => h('button', { class: 'opt-row', onclick: () => { closeSheet(); openPcTab(sel.value, x); } },
      h('span', { class: 'check' }, '🖥'),
      h('div', { class: 'grow' }, h('div', { class: 'main' }, x.title || tr('(첫 요청 없음)')),
        h('div', { class: 'sub mono' }, [fxShort(x.cwd || ''), ago(x.mtime)].filter(Boolean).join(' · '))))));
  };
  sel.onchange = fill;
  fx.view = () => [h('div', { class: 'sheet-title' }, tr('PC 세션 실시간 보기')),
    h('div', { class: 'sheet-note' }, tr('PC에서 돌고 있는 Claude Code 세션을 여기서 따라 봅니다. PC에서 tmux 안에 실행 중이면 이어서 입력도 할 수 있습니다.')),
    sel, list, h('div', { class: 'sheet-btns' }, h('button', { class: 'btn', onclick: () => pcCheck(sel.value, list) }, tr('연결 점검')), h('button', { class: 'btn', onclick: () => closeSheet() }, tr('닫기')))];
  openSheet('fx');
  fill();
}

// [연결 점검]: what the PC has for the view, typing and a takeover, line by line with what to do
// (이 대리 2026-12-19). Bridge: lib/pcwatch.js check. Each line: ok | warn | bad, a text, a hint.
async function pcCheck(host, list) {
  list.replaceChildren(h('div', { class: 'sheet-note' }, tr('PC를 점검하는 중…')));
  let r = null; let err = null;
  try { r = await api('GET', '/api/pc/check?' + q({ host })); } catch (e) { err = e; }
  const lines = pcCheckLines(r, err);
  list.replaceChildren(h('div', { class: 'sheet-note' }, tr('PC 연결 점검: {host}', { host })), ...lines.map((l) => h('div', { class: 'opt-row' },
    h('span', { class: 'check' }, l.ok === 'ok' ? '✓' : l.ok === 'warn' ? '!' : '✗'),
    h('div', { class: 'grow' }, h('div', { class: 'main' + (l.ok === 'bad' ? ' warn-text' : '') }, l.text), l.hint ? h('div', { class: 'sub' }, l.hint) : null))));
  if (err && !(err.body && err.body.noShell)) rmError(err, host, () => pcCheck(host, list));
}

// The check's answer as lines (pure: test/pcview-ui-test.js runs it without a page).
function pcCheckLines(r, err) {
  if (err) {
    const b = err.body || {};
    return [{ ok: 'bad', text: tr('PC에 접속하지 못했습니다: {m}', { m: err.message }),
      hint: b.noShell ? tr('이 서버는 "서버에서 명령 실행 안 함"으로 설정되어 있어 점검할 수 없습니다.')
        : b.auth ? tr('비밀번호나 SSH 키를 확인하세요. 키는 서버 설정에서 [키 등록]으로 넣습니다.')
          : b.hostKeyNew || b.hostKey ? tr('서버 지문을 확인한 뒤 다시 점검하세요.')
            : tr('PC가 켜져 있는지, 폰과 같은 네트워크(또는 VPN)인지, PC에서 SSH 서버(sshd)가 켜져 있는지 보세요.') }];
  }
  const out = [{ ok: 'ok', text: tr('PC에 접속했습니다 ({ms}ms)', { ms: r.ms }) }];
  if (r.windows) {
    out.push({ ok: 'bad', text: tr('Windows의 기본 셸로 접속됐습니다'), hint: tr('PC 세션 보기는 WSL 안의 Claude Code만 됩니다. WSL 안에서 SSH 서버를 켜고(sudo service ssh start) 그 포트로 서버를 추가하거나, Windows OpenSSH의 기본 셸을 WSL로 바꾸세요.') });
    return out;
  }
  if (r.os) out.push({ ok: 'ok', text: tr('PC 종류: {os}', { os: r.os }) + (r.shell ? ' · ' + r.shell : '') });
  const c = r.claude || {};
  if (c.login) {
    out.push({ ok: 'ok', text: tr('claude: {p}', { p: c.login }) + (c.version && c.version !== 'test' ? ' (' + c.version.replace(/\s*\(Claude Code\)\s*$/, '') + ')' : ''),
      hint: !c.plain ? tr('로그인 셸에서만 보입니다(nvm 등). 넘겨받기는 로그인 셸로 실행하므로 괜찮습니다.') : null });
  } else {
    out.push({ ok: 'bad', text: tr('PC에서 claude 명령을 찾지 못했습니다'), hint: tr('PC 터미널에서 claude --version이 되는지 보세요. 보기는 되지만 넘겨받기(폰에서 이어 쓰기)는 안 됩니다.') });
  }
  const t = r.tmux || {};
  out.push(t.version
    ? { ok: 'ok', text: tr('{v}', { v: t.version }) + ' · ' + (t.server ? tr('켜져 있음') : tr('꺼져 있음')), hint: t.server ? null : tr('넘겨받을 때 새로 켭니다.') }
    : { ok: 'warn', text: tr('tmux가 없습니다'), hint: tr('보기만 됩니다. 입력·넘겨받기에는 tmux가 필요합니다: sudo apt install tmux (Mac: brew install tmux)') });
  const d = r.transcripts || {};
  out.push(d.count == null
    ? { ok: 'bad', text: tr('대화 기록 폴더가 없습니다: {d}', { d: d.dir || '~/.claude' }), hint: tr('이 계정으로 PC에서 Claude Code를 쓴 적이 없거나, 다른 계정으로 접속했습니다.') }
    : d.count === 0 ? { ok: 'warn', text: tr('대화 기록이 아직 없습니다'), hint: tr('PC에서 claude로 한 번 대화하면 여기에 보입니다.') }
      : { ok: 'ok', text: tr('대화 기록 {n}개', { n: d.count }) });
  return out;
}

// The question when a takeover finds the CLI still running on the PC (409 running): what it says,
// its buttons, and what each one asks the bridge for ('stop', 'stopAll' or 'anyway').
// The CLI running this conversation (its id seen) is ended only on a yes, and only that one. One in
// the same folder (started as plain "claude", "claude -c" or /resume: no id to see) may be another
// conversation: ended only when the user picks it; "likely" when it is the only one there and this
// conversation is the folder's latest. A transcript changed a moment ago: still at work there,
// ending it cuts that turn. (Pure: test/pcview-ui-test.js runs it without a page.)
function pcTakeoverSheet(b) {
  const mine = (b.running || []).filter((x) => x.why === 'id'); const near = (b.running || []).filter((x) => x.why !== 'id');
  const list = (xs) => xs.slice(0, 3).map((x) => 'pid ' + x.pid + ' · ' + String(x.cmd || '').slice(0, 80));
  const ctrlC = tr('끝낼 때는 그 Claude에 Ctrl+C를 보내고(안 끝나면 강제 종료) 여기서 이어 엽니다. 그 창에서 하던 입력은 사라질 수 있습니다.');
  const busy = b.lastChangeSec != null && b.lastChangeSec < 60 ? { text: tr('PC의 Claude가 {n}초 전까지 이 대화를 쓰고 있었습니다. 아직 작업 중이면 끝낼 때 하던 일이 중간에 끊깁니다.', { n: b.lastChangeSec }), warn: true } : null;
  const title = tr('PC에서 Claude가 아직 실행 중입니다');
  if (mine.length) {
    return { title, ok: tr('끝내고 다시 열기'), danger: true, onOk: 'stop',
      lines: [{ text: tr('PC에서 이 대화를 쓰는 Claude가 실행 중입니다.'), warn: true }, busy, ...list(mine), ctrlC,
        near.length ? tr('같은 폴더의 다른 Claude는 이 대화인지 알 수 없어 그대로 둡니다.') : null, ...list(near)] };
  }
  const likely = Boolean(b.likely);
  return { title,
    ok: likely ? tr('끝내고 다시 열기') : tr('끝내지 않고 다시 열기'), danger: likely, onOk: likely ? 'stopAll' : 'anyway',
    alt: likely ? tr('끝내지 않고 열기') : tr('그것도 끝내고 열기'), altDanger: !likely, onAlt: likely ? 'anyway' : 'stopAll',
    lines: [{ text: likely ? tr('PC의 같은 폴더에서 Claude 하나가 실행 중입니다. 이 폴더의 가장 최근 대화가 이 대화라서, 이 대화일 가능성이 높습니다.')
      : tr('PC의 같은 폴더에서 다른 Claude가 실행 중입니다. 이 대화인지 알 수 없습니다.'), warn: true }, likely ? busy : null, ...list(near),
      tr('끝내지 않고 열면 같은 대화가 두 곳에서 열려 기록이 꼬일 수 있습니다. 끝내면 같은 폴더의 다른 대화였더라도 그 Claude가 끝납니다.'), ctrlC] };
}

function ago(ms) {
  if (!ms) return '';
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 60) return tr('방금');
  if (s < 3600) return tr('{n}분 전', { n: Math.floor(s / 60) });
  if (s < 86400) return tr('{n}시간 전', { n: Math.floor(s / 3600) });
  return tr('{n}일 전', { n: Math.floor(s / 86400) });
}

async function openPcTab(host, sess) {
  const key = 'pc://' + host + '/' + sess.id;
  const old = state.tabs.find((x) => x.path === key);
  // the viewer lives in the files panel: on a phone the panel has to open for the tab to show
  if (old) { openFiles(true); showViewer(); activateTab(old); return; }
  const t = newTab(key, 'pc', '🖥 ' + (sess.title || sess.id).slice(0, 18));
  t.title = sess.title || tr('PC 세션'); // the viewer's header line
  openFiles(true); showViewer(); activateTab(t);
  const logBox = h('div', { class: 'pc-log' });
  const status = h('div', { class: 'pc-status sheet-note' }, tr('PC에 연결하는 중…'));
  const input = h('textarea', { class: 'sheet-input pc-input', rows: 2, placeholder: tr('PC의 Claude에게 보낼 글 (tmux에서 실행 중일 때)'), disabled: true });
  const sendBtn = h('button', { class: 'btn primary', disabled: true }, tr('보내기'));
  const screenBox = h('pre', { class: 'pc-screen hidden' });
  const keysRow = h('div', { class: 'pc-keys hidden' });
  const screenBtn = h('button', { class: 'btn small', disabled: true }, tr('PC 화면'));
  const paneNote = h('div', { class: 'sheet-note muted' });
  const waitBanner = h('div', { class: 'pc-wait hidden' }, tr('⏳ PC의 Claude가 답(승인 등)을 기다리고 있습니다. 아래 PC 화면을 보고 키로 답하세요.'));
  t.el.replaceChildren(h('div', { class: 'pc-tab' },
    h('div', { class: 'pc-head' }, h('div', { class: 'main' }, sess.title || sess.id), h('div', { class: 'sub mono' }, host + ' · ' + fxShort(sess.cwd || ''))),
    status, logBox, waitBanner,
    h('div', { class: 'pc-bottom' }, paneNote, screenBox, keysRow, h('div', { class: 'pc-row' }, input, sendBtn), h('div', { class: 'pc-row' }, screenBtn,
      h('button', { class: 'btn small', onclick: () => findPane() }, tr('tmux 다시 찾기'))))));
  let since = 0; let watchId = null; let timer = null; let pane = null; let alive = true;
  let lastMenu = null; let waitTimer = null; let lastWaitCheck = 0; const openTools = new Map(); /* tool_use id -> when it was seen */ let caughtUp = false; /* the log read back to its end once */ let keysLockedUntil = 0;
  const tools = new Map(); // tool_use id -> row
  const add = (it) => {
    // calls still waiting for their result (several can run at once)
    // (a message typed while it works does not end the calls; an interrupt does)
    if (it.t === 'tool_use') openTools.set(it.id, !caughtUp && it.ts && it.ts <= Date.now() ? it.ts : Date.now()); /* read back from the log: its own (PC clock) time, as it is old; seen live: when the phone saw it (the PC clock may be off) */ else if (it.t === 'tool_result') openTools.delete(it.toolUseId); else if (it.t === 'user' && /^\[Request interrupted/.test(it.text || '')) openTools.clear();
    if (it.t === 'user') logBox.append(h('div', { class: 'msg user pc-msg' }, it.text));
    else if (it.t === 'text') logBox.append(h('div', { class: 'msg assistant pc-msg' }, renderMarkdown(it.text)));
    else if (it.t === 'tool_use') {
      const row = h('details', { class: 'pc-tool' }, h('summary', null, toolLabel(it.name) + ' · ' + String(toolSummary(it.name, it.input) || '').slice(0, 120)), h('pre', null, JSON.stringify(it.input, null, 2).slice(0, 4000)));
      tools.set(it.id, row); logBox.append(row);
    } else if (it.t === 'tool_result') {
      const row = tools.get(it.toolUseId);
      const pre = h('pre', { class: it.isError ? 'pc-err' : '' }, String(it.text || '').slice(0, 4000));
      if (row) { row.append(h('div', { class: 'sys' }, it.isError ? tr('오류') : tr('결과')), pre); if (it.isError) row.classList.add('error'); } else logBox.append(pre);
    } else if (it.t === 'note') logBox.append(h('div', { class: 'sys' }, tr('대화를 압축했습니다')));
  };
  const stick = () => { const near = logBox.scrollHeight - logBox.scrollTop - logBox.clientHeight < 80; return () => { if (near) logBox.scrollTop = logBox.scrollHeight; }; };
  const pollOnce = async () => {
    if (!alive || !watchId) return;
    let r;
    try { r = await api('GET', '/api/pc/poll?' + q({ id: watchId, since })); } catch (e) {
      if (e.status === 404) { status.textContent = tr('PC 연결이 끊겼습니다. 다시 연결하는 중…'); watchId = null; start(); return; }
      status.textContent = e.message; return;
    }
    if (r.items.length) { const go = stick(); for (const it of r.items) add(it); since = r.seq; go(); }
    if (r.more) { setTimeout(pollOnce, 0); return; } // a long session: the rest at once, not 400 at a time
    caughtUp = true;
    // a tool call with no result yet: the CLI may be asking for an approval (that is not in the log)
    // every 3 s while a call is fresh; every 30 s once even the newest open call is 10 minutes old
    // (a CLI that died never sends its result: no endless ssh reads on the phone's battery and
    // data, and one stuck call does not slow the check for a new one)
    const newest = openTools.size ? Math.max(...openTools.values()) : 0;
    const every = newest && Date.now() - newest > 600000 ? 30000 : 3000;
    if (pane && openTools.size && Date.now() - lastWaitCheck > every) { lastWaitCheck = Date.now(); checkWaiting(); }
    else if (!openTools.size && !waitBanner.classList.contains('hidden')) checkWaiting();
    if (r.stopped && r.stopped !== 'stopped') { status.textContent = r.stopped === 'auth' ? tr('PC 로그인이 필요합니다') : tr('PC 연결이 끊겼습니다') + (r.error ? ': ' + r.error : ''); watchId = null; if (alive) setTimeout(start, 5000); return; }
    status.textContent = tr('실시간으로 보는 중 · {h}', { h: host });
  };
  const start = async () => {
    if (!alive) return;
    try { const w = await api('POST', '/api/pc/watch', { host, file: sess.file }); watchId = w.id; if (!w.reused) since = 0; caughtUp = false; openTools.clear(); logBox.replaceChildren(); tools.clear(); }
    catch (e) { status.textContent = e.message; rmError(e, host, start); return; }
    clearInterval(timer); timer = setInterval(pollOnce, PC_POLL_MS); pollOnce();
  };
  const findPane = async () => {
    pane = null; input.disabled = true; sendBtn.disabled = true; screenBtn.disabled = true;
    let p;
    try { p = await api('GET', '/api/pc/panes?' + q({ host, cwd: sess.cwd || '' })); } catch (e) { paneNote.textContent = e.message; return; }
    if (!p.tmux) { paneNote.textContent = tr('이 PC에 tmux가 없어 보기만 됩니다. PC에서 tmux 안에 claude를 실행하면 여기서 이어서 입력할 수 있습니다. (Windows에서 바로 실행한 Claude Code는 보기만 됩니다. WSL 안에서 실행하면 이어서 입력할 수 있습니다.)'); return; }
    if (!p.match) {
      const cands = [...(p.panes || []), ...(p.others || [])];
      paneNote.replaceChildren(document.createTextNode(p.matches > 1 ? tr('이 폴더에서 Claude를 실행 중인 tmux 창이 여럿입니다. 입력할 창을 고르세요.')
        : tr('이 세션의 폴더에서 Claude를 실행 중인 tmux 창을 찾지 못했습니다. 보기만 됩니다. 아래에 이 세션의 창이 있으면 고르세요. (PC에서 이 폴더로 가서 tmux 안에 claude --resume 해도 됩니다)')),
        ...cands.slice(0, 8).map((c) => h('button', { class: 'btn small pc-pane-pick', onclick: () => usePane(c, p) }, c.name + ' · ' + c.cmd + ' · ' + fxShort(c.path))),
        p.matches > 1 ? null : h('button', { class: 'btn small primary pc-pane-pick', onclick: () => takeOver() }, tr('폰에서 이어 쓰기 (PC에서 tmux로 다시 열기)')));
      return;
    }
    usePane(p.panes.find((x) => x.id === p.match) || { id: p.match }, p);
  };
  // a session started outside tmux: opened again on the PC inside tmux (claude --resume), then typed into
  const takeOver = async (stop) => {
    if (!sess.cwd) { toast(tr('이 세션의 폴더를 알 수 없어 다시 열 수 없습니다')); return; }
    if (!stop) {
      const yes = await askSheet({ title: tr('PC에서 tmux로 다시 열까요?'), ok: tr('다시 열기'),
        lines: [tr('PC의 {d} 폴더에서 tmux 안에 claude --resume으로 이 대화를 다시 엽니다. 그 뒤로는 여기서 입력할 수 있습니다.', { d: fxShort(sess.cwd) }),
          tr('PC에서 이 대화를 쓰는 Claude가 아직 실행 중이면 먼저 알려 드립니다(같은 대화를 두 곳에서 열면 기록이 꼬입니다).'),
          tr('PC에서 다시 보려면 터미널에서 tmux attach -t fw-{id} 를 입력하세요.', { id: String(sess.id).slice(0, 8) })] });
      if (!yes) return;
    }
    let r;
    try { r = await api('POST', '/api/pc/takeover', { host, id: sess.id, cwd: sess.cwd, stop: stop === 'stop', anyway: stop === 'anyway', stopAll: stop === 'stopAll' }); }
    catch (e) {
      const b = e.body || {};
      if (b.exists && b.pane) { toast(tr('PC에 이미 열어 둔 창({n})에 연결합니다', { n: b.name })); usePane({ id: b.pane, name: b.name }); return; }
      if (b.running && b.running.length) {
        const sh = pcTakeoverSheet(b);
        const go = await askSheet(sh);
        if (go === 'alt') takeOver(sh.onAlt); else if (go) takeOver(sh.onOk);
        return;
      }
      paneNote.textContent = b.noCli ? tr('PC에서 claude 명령을 찾지 못했습니다.') : b.dead ? tr('PC에서 Claude가 바로 끝났습니다') + (b.output ? ': ' + b.output.split('\n').slice(-3).join(' / ') : '') : e.message;
      return;
    }
    toast(tr('PC에서 tmux로 다시 열었습니다 ({n})', { n: r.name }));
    if (r.pane) usePane({ id: r.pane, name: r.name }); else setTimeout(findPane, 1500);
  };
  const usePane = (c, p) => {
    pane = c.id; input.disabled = false; sendBtn.disabled = false; screenBtn.disabled = false;
    paneNote.textContent = tr('PC의 tmux 창 {p}에 입력합니다. Claude가 질문(승인 등)을 하면 "PC 화면"을 눌러 보고 키로 답하세요.', { p: c.name || pane });
    showScreen();
  };
  const send = async () => {
    const text = input.value.trim(); if (!text || !pane) return;
    sendBtn.disabled = true;
    try { await api('POST', '/api/pc/type', { host, pane, text }); input.value = ''; toast(tr('PC로 보냈습니다')); }
    catch (e) {
      if (e.body && e.body.typedNoEnter) { input.value = ''; toast(tr('글은 PC에 들어갔지만, 그 사이 Claude가 질문을 해서 Enter는 보내지 않았습니다. PC 화면에서 질문에 먼저 답한 뒤 ⏎로 보내세요.')); screenBox.classList.remove('hidden'); keysRow.classList.remove('hidden'); showScreen(); }
      else if (e.body && e.body.waiting) { toast(tr('PC의 Claude가 질문(승인 등)에 답을 기다리고 있습니다. PC 화면에서 먼저 답하세요. 보낼 글은 그대로 둡니다.')); screenBox.classList.remove('hidden'); keysRow.classList.remove('hidden'); showScreen(); }
      else toast(e.message);
    }
    finally { sendBtn.disabled = false; }
  };
  sendBtn.onclick = send;
  input.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) { ev.preventDefault(); send(); } });
  const setWaiting = (on) => {
    const was = !waitBanner.classList.contains('hidden');
    waitBanner.classList.toggle('hidden', !on);
    if (on && !was) { screenBox.classList.remove('hidden'); keysRow.classList.remove('hidden'); toast(tr('PC의 Claude가 답을 기다립니다')); try { if (navigator.vibrate) navigator.vibrate(200); } catch { /* none */ } }
    // while it waits, the screen keeps fresh (an answer given on the PC shows up here)
    clearInterval(waitTimer); waitTimer = on ? setInterval(() => { if (alive) showScreen(); }, 2000) : null;
  };
  const showScreen = async () => {
    if (!pane) return null;
    try {
      const s = await api('GET', '/api/pc/screen?' + q({ host, pane, lines: 30 })); screenBox.textContent = s.text; screenBox.scrollTop = screenBox.scrollHeight;
      // a new question appeared under the finger: keys wait a second, the screen flashes
      /* a question that changed, or one that just appeared */ if (s.menu && s.menu !== lastMenu) { keysLockedUntil = Date.now() + 1000; screenBox.classList.add('pc-changed'); setTimeout(() => screenBox.classList.remove('pc-changed'), 1000); }
      lastMenu = s.menu; if (Boolean(s.waiting) !== !waitBanner.classList.contains('hidden')) setWaiting(Boolean(s.waiting)); return s;
    }
    catch (e) { screenBox.textContent = e.message; return null; }
  };
  const checkWaiting = () => showScreen();
  // a number picks and decides (number + Enter); arrows and ⏎ for the rest
  const KEYS = [['1E', '1'], ['2E', '2'], ['3E', '3'], ['Enter', '⏎'], ['Escape', 'Esc'], ['Up', '↑'], ['Down', '↓'], ['BTab', '⇧Tab'], ['CtrlC', 'Ctrl+C']];
  keysRow.replaceChildren(...KEYS.map(([k, label]) => h('button', { class: 'btn small', onclick: async () => {
    if (Date.now() < keysLockedUntil) { toast(tr('PC 화면의 질문이 방금 바뀌었습니다. 새 화면을 보고 다시 누르세요.')); return; }
    if (k === 'CtrlC' && !confirm(tr('PC의 Claude에 Ctrl+C를 보낼까요? 하던 일을 멈춥니다.'))) return;
    try { await api('POST', '/api/pc/key', { host, pane, key: k, menu: lastMenu }); setTimeout(showScreen, 500); }
    catch (e) {
      if (e.body && e.body.stale) toast(tr('PC 화면의 질문이 바뀌었습니다. 새 화면을 보고 다시 누르세요.'));
      else if (e.body && e.body.noMenu) toast(tr('지금 PC 화면에 질문이 없습니다. 숫자는 보내지 않았습니다.'));
      else toast(e.message);
      showScreen();
    }
  } }, label)), h('button', { class: 'btn small', onclick: showScreen }, tr('새로 고침')));
  screenBtn.onclick = () => { const on = screenBox.classList.toggle('hidden'); keysRow.classList.toggle('hidden', on); if (!on) showScreen(); };
  t.logStop = () => { alive = false; clearInterval(timer); clearInterval(waitTimer); if (watchId) api('POST', '/api/pc/unwatch', { id: watchId }).catch(() => {}); };
  await start();
  findPane();
}

const pcBtn = $('#btn-pc-view');
if (pcBtn) pcBtn.onclick = (e) => { e.stopPropagation(); if (state.info) openPcView(); };
