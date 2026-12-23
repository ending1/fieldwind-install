// pocket-bridge: Files Claude changed in a session (from the CLI's checkpoints) and putting them back.
'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const {
  CONFIG, HttpError, log, safePath
} = require('./core');
const Files = require('./files');
const { tr } = require('./i18n');

// ---------------------------------------------------------------- changes (file checkpoints)
// Claude Code keeps a copy of every file before its Edit/Write tools change it
// (~/.claude/file-history/<session>/<name>@v<n>; v1 = before the first change in the session).
// Up to CLI 2.1.334 <name> is sha256(path)[0:16] and a file without v1 did not exist. Newer ones
// (seen in 2.1.352 and 2.1.356) give every copy a name of its own: which file it belongs to is
// only in the transcript (file-history-snapshot, and file-history-delta when a file is first
// touched; backupFileName null = did not exist). The transcript is read first for both.
// The CLI's rewind_files control request puts files back as they were before a given user message, and with
// dry_run lists what would change. Checked on CLI 2.1.334 (2026-12-05), also after --resume.
// Changes made by shell commands (Bash) are not tracked by the CLI, so not here either.

const CLAUDE_DIR = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CHANGE_MAX_BYTES = 1024 * 1024;
const REWIND_TIMEOUT_MS = 60000;

function needAlive(s) { if (!s.alive() || s.status === 'starting') throw new HttpError(409, 'session is not running', { notRunning: true }); }
function needIdle(s) {
  needAlive(s);
  if (s.status === 'busy' || s.pending.size || s.rewinding) throw new HttpError(409, 'Claude is working; try again when the turn has ended', { busy: true });
}

// User messages files can go back to, oldest first: earlier turns (resumed sessions) and ours.
function promptIds(s) {
  const out = [];
  const seen = new Set();
  const add = (id, text, ts) => { if (id && UUID_RE.test(id) && !seen.has(id)) { seen.add(id); out.push({ id, text: String(text || '').slice(0, 120), ts: ts || 0 }); } };
  for (const it of (s.history && s.history.items) || []) if (it.t === 'user') add(it.id, it.text, it.ts);
  for (const p of s.prompts) add(p.id, p.text, p.ts);
  return out;
}

function historyDir(s) { return path.join(CLAUDE_DIR, 'file-history', (s.info && s.info.claudeSessionId) || s.id); }
const pathHash = (file) => crypto.createHash('sha256').update(file).digest('hex').slice(0, 16);
function backupFile(s, file, v = 1) { return path.join(historyDir(s), pathHash(file) + '@v' + v); }

const isFile = (p) => fsp.stat(p).then((x) => x.isFile()).catch(() => false);

// `file` as it was before this session first changed it: { file: the copy }, { none: true } when
// it did not exist, or null when that cannot be told (then the app offers no revert for it).
// "Did not exist" is never guessed from a missing copy where the CLI names its copies freely:
// a changed file would be taken away instead of put back. For the older naming, which does not
// record a file made in the latest turn, a missing v1 still says so, unless the file is older
// than the session or the CLI keeps no backups for it (it also cleans old ones up).
async function startCopy(s, file, sinceTs) {
  const old = backupFile(s, file);
  const h = await backupIndex(s).catch(() => null);
  if (!h) return await isFile(old) ? { file: old } : null;
  const get = (m) => m.get(file) || m.get('#' + pathHash(file));
  const first = get(h.first); const redone = get(h.redone);
  if (first && first.none) return first;
  if (first && !first.late) return !redone && await isFile(first.file) ? first : null;
  // Not in the transcript, or first seen there as a later copy: the older naming did not record a
  // file first touched in a turn, its v1 is the start copy (unless it was written anew since).
  if (await isFile(old)) return redone ? null : { file: old };
  if (h.free || redone || (first && !(await isFile(first.file)))) return null;
  if (!(await fsp.stat(historyDir(s)).then((x) => x.isDirectory()).catch(() => false))) return null;
  const st = await fsp.lstat(file).catch(() => null);
  if (st && st.birthtimeMs > 0 && sinceTs && st.birthtimeMs < sinceTs - 2000) return null;
  return { none: true };
}
// Made in this session: true / false, null = cannot tell.
async function createdHere(s, file, sinceTs) {
  const c = await startCopy(s, file, sinceTs);
  return c ? Boolean(c.none) : null;
}

// Files taken away by a revert go here, never straight to nothing (kept 30 days).
const TRASH_DIR = path.join(CONFIG.stateDir, 'trash');
async function toTrash(real) {
  const dir = path.join(TRASH_DIR, new Date().toISOString().replace(/[:.]/g, '-'));
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  const dest = path.join(dir, real.replace(/^\/+/, '').replace(/\//g, '__'));
  try { await fsp.rename(real, dest); } catch (e) {
    if (e.code === 'EXDEV') { await fsp.copyFile(real, dest); await fsp.rm(real); } else if (e.code !== 'ENOENT') throw e;
  }
  return dest;
}
setTimeout(async () => {
  try {
    for (const d of await fsp.readdir(TRASH_DIR)) {
      const p = path.join(TRASH_DIR, d);
      if (Date.now() - (await fsp.stat(p)).mtimeMs > 30 * 86400000) await fsp.rm(p, { recursive: true, force: true });
    }
  } catch { /* no trash yet */ }
}, 60000).unref();

// Every file changed since the first message this session knows, with what can be done about it.
// last: only what changed since the latest request sent here (one turn's review).
async function sessionChanges(s, { last } = {}) {
  needAlive(s);
  const ids = promptIds(s);
  if (last) {
    const lp = s.prompts[s.prompts.length - 1];
    const p = lp && ids.find((x) => x.id === lp.id);
    if (!p) return { since: null, files: [], insertions: 0, deletions: 0, last: true };
    const x = await s.controlP({ subtype: 'rewind_files', user_message_id: p.id, dry_run: true }, REWIND_TIMEOUT_MS);
    if (!x.canRewind) return { since: null, files: [], insertions: 0, deletions: 0, last: true, note: x.error || null };
    s.lastSinceTs = p.ts || 0; s.lastSinceId = p.id;
    return listed(s, x, p, true);
  }
  // The first few earlier messages, then the first one sent here: messages from before
  // checkpoints were on have none, and the CLI says so (canRewind false).
  const tries = ids.slice(0, 6);
  const own = s.prompts[0] && ids.find((p) => p.id === s.prompts[0].id);
  if (own && !tries.includes(own)) tries.push(own);
  let r = null; let since = null;
  for (const p of tries) {
    const x = await s.controlP({ subtype: 'rewind_files', user_message_id: p.id, dry_run: true }, REWIND_TIMEOUT_MS);
    if (x.canRewind) { r = x; since = p; break; }
    if (!r) r = x;
  }
  if (!since) { s.lastChanges = new Set(); return { since: null, files: [], insertions: 0, deletions: 0, note: ids.length ? (r && r.error) || null : null }; }
  return listed(s, r, since, false);
}

// The files of a dry-run rewind, with what happened to each (made, changed, deleted).
async function listed(s, r, since, last) {
  const files = [];
  for (const f of (r.filesChanged || []).slice(0, 500)) {
    if (typeof f !== 'string' || !path.isAbsolute(f)) continue;
    const created = await createdHere(s, f, since.ts);
    const now = await isFile(f);
    let canRevert = created !== null;
    try { await safePath(f, { mustExist: false }); } catch { canRevert = false; } // writes stay inside the roots
    files.push({ path: f, status: created === null ? 'unknown' : created ? 'created' : !now ? 'deleted' : 'modified', canRevert });
  }
  // the diff and revert of any listed file work from either list
  s.lastChanges = new Set([...(last && s.lastChanges ? s.lastChanges : []), ...files.map((f) => f.path)]);
  if (!last || !s.changesSince) s.changesSince = last ? (promptIds(s)[0] || since) : since;
  return { since: { id: since.id, text: since.text }, files, insertions: r.insertions || 0, deletions: r.deletions || 0, last };
}

async function readSmall(p) {
  let buf;
  try { buf = await fsp.readFile(p); } catch (e) { if (e.code === 'ENOENT') return { text: null }; throw e; }
  if (buf.length > CHANGE_MAX_BYTES) return { text: null, tooBig: true, size: buf.length };
  if (buf.includes(0)) return { text: null, binary: true, size: buf.length };
  return { text: buf.toString('utf8'), size: buf.length };
}

// The copy of a file from just before the last request. The CLI writes a file-history snapshot
// into the transcript at each user message (and updates for files first touched in that turn):
// trackedFileBackups[file].backupFileName is that copy, null when the file did not exist yet.
// Checked on 3167 real snapshots (CLI 2.1.x, 2026-12-17): written within ~50 ms after the user
// message, so it is the state at that request; no update entries there (isSnapshotUpdate false),
// so a file first touched in that turn is not in it and the backups made after the request are
// used instead. Returns { file } | { none: true } | null (unknown).
function transcriptOf(s) {
  const sid = (s.info && s.info.claudeSessionId) || s.id;
  const dirs = [s.startCwd, s.cwd].filter(Boolean).map((c) => path.join(CLAUDE_DIR, 'projects', c.replace(/[^A-Za-z0-9]/g, '-')));
  for (const d of dirs) { const p = path.join(d, sid + '.jsonl'); if (fs.existsSync(p)) return p; }
  return null;
}
// What the transcript says about the copies: first = each file's earliest entry ({ late } when that
// is already a v2 or later: not the start), redone = files whose v1 was written again later,
// turns = message id -> each file's copy for that message, free = the CLI names its copies freely
// (see the top of this file). Files are keyed by path and, for the older naming, by '#' + the path's
// hash. Kept with the session; when the transcript grows only the new part is read (a long
// conversation is tens of MB, and the list asks once per file).
function newIndex(s, t, ino) {
  return { t, ino, offset: 0, key: null, base: s.startCwd || s.cwd || '', dir: historyDir(s), first: new Map(), redone: new Map(), turns: new Map(), free: false, real: new Map() };
}
function realDir(h, d) {
  if (!h.real.has(d)) { let r = d; try { r = fs.realpathSync(d); } catch { /* gone: compared as written */ } h.real.set(d, r); }
  return h.real.get(d);
}
function indexEntry(h, msgId, k, b) {
  if (!b || typeof k !== 'string' || !k) return;
  // a conversation that came from Windows may still have its separators here
  const rel = path.sep === '/' && k.includes('\\') && !k.includes('/') ? k.replace(/\\/g, '/') : k;
  // The folder the CLI wrote down decides. A relative name alone may belong to another folder
  // (a worktree): it counts only when it leads to that same folder.
  const abs = path.resolve(h.base, rel);
  const paths = [];
  if (typeof b.realParentDir === 'string' && path.isAbsolute(b.realParentDir)) {
    paths.push(path.join(b.realParentDir, path.basename(rel)));
    if (abs !== paths[0] && realDir(h, path.dirname(abs)) === realDir(h, b.realParentDir)) paths.push(abs);
  } else paths.push(abs);
  let v;
  if (b.backupFileName === null) v = { none: true };
  else if (typeof b.backupFileName === 'string' && b.backupFileName) v = { file: path.join(h.dir, path.basename(b.backupFileName)), time: b.backupTime };
  else return; // a form not known: says nothing
  if (v.file) {
    const name = path.basename(v.file).split('@')[0];
    if (!paths.some((p) => pathHash(p) === name)) h.free = true;
    paths.push('#' + name);
  }
  const turn = h.turns.get(msgId) || h.turns.set(msgId, new Map()).get(msgId);
  for (const p of paths) {
    const f = h.first.get(p);
    if (!f) h.first.set(p, b.version > 1 ? { ...v, late: true } : v);
    else if (v.file && !(b.version > 1) && (f.none || f.late || (f.file === v.file && f.time !== v.time))) h.redone.set(p, true);
    // the first entry of a message wins: later updates of it add files first touched in that
    // turn and do not change what was there before it
    if (!turn.has(p)) turn.set(p, v);
  }
}
function indexText(h, text) {
  for (const ln of text.split('\n')) {
    if (!ln.includes('"file-history-')) continue;
    let e; try { e = JSON.parse(ln); } catch { continue; }
    if (e.type === 'file-history-delta') { h.free = true; indexEntry(h, e.snapshotMessageId, e.trackingPath, e.backup); }
    else if (e.type === 'file-history-snapshot') {
      const snap = e.snapshot || {};
      for (const [k, b] of Object.entries(snap.trackedFileBackups || {})) indexEntry(h, snap.messageId || e.messageId, k, b);
    }
  }
}
async function readIndex(s) {
  const t = transcriptOf(s);
  if (!t) return null;
  const st = await fsp.stat(t).catch(() => null);
  if (!st) return null;
  const key = t + '|' + st.mtimeMs + '|' + st.size;
  let h = s.snapCache;
  if (h && h.key === key) return h;
  // not simply grown (another file, replaced, shortened): from the beginning
  if (!h || h.t !== t || h.ino !== st.ino || st.size <= h.size || h.dir !== historyDir(s)) h = newIndex(s, t, st.ino);
  s.snapCache = null; // a read that fails half way is not kept
  let rest = [];
  if (st.size > h.offset) {
    const input = fs.createReadStream(t, { start: h.offset, end: st.size - 1, highWaterMark: 1 << 20 });
    for await (const chunk of input) {
      const nl = chunk.lastIndexOf(10);
      if (nl < 0) { rest.push(chunk); continue; }
      const block = Buffer.concat([...rest, chunk.subarray(0, nl + 1)]);
      rest = nl + 1 < chunk.length ? [chunk.subarray(nl + 1)] : [];
      h.offset += block.length; // whole lines only: an unfinished last line is read next time
      if (block.includes('"file-history-')) indexText(h, block.toString('utf8'));
    }
  }
  h.key = key; h.size = st.size;
  s.snapCache = h;
  return h;
}
// One read at a time per session.
function backupIndex(s) {
  const p = (s.snapBusy || Promise.resolve()).catch(() => {}).then(() => readIndex(s));
  s.snapBusy = p;
  return p;
}
async function snapshotCopy(s, file, msgId) {
  if (!msgId) return null;
  const h = await backupIndex(s);
  const turn = h && h.turns.get(msgId);
  return (turn && (turn.get(file) || turn.get('#' + pathHash(file)))) || null;
}
// Without a transcript entry: the first backup made after that request (the CLI backs a file
// up right before its first edit in a turn). Null when there is none.
async function beforeTurn(s, file, ts, msgId) {
  const snap = await snapshotCopy(s, file, msgId).catch(() => null);
  if (snap) return snap;
  if (!ts) return null;
  for (let v = 1; v < 500; v++) {
    const f = backupFile(s, file, v);
    const st = await fsp.stat(f).catch(() => null);
    if (!st) return null;
    if (st.mtimeMs >= ts) return { file: f };
  }
  return null;
}

async function changeFile(s, file, { last } = {}) {
  if (typeof file !== 'string' || !s.lastChanges || !s.lastChanges.has(file)) throw new HttpError(404, 'not in the change list; reload it');
  // Same rule as the file API: contents only from inside the roots.
  try { await safePath(file, { mustExist: false }); } catch { return { path: file, before: null, after: null, outside: true }; }
  const turn = last ? await beforeTurn(s, file, s.lastSinceTs, s.lastSinceId) : null;
  // none: the file did not exist before that request (made in it)
  const start = await startCopy(s, file, s.changesSince && s.changesSince.ts);
  const from = turn || start;
  const before = from && from.file ? await readSmall(from.file) : { text: null };
  const after = await readSmall(file);
  const created = start ? Boolean(start.none) : null;
  return { path: file, before: before.text, after: after.text, created: turn && turn.none ? true : created === true, unknown: turn && turn.none ? false : created === null, base: !last ? 'start' : turn || !(start && start.file) ? 'last' : 'start',
    tooBig: Boolean(before.tooBig || after.tooBig), binary: Boolean(before.binary || after.binary) };
}

// One file back to how it was when the session started. A file made in this session is
// moved to the bridge's trash folder (not deleted), and only when that is certain.
async function revertFile(s, file) {
  needIdle(s);
  if (typeof file !== 'string' || !s.lastChanges || !s.lastChanges.has(file)) throw new HttpError(404, 'not in the change list; reload it');
  const st = await fsp.lstat(file).catch(() => null);
  if (st && st.isSymbolicLink()) throw new HttpError(409, 'the path is a symbolic link now; not touching it');
  const real = await safePath(file, { mustExist: false });
  s.rewinding = true;
  try {
    const start = await startCopy(s, file, s.changesSince && s.changesSince.ts);
    if (!start) throw new HttpError(409, 'no copy from before this session; cannot tell what it was', { unknown: true });
    const buf = start.none ? null : await fsp.readFile(start.file);
    let trashed = null;
    if (buf) await Files.atomicWrite(real, buf);
    else trashed = await toTrash(real);
    s.lastChanges.delete(file);
    s.noteRewind(file + ' → ' + tr('세션 시작 전 상태') + (buf ? '' : ' (' + tr('이 세션에서 만든 파일이라 치움') + ')'));
    s.push({ kind: 'file_reverted', path: file, removed: !buf, trash: trashed });
    log('session', s.id, 'reverted', file, trashed ? '-> ' + trashed : '');
    return { ok: true, path: file, removed: !buf, trash: trashed };
  } finally { s.rewinding = false; }
}

// Every tracked file back to how it was just before user message `id`.
async function rewindTo(s, id, dryRun) {
  if (typeof id !== 'string' || !UUID_RE.test(id)) throw new HttpError(400, 'id must be a message id');
  if (dryRun) needAlive(s); else needIdle(s);
  const dry = await s.controlP({ subtype: 'rewind_files', user_message_id: id, dry_run: true }, REWIND_TIMEOUT_MS);
  if (!dry.canRewind) throw new HttpError(409, dry.error || 'no checkpoint for this message', { canRewind: false });
  if (dryRun) return dry;
  needIdle(s); // a message may have gone out while the preview ran
  s.rewinding = true;
  let r;
  try { r = await s.controlP({ subtype: 'rewind_files', user_message_id: id }, REWIND_TIMEOUT_MS); } finally { s.rewinding = false; }
  if (!r.canRewind) throw new HttpError(409, r.error || 'rewind failed', { canRewind: false });
  const files = dry.filesChanged || [];
  const p = promptIds(s).find((x) => x.id === id);
  if (files.length) s.noteRewind(tr('"{req}" 요청 직전 상태로 파일 {n}개', { req: p ? p.text.slice(0, 60) : id, n: files.length }) + ` (${files.slice(0, 10).join(', ')}${files.length > 10 ? ' …' : ''})`);
  s.lastChanges = null;
  s.push({ kind: 'files_rewound', to: id, files: files.slice(0, 200), insertions: dry.insertions || 0, deletions: dry.deletions || 0 });
  log('session', s.id, 'rewound files to', id, files.length);
  return { ok: true, files, insertions: dry.insertions || 0, deletions: dry.deletions || 0 };
}

module.exports.UUID_RE = UUID_RE;
module.exports.changeFile = changeFile;
module.exports.revertFile = revertFile;
module.exports.rewindTo = rewindTo;
module.exports.sessionChanges = sessionChanges;
module.exports.toTrash = toTrash;
