// pocket-bridge: Version control by hand (SVN and git): what changed in the working copy,
// each file against its base (BASE / HEAD), log, commit with your own message, update,
// revert (the current file is kept in the trash first). Commands run without a shell, with
// --non-interactive for svn: a password prompt becomes an error that says to use the terminal.
'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { execFile } = require('child_process');
const { HttpError, inRoots, safePath } = require('./core');
const Legacy = require('./legacy');

const RUN_MS = 60000;
const MAX_OUT = 64 * 1024 * 1024;
const UTF8 = new TextDecoder('utf-8', { fatal: true });

function run(cmd, args, cwd, { input, ms = RUN_MS, buffer = false } = {}) {
  return new Promise((resolve) => {
    const env = { ...process.env, LC_ALL: 'C.UTF-8', LANG: 'C.UTF-8', GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', PAGER: 'cat' };
    const p = execFile(cmd, args, { cwd, env, timeout: ms, maxBuffer: MAX_OUT, encoding: buffer ? 'buffer' : 'utf8' }, (err, out, errOut) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, out, err: String(errOut || (err && err.code === 'ENOENT' ? cmd + ' is not installed' : err ? err.message : '')) });
    });
    if (input != null) { p.stdin.end(input); }
  });
}

function decodeText(buf) {
  try { return { text: UTF8.decode(buf), enc: 'utf-8' }; } catch { /* old Korean files */ }
  try { return { text: Legacy.decodeEucKr(buf, true), enc: 'euc-kr' }; } catch { return { text: buf.toString('utf8'), enc: 'utf-8?' }; }
}

// The nearest working copy above (or at) dir, inside the roots: { kind, root }.
async function detect(dir) {
  let d = await safePath(dir);
  try { if (!(await fsp.stat(d)).isDirectory()) d = path.dirname(d); } catch { d = path.dirname(d); }
  for (;;) {
    if (!inRoots(d)) return null;
    for (const [mark, kind] of [['.git', 'git'], ['.svn', 'svn']]) {
      try { await fsp.access(path.join(d, mark)); return { kind, root: d }; } catch { /* not here */ }
    }
    const up = path.dirname(d);
    if (up === d) return null;
    d = up;
  }
}
async function need(dir) {
  const w = await detect(dir);
  if (!w) throw new HttpError(404, 'not in an SVN or git working copy', { noVcs: true });
  return w;
}
function fail(r, what) {
  const msg = (r.err || '').trim().split('\n').slice(-6).join('\n') || what + ' failed';
  const auth = /authoriz|authenticat|password|credential|E170001|E215004|terminal prompts disabled|could not read Username/i.test(msg);
  throw new HttpError(auth ? 401 : 500, msg, auth ? { auth: true } : undefined);
}

// ---------------------------------------------------------------- status

function parseGitStatus(out, root) {
  const files = [];
  const parts = out.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i]; if (!e) continue;
    const xy = e.slice(0, 2); let rel = e.slice(3);
    if (xy[0] === 'R' || xy[0] === 'C') i++; // the old name follows
    const code = xy === '??' ? '?' : xy.includes('D') ? 'D' : xy.includes('A') ? 'A' : xy[0] === 'R' ? 'R' : xy.includes('U') ? 'C' : 'M';
    files.push({ rel, path: path.join(root, rel), code, staged: xy[0] !== ' ' && xy[0] !== '?' });
  }
  return files;
}
function parseSvnStatus(out, root) {
  const files = [];
  for (const line of out.split('\n')) {
    if (line.length < 9 || /^(Performing|Summary|---)/.test(line)) continue;
    let c = line[0]; const rel = line.slice(8).trim();
    if (c === ' ' && line[1] === 'M') c = 'M'; // only the properties changed (svn:keywords, svn:eol-style ...)
    if (!rel || c === ' ' || c === 'X') continue;
    const code = { M: 'M', A: 'A', D: 'D', '?': '?', '!': '!', C: 'C', R: 'R', '~': '!' }[c];
    if (!code) continue;
    files.push({ rel, path: path.resolve(root, rel), code });
  }
  return files;
}

async function vcsStatus(dir) {
  const w = await need(dir);
  if (w.kind === 'git') {
    const r = await run('git', ['-c', 'core.quotepath=off', 'status', '--porcelain=v1', '-z', '--untracked-files=all'], w.root);
    if (r.code) fail(r, 'git status');
    const b = await run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], w.root);
    return { ...w, branch: b.code ? null : b.out.trim(), files: parseGitStatus(r.out, w.root) };
  }
  const r = await run('svn', ['status', '--non-interactive'], w.root);
  if (r.code) fail(r, 'svn status');
  const info = await run('svn', ['info', '--show-item', 'url', '--non-interactive'], w.root);
  const rev = await run('svn', ['info', '--show-item', 'revision', '--non-interactive'], w.root);
  return { ...w, branch: info.code ? null : info.out.trim(), revision: rev.code ? null : rev.out.trim(), files: parseSvnStatus(r.out, w.root) };
}

// The file as the repository has it (git HEAD, svn BASE: no network for svn). New files: ''.
async function vcsBase(file) {
  const real = await safePath(file, { mustExist: false });
  const w = await need(path.dirname(real));
  const rel = path.relative(w.root, real);
  const r = w.kind === 'git'
    ? await run('git', ['show', 'HEAD:' + rel.split(path.sep).join('/')], w.root, { buffer: true })
    : await run('svn', ['cat', '-r', 'BASE', '--non-interactive', real], w.root, { buffer: true });
  if (r.code) return { path: real, kind: w.kind, exists: false, text: '', enc: 'utf-8' }; // added or untracked
  return { path: real, kind: w.kind, exists: true, ...decodeText(r.out) };
}

async function vcsLog(p, n) {
  const real = await safePath(p);
  const w = await need(fs.statSync(real).isDirectory() ? real : path.dirname(real));
  n = Math.max(1, Math.min(Number(n) || 30, 200));
  const target = real === w.root ? [] : [real];
  if (w.kind === 'git') {
    const r = await run('git', ['log', '-n', String(n), '--date=iso', '--pretty=format:%h%x1f%an%x1f%ad%x1f%s', '--', ...target], w.root);
    if (r.code) fail(r, 'git log');
    return { ...w, entries: r.out.split('\n').filter(Boolean).map((l) => { const [rev, author, date, msg] = l.split('\x1f'); return { rev, author, date, msg }; }) };
  }
  // -r HEAD:1: the repository's newest first (the working copy may be at an older revision after a commit)
  const r = await run('svn', ['log', '-r', 'HEAD:1', '-l', String(n), '--non-interactive', ...(target.length ? target : [w.root])], w.root);
  if (r.code) fail(r, 'svn log');
  const entries = [];
  for (const block of r.out.split(/^-{20,}$/m)) {
    const m = block.trim().match(/^r(\d+) \| ([^|]*) \| ([^|(]*)[^\n]*\n\n?([\s\S]*)$/);
    if (m) entries.push({ rev: 'r' + m[1], author: m[2].trim(), date: m[3].trim(), msg: m[4].trim() });
  }
  return { ...w, entries };
}

// Paths given must be inside this working copy.
async function filesIn(w, files) {
  if (!Array.isArray(files) || !files.length) throw new HttpError(400, 'files required');
  const out = [];
  for (const f of files) {
    const real = await safePath(f, { mustExist: false });
    if (!(real === w.root || real.startsWith(w.root + '/'))) throw new HttpError(400, 'not in this working copy: ' + f);
    out.push(real);
  }
  return out;
}

async function vcsCommit({ root, files, message } = {}) {
  if (typeof message !== 'string' || !message.trim()) throw new HttpError(400, 'a commit message is required');
  const w = await need(root);
  const list = await filesIn(w, files);
  const rels = list.map((f) => path.relative(w.root, f));
  if (w.kind === 'git') {
    let r = await run('git', ['add', '-A', '--', ...rels], w.root);
    if (r.code) fail(r, 'git add');
    r = await run('git', ['commit', '-F', '-', '--', ...rels], w.root, { input: message });
    if (r.code) fail(r, 'git commit');
    return { kind: 'git', out: r.out.trim() };
  }
  // svn: unversioned files in the list are added first; missing ones are deleted.
  const st = parseSvnStatus((await run('svn', ['status', '--non-interactive', ...rels], w.root)).out, w.root);
  const add = st.filter((s) => s.code === '?').map((s) => s.rel);
  const del = st.filter((s) => s.code === '!').map((s) => s.rel);
  if (add.length) { const r = await run('svn', ['add', '--parents', '--non-interactive', ...add], w.root); if (r.code) fail(r, 'svn add'); }
  if (del.length) { const r = await run('svn', ['delete', '--non-interactive', ...del], w.root); if (r.code) fail(r, 'svn delete'); }
  const r = await run('svn', ['commit', '--non-interactive', '-F', '-', ...rels], w.root, { input: message });
  if (r.code) fail(r, 'svn commit');
  return { kind: 'svn', out: r.out.trim() };
}

async function vcsUpdate({ root } = {}) {
  const w = await need(root);
  const r = w.kind === 'git' ? await run('git', ['pull', '--ff-only'], w.root, { ms: 180000 })
    : await run('svn', ['update', '--non-interactive'], w.root, { ms: 180000 });
  if (r.code) fail(r, w.kind + ' update');
  return { kind: w.kind, out: r.out.trim() };
}

// Puts files back as the repository has them; the current file goes to the trash first.
async function vcsRevert({ root, files } = {}, keep) {
  const w = await need(root);
  const list = await filesIn(w, files);
  const st = (await vcsStatus(w.root)).files;
  const kept = [];
  for (const f of list) {
    const s = st.find((x) => x.path === f);
    if (fs.existsSync(f) && fs.statSync(f).isFile()) kept.push(await keep(f, s && s.code === '?')); // untracked: moved, not copied
  }
  const tracked = list.filter((f) => { const s = st.find((x) => x.path === f); return !s || s.code !== '?'; }).map((f) => path.relative(w.root, f));
  if (tracked.length) {
    const r = w.kind === 'git'
      ? await run('git', ['checkout', 'HEAD', '--', ...tracked.filter((rel) => { const s = st.find((x) => x.rel === rel); return !s || s.code !== 'A'; })], w.root)
      : await run('svn', ['revert', '--non-interactive', ...tracked], w.root);
    if (r.code && !/did not match any/.test(r.err)) fail(r, w.kind + ' revert');
    if (w.kind === 'git') { // added (staged new) files: unstage
      const added = tracked.filter((rel) => { const s = st.find((x) => x.rel === rel); return s && s.code === 'A'; });
      if (added.length) await run('git', ['reset', '-q', '--', ...added], w.root);
    }
  }
  return { reverted: list.length, kept };
}

module.exports = { detect, vcsStatus, vcsBase, vcsLog, vcsCommit, vcsUpdate, vcsRevert, parseSvnStatus, parseGitStatus };
