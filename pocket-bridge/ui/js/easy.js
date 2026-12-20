// FieldWind: 쉬운 모드 (for people who have never programmed). Start cards on the empty screen,
// "보기" for pages and "실행" for scripts Claude made, approval cards that say in one line what
// Claude wants to do (the details folded), Korean error lines. Off: everything as before.

// pocketEasy: '1' 만들어 보기 (쉬운 모드), 'office' 문서·엑셀 업무 (사무 모드: the same plain
// screens, its own start cards and rules), '0' 개발. Both '1' and 'office' are "easy" screens.
const easyOn = () => ['1', 'office'].includes(load('pocketEasy'));
const officeOn = () => load('pocketEasy') === 'office';
const easyAsked = () => load('pocketEasy') != null;

function setEasy(on, office) {
  store('pocketEasy', on ? (office ? 'office' : '1') : '0');
  // A safe default that does not ask about every file: "자동" (asks only what looks risky).
  // Turned off again: back to the mode from before, if it is still "자동".
  if (on && (!prefs.mode || prefs.mode === 'manual')) { store('pocketEasyPrevMode', prefs.mode || 'manual'); applySetting({ permissionMode: 'auto' }).then((ok) => { if (ok === false) easyAutoFallback(); }); }
  else if (!on && load('pocketEasyPrevMode') && (prefs.mode === 'auto' || prefs.mode === 'acceptEdits')) { applySetting({ permissionMode: load('pocketEasyPrevMode') }); store('pocketEasyPrevMode', null); }
  renderEasyStart(); renderEasyRow();
}

// "자동" is not available (plan or CLI): "편집 자동 승인" instead, once.
async function easyAutoFallback() {
  if (state.easyFellBack) return;
  state.easyFellBack = true;
  const ok = await applySetting({ permissionMode: 'acceptEdits' });
  // A file save asked before the switch (the CLI asked in its fallback mode): answered as
  // "편집 자동 승인" would have, when it is inside the work folder and nothing looks risky.
  // Not when every approval is to be confirmed first (that setting is the user's own).
  const cwd = String(state.sessionCwd || '').replace(/\/$/, '');
  const auto = [];
  if (ok !== false && cwd && confirmMode() !== 'all') for (const [rid, card] of state.permCards) {
    const p = card.perm; const i = (p && p.input) || {};
    const f = String(i.file_path || i.notebook_path || '');
    if (!p || !card.answer || p.risk || !['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(p.toolName) || !f.startsWith(cwd + '/') || f.split('/').includes('..')) continue;
    auto.push(api('POST', `/api/sessions/${state.sessionId}/permissions/${encodeURIComponent(rid)}`, { behavior: 'allow' }).then(() => true, () => false));
  }
  const n = (await Promise.all(auto)).filter(Boolean).length;
  const waiting = confirmMode() === 'all' && [...state.permCards.values()].some((c) => c.answer && c.perm && ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(c.perm.toolName));
  sys(tr('"자동" 모드를 쓸 수 없어 "편집 자동 승인"으로 바꿨습니다. 파일 저장은 바로 하고, 프로그램 실행 전에는 물어봅니다.')
    + (n ? ' ' + tr('기다리던 파일 저장 {n}건은 바로 진행했습니다.', { n }) : '')
    + (waiting ? ' ' + tr('승인 전 확인을 "모든 승인"으로 켜 두어서, 이미 와 있는 파일 저장 카드는 직접 눌러 주세요.') : ''));
}

function renderEasyRow() {
  const m = $('#easy-mini'); if (m) m.textContent = officeOn() ? tr('문서·엑셀') : easyOn() ? tr('도구 만들기') : tr('개발');
  // developer rows in the menu are hidden in easy mode
  // (office work keeps 연결된 서비스: mail, Drive, Jira are its daily tools)
  for (const id of ['#btn-db', '#btn-inspect', '#btn-term', '#chip-model', '#chip-mode', '#btn-here-term', '#btn-mcp', '#btn-handoff-in', '#btn-pc-view', '#btn-outline', '#btn-diff', '#btn-replace']) { const b = $(id); if (b) b.classList.toggle('easy-hide', easyOn() && !(officeOn() && id === '#btn-mcp')); }
  const add = $('#chip-addfile'); if (add) add.classList.toggle('easy-show', easyOn());
}

// ------------------------------------------------------------------ start cards

const EASY_STARTS = [
  { icon: '🗳', name: '회식 투표 집계표 (주최자용)', folder: '회식투표', prompt: '회식 투표 집계표를 만들어 줘. 동료들이 카카오톡으로 보낸 답을 주최자인 내가 받아 적는 용도야. 휴대폰에서 바로 열리는 HTML 파일 하나(index.html)로, 서버 없이 동작하게. 후보 장소와 날짜를 적어 두고, 사람 이름과 고른 후보를 넣으면 후보별 표 수와 1등을 보여 주고, 이 브라우저에 저장해 줘. 결과를 카카오톡에 붙여 넣을 수 있게 글로 복사하는 버튼도 넣어 줘. 다 만들면 어떻게 여는지 쉬운 말로 알려 줘.' },
  { icon: '📊', name: '근태 엑셀 정리', folder: '근태정리', prompt: '월별 근태 파일을 정리하는 파이썬 프로그램을 만들어 줘. 엑셀 파일(.xlsx)이나 CSV 파일을 이 폴더에 넣으면, 사람별 지각·조퇴·결근 횟수를 세어 새 엑셀 파일(.xlsx)로 저장해 줘. 엑셀을 읽는 데 필요한 것(openpyxl)은 네가 설치해 주고, 설치가 안 되면 CSV 파일(엑셀에서 열림)로 결과를 만들어 줘. 연습용 예시 파일도 하나 만들어 주고, 실행 방법을 쉬운 말로 알려 줘.' },
  { icon: '🗂', name: '스캔 파일 이름 바꾸기', folder: '파일이름', prompt: '이 폴더에 넣은 스캔 파일(PDF, JPG)의 이름을 "날짜_원래이름" 형식으로 바꾸는 파이썬 프로그램을 만들어 줘. 그냥 실행하면 바뀔 이름 목록만 보여 주고, --yes를 붙여 실행하면 실제로 바꾸게 해 줘. 연습용 빈 파일 몇 개로 시험해 보고, 사용법을 쉬운 말로 알려 줘.' },
  { icon: '✅', name: '나만의 할 일 앱', folder: '할일', prompt: '나만 쓰는 할 일 목록 웹 페이지를 HTML 파일 하나(index.html)로 만들어 줘. 할 일 추가, 완료 표시, 삭제가 되고, 내용은 이 브라우저에 저장되게. 휴대폰에서 누르기 쉽게 큼직하게. 다 만들면 어떻게 여는지 쉬운 말로 알려 줘.' },
];

// CLAUDE.md of a start folder: how to work for someone who has never programmed, on a phone.
const EASY_CLAUDE_MD = `# 이 폴더에서 일하는 방법

- 사용자는 개발을 해 본 적이 없습니다. 설명은 쉬운 말로, 전문 용어는 풀어서 해 주세요.
- 만든 파일은 이 폴더에 두세요. 휴대폰에서 첨부한 파일이 다른 폴더(pocket-inbox 등)에 있으면 이 폴더로 복사해서 쓰세요.
- 웹 페이지는 서버 없이 열리는 HTML 파일(index.html)로 만드세요. 사용자는 파일을 길게 눌러 "보기"로 엽니다.
- 프로그램은 실행 중에 키보드 입력(input() 등)을 받지 않게 만드세요. 앱의 "실행" 버튼은 입력을 받을 수 없습니다. 확인이 필요하면 --yes 같은 옵션으로 하세요.
- 프로그램 맨 위 줄 근처에 실행 버튼 줄을 넣으세요. 앱이 이 줄을 버튼으로 보여 줍니다. 형식:
  \`# 실행 버튼: 목록만 보기= | 실제로 바꾸기=--yes\`
  (버튼 이름=덧붙일 말, | 로 구분, 덧붙일 말이 없으면 = 뒤를 비움)
- 필요한 부품(pip 패키지 등)은 직접 설치하고, 무엇을 설치했는지 한 줄로 알려 주세요.
- 부품 설치 도구(pip 등)가 없으면 인터넷에서 설치 프로그램을 받아 실행하지 마세요. 먼저 부품 없이 되는 방법으로 만드세요(예: 엑셀 대신 엑셀에서 열리는 CSV, 파이썬 기본 기능만 쓰기). 휴대폰(Termux)이면 \`pkg install python-pip\` 같은 그 기기의 공식 설치 방법을 쓰세요.
- 자동 안전장치가 작업을 막으면 설정이나 터미널 이야기를 하지 말고, 무엇이 왜 막혔는지 쉬운 말로 알려 주세요. 사용자는 앱의 "직접 확인하고 허용하기" 버튼으로 한 번만 허용할 수 있습니다. 허용 없이 할 수 있는 다른 방법이 있으면 그것부터 해 주세요.
- 명령은 한 번에 하나씩 실행하세요 (; && | 로 여러 개를 잇지 마세요). 사용자가 승인 카드에서 무엇을 하는지 알아볼 수 있어야 합니다.
`;

// 문서·엑셀 업무 (사무 모드): documents that came in, replies, spreadsheets, PDFs.
const OFFICE_STARTS = [
  { icon: '📨', name: '받은 문서 요약', folder: '문서요약', prompt: '받은 문서를 쉬운 말로 요약해 줘. 핵심 세 줄, 내가 해야 할 일과 기한, 답해야 할 내용으로 나눠서 알려 줘. 문서는 아래 "📎 파일 넣기"로 넣을게.' },
  { icon: '✉', name: '답신 쓰기', folder: '답신', prompt: '넣은 문서에 대한 답신(회신) 초안을 써 줘. 정중한 공문 말투로, 받은 문서의 요청 사항에 하나씩 답해 줘. 결과는 워드 파일(.docx)로도 만들어 주고(회사 한글 양식 .hwp/.hwpx를 함께 넣으면 그 양식에 채워 줘), 만들 수 없으면 글로 줘. 문서는 아래 "📎 파일 넣기"로 넣을게.' },
  { icon: '📊', name: '엑셀 고치기', folder: '엑셀', prompt: '넣은 엑셀 파일을 고쳐 줘. 원본은 그대로 두고 이름 뒤에 "_수정본"을 붙인 사본으로 저장해 줘. 서식과 수식은 최대한 그대로 두고, 무엇을 바꿨는지 표로 알려 줘. 서식을 지킬 도구(openpyxl)가 없으면 고치기 전에 먼저 알려 줘. 고칠 내용: ' },
  { icon: '📝', name: '양식 채우기', folder: '양식', prompt: '넣은 한글 양식(.hwp, .hwpx)을 채워 줘. 양식은 그대로 두고 이름 뒤에 "_작성"을 붙인 사본으로 만들어 줘. 채울 내용: ', note: '한글 양식(.hwp, .hwpx)의 빈칸을 서식 그대로 채운 사본을 만듭니다. 원본은 그대로 둡니다.' },
  { icon: '📑', name: 'PDF로 만들기', folder: 'PDF', prompt: '이 내용(글이나 표)을 PDF로 보낼 수 있게 만들어 줘. 제목, 날짜, 본문을 넣어 줘. 한글이 깨지지 않게, 직접 PDF를 만들 수 없으면 워드 파일로 만들고 한컴·워드 앱에서 PDF로 저장하는 방법을 알려 줘. 내용: ', note: '글·표로 문서를 만들어 PDF로 저장하게 돕습니다. 보통 워드 파일을 만든 뒤 한컴·워드 앱에서 "PDF로 저장"합니다. 엑셀·한글 파일 자체를 PDF로 바꾸는 것은 아직 안 됩니다.' },
];
const OFFICE_CLAUDE_MD = `# 이 폴더에서 일하는 방법 (문서·엑셀 업무)

- 사용자는 사무 업무를 합니다. 개발 용어 없이 쉬운 말로 짧게 설명해 주세요.
- 원본 파일은 고치지 마세요. 고친 결과는 이름 뒤에 "_수정본"을 붙인 사본으로 만드세요. 양식을 채운 것은 어느 경우든 "_작성"을 붙이세요.
- 엑셀에 그림(로고), 차트, 조건부 서식이 있으면 고치기 전에 먼저 알려 주세요. 고치는 도구(openpyxl)가 이것들을 잃을 수 있습니다.
- 엑셀은 서식(칸 너비, 병합, 색)과 수식을 최대한 그대로 두세요. 기존 엑셀을 고치는데 openpyxl이 없으면 파이썬 기본 기능으로 다시 쓰지 마세요(서식이 깨집니다). 먼저 앱의 "🧰 엑셀·워드·PDF 도구"를 설치하라고 쉬운 말로 알려 주세요.
- 수식이 있는 엑셀을 고친 뒤에는, 합계 같은 수식 결과가 엑셀·한컴 앱에서 열 때 다시 계산된다고 알려 주세요. 휴대폰 미리보기에서는 빈칸으로 보일 수 있습니다. 바뀐 금액은 계산할 수 있으면 직접 계산해 표로 보여 주고, 다른 파일에서 값을 가져오는 수식이라 계산할 수 없으면 그렇다고 말하세요. 인쇄할 때 프린터를 다시 골라야 할 수 있다는 것도 한 줄로 알려 주세요.
- PDF가 필요하면 기본은 .docx로 만들고, 사용자에게 파일 카드의 [열기]로 한컴·워드 앱에서 열어 "PDF로 저장"하라고 안내하세요(한글이 깨지지 않습니다). PDF를 직접 만드는 것은 fpdf2와 쓸 수 있는 한글 글꼴(.ttf/.otf: /system/fonts 등)이 있을 때만 하세요. 엑셀·한글 파일을 그대로 PDF로 바꾸는 것은 이 휴대폰에서는 안 되니, 엑셀·한컴 앱의 "PDF로 저장"을 쓰라고 안내하세요.
- 결과는 사용자가 바로 열 수 있는 파일로 만드세요: 표는 .xlsx, 글은 .docx, 보낼 문서는 .pdf. 한글 파일(.hwp)을 새로 만들 수는 없으니 .docx로 만들고 그렇게 알려 주세요. 한글 양식이 있으면 아래 방법으로 그 양식에 채울 수 있습니다.
- 한글 문서(.hwp, .hwpx)는 fw-doc <파일> 명령으로 글자를 꺼내 읽으세요.
- 한글 양식(.hwp, .hwpx)을 채울 때는 fw-doc fill <양식> <사본_작성(양식과 같은 확장자)> <내용.json> 을 쓰세요(사용법: fw-doc --help). 표의 칸은 "cells"(이름 칸의 오른쪽), "below"(아래), 문단의 글자는 "replace". "성  명 :      (서명)"처럼 문단 속 빈 자리는 replace에 칸 이름을 공백까지 그대로 적고 값을 붙이세요(예: "성  명 :" → "성  명 : 홍길동"). 뒤 공백은 fw-doc이 알아서 줄여 나머지 글자가 밀리지 않습니다. 여러 줄 값(번호 목록 등)은 줄마다 문단이 됩니다. 칸 안에 도장·서명 그림이 있으면 그 칸은 채우지 않으니 그렇게 알려 주세요. 먼저 fw-doc으로 읽어 칸 이름을 확인하고, 채운 뒤 사본을 다시 읽어 맞게 들어갔는지 확인한 다음 무엇을 어디에 넣었는지 표로 알려 주세요. 못 찾은 칸은 그대로 알려 주세요. 다 채우면 한컴 앱에서 열어 줄 배치와 칸 크기를 한 번 확인해 달라고 한 줄로 알려 주세요(폰에 한컴 앱이 없으면 파일 카드의 [공유]로 PC에 보내거나, Play 스토어에서 "한컴오피스 Viewer"를 설치해 열면 됩니다). 답신을 회사 양식으로 써야 하면 .docx 대신 이 방법을 쓰세요.
- 휴대폰에서 넣은 파일이 다른 폴더(pocket-inbox 등)에 있으면 이 폴더로 복사해서 쓰세요.
- 다 만들면 만든 파일 이름과, 무엇을 했는지 세 줄 이내로 알려 주세요. 사용자는 대화의 파일 카드에서 [열기]와 [공유]를 누릅니다.
- 필요한 부품(pip 패키지 등)은 직접 설치하고, 무엇을 설치했는지 한 줄로 알려 주세요. 부품 설치 도구(pip 등)가 없으면 인터넷에서 설치 프로그램을 받아 실행하지 마세요. 먼저 부품 없이 되는 방법(파이썬 기본 기능, 엑셀에서 열리는 CSV)으로 하세요. 휴대폰(Termux)이면 \`pkg install python-pip\` 같은 그 기기의 공식 방법을 쓰세요.
- 문서 속 이름, 연락처, 금액 같은 정보를 다른 곳으로 보내지 마세요.
- 자동 안전장치가 작업을 막으면 설정이나 터미널 이야기를 하지 말고, 무엇이 왜 막혔는지 쉬운 말로 알려 주세요. 사용자는 앱의 "직접 확인하고 허용하기" 버튼으로 한 번만 허용할 수 있습니다.
- 명령은 한 번에 하나씩 실행하세요 (; && | 로 여러 개를 잇지 마세요).
- 사용자가 프로그램을 만들어 달라고 하면: 실행 중에 키보드 입력(input() 등)을 받지 않게 하고, 맨 위 줄 근처에 \`# 실행 버튼: 이름=덧붙일 말 | 이름=덧붙일 말\` 줄을 넣으세요. 앱이 이 줄을 실행 버튼으로 보여 줍니다.
`;

function renderEasyStart() {
  let box = $('#easy-start');
  if (!box) { box = h('div', { id: 'easy-start' }); $('#empty').append(box); }
  if (!easyAsked()) {
    // what to do with FieldWind (not one's job: an office worker may want to make a tool)
    const pick = (label, sub, fn) => h('button', { class: 'easy-pick', onclick: fn }, h('div', { class: 'main' }, tr(label)), h('div', { class: 'sub' }, tr(sub)));
    box.replaceChildren(h('div', { class: 'easy-ask' }, h('div', { class: 'main' }, tr('FieldWind로 무엇을 하고 싶으세요?')),
      h('div', { class: 'sub' }, tr('고른 쪽에 맞춰 첫 화면이 바뀝니다. 나중에 메뉴의 "쓰는 목적"에서 바꿀 수 있습니다.')),
      h('div', { class: 'easy-picks' },
        pick('받은 문서·엑셀 처리하기', '받은 공문 요약, 답신 쓰기, 엑셀 고치기, PDF 만들기', () => setEasy(true, true)),
        pick('나만의 도구 만들어 보기', '근태 정리기, 회식 투표, 할 일 앱처럼 작은 프로그램을 Claude와 만들기 (개발 몰라도 됨)', () => setEasy(true)),
        pick('개발', '모든 메뉴와 개발 도구 (코드, 서버, 빌드)', () => setEasy(false)))));
    return;
  }
  if (!easyOn()) { box.replaceChildren(); return; }
  const office = officeOn();
  const starts = office ? OFFICE_STARTS : EASY_STARTS;
  const quick = !office ? h('div', { class: 'easy-quick' },
    h('button', { class: 'btn small', onclick: () => { fx.recentFilter = 'claude'; fxPlaces(); } }, '🤖 ' + tr('Claude가 만든 파일'))) : h('div', { class: 'easy-quick' },
    h('button', { class: 'btn small', onclick: () => { if (state.info && state.info.inbox) { openFiles(true); openDir(state.info.inbox); } } }, '📥 ' + tr('받은 파일')),
    h('button', { class: 'btn small', onclick: () => { fx.recentFilter = 'all'; fxPlaces(); } }, '🕘 ' + tr('바로가기·최근 파일')),
    h('button', { class: 'btn small', onclick: () => { fx.recentFilter = 'claude'; fxPlaces(); } }, '🤖 ' + tr('Claude가 만든 파일')),
    h('button', { class: 'btn small', onclick: () => officeTools() }, '🧰 ' + tr('엑셀·워드·PDF 도구')));
  box.replaceChildren(h('div', { class: 'easy-title' }, office ? tr('어떤 일을 맡길까요?') : tr('이런 것을 만들어 볼 수 있어요')), quick,
    h('div', { class: 'easy-cards' }, ...starts.map((c) => h('button', { class: 'easy-card', onclick: () => easyStart(c) }, h('span', { class: 'easy-icon' }, c.icon), h('span', null, tr(c.name)))),
      h('button', { class: 'easy-card', onclick: () => easyStart(null) }, h('span', { class: 'easy-icon' }, '✏'), h('span', null, tr('직접 쓰기')))),
    h('div', { class: 'easy-note' }, office ? tr('카드를 누르면 새 폴더를 만들고 요청 글을 넣어 둡니다. 문서는 "📎 파일 넣기"로 넣거나, 카카오톡·메일에서 "공유 → FieldWind"로 보내면 됩니다. 결과 파일은 대화에 [열기] [공유] 버튼으로 나옵니다.')
      : tr('카드를 누르면 새 폴더를 만들고 요청 글을 넣어 둡니다. 고쳐서 보내면 됩니다. 휴대폰의 파일은 "📎 파일 넣기"로 넣고, 다 만든 페이지는 파일을 길게 눌러 "보기", 프로그램은 "실행"을 누르세요.')));
}

// The parts Claude uses to make and fix office files (openpyxl, python-docx, fpdf2), installed in
// a result tab: Termux's own packages on the phone, else the distribution's or pip for the user.
const OFFICE_TOOLS_CMD = `set -e
if [ -n "$PREFIX" ] && command -v pkg >/dev/null 2>&1; then
  # lxml (for python-docx) and Pillow (for fpdf2) from Termux's own packages first: no build from source
  pkg install -y python python-pip
  pkg install -y python-lxml python-pillow || pkg install -y libxml2 libxslt libjpeg-turbo clang make # (to build them from source if the packages are missing)
  pip install openpyxl python-docx fpdf2
elif command -v apt-get >/dev/null 2>&1; then
  S=""; [ "$(id -u)" = 0 ] || S="sudo -n"
  $S apt-get install -y python3-openpyxl python3-docx python3-fpdf 2>/dev/null || python3 -m pip install --user --break-system-packages openpyxl python-docx fpdf2
else
  python3 -m pip install --user openpyxl python-docx fpdf2
fi
python3 -c "import openpyxl, docx, fpdf; print('엑셀(openpyxl) · 워드(python-docx) · PDF(fpdf2) 준비 완료')"`;
async function officeTools() {
  if (!confirm(tr('Claude가 엑셀·워드·PDF 파일을 만들고 고칠 때 쓰는 도구를 설치합니다.\n\n보통 2~3분 걸리고 수십 MB를 받습니다. 휴대폰에 따라 20분 넘게 걸리고 수백 MB를 받을 수도 있습니다. 와이파이에 연결하고 충전기를 꽂은 채로 하세요. 설치 과정은 새 탭에 보입니다.\n\n설치할까요?'))) return;
  const dir = (state.info && state.info.home) || currentCwd();
  openFiles(true);
  runBuild(dir, OFFICE_TOOLS_CMD, undefined, { label: tr('엑셀·워드·PDF 도구 설치'), remember: false,
    onDone: (code, lines, t) => {
      if (code === 0) { toast(tr('준비됐습니다. 이제 Claude가 엑셀·워드·PDF 파일을 만들고 고칠 수 있습니다.')); return; }
      // failed: one plain line and a button that hands the last lines to Claude (like a failed run)
      const ask = h('button', { class: 'btn small primary', onclick: () => {
        closeViewer();
        const i = $('#input');
        i.value = tr('엑셀·워드·PDF 도구 설치가 실패했어. 원인을 쉬운 말로 알려 주고, 네가 직접 해결해 줘. (Termux면 pkg로 먼저, 그다음 pip)') + '\n\n' + (lines || []).slice(-25).join('\n');
        autosize(); i.focus();
      } }, tr('Claude에게 해결해 달라고 하기'));
      const note = h('div', { class: 'run-fail' }, h('div', null, '⚠ ' + tr('설치하지 못했습니다. 영어 오류는 몰라도 됩니다. 아래 버튼을 누르면 입력창에 부탁 글이 들어갑니다. 보내기(➤)를 누르면 Claude가 원인을 찾아 해결합니다.')), ask);
      const view = t && t.el; if (view) view.prepend(note);
      toast(tr('설치하지 못했습니다'));
    } });
}

// A document shared into the app in office mode: a new 문서/받은문서-… folder with the office rules,
// the files copied in by Claude (they stay in the received-files folder), the request filled in.
async function officeReceive(paths, text) {
  const i = $('#input'); const draft = i.value.trim(); // what the user had typed stays, first
  await easyStart({ folder: '받은문서', prompt: '받은 문서를 확인해 줘. 무엇인지 쉬운 말로 요약하고, 내가 해야 할 일과 기한이 있으면 알려 줘.' });
  // the user's draft first, then what the sharing app sent, then the usual request: nothing is lost
  i.value = [draft, (text || '').trim(), i.value.trim()].filter(Boolean).join('\n\n') + '\n\n' + tr('첨부 파일:') + '\n' + paths.join('\n');
  autosize();
}

// A document Claude made, back from another app (signed in Hancom or Polaris and shared again):
// asks whether to go on in the conversation that made it. Yes: the file goes beside the original
// as "…_수정본" (lib/roundtrip.js; the original stays), that conversation opens and the request is
// filled in (sent by the user). Resolves true when it took the share.
async function roundTripCheck(payload) {
  let r;
  try { r = await api('POST', '/api/roundtrip/match', { paths: payload.paths.slice(0, 20) }); } catch { return false; }
  const ms = (r && r.matches) || [];
  if (!ms.length) return false;
  const conv = ms[0].conv; const folder = ms[0].folder;
  // without the time the inbox puts in front ("20261219-105542-804-1-")
  const name = (p) => p.split('/').pop().replace(/^\d{8}-\d{6}(-\d{3})?(-\d{1,3})?-/, '');
  const where = conv ? (conv.name || conv.preview || '').slice(0, 60) : '';
  const yes = await askSheet({
    title: tr('다른 앱에서 고친 문서 같습니다'),
    lines: [...ms.map((m) => tr('{a} → FieldWind에서 만든 {b}의 새 판', { a: name(m.incoming), b: name(m.original) })),
      conv ? tr('그 문서를 만든 대화: {w} · {f} · {ago}', { w: where || tr('(이름 없음)'), f: fxShort(folder), ago: fmtAgo(conv.mtime) })
        : tr('그 문서가 있는 폴더: {f} (대화 기록은 없어 새 대화로 엽니다)', { f: fxShort(folder) }),
      tr('원래 파일은 그대로 두고, 받은 파일을 그 옆에 "_수정본"으로 둡니다.')],
    cancel: tr('새 작업으로'), ok: conv ? tr('그 대화에서 이어 하기') : tr('그 폴더에서 이어 하기'),
  });
  if (yes !== true) return false; // 새 작업으로, or closed: the usual way
  const taken = [];
  for (const m of ms) {
    try { taken.push(await api('POST', '/api/roundtrip/take', { incoming: m.incoming, original: m.original })); }
    catch (e) { toast(tr('파일을 옮기지 못했습니다') + ': ' + e.message); }
  }
  if (!taken.length) return false;
  if (conv) await resumeSession(conv.id, false, conv.cwd); else startNew(folder);
  const others = payload.paths.filter((p) => !ms.some((m) => m.incoming === p));
  const i = $('#input');
  i.value = [(payload.text || '').trim(),
    tr('다른 앱에서 고친 문서가 돌아와서 원래 파일 옆에 두었습니다:') + '\n' + taken.map((x) => tr('- {new} (원래 파일: {orig})', { new: x.path, orig: x.original })).join('\n'),
    tr('무엇이 바뀌었는지(서명·도장·고친 곳) 짧게 알려 주고, 이 파일로 다음에 할 일(PDF 만들기, 보내기 등)을 물어봐 줘.'),
    others.length ? tr('함께 받은 파일:') + '\n' + others.join('\n') : ''].filter(Boolean).join('\n\n');
  autosize(); i.focus();
  toast(tr('보내기(➤)를 누르면 Claude가 이어서 합니다'));
  return true;
}

// Saving over the original failed: say whether the original is as it was (lib/roundtrip.js swaps
// the new file in at once, or puts the backup back, and says which: intact), and what to do when
// it may not be. No answer from the bridge (the line cut, a 5xx without intact): not known, so
// not "as it was" (박 부장 2026-12-19). The next step is [이전 판], not a path (정 주임).
function saveFailed(e, name, orig) {
  const b = e.body || null;
  const known = b && (b.intact != null || (e.status >= 400 && e.status < 500));
  if (known && b.intact !== false) { toast(tr('저장하지 못했습니다. 원래 파일은 그대로입니다') + ': ' + e.message); return; }
  const lines = known
    ? [{ text: tr('{name}이(가) 깨졌을 수 있습니다.', { name }), warn: true }, tr('파일 화면에서 이 파일을 길게 눌러 [이전 판]에서 저장 직전 판으로 되돌리세요.')]
    : [tr('브리지의 답을 받지 못해, {name}이(가) 바뀌었는지 알 수 없습니다.', { name }), tr('[이전 판]에서 저장 직전 판을 확인할 수 있습니다.')];
  lines.push({ text: tr('자세히: {msg}', { msg: e.message }), small: true }); // for whoever helps; small and grey (정 주임)
  askSheet({ title: known ? tr('저장하지 못했습니다') : tr('저장됐는지 알 수 없습니다'), lines, cancel: tr('닫기'), ok: orig ? tr('[이전 판] 열기') : tr('확인') })
    .then((go) => { if (go && orig) fxVersions(orig); });
}

// [되돌리기] / [이전 판]: a backup back over its file; the file as it was goes to the backups too.
async function restoreVersion(backup, name) {
  try {
    const r = await api('POST', '/api/roundtrip/undo', { backup });
    toast(r.backup ? tr('되돌렸습니다: {name} (되돌리기 전 판도 [이전 판]에 남겼습니다)', { name }) : tr('되돌렸습니다: {name}', { name }));
    fxVersionsSoon();
    return true;
  } catch (e) { toast(tr('되돌리지 못했습니다') + ': ' + e.message); return false; }
}

// A file opened with [다른 앱에서 열기] and saved there (the app found its copy changed and put
// it in the inbox): save it over the original (the old one backed up, [되돌리기]), keep it
// beside as _수정본, or not at all. 김 과장 (2026-12-19): ask, do not overwrite silently; warn
// once more for a signed document; say so when nothing was saved.
async function editedBack(p) {
  let r;
  try { r = await api('POST', '/api/roundtrip/edited', { incoming: p.incoming, original: p.original, known: p.known || [] }); }
  catch (e) { toast(tr('고친 파일을 확인하지 못했습니다') + ': ' + e.message); return; }
  const name = r.original.split('/').pop();
  if (r.same) { toast(tr('{name}: 바뀐 내용이 없습니다 (원래 파일과 같습니다)', { name })); return; }
  const lines = [tr('{name}을(를) 다른 앱에서 고쳐 저장했습니다.', { name }), fxShort(r.folder)];
  // "사본으로 따로 저장", not "_수정본" (정 주임: computer words); the copy's name still ends in _수정본
  if (r.gone) lines.push({ text: tr('원래 파일이 없어졌습니다. 그 폴더에 사본(이름 끝 "_수정본")으로 둡니다.'), warn: true });
  if (r.changed) lines.push({ text: tr('그 사이 원래 파일도 바뀌었습니다(Claude가 고쳤을 수 있음). 덮어쓰면 그 내용이 사라집니다.'), warn: true });
  if (r.signed) lines.push({ text: tr('서명·도장 같은 그림이 새로 들어가거나 바뀐 것 같습니다.'), warn: true });
  else if (r.unchecked) lines.push(tr('이 파일은 서명·도장이 들어갔는지 확인하지 못했습니다. 저장 전에 직접 확인하세요.'));
  // a pen-drawn signature is strokes, not a picture: no warning comes for it (김 과장 0.74.2)
  else if (/\.(hwpx?|docx?|xlsx?|pptx?|odt|pdf)$/i.test(name)) lines.push(tr('손(펜)으로 그린 서명은 알아채지 못합니다. 펜으로 서명했다면 저장 전에 직접 확인하세요.'));
  if (!r.gone) lines.push(tr('원래 파일에 저장해도 옛 파일은 백업해 두어, 나중에 파일을 길게 눌러 [이전 판]에서 되돌릴 수 있습니다.'));
  const ans = await askSheet({
    title: tr('고친 내용을 저장할까요?'), lines,
    cancel: tr('저장 안 함'), alt: r.gone ? null : tr('사본으로 따로 저장'), ok: r.gone ? tr('사본으로 저장') : tr('원래 파일에 저장'),
  });
  // where to find it (정 주임): the office start screen has a button for that folder
  if (ans === false) { toast(officeOn() ? tr('저장하지 않았습니다. 고친 파일은 첫 화면의 [📥 받은 파일]에 있습니다') : tr('저장하지 않았습니다. 고친 파일은 받은 파일 폴더(pocket-inbox)에 있습니다'), 6000); return; }
  let how = ans === true && !r.gone ? 'replace' : 'copy';
  if (how === 'replace' && r.signed) {
    const sure = await askSheet({ title: tr('서명된 문서로 덮어쓸까요?'), lines: [tr('{name}을(를) 서명·도장이 들어간 새 판으로 바꿉니다. 옛 파일은 백업에 남습니다.', { name })], cancel: tr('사본으로 따로 저장'), ok: tr('덮어쓰기'), danger: true });
    if (sure !== true) how = 'copy';
  }
  let saved;
  // the sheet above already said the original changed meanwhile: choosing to save over it is the
  // answer, not asked again (정 주임: the same question twice)
  const body = { incoming: r.incoming, original: r.original, how, known: p.known || [], force: how === 'replace' && Boolean(r.changed) };
  try { saved = await api('POST', '/api/roundtrip/save', body); }
  catch (e) {
    if (!(e.body && e.body.changed)) { saveFailed(e, name, r.original); return; }
    const force = await askSheet({ title: tr('원래 파일이 그 사이 바뀌었습니다'), lines: [tr('덮어쓰면 그 사이 바뀐 내용이 사라집니다(백업에는 남습니다).')], cancel: tr('사본으로 따로 저장'), ok: tr('그래도 덮어쓰기'), danger: true });
    try { saved = await api('POST', '/api/roundtrip/save', { ...body, how: force === true ? 'replace' : 'copy', force: force === true }); }
    catch (e2) { saveFailed(e2, name, r.original); return; }
  }
  if (saved.how === 'replace') fxVersionsSoon();
  const conv = r.conv;
  const next = await askSheet({
    title: saved.how === 'replace' ? tr('원래 파일에 저장했습니다') : tr('사본으로 따로 저장했습니다'),
    lines: [fxShort(saved.path), conv ? tr('그 파일이 있는 폴더의 대화: {w} · {ago}', { w: (conv.name || tr('(이름 없음)')).slice(0, 60), ago: fmtAgo(conv.mtime) }) : null,
      saved.how === 'replace' ? tr('나중에도 파일 화면에서 이 파일을 길게 눌러 [이전 판]으로 되돌릴 수 있습니다.') : null],
    cancel: tr('닫기'), alt: saved.how === 'replace' ? tr('되돌리기') : null, ok: conv ? tr('그 대화에서 이어 하기') : tr('확인'),
  });
  if (next === 'alt') { await restoreVersion(saved.backup, name); return; }
  if (next !== true || !conv) return;
  if (conv.id !== state.sessionId) await resumeSession(conv.id, false, conv.cwd);
  const i = $('#input');
  i.value = [tr('다른 앱에서 이 파일을 고쳐 저장했습니다: {path}', { path: saved.path }),
    tr('무엇이 바뀌었는지(서명·도장·고친 곳) 짧게 알려 주고, 이 파일로 다음에 할 일(PDF 만들기, 보내기 등)을 물어봐 줘.')].join('\n\n');
  autosize(); i.focus();
  toast(tr('보내기(➤)를 누르면 Claude가 이어서 합니다'));
}

async function easyStart(c) {
  const base = (state.info && state.info.defaultCwd) || currentCwd();
  const d = new Date(); const stamp = String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0') + '-' + String(d.getHours()).padStart(2, '0') + String(d.getMinutes()).padStart(2, '0');
  const top = officeOn() ? tr('문서') : tr('만들기'); // office work keeps its folders apart from things made
  const first = base.replace(/\/$/, '') + '/' + top + '/' + (c ? tr(c.folder) : tr('새작업')) + '-' + stamp;
  // a second start in the same minute gets "-2", "-3" ... (the folder name is by the minute)
  let dir = first;
  await api('POST', '/api/fs/mkdir', { path: base.replace(/\/$/, '') + '/' + top }).catch(() => {});
  for (let k = 1; ; k++) {
    dir = k === 1 ? first : first + '-' + k;
    try { await api('POST', '/api/fs/mkdir', { path: dir }); break; }
    catch (e) { if (e.status !== 409 || k >= 20) { toast(tr('폴더를 만들지 못했습니다') + ': ' + e.message); return; } }
  }
  // The rules for working on a phone go into the folder's CLAUDE.md (Claude reads it), not the box.
  try { await api('PUT', '/api/fs/write', { path: dir + '/CLAUDE.md', content: tr(officeOn() ? OFFICE_CLAUDE_MD : EASY_CLAUDE_MD), createOnly: true }); } catch { /* the request still works */ }
  startNew(dir);
  const i = $('#input');
  i.value = c ? tr(c.prompt) : '';
  autosize(); i.focus();
  toast(c && c.note ? tr(c.note) : tr('새 폴더에서 시작합니다: {d}. 휴대폰의 파일은 아래 "📎 파일 넣기"로 넣을 수 있습니다', { d: fxShort(dir) }));
}

// ------------------------------------------------------------------ 보기 / 실행

const verLess = (a, b) => { const pa = String(a || '0').split('.').map(Number); const pb = String(b).split('.').map(Number); for (let k = 0; k < 3; k++) { if ((pa[k] || 0) !== (pb[k] || 0)) return (pa[k] || 0) < (pb[k] || 0); } return false; };
const canView = (p) => /\.(html?|svg|png|jpe?g|gif|webp|pdf)$/i.test(p || '');
const canRun = (p) => /\.(py|js|mjs|sh)$/i.test(p || '');

async function viewFile(p) {
  let r;
  try { r = await api('POST', '/api/view', { path: p }); } catch (e) { toast(tr('열지 못했습니다') + ': ' + e.message); return; }
  if (NATIVE && NATIVE.openBrowser) {
    // Apps before 0.14.2 do not stop a page from leaving for another site or app.
    let v = ''; try { v = NATIVE.appVersion ? NATIVE.appVersion() : ''; } catch { /* old */ }
    if (verLess(v, '0.14.2')) { toast(tr('보기는 앱 0.14.2부터 됩니다 (만든 페이지가 바깥으로 나가지 못하게 막는 기능). 메뉴에서 앱을 업데이트해 주세요.')); return; }
    NATIVE.openBrowser(r.url, 'mobile'); return; // phone view: made for a phone
  }
  // A plain browser tab: the app's "leave to another site?" question is not there.
  fx.view = () => [h('div', { class: 'sheet-title' }, tr('PC 브라우저로 열기')),
    h('div', { class: 'sheet-note big-note' }, tr('PC 브라우저에서 엽니다. 휴대폰 앱과 달리 이 페이지가 다른 사이트로 이동해도 묻지 못합니다. Claude가 만든 페이지가 맞다면 여세요.')),
    h('div', { class: 'sheet-btns' }, h('button', { class: 'btn', onclick: () => closeSheet() }, tr('취소')), h('button', { class: 'btn primary', onclick: () => { closeSheet(); window.open(r.url, '_blank', 'noopener'); } }, tr('열기')))];
  openSheet('fx');
}

// Run a script: checks Python/Node first, asks for optional words to add (e.g. --yes), shows the
// result in a "실행 결과" tab; when it fails, one plain line and "ask Claude to fix it".
async function runFile(p) {
  const dir = p.replace(/\/[^/]*$/, '') || '/';
  const name = p.split('/').pop();
  const py = /\.py$/i.test(name);
  if (py || /\.(js|mjs)$/i.test(name)) {
    let st = null; try { st = await api('GET', '/api/debug'); } catch { /* unknown: try anyway */ }
    const has = st && !st.error ? (py ? st.python && st.python.python : true) : true;
    if (!has) { runMissingSheet(py ? 'Python' : 'Node.js'); return; }
  }
  // Buttons from the program's "# 실행 버튼: name=args | name=args" line (asked for in CLAUDE.md),
  // only for a file Claude wrote here: a file from elsewhere is "a program I have not seen".
  // The bridge records what Claude wrote (Write/Edit that worked) and what changed during its
  // turns by commands (not uploads, not the user's own saves, not copies of received files).
  let byClaude = typeof fxRecentList === 'function' && fxRecentList().some((r) => r.path === p && r.by === 'claude') && !easyUploaded().includes(p);
  let how = byClaude ? 'write' : null;
  if (!byClaude) { try { const m = await api('GET', '/api/claude-made?' + q({ path: p })); byClaude = m.made; how = m.how || null; } catch { /* older bridge */ } }
  let buttons = [];
  if (byClaude) try {
    const f = await api('GET', '/api/fs/read?' + q({ path: p }));
    const m = /^\s*(?:#|\/\/)\s*실행 버튼\s*:\s*(.+)$/m.exec(String(f.content || '').split('\n').slice(0, 15).join('\n'));
    if (m) buttons = m[1].split('|').map((x) => { const k = x.indexOf('='); return k < 0 ? { name: x.trim(), args: '' } : { name: x.slice(0, k).trim(), args: x.slice(k + 1).trim() }; }).filter((b) => b.name).slice(0, 4);
  } catch { /* no buttons */ }
  const args = h('input', { class: 'sheet-input', placeholder: tr('덧붙일 말 (없으면 비움, 예: --yes)'), autocapitalize: 'off', spellcheck: 'false' });
  const go = async (extra) => {
    if (/[;&|`$<>\\#(){}\n]/.test(extra)) { toast(tr('덧붙일 말에는 기호 ; & | ` $ < > # ( ) 를 쓸 수 없습니다')); return; }
    closeSheet();
    const quoted = "'" + name.replace(/'/g, "'\\''") + "'";
    const cmd = (py ? 'python3 ' : /\.sh$/i.test(name) ? 'bash ' : 'node ') + quoted + (extra ? ' ' + extra : '');
    const before = await runSnapshot(dir);
    openFiles(true);
    runBuild(dir, cmd + ' < /dev/null', undefined, { label: tr('실행 결과') + ' · ' + name, remember: false, onDone: (code, lines, t) => runDone(code, lines, t, name, dir, before) });
  };
  fx.view = () => [h('div', { class: 'sheet-title' }, tr('실행'), h('span', { class: 'muted mono' }, name)),
    byClaude ? h('div', { class: 'sheet-note' }, how === 'command' ? tr('Claude가 작업하는 동안 명령으로 생긴 파일입니다 (내려받은 코드일 수도 있습니다). 실행 중에 글자를 입력받을 수는 없습니다.') : tr('Claude가 이 폴더에 만든 프로그램입니다. 실행 중에 글자를 입력받을 수는 없습니다.'))
      : h('div', { class: 'sheet-note warn-text' }, tr('Claude가 이 앱에서 만든 파일이 아닙니다 (받은 파일 등). 프로그램은 휴대폰의 다른 파일도 읽거나 바꿀 수 있으니, 모르는 프로그램이면 먼저 무엇을 하는지 물어보세요.')),
    h('button', { class: 'opt-row', onclick: () => { closeSheet(); closeViewer(); const i = $('#input'); i.value = tr('{n} 프로그램이 무엇을 하는지, 실행하면 어떤 파일이 바뀌는지 쉬운 말로 알려 줘. 아직 실행하지는 마.', { n: p }); autosize(); i.focus(); } },
      h('span', { class: 'check' }, '?'), h('div', { class: 'grow' }, h('div', { class: 'main' }, tr('이 프로그램이 하는 일 물어보기')), h('div', { class: 'sub' }, tr('Claude에게 물어볼 글을 입력창에 넣습니다')))),
    ...(buttons.length ? buttons.map((b) => h('button', { class: 'opt-row', onclick: () => go(b.args) }, h('span', { class: 'check' }, '▶'), h('div', { class: 'grow' }, h('div', { class: 'main' }, b.name), b.args ? h('div', { class: 'sub mono' }, b.args) : null))) : []),
    buttons.length ? h('details', { class: 'easy-raw' }, h('summary', null, tr('직접 덧붙여 실행')), args, h('div', { class: 'sheet-btns' }, h('button', { class: 'btn', onclick: () => go(args.value.trim()) }, tr('실행')))) : args,
    h('div', { class: 'sheet-btns' }, h('button', { class: 'btn', onclick: () => closeSheet() }, tr('취소')), buttons.length ? null : h('button', { class: 'btn primary', onclick: () => go(args.value.trim()) }, tr('실행')))];
  openSheet('fx');
}

// A file with the same name among the received attachments (pocket-inbox): copied by Claude from
// something the user received, so not "Claude's".
async function easyInInbox(name) {
  try {
    const inbox = ((await api('GET', '/api/fs/places')).places || []).find((pl) => pl.key === 'inbox');
    if (!inbox) return false;
    return (await api('GET', '/api/fs/list?' + q({ path: inbox.path }))).entries.some((e) => e.name === name);
  } catch { return false; }
}

// Files the user put in (📎 / upload): never taken for Claude's.
const easyUploaded = () => { try { return JSON.parse(load('pocketUploaded') || '[]'); } catch { return []; } };
function easyNoteUpload(p) { const l = easyUploaded().filter((x) => x !== p); l.push(p); store('pocketUploaded', JSON.stringify(l.slice(-200))); }

// Files in the folder and one level of subfolders (output/ ...): relative name -> mtime.
async function runSnapshot(dir) {
  const out = new Map();
  try {
    const top = (await api('GET', '/api/fs/list?' + q({ path: dir }))).entries;
    for (const e of top) {
      if (/file/.test(e.type)) out.set(e.name, e.mtime);
      else if (/dir/.test(e.type) && !e.name.startsWith('.') && !/^(node_modules|__pycache__|\.venv|venv)$/.test(e.name)) {
        try { for (const c of (await api('GET', '/api/fs/list?' + q({ path: dir.replace(/\/$/, '') + '/' + e.name }))).entries) if (/file/.test(c.type)) out.set(e.name + '/' + c.name, c.mtime); } catch { /* unreadable */ }
      }
    }
  } catch { /* no list */ }
  return out;
}

function runMissingSheet(what) {
  fx.view = () => [h('div', { class: 'sheet-title' }, tr('{w}이(가) 아직 없습니다', { w: what })),
    h('div', { class: 'sheet-note' }, tr('이 프로그램을 실행하려면 {w}을(를) 한 번 설치해야 합니다. 몇 분 걸립니다.', { w: what })),
    h('div', { class: 'sheet-btns' }, h('button', { class: 'btn', onclick: () => closeSheet() }, tr('닫기')),
      h('button', { class: 'btn primary', onclick: async () => {
        closeSheet();
        if (NATIVE && NATIVE.openTools) { NATIVE.openTools(); return; } // 개발 도구 관리
        closeViewer(); await openTermView(); const t = termActive();
        setTimeout(() => { if (t) termSend(t, what === 'Python' ? 'pkg install -y python\n' : 'pkg install -y nodejs\n'); }, 600);
      } }, tr('설치하기')))];
  openSheet('fx');
}

async function runDone(code, lines, t, name, dir, before) {
  const text = lines.join('\n');
  let plain = null;
  // New or changed files: shown with View / Open / Share.
  let made = [];
  if (before) {
    const after = await runSnapshot(dir);
    for (const [name, mt] of after) if (name !== 'CLAUDE.md' && (!before.has(name) || before.get(name) < mt)) made.push({ name });
  }
  const view = $('.log-view', t.el);
  if (made.length && view) {
    view.prepend(h('div', { class: 'run-made' }, h('div', { class: 'main' }, tr('새로 생기거나 바뀐 파일')),
      ...made.slice(0, 10).map((e) => { const fp = dir.replace(/\/$/, '') + '/' + e.name; return h('div', { class: 'run-file' }, h('span', { class: 'grow mono' }, e.name),
        canView(fp) ? h('button', { class: 'btn small', onclick: () => viewFile(fp) }, tr('보기')) : h('button', { class: 'btn small', onclick: () => openExternal(fp) }, tr('열기')),
        h('button', { class: 'btn small', onclick: () => fxShare([fp]) }, tr('공유'))); })));
  }
  if (code === 0) { if (!made.length) toast(tr('끝났습니다')); return; }
  if (/EOFError|input\(\)/.test(text)) plain = tr('이 프로그램은 실행 중에 글자를 입력받으려고 합니다. 앱의 실행 버튼은 입력을 받을 수 없어요. Claude에게 "입력 없이 --yes 옵션으로 바꿔 줘"라고 하세요.');
  else if (/ModuleNotFoundError|No module named/.test(text)) plain = tr('필요한 부품(모듈)이 없습니다. Claude에게 "필요한 것을 설치해 줘"라고 하세요.');
  else if (/command not found|not found: (python3|node)/.test(text)) plain = tr('실행할 프로그램(Python 등)이 설치되어 있지 않습니다.');
  else if (/FileNotFoundError|No such file/.test(text)) plain = tr('읽을 파일을 찾지 못했습니다. 입력창 아래 "📎 파일 넣기"로 이 폴더에 파일을 넣었는지 확인하세요.');
  else plain = tr('실행 중에 오류가 났습니다.');
  const ask = h('button', { class: 'btn small primary', onclick: () => {
    closeViewer();
    const i = $('#input');
    i.value = tr('{n}을(를) 실행했더니 오류가 났어. 원인을 쉽게 설명하고 고쳐 줘. 실행 버튼은 입력을 받을 수 없으니 입력 없이 동작하게 해 줘.', { n: name }) + '\n\n' + lines.slice(-25).join('\n');
    autosize(); i.focus();
  } }, tr('Claude에게 고쳐 달라고 하기'));
  const note = h('div', { class: 'run-fail' }, h('div', null, '⚠ ' + plain), ask);
  if (view) view.prepend(note);
}

// Office documents and other results: opened in the phone's own app and shared from the card.
// (not .txt/.md: those are often Claude's own notes along the way)
const isDocFile = (p) => /\.(xlsx?|xlsm|csv|docx?|pptx?|pdf|hwpx?|odt|ods|png|jpe?g|zip)$/i.test(p || '');
function viewRunButtons(p, stop) {
  const w = (fn) => (stop ? (e) => { e.stopPropagation(); fn(); } : fn);
  const doc = !canView(p) && !canRun(p) && isDocFile(p); // a page or a program has 보기/실행
  return [canView(p) ? h('button', { class: 'btn small primary', onclick: w(() => viewFile(p)) }, tr('보기')) : null,
    canRun(p) ? h('button', { class: 'btn small primary', onclick: w(() => runFile(p)) }, tr('실행')) : null,
    doc ? h('button', { class: 'btn small primary', onclick: w(() => openExternal(p)) }, tr('열기')) : null,
    isDocFile(p) || canView(p) ? h('button', { class: 'btn small', onclick: w(() => shareOne(p)) }, tr('공유')) : null];
}
function shareOne(p) {
  if (typeof fxShare === 'function' && typeof fx !== 'undefined') { fx.entries = fx.entries || []; fxShare([p]); } else openExternal(p);
}
// "Claude가 만든 파일": documents made by a command in the turn (a script that wrote an .xlsx …).
function madeFilesCard(files) {
  const cwd = String(state.sessionCwd || '').replace(/\/$/, '');
  return h('div', { class: 'made-card' }, h('div', { class: 'made-title' }, '📄 ' + tr('Claude가 만든 파일 {n}개', { n: files.length })),
    ...files.slice(0, 10).map((p) => h('div', { class: 'made-row' },
      // the name opens it like [열기]: an office file in its own app, a page or a picture here
      h('div', { class: 'grow', onclick: () => (canView(p) ? viewFile(p) : openExternal(p)) }, h('div', { class: 'main' }, baseNm(p)), h('div', { class: 'sub' }, p.startsWith(cwd + '/') ? p.slice(cwd.length + 1) : p)),
      ...viewRunButtons(p))),
    files.length > 10 ? h('div', { class: 'sub' }, tr('… 외 {n}개', { n: files.length - 10 })) : null,
    // a filled-in Hangul form: said by the app itself, whatever Claude wrote
    files.some((p) => /\.hwpx?$/i.test(p)) ? h('div', { class: 'sheet-note warn' }, '⚠ ' + tr('한글 문서의 도장·서명 자리는 직접 찍거나 서명하세요. 보내기 전에 [열기]로 한 번 확인하세요.')) : null);
}

// ------------------------------------------------------------------ approval cards in one line

const baseNm = (p) => String(p || '').split('/').pop();
// The usual wrapping Claude adds is taken off first ("cd <dir> && ...", "2>&1", "| tail -3").
// (a cd whose folder has $ or a backtick in it is kept: that runs a command)
const easyUnwrap = (c) => String(c || '').trim()
  .replace(/^cd\s+("[^"$`]*"|'[^']*'|[^\s;&|$`"']+)\s*&&\s*/, '')
  .replace(/\s+2>&1/g, '')
  .replace(/\s*\|\s*(tail|head)(\s+-n)?\s+-?\d+\s*$/, '');
// Several commands in one? Single quotes hide nothing from the shell; double quotes still run
// $( ) and backticks, so only double-quoted text without them is set aside.
const easyCompound = (c) => /;|&|\||\$\(|`|\n|>\s*\S|<\(/.test(easyUnwrap(c).replace(/'[^']*'/g, "''").replace(/"[^"$`]*"/g, '""'));
// The folder a leading "cd <dir> &&" goes to (shown when it is not the work folder).
const easyCdTarget = (c) => { const m = /^\s*cd\s+("([^"$`]*)"|'([^']*)'|([^\s;&|$`"']+))\s*&&/.exec(String(c || '')); return m ? (m[2] || m[3] || m[4] || '') : null; };
function easyPermSummary(p) {
  const i = p.input || {};
  switch (p.toolName) {
    case 'Write': return tr('파일을 저장하려고 합니다: {f}', { f: baseNm(i.file_path) });
    case 'Edit': case 'MultiEdit': return tr('파일의 일부를 고치려고 합니다: {f}', { f: baseNm(i.file_path) });
    case 'NotebookEdit': return tr('노트북을 고치려고 합니다: {f}', { f: baseNm(i.notebook_path) });
    case 'Bash': {
      const c = easyUnwrap(i.command);
      // several commands in one: no short summary that could hide the rest (details open, see chat.js)
      if (easyCompound(c)) return tr('여러 명령을 한꺼번에 실행하려고 합니다. 아래 내용을 확인하세요');
      const cdTo = easyCdTarget(i.command); const work = state.sessionCwd || state.newCwd || '';
      // ~ is the home folder; .. leaves the work folder (shown as written)
      const home = (state.info && state.info.home) || '';
      const abs = /^~(\/|$)/.test(cdTo || '') && home ? home + cdTo.slice(1) : cdTo;
      const outside = cdTo && (/^\.\.(\/|$)/.test(cdTo) || (/^~(\/|$)/.test(cdTo) && !home) || (abs.startsWith('/') && !(work && (abs.replace(/\/$/, '') === work || abs.startsWith(work + '/')))));
      const where = outside ? ' ' + tr('(다른 폴더: {d})', { d: cdTo.startsWith('/') ? fxShort(cdTo) : cdTo }) : '';
      return easyBashSummary(c, i) + where;
    }
    case 'WebFetch': return tr('인터넷 페이지를 읽으려고 합니다: {u}', { u: String(i.url || '').replace(/^https?:\/\//, '').split('/')[0] });
    case 'WebSearch': return tr('인터넷에서 찾아보려고 합니다: {q}', { q: i.query || '' });
    case 'ExitPlanMode': return tr('계획을 세웠습니다. 진행할까요?');
    case 'AskUserQuestion': return tr('물어볼 것이 있습니다');
    default:
      if (/^mcp__/.test(p.toolName)) { const [, srv, op] = p.toolName.split('__'); return tr('{s} 서비스에 요청하려고 합니다 ({o})', { s: srv, o: op }); }
      return tr('{t}을(를) 쓰려고 합니다', { t: toolLabel(p.toolName) });
  }
}

function easyBashSummary(c, i) {
      const pk = /\b(?:pip3?|python3? -m pip)\s+install\s+([^;&|]+)|\bpkg\s+install\s+(?:-y\s+)?([^;&|]+)|\bnpm\s+(?:i|install)\s+([^;&|]+)|\bapt(?:-get)?\s+install\s+(?:-y\s+)?([^;&|]+)/.exec(c);
      if (pk) return tr('필요한 부품을 설치하려고 합니다: {p}', { p: (' ' + (pk[1] || pk[2] || pk[3] || pk[4] || '')).replace(/\s-\S+/g, '').trim().slice(0, 60) });
      const run = /\b(?:python3?|node|bash)\s+(['"]?)([^\s'";&|]+\.(?:py|js|mjs|sh))\1/.exec(c);
      // a program outside the work folder (e.g. downloaded to /tmp) is not one Claude made here
      const cwd = String(state.sessionCwd || '').replace(/\/$/, '');
      if (run && /(^|\/)get-pip\.py$/.test(run[2])) return tr('인터넷에서 받은 "pip(부품 설치 도구) 설치 프로그램"을 실행하려고 합니다. 이 컴퓨터에 바로 설치됩니다. 출처를 모르거나 꼭 필요한지 모르겠으면 거부하세요: {f}', { f: run[2].slice(0, 80) });
      if (run && run[2].startsWith('/') && !(cwd && run[2].startsWith(cwd + '/'))) return tr('작업 폴더 밖의 프로그램을 실행하려고 합니다 (방금 인터넷에서 받은 파일일 수 있습니다). 무엇인지 모르면 거부하세요: {f}', { f: run[2].slice(0, 80) });
      if (run) return tr('만든 프로그램을 시험 실행하려고 합니다: {f}', { f: baseNm(run[2]) });
      // one file by name, no options or wildcards (e.g. a form's content file, after the user said yes)
      const rm1 = /^\s*rm\s+(['"]?)([^\s'"*?;&|<>$`-][^\s'"*?;&|<>$`]*)\1\s*$/.exec(c);
      if (rm1) return tr('파일을 지우려고 합니다: {f} (지우면 되살릴 수 없습니다)', { f: baseNm(rm1[2]) });
      if (/^\s*(mkdir|cp|mv|ls|cat|head|tail|touch|wc)\b/.test(c)) return tr('파일·폴더를 살펴보거나 정리하려고 합니다');
      const d = String(i.description || '');
      return tr('명령을 실행하려고 합니다') + (/[가-힣]/.test(d) ? ': ' + d : '');
}

// ------------------------------------------------------------------ errors in plain Korean

const EASY_ERR = {
  error_max_turns: '단계가 너무 많아 잠시 멈췄습니다. "계속"이라고 보내면 이어서 합니다.',
  error_during_execution: '작업 중에 문제가 생겼습니다. "다시 해 줘"라고 보내 보세요.',
  error_max_budget_usd: '정한 사용 한도에 닿아 멈췄습니다.',
};
// A line for an error: plain words, the original folded under 자세히.
// The auto mode's safety check (a classifier) refused a step: no approval card comes, so the
// user could not say yes. Say what was stopped and offer to decide once: the mode goes to
// "수동" (every step asked, file saves too), Claude is asked to try that step again, and "자동"
// comes back when that turn of that session ends, if the mode is still the one set here.
// Steps from the saved history (or replayed old events) get the notice without the button.
const AUTO_DENIED = /denied by the Claude Code auto mode classifier/i;
const AUTO_WHY = { 'Undermining Oversight': '받은 프로그램을 확인 없이 실행하려 함', 'Data Exfiltration': '자료를 바깥으로 보내려 함', 'Destructive Action': '되돌리기 어려운 삭제·변경', 'Credential Access': '비밀번호·키에 접근하려 함' };
const AUTO_FRESH_MS = 10 * 60 * 1000;
function autoDenied(card, text, ts) {
  if (!AUTO_DENIED.test(text) || card.autoDenied) return;
  card.autoDenied = true;
  const why = (/Reason:\s*\[([^\]]+)\]/.exec(text) || [])[1] || '';
  const i = card.toolInput || {};
  const full = String(i.command || i.file_path || i.url || toolSummary(card.dataset.name, i) || '');
  const raw = full.slice(0, 300);
  const sum = easyOn() ? easyPermSummary({ toolName: card.dataset.name, input: i }) : card.dataset.name + ': ' + raw;
  const reason = AUTO_WHY[why] ? tr(AUTO_WHY[why]) : easyOn() ? tr('위험할 수 있는 작업') : why;
  // not from the saved history, not a replayed event, not older than 10 minutes (bridge clock)
  const now = state.bridgeTs || Date.now();
  const live = !state.histReplay && !state.inReplay && (!ts || now - ts < AUTO_FRESH_MS) && state.status !== 'exited';
  const btn = live ? h('button', { class: 'btn small' }, tr('직접 확인하고 허용하기')) : null;
  if (btn) btn.onclick = () => allowDeniedOnce(btn, raw, sum, full);
  log().append(h('div', { class: 'sys auto-denied' }, '🛡 ' + tr('자동 안전장치가 이 작업을 막았습니다') + (reason ? ' (' + reason + ')' : '') + ': ' + sum + ' ', btn));
  scrollDown();
}
// what a retry is waiting for, per session (kept across a page reload)
const retryKey = (sid) => 'pocketRetry:' + sid;
function retryLoad(sid) { try { return JSON.parse(sessionStorage.getItem(retryKey(sid)) || 'null'); } catch { return null; } }
function retrySave(sid, r) { try { if (r) sessionStorage.setItem(retryKey(sid), JSON.stringify(r)); else sessionStorage.removeItem(retryKey(sid)); } catch { /* private mode */ } }
const RETRY_MS = 30 * 60 * 1000; // a retry record older than this is forgotten (the session died meanwhile)
// the same step? leading "cd …&&"/"cd …;", quotes and spacing aside
const sameStep = (a, b) => { const n = (x) => String(x || '').replace(/^\s*(cd|pushd)\s+\S+\s*(&&|;)\s*/, '').replace(/['"]/g, '').replace(/\s+/g, ' ').trim(); const x = n(a); const y = n(b); return Boolean(x && y) && (x === y || x.includes(y) || y.includes(x)); };
async function allowDeniedOnce(btn, raw, sum, full) {
  if (state.status === 'busy') { toast(tr('Claude가 지금 일하는 중입니다. 끝난 뒤 다시 눌러 주세요')); return; }
  if (!state.sessionId || state.status === 'exited') { toast(tr('세션이 끝났습니다')); return; }
  // easy mode: the plain words; the command itself is on the card that comes
  const what = easyOn() ? sum : raw;
  // easy mode: shorter (its cards keep no folder-wide "always allow" rules, so that case is rare)
  const ask = easyOn()
    ? tr('자동 안전장치가 위험할 수 있다고 본 작업입니다.\n\n{c}\n\nClaude에게 다시 시도하게 하고, 이번에는 승인 카드가 뜹니다. 카드에서 내용을 보고 직접 허용하거나 거부하세요. 모르겠으면 거부해도 괜찮습니다. 거부하면 Claude가 다른 방법을 찾습니다.\n\n계속할까요?', { c: what })
    : tr('자동 안전장치가 위험할 수 있다고 본 작업입니다.\n\n{c}\n\nClaude에게 다시 시도하게 하고, 이번에는 승인 카드가 뜹니다. 카드에서 내용을 보고 직접 허용하거나 거부하세요.\n\n(전에 "계속 허용"으로 정해 둔 작업이면 카드 없이 실행될 수 있습니다. 그러면 작업이 끝난 뒤 알려 드립니다.)\n\n계속할까요?', { c: what });
  if (!confirm(ask)) return;
  btn.disabled = true;
  const sid = state.sessionId;
  const was = state.cur && state.cur.permissionMode;
  const prevDefault = prefs.mode;
  if (was === 'auto') {
    if (await applySetting({ permissionMode: 'manual' }) === false || sid !== state.sessionId) { btn.disabled = false; return; }
    prefs.mode = prevDefault; savePrefs(); // this session only: the default for new sessions stays
    sys(tr('이번 한 번은 "수동" 모드로 바꿔 모든 작업을 묻습니다. 끝나면 "자동"으로 돌려 놓습니다.'));
  }
  if (sid !== state.sessionId) { btn.disabled = false; return; } // switched meanwhile: not sent to another session
  // only the request goes: the draft and any attachments stay for the user's own message
  const inp = $('#input'); const draft = inp.value; const kept = attach.items;
  attach.items = [];
  const msg = tr('방금 자동 안전장치에 막힌 작업을 다시 시도해 줘: {c}\n이번에는 내가 승인 카드에서 직접 결정할게. 다른 작업은 하지 마.', { c: raw });
  inp.value = msg;
  const after = state.bridgeTs || Date.now();
  retrySave(sid, { after, raw: full || raw, restore: was === 'auto' }); // before sending: the turn can end before send() returns
  await send();
  const sent = inp.value !== msg;
  attach.items = kept.concat(attach.items); renderAttach();
  inp.value = draft; autosize();
  if (!sent) { // not sent: everything as it was
    retrySave(sid, null);
    btn.disabled = false;
    if (was === 'auto' && sid === state.sessionId) await applySetting({ permissionMode: 'auto' });
    return;
  }
  btn.textContent = tr('다시 시도를 요청함');
}
// The turn that retried (that session, a result after the request) is over: say if the step ran
// without a card (an "always allow" rule matched), and go back to "자동" unless the user picked
// another mode meanwhile.
async function autoRestore(ts) {
  const sid = state.sessionId;
  const r = sid && retryLoad(sid);
  if (!r || (ts && ts <= r.after)) return; // a replayed result after the request counts too (page reloaded meanwhile)
  retrySave(sid, null);
  if ((state.bridgeTs || Date.now()) - r.after > RETRY_MS) return; // too old: the user's mode now is theirs
  // ran without a card? Only told when it is sure: cards known (not a replay) and ids to match
  const ran = [...state.toolCards.values()].find((c) => Number(c.dataset.start || 0) > r.after && c.toolInput && sameStep(c.toolInput.command || c.toolInput.file_path, r.raw));
  const asked = ran && [...state.permCards.values()].some((p) => p.toolUseId && p.toolUseId === ran.dataset.id);
  if (ran && ran.dataset.id && !asked && !state.inReplay) sys(tr('다시 시도한 작업은 승인 카드 없이 실행됐습니다. 전에 "계속 허용"으로 정해 둔 규칙에 맞았기 때문입니다.'));
  if (!r.restore || (state.cur && state.cur.permissionMode) !== 'manual') return;
  if (await applySetting({ permissionMode: 'auto' }) !== false) sys(tr('그 작업이 끝나 다시 "자동" 모드로 돌려 놓았습니다.'));
}

function easyErrorLine(plain, raw) {
  return h('div', { class: 'sys err' }, plain, raw ? h('details', { class: 'easy-raw' }, h('summary', null, tr('자세히')), h('pre', null, raw)) : null);
}

document.addEventListener('DOMContentLoaded', () => { renderEasyStart(); renderEasyRow(); });
if (document.readyState !== 'loading') { renderEasyStart(); renderEasyRow(); }
// 📎 파일 넣기: phone files into the folder Claude works in.
const addFileBtn = $('#chip-addfile');
if (addFileBtn) addFileBtn.onclick = () => {
  const dir = state.sessionCwd || state.newCwd || (state.info && state.info.defaultCwd);
  if (!dir) return;
  state.filesPath = dir;
  toast(tr('고른 파일을 이 폴더에 넣습니다: {d}', { d: fxShort(dir) }));
  $('#upload').click();
};
const easyRowBtn = $('#btn-easy');
// the menu row: which of the three the app is set for
if (easyRowBtn) easyRowBtn.onclick = () => {
  const cur = officeOn() ? 'office' : easyOn() ? 'make' : 'dev';
  const opt = (k, label, sub, fn) => h('button', { class: 'opt-row' + (cur === k ? ' sel' : ''), onclick: () => { closeSheet(); if (cur !== k) { fn(); toast(tr('{m}에 맞췄습니다', { m: tr(label) })); } } },
    h('span', { class: 'check' }, cur === k ? '✓' : ''), h('div', { class: 'grow' }, h('div', { class: 'main' }, tr(label)), h('div', { class: 'sub' }, tr(sub))));
  fx.view = () => [h('div', { class: 'sheet-title' }, tr('쓰는 목적')),
    opt('office', '받은 문서·엑셀 처리하기', '받은 문서 요약, 답신, 엑셀, PDF. 쉬운 화면에 연결된 서비스(메일·Jira 등)는 보입니다.', () => setEasy(true, true)),
    opt('make', '나만의 도구 만들어 보기', '작은 프로그램을 Claude와 만들기. 쉬운 화면과 예시 카드', () => setEasy(true)),
    opt('dev', '개발', '모든 메뉴와 개발 도구', () => setEasy(false)),
    h('div', { class: 'sheet-btns' }, h('button', { class: 'btn', onclick: () => closeSheet() }, tr('닫기')))];
  openSheet('fx');
};
