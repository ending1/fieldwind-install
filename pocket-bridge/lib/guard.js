// pocket-bridge: Keep Claude away from the bridge's own secrets.
// Claude runs as the same account as the bridge in native mode (and proot only pretends to
// separate accounts), so it could read the bridge token and saved DB passwords. Claude's own
// permission rules deny its file tools those two files. Shell commands that name them are
// marked risky (lib/risk.js), so they are asked for, with the fingerprint by default. The
// rest of the state folder (logs, models, commands) stays readable for troubleshooting.
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { CLAUDE_USER, CONFIG, NATIVE, log } = require('./core');

const SECRET_FILES = () => [path.join(CONFIG.stateDir, 'token'), path.join(CONFIG.stateDir, 'sql', 'secrets.json')];
// "//" starts an absolute path in Claude's rules ("/x" would be relative to the settings file).
// svn's saved passwords (plain text when saved from the app's login sheet): a folder.
const SECRET_DIRS = () => [path.join(os.homedir(), '.subversion', 'auth')];
const denyRules = () => [...SECRET_FILES().flatMap((f) => [`Read(/${f})`, `Edit(/${f})`]), ...SECRET_DIRS().flatMap((d) => [`Read(/${d}/**)`, `Edit(/${d}/**)`])];

// The settings files of the accounts Claude runs as: native mode, Termux's home; proot,
// root's and the normal user's (uid 1000) homes.
function settingsTargets() {
  if (process.env.CLAUDE_CONFIG_DIR) return [{ file: path.join(process.env.CLAUDE_CONFIG_DIR, 'settings.json') }];
  const out = [{ file: path.join(os.homedir(), '.claude', 'settings.json') }];
  if (!NATIVE && CLAUDE_USER) {
    try {
      const line = fs.readFileSync('/etc/passwd', 'utf8').split('\n').find((l) => l.split(':')[2] === String(CLAUDE_USER.uid));
      const home = line && line.split(':')[5];
      if (home && home !== os.homedir()) out.push({ file: path.join(home, '.claude', 'settings.json'), uid: CLAUDE_USER.uid, gid: CLAUDE_USER.gid });
    } catch { /* no passwd: root only */ }
  }
  return out;
}

const stamp = () => { const d = new Date(); const p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`; };

// Adds the rules to permissions.deny, keeping everything else. Left alone when the file is
// not one JSON object (the user's own file; Claude reports it). A dated copy before a change.
function ensureDeny(file, rules = denyRules(), owner = null) {
  let s = {}; let existed = true;
  try { s = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
    if (e.code !== 'ENOENT') return { ok: false, why: 'settings.json is not valid JSON: ' + e.message };
    existed = false;
  }
  if (!s || typeof s !== 'object' || Array.isArray(s)) return { ok: false, why: 'settings.json is not an object' };
  const perms = s.permissions == null ? {} : s.permissions;
  if (typeof perms !== 'object' || Array.isArray(perms)) return { ok: false, why: 'permissions is not an object' };
  const deny = perms.deny == null ? [] : perms.deny;
  if (!Array.isArray(deny)) return { ok: false, why: 'permissions.deny is not a list' };
  const add = rules.filter((r) => !deny.includes(r));
  if (!add.length) return { ok: true, changed: false };
  const out = { ...s, permissions: { ...perms, deny: [...deny, ...add] } };
  const dir = path.dirname(file);
  if (!fs.existsSync(dir)) { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); if (owner) fs.chownSync(dir, owner.uid, owner.gid); }
  let backup = null;
  if (existed) { backup = `${file}.bak-${stamp()}`; fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL); fs.chmodSync(backup, 0o600); if (owner) fs.chownSync(backup, owner.uid, owner.gid); }
  const tmp = `${file}.pocket-tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(out, null, 2) + '\n', { mode: 0o600 });
  if (owner) fs.chownSync(tmp, owner.uid, owner.gid);
  fs.renameSync(tmp, file);
  return { ok: true, changed: true, added: add, backup };
}

function init() {
  // A test bridge with its own state folder and the user's own Claude settings: its rules
  // would only name temporary files, and pile up in the user's settings. Not for those.
  const defaultState = path.join(os.homedir(), '.pocket-bridge');
  if (!process.env.CLAUDE_CONFIG_DIR && path.resolve(CONFIG.stateDir) !== defaultState) return;
  for (const t of settingsTargets()) {
    try {
      const r = ensureDeny(t.file, denyRules(), t.uid != null ? t : null);
      if (!r.ok) log('guard: Claude settings not updated:', t.file, r.why);
      else if (r.changed) log('guard: Claude may not read the bridge token and saved DB passwords:', t.file + (r.backup ? '; old copy ' + r.backup : ''));
    } catch (e) { log('guard: Claude settings not updated:', t.file, e.message); }
  }
}

module.exports = { SECRET_FILES, denyRules, ensureDeny, init, settingsTargets };
