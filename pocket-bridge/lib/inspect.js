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

function binDir() {
  if (process.env.POCKET_INSPECT_BIN) return process.env.POCKET_INSPECT_BIN; // tests
  return NATIVE ? path.join(TERMUX_PREFIX, 'bin') : '/usr/local/bin';
}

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
// ---- main (fw-doc <file.hwp|file.hwpx>)
(async () => {
  const f = process.argv[2];
  if (!f || f === '-h' || f === '--help') { console.error('usage: fw-doc <file.hwp|file.hwpx>   (prints the document text: paragraphs, tables as rows with " | ")'); process.exit(2); }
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

const DOC_NOTE = '한글 문서(.hwp, .hwpx)는 직접 읽을 수 없으니 fw-doc <파일> 명령으로 글자를 꺼내 읽으세요(문단, 표는 칸을 " | "로 이은 줄). 문서보안(DRM)이 걸린 파일은 읽을 수 없다고 알려 주세요.';

module.exports = { STATE_FILE, INSPECT_NOTE, DOC_NOTE, handle, installCli, installDocCli, DOC_MAIN, state, set, clear };
