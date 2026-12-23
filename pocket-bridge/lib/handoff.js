#!/usr/bin/env node
// pocket-bridge: Session handoff. Moves a Claude Code session between FieldWind (phone) and a
// PC, and back: the CLI's transcript, its side files, and the source changes not yet in the
// repository (git: commits not on any remote + uncommitted changes; SVN: changed files).
//
// One file, two uses:
//  - the bridge requires it (no other bridge module is loaded, so it stays standalone);
//  - on the PC it runs as a command:  node pocket-handoff.js <phone address> <code>
//
// Transport (same network): the phone opens a short-lived listener and shows its address and a
// one-time code. The code never travels: both sides derive an AES-256-GCM key from it (scrypt),
// a challenge proves the key, and the package goes encrypted. The listener takes one transfer,
// closes after 10 minutes or 5 wrong tries.
//
// Transport (anywhere): a private git repository both devices can push to with their own git
// sign-in; the package is sealed the same way with a one-time code the sender shows (see "git
// repository relay" below).
'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const zlib = require('zlib');
const http = require('http');
const { spawn } = require('child_process');
// Texts: inside the bridge, lib/i18n.js answers in the phone's language. On the PC this file runs
// alone (pocket-handoff.js, no i18n.js beside it): Korean, with {name} filled.
const tr = (() => {
  try { return require('./i18n').tr; } catch {
    return (ko, vars) => (vars ? ko.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m)) : ko);
  }
})();

const PORT = Number(process.env.POCKET_HANDOFF_PORT) || 8766;
const LISTEN_MS = 10 * 60 * 1000;
const MAX_TRIES = 5;
const MAX_PACKAGE = 400 * 1024 * 1024; // encrypted, compressed
const MAX_FILE = 20 * 1024 * 1024; // one untracked / changed file
const MAX_FILES_TOTAL = 150 * 1024 * 1024;
const CODE_ABC = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I/L

const claudeDir = () => process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const projectsDir = () => path.join(claudeDir(), 'projects');
const stateDir = () => process.env.POCKET_HANDOFF_DIR || path.join(os.homedir(), '.pocket-handoff');
// How the CLI names a project's folder under ~/.claude/projects.
const encodeDir = (p) => p.replace(/[^A-Za-z0-9]/g, '-');
const isWinPath = (p) => /^[A-Za-z]:([\\/]|$)/.test(p);
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

class HandoffError extends Error {}
const fail = (msg) => { throw new HandoffError(msg); };

// ---------------------------------------------------------------- processes

// timeout: killed after that many ms (timedOut).
function run(cmd, args, { cwd, input, maxBytes = 1024 * 1024 * 1024, env, timeout } = {}) {
  return new Promise((resolve) => {
    let p;
    try { p = spawn(cmd, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }); } catch (e) { resolve({ code: -1, out: Buffer.alloc(0), err: e.message }); return; }
    const out = []; const err = []; let n = 0; let timedOut = false;
    const timer = timeout ? setTimeout(() => { timedOut = true; try { p.kill(); } catch { /* gone */ } }, timeout) : null;
    p.stdout.on('data', (d) => { n += d.length; if (n <= maxBytes) out.push(d); });
    p.stderr.on('data', (d) => err.push(d));
    p.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, out: Buffer.alloc(0), err: e.message }); });
    p.on('close', (code) => { clearTimeout(timer); resolve({ code: timedOut ? -1 : code, out: Buffer.concat(out), err: Buffer.concat(err).toString('utf8').trim(), big: n > maxBytes, timedOut }); });
    p.stdin.on('error', () => { /* program did not read it */ });
    p.stdin.end(input == null ? undefined : input);
  });
}
// git as whoever runs it: proot shows every file as the asker's, a PC repo may be another user's.
const git = (cwd, args, opts = {}) => run('git', ['-c', 'safe.directory=*', '-c', 'core.quotepath=false', ...args], { cwd, ...opts });
const gitOut = async (cwd, args) => { const r = await git(cwd, args); return r.code === 0 ? r.out.toString('utf8').trim() : null; };
const svn = (cwd, args, opts = {}) => run('svn', ['--non-interactive', ...args], { cwd, ...opts });

// ---------------------------------------------------------------- state (sent / received marks)

function stateFile() { return path.join(stateDir(), 'state.json'); }
function readState() {
  try { const s = JSON.parse(fs.readFileSync(stateFile(), 'utf8')); if (s && typeof s === 'object') return { sent: s.sent || {}, received: s.received || {} }; } catch { /* none */ }
  return { sent: {}, received: {} };
}
function writeState(s) {
  fs.mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  const tmp = stateFile() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(s, null, 1), { mode: 0o600 });
  fs.renameSync(tmp, stateFile());
}
// { to, at } when this device handed the session over and has not taken it back.
function sentMark(id) { const m = readState().sent[id]; return m ? { to: m.to, at: m.at } : null; }
function clearSentMark(id) { const s = readState(); if (s.sent[id]) { delete s.sent[id]; writeState(s); } }

// ---------------------------------------------------------------- finding sessions

async function sessionFile(id, root) {
  if (!UUID_RE.test(id)) fail(tr('세션 ID 형식이 아닙니다') + ': ' + id);
  if (root) {
    const f = path.join(projectsDir(), encodeDir(root), id + '.jsonl');
    if (fs.existsSync(f)) return f;
  }
  let dirs = [];
  try { dirs = await fsp.readdir(projectsDir()); } catch { /* none */ }
  for (const d of dirs) {
    const f = path.join(projectsDir(), d, id + '.jsonl');
    if (fs.existsSync(f)) return f;
  }
  return null;
}

// The folder the session ran in: the first "cwd" the CLI wrote.
async function sessionCwd(file) {
  const fh = await fsp.open(file, 'r');
  try {
    const buf = Buffer.alloc(256 * 1024);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    const m = /"cwd":"((?:[^"\\]|\\.)*)"/.exec(buf.slice(0, bytesRead).toString('utf8'));
    return m ? JSON.parse('"' + m[1] + '"') : null;
  } finally { await fh.close(); }
}

async function firstPrompt(file) {
  const fh = await fsp.open(file, 'r');
  try {
    const buf = Buffer.alloc(128 * 1024);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    for (const line of buf.slice(0, bytesRead).toString('utf8').split('\n')) {
      let m; try { m = JSON.parse(line); } catch { continue; }
      if (m.type !== 'user' || !m.message || m.isMeta) continue;
      const c = m.message.content;
      const t = typeof c === 'string' ? c : Array.isArray(c) ? ((c.find((x) => x.type === 'text') || {}).text || '') : '';
      if (t && !/^\s*</.test(t)) return t.replace(/\s+/g, ' ').slice(0, 80);
    }
  } finally { await fh.close(); }
  return '';
}

// Sessions of one folder, newest first.
async function listSessions(root) {
  const dir = path.join(projectsDir(), encodeDir(root));
  let names = [];
  try { names = await fsp.readdir(dir); } catch { return []; }
  const out = [];
  for (const n of names) {
    if (!n.endsWith('.jsonl') || !UUID_RE.test(n.slice(0, -6))) continue;
    const st = await fsp.stat(path.join(dir, n));
    out.push({ id: n.slice(0, -6), mtime: st.mtimeMs, size: st.size });
  }
  out.sort((a, b) => b.mtime - a.mtime);
  for (const s of out.slice(0, 15)) s.prompt = await firstPrompt(path.join(dir, s.id + '.jsonl')).catch(() => '');
  return out;
}

async function walk(dir, base = dir, out = []) {
  let ents = [];
  try { ents = await fsp.readdir(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) await walk(full, base, out);
    else if (e.isFile()) out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out;
}

// ---------------------------------------------------------------- path rewriting

// Rewrites absolute paths under one project root to another root, also between Windows and
// the phone: E:\w\app\src\a.js, E:/w/app/..., /e/w/app/... (Git Bash) and /mnt/e/w/app/... (WSL)
// all become /root/app/src/a.js. Paths outside the root stay as they are.
function makeRewriter(src, dst) {
  const strip = (p) => p.replace(/[\\/]+$/, '');
  src = strip(src); dst = strip(dst);
  const dstWin = isWinPath(dst);
  const sep = dstWin ? '\\' : '/';
  const forms = new Set([src]);
  let flags = 'g';
  if (isWinPath(src)) {
    flags = 'gi';
    const drive = src[0].toLowerCase();
    const rest = src.slice(2).replace(/[\\/]+/g, '/'); // /w/app
    forms.add(src[0] + ':' + rest.replace(/\//g, '\\'));
    forms.add(src[0] + ':' + rest);
    forms.add('/' + drive + rest);
    forms.add('/mnt/' + drive + rest);
  }
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const alts = [...forms].sort((a, b) => b.length - a.length).map(esc).join('|');
  const re = new RegExp('(?:' + alts + ')(?![A-Za-z0-9._-])((?:[\\\\/][^\\s"\'`<>|*?:;,()\\[\\]{}]*)?)', flags);
  // A quick test before parsing a line: the root's last folder name.
  const needle = path.basename(src.replace(/\\/g, '/')).toLowerCase();
  const str = (s) => (s.toLowerCase().includes(needle) ? s.replace(re, (m, tail) => dst + tail.replace(/[\\/]/g, sep)) : s);
  const relKey = (k) => (dstWin ? k.replace(/\//g, '\\') : k.replace(/\\/g, '/'));
  function walkValue(v, parentKey) {
    if (typeof v === 'string') return parentKey === 'trackingPath' ? relKey(str(v)) : str(v); // file-history-delta: a file name
    if (Array.isArray(v)) return v.map((x) => walkValue(x));
    if (v && typeof v === 'object') {
      const o = {};
      for (const [k, x] of Object.entries(v)) o[parentKey === 'trackedFileBackups' ? relKey(str(k)) : str(k)] = walkValue(x, k);
      return o;
    }
    return v;
  }
  function line(l) {
    if (!l || !l.toLowerCase().includes(needle)) return l;
    let m; try { m = JSON.parse(l); } catch { return l; }
    return JSON.stringify(walkValue(m));
  }
  return { str, line, text: (t) => t.split('\n').map(line).join('\n') };
}

// ---------------------------------------------------------------- version control: detect

function normRemote(u) {
  if (!u) return '';
  let s = u.trim().replace(/\.git$/, '').replace(/\/+$/, '');
  const scp = /^[^@/]+@([^:/]+):(.+)$/.exec(s); // git@host:owner/repo
  if (scp) return (scp[1] + '/' + scp[2]).toLowerCase();
  s = s.replace(/^[a-z+]+:\/\//i, '').replace(/^[^@/]+@/, ''); // scheme, user:pass@
  return s.toLowerCase();
}

function xmlAttr(xml, tag, attr) { const m = new RegExp('<' + tag + '\\b[^>]*\\b' + attr + '="([^"]*)"').exec(xml); return m ? m[1] : null; }
function xmlText(xml, tag) { const m = new RegExp('<' + tag + '>([^<]*)</' + tag + '>').exec(xml); return m ? unxml(m[1]) : null; }
const unxml = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

async function detectVcs(dir) {
  const top = await gitOut(dir, ['rev-parse', '--show-toplevel']);
  if (top) {
    const remotes = (await gitOut(dir, ['remote']) || '').split('\n').filter(Boolean);
    const rname = remotes.includes('origin') ? 'origin' : remotes[0];
    return {
      type: 'git', top: path.resolve(top),
      remote: rname ? await gitOut(dir, ['remote', 'get-url', rname]) : null,
      branch: await gitOut(dir, ['symbolic-ref', '--short', '-q', 'HEAD']),
      head: await gitOut(dir, ['rev-parse', '--verify', '-q', 'HEAD']),
    };
  }
  const r = await svn(dir, ['info', '--xml']);
  if (r.code === 0) {
    const x = r.out.toString('utf8');
    const top = xmlText(x, 'wcroot-abspath');
    const ri = await svn(top || dir, ['info', '--xml']);
    const xr = ri.code === 0 ? ri.out.toString('utf8') : x;
    return { type: 'svn', top: path.resolve(top || dir), remote: xmlText(xr, 'url'), rev: Number(xmlAttr(xr, 'entry', 'revision')) || 0 };
  }
  return { type: 'none', top: path.resolve(dir) };
}

// ---------------------------------------------------------------- version control: pack

async function readFiles(top, rels, skipped) {
  const files = []; let total = 0;
  for (const rel of rels) {
    const full = path.join(top, rel);
    let st; try { st = await fsp.stat(full); } catch { continue; }
    if (!st.isFile()) continue;
    if (st.size > MAX_FILE || total + st.size > MAX_FILES_TOTAL) { skipped.push(rel); continue; }
    const b = await fsp.readFile(full);
    total += b.length;
    files.push({ p: rel.split(path.sep).join('/'), b64: b.toString('base64'), x: (st.mode & 0o111) ? 1 : 0 });
  }
  return files;
}

const fileFp = (files) => files.map((f) => f.p + '\0' + sha(Buffer.from(f.b64, 'base64'))).sort().join('\n');

async function packGit(v) {
  if (!v.head) fail(tr('커밋이 하나도 없는 git 저장소입니다. 먼저 한 번 커밋해 주세요.'));
  const out = { type: 'git', remote: v.remote, branch: v.branch, head: v.head, bundle: null, diff: '', files: [], skipped: [] };
  // Commits the other side may not have: those on no remote. Without remotes, the whole history.
  const ahead = Number(await gitOut(v.top, ['rev-list', '--count', 'HEAD', '--not', '--remotes'])) || 0;
  if (ahead > 0) {
    const tmp = path.join(os.tmpdir(), 'pocket-handoff-' + process.pid + '-' + Date.now() + '.bundle');
    const r = await git(v.top, ['bundle', 'create', tmp, 'HEAD', '--not', '--remotes']);
    if (r.code !== 0) fail(tr('git bundle을 만들지 못했습니다') + ': ' + r.err);
    try { out.bundle = (await fsp.readFile(tmp)).toString('base64'); } finally { fsp.unlink(tmp).catch(() => {}); }
    out.ahead = ahead;
  }
  const d = await git(v.top, ['diff', '--binary', 'HEAD']);
  if (d.code !== 0) fail(tr('git diff 실패') + ': ' + d.err);
  out.diff = d.out.toString('base64');
  const u = await git(v.top, ['ls-files', '--others', '--exclude-standard', '-z']);
  const rels = u.out.toString('utf8').split('\0').filter(Boolean);
  out.files = await readFiles(v.top, rels, out.skipped);
  out.fp = sha(v.head + '\n' + sha(d.out) + '\n' + fileFp(out.files));
  return out;
}

async function svnStatus(top) {
  const r = await svn(top, ['status', '--xml']);
  if (r.code !== 0) fail(tr('svn status 실패') + ': ' + r.err);
  const items = [];
  const re = /<entry\s+path="([^"]*)"\s*>\s*<wc-status\b([^>]*)>/g;
  let m;
  while ((m = re.exec(r.out.toString('utf8')))) {
    const item = (/\bitem="([^"]*)"/.exec(m[2]) || [])[1];
    items.push({ p: path.relative(top, path.resolve(top, unxml(m[1]))).split(path.sep).join('/'), item });
  }
  return items;
}

async function packSvn(v) {
  const out = { type: 'svn', remote: v.remote, rev: v.rev, files: [], added: [], deleted: [], skipped: [] };
  const changed = [];
  for (const it of await svnStatus(v.top)) {
    if (!it.p || it.p.startsWith('..')) continue;
    if (it.item === 'deleted' || it.item === 'missing') out.deleted.push(it.p);
    else if (it.item === 'modified' || it.item === 'added' || it.item === 'replaced' || it.item === 'unversioned') {
      const full = path.join(v.top, it.p);
      let st; try { st = await fsp.stat(full); } catch { continue; }
      if (it.item === 'added') out.added.push(it.p);
      if (st.isDirectory()) { for (const rel of await walk(full)) changed.push(it.p + '/' + rel); } else changed.push(it.p);
    }
  }
  out.files = await readFiles(v.top, changed, out.skipped);
  out.fp = sha(v.rev + '\n' + out.deleted.slice().sort().join('\n') + '\n' + fileFp(out.files));
  return out;
}

// What the working copy holds beyond the repository, as a fingerprint (see receive: a copy that
// still holds exactly what was sent may be set aside safely).
async function localFp(v) {
  if (v.type === 'git' && v.head) {
    const d = await git(v.top, ['diff', '--binary', 'HEAD']);
    const u = await git(v.top, ['ls-files', '--others', '--exclude-standard', '-z']);
    const files = await readFiles(v.top, u.out.toString('utf8').split('\0').filter(Boolean), []);
    return sha(v.head + '\n' + sha(d.out) + '\n' + fileFp(files));
  }
  if (v.type === 'svn') return (await packSvn(v)).fp;
  return null;
}

// ---------------------------------------------------------------- pack a session

// One session's own files: the transcript, the CLI's folder beside it, the file-history backups.
async function sessionPart(id, file) {
  const jsonl = await fsp.readFile(file);
  const side = [];
  const sideDir = file.slice(0, -6);
  for (const rel of await walk(sideDir)) side.push({ p: rel, b64: (await fsp.readFile(path.join(sideDir, rel))).toString('base64') });
  const fh = [];
  const fhDir = path.join(claudeDir(), 'file-history', id);
  for (const rel of await walk(fhDir)) fh.push({ p: rel, b64: (await fsp.readFile(path.join(fhDir, rel))).toString('base64') });
  return { jsonl: jsonl.toString('utf8'), side, fh, sha: sha(jsonl), mtime: (await fsp.stat(file)).mtimeMs };
}

// ids[0] is the session to continue; the others (same folder) travel along in `more`,
// sharing the one copy of the source changes.
async function pack(ids, opts = {}) {
  ids = Array.isArray(ids) ? ids : [ids];
  const id = ids[0];
  const file = await sessionFile(id, opts.root);
  if (!file) fail(tr('세션 기록을 찾지 못했습니다') + ': ' + id);
  const root = (await sessionCwd(file)) || opts.root;
  if (!root) fail(tr('세션이 실행된 폴더를 알 수 없습니다.'));

  let vcs = { type: 'none' };
  if (fs.existsSync(root)) {
    const v = await detectVcs(root);
    if (v.type === 'git') vcs = await packGit(v);
    else if (v.type === 'svn') vcs = await packSvn(v);
    vcs.rel = path.relative(v.top, path.resolve(root)).split(path.sep).join('/');
  } else vcs.missing = true;

  const more = [];
  for (const other of ids.slice(1)) {
    const f = await sessionFile(other, root);
    if (!f) continue;
    more.push({ sessionId: other, root: (await sessionCwd(f)) || root, prompt: await firstPrompt(f).catch(() => ''), session: await sessionPart(other, f) });
  }
  return {
    kind: 'pocket-handoff', v: 1, sessionId: id, createdAt: Date.now(),
    from: { platform: process.platform, host: opts.hostLabel || os.hostname(), root },
    prompt: await firstPrompt(file).catch(() => ''),
    session: await sessionPart(id, file),
    more,
    vcs,
  };
}
const pkgCount = (pkg) => 1 + ((pkg.more && pkg.more.length) || 0);

// Records that this device gave the sessions away (shown on the phone, checked on receive).
function markSent(pkg, to) {
  const s = readState();
  const at = Date.now();
  for (const x of [pkg, ...(pkg.more || [])]) s.sent[x.sessionId] = { to, at, jsonlSha: x.session.sha, srcFp: pkg.vcs.fp || null, root: x.root || pkg.from.root };
  writeState(s);
}

// ---------------------------------------------------------------- unpack (receive)

const safeRel = (p) => typeof p === 'string' && p && !path.isAbsolute(p) && !/^[A-Za-z]:/.test(p) && !p.split(/[\\/]/).includes('..');

async function writeFiles(top, files) {
  for (const f of files) {
    if (!safeRel(f.p)) continue;
    const full = path.join(top, ...f.p.split('/'));
    await fsp.mkdir(path.dirname(full), { recursive: true });
    await fsp.writeFile(full, Buffer.from(f.b64, 'base64'));
    if (f.x && process.platform !== 'win32') await fsp.chmod(full, 0o755).catch(() => {});
  }
}

// Folders on this device that hold the same repository: the folders Claude Code worked in (the
// first "cwd" of each project's newest transcript), whose git remote is that one. For the
// "wrong folder" message, so it can say where to receive instead.
async function sameRepoFolders(remote) {
  if (!remote) return [];
  const want = normRemote(remote);
  const seen = new Set(); const out = [];
  let dirs = [];
  try { dirs = await fsp.readdir(projectsDir()); } catch { return []; }
  for (const d of dirs.slice(0, 300)) {
    let newest = null;
    try {
      for (const f of await fsp.readdir(path.join(projectsDir(), d))) {
        if (!f.endsWith('.jsonl')) continue;
        const st = await fsp.stat(path.join(projectsDir(), d, f));
        if (!newest || st.mtimeMs > newest.t) newest = { f, t: st.mtimeMs };
      }
    } catch { continue; }
    if (!newest) continue;
    let head = '';
    try { const fh = await fsp.open(path.join(projectsDir(), d, newest.f), 'r'); try { const b = Buffer.alloc(65536); const { bytesRead } = await fh.read(b, 0, b.length, 0); head = b.slice(0, bytesRead).toString('utf8'); } finally { await fh.close(); } } catch { continue; }
    const m = /"cwd":("(?:\\.|[^"\\])*")/.exec(head);
    if (!m) continue;
    let cwd; try { cwd = JSON.parse(m[1]); } catch { continue; }
    if (seen.has(cwd)) continue;
    seen.add(cwd);
    if (!fs.existsSync(cwd)) continue;
    const v = await detectVcs(cwd);
    if (v.type === 'git' && v.remote && normRemote(v.remote) === want && !out.includes(v.top)) out.push(v.top);
  }
  return out;
}
async function wrongFolder(msg, remote) {
  const dirs = await sameRepoFolders(remote);
  if (!dirs.length) fail(msg);
  fail(msg + '\n' + tr('이 기기에서 같은 저장소인 폴더: {dirs}', { dirs: dirs.slice(0, 3).join(', ') }) + '\n'
    + (interactiveGit ? tr('그 폴더에서 다시 실행하거나 --dir "{dir}" 를 붙이세요.', { dir: dirs[0] }) : tr('그 폴더를 연 뒤 다시 받으세요.')));
}

async function receiveGit(v, inc, sent, notes) {
  if (v.type !== 'git') await wrongFolder(tr('받는 폴더가 git 저장소가 아닙니다. 보낸 쪽은 git 저장소였습니다 ({remote}).', { remote: inc.remote || tr('원격 없음') }), inc.remote);
  if (inc.remote && v.remote && normRemote(inc.remote) !== normRemote(v.remote)) await wrongFolder(tr('다른 저장소입니다.\n보낸 쪽: {from}\n받는 쪽: {to}', { from: inc.remote, to: v.remote }), inc.remote);
  if (!inc.remote || !v.remote) notes.push(tr('원격 저장소 주소가 없어 같은 저장소인지 확인하지 못했습니다.'));
  const mineFp = await localFp(v);
  if (mineFp && mineFp === inc.fp) { notes.push(tr('소스는 이미 보낸 쪽과 같아서 그대로 두었습니다.')); return; }
  // 1. Commits: the sender's HEAD must be here (its bundle, or a fetch from the remote).
  const have = async () => (await git(v.top, ['cat-file', '-e', inc.head + '^{commit}'])).code === 0;
  if (!(await have()) && inc.bundle) {
    const tmp = path.join(os.tmpdir(), 'pocket-handoff-in-' + process.pid + '-' + Date.now() + '.bundle');
    await fsp.writeFile(tmp, Buffer.from(inc.bundle, 'base64'));
    try {
      let r = await git(v.top, ['fetch', '-q', '--no-tags', tmp, 'HEAD']);
      if (r.code !== 0 && /prerequisite|missing|lacks/i.test(r.err)) { await git(v.top, ['fetch', '-q', '--all']); r = await git(v.top, ['fetch', '-q', '--no-tags', tmp, 'HEAD']); }
      if (r.code !== 0) fail(tr('보낸 쪽 커밋을 가져오지 못했습니다. 이 기기에서 먼저 git pull 해 주세요.') + '\n' + r.err);
    } finally { fsp.unlink(tmp).catch(() => {}); }
  }
  if (!(await have())) { await git(v.top, ['fetch', '-q', '--all']); }
  if (!(await have())) fail(tr('보낸 쪽의 커밋 {commit}이 이 저장소에 없습니다. 먼저 git pull 해 주세요.', { commit: inc.head.slice(0, 8) }));

  // 2. This copy's own changes: set aside in git stash. If they are exactly what this device
  // sent earlier (the round trip), the other side has them, and the stash is dropped.
  const dirty = (await gitOut(v.top, ['status', '--porcelain', '--untracked-files=normal'])) || '';
  let stashed = false;
  if (dirty) {
    const same = sent && sent.srcFp && mineFp === sent.srcFp;
    const r = await git(v.top, ['-c', 'user.name=FieldWind', '-c', 'user.email=pocket@localhost', 'stash', 'push', '-u', '-m', 'pocket-handoff: 받기 전 ' + new Date().toISOString()]);
    if (r.code !== 0) fail(tr('이 기기의 바뀐 파일을 git stash에 보관하지 못했습니다') + ': ' + r.err);
    stashed = true;
    if (same) { await git(v.top, ['stash', 'drop', '-q']); stashed = false; notes.push(tr('이 기기에 남아 있던 변경은 보냈던 그대로여서 새로 받은 내용으로 바꿨습니다.')); }
    else notes.push(tr('이 기기에서 따로 바뀐 파일은 git stash에 보관했습니다 (git stash list로 확인).'));
  }
  const restore = async () => { if (stashed) await git(v.top, ['stash', 'pop', '-q']); };
  try {
    // 3. Move to the sender's commit, fast-forward only.
    const cur = v.branch;
    if (inc.branch && inc.branch !== cur) {
      const exists = (await git(v.top, ['rev-parse', '--verify', '-q', 'refs/heads/' + inc.branch])).code === 0;
      const r = exists ? await git(v.top, ['checkout', '-q', inc.branch]) : await git(v.top, ['checkout', '-q', '-b', inc.branch, inc.head]);
      if (r.code !== 0) fail(tr('브랜치 {branch}로 바꾸지 못했습니다', { branch: inc.branch }) + ': ' + r.err);
      notes.push(tr('브랜치를 {branch}로 바꿨습니다.', { branch: inc.branch }));
    } else if (!inc.branch) {
      const r = await git(v.top, ['checkout', '-q', '--detach', inc.head]);
      if (r.code !== 0) fail(tr('커밋 {commit}로 옮기지 못했습니다', { commit: inc.head.slice(0, 8) }) + ': ' + r.err);
    }
    const head = await gitOut(v.top, ['rev-parse', 'HEAD']);
    if (head !== inc.head && (await git(v.top, ['merge-base', '--is-ancestor', inc.head, head])).code === 0) {
      // This copy is ahead (it has every commit the sender had, and more): the commits stay.
      const n = Number(await gitOut(v.top, ['rev-list', '--count', inc.head + '..' + head])) || 0;
      notes.push(tr('이 기기가 보낸 쪽보다 커밋 {n}개 앞서 있어 커밋은 그대로 두었습니다.', { n }));
    } else if (head !== inc.head) {
      if ((await git(v.top, ['merge-base', '--is-ancestor', head, inc.head])).code !== 0) {
        fail(tr('이 기기에 보낸 쪽에 없는 커밋이 있습니다 ({commit}). 두 기기의 커밋이 갈라져서 받지 않았습니다.', { commit: head.slice(0, 8) }));
      }
      const r = await git(v.top, ['merge', '-q', '--ff-only', inc.head]);
      if (r.code !== 0) fail(tr('커밋을 받아오지 못했습니다') + ': ' + r.err);
      notes.push(inc.ahead ? tr('커밋 {n}개를 받아 {commit}로 맞췄습니다.', { n: inc.ahead, commit: inc.head.slice(0, 8) }) : tr('커밋을 받아 {commit}로 맞췄습니다.', { commit: inc.head.slice(0, 8) }));
    }
    // 4. Uncommitted changes and new files.
    const diff = Buffer.from(inc.diff || '', 'base64');
    if (diff.length) {
      const r = await git(v.top, ['apply', '--binary', '--whitespace=nowarn'], { input: diff });
      if (r.code !== 0) fail(tr('바뀐 파일을 적용하지 못했습니다') + ': ' + r.err);
    }
    await writeFiles(v.top, inc.files || []);
  } catch (e) { await restore(); throw e; }
}

async function receiveSvn(v, inc, sent, notes) {
  if (v.type !== 'svn') fail(tr('받는 폴더가 SVN 작업 사본이 아닙니다. 보낸 쪽은 SVN이었습니다 ({remote}).', { remote: inc.remote || '' }));
  if (inc.remote && v.remote && normRemote(inc.remote) !== normRemote(v.remote)) fail(tr('다른 SVN 경로입니다.\n보낸 쪽: {from}\n받는 쪽: {to}', { from: inc.remote, to: v.remote }));
  const mine = await packSvn(v);
  if (mine.fp === inc.fp) { notes.push(tr('소스는 이미 보낸 쪽과 같아서 그대로 두었습니다.')); return; }
  const dirty = mine.files.length || mine.deleted.length;
  if (dirty) {
    if (!(sent && sent.srcFp && mine.fp === sent.srcFp)) fail(tr('이 작업 사본에 따로 바뀐 파일이 있어 받지 않았습니다. 먼저 커밋하거나 되돌려 주세요.'));
    // Exactly what this device sent: put the copy back to the repository state.
    await svn(v.top, ['revert', '-R', '-q', '.']);
    notes.push(tr('이 기기에 남아 있던 변경은 보냈던 그대로여서 새로 받은 내용으로 바꿨습니다.'));
  }
  if (inc.rev && v.rev && inc.rev !== v.rev) {
    const r = await svn(v.top, ['update', '-q', '-r', String(inc.rev)]);
    if (r.code !== 0) fail(tr('SVN 리비전 {rev}로 맞추지 못했습니다', { rev: inc.rev }) + ': ' + r.err);
    notes.push(tr('SVN 리비전을 {rev}로 맞췄습니다.', { rev: inc.rev }));
  }
  await writeFiles(v.top, inc.files || []);
  for (const p of inc.added || []) if (safeRel(p)) await svn(v.top, ['add', '-q', '--parents', '--force', p]);
  for (const p of inc.deleted || []) {
    if (!safeRel(p)) continue;
    const r = await svn(v.top, ['delete', '-q', '--force', p]);
    if (r.code !== 0) await fsp.rm(path.join(v.top, p), { recursive: true, force: true });
  }
}

// Puts a received package in place. root: the folder to continue in on this device.
async function unpack(pkg, root, opts = {}) {
  if (!pkg || pkg.kind !== 'pocket-handoff' || pkg.v !== 1) fail(tr('FieldWind 세션 꾸러미가 아닙니다.'));
  const id = pkg.sessionId;
  if (!UUID_RE.test(id)) fail(tr('잘못된 세션 ID입니다.'));
  root = path.resolve(root);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) fail(tr('받을 폴더가 없습니다') + ': ' + root);
  const state = readState();
  const sent = state.sent[id] || null;
  const notes = [];
  const inc = pkg.vcs || { type: 'none' };
  let v = await detectVcs(root);
  // The sender ran in a subfolder of its repository: continue in the same subfolder here.
  if (inc.rel && v.type !== 'none' && path.resolve(root) === v.top) {
    const sub = path.join(v.top, ...inc.rel.split('/'));
    if (fs.existsSync(sub)) root = sub;
  }
  if (inc.type === 'git') await receiveGit(v, inc, sent, notes);
  else if (inc.type === 'svn') await receiveSvn(v, inc, sent, notes);
  else notes.push(inc.missing ? tr('보낸 쪽에서 세션 폴더를 찾지 못해 소스는 옮기지 않았습니다.') : tr('버전 관리를 쓰지 않는 폴더라 소스는 옮기지 않았습니다. 대화 기록만 받았습니다.'));
  if (inc.skipped && inc.skipped.length) notes.push(tr('너무 커서 옮기지 않은 파일:') + ' ' + inc.skipped.slice(0, 5).join(', ') + (inc.skipped.length > 5 ? ' ' + tr('외 {n}개', { n: inc.skipped.length - 5 }) : ''));

  // The transcripts, with their paths moved to this device.
  const file = await writeSession(id, pkg.session, pkg.from.root, root, state, notes, opts.asCli);
  let extra = 0;
  for (const m of pkg.more || []) {
    if (!m || !UUID_RE.test(m.sessionId) || !m.session) continue;
    const f = await writeSession(m.sessionId, m.session, m.root || pkg.from.root, root, state, notes, opts.asCli);
    // Keep the sender's last-activity time, so the session to continue stays newest in the lists.
    if (m.session.mtime) { const t = new Date(Math.min(m.session.mtime, Date.now() - 1000)); await fsp.utimes(f, t, t).catch(() => {}); }
    extra++;
  }
  if (extra) notes.unshift(tr('세션 {n}개를 받았습니다. 이어가기는 가장 최근 세션을 엽니다. 나머지는 최근 대화 목록에 있습니다.', { n: extra + 1 }));
  const s2 = readState();
  for (const x of [pkg, ...(pkg.more || [])]) { delete s2.sent[x.sessionId]; s2.received[x.sessionId] = { from: pkg.from.host, at: Date.now() }; }
  writeState(s2);
  return { sessionId: id, root, file, prompt: pkg.prompt || '', from: pkg.from, vcs: inc.type, notes, count: extra + 1 };
}

// The phone's bridge runs Claude Code through its SDK mode, so its transcripts say
// "entrypoint":"sdk-cli". The desktop app's /resume lists only terminal sessions ("cli"), so the PC
// script (asCli) marks received sessions as such; nothing else in the transcript changes.
const asCliText = (t) => t.replace(/"entrypoint":"sdk-cli"/g, '"entrypoint":"cli"');

async function writeSession(id, part, fromRoot, root, state, notes, asCli) {
  const sent = state.sent[id] || null;
  const rw0 = makeRewriter(fromRoot, root);
  const rw = asCli ? { ...rw0, text: (t) => asCliText(rw0.text(t)) } : rw0;
  const dir = path.join(projectsDir(), encodeDir(root));
  await fsp.mkdir(dir, { recursive: true });
  const file = path.join(dir, id + '.jsonl');
  const old = await sessionFile(id, root);
  if (old) {
    const cur = await fsp.readFile(old);
    if (!(sent && sha(cur) === sent.jsonlSha) && sha(cur) !== part.sha) {
      // Continued here after it was sent, or never sent from here: keep this copy.
      const bdir = path.join(stateDir(), 'backup');
      await fsp.mkdir(bdir, { recursive: true });
      const b = path.join(bdir, id + '-' + new Date().toISOString().replace(/[:.]/g, '-') + '.jsonl');
      await fsp.writeFile(b, cur);
      notes.push(tr('이 기기의 기존 대화 기록은 덮어쓰기 전에 백업했습니다:') + ' ' + b);
    }
    if (old !== file) await fsp.unlink(old).catch(() => {});
  }
  await fsp.writeFile(file + '.tmp', rw.text(part.jsonl));
  await fsp.rename(file + '.tmp', file);
  const sideDir = file.slice(0, -6);
  for (const f of part.side || []) {
    if (!safeRel(f.p)) continue;
    const full = path.join(sideDir, ...f.p.split('/'));
    await fsp.mkdir(path.dirname(full), { recursive: true });
    let b = Buffer.from(f.b64, 'base64');
    if (/\.(jsonl|json)$/.test(f.p)) b = Buffer.from(rw.text(b.toString('utf8')));
    await fsp.writeFile(full, b);
  }
  const fhDir = path.join(claudeDir(), 'file-history', id);
  for (const f of part.fh || []) {
    if (!safeRel(f.p)) continue;
    const full = path.join(fhDir, ...f.p.split('/'));
    await fsp.mkdir(path.dirname(full), { recursive: true });
    await fsp.writeFile(full, Buffer.from(f.b64, 'base64'));
  }
  return file;
}

// ---------------------------------------------------------------- package bytes and crypto

// 8 letters for the Wi-Fi link (5 tries, then it closes); 12 for the repository, where the sealed
// package stays readable to whoever can read the repository (and GitHub keeps objects a while
// after a branch is deleted): 31^12 is about 2^59 scrypt runs.
function newCode(n = 8) {
  const b = crypto.randomBytes(n);
  let c = '';
  for (let i = 0; i < n; i++) c += CODE_ABC[b[i] % CODE_ABC.length];
  return c.match(/.{1,4}/g).join('-');
}
const normCode = (c) => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
function deriveKey(code, salt) {
  return crypto.scryptSync(normCode(code), Buffer.from(salt, 'hex'), 32, { N: 1 << 15, r: 8, p: 1, maxmem: 96 * 1024 * 1024 });
}
const proofOf = (key, challenge) => crypto.createHmac('sha256', key).update('pocket-handoff proof ' + challenge).digest('hex');
function seal(key, buf) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(buf), c.final()]);
  return Buffer.concat([Buffer.from('PH1'), iv, c.getAuthTag(), ct]);
}
function open(key, buf) {
  if (buf.length < 31 || buf.slice(0, 3).toString() !== 'PH1') fail(tr('꾸러미 형식이 아닙니다.'));
  const d = crypto.createDecipheriv('aes-256-gcm', key, buf.slice(3, 15));
  d.setAuthTag(buf.slice(15, 31));
  try { return Buffer.concat([d.update(buf.slice(31)), d.final()]); } catch { fail(tr('코드가 맞지 않아 꾸러미를 열지 못했습니다.')); }
}
const toBytes = (pkg) => zlib.gzipSync(Buffer.from(JSON.stringify(pkg)), { level: 6 });
const fromBytes = (buf) => JSON.parse(zlib.gunzipSync(buf, { maxOutputLength: 2 * 1024 * 1024 * 1024 }).toString('utf8'));

// ---------------------------------------------------------------- listener (phone side)

// This device's address on the local network, for the PC to reach.
function lanAddresses() {
  const out = [];
  try {
    for (const [name, list] of Object.entries(os.networkInterfaces())) {
      for (const a of list || []) if (a.family === 'IPv4' && !a.internal && !/^169\.254\./.test(a.address)) out.push({ name, address: a.address });
    }
  } catch { /* Android may refuse the interface list */ }
  out.sort((a, b) => (/^wlan/.test(b.name) ? 1 : 0) - (/^wlan/.test(a.name) ? 1 : 0));
  return out.map((a) => a.address);
}
function routeAddress() {
  return new Promise((resolve) => {
    const s = require('dgram').createSocket('udp4');
    const done = (v) => { try { s.close(); } catch { /* closed */ } resolve(v); };
    s.on('error', () => done(null));
    try { s.connect(53, '8.8.8.8', () => { try { done(s.address().address); } catch { done(null); } }); } catch { done(null); }
    setTimeout(() => done(null), 1500);
  });
}

// mode 'send': this device gives `pkg` to whoever proves the code.
// mode 'receive': this device takes a package and calls onPackage(pkg) -> result.
// status(): { state: waiting | working | done | error | closed, ... }
async function listen({ mode, pkg, onPackage, onSent, summary, port = PORT, host = '0.0.0.0' }) {
  const code = newCode();
  const salt = crypto.randomBytes(16).toString('hex');
  const key = deriveKey(code, salt);
  const gives = mode === 'send';
  const takes = mode === 'receive';
  const body = gives ? seal(key, toBytes(pkg)) : null;
  const sealedSummary = seal(key, Buffer.from(JSON.stringify(summary || {}))).toString('base64');
  const st = { mode, state: 'waiting', code, port, error: null, result: null, tries: 0, expiresAt: Date.now() + LISTEN_MS, summary: summary || null };
  const challenges = new Set();
  let server;
  const close = (state) => { if (st.state === 'waiting' || st.state === 'working') st.state = state || 'closed'; clearTimeout(timer); try { server.close(); } catch { /* closed */ } };
  const timer = setTimeout(() => close('expired'), LISTEN_MS);
  const proved = (req) => {
    const c = String(req.headers['x-challenge'] || '');
    const p = String(req.headers['x-proof'] || '');
    if (!challenges.has(c)) return false;
    challenges.delete(c);
    const want = Buffer.from(proofOf(key, c));
    const got = Buffer.from(p);
    if (got.length === want.length && crypto.timingSafeEqual(got, want)) return true;
    if (++st.tries >= MAX_TRIES) { st.error = tr('코드가 여러 번 틀려 연결을 닫았습니다.'); close('error'); }
    return false;
  };
  const json = (res, code2, o) => { res.writeHead(code2, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(o)); };
  server = http.createServer(async (req, res) => {
    try {
      if (req.method === 'GET' && req.url === '/hello') {
        if (challenges.size > 20) challenges.clear();
        const ch = crypto.randomBytes(16).toString('hex');
        challenges.add(ch);
        // The summary (first request of the session) only for whoever has the code.
        return json(res, 200, { app: 'pocket-handoff', v: 1, mode, salt, challenge: ch, summary: sealedSummary });
      }
      if (req.url !== '/package') return json(res, 404, { error: 'not found' });
      if (st.state !== 'waiting') return json(res, 409, { error: tr('이미 처리 중이거나 끝났습니다.') });
      if (!proved(req)) return json(res, 403, { error: tr('코드가 맞지 않습니다.') });
      if (gives && req.method === 'GET') {
        st.state = 'working';
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': body.length });
        res.end(body, () => {
          st.state = 'done';
          st.result = { sent: true, sessionId: pkg.sessionId };
          try { if (onSent) onSent(); } catch { /* mark only */ }
          close('done');
        });
        return;
      }
      if (takes && req.method === 'POST') {
        st.state = 'working';
        const chunks = []; let n = 0;
        for await (const c of req) { n += c.length; if (n > MAX_PACKAGE) { st.state = 'waiting'; return json(res, 413, { error: tr('꾸러미가 너무 큽니다.') }); } chunks.push(c); }
        try {
          const got = fromBytes(open(key, Buffer.concat(chunks)));
          st.result = await onPackage(got);
          st.state = 'done';
          json(res, 200, { ok: true, result: st.result });
        } catch (e) {
          st.state = 'error'; st.error = e.message;
          json(res, e instanceof HandoffError ? 422 : 500, { error: e.message });
        }
        close();
        return;
      }
      return json(res, 405, { error: 'method not allowed' });
    } catch (e) { try { json(res, 500, { error: e.message }); } catch { /* gone */ } }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
  st.port = server.address().port;
  let addrs = lanAddresses();
  if (!addrs.length) { const a = await routeAddress(); if (a && a !== '0.0.0.0') addrs = [a]; }
  st.addresses = addrs;
  return { status: () => ({ ...st, code: undefined, display: code, tries: st.tries }), close: () => close('closed'), code };
}

// ---------------------------------------------------------------- client (PC side)

function request(method, url, { headers = {}, body = null, timeout = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers: { ...headers, ...(body ? { 'content-length': body.length } : {}) }, timeout }, (res) => {
      const chunks = []; let n = 0;
      res.on('data', (d) => { n += d.length; if (n > MAX_PACKAGE) req.destroy(new Error('too large')); else chunks.push(d); });
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks), type: res.headers['content-type'] || '' }));
    });
    req.on('timeout', () => req.destroy(new Error(tr('응답이 없습니다 (시간 초과)'))));
    req.on('error', reject);
    req.end(body || undefined);
  });
}

function baseUrl(addr) {
  const a = String(addr).trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  return 'http://' + (/:\d+$/.test(a) ? a : a + ':' + PORT);
}

async function hello(addr) {
  let r;
  try { r = await request('GET', baseUrl(addr) + '/hello', { timeout: 8000 }); } catch (e) {
    fail(tr('휴대폰({addr})에 연결하지 못했습니다', { addr: baseUrl(addr).slice(7) }) + ': ' + e.message + '\n' + tr('· 휴대폰과 PC가 같은 Wi-Fi에 있는지, 휴대폰의 받기/보내기 화면이 열려 있는지 확인하세요.'));
  }
  let h; try { h = JSON.parse(r.body.toString('utf8')); } catch { h = null; }
  if (!h || h.app !== 'pocket-handoff') fail(tr('FieldWind 세션 주고받기 화면이 아닌 곳에 연결됐습니다.'));
  return h;
}

// ---------------------------------------------------------------- git repository relay
//
// For when the two devices are not on one network. Both devices name the same private git
// repository (GitHub or any host) and reach it with their own git sign-in, the one `git push`
// already uses there: no token or key is kept here. A package goes up as the branch
// fw/<session id>, one commit with no parent whose message is a small plain summary (when, from
// which device and folder, how big) so the other side lists waiting packages without
// downloading them. The package and its first request are sealed with a key made from a
// one-time code the sender shows; the receiver types it. The receiver deletes the branch after
// taking it (only if it is still the commit it took).

const REPO_RE = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/; // GitHub owner/name
const RELAY_MAX = 90 * 1024 * 1024; // GitHub refuses a file over 100 MB
const RELAY_REF = 'refs/heads/fw/';
const RELAY_LOCAL = 'refs/remotes/relay/fw/';
const relayFile = () => path.join(stateDir(), 'relay.json');
const relayDir = () => path.join(stateDir(), 'relay.git');
const legacyGhFile = () => path.join(stateDir(), 'github.json'); // 0.74 and before: repo + token + key
// The PC command lets git ask for a sign-in (Git Credential Manager's window, or git's own prompt,
// which talks to the terminal directly, not through stderr); the bridge never waits for one. Git's
// messages are kept either way: the server's chatter ("remote: Create a pull request…") is not
// for the user, and a failure shows its last lines.
let interactiveGit = false;

function relayEnv() {
  const e = { ...process.env };
  if (!interactiveGit) {
    e.GIT_TERMINAL_PROMPT = '0';
    e.GCM_INTERACTIVE = 'never';
    if (!e.GIT_SSH_COMMAND) e.GIT_SSH_COMMAND = 'ssh -o BatchMode=yes -o ConnectTimeout=20';
  }
  return e;
}
// git in the relay's own bare repository; net: talks to the repository (longer wait, sign-in).
function relayGit(args, { net = false, input, maxBytes } = {}) {
  return run('git', ['-c', 'safe.directory=*', ...args], {
    cwd: relayDir(), input, maxBytes, env: relayEnv(), timeout: net ? 15 * 60 * 1000 : 60 * 1000,
  });
}
const gitWhy = (r) => String(r.err || '').split('\n').map((s) => s.trim())
  .filter((s) => s && !/^remote:\s*($|Create a pull request|https?:\/\/\S+\/pull\/new\/)/i.test(s)).slice(-2).join(' / ') || (r.timedOut ? tr('응답이 없습니다 (시간 초과)') : 'git ' + r.code);
const SIGNIN_HINT = '· 이 기기에서 그 저장소로 git push가 되는지 확인하세요. GitHub는 gh auth login 뒤 gh auth setup-git 으로 로그인할 수 있습니다.';

// What the user typed, as a git address: owner/name and github.com/owner/name mean GitHub over
// https; https://, ssh://, git@host:path are taken as they are (file:// for tests).
function relayUrl(input) {
  let s = String(input || '').trim().replace(/\/+$/, '');
  if (!s) fail(tr('저장소를 적어 주세요 (예: 계정/fw-sessions).'));
  if (/^github\.com\//i.test(s)) s = 'https://' + s;
  if (/^[^\s/:@]+@[^\s/:@]+\.[a-z]{2,}\//i.test(s)) fail(tr('저장소 앞부분은 이메일이 아니라 GitHub 계정 이름입니다 (계정/저장소).'));
  if (REPO_RE.test(s)) return 'https://github.com/' + s + '.git';
  const m = /^(https?):\/\/([^/\s]+)(\/[^\s]*)$/i.exec(s);
  if (m) {
    if (m[2].includes('@')) fail(tr('주소에 계정·비밀번호·토큰을 넣지 마세요. 로그인은 이 기기의 git이 합니다.'));
    return /^github\.com$/i.test(m[2]) && !/\.git$/.test(s) ? s + '.git' : s;
  }
  if (/^ssh:\/\/[^\s]+$/i.test(s) || /^[\w.-]+@[\w.-]+:[^\s]+$/.test(s) || /^file:\/\/[^\s]+$/i.test(s)) return s;
  fail(tr('저장소는 계정/저장소 (GitHub) 또는 git 주소(https://…, git@…)로 적어 주세요.'));
}
// owner/name for a GitHub address, else the address.
const relayName = (url) => { const m = /github\.com[/:]([^/\s]+\/[^/\s]+?)(\.git)?$/i.exec(url || ''); return m ? m[1] : url; };

// Whether anyone can read it: asked without any sign-in (an empty config file instead of the
// user's, no credential helper, an empty home for .netrc). true: public; false: the server asked
// for a sign-in; null: not known (an address that cannot be asked so, or another failure).
const AUTH_ASKED_RE = /could not read Username|terminal prompts disabled|Authentication failed|Repository not found|requested URL returned error: (401|403|404)|HTTP Basic: Access denied|Invalid username or password/i;
// The address to ask without signing in: https as it is, GitHub's ssh form as https; else none.
function anonUrl(url) {
  const m = /^(?:git@github\.com:|ssh:\/\/git@github\.com\/)(.+?)(?:\.git)?$/i.exec(url);
  return m ? 'https://github.com/' + m[1] + '.git' : /^https?:\/\//i.test(url) ? url : null;
}
async function relayIsPublic(url) {
  const anon = anonUrl(url);
  if (!anon) return null;
  const home = path.join(os.tmpdir(), 'fw-anon-home');
  const empty = path.join(home, 'empty.gitconfig');
  try { fs.mkdirSync(home, { recursive: true }); fs.writeFileSync(empty, ''); } catch { /* git says why below */ }
  const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: empty,
    GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_ASKPASS: '', SSH_ASKPASS: '' };
  const r = await run('git', ['-c', 'credential.helper=', 'ls-remote', anon, 'HEAD'], { cwd: home, env, timeout: 30 * 1000 });
  if (r.code === 0) return true;
  return AUTH_ASKED_RE.test(r.err) ? false : null;
}

function relayConfig() {
  try { const c = JSON.parse(fs.readFileSync(relayFile(), 'utf8')); if (c && typeof c.url === 'string' && c.url) return c; } catch { /* none */ }
  return null;
}
// The repository the old GitHub setup used, to offer it again (its token is not used).
// Read once after the update: the token and key are dropped from the file right away, only the
// repository name stays (to fill the form).
function legacyRepo() {
  let c;
  try { c = JSON.parse(fs.readFileSync(legacyGhFile(), 'utf8')); } catch { return null; }
  const repo = c && REPO_RE.test(c.repo || '') ? c.repo : null;
  if (c && (c.token || c.key)) {
    try { if (repo) fs.writeFileSync(legacyGhFile(), JSON.stringify({ repo }), { mode: 0o600 }); else fs.unlinkSync(legacyGhFile()); } catch { /* read-only: left */ }
  }
  return repo;
}
// What the screen may see.
const relayPublic = (c) => (c ? { configured: true, url: c.url, repo: relayName(c.url) } : { configured: false, legacyRepo: legacyRepo() });

// The bare repository the relay works in: objects are made and fetched here; the repository is
// its promisor remote, so a listing fetches commits only and a package's bytes come when read.
let relayReady = null; // the address the relay repository was last set up for, in this process
async function relayRepo(c) {
  const d = relayDir();
  if (relayReady === d + '\n' + c.url && fs.existsSync(path.join(d, 'HEAD'))) return d;
  if (!fs.existsSync(path.join(d, 'HEAD'))) {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    const r = await run('git', ['-c', 'safe.directory=*', 'init', '-q', '--bare', d]);
    if (r.code !== 0) fail(tr('git을 쓸 수 없습니다') + ': ' + gitWhy(r));
  }
  for (const [k, v] of [['remote.relay.url', c.url], ['remote.relay.promisor', 'true'], ['remote.relay.partialclonefilter', 'blob:none'],
    ['extensions.partialClone', 'relay'], ['gc.auto', '0'], ['fetch.prune', 'true']]) {
    const r = await relayGit(['config', k, v]);
    if (r.code !== 0) fail(tr('git을 쓸 수 없습니다') + ': ' + gitWhy(r));
  }
  relayReady = d + '\n' + c.url;
  return d;
}
// One relay operation at a time: they share the relay repository (its config, and a prune that
// would remove another's objects before they are pushed).
let relayQueue = Promise.resolve();
function relayLocked(fn) {
  return (...a) => {
    const p = relayQueue.then(() => fn(...a));
    relayQueue = p.catch(() => {});
    return p;
  };
}
// Objects no longer needed here (a package sent or taken) go at once: it holds sealed bytes only,
// but they need not stay on the device.
const relayTidy = () => relayGit(['prune', '--expire=now']).catch(() => {});

async function relayObject(buf) {
  const r = await relayGit(['hash-object', '-w', '--stdin'], { input: buf });
  if (r.code !== 0) fail(tr('git을 쓸 수 없습니다') + ': ' + gitWhy(r));
  return r.out.toString('utf8').trim();
}
// A commit with no parent holding the given files; the summary is its message.
async function relayCommit(files, message) {
  let list = '';
  for (const [name, buf] of Object.entries(files)) list += '100644 blob ' + (await relayObject(buf)) + '\t' + name + '\n';
  const t = await relayGit(['mktree'], { input: list });
  if (t.code !== 0) fail(tr('git을 쓸 수 없습니다') + ': ' + gitWhy(t));
  const who = ['-c', 'user.name=FieldWind', '-c', 'user.email=fieldwind@localhost'];
  const cm = await relayGit([...who, 'commit-tree', t.out.toString('utf8').trim(), '-m', message]);
  if (cm.code !== 0) fail(tr('git을 쓸 수 없습니다') + ': ' + gitWhy(cm));
  return cm.out.toString('utf8').trim();
}

const RELAY_README = '# FieldWind handoff\n\nFieldWind passes Claude Code sessions between a phone and a PC through this private repository:\n'
  + 'each waiting package is a branch fw/<session id>, encrypted with a one-time code, deleted once received.\nKeep main as the default branch.\n';

// Checks this device can write to it (and that it is not public), then saves it. An empty
// repository first gets a main branch, so that main and not a package becomes its default
// branch (GitHub refuses to delete the default branch). The old GitHub setup is removed.
async function relaySetupNow({ repo }) {
  const url = relayUrl(repo);
  const c = { url, at: Date.now() };
  await relayRepo(c);
  const ls = await relayGit(['ls-remote', '--symref', 'relay'], { net: true });
  if (ls.code !== 0) fail(tr('이 기기의 git으로 저장소({repo})에 접속하지 못했습니다', { repo: relayName(url) }) + ': ' + gitWhy(ls) + '\n' + tr(SIGNIN_HINT));
  const text = ls.out.toString('utf8');
  const branches = text.split('\n').map((l) => l.split('\t')[1] || '').filter((r) => r.startsWith('refs/heads/'));
  const noWrite = (r) => fail(tr('저장소({repo})를 읽을 수는 있지만 쓸 수 없습니다', { repo: relayName(url) }) + ': ' + gitWhy(r) + '\n' + tr(SIGNIN_HINT));
  if (!branches.some((r) => !r.startsWith(RELAY_REF))) {
    // No branch of its own yet: main, which also proves write access.
    const first = await relayCommit({ 'README.md': Buffer.from(RELAY_README) }, 'FieldWind handoff relay');
    const p = await relayGit(['push', '--quiet', 'relay', first + ':refs/heads/main'], { net: true });
    await relayTidy();
    if (p.code !== 0) noWrite(p);
  } else {
    // Write access: a push that is only tried (GitHub refuses it at once without the right).
    const probe = await relayCommit({ 'check.txt': Buffer.from('fieldwind\n') }, 'fieldwind check');
    const dry = await relayGit(['push', '--dry-run', '--quiet', 'relay', probe + ':' + RELAY_REF + '_check'], { net: true });
    await relayTidy();
    if (dry.code !== 0) noWrite(dry);
  }
  const head = /^ref: (refs\/heads\/\S+)\tHEAD$/m.exec(text);
  if (head && head[1].startsWith(RELAY_REF)) fail(tr('저장소의 기본 가지가 FieldWind 꾸러미({branch})로 되어 있어 받은 뒤 지울 수 없습니다. GitHub의 저장소 Settings > General > Default branch를 main으로 바꾼 뒤 다시 저장하세요.', { branch: head[1].slice('refs/heads/'.length) }));
  const pub = await relayIsPublic(url);
  if (pub === true) fail(tr('공개 저장소입니다. 내용은 암호화되지만 누구나 내려받을 수 있으니 비공개(private) 저장소만 씁니다.'));
  if (pub === null && anonUrl(url)) fail(tr('저장소가 비공개인지 확인하지 못했습니다. 잠시 뒤 다시 저장해 보세요.'));
  fs.mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  const tmp = relayFile() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(c), { mode: 0o600 });
  fs.renameSync(tmp, relayFile());
  try { fs.unlinkSync(legacyGhFile()); } catch { /* none */ }
  return c;
}
function relayForget() {
  try { fs.unlinkSync(relayFile()); } catch { /* none */ }
  try { fs.unlinkSync(legacyGhFile()); } catch { /* none */ }
  relayReady = null;
  try { fs.rmSync(relayDir(), { recursive: true, force: true }); } catch { /* left */ }
}

// Uploads a package; returns the one-time code to show (the receiver types it).
async function relayPushNow(c, pkg) {
  const code = newCode(12);
  const salt = crypto.randomBytes(16).toString('hex');
  const key = deriveKey(code, salt);
  const data = seal(key, toBytes(pkg));
  if (data.length > RELAY_MAX) fail(tr('꾸러미가 {size}로 너무 큽니다 (저장소 방식은 90 MB까지). 같은 Wi-Fi 방식을 쓰세요.', { size: mb(data.length) }));
  const secret = seal(key, Buffer.from(JSON.stringify({ sessionId: pkg.sessionId, prompt: pkg.prompt })));
  const meta = { app: 'fieldwind-handoff', v: 1, salt, at: Date.now(), size: data.length, count: pkgCount(pkg), vcs: pkg.vcs.type,
    from: { host: pkg.from.host, platform: pkg.from.platform, folder: path.basename(String(pkg.from.root).replace(/\\/g, '/')) } };
  await relayRepo(c);
  const commit = await relayCommit({ 'package.bin': data, 'summary.bin': secret }, JSON.stringify(meta));
  // A package of the same session not yet taken is replaced (its code no longer opens anything).
  const p = await relayGit(['push', '--quiet', 'relay', '+' + commit + ':' + RELAY_REF + pkg.sessionId], { net: true });
  await relayTidy();
  if (p.code !== 0) fail(tr('저장소에 올리지 못했습니다') + ': ' + gitWhy(p) + '\n' + tr(SIGNIN_HINT));
  return { code, size: data.length, repo: relayName(c.url) };
}

// Packages waiting in the repository, newest first (commits only are fetched).
async function relayListNow(c) {
  await relayRepo(c);
  const unread = (r) => fail(tr('저장소({repo})를 읽지 못했습니다', { repo: relayName(c.url) }) + ': ' + gitWhy(r) + '\n' + tr(SIGNIN_HINT));
  // A fetch whose pattern matches nothing fails without a word: ask first.
  const ls = await relayGit(['ls-remote', 'relay', RELAY_REF + '*'], { net: true });
  if (ls.code !== 0) unread(ls);
  if (!ls.out.toString('utf8').trim()) {
    const old = await relayGit(['for-each-ref', '--format=%(refname)', RELAY_LOCAL]);
    for (const ref of old.out.toString('utf8').split('\n').filter(Boolean)) await relayGit(['update-ref', '-d', ref]);
    return [];
  }
  const f = await relayGit(['fetch', '--quiet', '--depth=1', '--filter=blob:none', '--prune', 'relay', '+' + RELAY_REF + '*:' + RELAY_LOCAL + '*'], { net: true });
  if (f.code !== 0) unread(f);
  const r = await relayGit(['for-each-ref', '--format=%(refname)%00%(objectname)%00%(contents)%01', RELAY_LOCAL]);
  const out = [];
  for (const rec of r.out.toString('utf8').split('\x01')) {
    const [ref, commit, msg] = rec.replace(/^\n/, '').split('\0');
    const id = String(ref || '').slice(RELAY_LOCAL.length);
    if (!UUID_RE.test(id)) continue;
    let m = null; try { m = JSON.parse(String(msg || '').trim()); } catch { /* not ours */ }
    if (!m || m.app !== 'fieldwind-handoff' || !/^[0-9a-f]{32}$/.test(m.salt || '')) { out.push({ sessionId: id, unreadable: true }); continue; }
    out.push({ sessionId: id, commit, at: m.at, size: m.size, count: m.count, vcs: m.vcs, from: m.from || {}, salt: m.salt });
  }
  out.sort((a, b) => (b.at || 0) - (a.at || 0));
  return out;
}

// Opens one package with the code: the small sealed summary first (a wrong code costs no download).
async function relayTakeNow(c, id, code) {
  if (!UUID_RE.test(String(id || ''))) fail(tr('잘못된 세션 ID입니다.'));
  if (normCode(code).length !== 12) fail(tr('코드는 보낸 쪽 화면의 12글자입니다 (예: K7QM-4XPA-R2D8).'));
  const it = (await relayListNow(c)).find((x) => x.sessionId === id);
  if (!it) fail(tr('저장소에 이 세션이 없습니다 (이미 받았을 수 있습니다).'));
  if (it.unreadable) fail(tr('FieldWind 세션 꾸러미가 아닙니다.'));
  const key = deriveKey(code, it.salt);
  const s = await relayGit(['cat-file', 'blob', it.commit + ':summary.bin'], { net: true });
  if (s.code !== 0) fail(tr('저장소에서 내려받지 못했습니다') + ': ' + gitWhy(s));
  let summary;
  try { summary = JSON.parse(open(key, s.out).toString('utf8')); } catch { fail(tr('코드가 맞지 않습니다. 보낸 쪽 화면의 코드를 다시 확인하세요.')); }
  const b = await relayGit(['cat-file', 'blob', it.commit + ':package.bin'], { net: true, maxBytes: MAX_PACKAGE });
  if (b.code !== 0 || b.big) fail(tr('저장소에서 내려받지 못했습니다') + ': ' + gitWhy(b));
  const pkg = fromBytes(open(key, b.out));
  if (pkg.sessionId !== id || summary.sessionId !== id) fail(tr('FieldWind 세션 꾸러미가 아닙니다.'));
  return { pkg, commit: it.commit };
}

// After taking it: the branch goes, unless a newer package of the session replaced it meanwhile.
async function relayRemoveNow(c, id, commit) {
  await relayRepo(c);
  const p = await relayGit(['push', '--quiet', '--force-with-lease=' + RELAY_REF + id + ':' + commit, 'relay', ':' + RELAY_REF + id], { net: true });
  await relayGit(['update-ref', '-d', RELAY_LOCAL + id]);
  await relayTidy();
  return p.code === 0;
}
const relaySetup = relayLocked(relaySetupNow);
const relayPush = relayLocked(relayPushNow);
const relayList = relayLocked(relayListNow);
const relayTake = relayLocked(relayTakeNow);
const relayRemove = relayLocked(relayRemoveNow);


// ---------------------------------------------------------------- command line (PC)

const USAGE = `FieldWind 세션 주고받기 (PC 쪽)

같은 Wi-Fi
  node pocket-handoff.js <휴대폰 주소> <코드>
      휴대폰의 "PC에서 받기" 화면이면: 이 폴더의 세션을 골라 휴대폰으로 보냅니다.
      휴대폰의 "PC로 보내기" 화면이면: 휴대폰의 세션을 이 폴더로 받습니다.

비공개 git 저장소 (어디서든, 이 PC의 git 로그인을 씀)
  node pocket-handoff.js setup <계정/저장소>     저장소 정하기 (휴대폰과 같은 저장소, 한 번만)
                                                 GitHub이면 계정/저장소, 다른 곳이면 git 주소
  node pocket-handoff.js setup                   지금 설정 보기
  node pocket-handoff.js push                    이 폴더의 세션을 골라 올리기 (코드가 나옴)
  node pocket-handoff.js pull [ID]               올라온 세션을 이 폴더로 받기 (보낸 쪽 코드를 넣음)

  node pocket-handoff.js list                    이 폴더의 세션 목록

옵션
  --dir <폴더>       현재 폴더 대신 이 폴더 (프로젝트 폴더)
  --session <ID>     보낼 세션 (없으면 이 폴더의 세션 목록에서 번호로 고름)
  --all              이 폴더의 세션 전체
  --code <코드>      pull 할 때 보낸 쪽 화면의 코드 (없으면 물어봄)
  --yes              묻지 않고 진행
`;

function parseArgs(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dir') o.dir = argv[++i];
    else if (a === '--session') o.session = argv[++i];
    else if (a === '--code') o.code = argv[++i];
    else if (a === '--yes' || a === '-y') o.yes = true;
    else if (a === '--all') o.all = true;
    else if (a === '-h' || a === '--help') o.help = true;
    else o._.push(a);
  }
  return o;
}

function ask(q) {
  return new Promise((resolve) => {
    const rl = require('readline').createInterface({ input: process.stdin, output: process.stdout });
    rl.question(q, (a) => { rl.close(); resolve(a.trim()); });
  });
}

const ago = (ms) => { const s = Math.round((Date.now() - ms) / 1000); return s < 60 ? tr('{n}초 전', { n: s }) : s < 3600 ? tr('{n}분 전', { n: Math.round(s / 60) }) : s < 86400 ? tr('{n}시간 전', { n: Math.round(s / 3600) }) : tr('{n}일 전', { n: Math.round(s / 86400) }); };
const mb = (n) => (n / 1024 / 1024).toFixed(1) + ' MB';

// Which sessions to send: --session, --all, or a numbered list of this folder's sessions
// (newest first) whose last entry is all of them. null: cancelled.
async function cliPick(o, root) {
  if (o.session) return { ids: [o.session], ask: true };
  const list = await listSessions(root);
  if (!list.length) fail(tr('이 폴더({dir})에 Claude Code 세션이 없습니다. 프로젝트 폴더에서 실행하거나 --dir 로 지정하세요.', { dir: root }));
  if (o.all) return { ids: list.map((x) => x.id), ask: !o.yes };
  if (o.yes || list.length === 1) return { ids: [list[0].id], ask: !o.yes };
  const shown = list.slice(0, 15);
  const sent = readState().sent;
  console.log(tr('이 폴더의 세션 ({dir}):', { dir: root }));
  shown.forEach((x, i) => console.log(String(i + 1).padStart(2) + ') ' + ago(x.mtime).padEnd(7) + mb(x.size).padStart(9) + '  ' + (sent[x.id] ? '[' + tr('넘김') + '] ' : '') + (x.prompt || tr('(내용 없음)'))));
  if (list.length > shown.length) console.log('    … ' + tr('그 밖에 {n}개 (전체에 포함)', { n: list.length - shown.length }));
  const allN = shown.length + 1;
  console.log(String(allN).padStart(2) + ') ' + tr('세션 전체 ({n}개, {size})', { n: list.length, size: mb(list.reduce((a, x) => a + x.size, 0)) }));
  const a = await ask(tr('보낼 번호 [1]:') + ' ');
  const n = a === '' ? 1 : Number(a);
  if (n === allN) return { ids: list.map((x) => x.id), ask: false };
  if (!(Number.isInteger(n) && n >= 1 && n <= shown.length)) return null;
  return { ids: [shown[n - 1].id], ask: false };
}

// Shows what goes, asks unless the pick was the answer, packs.
async function cliPack(o, root, where) {
  const pick = await cliPick(o, root);
  if (!pick) { console.log(tr('취소했습니다.')); return null; }
  const id = pick.ids[0];
  const file = await sessionFile(id, root);
  if (!file) fail(tr('세션을 찾지 못했습니다') + ': ' + id);
  const st = await fsp.stat(file);
  if (pick.ids.length > 1) {
    console.log(tr('보낼 세션: {n}개 (이어가기는 가장 최근 세션: {first})', { n: pick.ids.length, first: (await firstPrompt(file)) || id }));
  } else {
    console.log(tr('보낼 세션:') + ' ' + id);
    console.log('  ' + tr('첫 요청:') + ' ' + ((await firstPrompt(file)) || tr('(없음)')));
    console.log('  ' + tr('마지막 활동: {ago}, 기록 {size}', { ago: ago(st.mtimeMs), size: mb(st.size) }));
  }
  const rec = readState().received[id];
  const justReceived = rec && Math.abs(rec.at - st.mtimeMs) < 10 * 1000;
  if (!justReceived && Date.now() - st.mtimeMs < 60 * 1000) console.log('  ! ' + tr('방금까지 쓰던 세션입니다. PC의 Claude Code에서 이 세션을 닫은 뒤 보내세요.'));
  if (pick.ask && !/^y(es)?$/i.test(await ask(tr('{where} 보낼까요? [y/N]', { where }) + ' '))) { console.log(tr('취소했습니다.')); return null; }
  console.log(tr('꾸러미를 만드는 중…'));
  const pkg = await pack(pick.ids, { root });
  const v = pkg.vcs;
  if (v.type === 'git') console.log('  git: ' + (v.branch || '(detached)') + ' ' + v.head.slice(0, 8) + (v.ahead ? ', ' + tr('원격에 없는 커밋 {n}개', { n: v.ahead }) : '') + ', ' + (Buffer.from(v.diff, 'base64').length ? tr('커밋 안 한 변경 있음') : tr('커밋 안 한 변경 없음')) + ', ' + tr('새 파일 {n}개', { n: v.files.length }));
  else if (v.type === 'svn') console.log('  svn: r' + v.rev + ', ' + tr('바뀐 파일 {n}개, 지운 파일 {d}개', { n: v.files.length, d: v.deleted.length }));
  else console.log('  ' + tr('버전 관리 없음: 대화 기록만 보냅니다.'));
  if (v.skipped && v.skipped.length) console.log('  ' + tr('너무 커서 빼는 파일:') + ' ' + v.skipped.join(', '));
  return pkg;
}

function printReceived(res) {
  console.log('\n' + tr('받았습니다.'));
  for (const n of res.notes) console.log('  · ' + n);
  console.log('\n' + tr('이어서 작업하려면:'));
  console.log('  · ' + tr('Claude 데스크톱 앱: 이 폴더({dir})로 새 세션을 열고 입력창에 /resume 을 입력해 고릅니다.', { dir: res.root }));
  // The terminal line only where the Claude Code command is on PATH (a PC with the desktop app
  // alone has none, and `claude` there fails).
  if (hasClaudeCli()) console.log('  · ' + tr('터미널: cd "{dir}" 한 뒤 claude --resume {id}', { dir: res.root, id: res.sessionId }));
}

// Whether `claude` runs from a terminal here: an executable of that name on PATH (Windows: with
// one of PATHEXT's endings). POCKET_HANDOFF_CLAUDE=0/1 decides instead (tests).
function hasClaudeCli() {
  const force = process.env.POCKET_HANDOFF_CLAUDE;
  if (force === '0' || force === '1') return force === '1';
  const win = process.platform === 'win32';
  const exts = win ? String(process.env.PATHEXT || '.EXE;.CMD;.BAT;.PS1').split(';').filter(Boolean).concat(['.ps1']) : [''];
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      try { if (fs.statSync(path.join(dir.replace(/^"|"$/g, ''), 'claude' + ext)).isFile()) return true; } catch { /* not here */ }
    }
  }
  return false;
}

async function cliSend(base, h, key, o, root) {
  const pkg = await cliPack(o, root, tr('휴대폰으로'));
  if (!pkg) return;
  const body = seal(key, toBytes(pkg));
  console.log(tr('보내는 중… ({size})', { size: mb(body.length) }));
  const h2 = await hello(base.slice(7));
  const r = await request('POST', base + '/package', { headers: { 'x-challenge': h2.challenge, 'x-proof': proofOf(key, h2.challenge) }, body, timeout: 10 * 60 * 1000 });
  let out; try { out = JSON.parse(r.body.toString('utf8')); } catch { out = {}; }
  if (r.status !== 200) fail(tr('휴대폰이 받지 못했습니다') + ': ' + (out.error || r.status));
  markSent(pkg, 'phone');
  console.log('\n' + (pkgCount(pkg) > 1 ? tr('보냈습니다 (세션 {n}개). 휴대폰에서 이어서 작업하세요.', { n: pkgCount(pkg) }) : tr('보냈습니다. 휴대폰에서 이어서 작업하세요.')));
  for (const n of (out.result && out.result.notes) || []) console.log('  · ' + n);
  console.log(tr('작업이 끝나면 휴대폰에서 "PC로 보내기"로 돌려받으세요. 그 전에 PC에서 이 세션을 이어가면 기록이 갈라집니다.'));
}

async function cliReceive(base, h, key, o, root) {
  const s = h.summaryOpen || {};
  console.log(tr('휴대폰이 보내는 세션:') + ' ' + (s.sessionId || '?'));
  if (s.prompt) console.log('  ' + tr('첫 요청:') + ' ' + s.prompt);
  console.log('  ' + tr('받을 폴더:') + ' ' + root);
  if (!o.yes && !/^y(es)?$/i.test(await ask(tr('이 폴더로 받을까요? [y/N]') + ' '))) { console.log(tr('취소했습니다.')); return; }
  const h2 = await hello(base.slice(7));
  const r = await request('GET', base + '/package', { headers: { 'x-challenge': h2.challenge, 'x-proof': proofOf(key, h2.challenge) }, timeout: 10 * 60 * 1000 });
  if (r.status !== 200) { let e = {}; try { e = JSON.parse(r.body.toString('utf8')); } catch { /* binary */ } fail(tr('받지 못했습니다') + ': ' + (e.error || r.status)); }
  printReceived(await unpack(fromBytes(open(key, r.body)), root, { asCli: true }));
}

async function cliSetup(o) {
  const a = o._[1];
  if (!a) {
    const c = relayConfig();
    if (c) { console.log(tr('저장소:') + ' ' + relayName(c.url) + (relayName(c.url) !== c.url ? '  (' + c.url + ')' : '')); return; }
    const old = legacyRepo();
    console.log(tr('저장소 설정이 없습니다. 휴대폰과 같은 비공개 저장소를 적어 주세요:') + '\n  node pocket-handoff.js setup <' + tr('계정/저장소') + '>' + (old ? '\n  ' + tr('(전에 쓰던 저장소: {repo})', { repo: old }) : ''));
    return;
  }
  if (a === 'forget') { relayForget(); console.log(tr('저장소 설정을 지웠습니다. 저장소 내용은 그대로 둡니다.')); return; }
  console.log(tr('저장소를 확인하는 중… (이 PC의 git 로그인을 씁니다)'));
  const c = await relaySetup({ repo: a });
  console.log('\n' + tr('연결했습니다: {repo} (쓰기 권한, 비공개 확인)', { repo: relayName(c.url) }));
  console.log(tr('휴대폰에도 같은 저장소를 적어 두면, 이제 어디서든 push / pull 로 주고받습니다.'));
}

function needRelay() {
  const c = relayConfig();
  if (!c) {
    const old = legacyRepo();
    fail(tr('저장소 설정이 없습니다. 먼저 실행하세요:') + '\n  node pocket-handoff.js setup ' + (old || '<' + tr('계정/저장소') + '>'));
  }
  return c;
}

// The code, big enough to read off a phone across the desk.
function printCode(code) {
  console.log('\n  ' + tr('코드') + ':  ' + code + '\n');
}

async function cliPush(o, root) {
  const c = needRelay();
  const pkg = await cliPack(o, root, tr('저장소({repo})로', { repo: relayName(c.url) }));
  if (!pkg) return;
  console.log(tr('올리는 중…'));
  const r = await relayPush(c, pkg);
  markSent(pkg, 'phone');
  console.log('\n' + (pkgCount(pkg) > 1 ? tr('올렸습니다 (세션 {n}개, {size}).', { n: pkgCount(pkg), size: mb(r.size) }) : tr('올렸습니다 ({size}).', { size: mb(r.size) })));
  printCode(r.code);
  console.log(tr('휴대폰에서 "PC에서 받기" > git 저장소 > 받기를 누르고 이 코드를 넣으세요. 코드는 다시 보여 주지 않습니다 (잊으면 다시 올리면 됩니다).'));
  console.log(tr('그 전에 PC에서 이 세션을 이어가면 기록이 갈라집니다.'));
}

async function cliPull(o, root) {
  const c = needRelay();
  console.log(tr('저장소를 읽는 중…'));
  const list = (await relayList(c)).filter((x) => !x.unreadable);
  if (!list.length) { console.log(tr('받을 세션이 없습니다 ({repo}).', { repo: relayName(c.url) })); return; }
  const line = (x) => ago(x.at).padEnd(7) + ' ' + (x.from.host || '?') + ' · ' + (x.from.folder || '') + ' · ' + (x.count > 1 ? tr('세션 {n}개', { n: x.count }) + ' · ' : '') + mb(x.size || 0);
  let it;
  const want = o._[1];
  if (want) {
    it = list.find((x) => x.sessionId.startsWith(want));
    if (!it) fail(tr('그 ID로 올라온 세션이 없습니다') + ': ' + want);
  } else if (list.length === 1 || o.yes) it = list[0];
  else {
    list.forEach((x, i) => console.log((i + 1) + ') ' + line(x)));
    const n = Number(await ask(tr('받을 번호:') + ' '));
    it = list[n - 1];
    if (!it) { console.log(tr('취소했습니다.')); return; }
  }
  console.log(tr('받을 세션:') + ' ' + it.sessionId + '\n  ' + line(it) + '\n  ' + tr('받을 폴더:') + ' ' + root);
  const code = o.code || await ask(tr('보낸 쪽 화면의 코드 (12글자):') + ' ');
  if (!code) { console.log(tr('취소했습니다.')); return; }
  console.log(tr('내려받는 중…'));
  const { pkg, commit } = await relayTake(c, it.sessionId, code);
  console.log(tr('첫 요청:') + ' ' + (pkg.prompt || tr('(없음)')));
  if (!o.yes && !/^y(es)?$/i.test(await ask(tr('이 폴더로 받을까요? [y/N]') + ' '))) { console.log(tr('취소했습니다. 저장소에는 그대로 남아 있습니다.')); return; }
  const res = await unpack(pkg, root, { asCli: true });
  if (!(await relayRemove(c, it.sessionId, commit))) res.notes.push(tr('저장소의 꾸러미를 지우지 못했습니다 (그 사이 같은 세션이 다시 올라왔거나 연결 문제). 받은 것은 그대로 쓰면 됩니다.'));
  printReceived(res);
}

async function main(argv) {
  const o = parseArgs(argv);
  if (o.help || !o._.length) { console.log(tr(USAGE)); return; }
  const root = path.resolve(o.dir || process.cwd());
  const cmd = o._[0];
  if (cmd === 'list') {
    const list = await listSessions(root);
    if (!list.length) { console.log(tr('이 폴더({dir})에 세션이 없습니다.', { dir: root })); return; }
    const sent = readState().sent;
    for (const s of list.slice(0, 15)) console.log(s.id + '  ' + ago(s.mtime).padEnd(7) + '  ' + (sent[s.id] ? '[' + tr('휴대폰으로 넘김') + '] ' : '') + (s.prompt || ''));
    return;
  }
  if (cmd === 'setup') return cliSetup(o);
  if (cmd === 'push') return cliPush(o, root);
  if (cmd === 'pull') return cliPull(o, root);
  if (o._.length < 2) { console.log(tr(USAGE)); process.exitCode = 1; return; }
  const [addr, code] = o._;
  if (normCode(code).length !== 8) fail(tr('코드는 휴대폰 화면의 8글자입니다 (예: K7QM-4XPA).'));
  const base = baseUrl(addr);
  const h = await hello(addr);
  const key = deriveKey(code, h.salt);
  // A wrong code shows here, before anything is packed or sent.
  try { h.summaryOpen = JSON.parse(open(key, Buffer.from(String(h.summary || ''), 'base64')).toString('utf8')); } catch { fail(tr('코드가 맞지 않습니다. 휴대폰 화면의 코드를 다시 확인하세요.')); }
  if (h.mode === 'receive') await cliSend(base, h, key, o, root);
  else if (h.mode === 'send') await cliReceive(base, h, key, o, root);
  else if (h.mode === 'github') fail(tr('휴대폰의 FieldWind가 옛 버전입니다 (GitHub 설정 넘기기는 없어졌습니다). 휴대폰에서 업데이트한 뒤 저장소 방식을 쓰세요.'));
  else fail(tr('알 수 없는 모드: {mode} (휴대폰의 FieldWind가 더 새 버전입니다. pocket-handoff.js를 다시 받으세요.)', { mode: h.mode }))
;
}

module.exports = {
  PORT, HandoffError, pack, unpack, listen, markSent, sentMark, clearSentMark, readState, listSessions,
  makeRewriter, normRemote, detectVcs, hasClaudeCli, newCode, deriveKey, proofOf, seal, open, toBytes, fromBytes, hello, request, baseUrl, main, encodeDir,
  relayUrl, relayName, relayIsPublic, relayConfig, relayPublic, relaySetup, relayForget, relayPush, relayList, relayTake, relayRemove,
};

if (require.main === module) {
  interactiveGit = true;
  main(process.argv.slice(2)).catch((e) => {
    console.error('\n' + (e instanceof HandoffError ? e.message : (e.stack || e.message)));
    process.exitCode = 1;
  });
}
