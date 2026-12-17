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

// svn logins typed in the app and not saved: kept in memory only, per working copy root,
// and passed with --password-from-stdin (never on the command line).
const SVN_LOGINS = new Map();
const SVN_NET = new Set(['log', 'update', 'commit', 'diff', 'info', 'ls', 'cat']);
const os = require('os');

function run(cmd, args, cwd, opts = {}) {
  const login = cmd === 'svn' && SVN_NET.has(args[0]) && SVN_LOGINS.get(cwd);
  if (!login) return run0(cmd, args, cwd, opts);
  let a = [...args, '--username', login.user, '--password-from-stdin', '--no-auth-cache'];
  let tmp = null;
  const i = a.indexOf('-F');
  if (i >= 0 && a[i + 1] === '-' && opts.input != null) { // the message moves to a file: stdin carries the password
    tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fw-msg-')), 'msg');
    fs.writeFileSync(tmp, opts.input, { mode: 0o600 });
    a[i + 1] = tmp;
  }
  return run0(cmd, a, cwd, { ...opts, input: login.pass + '\n' }).finally(() => { if (tmp) fs.rmSync(path.dirname(tmp), { recursive: true, force: true }); });
}

function run0(cmd, args, cwd, { input, ms = RUN_MS, buffer = false } = {}) {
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
    const full = path.resolve(root, rel);
    let dir = false; try { dir = fs.statSync(full).isDirectory(); } catch { /* gone */ }
    files.push({ rel, path: full, code, dir });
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
  return { ...w, branch: info.code ? null : info.out.trim(), revision: rev.code ? null : rev.out.trim(), files: parseSvnStatus(r.out, w.root), login: loginState(w.root) };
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

// What the update changed: [{ code: U|G|A|D|C|M, rel, path }] (svn: G merged, C conflict).
async function vcsUpdate({ root } = {}) {
  const w = await need(root);
  if (w.kind === 'git') {
    const before = (await run('git', ['rev-parse', 'HEAD'], w.root)).out.trim();
    const r = await run('git', ['pull', '--ff-only'], w.root, { ms: 180000 });
    if (r.code) fail(r, 'git pull');
    const after = (await run('git', ['rev-parse', 'HEAD'], w.root)).out.trim();
    const items = [];
    if (before && after && before !== after) {
      const d = await run('git', ['-c', 'core.quotepath=off', 'diff', '--name-status', before, after], w.root);
      for (const ln of d.out.split('\n')) {
        const m = ln.match(/^([AMDRC])\d*\t(?:[^\t]*\t)?(.+)$/);
        if (m) items.push({ code: m[1] === 'M' ? 'U' : m[1], rel: m[2], path: path.join(w.root, m[2]) });
      }
    }
    return { kind: 'git', out: r.out.trim(), items, conflicts: 0 };
  }
  const r = await run('svn', ['update', '--non-interactive', '--accept', 'postpone'], w.root, { ms: 180000 });
  if (r.code) fail(r, 'svn update');
  const items = parseSvnUpdate(r.out, w.root);
  return { kind: 'svn', out: r.out.trim(), items, conflicts: items.filter((x) => x.code === 'C').length };
}

function parseSvnUpdate(out, root) {
  const items = [];
  for (const ln of out.split('\n')) {
    // columns: 1 text, 2 properties, 3 lock (B), 4 tree conflict (C); then the path
    const m = ln.match(/^([UGADCE ])([UGC ])([ B])([ C])\s+(\S.*)$/);
    if (!m || /^(Updating|Updated|At revision|Summary|Fetching|Restored)/.test(ln)) continue;
    const code = m[4] === 'C' || m[1] === 'C' || m[2] === 'C' ? 'C' : m[1] !== ' ' ? m[1] : m[2] !== ' ' ? m[2] : null;
    if (!code) continue;
    const rel = path.relative(root, path.resolve(root, m[5].trim())) || '.';
    items.push({ code: code === 'E' ? 'U' : code, rel, path: path.resolve(root, m[5].trim()), tree: m[4] === 'C' });
  }
  return items;
}

// Conflicts: how = mine (my version), theirs (the repository's), working (I fixed the file myself).
async function vcsResolve({ root, files, how, force } = {}) {
  if (!['mine', 'theirs', 'working', 'mine-conflict', 'theirs-conflict'].includes(how)) throw new HttpError(400, 'how: mine, theirs, working, mine-conflict or theirs-conflict');
  const w = await need(root);
  const list = await filesIn(w, files);
  const rels = list.map((f) => path.relative(w.root, f));
  if (how === 'working' && !force) { // "I fixed it": not with conflict markers still in the file
    const left = list.filter((f) => { try { return /^(<{7}|>{7})( |$)/m.test(fs.readFileSync(f, 'latin1')); } catch { return false; } });
    if (left.length) throw new HttpError(409, 'conflict markers are still in the file', { markers: left.map((f) => path.relative(w.root, f)) });
  }
  if (w.kind === 'git' && /-conflict$/.test(how)) how = how.replace('-conflict', ''); // git: whole file per side
  if (w.kind === 'svn') {
    const accept = { mine: 'mine-full', theirs: 'theirs-full', working: 'working', 'mine-conflict': 'mine-conflict', 'theirs-conflict': 'theirs-conflict' }[how];
    const r = await run('svn', ['resolve', '--accept', accept, '--non-interactive', ...rels], w.root);
    if (r.code) fail(r, 'svn resolve');
    return { kind: 'svn', out: r.out.trim() };
  }
  if (how !== 'working') {
    const r = await run('git', ['checkout', how === 'mine' ? '--ours' : '--theirs', '--', ...rels], w.root);
    if (r.code) fail(r, 'git checkout');
  }
  const r = await run('git', ['add', '--', ...rels], w.root);
  if (r.code) fail(r, 'git add');
  return { kind: 'git', out: r.out.trim() };
}

// One revision: its message, the files it changed and its diff (decoded; at most 2 MB).
async function vcsRevision({ root, rev } = {}) {
  const w = await need(root);
  if (typeof rev !== 'string' || !/^r?\d+$|^[0-9a-f]{4,40}$/i.test(rev)) throw new HttpError(400, 'bad revision');
  if (w.kind === 'svn') {
    const n = rev.replace(/^r/i, '');
    const lg = await run('svn', ['log', '-v', '-r', n, '--non-interactive', w.root], w.root);
    if (lg.code) fail(lg, 'svn log');
    const files = []; let msg = ''; let author = ''; let date = '';
    const head = lg.out.match(/^r\d+ \| ([^|]*) \| ([^|(]*)/m); if (head) { author = head[1].trim(); date = head[2].trim(); }
    const paths = lg.out.split(/Changed paths:\n/)[1] || '';
    const [plist, ...restMsg] = paths.split(/\n\n/);
    // Changed paths are repository paths (/trunk/src/...): the part under this working copy only.
    const rurl = (await run('svn', ['info', '--show-item', 'relative-url', '--non-interactive', w.root], w.root)).out.trim().replace(/^\^/, '');
    const base = decodeURIComponent(rurl || '').replace(/\/$/, '');
    for (const ln of (plist || '').split('\n')) {
      const m = ln.match(/^\s+([AMDR]) (.+?)(?: \(from .*\))?$/); if (!m) continue;
      const inside = !base || m[2] === base || m[2].startsWith(base + '/');
      files.push({ code: m[1], rel: inside ? m[2].slice(base.length).replace(/^\//, '') : m[2], outside: !inside });
    }
    msg = restMsg.join('\n\n').replace(/\n-{20,}\s*$/, '').trim();
    const d = await run('svn', ['diff', '-c', n, '--non-interactive', w.root], w.root, { buffer: true });
    if (d.code) fail(d, 'svn diff');
    return { kind: 'svn', rev: 'r' + n, author, date, msg, files, diff: decodeText(d.out.subarray(0, 2 * 1024 * 1024)).text, cut: d.out.length > 2 * 1024 * 1024 };
  }
  const meta = await run('git', ['show', '-s', '--date=iso', '--format=%h%x1f%an%x1f%ad%x1f%B', rev], w.root);
  if (meta.code) fail(meta, 'git show');
  const [h, author, date, msg] = meta.out.split('\x1f');
  const ns = await run('git', ['-c', 'core.quotepath=off', 'show', '--name-status', '--format=', rev], w.root);
  const files = ns.out.split('\n').map((ln) => ln.match(/^([AMDRC])\d*\t(?:[^\t]*\t)?(.+)$/)).filter(Boolean).map((m) => ({ code: m[1], rel: m[2] }));
  const d = await run('git', ['show', '--format=', rev], w.root, { buffer: true });
  return { kind: 'git', rev: h, author, date, msg: (msg || '').trim(), files, diff: decodeText(d.out.subarray(0, 2 * 1024 * 1024)).text, cut: d.out.length > 2 * 1024 * 1024 };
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

// ---------------------------------------------------------------- svn login
// Checks a user name and password against the repository (svn info -r HEAD). save: svn keeps
// it in ~/.subversion/auth as plain text (Termux's svn has no keyring; without the option it
// keeps the user name only). Otherwise the bridge keeps it in memory until it restarts.
async function vcsLogin({ root, user, pass, save } = {}) {
  const w = await need(root);
  if (w.kind !== 'svn') throw new HttpError(400, 'svn only: git uses its own credential helper or an SSH key');
  if (!user || !pass) throw new HttpError(400, 'user and password needed');
  SVN_LOGINS.delete(w.root);
  const args = ['info', '-r', 'HEAD', '--show-item', 'url', '--non-interactive', '--username', String(user), '--password-from-stdin'];
  args.push(...(save ? ['--config-option', 'servers:global:store-plaintext-passwords=yes', '--config-option', 'servers:global:store-passwords=yes'] : ['--no-auth-cache']));
  const r = await run0('svn', [...args, w.root], w.root, { input: String(pass) + '\n' });
  if (r.code) fail(r, 'svn login');
  if (!save) SVN_LOGINS.set(w.root, { user: String(user), pass: String(pass) });
  return { ok: true, saved: Boolean(save), url: r.out.trim() };
}

// Forgets the login: the in-memory one, and the one svn saved for this repository.
async function vcsLogout({ root } = {}) {
  const w = await need(root);
  if (w.kind !== 'svn') throw new HttpError(400, 'svn only');
  const had = SVN_LOGINS.delete(w.root);
  const url = (await run0('svn', ['info', '--show-item', 'repos-root-url', '--non-interactive', w.root], w.root)).out.trim();
  let removed = 0;
  if (url) {
    const host = url.replace(/^(\w+:\/\/[^/]+).*$/, '$1');
    const r = await run0('svn', ['auth', '--remove', '*' + host.replace(/^\w+:\/\//, '') + '*', '--non-interactive'], w.root);
    const m = /Deleted (\d+) matching/.exec(r.out); removed = m ? Number(m[1]) : 0;
  }
  return { ok: true, memory: had, removed };
}

const loginState = (root) => ({ memory: SVN_LOGINS.has(root), user: SVN_LOGINS.has(root) ? SVN_LOGINS.get(root).user : null });

// ---------------------------------------------------------------- git worktrees
// The worktrees of the repository a folder is in (claude --worktree, EnterWorktree, or made by
// hand): each with its branch, uncommitted files and commits not in the main worktree's branch.
// Removing one (never the main one) and, with it, its branch if that is fully merged (or force).
function parseWorktrees(out) {
  const list = []; let cur = null;
  for (const ln of out.split('\n')) {
    if (ln.startsWith('worktree ')) { cur = { path: ln.slice(9), branch: null, head: null, locked: false, prunable: false, detached: false }; list.push(cur); }
    else if (!cur) continue;
    else if (ln.startsWith('HEAD ')) cur.head = ln.slice(5);
    else if (ln.startsWith('branch ')) cur.branch = ln.slice(7).replace(/^refs\/heads\//, '');
    else if (ln === 'detached') cur.detached = true;
    else if (ln.startsWith('locked')) cur.locked = true;
    else if (ln.startsWith('prunable')) cur.prunable = true;
  }
  return list;
}
async function worktreeRepo(dir) {
  const w = await need(dir);
  if (w.kind !== 'git') throw new HttpError(400, 'not a git working copy');
  const r = await run('git', ['worktree', 'list', '--porcelain'], w.root);
  if (r.code) fail(r, 'git worktree list');
  const list = parseWorktrees(r.out);
  if (!list.length) throw new HttpError(500, 'no worktrees listed');
  return { list, main: list[0] };
}
async function worktrees(dir) {
  const { list, main } = await worktreeRepo(dir);
  const out = [];
  for (const wt of list.slice(0, 40)) {
    const x = { ...wt, main: wt === main, inside: inRoots(wt.path), dirty: null, ahead: null, behind: null };
    if (!wt.prunable) {
      const st = await run('git', ['status', '--porcelain'], wt.path, { ms: 15000 });
      if (!st.code) x.dirty = st.out.split('\n').filter(Boolean).length;
      if (wt !== main && main.branch && wt.head) {
        const c = await run('git', ['rev-list', '--left-right', '--count', main.branch + '...' + wt.head], main.path, { ms: 15000 });
        const m = /^(\d+)\s+(\d+)/.exec(c.out || ''); if (m) { x.behind = Number(m[1]); x.ahead = Number(m[2]); }
      }
    }
    out.push(x);
  }
  return { root: main.path, mainBranch: main.branch, worktrees: out };
}
// force: the worktree's uncommitted files go away, but each one is first copied to the bridge
// trash (keep), as a revert does. The branch is only ever removed when
// fully merged (git branch -d); dropping unmerged commits is a separate, explicit call.
// Branches a removal kept because of unmerged commits; only these may be dropped with -D, and
// only for a while after (the UI asks right away).
const KEPT = new Map();
const KEPT_MS = 30 * 60 * 1000;
// The worktree's uncommitted files (changed or new, ignored ones left out), as full paths;
// null when git could not say (then nothing is removed with force).
async function wtDirty(dir) {
  const st = await run('git', ['status', '--porcelain', '-z', '--untracked-files=all'], dir, { ms: 90000 });
  if (st.code) return null;
  const parts = st.out.split('\0'); const out = [];
  for (let i = 0; i < parts.length; i++) {
    const ln = parts[i]; if (!ln) continue;
    const code = ln.slice(0, 2); const rel = ln.slice(3);
    if (code[0] === 'R' || code[0] === 'C') i++; // the old name follows
    if (code.includes('D') && !code.includes('?')) continue; // nothing left to keep
    out.push(path.join(dir, rel));
  }
  return out;
}
// Ignored files go with the worktree even without force (.env, local settings: often the only
// copy). A build output or dependency folder that git ignores as a whole is left out of the copy;
// only the ignored entry's own name counts (config/build/.env is still kept). bin, out, .idea and
// .vscode are copied: they often hold hand-written scripts and run settings. Null when git failed.
const WT_SKIP = new Set(['target', 'build', 'node_modules', 'dist', 'obj', '.gradle', '__pycache__', '.next', '.nuxt', '.cache', '.venv', 'venv', '.pytest_cache']);
async function wtIgnored(dir) {
  const r = await run('git', ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'], dir, { ms: 90000 });
  if (r.code) return null;
  const keep = []; const skipped = [];
  const all = r.out.split('\0').filter(Boolean);
  // git also lists a folder that holds only ignored files next to those files: leave it out
  const inner = (d) => all.some((x) => x !== d && x.startsWith(d));
  for (const rel of all) {
    if (rel.endsWith('/') && inner(rel)) continue;
    const clean = rel.replace(/\/$/, '');
    if (rel.endsWith('/') && WT_SKIP.has(path.posix.basename(clean))) { skipped.push(clean); continue; }
    keep.push(path.join(dir, clean));
  }
  return { keep, skipped };
}
// Files and bytes under the paths (folders walked), cut off past the limits.
async function wtSize(paths, maxFiles) {
  let files = 0; let bytes = 0;
  const stack = [...paths];
  while (stack.length && files <= maxFiles) {
    const p = stack.pop();
    const st = await fsp.lstat(p).catch(() => null);
    if (!st) continue;
    if (st.isDirectory()) { for (const e of await fsp.readdir(p).catch(() => [])) stack.push(path.join(p, e)); } else { files++; bytes += st.size; }
  }
  return { files, bytes };
}
const WT_LIMITS = { files: 2000, bytes: 200 * 1024 * 1024 }; // tests lower them
// The largest of the paths to keep, by file count (shown when there are too many to copy).
async function wtBiggest(root, paths, n) {
  const out = [];
  for (const p of paths) out.push({ path: path.relative(root, p), ...(await wtSize([p], WT_LIMITS.files)) });
  return out.sort((a, b) => b.files - a.files).slice(0, n);
}
// bigOk: the user saw the size and still wants the copies (over WT_LIMITS.bytes).
// noCopy: the user was told there are too many files to copy and chose to remove without copies.
async function worktreeRemove({ root, wt, force, deleteBranch, busy, bigOk, noCopy } = {}, keep) {
  const { list, main } = await worktreeRepo(root);
  const t = list.find((x) => x.path === wt);
  if (!t) throw new HttpError(404, 'no such worktree: ' + wt);
  if (t === main) throw new HttpError(400, 'the main worktree is not removed here');
  if (!inRoots(t.path)) throw new HttpError(403, 'the worktree is outside the allowed folders');
  if (t.locked) throw new HttpError(409, 'the worktree is locked (git worktree unlock first)', { locked: true });
  if (busy && busy(t.path)) throw new HttpError(409, 'a session is working in this worktree; end it first', { inUse: true });
  // What would be lost, worked out before anything is touched; git failing here stops it all.
  const dirty = await wtDirty(t.path);
  const ign = await wtIgnored(t.path);
  if (!dirty || !ign) throw new HttpError(409, 'git could not list the worktree\'s files; nothing removed', { statusFailed: true });
  const rels = (xs) => xs.map((x) => path.relative(t.path, x));
  if (dirty.length && !force) {
    throw new HttpError(409, 'the worktree has uncommitted files', { dirty: true, files: rels(dirty).slice(0, 30), count: dirty.length, ignored: rels(ign.keep).slice(0, 30), ignoredCount: ign.keep.length, skipped: ign.skipped.slice(0, 10) });
  }
  const toKeep = [...(force ? dirty : []), ...ign.keep];
  const size = await wtSize(toKeep, WT_LIMITS.files);
  if (size.files > WT_LIMITS.files && !noCopy) throw new HttpError(409, 'too many files to keep a copy of (over ' + WT_LIMITS.files + ')', { tooMany: size.files, biggest: await wtBiggest(t.path, toKeep, 5) });
  if (size.files > WT_LIMITS.files) toKeep.length = 0; // removed without copies, as asked
  if (size.bytes > WT_LIMITS.bytes && !bigOk && !noCopy) throw new HttpError(409, 'the copies would take ' + Math.round(size.bytes / 1048576) + ' MB', { tooBig: size.bytes, files: size.files });
  // Copies first: a copy that fails stops the removal, nothing is lost.
  const kept = [];
  for (const f of toKeep) {
    const st = await fsp.lstat(f).catch(() => null);
    if (!st) continue;
    if (keep) kept.push(await keep(f, false, 'worktree'));
  }
  const r = await run('git', ['worktree', 'remove', ...(force ? ['--force'] : []), t.path], main.path);
  if (r.code) {
    if (/modified or untracked|contains modified|is dirty/i.test(r.err)) throw new HttpError(409, 'the worktree has uncommitted files', { dirty: true, files: [], count: 0 });
    fail(r, 'git worktree remove');
  }
  let branch = null;
  if (deleteBranch && t.branch && t.branch !== main.branch) {
    const b = await run('git', ['branch', '-d', t.branch], main.path);
    if (b.code) {
      const n = await run('git', ['rev-list', '--count', main.branch + '..' + t.branch], main.path);
      branch = { name: t.branch, kept: true, unmerged: Number((n.out || '').trim()) || null, why: (b.err || '').trim().split('\n').pop() };
      KEPT.set(main.path + '\0' + t.branch, Date.now());
    } else branch = { name: t.branch, removed: true };
  }
  return { ok: true, removed: t.path, branch, trashed: kept.length, skipped: ign.skipped.slice(0, 10) };
}
// A branch left by a removed worktree, with commits not in the main branch: removed only when
// asked for by name (git branch -D), only one that a removal here just kept, never the main
// worktree's branch or one checked out.
async function branchDrop({ root, branch } = {}) {
  const { list, main } = await worktreeRepo(root);
  if (typeof branch !== 'string' || !/^[\w./-]{1,200}$/.test(branch) || branch.startsWith('-')) throw new HttpError(400, 'bad branch name');
  if (branch === main.branch || list.some((x) => x.branch === branch)) throw new HttpError(409, 'the branch is checked out in a worktree');
  const k = main.path + '\0' + branch; const at = KEPT.get(k);
  if (!at || Date.now() - at > KEPT_MS) throw new HttpError(409, 'only a branch kept by a worktree removal here, within 30 minutes', { notKept: true });
  const b = await run('git', ['branch', '-D', branch], main.path);
  if (b.code) fail(b, 'git branch -D');
  KEPT.delete(k);
  return { ok: true, removed: branch };
}

// What a worktree changed against the main branch (from where they parted), uncommitted
// files included: the list, then one file's two sides.
async function worktreeDiff({ root, wt } = {}) {
  const { list, main } = await worktreeRepo(root);
  const t = list.find((x) => x.path === wt);
  if (!t || t === main) throw new HttpError(404, 'no such worktree: ' + wt);
  if (!inRoots(t.path)) throw new HttpError(403, 'the worktree is outside the allowed folders');
  if (!main.branch) throw new HttpError(409, 'the main worktree is not on a branch');
  const mb = await run('git', ['merge-base', main.branch, 'HEAD'], t.path);
  if (mb.code) fail(mb, 'git merge-base');
  const base = mb.out.trim();
  const d = await run('git', ['diff', '--name-status', base], t.path);
  if (d.code) fail(d, 'git diff');
  const files = d.out.split('\n').filter(Boolean).map((ln) => { const [st, ...rest] = ln.split('\t'); return { status: st[0], path: rest[rest.length - 1] }; });
  const un = await run('git', ['ls-files', '--others', '--exclude-standard'], t.path);
  for (const f of (un.out || '').split('\n').filter(Boolean)) if (!files.some((x) => x.path === f)) files.push({ status: '?', path: f });
  return { root: main.path, wt: t.path, branch: t.branch, base, mainBranch: main.branch, files: files.slice(0, 1000) };
}
async function worktreeFile({ root, wt, base, file } = {}) {
  const { list } = await worktreeRepo(root);
  const t = list.find((x) => x.path === wt);
  if (!t) throw new HttpError(404, 'no such worktree');
  if (!inRoots(t.path)) throw new HttpError(403, 'the worktree is outside the allowed folders');
  if (!/^[0-9a-f]{7,64}$/.test(base || '') || typeof file !== 'string' || file.startsWith('/') || file.split('/').includes('..')) throw new HttpError(400, 'bad request');
  const b = await run('git', ['show', base + ':' + file], t.path, { buffer: true });
  let after = null;
  try { after = await fsp.readFile(path.join(t.path, file)); } catch { /* deleted */ }
  const txt = (buf) => (buf == null ? null : buf.length > 1024 * 1024 ? { tooBig: true } : buf.includes(0) ? { binary: true } : { text: decodeText(buf).text });
  const B = b.code ? null : txt(b.out); const A = txt(after);
  return { file, before: B && B.text != null ? B.text : null, after: A && A.text != null ? A.text : null, tooBig: Boolean((B && B.tooBig) || (A && A.tooBig)), binary: Boolean((B && B.binary) || (A && A.binary)) };
}

// Is any of the folders (running sessions' cwd) inside dir? Compared as real paths: a session
// may sit there through a link or another name for the same storage (/sdcard vs /storage/emulated/0).
function realOf(p) { try { return fs.realpathSync(p); } catch { return path.resolve(p); } }
function inUseBy(dir, cwds) {
  const r = realOf(dir);
  return cwds.filter(Boolean).some((c) => { const x = realOf(c); return x === r || x.startsWith(r + '/'); });
}

module.exports = { WT_LIMITS, inUseBy, worktrees, worktreeRemove, branchDrop, worktreeDiff, worktreeFile, parseWorktrees, vcsLogin, vcsLogout, loginState, parseSvnUpdate, detect, vcsStatus, vcsBase, vcsLog, vcsCommit, vcsUpdate, vcsRevert, vcsResolve, vcsRevision, parseSvnStatus, parseGitStatus };
