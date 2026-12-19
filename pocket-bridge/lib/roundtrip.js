// pocket-bridge: a document coming back from another app. Claude made 답신_작성.hwpx, the user
// signed it in Hancom or Polaris and shared it back: the share arrives as a new file in the inbox
// (often "답신_작성(1).hwpx"). This finds the file it came from (one Claude made, by name without
// the copy marks other apps add) and the conversation in that folder, so the work goes on there
// with the new version beside the old one (never over it).
'use strict';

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

module.exports = { match, take, stemKey };
