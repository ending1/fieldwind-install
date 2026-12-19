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
const BACKUP_KEEP = 30;
const sha = async (p) => crypto.createHash('sha256').update(await fsp.readFile(p)).digest('hex');
const stamp = () => { const d = new Date(); const q = (n, w = 2) => String(n).padStart(w, '0'); return `${d.getFullYear()}${q(d.getMonth() + 1)}${q(d.getDate())}-${q(d.getHours())}${q(d.getMinutes())}${q(d.getSeconds())}-${q(d.getMilliseconds(), 3)}`; };

// Pictures inside an office file (zip formats): a signature or stamp put in by hand shows up as
// one more picture. Old .hwp (not a zip) and anything unreadable: null (unknown).
async function pictures(p) {
  if (!/\.(hwpx|docx|xlsx|pptx|odt|ods|odp)$/i.test(cleanName(p))) return null;
  try {
    const { zipList } = require('./zip');
    const z = await zipList(p);
    return z.entries.filter((e) => !e.dir && /(^|\/)(BinData|media|Pictures)\//i.test(e.name)).length;
  } catch { return null; }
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
    pictures: { before: pa, after: pb }, signed: pa != null && pb != null && pb > pa,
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
  const dir = BACKUP_DIR();
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  const backup = path.join(dir, `${stamp()}-${path.basename(orig)}`);
  await fsp.copyFile(orig, backup, fs.constants.COPYFILE_EXCL);
  await fsp.writeFile(backup + '.json', JSON.stringify({ original: orig, at: Date.now() }));
  await fsp.copyFile(src, orig); // in place: the file keeps its name, folder and mode
  // only the newest backups are kept
  const all = (await fsp.readdir(dir)).filter((n) => !n.endsWith('.json')).sort();
  for (const n of all.slice(0, Math.max(0, all.length - BACKUP_KEEP))) { await fsp.rm(path.join(dir, n), { force: true }); await fsp.rm(path.join(dir, n + '.json'), { force: true }); }
  return { how: 'replace', path: orig, backup };
}

// [되돌리기]: the backup back over the original it came from (only a backup this made).
async function undo({ backup } = {}) {
  const dir = BACKUP_DIR();
  const b = path.resolve(String(backup || ''));
  if (path.dirname(b) !== dir || b.endsWith('.json')) throw new HttpError(400, 'not an edit backup');
  let meta;
  try { meta = JSON.parse(await fsp.readFile(b + '.json', 'utf8')); } catch { throw new HttpError(404, 'that backup is gone'); }
  const orig = await safePath(meta.original);
  await fsp.copyFile(b, orig);
  return { path: orig };
}

module.exports = { match, take, stemKey, edited, save, undo, pictures };
