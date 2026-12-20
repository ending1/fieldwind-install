// pocket-bridge: Settings, who Claude runs as, the auth token, root folders and HTTP helpers.
'use strict';

const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const CONFIG = {
  host: process.env.POCKET_HOST || '127.0.0.1',
  port: Number(process.env.POCKET_PORT) || 8765,
  // Home is /root inside proot on the phone; in a WSL dev setup it is the user's home.
  roots: (process.env.POCKET_ROOTS || os.homedir() + ':/sdcard').split(':').filter(Boolean),
  defaultCwd: process.env.POCKET_CWD || os.homedir(),
  claudeBin: process.env.POCKET_CLAUDE || 'claude',
  permissionMode: process.env.POCKET_PERMISSION_MODE || 'manual',
  idleMinutes: Number(process.env.POCKET_IDLE_MIN) || 30,
  stateDir: process.env.POCKET_STATE_DIR || path.join(os.homedir(), '.pocket-bridge'),
  maxReadBytes: 2 * 1024 * 1024,
  maxJsonBytes: 4 * 1024 * 1024,
  maxMessageBytes: 32 * 1024 * 1024, // a message with photos (base64)
  maxUploadBytes: 25 * 1024 * 1024,
  // Shared files and chat attachments land here (the Android app uses /root/pocket-inbox).
  inbox: process.env.POCKET_INBOX || path.join(os.homedir(), 'pocket-inbox'),
  maxEvents: Number(process.env.POCKET_MAX_EVENTS) || 3000, // (a test makes it small)
  maxEventBytes: 8 * 1024 * 1024, // replay buffer per session
  maxClientBacklog: 4 * 1024 * 1024, // drop an SSE client that falls this far behind
  maxLiveSessions: Number(process.env.POCKET_MAX_SESSIONS) || 4,
  // Sessions open when the bridge stopped are resumed when it starts again (POCKET_RESTORE=0: off).
  restore: process.env.POCKET_RESTORE !== '0',
  // On the phone the bridge runs as root inside proot. Claude itself runs as the normal user
  // (uid 1000) unless a session asks for root (POCKET_RUN_AS=root makes root the default).
  runAs: process.env.POCKET_RUN_AS === 'root' ? 'root' : 'user',
};

// ---------------------------------------------------------------- who Claude runs as
//
// Claude refuses its "skip all permission checks" mode as root (process.getuid() === 0). In
// proot every file shows as owned by whoever asks, so the normal user still reads and writes
// everything (git, ssh keys, /root) and only root-only programs (dpkg, apt) refuse. proot also
// keeps a process from becoming root again. So this changes Claude's checks, not file access:
// Android's app sandbox stays the real boundary. Checked on the emulator 2026-12-06.
function inProot() {
  if (process.env.POCKET_IN_PROOT === '1') return true;
  try {
    const tp = Number((/TracerPid:\s*(\d+)/.exec(fs.readFileSync('/proc/self/status', 'utf8')) || [])[1]);
    if (!tp) return false;
    let comm = ''; let exe = '';
    try { comm = fs.readFileSync(`/proc/${tp}/comm`, 'utf8').trim(); } catch { /* hidden */ }
    try { exe = fs.readlinkSync(`/proc/${tp}/exe`); } catch { /* hidden */ }
    // Termux runs proot through Android's linker.
    return /^(proot|linker64|linker)$/.test(comm) || /(\/proot|\/linker64)$/.test(exe);
  } catch { return false; }
}
const CLAUDE_USER = (() => {
  if (typeof process.getuid !== 'function' || process.getuid() !== 0 || !inProot()) return null;
  const uid = Number(process.env.POCKET_CLAUDE_UID) || 1000;
  try {
    const line = fs.readFileSync('/etc/passwd', 'utf8').split('\n').find((l) => l.split(':')[2] === String(uid));
    if (!line) return null; // no such account: keep root rather than run without a name
    const f = line.split(':');
    return { uid, gid: Number(f[3]) || uid, name: f[0] };
  } catch { return null; }
})();
const BRIDGE_IS_ROOT = typeof process.getuid === 'function' && process.getuid() === 0;

// ---------------------------------------------------------------- where the bridge runs
// ubuntu: inside proot Ubuntu (the default until 0.39; optional from 0.40, POCKET_MODE=ubuntu).
// native: straight in Termux, no proot (bridge 0.31; install.sh "기본 모드" from 0.40). Claude Code
// (Linux, glibc) is started there through Termux's glibc and a small launcher; see install.sh.
// pocket-bridge sets POCKET_MODE; without it, a Termux home outside proot means native.
const TERMUX_PREFIX = process.env.POCKET_TERMUX_PREFIX // tests
  || (process.env.PREFIX && process.env.PREFIX.startsWith('/data/data/com.termux') ? process.env.PREFIX : '/data/data/com.termux/files/usr');
const NATIVE = process.env.POCKET_MODE === 'native'
  || (process.env.POCKET_MODE !== 'ubuntu' && os.homedir().startsWith('/data/data/com.termux/') && !inProot());
// The POSIX shell (Termux has no /bin/sh).
const SH = NATIVE ? path.join(TERMUX_PREFIX, 'bin', 'sh') : '/bin/sh';
// Started through Android's linker (termux-exec does that in some contexts, e.g. adb run-as),
// node reports /system/bin/linker64 as its own path, and every child node (update check, SQL,
// debugger) would fail. Point it back at Termux's node.
if (NATIVE && /\/linker(64)?$/.test(process.execPath)) {
  const node = path.join(TERMUX_PREFIX, 'bin', 'node');
  if (fs.existsSync(node)) process.execPath = node;
}
// Where JDKs are: Ubuntu's /usr/lib/jvm, Termux's $PREFIX/lib/jvm (java-21-openjdk).
const JVM_DIRS = NATIVE ? [path.join(TERMUX_PREFIX, 'lib', 'jvm')] : ['/usr/lib/jvm'];
// The app (up to 0.8) puts shared files in /root/pocket-inbox: in native mode that is the inbox.
// (one condition for the files and for the paths in messages; tests turn it on outside Termux)
const LEGACY_INBOX = NATIVE || process.env.POCKET_LEGACY_INBOX === '1';
function legacyPath(p) {
  if (!LEGACY_INBOX || typeof p !== 'string') return p;
  if (p === '/root/pocket-inbox') return CONFIG.inbox;
  return p.startsWith('/root/pocket-inbox/') ? path.join(CONFIG.inbox, p.slice('/root/pocket-inbox/'.length)) : p;
}
// spawn() options that run a program as the normal user (Claude, the debugger and its
// program). HOME stays /root: the same Claude login, settings and project files. Adds
// nothing when there is no normal user to run as (not root, or not in proot).
function asUser(opts) {
  if (!CLAUDE_USER) return opts;
  const env = { ...(opts.env || process.env), USER: CLAUDE_USER.name, LOGNAME: CLAUDE_USER.name };
  return { ...opts, uid: CLAUDE_USER.uid, gid: CLAUDE_USER.gid, env };
}
const USER_NOTE = '이 세션의 Claude는 일반 사용자 계정으로 실행됩니다. 파일은 그대로 읽고 쓸 수 있지만 apt, dpkg 같은 root 전용 명령은 실패합니다. 그런 명령이 꼭 필요하면 직접 실행하지 말고, 사용자에게 FieldWind 앱의 터미널(>_)에서 실행해 달라고 정확한 명령을 알려 주세요.';

const PERMISSION_MODES = new Set(['acceptEdits', 'auto', 'bypassPermissions', 'manual', 'dontAsk', 'plan']);
const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._\-[\]]{0,63}$/;
const CONTROL_TIMEOUT_MS = 20000;
// The CLI reports the manual mode by its internal name "default".
const normMode = (m) => (m === 'default' ? 'manual' : m);

function log(...a) { console.log(new Date().toISOString(), ...a); }

// ---------------------------------------------------------------- auth token

fs.mkdirSync(CONFIG.stateDir, { recursive: true, mode: 0o700 });
const TOKEN_FILE = path.join(CONFIG.stateDir, 'token');

// Names the user gave conversations (id -> name), kept apart from the CLI's own files.
const NAMES_FILE = path.join(CONFIG.stateDir, 'names.json');
const convNames = new Map();
try { for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(NAMES_FILE, 'utf8')))) if (typeof v === 'string') convNames.set(k, v); } catch { /* none yet */ }
function saveNames() {
  const tmp = NAMES_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(convNames), null, 1), { mode: 0o600 });
  fs.renameSync(tmp, NAMES_FILE);
}
// The permission mode each conversation last ran with (id -> mode), so reopening a past one
// later goes on in that mode, not in the app's default. The newest MODES_MAX are kept.
const MODES_FILE = path.join(CONFIG.stateDir, 'modes.json');
const MODES_MAX = 300;
// With each, when this phone last used the conversation (convModesAt, ms): a transcript written
// after that was used elsewhere (the PC, after a handoff), where the mode may have changed, so the
// kept one is offered, not taken (이 대리 2026-12-19). Old files: the plain { id: mode } map.
const convModes = new Map();
const convModesAt = new Map();
try {
  const j = JSON.parse(fs.readFileSync(MODES_FILE, 'utf8'));
  const modes = j && typeof j.modes === 'object' ? j.modes : j;
  for (const [k, v] of Object.entries(modes)) if (typeof v === 'string') convModes.set(k, v);
  if (j && typeof j.at === 'object') for (const [k, t] of Object.entries(j.at)) if (convModes.has(k) && Number.isFinite(t)) convModesAt.set(k, t);
} catch { /* none yet */ }
let modesTimer = null;
function rememberMode(id, mode) {
  if (!id || !mode) return;
  convModesAt.set(id, Date.now());
  if (convModes.get(id) === mode) return saveModesSoon();
  convModes.delete(id); convModes.set(id, mode); // newest last
  while (convModes.size > MODES_MAX) { const k = convModes.keys().next().value; convModes.delete(k); convModesAt.delete(k); }
  saveModesSoon();
}
// The conversation was used here just now (its CLI ended): the time the kept mode is current to.
function touchMode(id) { if (convModes.has(id)) { convModesAt.set(id, Date.now()); saveModesSoon(); } }
function forgetMode(id) { convModesAt.delete(id); if (convModes.delete(id)) saveModesSoon(); }
function saveModesNow() {
  if (modesTimer) { clearTimeout(modesTimer); modesTimer = null; }
  try {
    const tmp = MODES_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ modes: Object.fromEntries(convModes), at: Object.fromEntries(convModesAt) }), { mode: 0o600 });
    fs.renameSync(tmp, MODES_FILE);
  } catch { /* next change tries again */ }
}
function saveModesSoon() {
  if (modesTimer) return;
  modesTimer = setTimeout(saveModesNow, 300);
  modesTimer.unref();
}
process.on('exit', () => { if (modesTimer) saveModesNow(); }); // a change just before the bridge stops
function cleanName(v) {
  if (v == null) return '';
  if (typeof v !== 'string') throw new HttpError(400, 'name must be a string');
  const n = v.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (n.length > 100) throw new HttpError(400, 'name is too long (100 characters at most)');
  return n;
}
let TOKEN;
try {
  TOKEN = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
} catch {
  TOKEN = '';
}
if (!/^[0-9a-f]{48}$/.test(TOKEN)) {
  TOKEN = crypto.randomBytes(24).toString('hex');
  fs.writeFileSync(TOKEN_FILE, TOKEN + '\n', { mode: 0o600 });
}
const TOKEN_BUF = Buffer.from(TOKEN);

// The token travels only in the Authorization header. EventSource cannot set
// headers, so the SSE route takes a one-time ticket instead (see /ticket):
// the long-lived token never appears in a URL.
function authorized(req) {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Bearer ')) return false;
  const b = Buffer.from(h.slice(7).trim());
  return b.length === TOKEN_BUF.length && crypto.timingSafeEqual(b, TOKEN_BUF);
}

const TICKET_TTL_MS = 30 * 1000;
const tickets = new Map(); // ticket -> { sessionId, expires }

function issueTicket(sessionId) {
  const now = Date.now();
  for (const [t, v] of tickets) if (v.expires < now) tickets.delete(t);
  const t = crypto.randomBytes(24).toString('hex');
  tickets.set(t, { sessionId, expires: now + TICKET_TTL_MS });
  return t;
}

function useTicket(t, sessionId) {
  const v = typeof t === 'string' && tickets.get(t);
  if (!v) return false;
  tickets.delete(t); // single use
  return v.sessionId === sessionId && v.expires >= Date.now();
}

// Lets a client check that the server on this port knows the token BEFORE the
// client sends it (another app could have bound the port while we were down).
function serverProof(nonce) {
  return crypto.createHmac('sha256', TOKEN).update('pocket-bridge-proof:' + nonce).digest('hex');
}

// ---------------------------------------------------------------- roots / paths

const ROOTS = []; // real paths of existing roots (filled in place: other modules hold this array)

async function initRoots() {
  const out = [];
  for (const r of CONFIG.roots) {
    try {
      const real = await fsp.realpath(r);
      if ((await fsp.stat(real)).isDirectory()) { await fsp.readdir(real); out.push(real); }
    } catch { /* missing or unreadable root: skip */ }
  }
  ROOTS.splice(0, ROOTS.length, ...new Set(out));
}

function inRoots(real) {
  return ROOTS.some((r) => real === r || real.startsWith(r === '/' ? '/' : r + '/'));
}

class HttpError extends Error {
  constructor(status, message, extra) { super(message); this.status = status; this.extra = extra; }
}

// Resolve a client path to a real path inside a root. For paths that do not
// exist yet (writes), the parent directory must exist and be inside a root.
async function safePath(p, { mustExist = true } = {}) {
  if (typeof p !== 'string' || !p.trim()) throw new HttpError(400, 'path required');
  if (p.includes('\0')) throw new HttpError(400, 'bad path');
  const abs = path.resolve(CONFIG.defaultCwd, legacyPath(p));
  let real;
  try {
    real = await fsp.realpath(abs);
  } catch (e) {
    if (e.code !== 'ENOENT' || mustExist) throw new HttpError(404, 'not found: ' + abs);
    let parent;
    try { parent = await fsp.realpath(path.dirname(abs)); } catch { throw new HttpError(404, 'parent not found: ' + path.dirname(abs)); }
    real = path.join(parent, path.basename(abs));
  }
  if (!inRoots(real)) throw new HttpError(403, 'outside allowed roots: ' + real);
  return real;
}

// ---------------------------------------------------------------- http helpers

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new HttpError(413, 'body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// Photos attached to a chat message: [{ mediaType, data (base64) }]. The type must
// match the bytes, or the API rejects the whole turn.
const IMAGE_MAX_COUNT = 8;
const IMAGE_MAX_B64 = 5 * 1024 * 1024; // the API's per-image limit
const IMAGE_MAX_TOTAL_B64 = 20 * 1024 * 1024; // per message; keeps memory use sane on a phone
const IMAGE_MAGIC = {
  'image/jpeg': (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/png': (b) => b.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  'image/gif': (b) => b.slice(0, 4).toString('latin1') === 'GIF8',
  'image/webp': (b) => b.slice(0, 4).toString('latin1') === 'RIFF' && b.slice(8, 12).toString('latin1') === 'WEBP',
};
function checkImages(images) {
  if (images == null) return [];
  if (!Array.isArray(images)) throw new HttpError(400, 'images must be an array');
  if (images.length > IMAGE_MAX_COUNT) throw new HttpError(400, `at most ${IMAGE_MAX_COUNT} images`);
  const total = images.reduce((n, img) => n + (img && typeof img.data === 'string' ? img.data.length : 0), 0);
  if (total > IMAGE_MAX_TOTAL_B64) throw new HttpError(413, 'images too large in total');
  return images.map((img, n) => {
    const mediaType = img && img.mediaType;
    const data = img && img.data;
    if (!IMAGE_MAGIC[mediaType]) throw new HttpError(400, `image ${n + 1}: unsupported type`);
    if (typeof data !== 'string' || !data.length || data.length > IMAGE_MAX_B64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
      throw new HttpError(data && data.length > IMAGE_MAX_B64 ? 413 : 400, `image ${n + 1}: bad or too large data`);
    }
    if (!IMAGE_MAGIC[mediaType](Buffer.from(data.slice(0, 24), 'base64'))) throw new HttpError(400, `image ${n + 1}: data is not ${mediaType}`);
    return { mediaType, data };
  });
}

async function readJson(req, limit = CONFIG.maxJsonBytes) {
  const buf = await readBody(req, limit);
  if (!buf.length) return {};
  try { return JSON.parse(buf.toString('utf8')); } catch { throw new HttpError(400, 'invalid JSON'); }
}

module.exports.BRIDGE_IS_ROOT = BRIDGE_IS_ROOT;
module.exports.CLAUDE_USER = CLAUDE_USER;
module.exports.CONFIG = CONFIG;
module.exports.CONTROL_TIMEOUT_MS = CONTROL_TIMEOUT_MS;
module.exports.EFFORTS = EFFORTS;
module.exports.HttpError = HttpError;
module.exports.JVM_DIRS = JVM_DIRS;
module.exports.NATIVE = NATIVE;
module.exports.SH = SH;
module.exports.TERMUX_PREFIX = TERMUX_PREFIX;
module.exports.legacyPath = legacyPath;
// The same in a message: each /root/pocket-inbox path (the folder itself or a file in it, not
// /root/pocket-inbox-old) becomes the real one, as the file was put there.
module.exports.legacyPathsIn = (text) => (LEGACY_INBOX && typeof text === 'string' ? text.replace(/\/root\/pocket-inbox(?=\/|$|[\s"'`),.;:])/g, CONFIG.inbox) : text);
module.exports.MODEL_RE = MODEL_RE;
module.exports.PERMISSION_MODES = PERMISSION_MODES;
module.exports.ROOTS = ROOTS;
module.exports.TICKET_TTL_MS = TICKET_TTL_MS;
module.exports.TOKEN_FILE = TOKEN_FILE;
module.exports.USER_NOTE = USER_NOTE;
module.exports.asUser = asUser;
module.exports.authorized = authorized;
module.exports.checkImages = checkImages;
module.exports.cleanName = cleanName;
module.exports.convNames = convNames;
module.exports.convModes = convModes;
module.exports.rememberMode = rememberMode;
module.exports.forgetMode = forgetMode;
module.exports.convModesAt = convModesAt;
module.exports.touchMode = touchMode;
module.exports.inRoots = inRoots;
module.exports.initRoots = initRoots;
module.exports.issueTicket = issueTicket;
module.exports.log = log;
module.exports.normMode = normMode;
module.exports.readBody = readBody;
module.exports.readJson = readJson;
module.exports.safePath = safePath;
module.exports.saveNames = saveNames;
module.exports.sendJson = sendJson;
module.exports.serverProof = serverProof;
module.exports.useTicket = useTicket;
