// pocket-bridge: which files Claude made or changed (for easy mode's Run buttons). Write/Edit
// are seen in the stream, but Claude also makes files with commands (cp, python, curl -o ...):
// after each turn the session's folder is scanned for files changed during that turn. Files the
// user uploaded are never counted, and libraries and repositories (node_modules, .git ...) are
// not scanned.
'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { CONFIG } = require('./core');

const FILE = () => path.join(CONFIG.stateDir, 'claude-made.json');
const MAX = 3000;
const SKIP = new Set(['node_modules', '.git', '.svn', 'site-packages', 'venv', '.venv', '__pycache__', '.gradle', 'target', 'build', 'dist', '.idea', '.cache']);

let made = null; // path -> time
let uploaded = new Set();
function load() {
  if (made) return;
  try { const j = JSON.parse(fs.readFileSync(FILE(), 'utf8')); made = new Map(j.made || []); uploaded = new Set(j.uploaded || []); } catch { made = new Map(); }
}
function save() {
  const list = [...made].sort((a, b) => b[1] - a[1]).slice(0, MAX);
  made = new Map(list);
  try { fs.mkdirSync(path.dirname(FILE()), { recursive: true }); fs.writeFileSync(FILE(), JSON.stringify({ made: list, uploaded: [...uploaded].slice(-MAX) })); } catch { /* not kept */ }
}

function note(p) { load(); if (!uploaded.has(p)) { made.set(p, Date.now()); save(); } }
function noteUpload(p) { load(); uploaded.add(p); made.delete(p); save(); }
function isMade(p) { load(); return made.has(p) && !uploaded.has(p); }

// Files under dir changed at or after since (ms), at most 3 levels down and 4000 entries.
async function scan(dir, since) {
  load();
  let seen = 0; let added = 0;
  const walk = async (d, depth) => {
    let list;
    try { list = await fsp.readdir(d, { withFileTypes: true }); } catch { return; }
    for (const e of list) {
      if (++seen > 4000) return;
      const p = path.join(d, e.name);
      if (e.isDirectory()) { if (depth < 3 && !SKIP.has(e.name) && !e.name.startsWith('.')) await walk(p, depth + 1); continue; }
      if (!e.isFile()) continue;
      try { const st = await fsp.stat(p); if (st.mtimeMs >= since && !uploaded.has(p)) { made.set(p, Date.now()); added++; } } catch { /* gone */ }
    }
  };
  await walk(dir, 0);
  if (added) save();
  return added;
}

module.exports = { note, noteUpload, isMade, scan };
