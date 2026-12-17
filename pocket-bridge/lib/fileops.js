// pocket-bridge: File browser operations (rename, new file, copy/move, delete to the trash,
// restore, properties). Everything stays inside the root folders, like the file API.
'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { CONFIG, HttpError, ROOTS, inRoots, safePath } = require('./core');

const TRASH_DIR = () => path.join(CONFIG.stateDir, 'trash');
const TRASH_DAYS = 30;
const MAX_ITEMS = 1000; // paths in one request
const PROPS_MAX_ENTRIES = 50000; // folder size count stops here (partial)
const PROPS_MAX_MS = 4000;
const BRIDGE_DIR = path.resolve(__dirname, '..');

function checkName(name) {
  if (typeof name !== 'string' || !name.trim() || name === '.' || name === '..' || /[/\0]/.test(name) || Buffer.byteLength(name) > 255) {
    throw new HttpError(400, 'bad name');
  }
  return name;
}

function pathList(paths) {
  if (!Array.isArray(paths) || !paths.length) throw new HttpError(400, 'paths required');
  if (paths.length > MAX_ITEMS) throw new HttpError(400, 'too many items');
  return paths;
}

const inside = (p, dir) => p === dir || p.startsWith(dir === '/' ? '/' : dir + '/');

// A root itself, the bridge's own state (token, trash) and the bridge program are not
// moved, renamed or deleted from the file browser.
function guardChange(real) {
  if (ROOTS.includes(real)) throw new HttpError(403, 'a root folder cannot be changed: ' + real);
  const state = path.resolve(CONFIG.stateDir);
  if (inside(real, state) || inside(state, real)) throw new HttpError(403, 'the bridge state folder cannot be changed: ' + real);
  if (inside(real, BRIDGE_DIR) || inside(BRIDGE_DIR, real)) throw new HttpError(403, 'the bridge program cannot be changed: ' + real);
}

async function exists(p) { try { await fsp.lstat(p); return true; } catch { return false; } }

// "report.txt" -> "report (2).txt", "src" -> "src (2)": the first free name in dir.
async function freeName(dir, name) {
  if (!(await exists(path.join(dir, name)))) return name;
  const dot = name.lastIndexOf('.');
  const hasExt = dot > 0;
  const stem = hasExt ? name.slice(0, dot) : name;
  const ext = hasExt ? name.slice(dot) : '';
  const base = stem.replace(/ \(\d+\)$/, '');
  for (let n = 2; n < 10000; n++) {
    const cand = `${base} (${n})${ext}`;
    if (!(await exists(path.join(dir, cand)))) return cand;
  }
  throw new HttpError(409, 'no free name for ' + name);
}

async function fsRename({ path: p, name } = {}) {
  checkName(name);
  const real = await safePath(p);
  guardChange(real);
  const dest = path.join(path.dirname(real), name);
  if (dest === real) return { path: real };
  if (!inRoots(dest)) throw new HttpError(403, 'outside allowed roots: ' + dest);
  // Same name in another case (A.txt -> a.txt) is the same file on case-insensitive storage (/sdcard).
  if (await exists(dest) && dest.toLowerCase() !== real.toLowerCase()) throw new HttpError(409, 'already exists: ' + name);
  await fsp.rename(real, dest);
  return { path: dest };
}

async function fsNewFile({ path: p } = {}) {
  const real = await safePath(p, { mustExist: false });
  checkName(path.basename(real));
  const fh = await fsp.open(real, 'wx').catch((e) => { throw e.code === 'EEXIST' ? new HttpError(409, 'already exists: ' + path.basename(real)) : e; });
  await fh.close();
  return { path: real };
}

// Moves across storage (home <-> /sdcard) are a copy and a delete.
async function moveItem(src, dest) {
  try { await fsp.rename(src, dest); } catch (e) {
    if (e.code !== 'EXDEV') throw e;
    await fsp.cp(src, dest, { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true, verbatimSymlinks: true });
    await fsp.rm(src, { recursive: true, force: true });
  }
}

// Paste. conflict: 'ask' (409 with the clashing names, nothing done), 'rename' (keep both),
// 'overwrite' (the old one goes to the trash when it can), 'skip'.
async function fsPaste({ paths, dest, move = false, conflict = 'ask' } = {}) {
  pathList(paths);
  if (!['ask', 'rename', 'overwrite', 'skip'].includes(conflict)) throw new HttpError(400, 'bad conflict');
  const dir = await safePath(dest);
  if (!(await fsp.stat(dir)).isDirectory()) throw new HttpError(400, 'not a directory');
  const items = [];
  for (const p of paths) {
    const src = await safePath(p);
    if (move) guardChange(src);
    if (inside(dir, src) && (await fsp.stat(src)).isDirectory()) throw new HttpError(400, 'a folder cannot go into itself: ' + path.basename(src));
    const name = path.basename(src);
    const target = path.join(dir, name);
    items.push({ src, name, target, same: target === src, clash: target !== src && await exists(target) });
  }
  const clashes = items.filter((it) => it.clash).map((it) => it.name);
  if (conflict === 'ask' && clashes.length) throw new HttpError(409, 'already exists', { conflicts: clashes });
  const done = []; const skipped = [];
  for (const it of items) {
    if (it.same && move) { skipped.push(it.name); continue; } // moving into its own folder: nothing to do
    let target = it.target;
    if (it.same || (it.clash && conflict === 'rename')) target = path.join(dir, await freeName(dir, it.name));
    else if (it.clash && conflict === 'skip') { skipped.push(it.name); continue; } else if (it.clash && conflict === 'overwrite') {
      guardChange(target);
      await removeItems([target], 'auto');
    }
    if (move) await moveItem(it.src, target);
    else await fsp.cp(it.src, target, { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true, verbatimSymlinks: true });
    done.push(target);
  }
  return { done, skipped };
}

// ---------------------------------------------------------------- trash

// The trash lives in the bridge state folder (home storage). Items on other storage
// (/sdcard) would have to be copied there, so they can only be deleted for good.
async function trashDev() {
  await fsp.mkdir(TRASH_DIR(), { recursive: true, mode: 0o700 });
  return (await fsp.stat(TRASH_DIR())).dev;
}

async function toTrash(real) {
  const id = Date.now().toString(36) + '-' + crypto.randomBytes(4).toString('hex');
  const box = path.join(TRASH_DIR(), id);
  await fsp.mkdir(box, { mode: 0o700 });
  const st = await fsp.lstat(real);
  await fsp.writeFile(path.join(box, 'meta.json'), JSON.stringify({ path: real, name: path.basename(real), dir: st.isDirectory(), deleted: Date.now() }));
  await fsp.rename(real, path.join(box, 'item'));
}

// mode: 'trash' (409 no_trash when an item cannot go there, nothing done), 'permanent',
// 'auto' (trash when it can, else for good: used for overwrites, which the user already chose).
async function removeItems(reals, mode) {
  const dev = await trashDev();
  const plan = [];
  for (const real of reals) {
    const st = await fsp.lstat(real);
    plan.push({ real, trash: mode !== 'permanent' && st.dev === dev });
  }
  if (mode === 'trash') {
    const no = plan.filter((x) => !x.trash).map((x) => x.real);
    if (no.length) throw new HttpError(409, 'cannot go to the trash', { code: 'no_trash', paths: no });
  }
  for (const x of plan) {
    if (x.trash) await toTrash(x.real);
    else await fsp.rm(x.real, { recursive: true, force: true });
  }
  return { trashed: plan.filter((x) => x.trash).length, deleted: plan.filter((x) => !x.trash).length };
}

// A copy of a file in the trash before something replaces it (revert); move: the file itself
// (an untracked file that a revert removes). Works across storage (copy, then remove).
async function trashKeep(real, move = false, reason = 'revert') {
  await trashDev();
  const id = Date.now().toString(36) + '-' + crypto.randomBytes(4).toString('hex');
  const box = path.join(TRASH_DIR(), id);
  await fsp.mkdir(box, { mode: 0o700 });
  const st = await fsp.lstat(real);
  await fsp.writeFile(path.join(box, 'meta.json'), JSON.stringify({ path: real, name: path.basename(real), dir: st.isDirectory(), deleted: Date.now(), reason }));
  const dest = path.join(box, 'item');
  if (move) await fsp.rename(real, dest).catch(async (e) => { if (e.code !== 'EXDEV') throw e; await fsp.cp(real, dest, { recursive: true }); await fsp.rm(real, { recursive: true, force: true }); });
  else await fsp.cp(real, dest, { recursive: true, preserveTimestamps: true });
  return path.basename(real);
}

async function fsDelete({ paths, mode = 'trash' } = {}) {
  pathList(paths);
  if (!['trash', 'permanent'].includes(mode)) throw new HttpError(400, 'bad mode');
  const reals = [];
  for (const p of paths) { const real = await safePath(p); guardChange(real); reals.push(real); }
  return removeItems(reals, mode);
}

async function dirSize(real, budget) {
  let size = 0; let files = 0; let dirs = 0;
  const stack = [real];
  while (stack.length) {
    if (budget.n <= 0 || Date.now() > budget.until) { budget.partial = true; break; }
    const d = stack.pop();
    let ents;
    try { ents = await fsp.readdir(d, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      budget.n--;
      const full = path.join(d, e.name);
      if (e.isDirectory()) { dirs++; stack.push(full); } else {
        files++;
        try { size += (await fsp.lstat(full)).size; } catch { /* gone */ }
      }
    }
  }
  return { size, files, dirs };
}

async function trashList() {
  await trashDev();
  const out = [];
  const old = Date.now() - TRASH_DAYS * 86400000;
  for (const id of await fsp.readdir(TRASH_DIR())) {
    const box = path.join(TRASH_DIR(), id);
    let meta;
    try { meta = JSON.parse(await fsp.readFile(path.join(box, 'meta.json'), 'utf8')); } catch { continue; }
    if (meta.deleted < old) { await fsp.rm(box, { recursive: true, force: true }); continue; } // kept 30 days
    let size = 0;
    try {
      const st = await fsp.lstat(path.join(box, 'item'));
      size = st.isDirectory() ? (await dirSize(path.join(box, 'item'), { n: 5000, until: Date.now() + 500 })).size : st.size;
    } catch { continue; }
    out.push({ id, name: meta.name, path: meta.path, dir: meta.dir, deleted: meta.deleted, size });
  }
  out.sort((a, b) => b.deleted - a.deleted);
  return { items: out, days: TRASH_DAYS };
}

const trashBox = (id) => {
  if (typeof id !== 'string' || !/^[a-z0-9]+-[0-9a-f]{8}$/.test(id)) throw new HttpError(400, 'bad id');
  return path.join(TRASH_DIR(), id);
};

async function trashRestore({ ids } = {}) {
  pathList(ids);
  const restored = [];
  for (const id of ids) {
    const box = trashBox(id);
    const meta = JSON.parse(await fsp.readFile(path.join(box, 'meta.json'), 'utf8'));
    const parent = path.dirname(meta.path);
    if (!inRoots(parent)) throw new HttpError(403, 'outside allowed roots: ' + parent);
    await fsp.mkdir(parent, { recursive: true });
    const name = await freeName(parent, meta.name);
    await fsp.rename(path.join(box, 'item'), path.join(parent, name));
    await fsp.rm(box, { recursive: true, force: true });
    restored.push(path.join(parent, name));
  }
  return { restored };
}

async function trashEmpty({ ids } = {}) {
  await trashDev();
  const list = Array.isArray(ids) ? ids.map(trashBox) : (await fsp.readdir(TRASH_DIR())).map((id) => path.join(TRASH_DIR(), id));
  for (const box of list) await fsp.rm(box, { recursive: true, force: true });
  return { deleted: list.length };
}

// ---------------------------------------------------------------- properties

async function fsProps(p) {
  const real = await safePath(p);
  const lst = await fsp.lstat(real);
  let st = lst; try { st = await fsp.stat(real); } catch { /* broken link */ }
  const out = {
    path: real, name: path.basename(real), type: st.isDirectory() ? 'dir' : st.isFile() ? 'file' : 'other',
    link: lst.isSymbolicLink() ? await fsp.readlink(real).catch(() => '') : null,
    size: st.size, mtime: st.mtimeMs, ctime: st.ctimeMs, atime: st.atimeMs,
    mode: (st.mode & 0o7777).toString(8).padStart(4, '0'),
  };
  if (st.isDirectory()) {
    const budget = { n: PROPS_MAX_ENTRIES, until: Date.now() + PROPS_MAX_MS, partial: false };
    Object.assign(out, await dirSize(real, budget));
    out.partial = budget.partial;
  }
  try { const s = await fsp.statfs(real); out.free = s.bavail * s.bsize; out.total = s.blocks * s.bsize; } catch { /* old node */ }
  return out;
}

// ---------------------------------------------------------------- places (shortcuts)

// Folders worth a shortcut, if they exist on this phone and are inside the roots. The first
// existing candidate of each kind wins (KakaoTalk moved its folder over the years).
const SD = '/sdcard';
const PLACE_CANDIDATES = () => [
  ['work', [CONFIG.defaultCwd]],
  ['inbox', [CONFIG.inbox]],
  ['download', [SD + '/Download']],
  ['kakao', [SD + '/Download/KakaoTalk', SD + '/KakaoTalkDownload', SD + '/Android/media/com.kakao.talk/KakaoTalk/Contents']],
  ['documents', [SD + '/Documents']],
  ['camera', [SD + '/DCIM/Camera']],
  ['screenshots', [SD + '/DCIM/Screenshots', SD + '/Pictures/Screenshots']],
];

async function fsPlaces() {
  const out = []; const seen = new Set();
  for (const [key, cands] of PLACE_CANDIDATES()) {
    for (const c of cands) {
      try {
        const real = await fsp.realpath(c);
        if (!inRoots(real) || !(await fsp.stat(real)).isDirectory() || seen.has(real)) continue;
        seen.add(real); out.push({ key, path: real }); break;
      } catch { /* not on this phone */ }
    }
  }
  for (const r of ROOTS) if (!seen.has(r)) { seen.add(r); out.push({ key: 'root', path: r }); }
  return { places: out };
}

module.exports = { trashKeep, fsPlaces, fsRename, fsNewFile, fsPaste, fsDelete, fsProps, trashList, trashRestore, trashEmpty, freeName, TRASH_DAYS };
