// 앱 검사 허용 (app inspection without ADB): the app opens a pass-through to its own
// WebView DevTools on 127.0.0.1:<port>, reachable only under /<key>/. The page hands
// port, key and end time to the bridge, which keeps them in a file that only Termux
// (and Claude in it) can read, and installs the fw-inspect command that uses them.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { HttpError, NATIVE, TERMUX_PREFIX, log } = require('./core');

const STATE_FILE = process.env.POCKET_INSPECT_FILE || path.join(os.tmpdir(), 'fieldwind-inspect.json');
const CLI_MARK = 'FieldWind fw-inspect';

// Where fw-inspect and fw-doc go: Termux's bin, else /usr/local/bin, else (the bridge runs as a
// user who cannot write there: Ubuntu as uid 1000, WSL) ~/.local/bin, which Claude's PATH gets.
let BIN = null;
function binDir() {
  if (process.env.POCKET_INSPECT_BIN) return process.env.POCKET_INSPECT_BIN; // tests
  if (BIN) return BIN;
  if (NATIVE) return (BIN = path.join(TERMUX_PREFIX, 'bin'));
  try { fs.accessSync('/usr/local/bin', fs.constants.W_OK); return (BIN = '/usr/local/bin'); } catch { /* not ours */ }
  BIN = path.join(require('os').homedir(), '.local', 'bin');
  try { fs.mkdirSync(BIN, { recursive: true }); } catch { /* reported when writing */ }
  return BIN;
}
// PATH for Claude's process, with that folder in it.
function pathWithTools(p = process.env.PATH || '') { const d = binDir(); return p.split(':').includes(d) ? p : d + (p ? ':' + p : ''); }

function read() {
  try {
    const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    return s && s.until > Date.now() ? s : null;
  } catch { return null; }
}

// The page's report: { port, key, until } to turn on, or nothing to turn off.
function set(b) {
  const port = Number(b && b.port), until = Number(b && b.until), key = String((b && b.key) || '');
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new HttpError(400, 'bad port');
  if (!/^[0-9a-f]{32,128}$/.test(key)) throw new HttpError(400, 'bad key');
  if (!(until > Date.now())) throw new HttpError(400, 'bad until');
  const tmp = `${STATE_FILE}.tmp-${process.pid}`;
  // Readable by Claude also when it runs as another user (proot uid 1000); other Android
  // apps cannot see Termux's files at all.
  fs.writeFileSync(tmp, JSON.stringify({ port, key, until }), { mode: 0o644 });
  fs.chmodSync(tmp, 0o644);
  fs.renameSync(tmp, STATE_FILE);
  return state();
}

function clear() {
  try { fs.unlinkSync(STATE_FILE); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  return state();
}

function state() {
  const s = read();
  return s ? { on: true, until: s.until, port: s.port } : { on: false };
}

// fw-inspect: lib/inspect-cli.js with the state file's path written in, so it works the
// same for every user and needs nothing from the bridge's folder. A file of the same name
// that this did not write is left alone.
function installCli() {
  const dest = path.join(binDir(), 'fw-inspect');
  try {
    const src = fs.readFileSync(path.join(__dirname, 'inspect-cli.js'), 'utf8').replace(/\r\n/g, '\n');
    // A shell line that is also JavaScript: the node on PATH (or the bridge's) runs the rest.
    const sh = NATIVE ? path.join(TERMUX_PREFIX, 'bin', 'sh') : '/bin/sh'; // Termux has no /bin/sh
    const want = `#!${sh}\n':' //; exec "$(command -v node || echo ${process.execPath})" "$0" "$@"\n`
      + `// ${CLI_MARK} (written by the bridge; changes are overwritten)\n`
      + src.replace("'__STATE_FILE__'", JSON.stringify(STATE_FILE));
    let have = null;
    try { have = fs.readFileSync(dest, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (have === want) return;
    if (have != null && !have.includes(CLI_MARK)) { log('fw-inspect: ' + dest + ' is not ours; left alone'); return; }
    const tmp = `${dest}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, want, { mode: 0o755 });
    fs.chmodSync(tmp, 0o755);
    fs.renameSync(tmp, dest);
    log('fw-inspect installed in', dest);
  } catch (e) { log('fw-inspect not installed:', e.message); }
}

// fw-doc: Claude reads HWP/HWPX itself (`fw-doc 공문.hwp` prints the text). lib/hwptext.js with
// a small main appended; same rules as fw-inspect (a file of the name not written here is left).
const DOC_MARK = 'fieldwind fw-doc';
const DOC_MAIN = `
// ---- main (fw-doc <file.hwp|file.hwpx>, fw-doc fill <form> <copy> <what.json|->)
const USAGE = 'usage: fw-doc <file.hwp|file.hwpx>   prints the document text (paragraphs; tables as rows, cells joined with " | ")\\n' +
  '       fw-doc fill <form.hwp|hwpx> <copy (same type, new name)> <what.json | -> [--force]   writes a filled-in copy of a form (the form is never changed;\\n' +
  '         an existing copy is replaced only with --force)\\n' +
  '         what.json: {"cells": {"성명": "홍길동"}, "below": {"비고": "..."}, "replace": {"○○○": "홍길동"}}\\n' +
  '           cells: the cell right of the cell that reads the label; below: the cell under it;\\n' +
  '           replace: text in paragraphs (every place); spaces after a blank are taken out as the value needs.\\n' +
  '           A cell value of several lines (\\\\n) becomes one paragraph per line.\\n' +
  '         exit 0: all filled; 3: some not found (listed; the copy is written if anything was filled)';
async function fillMain(args) {
  const fs = require('fs'); const path = require('path');
  const force = args.includes('--force');
  const [src, dest, what] = args.filter((x) => x !== '--force');
  if (!src || !dest || !what) { console.error(USAGE); process.exit(2); }
  if (path.extname(src).toLowerCase() !== path.extname(dest).toLowerCase()) { console.error('fw-doc: the copy must be of the same type as the form (' + (path.extname(src) || 'no extension') + ')'); process.exit(2); }
  // the form is never written: the same file by another spelling (case on phone storage or
  // Windows, a link) is found by device and inode; a copy that already exists needs --force
  let sst;
  try { sst = fs.statSync(src); } catch (e) { console.error('fw-doc: ' + src + ': ' + e.message); process.exit(1); }
  let dst = null;
  try { dst = fs.statSync(dest); } catch (e) { if (e.code !== 'ENOENT') { console.error('fw-doc: ' + dest + ': ' + e.message); process.exit(1); } }
  const sameName = (() => { try { return fs.realpathSync(src).toLowerCase() === path.join(fs.realpathSync(path.dirname(dest)), path.basename(dest)).toLowerCase(); } catch { return path.resolve(src) === path.resolve(dest); } })();
  if (sameName || (dst && dst.dev === sst.dev && dst.ino === sst.ino)) { console.error('fw-doc: the copy must be another file: the form is never changed'); process.exit(2); }
  if (dst && !force) { console.error('fw-doc: ' + dest + ' already exists and may be another document of the user: write the copy under another name. Replace it (--force) only when the user said so; the form itself is never replaced'); process.exit(2); }
  let spec;
  try { spec = JSON.parse(what === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(what, 'utf8')); } catch (e) { console.error('fw-doc: ' + what + ': ' + e.message); process.exit(1); }
  let buf;
  try { if (sst.size > 50 * 1024 * 1024) throw new Error('over 50 MB'); buf = fs.readFileSync(src); } catch (e) { console.error('fw-doc: ' + src + ': ' + e.message); process.exit(1); }
  let r;
  try { r = await fillHwpx(buf, spec); } catch (e) { console.error('fw-doc: ' + String(e.message || e)); process.exit(1); }
  for (const [k, list] of Object.entries(r.report.cells)) for (const x of list) console.log(x.error ? '  ! ' + k + ': ' + x.error : '  ' + k + ': ' + (x.was ? '"' + x.was + '" -> ' : '') + '"' + x.now.replace(/\\n/g, ' / ') + '"');
  for (const [k, n] of Object.entries(r.report.replaced)) console.log('  replace "' + k + '": ' + n + ' place(s)' + (r.report.spaces && r.report.spaces[k] ? ' (' + r.report.spaces[k] + ' space(s) after it taken out, so the rest of the line stays put)' : ''));
  if (r.buf) {
    const tmp = path.join(path.dirname(dest), '.' + path.basename(dest) + '.tmp-' + process.pid);
    try { fs.writeFileSync(tmp, r.buf, { flag: 'wx' }); fs.renameSync(tmp, dest); }
    catch (e) { try { fs.unlinkSync(tmp); } catch { /* not made */ } console.error('fw-doc: ' + dest + ': ' + e.message); process.exit(1); }
    console.log('written: ' + dest);
    console.log('다음 할 일: fw-doc으로 사본을 다시 읽어 확인하고, 무엇을 어디에 넣었는지와 못 찾은 칸을 표로 알려 주세요.');
    console.log('  도장·서명 자리는 사용자가 직접 해야 한다고 분명히 말하고, 한컴 앱에서 한 번 열어 보라고 하세요');
    console.log('  (폰에 한컴 앱이 없으면 파일 카드의 [공유]로 다른 기기에 보내거나, Play 스토어의 무료 "한컴오피스 Viewer").');
    if (what !== '-') console.log('  채울 내용 파일(' + path.basename(what) + ')에는 이름·연락처 같은 값이 들어 있습니다. 보고 끝에 "채울 내용을 적어 둔 ' + path.basename(what) + ' 파일(개인정보)을 지울까요? 지우면 되살릴 수 없습니다(양식 사본은 그대로 둡니다). 좋다고 하시면 “파일을 지우려고 합니다” 확인이 뜰 수 있습니다."라고 쉬운 말로 묻고, 좋다고 하면 그 파일 하나만 옵션 없이 rm ' + path.basename(what) + ' 로 직접 지운 뒤 지웠다고 짧게 알려 주세요(사용자에게 지우라고 떠넘기지 마세요. 다음에는 사본과 같은 폴더에 만드세요).');
  }
  else console.log('nothing filled: no copy written');
  if (r.report.missing.length) {
    console.log('not found: ' + r.report.missing.join(', '));
    // a label that is in a paragraph, not in a table cell: say how to fill it
    try {
      const key = (x) => String(x).replace(/[\\s:：]+/g, '');
      const text = key((await textOf(buf)).lines.filter((l) => !l.includes(' | ')).join('\\n'));
      for (const [mode, map] of [['cells', spec.cells], ['below', spec.below]]) for (const k of Object.keys(map || {})) {
        if (r.report.cells[(mode === 'cells' ? 'right:' : 'below:') + k] || !key(k) || !text.includes(key(k))) continue;
        console.log('hint: "' + k + '" is in a paragraph, not a table cell: use "replace" with the label as written (spaces included), and take as many spaces out after it as the value needs so the rest of the line does not move');
      }
    } catch { /* only a hint */ }
    process.exit(3);
  }
}
(async () => {
  if (process.argv[2] === 'fill') { if (/^(-h|--help)$/.test(process.argv[3] || '')) { console.log(USAGE); return; } return fillMain(process.argv.slice(3)); }
  const f = process.argv[2];
  if (f === '-h' || f === '--help' || f === 'help') { console.log(USAGE); return; } // asked: not a failure
  if (!f) { console.error(USAGE); process.exit(2); }
  let buf;
  try { const st = require('fs').statSync(f); if (st.size > 50 * 1024 * 1024) throw new Error('over 50 MB'); buf = require('fs').readFileSync(f); } catch (e) { console.error('fw-doc: ' + f + ': ' + e.message); process.exit(1); }
  try { const r = await textOf(buf); process.stdout.write(tidy(r.lines).join('\\n') + '\\n'); if (r.truncated) console.error('fw-doc: (text cut at the size limit)'); }
  catch (e) { console.error('fw-doc: ' + String(e.message || e)); process.exit(1); }
})();
`;
function installDocCli() {
  const dest = path.join(binDir(), 'fw-doc');
  try {
    const src = fs.readFileSync(path.join(__dirname, 'hwptext.js'), 'utf8').replace(/\r\n/g, '\n');
    const sh = NATIVE ? path.join(TERMUX_PREFIX, 'bin', 'sh') : '/bin/sh';
    const want = `#!${sh}\n':' //; exec "$(command -v node || echo ${process.execPath})" "$0" "$@"\n// ${DOC_MARK} (written by the bridge; changes are overwritten)\n` + src + DOC_MAIN;
    let have = null;
    try { have = fs.readFileSync(dest, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (have === want) return;
    if (have != null && !have.includes(DOC_MARK)) { log('fw-doc: ' + dest + ' is not ours; left alone'); return; }
    const tmp = `${dest}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, want, { mode: 0o755 }); fs.chmodSync(tmp, 0o755); fs.renameSync(tmp, dest);
    log('fw-doc installed in', dest);
  } catch (e) { log('fw-doc not installed:', e.message); }
}

async function handle(method, readJson) {
  if (method === 'GET') return state();
  if (method === 'POST') return set(await readJson());
  if (method === 'DELETE') return clear();
  throw new HttpError(405, 'method not allowed');
}

// For Claude's system prompt.
const INSPECT_NOTE = 'FieldWind 앱 화면(사용자가 이 대화를 보고 있는 휴대폰 앱)을 직접 봐야 하면 fw-inspect 명령을 쓰세요: fw-inspect shot(스크린샷), text, eval, click, type, key, scroll, wait. 웹 페이지(이 폰의 개발 서버 등)는 fw-inspect open <url> (PC 화면은 --pc)로 앱 안 브라우저에 열어 같은 명령으로 확인합니다. 사용법은 fw-inspect help. 사용자가 앱의 설정과 도구 > 앱 검사 허용을 켜야 동작하니, 꺼져 있다고 나오면 켜 달라고 부탁하세요. 앱의 승인 요청 카드(허용·거부 버튼)는 절대 누르지 마세요.';

const DOC_NOTE = '한글 문서(.hwp, .hwpx)는 직접 읽을 수 없으니 fw-doc <파일> 명령으로 글자를 꺼내 읽으세요(표는 칸을 " | "로 이은 줄). 한글 양식은 fw-doc fill <양식> <양식이름_작성.같은확장자> <내용.json> 으로 채우세요(서식 그대로, 원본은 그대로; 사용법은 fw-doc --help, 채운 뒤 할 일은 fw-doc fill이 알려 줍니다). 문서보안(DRM)이 걸린 파일은 읽을 수 없다고 알려 주세요.';

module.exports = { binDir, pathWithTools, STATE_FILE, INSPECT_NOTE, DOC_NOTE, handle, installCli, installDocCli, DOC_MAIN, state, set, clear };
