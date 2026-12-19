// pocket-bridge: Files on servers over SFTP (the `sftp` command in batch mode, SSH keys only:
// a password is typed by the user in the terminal once, for ssh-copy-id). A server file is
// copied to ~/remote/<server>/<path> and opened there like any file; saving it puts it back,
// but only if the server still has the copy we took (else 409: someone changed it there).
// Big files (logs) come whole after a confirmation, and the log viewer reads them by range.
'use strict';

const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');
const { CONFIG, HttpError, ROOTS, inRoots } = require('./core');
const Legacy = require('./legacy');

const SMALL = 5 * 1024 * 1024; // bigger asks first
const MAX = 500 * 1024 * 1024;
const RUN_MS = 60000;
// How long a transfer may take before it is given up: as if the line were 30 KB/s (a weak LTE
// signal; a real phone uploads at 0.3-0.5 MB/s), never less than the usual limit. (It was sized
// for 30 MB/s once: a 60 MB war over LTE was cut at two minutes.)
const transferMs = (bytes, floor = RUN_MS * 2) => Math.round(Math.max(floor, bytes / 30));

// ~/.ssh, or another folder (tests): its key, known_hosts and config are used.
const sshDir = () => process.env.POCKET_SSH_DIR || path.join(os.homedir(), '.ssh');
const stateDir = () => path.join(CONFIG.stateDir, 'remote');
const hostsFile = () => path.join(stateDir(), 'hosts.json');
const metaFile = () => path.join(stateDir(), 'meta.json');
const origOf = (local) => path.join(stateDir(), 'orig', crypto.createHash('sha1').update(local).digest('hex'));

function cacheDir() {
  const want = process.env.POCKET_REMOTE_DIR || path.join(os.homedir(), 'remote');
  if (inRoots(path.resolve(want)) || ROOTS.some((r) => path.resolve(want) === r)) return path.resolve(want);
  return path.join(ROOTS[0] || os.homedir(), 'remote');
}

const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const writeJson = (f, v) => { fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 }); fs.writeFileSync(f + '.tmp', JSON.stringify(v, null, 1), { mode: 0o600 }); fs.renameSync(f + '.tmp', f); };

// ---------------------------------------------------------------- servers

// Hosts from ~/.ssh/config (no wildcards) and the ones added in the app.
function configHosts() {
  let text = '';
  try { text = fs.readFileSync(path.join(sshDir(), 'config'), 'utf8'); } catch { return []; }
  // one entry per name: a "Host a b c" line with shared options names servers listed again
  // below; as in ssh, the first value given for a server wins
  const out = []; const byName = new Map(); let cur = [];
  const set = (k, v) => { for (const e of cur) if (e[k] == null) e[k] = v; };
  for (const raw of text.split('\n')) {
    const ln = raw.trim(); if (!ln || ln.startsWith('#')) continue;
    const m = /^(\w+)\s*=?\s*(.*)$/.exec(ln); if (!m) continue;
    const k = m[1].toLowerCase(); const v = m[2].trim();
    if (k === 'host') {
      cur = [];
      for (const n of v.split(/\s+/)) if (n && !/[*?!]/.test(n)) {
        let e = byName.get(n); if (!e) { e = { name: n, host: n, from: 'config' }; byName.set(n, e); out.push(e); }
        cur.push(e);
      }
    } else if (k === 'match') cur = [];
    else if (k === 'hostname') set('hostName', v);
    else if (k === 'user') set('user', v);
    else if (k === 'port') set('port', Number(v));
  }
  return out;
}

const NAME_OK = /^[\p{L}\p{N}_.@-][\p{L}\p{N}_.@ -]{0,63}$/u; // Korean names too
const HOST_OK = /^[\w.:\-[\]]{1,255}$/;
const USER_OK = /^[\w.@-]{1,64}$/;

// Options per server, also for ~/.ssh/config ones: auth ('key' | 'password'), legacy (old
// AIX/Solaris SSH: ssh-rsa, SHA1 key exchange, CBC), jump (ProxyJump), encoding ('euc-kr' when
// the server's file names are EUC-KR; found by itself the first time a listing is not UTF-8).
const prefsFile = () => path.join(stateDir(), 'prefs.json');
const JUMP_OK = /^[\w.@:,\-[\]]{1,255}$/;

function hosts() {
  const prefs = readJson(prefsFile(), {});
  const saved = readJson(hostsFile(), []).map((x) => ({ ...x, from: 'app' }));
  const cfg = configHosts().filter((c) => !saved.some((s) => s.name === c.name));
  const key = keyInfo();
  return { hosts: [...saved, ...cfg].map((x) => ({ ...x, ...(prefs[x.name] || {}), loggedIn: PASSWORDS.has(x.name) })), key, cache: cacheDir() };
}

function setPrefs({ name, auth, legacy, jump, encoding, backup, jumpAuth, deployBeside, noShell } = {}) {
  const prefs = readJson(prefsFile(), {});
  const cur = prefs[name] || {};
  if (auth != null) { if (!['key', 'password'].includes(auth)) throw new HttpError(400, 'auth: key or password'); cur.auth = auth; }
  if (legacy != null) cur.legacy = Boolean(legacy);
  if (jump != null) { jump = String(jump).trim(); if (jump && !JUMP_OK.test(jump)) throw new HttpError(400, 'bad jump host'); cur.jump = jump || undefined; }
  if (encoding != null) { if (!['utf-8', 'euc-kr', ''].includes(encoding)) throw new HttpError(400, 'encoding: utf-8 or euc-kr'); cur.encoding = encoding || undefined; }
  if (backup != null) { if (!['home', 'beside'].includes(backup)) throw new HttpError(400, 'backup: home or beside'); cur.backup = backup; }
  if (jumpAuth != null) { if (!['key', 'password'].includes(jumpAuth)) throw new HttpError(400, 'jumpAuth: key or password'); cur.jumpAuth = jumpAuth; }
  if (deployBeside != null) cur.deployBeside = Boolean(deployBeside) || undefined; // deploys keep the old file beside it (home on another disk)
  if (noShell != null) cur.noShell = Boolean(noShell) || undefined; // sftp only: no shell command after a deploy (audited servers, sftp-only accounts)
  prefs[name] = cur; writeJson(prefsFile(), prefs);
  return { ok: true, prefs: cur };
}

function addHost({ name, host, user, port, auth, legacy, jump, encoding, backup, jumpAuth, deployBeside, noShell } = {}) {
  name = String(name || host || '').trim(); host = String(host || '').trim(); user = String(user || '').trim();
  port = port ? Number(port) : 22;
  if (!NAME_OK.test(name) || !HOST_OK.test(host) || (user && !USER_OK.test(user)) || !(port > 0 && port < 65536)) throw new HttpError(400, 'bad server: name, host, user or port');
  const list = readJson(hostsFile(), []).filter((x) => x.name !== name);
  list.push({ name, host, user: user || undefined, port });
  writeJson(hostsFile(), list);
  setPrefs({ name, auth: auth || 'key', legacy: Boolean(legacy), jump: jump || '', encoding: encoding || '', backup: backup || 'home', jumpAuth: jumpAuth || 'key', deployBeside, noShell });
  return { ok: true };
}

function removeHost({ name } = {}) {
  writeJson(hostsFile(), readJson(hostsFile(), []).filter((x) => x.name !== name));
  const prefs = readJson(prefsFile(), {}); delete prefs[name]; writeJson(prefsFile(), prefs);
  PASSWORDS.delete(name);
  return { ok: true };
}

function findHost(name) {
  const h = hosts().hosts.find((x) => x.name === name);
  if (!h) throw new HttpError(404, 'unknown server: ' + name);
  return h;
}

// ---------------------------------------------------------------- password (memory only)
// Servers that refuse keys (public sector rules): the passwords are kept in memory until the
// bridge restarts. For one sftp run they are written to a 0600 file in a fresh 0700 folder in
// the bridge's state folder (denied to Claude's file tools, flagged in its shell commands) and
// removed when the run ends; only that folder's name is in the environment. The askpass helper
// answers the jump hop's prompt with the jump password and the server's with the server's.
const PASSWORDS = new Map(); // name -> { pass, jump }
let askpassWritten = false;

function askpassFile() {
  const f = path.join(stateDir(), 'askpass.sh');
  if (!askpassWritten || !fs.existsSync(f)) {
    const sh = process.env.PREFIX && fs.existsSync(path.join(process.env.PREFIX, 'bin', 'sh')) ? path.join(process.env.PREFIX, 'bin', 'sh') : '/bin/sh';
    fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
    fs.writeFileSync(f, `#!${sh}
d="$FW_ASKPASS_DIR"; p="$1"
jh=$(cat "$d/jumphost" 2>/dev/null); th=$(cat "$d/host" 2>/dev/null)
case "$p" in *assphrase*) cat "$d/pass"; echo; exit 0;; esac
if [ -s "$d/jump" ]; then
  case "$p" in *"@$jh'"*|*"@$jh)"*) cat "$d/jump"; echo; exit 0;; esac
  case "$p" in *"@$th'"*|*"@$th)"*) cat "$d/pass"; echo; exit 0;; esac
  if [ ! -f "$d/jumpdone" ]; then : > "$d/jumpdone"; cat "$d/jump"; echo; exit 0; fi
fi
cat "$d/pass"; echo
`, { mode: 0o700 });
    askpassWritten = true;
  }
  return f;
}

function jumpParts(jump) {
  const m = /^(?:([^@]+)@)?([^:@]+|\[[^\]]+\])(?::(\d+))?$/.exec(jump || '');
  return m ? { user: m[1], host: m[2].replace(/^\[|\]$/g, ''), port: m[3] } : null;
}

// A folder with this run's passwords; removed by the caller.
function askpassRun(h) {
  const pw = PASSWORDS.get(h.name);
  if (!pw) return null;
  const base = path.join(stateDir(), 'run');
  fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  const dir = fs.mkdtempSync(path.join(base, 'a-'));
  fs.chmodSync(dir, 0o700);
  fs.writeFileSync(path.join(dir, 'pass'), pw.pass || '', { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'host'), h.from === 'app' ? h.host : (h.hostName || h.name), { mode: 0o600 });
  if (pw.jump && h.jump) { const j = jumpParts(h.jump); fs.writeFileSync(path.join(dir, 'jump'), pw.jump, { mode: 0o600 }); fs.writeFileSync(path.join(dir, 'jumphost'), j ? j.host : '', { mode: 0o600 }); }
  return dir;
}

// `sftp -b` turns BatchMode on for ssh, which turns askpass off: this ssh puts BatchMode=no first.
function sshNoBatchFile() {
  const f = path.join(stateDir(), 'ssh-nobatch.sh');
  if (!fs.existsSync(f)) {
    const sh = process.env.PREFIX && fs.existsSync(path.join(process.env.PREFIX, 'bin', 'sh')) ? path.join(process.env.PREFIX, 'bin', 'sh') : '/bin/sh';
    fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
    fs.writeFileSync(f, `#!${sh}\nexec ssh -o BatchMode=no "$@"\n`, { mode: 0o700 });
  }
  return f;
}

async function login({ host, pass, jumpPass } = {}) {
  const h = findHost(host);
  if (!pass && !jumpPass) throw new HttpError(400, 'password needed');
  PASSWORDS.set(h.name, { pass: pass ? String(pass) : '', jump: jumpPass ? String(jumpPass) : '' });
  // (a server seen for the first time: the password stays while the user checks its key, so
  // the action goes on after [저장하고 접속] without asking for it again)
  try { await sftp(h, [['pwd']]); } catch (e) { if (!(e.extra && e.extra.hostKeyNew)) PASSWORDS.delete(h.name); throw e; }
  return { ok: true };
}

function logout({ host } = {}) { return { ok: true, had: PASSWORDS.delete(host) }; }

// ---------------------------------------------------------------- host key, first time
// A server (or its jump host) not in known_hosts: one sftp connection that records its keys in a
// scratch file (sftp only, so nothing runs on the server; a "pwd" if the login goes through),
// then the keys not known yet with their SHA256 fingerprints. Nothing is saved until
// hostKeyAccept. A host already known with another key is never added (that is the "changed"
// warning, and a second line would hide it).
const PROBES = new Map(); // id -> { lines, at }
const PROBE_MS = 10 * 60 * 1000;
const knownHostsFile = () => path.join(sshDir(), 'known_hosts');
async function isKnown(line) {
  for (const n of line.split(/\s+/)[0].split(',')) if ((await run('ssh-keygen', ['-F', n, '-f', knownHostsFile()], null, 15000)).code === 0) return true;
  return false;
}
async function hostKeyProbe({ host } = {}) {
  const h0 = findHost(host);
  for (const [id, p] of PROBES) if (Date.now() - p.at > PROBE_MS) PROBES.delete(id);
  fs.mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  const dir = fs.mkdtempSync(path.join(stateDir(), 'kh-'));
  const kh = path.join(dir, 'known_hosts');
  let err = null; let lines = []; const keys = [];
  try {
    try { await sftp({ ...h0, khProbe: kh }, [['pwd']], 30000); } catch (e) { err = e; }
    try { lines = fs.readFileSync(kh, 'utf8').split('\n').filter((l) => l.trim() && !l.startsWith('#')); } catch { /* none came */ }
    const fresh = [];
    for (const l of lines) if (!(await isKnown(l))) fresh.push(l);
    lines = fresh;
    for (const l of lines) {
      fs.writeFileSync(kh, l + '\n');
      const r = await run('ssh-keygen', ['-l', '-E', 'sha256', '-f', kh], null, 15000);
      const m = /^(\d+)\s+(\S+)\s+(\S+)\s+\((\S+)\)/.exec(r.out.toString().trim());
      keys.push({ host: m ? m[3] : l.split(/\s+/)[0], type: m ? m[4] : l.split(/\s+/)[1], bits: m ? Number(m[1]) : 0, fp: m ? m[2] : '?' });
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  if (!lines.length) {
    // all known already (another tab saved them): nothing to ask; or the key never came
    if (err && !(err.extra && err.extra.hostKeyNew)) throw err;
    if (err) throw new HttpError(502, "could not read the server's host key: " + err.message, { network: true });
    return { id: null, keys: [] };
  }
  const id = crypto.randomBytes(12).toString('hex');
  PROBES.set(id, { name: h0.name, lines, at: Date.now() });
  return { id, keys };
}
async function hostKeyAccept({ id } = {}) {
  const p = typeof id === 'string' && PROBES.get(id);
  if (!p || Date.now() - p.at > PROBE_MS) throw new HttpError(410, 'the key check is over (10 minutes): connect again');
  PROBES.delete(id);
  const add = [];
  for (const l of p.lines) if (!(await isKnown(l))) add.push(l);
  if (add.length) {
    fs.mkdirSync(sshDir(), { recursive: true, mode: 0o700 });
    const f = knownHostsFile();
    let lead = '';
    try { const s = fs.readFileSync(f, 'utf8'); if (s && !s.endsWith('\n')) lead = '\n'; } catch { /* new file */ }
    fs.appendFileSync(f, lead + add.join('\n') + '\n', { mode: 0o600 });
  }
  return { ok: true, added: add.length };
}

// ---------------------------------------------------------------- key

function keyInfo() {
  const keys = [];
  for (const k of ['id_ed25519', 'id_ecdsa', 'id_rsa']) {
    const f = path.join(sshDir(), k + '.pub');
    try { keys.push({ type: k.slice(3), file: f, pub: fs.readFileSync(f, 'utf8').trim() }); } catch { /* none */ }
  }
  return keys.length ? { exists: true, file: keys[0].file, pub: keys[0].pub, keys } : { exists: false, keys };
}

// A key for this phone, without a passphrase (the bridge cannot type one): ~/.ssh/id_ed25519.
// rsa: for old servers (OpenSSH before 6.5, SunSSH) that do not know ed25519.
async function makeKey({ type } = {}) {
  const rsa = type === 'rsa';
  const dir = sshDir();
  const file = path.join(dir, rsa ? 'id_rsa' : 'id_ed25519');
  if (fs.existsSync(file + '.pub')) return keyInfo();
  if (!rsa) { const k = keyInfo(); if (k.exists) return k; }
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  const r = await run('ssh-keygen', ['-q', '-t', rsa ? 'rsa' : 'ed25519', ...(rsa ? ['-b', '3072'] : []), '-N', '', '-C', 'fieldwind@' + os.hostname(), '-f', file], null, RUN_MS);
  if (r.code) throw new HttpError(500, 'ssh-keygen: ' + r.err.trim());
  return keyInfo();
}

// ---------------------------------------------------------------- sftp

function run(cmd, args, input, ms, env, onProc) {
  return new Promise((resolve) => {
    const p = execFile(cmd, args, { timeout: ms, maxBuffer: 16 * 1024 * 1024, encoding: 'buffer', env: { ...process.env, LC_ALL: 'C.UTF-8', ...(env || {}) } }, (err, out, errOut) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, out: out || Buffer.alloc(0), err: String(errOut || '') || (err && err.code === 'ENOENT' ? cmd + ' is not installed (pkg install openssh)' : err ? err.message : '') });
    });
    if (onProc) onProc(p); // (an upload keeps it, to stop it when the user cancels)
    if (input != null) p.stdin.end(input); else p.stdin.end();
  });
}

// One quoted argument for the sftp batch language.
function q(p) {
  if (/[\n\r\0]/.test(p)) throw new HttpError(400, 'bad path');
  return '"' + p.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

// Batch lines: arrays of words; R(path) is a server path (in the server's encoding), L(path) a
// path on this phone (UTF-8), plain strings are sftp words.
const R = (p) => ({ r: p });
const L = (p) => ({ l: p });
function batch(h, lines) {
  const euc = h.encoding === 'euc-kr';
  const parts = [];
  for (const line of lines) {
    line.forEach((w, i) => {
      if (i) parts.push(Buffer.from(' '));
      if (typeof w === 'string') parts.push(Buffer.from(w));
      else if (w.r != null) parts.push(euc ? Legacy.encodeEucKr(q(w.r)) : Buffer.from(q(w.r)));
      else parts.push(Buffer.from(q(w.l)));
    });
    parts.push(Buffer.from('\n'));
  }
  return Buffer.concat(parts);
}

const LEGACY_OPTS = ['HostKeyAlgorithms=+ssh-rsa', 'PubkeyAcceptedAlgorithms=+ssh-rsa', 'KexAlgorithms=+diffie-hellman-group14-sha1,diffie-hellman-group1-sha1,diffie-hellman-group-exchange-sha1', 'Ciphers=+aes128-cbc,aes256-cbc,3des-cbc'];

const shq = (x) => "'" + String(x).replace(/'/g, "'\\''") + "'";

// The options shared by the connection and its jump hop: test ssh folder, password or batch, old servers.
function baseArgs(h) {
  const a = [];
  // The host key check (hostKeyProbe) only: the keys go to a scratch file, nothing to the real
  // known_hosts. First (ssh keeps the first value of an option), so it wins over the ones below.
  if (h.khProbe) a.push('-o', 'UserKnownHostsFile=' + h.khProbe, '-o', 'GlobalKnownHostsFile=/dev/null', '-o', 'StrictHostKeyChecking=accept-new', '-o', 'HashKnownHosts=no', '-o', 'UpdateHostKeys=no');
  if (process.env.POCKET_SSH_DIR) { const d = sshDir(); a.push('-F', fs.existsSync(path.join(d, 'config')) ? path.join(d, 'config') : '/dev/null', '-o', 'UserKnownHostsFile=' + path.join(d, 'known_hosts'), '-o', 'IdentitiesOnly=yes'); for (const k of ['id_ed25519', 'id_ecdsa', 'id_rsa']) if (fs.existsSync(path.join(d, k))) a.push('-i', path.join(d, k)); }
  const pw = PASSWORDS.has(h.name);
  // With a password: no BatchMode (it turns off askpass); one try, so a wrong one fails fast.
  a.push(...(pw ? ['-o', 'NumberOfPasswordPrompts=1', '-o', 'PreferredAuthentications=keyboard-interactive,password,publickey'] : ['-o', 'BatchMode=yes']));
  // A server seen for the first time is not trusted silently: the connection stops (hostKeyNew)
  // and the app shows the key's fingerprint; it is saved only when the user says so (hostKeyAccept).
  a.push('-o', 'ConnectTimeout=15', '-o', 'StrictHostKeyChecking=yes', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=4');
  if (h.legacy) for (const o of LEGACY_OPTS) a.push('-o', o);
  return a;
}

function sshArgs(h) {
  const a = baseArgs(h);
  // The jump hop as a ProxyCommand (not ProxyJump): it gets the same options (key folder,
  // password, old-server algorithms). user@host:port
  if (h.jump) {
    const j = jumpParts(h.jump);
    if (!j) throw new HttpError(400, 'bad jump host: ' + h.jump);
    const pw = PASSWORDS.has(h.name);
    const hop = ['ssh', ...(pw ? ['-o', 'BatchMode=no'] : []), ...baseArgs(h), ...(j.port ? ['-p', j.port] : []), ...(j.user ? ['-l', j.user] : []), '-W', '%h:%p', j.host];
    a.push('-o', 'ProxyCommand=' + hop.map((x) => (x === '%h:%p' ? x : shq(x.replace(/%/g, '%%')))).join(' '));
    a.push('-o', 'ProxyJump=none');
  }
  if (h.from === 'app') { if (h.port && h.port !== 22) a.push('-o', 'Port=' + h.port); if (h.user) a.push('-o', 'User=' + h.user); }
  return a;
}

const UTF8 = new TextDecoder('utf-8', { fatal: true });
// The server's output: UTF-8, else EUC-KR (old Korean servers); the first time a server's
// listing is EUC-KR it is remembered, so its paths are sent in EUC-KR from then on.
function decodeOut(h, buf) {
  if (h.encoding === 'euc-kr') return Legacy.decodeEucKr(buf);
  try { return UTF8.decode(buf); } catch { /* not UTF-8 */ }
  try { const t = Legacy.decodeEucKr(buf, true); setPrefs({ name: h.name, encoding: 'euc-kr' }); h.encoding = 'euc-kr'; return t; } catch { return buf.toString('utf8'); }
}

// Host key trouble, read from all of ssh's words (the warning box is longer than the last lines,
// and sftp ends with "Connection closed", which would read as a dropped line).
function hostKeyError(all, msg) {
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED|Host key for \S+ has changed/i.test(all)) return new HttpError(502, msg, { hostKey: true });
  if (/No \S+ host key is known for|Host key verification failed/i.test(all)) return new HttpError(502, msg, { hostKeyNew: true });
  return null;
}

async function sftp(h, lines, ms = RUN_MS, onProc) {
  const adir = askpassRun(h);
  const env = adir ? { SSH_ASKPASS: askpassFile(), SSH_ASKPASS_REQUIRE: 'force', DISPLAY: process.env.DISPLAY || ':0', FW_ASKPASS_DIR: adir } : null;
  let r;
  try { r = await run('sftp', [...(env ? ['-S', sshNoBatchFile()] : []), '-b', '-', ...sshArgs(h), h.from === 'app' ? h.host : h.name], batch(h, lines), ms, env, onProc); }
  finally { if (adir) fs.rmSync(adir, { recursive: true, force: true }); }
  const out = decodeOut(h, r.out);
  if (r.code) {
    const msg = (r.err || out).split('\n').filter((l) => l && !/^sftp>/.test(l)).slice(-4).join('\n').trim() || 'sftp failed';
    const all = r.err + '\n' + out;
    const hk = hostKeyError(r.err, msg); if (hk) throw hk;
    if (/password has expired|expired password|password change required|must change (your )?password|change your password|new password|Password change|암호.*만료|비밀번호.*만료/i.test(all)) throw new HttpError(401, msg, { auth: true, expired: true, password: PASSWORDS.has(h.name) });
    // .profile / .bashrc printing something breaks the sftp channel
    if (/Received message too long|Received unexpected|Outbound message too long|message too long/i.test(all)) throw new HttpError(502, msg, { profileNoise: true });
    if (/Permission denied \(|Too many authentication|Authentication failed|no matching (host key|key exchange|cipher)/i.test(msg)) {
      const legacy = /no matching (host key|key exchange|cipher)|no mutual signature/i.test(msg);
      throw new HttpError(legacy ? 502 : 401, msg, legacy ? { legacy: true } : { auth: true, password: PASSWORDS.has(h.name) });
    }
    if (/Permission denied/i.test(msg)) throw new HttpError(403, msg, { perm: true });
    // the line dropped (checked before "Failure": a cut batch prints both)
    if (/Could not resolve|Connection (refused|timed out|closed)|closed by remote host|Network is unreachable|timed out|Broken pipe|Connection reset/i.test(msg)) throw new HttpError(502, msg, { network: true });
    if (/No space left|Disk quota|quota exceeded/i.test(all)) throw new HttpError(507, msg, { diskFull: true });
    // SSH_FX_FAILURE: often a full disk, but also other refusals: "may be" only
    if (/Couldn't write to remote file|write remote .*: Failure|: Failure$/im.test(all)) throw new HttpError(507, msg, { diskFull: true, maybe: true });
    if (/No such file|not found/i.test(msg)) throw new HttpError(404, msg);
    throw new HttpError(500, msg);
  }
  return out;
}

// ---------------------------------------------------------------- ssh commands (lib/pcwatch.js)
// A shell script run on the server with the same login as sftp (key, or the password in memory).
const sshTarget = (h) => (h.from === 'app' ? h.host : h.name);
function askEnv(h) {
  const adir = askpassRun(h);
  return { adir, env: adir ? { SSH_ASKPASS: askpassFile(), SSH_ASKPASS_REQUIRE: 'force', DISPLAY: process.env.DISPLAY || ':0', FW_ASKPASS_DIR: adir } : null };
}
function sshFail(h, r) {
  const msg = String(r.err || '').split('\n').filter(Boolean).slice(-4).join('\n').trim() || 'ssh failed';
  const hk = hostKeyError(String(r.err || ''), msg); if (hk) return hk;
  if (/Permission denied \(|Too many authentication|Authentication failed/i.test(msg)) return new HttpError(401, msg, { auth: true, password: PASSWORDS.has(h.name) });
  if (/no matching (host key|key exchange|cipher)|no mutual signature/i.test(msg)) return new HttpError(502, msg, { legacy: true });
  if (/Could not resolve|Connection (refused|timed out|closed)|closed by remote host|Network is unreachable|timed out|Broken pipe|Connection reset/i.test(msg)) return new HttpError(502, msg, { network: true });
  return null; // the script's own exit code: the caller decides
}
// A server set to "서버에서 명령 실행 안 함" (noShell) gets no command from the app at all: not the
// owner check after a deploy, not the PC session view's tail or tmux.
function shellOk(h) { if (h.noShell) throw new HttpError(409, 'this server is set to run no commands (SFTP only): ' + h.name, { noShell: true }); }
async function sshExec(host, script, ms = RUN_MS) {
  const h = findHost(host);
  shellOk(h);
  const { adir, env } = askEnv(h);
  let r;
  try { r = await run('ssh', [...sshArgs(h), sshTarget(h), 'sh -c ' + shq(script)], null, ms, env); }
  finally { if (adir) fs.rmSync(adir, { recursive: true, force: true }); }
  if (r.code === 255) throw sshFail(h, r) || new HttpError(502, r.err || 'ssh failed');
  return { code: r.code, out: decodeOut(h, r.out), err: r.err };
}
// A long-running script (tail -F): the process, and a cleanup to call when it ends.
function sshSpawn(host, script) {
  const h = findHost(host);
  shellOk(h);
  const { adir, env } = askEnv(h);
  const p = spawn('ssh', [...sshArgs(h), sshTarget(h), 'sh -c ' + shq(script)], { env: { ...process.env, LC_ALL: 'C.UTF-8', ...(env || {}) }, stdio: ['ignore', 'pipe', 'pipe'] });
  const cleanup = () => { if (adir) fs.rmSync(adir, { recursive: true, force: true }); };
  p.on('close', cleanup);
  return { proc: p, fail: (err) => sshFail(h, { err }) };
}

const MON = { Jan: 1, Feb: 2, Mar: 3, Apr: 4, May: 5, Jun: 6, Jul: 7, Aug: 8, Sep: 9, Oct: 10, Nov: 11, Dec: 12 };

// `ls -la` lines of sftp: perms links owner group size Mon DD HH:MM|YYYY name
function parseLs(out) {
  const entries = [];
  for (const ln of out.split('\n')) {
    const m = /^([dlcbps-][rwxsStT-]{9}\S*)\s+(?:\d+|\?)\s+(\S+)\s+(\S+)\s+(\d+)\s+(\w{3})\s+(\d{1,2})\s+(\d{1,2}:\d{2}|\d{4})\s(.+)$/.exec(ln);
    if (!m) continue;
    let name = m[8]; let target = null;
    if (m[1][0] === 'l') { const i = name.indexOf(' -> '); if (i > 0) { target = name.slice(i + 4); name = name.slice(0, i); } }
    if (name === '.' || name === '..') continue;
    const now = new Date();
    let year = /^\d{4}$/.test(m[7]) ? Number(m[7]) : now.getFullYear();
    const [hh, mm] = /:/.test(m[7]) ? m[7].split(':').map(Number) : [0, 0];
    let d = new Date(year, (MON[m[5]] || 1) - 1, Number(m[6]), hh, mm);
    if (!/^\d{4}$/.test(m[7]) && d - now > 86400000) d = new Date(year - 1, (MON[m[5]] || 1) - 1, Number(m[6]), hh, mm);
    entries.push({ name, dir: m[1][0] === 'd', link: m[1][0] === 'l', target, size: Number(m[4]), mtime: Math.floor(d / 1000), perms: m[1].slice(0, 10), owner: m[2] });
  }
  return entries;
}

// Two listings in one connection: `ls -lan` is formatted by sftp itself (C locale: dates parse
// on every server, also Solaris and Korean ones), `ls -la` only gives the owner names.
async function ls({ host, path: dir } = {}) {
  const h = findHost(host);
  const lines = [];
  if (dir) lines.push(['cd', R(dir)]);
  lines.push(['pwd'], ['ls', '-la'], ['ls', '-lan']);
  const out = await sftp(h, lines);
  const pm = /Remote working directory: (.*)/.exec(out);
  const i = out.lastIndexOf('sftp> ls -lan');
  const named = i > 0 ? out.slice(0, i) : '';
  const entries = parseLs(i > 0 ? out.slice(i) : out);
  const owners = new Map();
  for (const ln of named.split('\n')) {
    const t = ln.trim().split(/\s+/);
    if (t.length < 9 || !/^[dlcbps-][rwx-]/.test(t[0])) continue;
    for (const e of entries) if (ln.endsWith(' ' + e.name) || ln.includes(' ' + e.name + ' -> ')) owners.set(e.name, t[2]);
  }
  for (const e of entries) { e.owner = owners.get(e.name) || e.owner; e.name = unvisName(h, e.name); if (e.target) e.target = unvisName(h, e.target); }
  return { host: h.name, path: pm ? pm[1].trim() : (dir || '.'), entries, encoding: h.encoding || 'utf-8' };
}

function localFor(h, rpath) {
  const clean = path.posix.normalize('/' + rpath).replace(/^\/+/, '');
  if (!clean || clean.split('/').some((s) => s === '..')) throw new HttpError(400, 'bad path');
  return path.join(cacheDir(), h.name.replace(/[^\p{L}\p{N}_.@-]/gu, '_'), ...clean.split('/'));
}

async function statRemote(h, rpath) {
  const out = await sftp(h, [['ls', '-ln', R(rpath)]]); // one file: numbers only (owner as uid)
  const e = parseLs(out)[0];
  if (!e) throw new HttpError(404, 'not found: ' + rpath);
  return e;
}

// Copies a server file here. big: the user said yes to a file over 5 MB.
async function get({ host, path: rpath, big, overwrite } = {}) {
  const h = findHost(host);
  if (!rpath || !rpath.startsWith('/')) throw new HttpError(400, 'absolute server path needed');
  const st = await statRemote(h, rpath);
  if (st.dir) throw new HttpError(400, 'a folder');
  if (st.size > MAX) throw new HttpError(413, 'over 500 MB', { size: st.size });
  if (st.size > SMALL && !big) throw new HttpError(409, 'big file', { tooBig: true, size: st.size });
  const local = localFor(h, rpath);
  // Edits saved here but not put back (no network then): not overwritten unless asked.
  const was = info(local);
  if (!big && !overwrite && was && was.editable) {
    let mine = null; let orig = null;
    try { mine = await fsp.readFile(local); orig = await fsp.readFile(origOf(local)); } catch { /* one is missing */ }
    if ((mine && orig && Buffer.compare(mine, orig) !== 0) || was.pending) throw new HttpError(409, 'this copy has edits not on the server yet', { unpushed: true, local, pending: Boolean(was.pending), backup: was.lastBak || null });
  }
  await fsp.mkdir(path.dirname(local), { recursive: true });
  const tmp = local + '.fw-part';
  await sftp(h, [['get', R(rpath), L(tmp)]], transferMs(st.size, RUN_MS));
  await fsp.rename(tmp, local);
  if (st.size <= SMALL) { await fsp.mkdir(path.dirname(origOf(local)), { recursive: true, mode: 0o700 }); await fsp.copyFile(local, origOf(local)); }
  const meta = readJson(metaFile(), {});
  meta[local] = { host: h.name, path: rpath, size: st.size, got: Date.now(), editable: st.size <= SMALL, owner: st.owner, perms: st.perms, lastBak: was ? was.lastBak : undefined };
  writeJson(metaFile(), meta);
  return { local, size: st.size, editable: st.size <= SMALL, owner: st.owner, perms: st.perms };
}

function info(local) {
  const m = readJson(metaFile(), {})[local];
  return m ? { ...m, local } : null;
}

function setMeta(local, patch) {
  const meta = readJson(metaFile(), {});
  if (meta[local]) { meta[local] = { ...meta[local], ...patch }; writeJson(metaFile(), meta); }
}

// sftp prints bytes that are not text in this locale as \ooo (octal); back to bytes, then UTF-8,
// else EUC-KR (remembered for this server, so paths go back in EUC-KR).
function unvisName(h, name) {
  if (!/\\[0-7]{3}/.test(name)) return name;
  const bytes = [];
  for (let i = 0; i < name.length; i++) {
    const m = /^\\([0-7]{3})/.exec(name.slice(i, i + 4));
    if (m) { bytes.push(parseInt(m[1], 8)); i += 3; continue; }
    if (name[i] === '\\' && name[i + 1] === '\\') { bytes.push(0x5c); i++; continue; }
    for (const b of Buffer.from(name[i])) bytes.push(b);
  }
  const buf = Buffer.from(bytes);
  if (h.encoding !== 'euc-kr') { try { return UTF8.decode(buf); } catch { /* EUC-KR? */ } }
  try { const t = Legacy.decodeEucKr(buf, true); if (h.encoding !== 'euc-kr') { setPrefs({ name: h.name, encoding: 'euc-kr' }); h.encoding = 'euc-kr'; } return t; } catch { return name; }
}

// Folders a web server usually serves: no .bak next to files there.
const WEB_ROOT = /\/(webapps|htdocs|public_html|wwwroot|www|WebContent|webroot|docroot|ROOT|html|static|public|webhome|docs|autodeploy|applications|deployments|stage|servers\/[^/]+\/tmp)\//i; // + JEUS webhome, WebtoB docs, WebLogic

const stamp = () => { const d = new Date(); const p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`; };
const decodeText = (b) => { try { return UTF8.decode(b); } catch { try { return Legacy.decodeEucKr(b, true); } catch { return b.toString('utf8'); } } };

// Puts the local copy back, safely:
// 1. takes the server's current file; refused (409) if it is not the copy we opened (unless
//    force), except the half-written one our own cut-off upload left (pending);
// 2. leaves it on the server as <name>.fw-<time>.bak (the previous such backup is removed);
//    no backup possible (folder not writable): 409 unless noBackup;
// 3. puts the file (in place: owner and mode stay), reads it back and compares;
// 4. different, or the upload failed: puts the backup content back.
async function push({ local, force, noBackup, allowBeside } = {}) {
  const m = info(local);
  if (!m) throw new HttpError(404, 'not a server copy');
  if (!m.editable) throw new HttpError(400, 'big files are read only');
  const h = findHost(m.host);
  const work = path.join(path.dirname(origOf(local)), path.basename(origOf(local)));
  const now = work + '.now'; const back = work + '.back';
  const mine = await fsp.readFile(local);
  let cur = null;
  try { await sftp(h, [['get', R(m.path), L(now)]]); cur = await fsp.readFile(now); } catch (e) { if (e.status !== 404) throw e; }
  await fsp.rm(now, { force: true });
  if (!force) {
    let orig = null; try { orig = await fsp.readFile(origOf(local)); } catch { /* none */ }
    const same = cur && orig && Buffer.compare(cur, orig) === 0;
    const ours = m.pending && cur && cur.length <= mine.length && Buffer.compare(cur, mine.subarray(0, cur.length)) === 0;
    if (!same && !ours) throw new HttpError(409, 'the server file changed since it was opened', { remoteChanged: true, theirs: cur && cur.length <= SMALL ? decodeText(cur) : null, deleted: !cur });
  }
  // The backup is what the server has now (after a cut-off upload: the backup made before it).
  let bak = null; let backupWhere = null;
  const source = m.pending && m.lastBak ? null : cur;
  if (source && source.length) {
    // Default: the login account's home (~/.fw-backup), not next to the file: a .bak in a web
    // root (webapps, htdocs ...) can be downloaded by anyone. "beside" only outside web roots.
    const beside = h.backup === 'beside' && !WEB_ROOT.test(m.path);
    backupWhere = beside ? 'beside' : 'home';
    let flat = m.path.replace(/^\/+/, '').replace(/\//g, '__');
    if (Buffer.byteLength(flat) > 180) flat = crypto.createHash('sha1').update(m.path).digest('hex').slice(0, 12) + '__' + path.posix.basename(m.path); // names over 255 bytes fail
    bak = beside ? m.path + '.fw-' + stamp() + '.bak' : '.fw-backup/' + flat + '.' + stamp() + '.bak';
    await fsp.writeFile(back, source, { mode: 0o600 });
    let firstErr = null;
    try { await sftp(h, [...(beside ? [] : [['-mkdir', R('.fw-backup')]]), ['put', L(back), R(bak)]]); }
    catch (e) { firstErr = e; }
    // The home is full or not writable (a small /home): next to the file instead, unless that is
    // a web root (a .bak there can be downloaded).
    // Asked first: the path may be served by a web server the pattern does not know.
    if (firstErr && !beside && !WEB_ROOT.test(m.path)) {
      const bak2 = m.path + '.fw-' + stamp() + '.bak';
      if (!allowBeside) { await fsp.rm(back, { force: true }); throw new HttpError(409, 'no backup in the home: ' + firstErr.message, { backupFallback: bak2, reason: firstErr.message, diskFull: Boolean(firstErr.extra && firstErr.extra.diskFull) }); }
      try { await sftp(h, [['put', L(back), R(bak2)]]); bak = bak2; backupWhere = 'beside'; firstErr = null; } catch { /* the first error stands */ }
    }
    if (firstErr) { const e = firstErr;
      await fsp.rm(back, { force: true });
      // A full disk: the upload would fail the same way and leave the file cut short, with no
      // backup to go back to: never without a backup then.
      if (e.extra && e.extra.diskFull) throw new HttpError(507, 'the server disk is full: no backup, so not uploaded: ' + e.message, { backupFailed: true, diskFull: true, maybe: Boolean(e.extra.maybe) });
      if (!noBackup) throw new HttpError(409, 'no backup could be made on the server: ' + e.message, { backupFailed: true, perm: e.status === 403 });
      bak = null;
    }
    await fsp.rm(back, { force: true });
  } else if (m.pending && m.lastBak) bak = m.lastBak;
  setMeta(local, { pending: true, lastBak: bak || m.lastBak });
  try { await sftp(h, [['put', L(local), R(m.path)]], RUN_MS * 2); }
  catch (e) {
    if (e.status === 403) { // nothing changed on the server: the backup just made is not needed
      if (bak && bak !== m.lastBak) { try { await sftp(h, [['rm', R(bak)]]); } catch { /* leave it */ } }
      setMeta(local, { pending: false, lastBak: m.lastBak });
      throw new HttpError(403, e.message, { perm: true, owner: m.owner, perms: m.perms });
    }
    // The file may now be cut short (put truncates first): put the old content back at once,
    // over a new connection (works when the disk filled up or the line came back).
    let restored = false;
    if (cur) {
      try { await fsp.writeFile(back, cur, { mode: 0o600 }); await sftp(h, [['put', L(back), R(m.path)]]); await sftp(h, [['get', R(m.path), L(now)]]); restored = Buffer.compare(await fsp.readFile(now), cur) === 0; }
      catch { restored = false; }
      await fsp.rm(back, { force: true }); await fsp.rm(now, { force: true });
    }
    if (restored) setMeta(local, { pending: false });
    throw new HttpError(502, 'the upload did not finish: ' + e.message, { pending: !restored, restored, uploadFailed: true, backup: bak, backupWhere, diskFull: Boolean(e.extra && e.extra.diskFull), network: Boolean(e.extra && e.extra.network) });
  }
  // read it back
  let ok = false;
  try { await sftp(h, [['get', R(m.path), L(now)]]); ok = Buffer.compare(await fsp.readFile(now), mine) === 0; } catch { ok = false; }
  await fsp.rm(now, { force: true });
  if (!ok) {
    let restored = false;
    if (cur) { try { await fsp.writeFile(back, cur, { mode: 0o600 }); await sftp(h, [['put', L(back), R(m.path)]]); restored = true; } catch { /* still pending */ } await fsp.rm(back, { force: true }); }
    if (restored) setMeta(local, { pending: false });
    throw new HttpError(502, 'the file on the server did not match after the upload', { verifyFailed: true, restored, backup: bak, backupWhere });
  }
  await fsp.copyFile(local, origOf(local));
  // only the newest backup stays (the older one is removed after a good upload)
  if (bak && m.lastBak && m.lastBak !== bak) { try { await sftp(h, [['rm', R(m.lastBak)]]); } catch { /* gone already */ } }
  setMeta(local, { pending: false, lastBak: bak || m.lastBak });
  return { ok: true, host: m.host, path: m.path, backup: bak, backupWhere };
}

// Put files from this phone onto a server folder (a build's war, classes, JSPs): deploy.
// 1. Each file goes up under a hidden temporary name next to its target (".shop.war.fw-part":
//    a WAS does not deploy it) and is checked (size; content up to 20 MB) and given the mode of
//    the file it replaces (a new file: the mode of the folder's other files). The server's files
//    stay whole while this runs; a temp already up and the same (after a question) is reused.
// 2. Then, in ONE connection, for every file: the old one is moved to ~/.fw-backup and the temp
//    renamed into place, so there is no gap between the two renames. If the home cannot take the
//    backups (another disk), the old file is kept next to it as a hidden hard link and the temp
//    renamed over it in the same connection (asked first; never inside a served folder).
// A swap that fails puts the old files back.
const permOctal = (p) => { if (!/^[-dlcbps][rwxsStT-]{9}$/.test(p || '')) return null; let n = 0; const b = p.slice(1); for (let i = 0; i < 9; i++) if (b[i] !== '-' && b[i] !== 'S' && b[i] !== 'T') n |= 1 << (8 - i); return n.toString(8).padStart(3, '0'); };
// WAS deploy folders themselves (not served as documents); an app's own folder under them is
const DEPLOY_DIR = /\/(webapps|autodeploy|deployments|stage|deploy)\/?$/i;

const RETRY = { ms: 25000 }; // tests shorten it
// Every program the app runs on a server over ssh (the rest is SFTP). Audited servers see these
// in their logs: the settings text (ui/js/remote.js, "서버에서 명령 실행 안 함") and the public
// MANUAL-FLOW.md list them. remote-test counts the sshExec/sshSpawn calls, so a new one fails
// until this list and those two texts are brought up to date.
const SERVER_COMMANDS = {
  deploy: ['stat', 'sha256sum', 'shasum'], // owner names after a deploy; content check over 20 MB
  pcView: ['ls', 'stat', 'head', 'cut', 'tail', 'tmux', 'grep', 'sleep', 'printf', 'pwd', 'claude', 'pgrep', 'tr', 'readlink', 'kill', 'sed', 'date', 'uname'], // a PC session watched (pcwatch.js); taking one over into tmux: claude, and finding/stopping the CLI already running it (pgrep, tr, readlink, kill; date: how long ago its transcript changed); the connection check: uname (its system), claude --version
  keys: ['ssh-copy-id'], // run by the user in the terminal (not over the app's ssh)
};
const SSH_CALL_SITES = 12; // sshExec/sshSpawn calls in lib/*.js (remote-test checks)
const BIG_CHECK = 20 * 1024 * 1024; // up to this the uploaded copy is read back and compared

// Server folder listings for a deploy: dir -> entries by name ([] for a folder not there).
// ASCII folders in one connection (sftp prints "dir/name" for each); others one by one, as
// their printed names come back in the server's encoding.
async function listDirs(h, dirs) {
  const out = new Map();
  const plain = dirs.filter((d) => /^[\x20-\x7e]+$/.test(d));
  const other = dirs.filter((d) => !plain.includes(d));
  if (plain.length) {
    const txt = await sftp(h, plain.map((d) => ['-ls', '-lan', R(d)]));
    for (const d of plain) out.set(d, []);
    for (const e of parseLs(txt)) {
      const i = e.name.lastIndexOf('/');
      const d = i > 0 ? e.name.slice(0, i) : plain[0];
      if (out.has(d)) out.get(d).push({ ...e, name: e.name.slice(i + 1) });
    }
  }
  for (const d of other) {
    try { out.set(d, parseLs(await sftp(h, [['ls', '-lan', R(d)]])).map((e) => ({ ...e, name: e.name.split('/').pop() }))); }
    catch (e) { if (e.status === 404) out.set(d, []); else throw e; }
  }
  return out;
}

// Put files from this phone onto a server (a build's war, classes, JSPs, or a folder of them
// keeping their places under it): deploy.
// 1. All files go up in one connection under hidden temporary names next to their targets
//    (".shop.war.fw-part": a WAS does not deploy it); missing sub-folders are made. They are
//    checked (size; content up to 20 MB) and given the mode of the file they replace (a new
//    file: the usual mode of its folder). The server's files stay whole while this runs.
// 2. Then, in ONE connection, for every file: the old one moves to ~/.fw-backup and the temp
//    is renamed into place. If the home cannot take the backups (another disk), the old file is
//    kept next to it as a hidden hard link and the temp renamed over it (asked once per server;
//    never inside a served folder); without hard links, two renames, still one connection.
// Any failure puts every file back as it was (old versions in place, new files gone) and
// checks that by listing again; what could not be put back is named.
// Hidden backups kept next to deployed files (home on another disk), by server: listed and
// removed with the ~/.fw-backup ones; a deploy removes the previous one of the same file.
const besideFile = () => path.join(stateDir(), 'beside-backups.json');
const besideList = (host) => (readJson(besideFile(), {})[host] || []);
function besideSet(host, list) { const all = readJson(besideFile(), {}); all[host] = [...new Set(list)].slice(-2000); writeJson(besideFile(), all); }
// temporary uploads a dropped line left on a server (shown with the backups to be removed)
const tempsFile = () => path.join(stateDir(), 'deploy-temps.json');
const tempList = (host) => (readJson(tempsFile(), {})[host] || []);
function tempSet(host, list) { const all = readJson(tempsFile(), {}); all[host] = [...new Set(list)].slice(-500); writeJson(tempsFile(), all); }
const UPLOAD_RETRY_MAX = 50 * 1024 * 1024; // a bigger upload is not sent again by itself after a drop (data, time): asked
function sha256File(f) { return new Promise((res, rej) => { const h = crypto.createHash('sha256'); fs.createReadStream(f).on('error', rej).on('data', (d) => h.update(d)).on('end', () => res(h.digest('hex'))); }); }

// An upload the app follows (jobId from the app): how much is on the server so far (the temp
// files' sizes, read every few seconds while it is a big one), and a cancel that stops the
// transfer and takes the temps away; never once the swap has begun.
const UPLOADS = new Map();
const JOB_OK = /^[\w-]{8,40}$/;
function uploadProgress({ id } = {}) {
  const j = UPLOADS.get(String(id || ''));
  if (!j) return { known: false };
  return { known: true, total: j.total, sent: j.sent, phase: j.phase, ms: Date.now() - j.started, canceled: j.canceled };
}
function uploadCancel({ id } = {}) {
  const j = UPLOADS.get(String(id || ''));
  if (!j) throw new HttpError(404, 'no such upload');
  if (j.phase === 'swap' || j.phase === 'done') return { ok: false, phase: j.phase }; // too late: the files are being put in place
  j.canceled = true;
  try { if (j.proc && j.proc.exitCode === null) j.proc.kill('SIGTERM'); } catch { /* gone */ }
  return { ok: true };
}
// Folders made by a try that stopped at a question with its temps kept (no hard links, no backup in
// the home): the try after the user's answer finds them there already, and still reports them made.
const MADE_KEPT = new Map();
async function upload(opts = {}) {
  const jobId = JOB_OK.test(String(opts.jobId || '')) ? opts.jobId : null;
  const job = jobId ? { total: 0, sent: 0, phase: 'prepare', started: Date.now(), canceled: false, proc: null } : null;
  if (job) UPLOADS.set(jobId, job);
  const key = String(opts.host) + '\n' + (String(opts.rdir || '').replace(/\/+$/, '') || '/');
  try {
    const r = await uploadRun(opts, job);
    const kept = MADE_KEPT.get(key); MADE_KEPT.delete(key);
    if (r && r.ok && kept && Date.now() - kept.at < 3600000) r.made = [...new Set([...kept.made, ...(r.made || [])])].sort((a, b) => a.length - b.length);
    return r;
  } catch (e) {
    if (e && e.extra && e.extra.tempsKept && e.extra.made && e.extra.made.length) MADE_KEPT.set(key, { made: [...e.extra.made], at: Date.now() });
    throw e;
  } finally { if (job) { job.phase = 'done'; clearInterval(job.timer); setTimeout(() => UPLOADS.delete(jobId), 60000).unref?.(); } }
}
async function uploadRun({ host, local, locals, base, rdir, allowBeside, gapOk, changedOnly } = {}, job = null) {
  const h = findHost(host);
  if (!rdir || !String(rdir).startsWith('/')) throw new HttpError(400, 'absolute server folder needed');
  const files = (locals && locals.length ? locals : [local]).filter(Boolean);
  if (!files.length || files.length > 3000) throw new HttpError(400, files.length + ' files: up to 3000 at a time. Deploy the sub-folders one by one, or the war');
  const top = String(rdir).replace(/\/+$/, '') || '/';
  const items = [];
  let total = 0;
  for (const f of files) {
    const st = await fsp.stat(f);
    if (!st.isFile()) throw new HttpError(400, 'a file only: ' + f);
    if (st.size > MAX) throw new HttpError(413, 'over 500 MB: ' + f);
    let rel = path.basename(f);
    if (base) { rel = path.relative(base, f).split(path.sep).join('/'); if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new HttpError(400, 'not under the folder: ' + f); }
    const rpath = path.posix.join(top, rel);
    if (items.some((x) => x.rpath === rpath)) throw new HttpError(400, 'two files for ' + rpath);
    const d = path.posix.dirname(rpath); const name = path.posix.basename(rpath);
    items.push({ local: f, name, d, size: st.size, lmtime: st.mtimeMs, rpath, temp: d + '/.' + name + '.fw-part' });
    total += st.size;
  }
  const dirs = [...new Set(items.map((it) => it.d))];
  let ls;
  // the folders between the chosen one and the files too (for folders the phone no longer has)
  const between = new Set([top, ...dirs]);
  if (base) for (const d of dirs) for (let x = path.posix.dirname(d); x.startsWith(top + '/'); x = path.posix.dirname(x)) between.add(x);
  ls = await listDirs(h, [...between]);
  if (!(ls.get(top) || []).length && !(await statRemote(h, top).catch(() => null))) throw new HttpError(404, 'no such server folder: ' + top);
  const at = (m, d, n) => (m.get(d) || []).find((x) => x.name === n);
  // folders to make (below the chosen one), parents first
  const mk = [];
  for (const d of dirs) for (let x = d; x !== top && x.startsWith(top + '/') && !(ls.get(x) || []).length; x = path.posix.dirname(x)) if (!mk.includes(x)) mk.push(x);
  for (const x of mk) { const p = at(ls, path.posix.dirname(x), path.posix.basename(x)); if (p && !p.dir) throw new HttpError(409, 'a file is where a folder should be: ' + x); }
  mk.sort((a, b) => a.length - b.length);
  const usualOf = (d) => { const m = {}; for (const e of ls.get(d) || []) if (!e.dir && !e.link && !e.name.startsWith('.')) { const o = permOctal(e.perms); if (o) m[o] = (m[o] || 0) + 1; } return Object.entries(m).sort((a, b) => b[1] - a[1])[0]?.[0] || null; };
  const topUsual = usualOf(top) || '644';
  for (const it of items) {
    const e = at(ls, it.d, it.name);
    if (e && e.dir) throw new HttpError(409, 'a folder of that name is there: ' + it.rpath);
    it.had = e || null; it.mode = (e && permOctal(e.perms)) || usualOf(it.d) || topUsual;
  }
  // a folder: files on the server that are not in it (old classes left behind), shown
  const serverOnly = [];
  if (base) for (const d of between) for (const e of ls.get(d) || []) {
    if (e.link || e.name.startsWith('.')) continue;
    const full = d + '/' + e.name;
    if (e.dir) { if (!items.some((it) => it.d === full || it.d.startsWith(full + '/'))) serverOnly.push(full + '/'); } // a whole folder the phone does not have
    else if (!items.some((it) => it.d === d && it.name === e.name)) serverOnly.push(full);
  }
  // only the changed ones: a file is skipped only when the server's copy has the same content
  // (read back and compared; never by time, as server clocks drift, nor by size alone).
  // Over 20 MB it is always sent.
  let skipped = 0; let compared = null;
  if (changedOnly) {
    const same = new Set();
    const cand = items.filter((it) => it.had && it.had.size === it.size && it.size <= BIG_CHECK);
    if (cand.length) {
      const cd = path.join(stateDir(), 'deploy-same-' + process.pid + '-' + Math.random().toString(36).slice(2));
      try {
        await fsp.mkdir(cd, { recursive: true, mode: 0o700 });
        await sftp(h, cand.map((it, i) => ['-get', R(it.rpath), L(path.join(cd, String(i)))]), transferMs(cand.reduce((n, it) => n + it.size, 0)));
        for (let i = 0; i < cand.length; i++) {
          const got = await fsp.readFile(path.join(cd, String(i))).catch(() => null);
          if (got && Buffer.compare(got, await fsp.readFile(cand[i].local)) === 0) same.add(cand[i]);
        }
      } catch { /* none skipped */ } finally { await fsp.rm(cd, { recursive: true, force: true }); }
    }
    const keep = items.filter((it) => !same.has(it));
    skipped = items.length - keep.length;
    compared = { n: cand.length, bytes: cand.reduce((n, it) => n + it.size, 0) };
    items.splice(0, items.length, ...keep);
    if (!items.length) return { ok: true, host: h.name, files: [], skipped, compared, serverOnly: serverOnly.slice(0, 200), serverOnlyCount: serverOnly.length, made: [] };
    for (let i = mk.length - 1; i >= 0; i--) if (!items.some((it) => it.d === mk[i] || it.d.startsWith(mk[i] + '/'))) mk.splice(i, 1);
  }
  const dirsNow = [...new Set(items.map((it) => it.d))];
  // A dropped line is tried again for a few seconds before giving up
  // (a phone moving from Wi-Fi to LTE or through a tunnel takes 10-30 s; a company VPN may need reconnecting by hand).
  const isNet = (e) => Boolean(e && e.extra && e.extra.network);
  const withRetry = async (fn) => { const until = Date.now() + RETRY.ms; for (;;) { try { return await fn(); } catch (e) { if (Date.now() >= until || !isNet(e)) throw e; await new Promise((r) => setTimeout(r, 1000)); } } };
  // the temporary files (and folders made for them) taken away; false when the server could not be reached
  const dropTemps = async () => { try { await withRetry(() => sftp(h, [...items.map((it) => ['-rm', R(it.temp)]), ...[...mk].reverse().map((x) => ['-rmdir', R(x)])])); return true; } catch (e) { return !isNet(e); } };
  const listAll = () => listDirs(h, dirsNow);
  // the line dropped before anything was swapped: the server files were never touched
  const droppedBefore = async (e, phase) => {
    const gone = await dropTemps();
    if (!gone) tempSet(h.name, [...tempList(h.name), ...items.map((it) => it.temp)]);
    return new HttpError(502, (phase === 'upload' ? 'the line dropped during the upload' : 'the line dropped after the upload, before the swap') + '; the server files were not changed: ' + e.message,
      { network: true, uploadFailed: true, restored: true, phase, tempLeft: !gone, temps: gone ? [] : items.map((it) => it.temp), bytes: total });
  };
  // 1. temps up in one connection (a temp left by an asked-about try is reused when the same)
  // (reused only when the same size and put up after this file was made; small ones are compared anyway)
  const reuse = new Set(allowBeside || gapOk ? items.filter((it) => { const e = at(ls, it.d, '.' + it.name + '.fw-part'); return e && e.size === it.size && e.mtime * 1000 + 60000 >= it.lmtime; }) : []);
  const puts = items.filter((it) => !reuse.has(it));
  // (a dropped line: the upload is started again for a few seconds; a put writes the temp from the start)
  const canceled = () => new HttpError(409, 'the upload was canceled; the server files were not changed', { canceled: true, uploadFailed: true, restored: true });
  // what is really sent: temps already up from an asked-about try are not put again (the bar reaches the end)
  const sendTotal = puts.reduce((n, it) => n + it.size, 0);
  if (job) {
    job.total = sendTotal; job.phase = 'upload';
    // How far it is, counted here without logging in to the server again (an audited server logs
    // every login): what the local sftp process has read so far (/proc/<pid>/io, Linux and Android).
    // Elsewhere nothing is counted (no listing every few seconds).
    // (what sftp has read runs ahead of what the server got by its buffers, a few MB at most)
    if (sendTotal > 2 * 1024 * 1024) job.timer = setInterval(() => {
      const pid = job.proc && job.proc.pid; if (!pid) return;
      try { const m = /^rchar:\s*(\d+)/m.exec(fs.readFileSync('/proc/' + pid + '/io', 'utf8')); if (m) job.sent = Math.min(sendTotal, Number(m[1])); } catch { /* gone, or no /proc here */ }
    }, 2000);
  }
  const putAll = () => { if (job && job.canceled) throw canceled(); return sftp(h, [...mk.map((x) => ['-mkdir', R(x)]), ...puts.map((it) => ['put', L(it.local), R(it.temp)])], transferMs(total), job ? (p) => { job.proc = p; } : undefined); };
  try { await (total <= UPLOAD_RETRY_MAX ? withRetry(putAll) : putAll()); }
  catch (e) {
    if (job) clearInterval(job.timer);
    if (job && job.canceled) { await dropTemps(); throw canceled(); }
    if (isNet(e)) throw await droppedBefore(e, 'upload');
    await dropTemps(); throw new HttpError(e.status === 403 ? 403 : 502, 'the upload did not finish: ' + e.message, { uploadFailed: true, restored: true, perm: e.status === 403 });
  }
  if (job) { clearInterval(job.timer); job.sent = sendTotal; if (job.canceled) { await dropTemps(); throw canceled(); } job.phase = 'verify'; }
  let netErr = null;
  let bad = await (async () => {
    let now;
    try { now = await withRetry(listAll); } catch (e) { if (isNet(e)) { netErr = e; return null; } throw e; }
    for (const it of items) { const e = at(now, it.d, '.' + it.name + '.fw-part'); if (!e || e.size !== it.size) return it.name; }
    const small = items.filter((it) => it.size <= BIG_CHECK);
    if (!small.length) return null;
    const cd = path.join(stateDir(), 'deploy-check-' + process.pid + '-' + Math.random().toString(36).slice(2));
    try {
      await fsp.mkdir(cd, { recursive: true, mode: 0o700 });
      await withRetry(() => sftp(h, small.map((it, i) => ['get', R(it.temp), L(path.join(cd, String(i)))]), transferMs(total)));
      for (let i = 0; i < small.length; i++) if (Buffer.compare(await fsp.readFile(path.join(cd, String(i))), await fsp.readFile(small[i].local)) !== 0) return small[i].name;
      return null;
    } catch (e) { if (isNet(e)) { netErr = e; return null; } return small[0].name; } finally { await fsp.rm(cd, { recursive: true, force: true }); }
  })();
  // over 20 MB: the server's own sha256sum when commands are allowed there (otherwise, and on a
  // server without the tool, the size only)
  if (!bad && !netErr && !h.noShell) {
    for (const it of items.filter((x) => x.size > BIG_CHECK)) {
      let r;
      // ssh-runs: sha256sum shasum (SERVER_COMMANDS; remote-test checks)
      try { r = await withRetry(() => sshExec(h.name, 'sha256sum -- ' + shq(it.temp) + ' 2>/dev/null || shasum -a 256 -- ' + shq(it.temp), Math.round(Math.max(RUN_MS, 60000 + it.size / 20000)))); }
      catch (e) { if (isNet(e)) { netErr = e; break; } continue; }
      const m = /^([0-9a-f]{64})\b/.exec(String(r.out || '').trim()); if (!m) continue;
      if (m[1] !== await sha256File(it.local)) { bad = it.name; break; }
      it.hashOk = true;
    }
  }
  if (netErr) throw await droppedBefore(netErr, 'verify');
  if (job && job.canceled) { await dropTemps(); throw canceled(); }
  if (job) job.phase = 'swap';
  if (bad) { await dropTemps(); throw new HttpError(502, 'the file on the server is not the same after the upload: ' + bad, { verifyFailed: true, restored: true }); }
  try { await sftp(h, items.map((it) => ['-chmod', it.mode, R(it.temp)])); } catch { /* shown below */ }

  // every file back as it was; returns the ones that are not
  const listRetry = () => withRetry(listAll);
  const rollback = async (bakOf) => {
    const now = await listRetry().catch(() => null);
    if (!now) return items.filter((it) => it.had);
    const lines = [];
    for (const it of items) {
      const cur = at(now, it.d, it.name); const tmp = at(now, it.d, '.' + it.name + '.fw-part'); const bak = bakOf(it);
      const swapped = Boolean(cur && !tmp);
      // a new file in place goes back to its temporary name (another way may be tried with it)
      if (!it.had) { if (swapped) lines.push(['-rename', R(it.rpath), R(it.temp)]); continue; }
      if (!cur) lines.push(['-rename', R(bak), R(it.rpath)]); // moved away, not swapped
      // new one in place: kept as the temp (a link), the old one renamed straight over it, so
      // the file is never missing
      else if (swapped) lines.push(['-ln', R(it.rpath), R(it.temp)], ['-rename', R(bak), R(it.rpath)]);
      else lines.push(['-rm', R(bak)]); // not swapped: the old one is still in place (a link to it goes)
    }
    if (lines.length) await sftp(h, lines).catch(() => {});
    const after = await listRetry().catch(() => null);
    if (!after) return items.filter((it) => it.had);
    return items.filter((it) => { const e = at(after, it.d, it.name); return it.had ? !e || e.size !== it.had.size || e.mtime !== it.had.mtime : Boolean(e); });
  };
  const notBack = (left, e) => new HttpError(502, 'the swap failed and ' + left.length + ' file(s) are not as they were: ' + e.message, { uploadFailed: true, restored: false, files: left.map((it) => it.rpath), backup: left.map((it) => it.homeBak || it.besideBak).filter(Boolean).join(', ') });

  // 2. the swap, in one connection
  const flat = (rp) => { let f = rp.replace(/^\/+/, '').replace(/\//g, '__'); if (Buffer.byteLength(f) > 180) f = crypto.createHash('sha1').update(rp).digest('hex').slice(0, 12) + '__' + path.posix.basename(rp); return f; };
  const t = stamp();
  for (const it of items) if (it.had) it.homeBak = '.fw-backup/' + flat(it.rpath) + '.' + t + '.bak';
  let where = 'home'; let oldRemoved = 0;
  const remembered = Boolean(h.deployBeside);
  // Each old file is first hard-linked as its backup, then the temp renamed over it: at no
  // moment is the file missing (a WAS watching the folder, or a line cut halfway, never sees a
  // gap). Links first, renames after, so the files change as close together as they can.
  // Servers without hard links (no hardlink@openssh.com): the old file is moved, then the temp.
  const swapLines = (bakOf, how) => [
    ...items.filter((it) => it.had).map((it) => (how === 'link' ? ['ln', R(it.rpath), R(bakOf(it))] : ['rename', R(it.rpath), R(bakOf(it))])),
    ...(how === 'link' ? items.map((it) => ['rename', R(it.temp), R(it.rpath)]) : []),
  ];
  const moveLines = (bakOf) => { const out = []; for (const it of items) { if (it.had) out.push(['rename', R(it.rpath), R(bakOf(it))]); out.push(['rename', R(it.temp), R(it.rpath)]); } return out; };
  // Hard links refused: not supported, or Linux's protected_hardlinks (an old file owned by
  // another account, e.g. tomcat's war, cannot be linked by this one). Then the only way is to
  // move the old file and rename the temp, with a moment without the file: asked first (gapOk).
  const noLinks = (e) => /does not support|hardlink|\blink [^\n]*(Permission denied|Operation not permitted)/i.test(e.message || '');
  const gapAsk = async (e, bakOf, extra = {}) => {
    const left = await rollback(bakOf);
    if (left.length) throw notBack(left, e);
    const why = (e.message || '').split('\n').find((l) => /link/i.test(l)) || e.message;
    return new HttpError(409, 'the server does not let this account hard-link the old file(s) (' + why.trim() + '); replacing them leaves a moment without the file', { linkRefused: true, reason: why.trim(), tempsKept: true, made: mk, ...extra });
  };
  let gap = false;
  const lineDropped = async (e, bakOf) => {
    const left = await rollback(bakOf);
    if (left.length) throw notBack(left, e);
    const gone = await dropTemps();
    if (!gone) tempSet(h.name, [...tempList(h.name), ...items.map((it) => it.temp)]);
    return new HttpError(502, 'the line dropped during the swap; every file is as it was before: ' + e.message, { network: true, uploadFailed: true, restored: true, phase: 'swap', tempLeft: !gone, temps: gone ? [] : items.map((it) => it.temp), bytes: total });
  };
  try {
    if (remembered && !allowBeside) throw new HttpError(507, 'beside chosen for this server');
    try { await sftp(h, [['-mkdir', R('.fw-backup')], ...(items.some((it) => it.had) ? swapLines((it) => it.homeBak, 'link') : items.map((it) => ['rename', R(it.temp), R(it.rpath)]))]); } catch (e) {
      if (!noLinks(e)) throw e;
      if (!gapOk) throw await gapAsk(e, (it) => it.homeBak);
      const left = await rollback((it) => it.homeBak);
      if (left.length) throw notBack(left, e);
      await sftp(h, [['-mkdir', R('.fw-backup')], ...moveLines((it) => it.homeBak)]);
      gap = true;
    }
  } catch (e) {
    if (e.extra && e.extra.linkRefused) throw e;
    if (e.extra && e.extra.network) throw await lineDropped(e, (it) => it.homeBak);
    if (e.status !== 507 || !remembered) {
      const left = await rollback((it) => it.homeBak);
      if (left.length) throw notBack(left, e);
    }
    if (/rename[^\n]*Permission denied/i.test(e.message)) { await dropTemps(); throw new HttpError(403, 'the server folder is not writable for this account: ' + e.message, { perm: true }); }
    if (!items.some((it) => it.had)) { await dropTemps(); throw new HttpError(502, 'the new file(s) could not be put in place: ' + e.message, { uploadFailed: true, restored: true }); }
    // the home cannot take the backups: hidden backups next to the files, asked first, and
    // never in a folder a web server shows (an app's own folder under webapps is one)
    const served = items.filter((it) => it.had && WEB_ROOT.test(it.d + '/') && !DEPLOY_DIR.test(it.d));
    if (served.length) { await dropTemps(); throw new HttpError(409, 'no backup could be made in the home and this folder is served by a web server: ' + served[0].d, { backupFailed: true }); }
    for (const it of items) if (it.had) it.besideBak = it.d + '/.' + it.name + '.fw-' + t + '.bak';
    if (!allowBeside && !remembered) throw new HttpError(409, 'no backup in the home: ' + e.message, { backupFallback: items.filter((it) => it.had).map((it) => it.besideBak).slice(0, 5).join(', ') + (items.filter((it) => it.had).length > 5 ? ' …' : ''), reason: e.message, tempsKept: true, made: mk });
    let done = false; let last = e;
    for (const how of ['link', 'move']) {
      const lines = how === 'link' ? swapLines((it) => it.besideBak, 'link') : moveLines((it) => it.besideBak);
      if (how === 'move' && noLinks(last) && !gapOk) throw await gapAsk(last, (it) => it.besideBak, { beside: true });
      try { await sftp(h, lines); done = true; if (how === 'move') gap = true; break; } catch (e2) {
        if (e2.extra && e2.extra.network) throw await lineDropped(e2, (it) => it.besideBak);
        last = e2;
        const left = await rollback((it) => it.besideBak);
        if (left.length) throw notBack(left, e2);
      }
    }
    if (!done) { await dropTemps(); throw new HttpError(502, 'the new file(s) could not be put in place: ' + last.message, { uploadFailed: true, restored: true }); }
    where = 'beside';
    if (allowBeside && !remembered) setPrefs({ name: h.name, deployBeside: true });
    // older hidden backups of these files go: two each are kept (the one just made and the one
    // before it, so two bad deploys in a row still leave the last good version)
    const now = await listAll().catch(() => new Map());
    const old = [];
    for (const it of items) if (it.had) {
      const pre = '.' + it.name + '.fw-';
      const mine = (now.get(it.d) || []).filter((e) => !e.dir && e.name.startsWith(pre) && /\.fw-\d{8}-\d{6}\.bak$/.test(e.name)).map((e) => it.d + '/' + e.name).filter((x) => x !== it.besideBak).sort().reverse();
      old.push(...mine.slice(1));
    }
    if (old.length) await sftp(h, old.map((x) => ['-rm', R(x)])).catch(() => {});
    besideSet(h.name, [...besideList(h.name).filter((x) => !old.includes(x)), ...items.filter((it) => it.had).map((it) => it.besideBak)]);
    oldRemoved = old.length;
  }
  const after = await listAll().catch(() => new Map());
  { const tl = tempList(h.name); if (tl.length) tempSet(h.name, tl.filter((x) => !items.some((it) => it.temp === x))); } // put in place: no longer left over
  const res = items.map((it) => { const now = at(after, it.d, it.name); return { path: it.rpath, size: it.size, replaced: Boolean(it.had), backup: it.had ? (where === 'home' ? it.homeBak : it.besideBak) : null, mode: it.mode, modeOk: Boolean(now && permOctal(now.perms) === it.mode), ownerChanged: Boolean(it.had && now && it.had.owner !== now.owner), owner: now && now.owner, oldOwner: it.had && it.had.owner, checked: it.size <= BIG_CHECK ? 'content' : it.hashOk ? 'sha256' : 'size' }; });
  // owners by name, not number (the listings above are numeric; sftp gives numbers for one file
  // too): the new file, and the backup, which still belongs to the old owner. One ssh command
  // (stat), only when an owner changed and the server allows commands (setting noShell). Each
  // answer carries a marker, so a login script that prints something cannot shift the names.
  const changed = res.filter((r) => r.ownerChanged);
  if (changed.length && !h.noShell) {
    try {
      const paths = changed.flatMap((r) => [r.path, ...(r.backup ? [r.backup.startsWith('/') ? r.backup : '$HOME/' + r.backup] : [])]);
      const script = paths.map((x, k) => `printf '@@O${k}<:>%s\\n' "$(stat -c %U ${x.startsWith('$HOME/') ? '"$HOME"/' + shq(x.slice(6)) : shq(x)} 2>/dev/null)"`).join('; ');
      const got = new Map();
      // ssh-runs: stat printf (SERVER_COMMANDS; remote-test checks)
      for (const l of (await sshExec(h.name, script, 30000)).out.split('\n')) { const m = /^@@O(\d+)<:>(.*)$/.exec(l); if (m && m[2].trim()) got.set(Number(m[1]), m[2].trim()); }
      let k = 0;
      for (const r of changed) { r.ownerName = got.get(k++) || null; if (r.backup) r.oldOwnerName = got.get(k++) || null; }
    } catch { /* numbers then */ }
  }
  const one = res[0];
  return { ok: true, host: h.name, files: res, made: mk, skipped, compared, serverOnly: serverOnly.slice(0, 200), serverOnlyCount: serverOnly.length, oldBackupsRemoved: oldRemoved, backupWhere: res.some((r) => r.backup) ? where : null, gap, modeFailed: res.filter((r) => !r.modeOk).map((r) => r.path), ...(res.length === 1 ? one : {}) };
}

// The backups in ~/.fw-backup of a server (newest first), and removing chosen ones.
async function backups({ host } = {}) {
  const h = findHost(host);
  let out = '';
  try { out = await sftp(h, [['ls', '-ln', R('.fw-backup')]]); } catch (e) { if (e.status !== 404) throw e; }
  const items = parseLs(out).filter((e) => !e.dir).map((e) => ({ name: unvisName(h, e.name.replace(/^.*\//, '')), size: e.size, mtime: e.mtime }));
  // the hidden ones next to deployed files (still there)
  const kept = besideList(h.name);
  if (kept.length) {
    const ls = await listDirs(h, [...new Set(kept.map((x) => path.posix.dirname(x)))]).catch(() => new Map());
    const live = [];
    for (const x of kept) { const e = (ls.get(path.posix.dirname(x)) || []).find((y) => y.name === path.posix.basename(x)); if (e) { live.push(x); items.push({ name: x, size: e.size, mtime: e.mtime, beside: true }); } }
    if (live.length !== kept.length) besideSet(h.name, live);
  }
  // temporary uploads a dropped line left (still there)
  const temps = tempList(h.name);
  if (temps.length) {
    const ls = await listDirs(h, [...new Set(temps.map((x) => path.posix.dirname(x)))]).catch(() => new Map());
    const live = [];
    for (const x of temps) { const e = (ls.get(path.posix.dirname(x)) || []).find((y) => y.name === path.posix.basename(x)); if (e) { live.push(x); items.push({ name: x, size: e.size, mtime: e.mtime, temp: true }); } }
    if (live.length !== temps.length) tempSet(h.name, live);
  }
  return { host: h.name, items: items.sort((a, b) => b.mtime - a.mtime) };
}

async function removeBackups({ host, names } = {}) {
  const h = findHost(host);
  if (!Array.isArray(names) || !names.length) throw new HttpError(400, 'names needed');
  const kept = besideList(h.name);
  const temps = tempList(h.name);
  for (const n of names) if (typeof n !== 'string' || !((/\.bak$/.test(n) && (!n.includes('/') || kept.includes(n))) || (/\.fw-part$/.test(n) && temps.includes(n)))) throw new HttpError(400, 'bad backup name: ' + n);
  await sftp(h, names.map((n) => ['rm', R(n.startsWith('/') ? n : '.fw-backup/' + n)]));
  besideSet(h.name, kept.filter((x) => !names.includes(x)));
  if (temps.length) tempSet(h.name, temps.filter((x) => !names.includes(x)));
  return { ok: true, removed: names.length };
}

module.exports = { RETRY, SERVER_COMMANDS, SSH_CALL_SITES, transferMs, uploadProgress, uploadCancel, sshExec, sshSpawn, shq, upload, backups, removeBackups, hosts, addHost, removeHost, setPrefs, login, logout, hostKeyProbe, hostKeyAccept, makeKey, ls, get, push, info, parseLs, cacheDir, configHosts, q, batch, R, L, sshArgs };
