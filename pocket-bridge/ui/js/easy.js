// FieldWind: 쉬운 모드 (for people who have never programmed). Start cards on the empty screen,
// "보기" for pages and "실행" for scripts Claude made, approval cards that say in one line what
// Claude wants to do (the details folded), Korean error lines. Off: everything as before.

const easyOn = () => load('pocketEasy') === '1';
const easyAsked = () => load('pocketEasy') != null;

function setEasy(on) {
  store('pocketEasy', on ? '1' : '0');
  // A safe default that does not ask about every file: "자동" (asks only what looks risky).
  if (on && (!prefs.mode || prefs.mode === 'manual')) applySetting({ permissionMode: 'auto' });
  renderEasyStart(); renderEasyRow();
}

function renderEasyRow() {
  const m = $('#easy-mini'); if (m) m.textContent = easyOn() ? tr('켜짐') : tr('꺼짐');
}

// ------------------------------------------------------------------ start cards

const EASY_STARTS = [
  { icon: '🗳', name: '회식 투표 집계', folder: '회식투표', prompt: '회식 투표를 집계하는 웹 페이지를 만들어 줘. 휴대폰에서 바로 열리는 HTML 파일 하나(index.html)로, 서버 없이 동작하게. 후보 장소와 날짜를 적어 두고, 사람 이름과 고른 후보를 넣으면 후보별 표 수와 1등을 보여 줘. 결과를 카카오톡에 붙여 넣을 수 있게 글로 복사하는 버튼도 넣어 줘. 다 만들면 어떻게 여는지 쉬운 말로 알려 줘.' },
  { icon: '📊', name: '근태 엑셀 정리', folder: '근태정리', prompt: '월별 근태 파일을 정리하는 파이썬 프로그램을 만들어 줘. 엑셀에서 "CSV로 저장"한 파일을 이 폴더에 넣으면, 사람별 지각·조퇴·결근 횟수를 세어 새 CSV 파일로 저장해 줘. 연습용 예시 CSV 파일도 하나 만들어 주고, 실행 방법을 쉬운 말로 알려 줘. 파이썬이 없으면 설치 방법도 알려 줘.' },
  { icon: '🗂', name: '스캔 파일 이름 바꾸기', folder: '파일이름', prompt: '이 폴더에 넣은 스캔 파일(PDF, JPG)의 이름을 "날짜_원래이름" 형식으로 바꾸는 파이썬 프로그램을 만들어 줘. 바로 바꾸지 말고 먼저 바뀔 이름 목록만 보여 주고, 내가 확인하면 바꾸게 해 줘. 연습용 빈 파일 몇 개로 시험해 보고, 사용법을 쉬운 말로 알려 줘.' },
  { icon: '✅', name: '나만의 할 일 앱', folder: '할일', prompt: '나만 쓰는 할 일 목록 웹 페이지를 HTML 파일 하나(index.html)로 만들어 줘. 할 일 추가, 완료 표시, 삭제가 되고, 내용은 이 브라우저에 저장되게. 휴대폰에서 누르기 쉽게 큼직하게. 다 만들면 어떻게 여는지 쉬운 말로 알려 줘.' },
];

function renderEasyStart() {
  let box = $('#easy-start');
  if (!box) { box = h('div', { id: 'easy-start' }); $('#empty').append(box); }
  if (!easyAsked()) {
    box.replaceChildren(h('div', { class: 'easy-ask' }, h('div', { class: 'main' }, tr('개발을 해 본 적이 있나요?')),
      h('div', { class: 'sub' }, tr('처음이라면 쉬운 모드로 시작하세요. 예시로 바로 시작하고, 어려운 말과 확인 창이 줄어듭니다. 나중에 메뉴에서 바꿀 수 있습니다.')),
      h('div', { class: 'easy-ask-btns' }, h('button', { class: 'btn primary', onclick: () => setEasy(true) }, tr('처음이에요 (쉬운 모드)')), h('button', { class: 'btn', onclick: () => setEasy(false) }, tr('개발자예요')))));
    return;
  }
  if (!easyOn()) { box.replaceChildren(); return; }
  box.replaceChildren(h('div', { class: 'easy-title' }, tr('이런 것을 만들어 볼 수 있어요')),
    h('div', { class: 'easy-cards' }, ...EASY_STARTS.map((c) => h('button', { class: 'easy-card', onclick: () => easyStart(c) }, h('span', { class: 'easy-icon' }, c.icon), h('span', null, tr(c.name)))),
      h('button', { class: 'easy-card', onclick: () => easyStart(null) }, h('span', { class: 'easy-icon' }, '✏'), h('span', null, tr('직접 쓰기')))),
    h('div', { class: 'easy-note' }, tr('카드를 누르면 새 폴더를 만들고 요청 글을 넣어 둡니다. 고쳐서 보내면 됩니다. 다 만든 페이지는 파일을 길게 눌러 "보기", 프로그램은 "실행"을 누르세요.')));
}

async function easyStart(c) {
  const base = (state.info && state.info.defaultCwd) || currentCwd();
  const d = new Date(); const stamp = String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0') + '-' + String(d.getHours()).padStart(2, '0') + String(d.getMinutes()).padStart(2, '0');
  const dir = base.replace(/\/$/, '') + '/만들기/' + (c ? tr(c.folder) : tr('새작업')) + '-' + stamp;
  try { await api('POST', '/api/fs/mkdir', { path: base.replace(/\/$/, '') + '/만들기' }).catch(() => {}); await api('POST', '/api/fs/mkdir', { path: dir }); }
  catch (e) { toast(tr('폴더를 만들지 못했습니다') + ': ' + e.message); return; }
  startNew(dir);
  const i = $('#input');
  i.value = c ? tr(c.prompt) : '';
  autosize(); i.focus();
  toast(tr('새 폴더에서 시작합니다: {d}', { d: fxShort(dir) }));
}

// ------------------------------------------------------------------ 보기 / 실행

const canView = (p) => /\.(html?|svg|png|jpe?g|gif|webp|pdf)$/i.test(p || '');
const canRun = (p) => /\.(py|js|mjs|sh)$/i.test(p || '');

async function viewFile(p) {
  let r;
  try { r = await api('POST', '/api/view', { path: p }); } catch (e) { toast(tr('열지 못했습니다') + ': ' + e.message); return; }
  if (NATIVE && NATIVE.openBrowser) NATIVE.openBrowser(r.url, 'mobile'); else window.open(r.url, '_blank'); // phone view: made for a phone
}

function runFile(p) {
  const dir = p.replace(/\/[^/]*$/, '') || '/';
  const name = p.split('/').pop();
  const quoted = "'" + name.replace(/'/g, "'\\''") + "'";
  const cmd = /\.py$/i.test(name) ? 'python3 ' + quoted : /\.sh$/i.test(name) ? 'bash ' + quoted : 'node ' + quoted;
  if (!confirm(tr('{n} 프로그램을 실행할까요? 이 폴더({d}) 안의 파일을 읽거나 바꿀 수 있습니다.', { n: name, d: fxShort(dir) }))) return;
  openFiles(true);
  runBuild(dir, cmd);
}

function viewRunButtons(p, stop) {
  const w = (fn) => (stop ? (e) => { e.stopPropagation(); fn(); } : fn);
  return [canView(p) ? h('button', { class: 'btn small primary', onclick: w(() => viewFile(p)) }, tr('보기')) : null,
    canRun(p) ? h('button', { class: 'btn small primary', onclick: w(() => runFile(p)) }, tr('실행')) : null];
}

// ------------------------------------------------------------------ approval cards in one line

const baseNm = (p) => String(p || '').split('/').pop();
function easyPermSummary(p) {
  const i = p.input || {};
  switch (p.toolName) {
    case 'Write': return tr('파일을 저장하려고 합니다: {f}', { f: baseNm(i.file_path) });
    case 'Edit': case 'MultiEdit': return tr('파일의 일부를 고치려고 합니다: {f}', { f: baseNm(i.file_path) });
    case 'NotebookEdit': return tr('노트북을 고치려고 합니다: {f}', { f: baseNm(i.notebook_path) });
    case 'Bash': return tr('프로그램을 실행하려고 합니다') + (i.description ? ': ' + i.description : '');
    case 'WebFetch': return tr('인터넷 페이지를 읽으려고 합니다: {u}', { u: String(i.url || '').replace(/^https?:\/\//, '').split('/')[0] });
    case 'WebSearch': return tr('인터넷에서 찾아보려고 합니다: {q}', { q: i.query || '' });
    case 'ExitPlanMode': return tr('계획을 세웠습니다. 진행할까요?');
    case 'AskUserQuestion': return tr('물어볼 것이 있습니다');
    default:
      if (/^mcp__/.test(p.toolName)) { const [, srv, op] = p.toolName.split('__'); return tr('{s} 서비스에 요청하려고 합니다 ({o})', { s: srv, o: op }); }
      return tr('{t}을(를) 쓰려고 합니다', { t: toolLabel(p.toolName) });
  }
}

// ------------------------------------------------------------------ errors in plain Korean

const EASY_ERR = {
  error_max_turns: '단계가 너무 많아 잠시 멈췄습니다. "계속"이라고 보내면 이어서 합니다.',
  error_during_execution: '작업 중에 문제가 생겼습니다. "다시 해 줘"라고 보내 보세요.',
  error_max_budget_usd: '정한 사용 한도에 닿아 멈췄습니다.',
};
// A line for an error: plain words, the original folded under 자세히.
function easyErrorLine(plain, raw) {
  return h('div', { class: 'sys err' }, plain, raw ? h('details', { class: 'easy-raw' }, h('summary', null, tr('자세히')), h('pre', null, raw)) : null);
}

document.addEventListener('DOMContentLoaded', () => { renderEasyStart(); renderEasyRow(); });
if (document.readyState !== 'loading') { renderEasyStart(); renderEasyRow(); }
const easyRowBtn = $('#btn-easy');
if (easyRowBtn) easyRowBtn.onclick = () => { setEasy(!easyOn()); toast(easyOn() ? tr('쉬운 모드를 켰습니다') : tr('쉬운 모드를 껐습니다')); };
