// pocket-bridge: Native mode (no proot): what Claude Code needs to run straight in Termux.
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { NATIVE, TERMUX_PREFIX, log } = require('./core');

// install.sh puts these in place (native mode):
//   $PREFIX/bin/claude                     the wrapper: picks the Claude version, starts the launcher
//   $PREFIX/libexec/claude-code-android/   launcher + execpath.so (from claude-code-android, MIT)
//   ~/.local/share/pocket-claude/versions/ Anthropic's linux-arm64 claude, interpreter set to glibc's
const RUNTIME_DIR = path.join(TERMUX_PREFIX, 'libexec', 'claude-code-android');
const CLAUDE_HOME = path.join(os.homedir(), '.local', 'share', 'pocket-claude');

// Claude's shell commands must run with Termux's exec helper (so `#!/usr/bin/env` scripts
// and /bin/sh work), but Claude itself runs under glibc, where that helper cannot load. The
// launcher swaps LD_PRELOAD for Claude; this setting gives it back to Claude's commands.
function termuxExecLib() {
  for (const n of ['libtermux-exec-ld-preload.so', 'libtermux-exec.so']) {
    const p = path.join(TERMUX_PREFIX, 'lib', n);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

// Adds env.LD_PRELOAD and autoUpdates:false to ~/.claude/settings.json, keeping the rest.
// Left alone when it is not one JSON object (the user's own file; Claude reports it).
function ensureSettings(file = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'settings.json')) {
  const lib = termuxExecLib();
  if (!lib) return { ok: false, why: 'termux-exec library not found' };
  let s = {};
  try { s = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') return { ok: false, why: 'settings.json is not valid JSON: ' + e.message }; }
  if (!s || typeof s !== 'object' || Array.isArray(s)) return { ok: false, why: 'settings.json is not an object' };
  if (s.env != null && (typeof s.env !== 'object' || Array.isArray(s.env))) return { ok: false, why: 'settings.json env is not an object' };
  if (s.env && s.env.LD_PRELOAD === lib && s.autoUpdates === false) return { ok: true, changed: false };
  const out = { ...s, autoUpdates: false, env: { ...(s.env || {}), LD_PRELOAD: lib } };
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  // A dated copy of the user's file before it is changed (not for a file this made new).
  let backup = null;
  if (fs.existsSync(file)) {
    const d = new Date(); const p2 = (n) => String(n).padStart(2, '0');
    backup = `${file}.bak-${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`;
    fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(backup, 0o600);
  }
  const tmp = file + '.pocket-tmp';
  fs.writeFileSync(tmp, JSON.stringify(out, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
  return { ok: true, changed: true, backup };
}

// For the health check: is the native runtime there, and which Claude version is picked.
function runtimeStatus() {
  const has = (p) => { try { fs.accessSync(p); return true; } catch { return false; } };
  let current = null;
  try { current = fs.readFileSync(path.join(CLAUDE_HOME, 'current'), 'utf8').trim() || null; } catch { /* none */ }
  return {
    launcher: has(path.join(RUNTIME_DIR, 'launcher')) && has(path.join(RUNTIME_DIR, 'execpath.so')),
    glibc: has(path.join(TERMUX_PREFIX, 'glibc', 'lib', 'ld-linux-aarch64.so.1')),
    termuxExec: Boolean(termuxExecLib()),
    current,
    payload: current ? has(path.join(CLAUDE_HOME, 'versions', current)) : false,
  };
}

function init() {
  if (!NATIVE) return;
  const r = ensureSettings();
  if (!r.ok) log('native: Claude settings not updated:', r.why);
  else if (r.changed) log('native: Claude settings updated (LD_PRELOAD for commands, autoUpdates off)' + (r.backup ? '; old copy ' + r.backup : ''));
}

module.exports.CLAUDE_HOME = CLAUDE_HOME;
module.exports.RUNTIME_DIR = RUNTIME_DIR;
module.exports.ensureSettings = ensureSettings;
module.exports.init = init;
module.exports.runtimeStatus = runtimeStatus;
module.exports.termuxExecLib = termuxExecLib;
