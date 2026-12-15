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

// $PREFIX/bin/claude follows lib/claude.sh, so bridge updates carry wrapper changes. Only a
// wrapper this installed is replaced (it names FieldWind native mode), never a user's own.
const WRAPPER_MARK = 'FieldWind native mode';
function ensureWrapper(src = path.join(__dirname, 'claude.sh'), dest = path.join(TERMUX_PREFIX, 'bin', 'claude')) {
  let want;
  try { want = fs.readFileSync(src, 'utf8').replace(/\r\n/g, '\n'); } catch (e) { return { ok: false, why: 'no ' + src }; }
  let have = null;
  try { have = fs.readFileSync(dest, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') return { ok: false, why: e.message }; }
  if (have === want) return { ok: true, changed: false };
  if (have != null && !have.includes(WRAPPER_MARK)) return { ok: false, why: dest + ' is not the FieldWind wrapper; left alone' };
  const tmp = `${dest}.pocket-tmp-${process.pid}`;
  fs.writeFileSync(tmp, want, { mode: 0o755 });
  fs.chmodSync(tmp, 0o755);
  fs.renameSync(tmp, dest);
  return { ok: true, changed: true };
}

// The wrapper's last start check (lib/claude.sh writes it): "<date> <time> ok|fallback|fail ...".
function lastCheck() {
  try {
    const m = /^(\S+ \S+) (ok|fallback|fail) (\S+)(?: (\S+))?/.exec(fs.readFileSync(path.join(CLAUDE_HOME, 'check'), 'utf8'));
    return m ? { at: m[1], result: m[2], version: m[3], now: m[4] || null } : null;
  } catch { return null; }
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
    check: lastCheck(),
  };
}

function init() {
  if (!NATIVE) return;
  try {
    const w = ensureWrapper();
    if (!w.ok) log('native: claude wrapper not updated:', w.why);
    else if (w.changed) log('native: claude wrapper updated from lib/claude.sh');
  } catch (e) { log('native: claude wrapper not updated:', e.message); }
  const r = ensureSettings();
  if (!r.ok) log('native: Claude settings not updated:', r.why);
  else if (r.changed) log('native: Claude settings updated (LD_PRELOAD for commands, autoUpdates off)' + (r.backup ? '; old copy ' + r.backup : ''));
}

module.exports.CLAUDE_HOME = CLAUDE_HOME;
module.exports.RUNTIME_DIR = RUNTIME_DIR;
module.exports.ensureSettings = ensureSettings;
module.exports.ensureWrapper = ensureWrapper;
module.exports.lastCheck = lastCheck;
module.exports.init = init;
module.exports.runtimeStatus = runtimeStatus;
module.exports.termuxExecLib = termuxExecLib;
