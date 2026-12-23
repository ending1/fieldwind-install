// pocket-bridge: Update Claude Code itself (the CLI) from the app's update menu.
'use strict';

// The install repo's bridge.json names the version (install.sh's pinned one, tested with this
// bridge); the program comes from Anthropic's release server, as in install.sh. It runs in the
// background: the app asks for the state. The version in use is switched only after the new one
// has started here, so a failure or a cancel at any point leaves it as it was.
// The linux-arm64 binary goes beside the others in ~/.local/share/pocket-claude/versions, picked
// by the file `current` (lib/claude.sh). A cut download goes on where it stopped, also after a
// bridge restart, and shares its file name with install.sh's; it is removed only after the switch.
// Conversations already running keep the program they started with.
// Native mode only: in Ubuntu mode npm replaces the program in place, and a bridge killed in the
// middle (Android does that) would leave none. There the install command updates it.

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const {
  CONFIG, HttpError, NATIVE, TERMUX_PREFIX, log
} = require('./core');
const Native = require('./native');
const { tr } = require('./i18n');

const RELEASES = /^http:\/\/127\.0\.0\.1:\d+$/.test(process.env.POCKET_CLAUDE_RELEASES || '') // tests
  ? process.env.POCKET_CLAUDE_RELEASES : 'https://downloads.claude.ai/claude-code-releases';
const VERSION_RE = /^\d{1,4}\.\d{1,4}\.\d{1,6}$/;
const STALL_MS = Number(process.env.POCKET_CLI_STALL_MS) || 45000; // no data for this long: connect again
const TRIES = 8; // connections in a row that brought nothing new
const MB = 1048576;

// idle | download | verify | install | check | done | failed | cancelled
let job = { state: 'idle' };
let abort = null;
const running = () => ['download', 'verify', 'install', 'check'].includes(job.state);
const status = () => ({ ...job });
const set = (o) => { job = { ...job, ...o }; };
class Cancelled extends Error {}
const live = () => { if (abort && abort.signal.aborted) throw new Cancelled(); };

const currentVersion = () => Native.runtimeStatus().current;

// The manifest's "claude" entry, or null when this bridge or the repo has nothing to offer.
function offered(m) {
  const c = m && m.claude;
  if (!NATIVE || !c || typeof c !== 'object' || !VERSION_RE.test(String(c.version))) return null;
  return { version: c.version, mb: Number(c.mb) > 0 ? Math.round(Number(c.mb)) : null };
}

function run(cmd, args, { env, timeout = 60000, cwd } = {}) {
  return new Promise((resolve) => execFile(cmd, args, { env: env || process.env, timeout, cwd, maxBuffer: 8 * MB, signal: abort ? abort.signal : undefined },
    (err, out, se) => resolve({ ok: !err, out: String(out || ''), err: String(se || (err && err.message) || '').trim() })));
}

// ---------------------------------------------------------------- download

async function sha256(file) {
  const h = crypto.createHash('sha256');
  for await (const c of fs.createReadStream(file, { highWaterMark: MB })) { live(); h.update(c); }
  return h.digest('hex');
}

async function releaseInfo(version) {
  let r;
  try { r = await fetch(`${RELEASES}/${version}/manifest.json`, { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(30000)]) }); } catch (e) {
    live();
    throw new HttpError(502, tr('Claude 내려받기 서버에 연결하지 못했습니다. 인터넷 연결을 확인하세요.') + ` (${(e.cause && e.cause.code) || e.name})`);
  }
  const p = r.ok ? ((await r.json().catch(() => null)) || {}).platforms : null;
  const x = p && p['linux-arm64'];
  if (!x || !/^[0-9a-f]{64}$/.test(String(x.checksum)) || !(Number(x.size) > 0)) throw new HttpError(502, tr('Claude {v}의 내려받기 정보를 읽지 못했습니다', { v: version }) + ` (HTTP ${r.status})`);
  return { sha: x.checksum, size: Number(x.size) };
}

// Into `file`, going on from what is there. The server's range answer decides: 206 continues,
// 200 is the whole file again.
async function download(url, file, size) {
  let idle = 0;
  for (;;) {
    live();
    let have = (await fsp.stat(file).catch(() => ({ size: 0 }))).size;
    if (have > size) { await fsp.rm(file, { force: true }); have = 0; }
    set({ done: have, total: size });
    if (have === size) return;
    const started = have;
    const stall = new AbortController();
    let timer = null;
    const beat = () => { clearTimeout(timer); timer = setTimeout(() => stall.abort(), STALL_MS); };
    let fh = null; let why = '';
    try {
      beat();
      const r = await fetch(url, { signal: AbortSignal.any([abort.signal, stall.signal]), headers: have ? { Range: `bytes=${have}-` } : {} });
      const at = r.status === 206 ? Number((/^bytes (\d+)-/.exec(r.headers.get('content-range') || '') || [])[1]) : 0;
      if (r.status === 416 || (r.status === 206 && at !== have)) { await fsp.rm(file, { force: true }); throw new Error('range'); }
      if (r.status !== 200 && r.status !== 206) { const e = new Error('HTTP ' + r.status); e.final = r.status >= 400 && r.status < 500 && r.status !== 408 && r.status !== 429; throw e; }
      if (r.status === 200) have = 0;
      fh = await fsp.open(file, have ? 'a' : 'w', 0o600);
      for await (const chunk of r.body) {
        live(); beat();
        if (have + chunk.length > size) throw new Error('more than announced');
        let off = 0; // a write may take only part of the piece
        while (off < chunk.length) off += (await fh.write(chunk, off, chunk.length - off)).bytesWritten;
        have += chunk.length; set({ done: have });
      }
    } catch (e) {
      live();
      if (e.code === 'ENOSPC') throw new HttpError(507, tr('저장 공간이 부족합니다.'));
      if (e.final) throw new HttpError(502, tr('Claude를 내려받지 못했습니다') + ` (${e.message})`);
      why = (e.cause && e.cause.code) || e.message || e.name;
    } finally { clearTimeout(timer); if (fh) await fh.close().catch(() => {}); }
    if (have === size) return;
    idle = have > started ? 0 : idle + 1;
    if (idle >= TRIES) throw new HttpError(502, tr('연결이 계속 끊깁니다. 다시 누르면 받던 곳부터 이어집니다.') + (why ? ` (${why})` : ''));
    await new Promise((r) => setTimeout(r, Math.min(1000 * 2 ** idle, STALL_MS / 3)));
  }
}

// ---------------------------------------------------------------- start check

// --version, then the CLI's own start-up with an empty home (no login, no model).
async function starts(version, env) {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'pocket-claude-check-'));
  try {
    const v = await run(CONFIG.claudeBin, ['--version'], { env, timeout: 90000 }); live();
    if (!v.ok || !v.out.startsWith(version + ' ')) return { ok: false, why: v.err || v.out.trim() || 'no answer' };
    const e2 = { ...env, HOME: home }; delete e2.CLAUDE_CONFIG_DIR;
    const i = await run(CONFIG.claudeBin, ['--setting-sources', 'user', '--init-only'], { env: e2, timeout: 90000, cwd: home }); live();
    return i.ok ? { ok: true } : { ok: false, why: i.err || 'init' };
  } finally { await fsp.rm(home, { recursive: true, force: true }).catch(() => {}); }
}
const doesNotStart = (version, why) => new HttpError(500, tr('Claude {v} 버전이 이 휴대폰에서 시작하지 않아 바꾸지 않았습니다. 쓰던 버전 그대로입니다.', { v: version }) + ' (' + String(why).split('\n')[0].slice(0, 160) + ')');

// ---------------------------------------------------------------- install

// Claude programs some process still runs (a long conversation on an older version).
async function inUse(dir) {
  const used = new Set();
  for (const pid of await fsp.readdir('/proc').catch(() => [])) {
    if (!/^\d+$/.test(pid)) continue;
    const exe = await fsp.readlink(`/proc/${pid}/exe`).catch(() => '');
    const cmd = await fsp.readFile(`/proc/${pid}/cmdline`, 'utf8').catch(() => '');
    for (const s of [exe, ...cmd.split('\0')]) if (s.startsWith(dir + '/')) used.add(s.slice(dir.length + 1).split(/[/ ]/)[0]);
  }
  return used;
}

async function install(version) {
  const home = Native.CLAUDE_HOME; const dir = path.join(home, 'versions');
  const target = path.join(dir, version); const part = path.join(dir, `.${version}.download`); const work = path.join(dir, `.${version}.new`);
  const ld = path.join(TERMUX_PREFIX, 'glibc', 'lib', 'ld-linux-aarch64.so.1'); const patchelf = path.join(TERMUX_PREFIX, 'glibc', 'bin', 'patchelf');
  const st = Native.runtimeStatus();
  if (!st.launcher || !st.glibc || !fs.existsSync(patchelf)) throw new HttpError(409, tr('Claude 실행에 필요한 파일이 없습니다. Termux에서 설치 명령을 다시 실행하세요.'));
  const prev = st.current;
  await fsp.mkdir(dir, { recursive: true });
  await fsp.rm(work, { force: true });
  if (!fs.existsSync(target)) {
    const { sha, size } = await releaseInfo(version);
    const have = (await fsp.stat(part).catch(() => ({ size: 0 }))).size;
    const fs1 = await fsp.statfs(dir).catch(() => null);
    const free = fs1 ? fs1.bavail * fs1.bsize : null;
    // patchelf writes the file anew (its own copy), plus some room for the phone
    const need = Math.max(size - have, 0) + size + 200 * MB;
    if (free !== null && free < need) throw new HttpError(507, tr('저장 공간이 부족합니다.') + ' ' + tr('{need} MB가 필요한데 {free} MB 남았습니다.', { need: Math.ceil(need / MB), free: Math.floor(free / MB) }));
    await download(`${RELEASES}/${version}/linux-arm64/claude`, part, size);
    set({ state: 'verify' });
    if (await sha256(part) !== sha) { await fsp.rm(part, { force: true }); throw new HttpError(502, tr('내려받은 파일이 공식 파일과 달라 지웠습니다. 다시 시도하세요.')); }
    set({ state: 'install' });
    // a copy is changed: the download stays whole until the switch (a stop here, or a failed
    // check, must not cost another 350 MB)
    await fsp.copyFile(part, work); live();
    const p = await run(patchelf, ['--set-interpreter', ld, work], { env: { ...process.env, LD_PRELOAD: '', TERMUX_EXEC__SYSTEM_LINKER_EXEC__MODE: 'disable' }, timeout: 180000 });
    if (!p.ok) { await fsp.rm(work, { force: true }); live(); throw new HttpError(500, tr('Claude 실행 파일을 준비하지 못했습니다') + ': ' + p.err.slice(0, 200)); }
    await fsp.chmod(work, 0o755);
    await fsp.rename(work, target);
  }
  set({ state: 'check' });
  // lib/claude.sh runs this version once without making it the current one (and finds it though
  // the check has a home of its own)
  const c = await starts(version, { ...process.env, POCKET_CLAUDE_VERSION: version, POCKET_CLAUDE_HOME: home });
  if (!c.ok) { await fsp.rm(target, { force: true }); throw doesNotStart(version, c.why); }
  live();
  const tmp = path.join(home, 'current.tmp.' + process.pid);
  await fsp.writeFile(tmp, version + '\n');
  await fsp.rename(tmp, path.join(home, 'current')); // the switch
  set({ canCancel: false });
  await fsp.rm(part, { force: true });
  // The one before stays, to go back to (lib/claude.sh does when the new one stops starting).
  const keep = await inUse(dir); keep.add(version); if (prev) keep.add(prev);
  for (const f of await fsp.readdir(dir)) {
    const v = f.replace(/^\./, '').replace(/\.(download|new)$/, '');
    if (VERSION_RE.test(v) && !keep.has(v)) await fsp.rm(path.join(dir, f), { force: true }).catch(() => {});
  }
}

// ---------------------------------------------------------------- the model list

// The list comes from a starting CLI (initialize; no message, no model). Its first start after an
// update still answers from what the old version had stored and fetches the new list meanwhile, so:
// once with a few seconds to do that, then once more.
function askModels(stayMs) {
  return new Promise((resolve) => {
    let models = null; let buf = ''; let ended = false; let p;
    const end = () => { if (ended) return; ended = true; clearTimeout(t); try { p.kill(); } catch { /* gone */ } resolve(models); };
    const t = setTimeout(end, 40000);
    try { p = spawn(CONFIG.claudeBin, ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'], { cwd: os.homedir(), env: { ...process.env, DISABLE_AUTOUPDATER: '1' }, stdio: ['pipe', 'pipe', 'ignore'] }); } catch { end(); return; }
    p.on('error', end); p.on('exit', end); p.stdin.on('error', () => {});
    p.stdout.on('data', (d) => {
      buf += d; let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        let j; try { j = JSON.parse(line); } catch { continue; }
        if (j.type !== 'control_response') continue;
        const r = (j.response && j.response.response) || {};
        if (Array.isArray(r.models) && r.models.length) models = r.models;
        setTimeout(end, stayMs);
      }
    });
    p.stdin.write(JSON.stringify({ type: 'control_request', request_id: 'models', request: { subtype: 'initialize' } }) + '\n');
  });
}
async function refreshModels() {
  await askModels(Number(process.env.POCKET_CLI_STAY_MS) || 8000);
  const m = await askModels(0);
  if (m) require('./models').saveModels(m);
}

// ---------------------------------------------------------------- start / cancel

function start(offer) {
  if (running()) return status();
  const from = currentVersion();
  abort = new AbortController();
  job = { state: 'download', from, to: offer.version, done: 0, total: (offer.mb || 0) * MB, canCancel: true, error: null };
  log('cli update:', from, '->', offer.version);
  (async () => {
    try {
      await install(offer.version);
      await require('../server').readClaudeVersion().catch(() => {});
      log('cli update: now', offer.version);
      abort = null; // from here on there is nothing to cancel
      await refreshModels().catch((e) => log('cli update: model list', e.message));
      set({ state: 'done' });
    } catch (e) {
      if (e instanceof Cancelled || (abort && abort.signal.aborted)) { set({ state: 'cancelled' }); log('cli update: cancelled'); }
      else { set({ state: 'failed', error: e.message }); log('cli update failed:', e.message); }
    } finally { abort = null; }
  })();
  return status();
}
// What was downloaded stays, to go on from next time.
function cancel() { if (running() && job.canCancel && abort) abort.abort(); return status(); }

module.exports.cancel = cancel;
module.exports.currentVersion = currentVersion;
module.exports.offered = offered;
module.exports.running = running;
module.exports.start = start;
module.exports.status = status;
