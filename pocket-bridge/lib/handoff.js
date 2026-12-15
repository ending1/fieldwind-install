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

function run(cmd, args, { cwd, input, maxBytes = 1024 * 1024 * 1024 } = {}) {
  return new Promise((resolve) => {
    let p;
    try { p = spawn(cmd, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }); } catch (e) { resolve({ code: -1, out: Buffer.alloc(0), err: e.message }); return; }
    const out = []; const err = []; let n = 0;
    p.stdout.on('data', (d) => { n += d.length; if (n <= maxBytes) out.push(d); });
    p.stderr.on('data', (d) => err.push(d));
    p.on('error', (e) => resolve({ code: -1, out: Buffer.alloc(0), err: e.message }));
    p.on('close', (code) => resolve({ code, out: Buffer.concat(out), err: Buffer.concat(err).toString('utf8').trim(), big: n > maxBytes }));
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
    if (typeof v === 'string') return str(v);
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

async function receiveGit(v, inc, sent, notes) {
  if (v.type !== 'git') fail(tr('받는 폴더가 git 저장소가 아닙니다. 보낸 쪽은 git 저장소였습니다 ({remote}).', { remote: inc.remote || tr('원격 없음') }));
  if (inc.remote && v.remote && normRemote(inc.remote) !== normRemote(v.remote)) fail(tr('다른 저장소입니다.\n보낸 쪽: {from}\n받는 쪽: {to}', { from: inc.remote, to: v.remote }));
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
    if (head !== inc.head) {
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

function newCode() {
  const b = crypto.randomBytes(8);
  let c = '';
  for (let i = 0; i < 8; i++) c += CODE_ABC[b[i] % CODE_ABC.length];
  return c.slice(0, 4) + '-' + c.slice(4);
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
// mode 'github': the GitHub setup, either way: gives `pkg` (this device's, or null) or takes one.
// status(): { state: waiting | working | done | error | closed, ... }
async function listen({ mode, pkg, onPackage, onSent, summary, port = PORT, host = '0.0.0.0' }) {
  const code = newCode();
  const salt = crypto.randomBytes(16).toString('hex');
  const key = deriveKey(code, salt);
  const gives = mode === 'send' || (mode === 'github' && !!pkg);
  const takes = mode === 'receive' || mode === 'github';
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
      if (req.method === 'GET' && mode === 'github' && !gives) return json(res, 404, { error: tr('이 기기에는 GitHub 설정이 없습니다.') });
      if (gives && req.method === 'GET') {
        st.state = 'working';
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': body.length });
        res.end(body, () => {
          st.state = 'done';
          st.result = mode === 'github' ? { github: 'out', repo: pkg.repo, broadToken: broadToken(pkg.token) } : { sent: true, sessionId: pkg.sessionId };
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

// ---------------------------------------------------------------- GitHub private repository (relay)
//
// For when the two devices are not on one network. Packages go to pocket-handoff/ in a private
// repository the user owns, encrypted with a key both devices share (the setup code
// ph1:owner/repo:KEY); the receiver deletes them after taking them. The token stays on the
// device that entered it (state dir, mode 0600) and is never shown again.

const GH_API = () => process.env.POCKET_HANDOFF_GH_API || 'https://api.github.com';
const GH_DIR = 'pocket-handoff';
const GH_MAX = 90 * 1024 * 1024; // the contents API takes files up to 100 MB
const REPO_RE = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;

const ghFile = () => path.join(stateDir(), 'github.json');
function ghConfig() {
  try { const c = JSON.parse(fs.readFileSync(ghFile(), 'utf8')); if (c && REPO_RE.test(c.repo) && c.token && c.key) return c; } catch { /* none */ }
  return null;
}
function ghSave(c) {
  fs.mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  const tmp = ghFile() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(c), { mode: 0o600 });
  fs.renameSync(tmp, ghFile());
}
function ghForget() { try { fs.unlinkSync(ghFile()); } catch { /* none */ } }
const setupCode = (c) => 'ph1:' + c.repo + ':' + Buffer.from(c.key, 'base64').toString('base64url');
function parseSetupCode(s) {
  const m = /^ph1:([^:\s]+):([A-Za-z0-9_-]{43})$/.exec(String(s || '').trim());
  if (!m || !REPO_RE.test(m[1])) return null;
  const key = Buffer.from(m[2], 'base64url');
  return key.length === 32 ? { repo: m[1], key: key.toString('base64') } : null;
}
// The whole setup, token included, for the other device over the code-sealed Wi-Fi link.
const ghShare = (c) => ({ kind: 'github', repo: c.repo, token: c.token, key: c.key });
const ghFp = (c) => sha(Buffer.from(c.key, 'base64')).slice(0, 12);
// Before the code is proved: only which repository, and whether the keys match.
const ghSummary = (c) => ({ kind: 'github', github: c ? { repo: c.repo, fp: ghFp(c) } : null });
// A setup from the other device: checked against GitHub (private, token works), then saved.
async function ghAdopt(x) {
  if (!x || x.kind !== 'github' || !REPO_RE.test(x.repo || '') || typeof x.token !== 'string' || !x.token
    || typeof x.key !== 'string' || Buffer.from(x.key, 'base64').length !== 32) fail(tr('GitHub 설정 형식이 아닙니다.'));
  const c = { repo: x.repo, token: x.token, key: x.key };
  await ghCheck(c);
  ghSave(c);
  return c;
}
// Fine-grained tokens (github_pat_…) can be limited to the one repository. Anything else (the
// GitHub CLI login gho_…, classic ghp_…) reaches every repository of the account.
const broadToken = (t) => !/^github_pat_/.test(String(t || ''));
const BROAD_WARN = '이 토큰은 저장소 하나가 아니라 GitHub 계정 전체에 접근할 수 있습니다 (GitHub CLI 로그인 토큰이나 classic 토큰).'
  + '\n  기기를 잃어버렸을 때를 생각하면, 이 저장소만 쓰는 Fine-grained 토큰(Contents 읽기·쓰기)을 만들어 쓰는 편이 안전합니다.';
// What the UI may see: never the token.
const ghPublic = (c) => (c ? { configured: true, repo: c.repo, setupCode: setupCode(c), broadToken: broadToken(c.token) } : { configured: false });

function ghRequest(c, method, p, { body, raw } = {}) {
  const url = new URL(GH_API() + p);
  const mod = url.protocol === 'http:' ? http : require('https');
  const data = body ? Buffer.from(JSON.stringify(body)) : null;
  return new Promise((resolve, reject) => {
    const req = mod.request(url, {
      method, timeout: 5 * 60 * 1000,
      headers: {
        'user-agent': 'pocket-handoff', 'x-github-api-version': '2022-11-28', authorization: 'Bearer ' + c.token,
        accept: raw ? 'application/vnd.github.raw' : 'application/vnd.github+json',
        ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}),
      },
    }, (res) => {
      const chunks = []; let n = 0;
      res.on('data', (d) => { n += d.length; if (n > MAX_PACKAGE) req.destroy(new Error(tr('응답이 너무 큽니다'))); else chunks.push(d); });
      res.on('end', () => {
        const b = Buffer.concat(chunks);
        let j = null;
        if (!raw || res.statusCode >= 300) { try { j = JSON.parse(b.toString('utf8')); } catch { /* not JSON */ } }
        resolve({ status: res.statusCode, body: b, json: j });
      });
    });
    req.on('timeout', () => req.destroy(new Error(tr('응답이 없습니다 (시간 초과)'))));
    req.on('error', reject);
    req.end(data || undefined);
  });
}
async function gh(c, method, p, opts) {
  try { return await ghRequest(c, method, p, opts); } catch (e) { fail(tr('GitHub에 연결하지 못했습니다') + ': ' + e.message); }
}
function ghFail(r, what) {
  const m = r.json && r.json.message ? ': ' + r.json.message : '';
  if (r.status === 401) fail(tr('GitHub 토큰이 맞지 않거나 만료됐습니다. 토큰을 다시 넣어 주세요.'));
  const msg = tr('{what} 실패 (GitHub {status}{detail})', { what, status: r.status, detail: m });
  if (r.status === 403 || r.status === 404) fail(msg + '\n' + tr('· 저장소 이름이 맞는지, 토큰에 이 저장소의 Contents 읽기·쓰기 권한이 있는지 확인하세요.'));
  fail(msg);
}

async function ghCheck(c) {
  const r = await gh(c, 'GET', '/repos/' + c.repo);
  if (r.status !== 200 || !r.json) ghFail(r, tr('저장소 확인'));
  if (!r.json.private) fail(tr('공개 저장소입니다. 대화 기록과 소스가 올라가므로 비공개(private) 저장소만 쓸 수 있습니다.'));
  return r.json;
}

async function ghSetup({ repo, token, code }) {
  const old = ghConfig();
  let key = null;
  if (code) {
    const pc = parseSetupCode(code);
    if (!pc) fail(tr('설정 코드 형식이 아닙니다 (ph1:owner/repo:… 형식).'));
    if (repo && String(repo).trim() && String(repo).trim() !== pc.repo) fail(tr('설정 코드의 저장소({repo})와 입력한 저장소가 다릅니다.', { repo: pc.repo }));
    repo = pc.repo; key = pc.key;
  }
  repo = String(repo || '').trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/, '').replace(/\/+$/, '');
  if (repo.includes('@')) fail(tr('저장소 앞부분은 이메일이 아니라 GitHub 계정 이름입니다 (github.com/<계정 이름>/<저장소>). 저장소 이름만 적으면 토큰의 계정으로 채웁니다.'));
  token = String(token || '').trim() || (old && (old.repo === repo || !repo.includes('/')) ? old.token : '');
  if (!token) fail(tr('GitHub 토큰을 넣어 주세요.'));
  if (/^[A-Za-z0-9._-]{1,100}$/.test(repo)) {
    // Only the repository name: the owner is whoever the token belongs to.
    const u = await gh({ token }, 'GET', '/user');
    if (u.status !== 200 || !u.json || !u.json.login) ghFail(u, tr('토큰의 계정 확인'));
    repo = u.json.login + '/' + repo;
  }
  if (!REPO_RE.test(repo)) fail(tr('저장소는 <계정 이름>/<저장소> 또는 저장소 이름만 적어 주세요 (예: pocket-sessions).'));
  if (!key) key = old && old.repo === repo ? old.key : crypto.randomBytes(32).toString('base64');
  const c = { repo, token, key };
  await ghCheck(c);
  ghSave(c);
  return c;
}

const ghPath = (c, name) => '/repos/' + c.repo + '/contents/' + GH_DIR + '/' + name;
// The folder listing gives each file's blob sha. Files are read by that sha (git/blobs), never by
// path: after a file is deleted and put again under the same name (a session handed back and forth),
// GitHub's contents-by-path read can return the old bytes for a while.
async function ghEntries(c) {
  const r = await gh(c, 'GET', '/repos/' + c.repo + '/contents/' + GH_DIR);
  if (r.status === 404) return [];
  if (r.status !== 200 || !Array.isArray(r.json)) ghFail(r, tr('목록 읽기'));
  return r.json;
}
async function ghSha(c, name) {
  const e = (await ghEntries(c)).find((x) => x.name === name);
  return e ? e.sha : null;
}
async function ghBlob(c, sha, what) {
  const r = await gh(c, 'GET', '/repos/' + c.repo + '/git/blobs/' + sha, { raw: true });
  if (r.status !== 200) ghFail(r, what);
  return r.body;
}
async function ghPut(c, name, buf, message) {
  const sha = await ghSha(c, name);
  const r = await gh(c, 'PUT', ghPath(c, name), { body: { message, content: buf.toString('base64'), ...(sha ? { sha } : {}) } });
  if (r.status !== 200 && r.status !== 201) ghFail(r, tr('올리기'));
}
async function ghDelete(c, name, message) {
  const sha = await ghSha(c, name);
  if (!sha) return;
  const r = await gh(c, 'DELETE', ghPath(c, name), { body: { message, sha } });
  if (r.status !== 200 && r.status !== 404) ghFail(r, tr('지우기'));
}
const ghKey = (c) => Buffer.from(c.key, 'base64');

// Uploads a package; the meta file lets the other side list it without downloading it.
async function ghPush(c, pkg) {
  const data = seal(ghKey(c), toBytes(pkg));
  if (data.length > GH_MAX) fail(tr('꾸러미가 {size}로 너무 큽니다 (GitHub 방식은 90 MB까지). 같은 Wi-Fi 방식을 쓰세요.', { size: mb(data.length) }));
  const meta = { sessionId: pkg.sessionId, prompt: pkg.prompt, count: pkgCount(pkg), from: { host: pkg.from.host, platform: pkg.from.platform, folder: path.basename(String(pkg.from.root).replace(/\\/g, '/')) }, at: Date.now(), size: data.length, vcs: { type: pkg.vcs.type, remote: pkg.vcs.remote || null } };
  const msg = 'pocket-handoff ' + pkg.sessionId.slice(0, 8);
  await ghPut(c, pkg.sessionId + '.pkg', data, msg);
  await ghPut(c, pkg.sessionId + '.meta', seal(ghKey(c), Buffer.from(JSON.stringify(meta))), msg);
  return { size: data.length };
}

// Packages waiting in the repository, newest first.
async function ghList(c) {
  const out = [];
  for (const e of await ghEntries(c)) {
    const m = /^([0-9a-f-]{36})\.meta$/.exec(e.name || '');
    if (!m || !UUID_RE.test(m[1]) || !e.sha) continue;
    let body;
    try { body = await ghBlob(c, e.sha, tr('목록 읽기')); } catch { continue; }
    try { out.push({ ...JSON.parse(open(ghKey(c), body).toString('utf8')), sessionId: m[1] }); } catch { out.push({ sessionId: m[1], unreadable: true }); }
  }
  out.sort((a, b) => (b.at || 0) - (a.at || 0));
  return out;
}

async function ghFetch(c, id) {
  if (!UUID_RE.test(id)) fail(tr('잘못된 세션 ID입니다.'));
  const sha = await ghSha(c, id + '.pkg');
  if (!sha) fail(tr('저장소에 이 세션이 없습니다 (이미 받았을 수 있습니다).'));
  const body = await ghBlob(c, sha, tr('내려받기'));
  let buf;
  try { buf = open(ghKey(c), body); } catch { fail(tr('이 기기의 설정 코드로 열 수 없는 꾸러미입니다. 두 기기의 설정 코드가 같은지 확인하세요.')); }
  return fromBytes(buf);
}

async function ghRemove(c, id) {
  const msg = 'pocket-handoff ' + id.slice(0, 8) + ' 받음';
  await ghDelete(c, id + '.pkg', msg);
  await ghDelete(c, id + '.meta', msg);
}

// ---------------------------------------------------------------- command line (PC)

const USAGE = `FieldWind 세션 주고받기 (PC 쪽)

같은 Wi-Fi
  node pocket-handoff.js <휴대폰 주소> <코드>
      휴대폰의 "PC에서 받기" 화면이면: 이 폴더의 세션을 골라 휴대폰으로 보냅니다.
      휴대폰의 "PC로 보내기" 화면이면: 휴대폰의 세션을 이 폴더로 받습니다.
      휴대폰의 "PC와 설정 맞추기" 화면이면: GitHub 설정을 설정이 없는 쪽으로 복사합니다.

GitHub 비공개 저장소 (어디서든)
  node pocket-handoff.js setup <설정 코드>       휴대폰에 나온 설정 코드로 연결 (토큰을 물어봅니다)
  node pocket-handoff.js setup new <저장소>       새 설정 코드 만들기 (휴대폰에 붙여 넣기)
                                                 저장소: pocket-sessions 처럼 이름만, 또는 계정/이름
  node pocket-handoff.js setup                   지금 설정 보기
  node pocket-handoff.js push                    이 폴더의 세션을 골라 올리기
  node pocket-handoff.js pull [ID]               올라온 세션을 이 폴더로 받기

  node pocket-handoff.js list                    이 폴더의 세션 목록

옵션
  --dir <폴더>       현재 폴더 대신 이 폴더 (프로젝트 폴더)
  --session <ID>     보낼 세션 (없으면 이 폴더의 세션 목록에서 번호로 고름)
  --all              이 폴더의 세션 전체
  --token <토큰>     GitHub 토큰 (없으면 GH_TOKEN, GITHUB_TOKEN, gh auth token 순서로 찾고 없으면 물어봄)
  --yes              묻지 않고 진행
`;

function parseArgs(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dir') o.dir = argv[++i];
    else if (a === '--session') o.session = argv[++i];
    else if (a === '--token') o.token = argv[++i];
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

// The phone's "PC와 설정 맞추기": copy the GitHub setup to whichever side lacks it.
async function cliGithub(base, h, key, o) {
  const theirs = (h.summaryOpen || {}).github || null;
  const mine = ghConfig();
  if (mine && theirs && theirs.repo === mine.repo && theirs.fp === ghFp(mine)) { console.log(tr('이미 같은 GitHub 설정입니다:') + ' ' + mine.repo); return; }
  if (!mine && !theirs) fail(tr('두 기기 모두 GitHub 설정이 없습니다. 휴대폰에서 저장소와 토큰을 저장하거나, PC에서 먼저 만드세요:') + '\n  node pocket-handoff.js setup new <' + tr('저장소 이름') + '>');
  let dir = mine ? 'out' : 'in';
  if (mine && broadToken(mine.token)) console.log('! ' + tr('PC의 {warn}', { warn: tr(BROAD_WARN) }) + '\n  ' + tr('보내기 전에 바꾸려면:') + ' node pocket-handoff.js setup new ' + mine.repo.split('/')[1] + ' --token <' + tr('새 토큰') + '>');
  if (mine && theirs) {
    console.log(tr('두 기기의 GitHub 설정이 다릅니다.') + '\n  PC:     ' + mine.repo + '\n  ' + tr('휴대폰:') + ' ' + theirs.repo + (theirs.repo === mine.repo ? ' ' + tr('(암호 키가 다름)') : ''));
    const a = o.yes ? '1' : await ask(tr('1) PC 설정을 휴대폰으로  2) 휴대폰 설정을 PC로  (그 밖: 취소) [1]:') + ' ');
    if (a === '' || a === '1') dir = 'out'; else if (a === '2') dir = 'in'; else { console.log(tr('취소했습니다.')); return; }
  } else if (!o.yes) {
    const q = (dir === 'out' ? tr('이 PC의 GitHub 설정({repo}, 토큰 포함)을 휴대폰에 보낼까요? [y/N]', { repo: mine.repo }) : tr('휴대폰의 GitHub 설정({repo}, 토큰 포함)을 이 PC에 저장할까요? [y/N]', { repo: theirs.repo })) + ' ';
    if (!/^y(es)?$/i.test(await ask(q))) { console.log(tr('취소했습니다.')); return; }
  }
  if (dir === 'out' && broadToken(mine.token) && o.yes) console.log('  ' + tr('(--yes: 그대로 보냅니다)'));
  const h2 = await hello(base.slice(7));
  const auth = { 'x-challenge': h2.challenge, 'x-proof': proofOf(key, h2.challenge) };
  if (dir === 'out') {
    const r = await request('POST', base + '/package', { headers: auth, body: seal(key, toBytes(ghShare(mine))), timeout: 60 * 1000 });
    let out; try { out = JSON.parse(r.body.toString('utf8')); } catch { out = {}; }
    if (r.status !== 200) fail(tr('휴대폰이 설정을 저장하지 못했습니다') + ': ' + (out.error || r.status));
    console.log('\n' + tr('휴대폰에 GitHub 설정을 보냈습니다 ({repo}). 이제 어디서든 GitHub 방식으로 주고받을 수 있습니다.', { repo: mine.repo }));
  } else {
    const r = await request('GET', base + '/package', { headers: auth, timeout: 60 * 1000 });
    if (r.status !== 200) { let e = {}; try { e = JSON.parse(r.body.toString('utf8')); } catch { /* binary */ } fail(tr('받지 못했습니다') + ': ' + (e.error || r.status)); }
    const c = await ghAdopt(fromBytes(open(key, r.body)));
    console.log('\n' + tr('휴대폰의 GitHub 설정을 저장했습니다 ({repo}, 비공개 저장소 확인). 이제 push / pull 을 쓸 수 있습니다.', { repo: c.repo }));
    if (broadToken(c.token)) console.log('! ' + tr(BROAD_WARN));
  }
}

function printReceived(res) {
  console.log('\n' + tr('받았습니다.'));
  for (const n of res.notes) console.log('  · ' + n);
  console.log('\n' + tr('이어서 작업하려면:'));
  console.log('  · ' + tr('Claude 데스크톱 앱: 이 폴더({dir})로 새 세션을 열고 입력창에 /resume 을 입력해 고릅니다.', { dir: res.root }));
  console.log('  · ' + tr('터미널: cd "{dir}" 한 뒤 claude --resume {id}', { dir: res.root, id: res.sessionId }));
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

async function findToken(o) {
  if (o.token) return o.token;
  if (process.env.GH_TOKEN || process.env.GITHUB_TOKEN) return process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  const r = await run('gh', ['auth', 'token']);
  if (r.code === 0 && r.out.toString().trim()) { console.log(tr('(GitHub CLI의 로그인 토큰을 씁니다)')); return r.out.toString().trim(); }
  return ask(tr('GitHub 토큰 (이 저장소의 Contents 읽기·쓰기 권한):') + ' ');
}

async function cliSetup(o) {
  const a = o._[1];
  if (!a) {
    const c = ghConfig();
    if (!c) { console.log(tr('GitHub 설정이 없습니다.\n  휴대폰에서 만든 설정 코드가 있으면: node pocket-handoff.js setup <설정 코드>\n  PC에서 먼저 만들려면:             node pocket-handoff.js setup new <owner/repo>')); return; }
    console.log(tr('저장소:') + ' ' + c.repo + '\n' + tr('설정 코드 (휴대폰에 붙여 넣기):') + '\n  ' + setupCode(c));
    return;
  }
  if (a === 'forget') { ghForget(); console.log(tr('GitHub 설정을 지웠습니다.')); return; }
  const isNew = a === 'new';
  const repo = isNew ? o._[2] : null;
  if (isNew && !repo) fail(tr('저장소를 적어 주세요: setup new <저장소 이름>'));
  if (!isNew && !parseSetupCode(a)) fail(tr('설정 코드 형식이 아닙니다. 휴대폰의 GitHub 설정에 나온 ph1:… 코드를 그대로 붙여 넣으세요.'));
  const token = await findToken(o);
  const c = await ghSetup({ repo, token, code: isNew ? null : a });
  console.log('\n' + tr('연결했습니다: {repo} (비공개 저장소 확인)', { repo: c.repo }));
  if (broadToken(c.token)) console.log('! ' + tr(BROAD_WARN) + '\n  ' + tr('바꾸려면 같은 명령에 --token <새 토큰> 을 붙여 다시 실행하세요.'));
  if (isNew) console.log(tr('휴대폰의 GitHub 설정에 이 설정 코드를 붙여 넣으세요:') + '\n  ' + setupCode(c));
}

function needGh() {
  const c = ghConfig();
  if (!c) fail(tr('GitHub 설정이 없습니다. 먼저 node pocket-handoff.js setup <설정 코드> 를 실행하세요.'));
  return c;
}

async function cliPush(o, root) {
  const c = needGh();
  const pkg = await cliPack(o, root, tr('GitHub({repo})로', { repo: c.repo }));
  if (!pkg) return;
  console.log(tr('올리는 중…'));
  const r = await ghPush(c, pkg);
  markSent(pkg, 'phone');
  console.log('\n' + (pkgCount(pkg) > 1 ? tr('올렸습니다 (세션 {n}개, {size}). 휴대폰에서 "PC에서 받기" > GitHub로 받으세요.', { n: pkgCount(pkg), size: mb(r.size) }) : tr('올렸습니다 ({size}). 휴대폰에서 "PC에서 받기" > GitHub로 받으세요.', { size: mb(r.size) })));
  console.log(tr('그 전에 PC에서 이 세션을 이어가면 기록이 갈라집니다.'));
}

async function cliPull(o, root) {
  const c = needGh();
  const list = (await ghList(c)).filter((x) => !x.unreadable);
  if (!list.length) { console.log(tr('받을 세션이 없습니다 ({repo}).', { repo: c.repo })); return; }
  let it;
  const want = o._[1];
  if (want) {
    it = list.find((x) => x.sessionId.startsWith(want));
    if (!it) fail(tr('그 ID로 올라온 세션이 없습니다') + ': ' + want);
  } else if (list.length === 1 || o.yes) it = list[0];
  else {
    list.forEach((x, i) => console.log((i + 1) + ') ' + ago(x.at).padEnd(7) + ' ' + (x.from && x.from.host || '?') + ' · ' + (x.from && x.from.folder || '') + ' · ' + (x.count > 1 ? tr('세션 {n}개', { n: x.count }) + ' · ' : '') + (x.prompt || '')));
    const n = Number(await ask(tr('받을 번호:') + ' '));
    it = list[n - 1];
    if (!it) { console.log(tr('취소했습니다.')); return; }
  }
  console.log(tr('받을 세션:') + ' ' + it.sessionId + '\n  ' + tr('첫 요청:') + ' ' + (it.prompt || '') + '\n  ' + tr('보낸 곳:') + ' ' + ((it.from && it.from.host) || '?') + ', ' + ago(it.at) + '\n  ' + tr('받을 폴더:') + ' ' + root);
  if (!o.yes && !/^y(es)?$/i.test(await ask(tr('이 폴더로 받을까요? [y/N]') + ' '))) { console.log(tr('취소했습니다.')); return; }
  const pkg = await ghFetch(c, it.sessionId);
  const res = await unpack(pkg, root, { asCli: true });
  await ghRemove(c, it.sessionId);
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
  else if (h.mode === 'github') await cliGithub(base, h, key, o);
  else fail(tr('알 수 없는 모드: {mode} (휴대폰의 FieldWind가 더 새 버전입니다. pocket-handoff.js를 다시 받으세요.)', { mode: h.mode }))
;
}

module.exports = {
  PORT, HandoffError, pack, unpack, listen, markSent, sentMark, clearSentMark, readState, listSessions,
  makeRewriter, normRemote, detectVcs, newCode, deriveKey, proofOf, seal, open, toBytes, fromBytes, hello, request, baseUrl, main, encodeDir,
  ghConfig, ghPublic, ghSetup, ghForget, ghShare, ghSummary, ghAdopt, ghPush, ghList, ghFetch, ghRemove, parseSetupCode, setupCode,
};

if (require.main === module) {
  main(process.argv.slice(2)).catch((e) => {
    console.error('\n' + (e instanceof HandoffError ? e.message : (e.stack || e.message)));
    process.exitCode = 1;
  });
}
