// pocket-bridge: a document coming back from another app. Claude made 답신_작성.hwpx, the user
// signed it in Hancom or Polaris and shared it back: the share arrives as a new file in the inbox
// (often "답신_작성(1).hwpx"). This finds the file it came from (one Claude made, by name without
// the copy marks other apps add) and the conversation in that folder, so the work goes on there
// with the new version beside the old one (never over it).
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { CONFIG, HttpError, convNames, inRoots, safePath } = require('./core');
const Made = require('./made');

// Marks other apps and Android add to a name, taken off the end one by one:
// "(1)", " (2)", " - 복사본", "_copy", "-1" after a copy mark ... and our own "_수정본", "_수정본2".
// "_1": what an app such as 덜누름워크 adds when it saves elsewhere (a made file of that exact
// name ending in _1 is rare, and the user still answers the question).
const MARKS = [
  /\s*\(\d{1,3}\)$/, /\s*\[\d{1,3}\]$/, /_\d{1,2}$/,
  /\s*-\s*(복사본|사본|copy)(\s*\(?\d{1,3}\)?)?$/i, /[_ ](복사본|사본|copy)\d{0,3}$/i,
  /_수정본\d{0,3}$/, /[_ ](수정|서명|날인|최종|final|signed|edited)\d{0,3}$/i,
];
// A copy mark after the extension, as Android's 내 파일 shared it: "답신_작성_1.hwpx (1)".
function cleanName(name) { return name.normalize('NFC').replace(/(\.[A-Za-z0-9]{1,5})\s*\(\d{1,3}\)$/, '$1'); }
function extOf(name) { return path.extname(cleanName(name)); }

function stemKey(name) {
  // the app's inbox puts the time in front: "20261219-105024-150-1-답신_작성_1.hwpx"
  let s = cleanName(name).replace(/^\d{8}-\d{6}(-\d{3})?(-\d{1,3})?-/, '');
  const dot = s.lastIndexOf('.');
  if (dot > 0) s = s.slice(0, dot);
  for (let changed = true; changed;) {
    changed = false;
    for (const re of MARKS) { const t = s.replace(re, ''); if (t !== s && t.trim()) { s = t; changed = true; } }
  }
  return s.trim().toLowerCase();
}
// Formats an office app may save the same document as (a .hwpx signed in an app that saves .hwp).
const FAMILY = [['hwp', 'hwpx'], ['doc', 'docx'], ['xls', 'xlsx'], ['ppt', 'pptx'], ['pdf']];
function family(name) {
  const ext = extOf(name).slice(1).toLowerCase();
  return (FAMILY.find((f) => f.includes(ext)) || [ext]).join(',');
}

// For each shared file: the file Claude made that it most likely is a new version of (newest
// first), and the newest conversation that ran in that file's folder (or a folder above it).
async function match({ paths } = {}) {
  if (!Array.isArray(paths) || !paths.length || paths.length > 20) throw new HttpError(400, 'paths: 1 to 20 files');
  const made = Made.recent(400);
  const out = [];
  let history = null;
  for (const raw of paths) {
    const p = await safePath(String(raw));
    const name = path.basename(p);
    const key = stemKey(name); const fam = family(name);
    if (!key) continue;
    const real = Made.real(p);
    const orig = made.find((m) => m.path !== real && !m.path.startsWith(CONFIG.inbox + '/') && family(m.path) === fam
      && stemKey(path.basename(m.path)) === key && inRoots(m.path));
    if (!orig) continue;
    const folder = path.dirname(orig.path);
    if (!history) history = await require('./history').listHistory(null, 200).catch(() => []);
    const conv = history.filter((s) => s.cwd && (folder === s.cwd || folder.startsWith(s.cwd.replace(/\/$/, '') + '/')))
      .sort((a, b) => (b.cwd.length - a.cwd.length) || (b.mtime - a.mtime))[0] || null;
    out.push({
      incoming: p, original: orig.path, madeAt: orig.t, folder,
      conv: conv ? { id: conv.id, cwd: conv.cwd, name: convNames.get(conv.id) || conv.name || null, preview: conv.preview || '', mtime: conv.mtime, live: conv.live } : null,
    });
  }
  return { matches: out };
}

// Puts the returned file beside its original as "<original name>_수정본.ext" (then 수정본2, 3 ...),
// with the extension it came back with. The original and the inbox copy stay as they are.
async function take({ incoming, original } = {}) {
  const src = await safePath(String(incoming || ''));
  const orig = await safePath(String(original || ''));
  if (!Made.isMade(orig).made) throw new HttpError(400, 'original is not a file Claude made');
  return besideCopy(src, orig);
}

async function besideCopy(src, orig) {
  const st = await fsp.stat(src).catch(() => null);
  if (!st || !st.isFile()) throw new HttpError(404, 'the returned file is gone');
  const dir = path.dirname(orig);
  const oname = path.basename(orig); const odot = oname.lastIndexOf('.');
  const stem = (odot > 0 ? oname.slice(0, odot) : oname).replace(/_수정본\d{0,3}$/, '');
  const ext = extOf(src); // (not ".hwpx (1)")
  let dest = null;
  for (let n = 1; n < 100 && !dest; n++) {
    const cand = path.join(dir, `${stem}_수정본${n === 1 ? '' : n}${ext}`);
    try { await fsp.copyFile(src, cand, fs.constants.COPYFILE_EXCL); dest = cand; } catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
  if (!dest) throw new HttpError(409, 'no free name beside the original');
  Made.noteUpload(dest); // the user's version, not Claude's
  return { path: dest, original: orig };
}

// ---------------------------------------------------------------- edited in place
// [다른 앱에서 열기] hands the other app a copy it may write. Back in FieldWind the app sees the
// copy changed, puts it in the inbox and asks: save over the file it came from (the old one kept
// in a backup, [되돌리기]), keep it beside as _수정본, or drop it.

const BACKUP_DIR = () => path.join(CONFIG.stateDir, 'edit-backup');
// Kept: the newest versions of each file, and a cap over all files (박 부장 2026-12-19: one
// file saved many times must not push out every other file's backups).
const BACKUP_PER_FILE = 10;
const BACKUP_KEEP = 100;
const sha = async (p) => crypto.createHash('sha256').update(await fsp.readFile(p)).digest('hex');
const stamp = () => { const d = new Date(); const q = (n, w = 2) => String(n).padStart(w, '0'); return `${d.getFullYear()}${q(d.getMonth() + 1)}${q(d.getDate())}-${q(d.getHours())}${q(d.getMinutes())}${q(d.getSeconds())}-${q(d.getMilliseconds(), 3)}`; };

// Pictures inside an office file, each as a fingerprint of its data: a signature or stamp put in
// by hand is a picture that was not there before, one more or one swapped for another (a drawn
// signature in place of an empty box keeps the count). Zip formats: BinData/, media/, Pictures/;
// old .hwp, a compound file: its BinData streams. Other files and anything unreadable: null.
const PIC_DOC = /\.(hwpx|docx|xlsx|pptx|odt|ods|odp)$/i;
const PIC_MAX = 50 * 1024 * 1024; // an old .hwp is read whole
async function pictures(p) {
  const name = cleanName(p);
  try {
    if (PIC_DOC.test(name)) {
      const { zipList } = require('./zip');
      const z = await zipList(p);
      return z.entries.filter((e) => !e.dir && /(^|\/)(BinData|media|Pictures)\//i.test(e.name)).map((e) => `${e.crc}:${e.size}`);
    }
    if (/\.hwp$/i.test(name)) {
      if ((await fsp.stat(p)).size > PIC_MAX) return null;
      const { _internal: { cfbOpen } } = require('./hwptext');
      const cfb = cfbOpen(await fsp.readFile(p));
      return cfb.list().filter((n) => n.startsWith('/bindata/')).map((n) => cfb.get(n)).filter((b) => b && b.length)
        .map((b) => crypto.createHash('sha1').update(b).digest('hex').slice(0, 16) + ':' + b.length);
    }
  } catch { /* unreadable: unknown */ }
  return null;
}

// Pictures in b that are not in a (each picture of a matched once); null when either is unknown.
function newPictures(a, b) {
  if (!a || !b) return null;
  const left = new Map();
  for (const k of a) left.set(k, (left.get(k) || 0) + 1);
  let n = 0;
  for (const k of b) { const c = left.get(k) || 0; if (c) left.set(k, c - 1); else n++; }
  return n;
}

// Documents a signature may be put in: the page says when the check could not be made for one.
const SIGNABLE = /\.(hwp|hwpx|docx?|xlsx?|pptx?|odt|ods|odp|pdf)$/i;

// The file put in place without a moment where it is half written: the new data goes to a hidden
// file in the same folder first, then a rename swaps it in (the name, folder and mode stay). Where
// the folder refuses the rename (some phone storage), it is written in place, and if that fails
// the backup is put back. Either way an error says whether the original is as it was (intact).
// io: the file calls (a test makes them fail).
const TMP_RE = /^\.(.+)\.fw-(\d+)-(\d+)\.tmp$/;
async function putInPlace(from, orig, backup, io = fsp) {
  const st = await io.stat(orig);
  await dropLeftTemps(path.dirname(orig), path.basename(orig));
  const tmp = path.join(path.dirname(orig), `.${path.basename(orig)}.fw-${process.pid}-${Date.now()}.tmp`);
  try {
    await io.copyFile(from, tmp, fs.constants.COPYFILE_EXCL);
    await io.chmod(tmp, st.mode & 0o7777).catch(() => {});
    await io.rename(tmp, orig);
    return;
  } catch (e) {
    await io.rm(tmp, { force: true }).catch(() => {});
    if (e.code === 'ENOSPC' || e.code === 'EDQUOT') throw new HttpError(507, 'not enough space; the original is as it was', { intact: true, backup });
  }
  try { await io.copyFile(from, orig); } catch (e) {
    let restored = false;
    try { await io.copyFile(backup, orig); restored = true; } catch { /* reported below */ }
    throw new HttpError(500, (restored ? 'could not save (the original was put back from the backup): ' : 'could not save, and the original may be broken; its backup: ' + backup + ': ') + e.message, { intact: restored, backup });
  }
}

// Hidden temp files of this file left by a bridge that died while saving (박 부장 2026-12-19):
// only a dead process's are removed. A live one may still be writing on slow storage (another
// bridge, e.g. the preview), so it is left alone whatever its age (박 부장 0.74.2); this bridge's own
// are left for an hour (its saves do not take that long).
async function dropLeftTemps(dir, base) {
  for (const n of await fsp.readdir(dir).catch(() => [])) {
    const m = TMP_RE.exec(n);
    if (!m || m[1] !== base) continue;
    const pid = Number(m[2]);
    if (pid === process.pid) { if (Date.now() - Number(m[3]) < 3600000) continue; }
    else {
      let alive = false;
      try { process.kill(pid, 0); alive = true; } catch (e) { alive = e.code === 'EPERM'; }
      if (alive) continue;
    }
    await fsp.rm(path.join(dir, n), { force: true }).catch(() => {});
  }
}

// A copy of the file as it is now, in the backup folder (with what it is a backup of).
async function backUp(orig, why) {
  const dir = BACKUP_DIR();
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  const backup = path.join(dir, `${stamp()}-${path.basename(orig)}`);
  await fsp.copyFile(orig, backup, fs.constants.COPYFILE_EXCL);
  const size = (await fsp.stat(backup)).size;
  await fsp.writeFile(backup + '.json', JSON.stringify({ original: orig, at: Date.now(), size, why }));
  return backup;
}

// Every backup with what it is a backup of, newest first.
async function backups() {
  const dir = BACKUP_DIR();
  const names = (await fsp.readdir(dir).catch(() => [])).filter((n) => !n.endsWith('.json')).sort().reverse();
  const out = [];
  for (const n of names) {
    const b = path.join(dir, n);
    let meta = null;
    try { meta = JSON.parse(await fsp.readFile(b + '.json', 'utf8')); } catch { /* no record: an orphan, pruned */ }
    out.push({ backup: b, original: meta && meta.original, at: meta ? meta.at : 0, size: meta && meta.size, why: meta && meta.why });
  }
  return out;
}

async function prune() {
  const per = new Map();
  let i = 0;
  for (const b of await backups()) {
    const k = (per.get(b.original) || 0) + 1; per.set(b.original, k);
    if (b.original && k <= BACKUP_PER_FILE && ++i <= BACKUP_KEEP) continue;
    await fsp.rm(b.backup, { force: true }); await fsp.rm(b.backup + '.json', { force: true });
  }
}

// What the question needs: is the original as it was when opened (else saving over it would lose
// what changed there since), did a picture come in (a signature), and the conversation to go on in.
async function edited({ incoming, original, known } = {}) {
  const src = await safePath(String(incoming || ''));
  const orig = await safePath(String(original || ''), { mustExist: false });
  const [ss, os] = await Promise.all([fsp.stat(src).catch(() => null), fsp.stat(orig).catch(() => null)]);
  if (!ss || !ss.isFile()) throw new HttpError(404, 'the edited copy is gone');
  const now = os && os.isFile() ? await sha(orig) : null;
  const newHash = await sha(src);
  const [pa, pb] = await Promise.all([os ? pictures(orig) : null, pictures(src)]);
  const folder = path.dirname(orig);
  let conv = null;
  const history = await require('./history').listHistory(null, 200).catch(() => []);
  const c = history.filter((s) => s.cwd && (folder === s.cwd || folder.startsWith(s.cwd.replace(/\/$/, '') + '/')))
    .sort((a, b) => (b.cwd.length - a.cwd.length) || (b.mtime - a.mtime))[0];
  if (c) conv = { id: c.id, cwd: c.cwd, name: convNames.get(c.id) || c.name || null, mtime: c.mtime, live: c.live };
  return {
    incoming: src, original: orig, folder, conv,
    gone: !now, same: now === newHash,
    changed: !!now && Array.isArray(known) && known.length > 0 && !known.includes(now),
    pictures: { before: pa && pa.length, after: pb && pb.length, added: newPictures(pa, pb) },
    signed: (newPictures(pa, pb) || 0) > 0,
    // a document whose pictures could not be compared: the page says the signature was not checked
    unchecked: !!now && SIGNABLE.test(cleanName(orig)) && newPictures(pa, pb) == null,
    made: !!Made.isMade(orig).made,
  };
}

// how: "replace" (old one to the backup folder first) or "copy" (beside, as _수정본).
// A replace is refused when the original changed since it was opened, unless force.
async function save({ incoming, original, how, known, force } = {}) {
  const src = await safePath(String(incoming || ''));
  const orig = await safePath(String(original || ''));
  if (how === 'copy') return { ...(await besideCopy(src, orig)), how: 'copy' };
  if (how !== 'replace') throw new HttpError(400, 'how: replace or copy');
  const os = await fsp.stat(orig).catch(() => null);
  if (!os || !os.isFile()) throw new HttpError(404, 'the original is gone', { gone: true });
  const now = await sha(orig);
  if (!force && Array.isArray(known) && known.length && !known.includes(now)) throw new HttpError(409, 'the original changed since it was opened', { changed: true });
  const backup = await backUp(orig, 'save');
  await putInPlace(src, orig, backup);
  await prune();
  return { how: 'replace', path: orig, backup };
}

// [되돌리기] and [이전 판]: a backup back over the file it came from (only a backup this made).
// The file as it is now goes to the backup folder first, so whatever changed since (Claude may
// have edited it after the save) can still be got back (박 부장 2026-12-19).
async function undo({ backup } = {}) {
  const dir = BACKUP_DIR();
  const b = path.resolve(String(backup || ''));
  if (path.dirname(b) !== dir || b.endsWith('.json')) throw new HttpError(400, 'not an edit backup');
  let meta;
  try { meta = JSON.parse(await fsp.readFile(b + '.json', 'utf8')); } catch { throw new HttpError(404, 'that backup is gone'); }
  if (!(await fsp.stat(b).catch(() => null))) throw new HttpError(404, 'that backup is gone');
  const orig = await safePath(meta.original, { mustExist: false });
  const os = await fsp.stat(orig).catch(() => null);
  if (os && !os.isFile()) throw new HttpError(409, 'not a file: ' + orig);
  let current = null;
  if (os && (await sha(orig)) !== (await sha(b))) current = await backUp(orig, 'undo');
  if (os) await putInPlace(b, orig, current || b);
  else await fsp.copyFile(b, orig); // the file was deleted meanwhile: it comes back
  await prune();
  return { path: orig, backup: current };
}

// [이전 판]: the backups of one file, newest first; without a path, which files have any.
async function versions({ path: p } = {}) {
  const all = (await backups()).filter((b) => b.original);
  if (!p) {
    const files = {};
    for (const b of all) files[b.original] = (files[b.original] || 0) + 1;
    return { files };
  }
  const orig = await safePath(String(p), { mustExist: false });
  return { path: orig, keep: BACKUP_PER_FILE, versions: all.filter((b) => b.original === orig).map(({ backup, at, size, why }) => ({ backup, at, size, why })) };
}

module.exports = { match, take, stemKey, edited, save, undo, versions, pictures, newPictures, _internal: { putInPlace, dropLeftTemps } };
