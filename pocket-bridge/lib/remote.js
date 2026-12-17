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
const { execFile } = require('child_process');
const { CONFIG, HttpError, ROOTS, inRoots } = require('./core');

const SMALL = 5 * 1024 * 1024; // bigger asks first
const MAX = 500 * 1024 * 1024;
const RUN_MS = 60000;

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
  const out = []; let cur = null;
  for (const raw of text.split('\n')) {
    const ln = raw.trim(); if (!ln || ln.startsWith('#')) continue;
    const m = /^(\w+)\s*=?\s*(.*)$/.exec(ln); if (!m) continue;
    const k = m[1].toLowerCase(); const v = m[2].trim();
    if (k === 'host') { cur = null; for (const n of v.split(/\s+/)) if (!/[*?!]/.test(n)) { cur = { name: n, host: n, from: 'config' }; out.push(cur); } }
    else if (k === 'match') cur = null;
    else if (cur && k === 'hostname') cur.hostName = v;
    else if (cur && k === 'user') cur.user = v;
    else if (cur && k === 'port') cur.port = Number(v);
  }
  return out;
}

const NAME_OK = /^[\p{L}\p{N}_.@-][\p{L}\p{N}_.@ -]{0,63}$/u; // Korean names too
const HOST_OK = /^[\w.:\-[\]]{1,255}$/;
const USER_OK = /^[\w.@-]{1,64}$/;

function hosts() {
  const saved = readJson(hostsFile(), []).map((x) => ({ ...x, from: 'app' }));
  const cfg = configHosts().filter((c) => !saved.some((s) => s.name === c.name));
  const key = keyInfo();
  return { hosts: [...saved, ...cfg], key, cache: cacheDir() };
}

function addHost({ name, host, user, port } = {}) {
  name = String(name || host || '').trim(); host = String(host || '').trim(); user = String(user || '').trim();
  port = port ? Number(port) : 22;
  if (!NAME_OK.test(name) || !HOST_OK.test(host) || (user && !USER_OK.test(user)) || !(port > 0 && port < 65536)) throw new HttpError(400, 'bad server: name, host, user or port');
  const list = readJson(hostsFile(), []).filter((x) => x.name !== name);
  list.push({ name, host, user: user || undefined, port });
  writeJson(hostsFile(), list);
  return { ok: true };
}

function removeHost({ name } = {}) {
  writeJson(hostsFile(), readJson(hostsFile(), []).filter((x) => x.name !== name));
  return { ok: true };
}

function findHost(name) {
  const h = hosts().hosts.find((x) => x.name === name);
  if (!h) throw new HttpError(404, 'unknown server: ' + name);
  return h;
}

// ---------------------------------------------------------------- key

function keyInfo() {
  for (const k of ['id_ed25519', 'id_ecdsa', 'id_rsa']) {
    const f = path.join(sshDir(), k + '.pub');
    try { return { exists: true, file: f, pub: fs.readFileSync(f, 'utf8').trim() }; } catch { /* next */ }
  }
  return { exists: false };
}

// A key for this phone, without a passphrase (the bridge cannot type one): ~/.ssh/id_ed25519.
async function makeKey() {
  const k = keyInfo(); if (k.exists) return k;
  const dir = sshDir();
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  const r = await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'fieldwind@' + os.hostname(), '-f', path.join(dir, 'id_ed25519')], null, RUN_MS);
  if (r.code) throw new HttpError(500, 'ssh-keygen: ' + r.err.trim());
  return keyInfo();
}

// ---------------------------------------------------------------- sftp

function run(cmd, args, input, ms) {
  return new Promise((resolve) => {
    const p = execFile(cmd, args, { timeout: ms, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C.UTF-8' } }, (err, out, errOut) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, out: String(out || ''), err: String(errOut || (err && err.code === 'ENOENT' ? cmd + ' is not installed (pkg install openssh)' : err ? err.message : '')) });
    });
    if (input != null) p.stdin.end(input); else p.stdin.end();
  });
}

// One quoted argument for the sftp batch language.
function q(p) {
  if (/[\n\r\0]/.test(p)) throw new HttpError(400, 'bad path');
  return '"' + p.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

function sshArgs(h) {
  const a = [];
  if (process.env.POCKET_SSH_DIR) { const d = sshDir(); a.push('-F', fs.existsSync(path.join(d, 'config')) ? path.join(d, 'config') : '/dev/null', '-o', 'UserKnownHostsFile=' + path.join(d, 'known_hosts'), '-o', 'IdentitiesOnly=yes'); for (const k of ['id_ed25519', 'id_ecdsa', 'id_rsa']) if (fs.existsSync(path.join(d, k))) a.push('-i', path.join(d, k)); }
  a.push('-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', '-o', 'StrictHostKeyChecking=accept-new', '-o', 'ServerAliveInterval=15');
  if (h.from === 'app') { if (h.port && h.port !== 22) a.push('-o', 'Port=' + h.port); if (h.user) a.push('-o', 'User=' + h.user); }
  return a;
}

async function sftp(h, lines, ms = RUN_MS) {
  const r = await run('sftp', ['-b', '-', ...sshArgs(h), h.from === 'app' ? h.host : h.name], lines.join('\n') + '\n', ms);
  if (r.code) {
    const msg = (r.err || r.out).split('\n').filter((l) => l && !/^sftp>/.test(l)).slice(-4).join('\n').trim() || 'sftp failed';
    if (/Permission denied|publickey|Too many authentication/i.test(msg)) throw new HttpError(401, msg, { auth: true });
    if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(msg)) throw new HttpError(502, msg, { hostKey: true });
    if (/No such file|not found/i.test(msg)) throw new HttpError(404, msg);
    if (/Could not resolve|Connection (refused|timed out)|Network is unreachable|timed out/i.test(msg)) throw new HttpError(502, msg, { network: true });
    throw new HttpError(500, msg);
  }
  return r.out;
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

async function ls({ host, path: dir } = {}) {
  const h = findHost(host);
  const lines = [];
  if (dir) lines.push('cd ' + q(dir));
  lines.push('pwd', 'ls -la');
  const out = await sftp(h, lines);
  const pm = /Remote working directory: (.*)/.exec(out);
  const entries = parseLs(out);
  // links to folders: sftp does not say; a link without a dot in its name is likely a folder
  return { host: h.name, path: pm ? pm[1].trim() : (dir || '.'), entries };
}

function localFor(h, rpath) {
  const clean = path.posix.normalize('/' + rpath).replace(/^\/+/, '');
  if (!clean || clean.split('/').some((s) => s === '..')) throw new HttpError(400, 'bad path');
  return path.join(cacheDir(), h.name.replace(/[^\p{L}\p{N}_.@-]/gu, '_'), ...clean.split('/'));
}

async function statRemote(h, rpath) {
  const out = await sftp(h, ['ls -ln ' + q(rpath)]);
  const e = parseLs(out)[0];
  if (!e) throw new HttpError(404, 'not found: ' + rpath);
  return e;
}

// Copies a server file here. big: the user said yes to a file over 5 MB.
async function get({ host, path: rpath, big } = {}) {
  const h = findHost(host);
  if (!rpath || !rpath.startsWith('/')) throw new HttpError(400, 'absolute server path needed');
  const st = await statRemote(h, rpath);
  if (st.dir) throw new HttpError(400, 'a folder');
  if (st.size > MAX) throw new HttpError(413, 'over 500 MB', { size: st.size });
  if (st.size > SMALL && !big) throw new HttpError(409, 'big file', { tooBig: true, size: st.size });
  const local = localFor(h, rpath);
  // Edits saved here but not put back (no network then): not overwritten unless asked.
  if (!big && !arguments[0].overwrite && info(local) && info(local).editable) {
    let mine = null; let orig = null;
    try { mine = await fsp.readFile(local); orig = await fsp.readFile(origOf(local)); } catch { /* one is missing */ }
    if (mine && orig && Buffer.compare(mine, orig) !== 0) throw new HttpError(409, 'this copy has edits not on the server yet', { unpushed: true, local });
  }
  await fsp.mkdir(path.dirname(local), { recursive: true });
  const tmp = local + '.fw-part';
  await sftp(h, ['get ' + q(rpath) + ' ' + q(tmp)], Math.max(RUN_MS, st.size / 50000));
  await fsp.rename(tmp, local);
  if (st.size <= SMALL) { await fsp.mkdir(path.dirname(origOf(local)), { recursive: true, mode: 0o700 }); await fsp.copyFile(local, origOf(local)); }
  const meta = readJson(metaFile(), {});
  meta[local] = { host: h.name, path: rpath, size: st.size, got: Date.now(), editable: st.size <= SMALL };
  writeJson(metaFile(), meta);
  return { local, size: st.size, editable: st.size <= SMALL };
}

function info(local) {
  const m = readJson(metaFile(), {})[local];
  return m ? { ...m, local } : null;
}

// Puts the local copy back. Refused (409) when the server file is no longer the copy we took,
// unless force; the server's current text comes back for a diff.
async function push({ local, force } = {}) {
  const m = info(local);
  if (!m) throw new HttpError(404, 'not a server copy');
  if (!m.editable) throw new HttpError(400, 'big files are read only');
  const h = findHost(m.host);
  const now = path.join(path.dirname(origOf(local)), path.basename(origOf(local)) + '.now');
  if (!force) {
    try { await sftp(h, ['get ' + q(m.path) + ' ' + q(now)]); } catch (e) { if (e.status !== 404) throw e; }
    let same = false;
    try { same = Buffer.compare(await fsp.readFile(now), await fsp.readFile(origOf(local))) === 0; } catch { same = false; }
    if (!same) {
      let theirs = null; try { const b = await fsp.readFile(now); if (b.length <= SMALL) theirs = b.toString('utf8'); } catch { /* deleted there */ }
      await fsp.rm(now, { force: true });
      throw new HttpError(409, 'the server file changed since it was opened', { remoteChanged: true, theirs, deleted: theirs == null });
    }
    await fsp.rm(now, { force: true });
  }
  await sftp(h, ['put ' + q(local) + ' ' + q(m.path)], RUN_MS * 2);
  await fsp.copyFile(local, origOf(local));
  return { ok: true, host: m.host, path: m.path };
}

module.exports = { hosts, addHost, removeHost, makeKey, ls, get, push, info, parseLs, cacheDir, configHosts, q };
