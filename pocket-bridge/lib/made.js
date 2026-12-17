// pocket-bridge: which files Claude made or changed (for easy mode's Run buttons). Write/Edit
// are seen in the stream, but Claude also makes files with commands (cp, python, curl -o ...):
// after each turn the session's folder is scanned for files changed during that turn. Files the
// user uploaded are never counted, and libraries and repositories (node_modules, .git ...) are
// not scanned.
'use strict';

const fs = require('fs');
const crypto = require('crypto');
const fsp = fs.promises;
const path = require('path');
const { CONFIG } = require('./core');

const FILE = () => path.join(CONFIG.stateDir, 'claude-made.json');
const MAX = 3000;
const SKIP = new Set(['node_modules', '.git', '.svn', 'site-packages', 'venv', '.venv', '__pycache__', '.gradle', 'target', 'build', 'dist', '.idea', '.cache']);

let made = null; // path -> { t, how: 'write' (Write/Edit) | 'command' (changed during a turn) }
let uploaded = new Set();
const userEdits = new Map(); // path -> time the user saved it in the app (not Claude's)
function load() {
  if (made) return;
  try { const j = JSON.parse(fs.readFileSync(FILE(), 'utf8')); const fix = j.v === 2 ? (p) => p : real; /* records before v2 kept the written paths: once */ made = new Map((j.made || []).map(([p, v]) => [fix(p), typeof v === 'number' ? { t: v, how: 'write' } : v])); uploaded = new Set((j.uploaded || []).map(fix)); if (j.v !== 2) save(); /* normalised once, kept */ } catch { made = new Map(); }
}
function save() {
  const list = [...made].sort((a, b) => b[1].t - a[1].t).slice(0, MAX);
  made = new Map(list);
  try { fs.mkdirSync(path.dirname(FILE()), { recursive: true }); fs.writeFileSync(FILE(), JSON.stringify({ v: 2, made: list, uploaded: [...uploaded].slice(-MAX) })); } catch { /* not kept */ }
}

// the same file however it is written (/sdcard and /storage/emulated/0, links)
function real(p) { try { return fs.realpathSync(p); } catch { return p; } }
function mtime(p) { try { return fs.statSync(p).mtimeMs; } catch { return 0; } }
function note(p) { load(); p = real(p); if (!uploaded.has(p)) { made.set(p, { t: Date.now(), how: 'write' }); save(); } }
function noteUpload(p) { load(); p = real(p); uploaded.add(p); made.delete(p); save(); }
// The user saved it in the app: a turn's scan does not count it as Claude's.
function noteUserEdit(p) { userEdits.set(real(p), Date.now()); }
function isMade(p) { load(); p = real(p); const m = made.get(p); return m && !uploaded.has(p) ? { made: true, how: m.how } : { made: false }; }

// Received attachments (the inbox) by size and hash: a copy of one is "received", not Claude's.
async function inboxPrints() {
  const out = new Map(); // size -> [sha1]
  const dir = CONFIG.inbox;
  if (!dir) return out;
  let list = [];
  try { list = await fsp.readdir(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of list.slice(0, 300)) {
    if (!e.isFile()) continue;
    try { const f = path.join(dir, e.name); if ((await fsp.stat(f)).size > 20 * 1024 * 1024) continue; const b = await fsp.readFile(f); const k = b.length; if (!out.has(k)) out.set(k, []); out.get(k).push(crypto.createHash('sha1').update(b).digest('hex')); } catch { /* gone */ }
  }
  return out;
}

// Files under dir changed at or after since (ms), at most 3 levels down and 4000 entries.
// wrote: files Claude wrote with Write/Edit in this turn (a file written earlier and changed by a
// command now is 'command').
async function scan(dir, since, wrote = new Map()) {
  load();
  let seen = 0; let added = 0; const files = [];
  const prints = await inboxPrints();
  const walk = async (d, depth) => {
    let list;
    try { list = await fsp.readdir(d, { withFileTypes: true }); } catch { return; }
    for (const e of list) {
      if (++seen > 4000) return;
      const p0 = path.join(d, e.name);
      const p = e.isFile() ? real(p0) : p0;
      if (e.isDirectory()) { if (depth < 3 && !SKIP.has(e.name) && !e.name.startsWith('.')) await walk(p, depth + 1); continue; }
      if (!e.isFile()) continue;
      try {
        const st = await fsp.stat(p);
        if (st.mtimeMs < since || uploaded.has(p) || (userEdits.get(p) || 0) >= since) continue;
        // written with Write/Edit in this turn and not changed after: stays 'write'
        if (wrote.has(p) && st.mtimeMs <= wrote.get(p) + 1000) continue;
        if (prints.has(st.size) && st.size < 20 * 1024 * 1024) {
          const h = crypto.createHash('sha1').update(await fsp.readFile(p)).digest('hex');
          if (prints.get(st.size).includes(h)) { made.delete(p); continue; } // a copy of something received
        }
        made.set(p, { t: Date.now(), how: 'command' }); added++; if (files.length < 50) files.push(p);
      } catch { /* gone */ }
    }
  };
  await walk(dir, 0);
  if (added) save();
  return { added, files }; // the files a turn's commands made or changed (the app shows the documents among them)
}

// The files Claude made most recently that are still there (for "Claude가 만든 파일": kept on the
// bridge, so it is the same list on any device and after the app is reinstalled).
function recent(limit = 100) {
  load();
  const out = [];
  for (const [p, m] of [...made].sort((a, b) => b[1].t - a[1].t)) {
    if (out.length >= limit) break;
    if (uploaded.has(p)) continue;
    try { if (fs.statSync(p).isFile()) out.push({ path: p, t: m.t, how: m.how }); } catch { /* gone */ }
  }
  return out;
}

module.exports = { note, noteUpload, noteUserEdit, isMade, scan, real, mtime, recent };
