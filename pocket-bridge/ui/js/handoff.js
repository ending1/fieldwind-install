// Pocket Code web UI: Session handoff with a PC (bridge lib/handoff.js). The phone opens a
// listener and shows its address and a one-time code; on the PC, pocket-handoff.js connects.
// One of several classic scripts (ui/js/, order in index.html) sharing one global scope.
'use strict';

const HANDOFF_GET = 'irm https://raw.githubusercontent.com/ending1/pocket-code-install/main/pocket-bridge/lib/handoff.js -OutFile $HOME/pocket-handoff.js';
let ho = null; // { mode, st, timer, error }

async function openHandoff(mode, s) {
  ho = { mode, st: null, error: null, busy: true, s: s || null };
  openSheet('handoff');
  try {
    ho.st = await api('POST', '/api/handoff', mode === 'send' ? { mode, id: s.id } : { mode, cwd: currentCwd() });
  } catch (e) { ho.error = e.message; }
  ho.busy = false;
  renderSheet();
  pollHandoff();
}

function pollHandoff() {
  if (!ho) return;
  clearTimeout(ho.timer);
  ho.timer = setTimeout(async () => {
    if (!ho || sheetKind !== 'handoff') return;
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
  if (st && (st.state === 'waiting')) api('DELETE', '/api/handoff').catch(() => {});
}

function handoffSheet() {
  if (!ho) return [];
  const send = ho.mode === 'send';
  const out = [h('div', { class: 'sheet-title' }, send ? 'PC로 보내기' : 'PC에서 받기')];
  const p = (text, cls) => h('div', { class: 'ho-p' + (cls ? ' ' + cls : '') }, text);
  if (ho.busy) { out.push(p(send ? '대화 기록과 바뀐 소스를 묶는 중…' : '준비하는 중…', 'muted')); return out; }
  const st = ho.st;
  if (ho.error || !st) {
    out.push(p(ho.error || '열지 못했습니다', 'err'));
    out.push(h('div', { class: 'sheet-btns' }, h('button', { class: 'btn', onclick: () => closeSheet() }, '닫기')));
    return out;
  }
  if (st.state === 'done') {
    const r = st.result || {};
    if (send) {
      out.push(p('보냈습니다. PC에서 이어서 작업하세요.'));
      out.push(p('PC에서 이 대화를 이어가려면 프로젝트 폴더에서:', 'muted'));
      out.push(cmdRow('claude --resume ' + (r.sessionId || st.id)));
      out.push(p('작업이 끝나면 여기서 "PC에서 받기"로 돌려받으세요. 그 전에 이 휴대폰에서 이어가면 두 기기의 기록이 갈라집니다.', 'muted'));
      out.push(h('div', { class: 'sheet-btns' }, h('button', { class: 'btn primary', onclick: () => closeSheet() }, '확인')));
    } else {
      out.push(p('받았습니다' + (r.prompt ? ': ' + r.prompt : '')));
      for (const n of r.notes || []) out.push(p('· ' + n, 'muted'));
      out.push(h('div', { class: 'sheet-btns' },
        h('button', { class: 'btn', onclick: () => closeSheet() }, '닫기'),
        h('button', { class: 'btn primary', onclick: () => { closeSheet(); handedOff.delete(r.sessionId); resumeSession(r.sessionId, false, r.root); } }, '이어가기')));
    }
    return out;
  }
  if (st.state === 'error' || st.state === 'expired' || st.state === 'closed') {
    out.push(p(st.state === 'expired' ? '10분이 지나 연결을 닫았습니다.' : (st.error || '연결을 닫았습니다.'), 'err'));
    out.push(h('div', { class: 'sheet-btns' },
      h('button', { class: 'btn', onclick: () => closeSheet() }, '닫기'),
      h('button', { class: 'btn primary', onclick: () => openHandoff(ho.mode, ho.s) }, '다시 열기')));
    return out;
  }
  // waiting / working
  if (send) {
    const v = st.vcs || {};
    out.push(p(v.type === 'git' ? 'git 변경을 함께 보냅니다' + (v.ahead ? ' (원격에 없는 커밋 ' + v.ahead + '개 포함)' : '') + '.'
      : v.type === 'svn' ? 'SVN 변경 파일 ' + v.files + '개를 함께 보냅니다.' : '버전 관리를 쓰지 않는 폴더라 대화 기록만 보냅니다.', 'muted'));
    if (v.skipped && v.skipped.length) out.push(p('너무 커서 빼는 파일: ' + v.skipped.slice(0, 3).join(', ') + (v.skipped.length > 3 ? ' 외' : ''), 'muted'));
  } else {
    out.push(p('받을 폴더: ' + st.cwd, 'mono'));
    out.push(p('PC의 같은 프로젝트(같은 git/SVN 저장소)에서 보내야 합니다. 다른 폴더로 받으려면 그 폴더를 먼저 여세요.', 'muted'));
  }
  const addrs = st.addresses || [];
  if (!addrs.length) out.push(p('이 휴대폰의 주소를 찾지 못했습니다. Wi-Fi에 연결돼 있는지 확인하세요.', 'err'));
  const port = st.port && st.port !== st.defaultPort ? ':' + st.port : '';
  out.push(h('div', { class: 'ho-code' },
    h('div', null, h('span', { class: 'muted' }, '주소 '), h('b', null, (addrs[0] || '?') + port)),
    h('div', null, h('span', { class: 'muted' }, '코드 '), h('b', null, st.display))));
  out.push(p('PC의 프로젝트 폴더에서 실행하세요 (PowerShell):', 'muted'));
  out.push(cmdRow('node $HOME/pocket-handoff.js ' + (addrs[0] || '<주소>') + port + ' ' + st.display));
  if (addrs.length > 1) out.push(p('연결이 안 되면 다른 주소: ' + addrs.slice(1).join(', '), 'muted'));
  out.push(h('details', { class: 'ho-more' }, h('summary', null, 'PC에 pocket-handoff.js가 없다면'),
    p('Node.js가 설치된 PC에서 한 번만 받아 두면 됩니다:', 'muted'), cmdRow(HANDOFF_GET)));
  out.push(p(st.state === 'working' ? '주고받는 중…' : 'PC를 기다리는 중… ' + leftTime(st.expiresAt), 'muted'));
  out.push(h('div', { class: 'sheet-btns' }, h('button', { class: 'btn', onclick: () => closeSheet() }, '취소')));
  return out;
}

function cmdRow(text) {
  return h('div', { class: 'ho-cmd' }, h('code', null, text), h('button', { class: 'btn small', onclick: () => copyText(text) }, '복사'));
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
