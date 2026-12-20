// pocket-bridge: a Claude Code session running on a PC, watched live from the phone.
// The PC is one of the servers (SSH, key or password in memory). Its CLI writes every turn to
// ~/.claude/projects/<folder>/<session>.jsonl; the bridge lists those, follows one with a
// long-running `tail -F` over SSH and keeps the new items for the app to poll. When the CLI runs
// in tmux on the PC, the app can also type into it (tmux send-keys) and press keys for the
// CLI's own prompts, seen through the pane's screen (tmux capture-pane). Nothing is opened on
// the PC beyond the SSH login it already accepts.
'use strict';

const crypto = require('crypto');
const { HttpError } = require('./core');
const Remote = require('./remote');
const { lineItems } = require('./lineitems'); // not ./history: that one loads server.js

const { shq } = Remote;
const LIST_MAX = 20;
const TAIL_START = 400 * 1024; // the last part of a long transcript is enough to start with
const KEEP_ITEMS = 2000;
const IDLE_MS = 90 * 1000; // a watch nobody polls for this long is stopped
const PANE_OK = /^%\d+$/;
// The CLI's menus (approvals, questions) end with this line, or show a numbered pointer
// (the folder-trust question says "enter to confirm · esc to cancel" in lower case, with unnumbered choices)
const WAITING_RE = '[Ee]sc to cancel|[Ee]nter to confirm|^ *❯ [0-9]+\\.';
// The CLI's folder on the PC; a server's claudeDir setting can point elsewhere (tests, CLAUDE_CONFIG_DIR).
const claudeDirSh = (dir) => (dir ? shq(dir) : '"${CLAUDE_CONFIG_DIR:-$HOME/.claude}"');
const JSONL_OK = /^\/[^\n\0]*\/projects\/[^/\n\0]+\/[0-9a-f-]{36}\.jsonl$/;

// Recent sessions on the PC: file, size, time, the folder it ran in, its first request.
async function sessions({ host, dir } = {}) {
  const D = claudeDirSh(dir);
  const script = `cd ${D}/projects 2>/dev/null || exit 3
# (folder names start with "-": paths as ./… so no tool reads them as options)
ls -t ./*/*.jsonl 2>/dev/null | head -n ${LIST_MAX} | while IFS= read -r f; do
  printf '@@F\\t%s\\t%s\\t%s/%s\\n' "$(stat -c %Y "$f" 2>/dev/null || stat -f %m "$f")" "$(stat -c %s "$f" 2>/dev/null || stat -f %z "$f")" "$(pwd -P)" "\${f#./}"
  head -n 40 "$f" | cut -c1-6000
done`;
  // ssh-runs: ls stat head cut pwd printf (SERVER_COMMANDS; remote-test checks)
  const r = await Remote.sshExec(host, script, 60000);
  if (r.code === 3) return { host, sessions: [], noClaude: true };
  const out = [];
  let cur = null;
  for (const line of r.out.split('\n')) {
    if (line.startsWith('@@F\t')) {
      const [, mtime, size, file] = line.split('\t');
      cur = { file, id: file.split('/').pop().replace(/\.jsonl$/, ''), mtime: Number(mtime) * 1000, size: Number(size), cwd: null, title: null };
      out.push(cur);
      continue;
    }
    if (!cur || !line) continue;
    let m; try { m = JSON.parse(line); } catch { continue; }
    if (!cur.cwd && typeof m.cwd === 'string') cur.cwd = m.cwd;
    if (!cur.title) { const u = lineItems(m).find((x) => x.t === 'user'); if (u) cur.title = u.text.replace(/\s+/g, ' ').slice(0, 120); }
  }
  return { host, sessions: out };
}

// ---------------------------------------------------------------- live watch
const WATCHES = new Map(); // id -> watch

function stopWatch(w, why) {
  if (w.stopped) return;
  w.stopped = why || 'stopped';
  try { w.proc.kill(); } catch { /* gone */ }
  setTimeout(() => WATCHES.delete(w.id), 60 * 1000).unref?.();
}

async function watch({ host, file } = {}) {
  if (!JSONL_OK.test(String(file || ''))) throw new HttpError(400, 'not a session transcript: ' + file);
  // the same session already followed: share it
  for (const w of WATCHES.values()) if (w.host === host && w.file === file && !w.stopped) { w.lastPoll = Date.now(); return { id: w.id, reused: true }; }
  // ssh-runs: stat (SERVER_COMMANDS; remote-test checks)
  const sz = await Remote.sshExec(host, `stat -c %s ${shq(file)} 2>/dev/null || stat -f %z ${shq(file)}`, 30000);
  const size = Number(String(sz.out).trim());
  if (sz.code || !Number.isFinite(size)) throw new HttpError(404, 'no such transcript on the PC: ' + file);
  const start = Math.max(0, size - TAIL_START);
  // ssh-runs: tail (SERVER_COMMANDS; remote-test checks)
  const { proc, fail } = Remote.sshSpawn(host, `exec tail -c +${start + 1} -F ${shq(file)}`);
  const w = { id: crypto.randomBytes(8).toString('hex'), host, file, proc, items: [], seq: 0, buf: '', dropFirst: start > 0, lastPoll: Date.now(), stopped: null, err: '' };
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (d) => {
    w.buf += d;
    let i;
    while ((i = w.buf.indexOf('\n')) >= 0) {
      const line = w.buf.slice(0, i); w.buf = w.buf.slice(i + 1);
      if (w.dropFirst) { w.dropFirst = false; continue; } // started in the middle of a line
      let m; try { m = JSON.parse(line); } catch { continue; }
      for (const it of lineItems(m)) { w.items.push({ seq: ++w.seq, ...it }); }
      if (m.type === 'system' && m.subtype === 'compact_boundary') w.items.push({ seq: ++w.seq, t: 'note', text: 'compacted', ts: Date.parse(m.timestamp) || 0 });
    }
    if (w.items.length > KEEP_ITEMS) w.items.splice(0, w.items.length - KEEP_ITEMS);
  });
  proc.stderr.on('data', (d) => { w.err = (w.err + d).slice(-2000); });
  proc.on('close', (code) => { if (!w.stopped) { const e = fail(w.err); w.stopped = e ? (e.extra && e.extra.auth ? 'auth' : e.extra && e.extra.network ? 'network' : 'ended') : 'ended'; w.errMsg = (e && e.message) || w.err.trim().split('\n').pop() || ('tail exited ' + code); } });
  WATCHES.set(w.id, w);
  return { id: w.id, from: start, size };
}

function poll({ id, since } = {}) {
  const w = WATCHES.get(id);
  if (!w) throw new HttpError(404, 'no such watch (stopped): ' + id);
  w.lastPoll = Date.now();
  const s = Number(since) || 0;
  const rest = w.items.filter((x) => x.seq > s);
  const items = rest.slice(0, 400); // a page, oldest first: the app asks again at once while "more"
  return { id, items, seq: items.length ? items[items.length - 1].seq : s, more: rest.length > items.length, stopped: w.stopped, error: w.stopped && w.stopped !== 'stopped' ? w.errMsg || null : null };
}

function unwatch({ id } = {}) { const w = WATCHES.get(id); if (w) stopWatch(w, 'stopped'); return { ok: true }; }

setInterval(() => { for (const w of WATCHES.values()) if (!w.stopped && Date.now() - w.lastPoll > IDLE_MS) stopWatch(w, 'idle'); }, 15000).unref?.();

// ---------------------------------------------------------------- tmux: type into the CLI on the PC
// The panes on the PC running the CLI, with their folder: the one whose folder is the session's
// (as the PC resolves it: a link in the path, the logical vs physical name) is the one to type into.
// The CLI shows as "claude", "node" (npm install) or its version number (the native install runs
// ~/.local/share/claude/versions/<version>).
const CLI_CMD = /^(claude|node|\d+\.\d+\.\d+)$/;
async function panes({ host, cwd } = {}) {
  // ssh-runs: tmux printf pwd (SERVER_COMMANDS; remote-test checks)
  const r = await Remote.sshExec(host, `command -v tmux >/dev/null 2>&1 || exit 4
${cwd ? `printf '@@R<:>%s\\n' "$(cd -- ${shq(cwd)} 2>/dev/null && pwd -P)"` : 'true'}
tmux list-panes -a -F '#{pane_id}<:>#{pane_current_command}<:>#{pane_current_path}<:>#{session_name}:#{window_index}.#{pane_index}<:>#{pane_active}' 2>/dev/null || exit 5`, 30000);
  if (r.code === 4) return { host, tmux: false, panes: [] };
  if (r.code === 5) return { host, tmux: true, server: false, panes: [] };
  // (tmux prints a tab in a format as "_": a visible separator)
  let real = '';
  const all = [];
  for (const l of r.out.split('\n').filter(Boolean)) {
    const f = l.split('<:>');
    if (f[0] === '@@R') { real = f[1] || ''; continue; }
    all.push({ id: f[0], cmd: f[1], path: f[2], name: f[3], active: f[4] === '1' });
  }
  const claude = all.filter((p) => CLI_CMD.test(p.cmd));
  const match = cwd ? claude.filter((p) => p.path === cwd || (real && p.path === real)) : [];
  // the others (a shell while a long command runs, another tool) for the app to offer a choice
  return { host, tmux: true, server: true, panes: claude, others: all.filter((p) => !CLI_CMD.test(p.cmd)).slice(0, 20), match: match.length === 1 ? match[0].id : null, matches: match.length };
}

// A session started outside tmux (a plain terminal, an IDE) cannot be typed into: it is opened
// again on the PC inside tmux with "claude --resume <id>", in its own folder, and that pane is
// typed into from then on. The app asks the user first to end the CLI in the PC's terminal (the
// same conversation open twice writes one transcript from two places). The PC keeps it: "tmux
// attach -t <name>" there shows it. (FW_PC_CLAUDE on the server: the CLI to run, for tests.)
const SESSION_ID_OK = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
async function takeOver({ host, id, cwd, stop, anyway, stopAll } = {}) {
  if (!SESSION_ID_OK.test(String(id || ''))) throw new HttpError(400, 'bad session id');
  if (!cwd || !String(cwd).startsWith('/')) throw new HttpError(400, 'cwd: an absolute path');
  const name = 'fw-' + id.slice(0, 8);
  // Run through the user's login shell (nvm, asdf and ~/.local/bin are set up there, not in a
  // plain ssh command). Before it, the CLI already running this conversation on the PC (found by
  // the id on its command line, or by its folder: then maybe another conversation, the user
  // decides) is reported, and stopped only when asked (Ctrl+C, then TERM). After it, the pane is
  // checked to be alive two seconds later: a "--resume" that fails says why instead of "ok".
  // ssh-runs: tmux claude pgrep tr readlink kill sleep cut sed tail printf pwd ls stat date (SERVER_COMMANDS; remote-test checks)
  const r = await Remote.sshExec(host, `# fw-takeover
command -v tmux >/dev/null 2>&1 || exit 4
cd -- ${shq(cwd)} 2>/dev/null || exit 3
REAL=$(pwd -P)
if tmux has-session -t ${shq(name)} 2>/dev/null; then tmux list-panes -t ${shq(name)} -F '@@P<:>#{pane_id}'; exit 10; fi
SH="\${SHELL:-/bin/sh}"
if [ -n "$FW_PC_CLAUDE" ]; then RUN="exec \\"$FW_PC_CLAUDE\\" --resume ${id}"
else "$SH" -lic 'command -v claude' </dev/null >/dev/null 2>&1 || exit 9; RUN="exec claude --resume ${id}"; fi
found=""
# only the CLI itself (its program named claude, a version number, or node running claude), not a
# tool that has the transcript open (this app's own tail of the .jsonl, less, an editor)
byid=""; byfolder=""
for p in $(pgrep -f claude 2>/dev/null); do
  [ -r /proc/$p/cmdline ] || continue
  c=$(tr '\\0' ' ' < /proc/$p/cmdline)
  case "$c" in *fw-takeover*) continue;; esac
  a0=$(tr '\\0' '\\n' < /proc/$p/cmdline | sed -n 1p); a0=\${a0##*/}
  a1=$(tr '\\0' '\\n' < /proc/$p/cmdline | sed -n 2p)
  # decided by the program alone (a real CLI may have a .jsonl among its arguments; a tail of one is "tail")
  case "$a0" in claude|[0-9]*.[0-9]*.[0-9]*) ;; node|nodejs) case "$a1" in *claude*) ;; *) continue;; esac;; *) continue;; esac
  w=$(readlink /proc/$p/cwd 2>/dev/null)
  case "$c" in *${id}*) why=id; byid="$byid $p";; *) [ "$w" = "$REAL" ] || continue; why=folder; byfolder="$byfolder $p";; esac
  printf '@@R<:>%s<:>%s<:>%s\\n' "$p" "$why" "$c" | cut -c1-240
done
# A CLI started as plain "claude", "claude -c" or picked with /resume has no id on its command line:
# one alone in the folder, with this conversation the folder's latest transcript, is likely this one
# (said as "likely"; the user decides, it is never ended without being asked)
nf=$(set -- $byfolder; echo $#)
JF=$(ls ${claudeDirSh()}/projects/*/${id}.jsonl 2>/dev/null | head -n 1)
# how long ago this conversation's transcript last changed (seconds, by the PC's own clock):
# a few seconds means the Claude there is still at work, and ending it cuts that turn
if [ -n "$byid$byfolder" ] && [ -n "$JF" ]; then m=$(stat -c %Y "$JF" 2>/dev/null || stat -f %m "$JF" 2>/dev/null); n=$(date +%s); [ -n "$m" ] && printf '@@A<:>%s\\n' "$((n - m))"; fi
if [ -z "$byid" ] && [ "$nf" = 1 ]; then
  [ -n "$JF" ] && [ "$(ls -t "\${JF%/*}"/*.jsonl 2>/dev/null | head -n 1)" = "$JF" ] && printf '@@L<:>1\\n'
fi
# reported first; on "stop" only those running this very conversation are ended (Ctrl+C, then TERM);
# one in the same folder may be another conversation: ended only when the user picked it ("stopAll"),
# or left running ("anyway")
if [ -n "$byid$byfolder" ] && [ "${stop || anyway || stopAll ? '1' : '0'}" != 1 ]; then exit 12; fi
ends=""; [ "${stop || stopAll ? '1' : '0'}" = 1 ] && ends="$byid"; [ "${stopAll ? '1' : '0'}" = 1 ] && ends="$ends $byfolder"
if [ -n "$(echo $ends)" ]; then
  kill -INT $ends 2>/dev/null; sleep 1; kill -INT $ends 2>/dev/null
  for i in 1 2 3 4 5; do alive=""; for p in $ends; do kill -0 $p 2>/dev/null && alive="$alive $p"; done; [ -z "$alive" ] && break; sleep 1; done
  [ -n "$alive" ] && kill -TERM $alive 2>/dev/null && sleep 1
fi
tmux new-session -d -s ${shq(name)} -c ${shq(cwd)} || exit 5
tmux set-option -t ${shq(name)} remain-on-exit on >/dev/null
tmux respawn-pane -k -t ${shq(name)} "\\"$SH\\" -lic '$RUN'" || exit 5
# alive two and four seconds later (a long conversation can take a moment to fail)
dead=""; for t in 2 2; do sleep $t; [ "$(tmux display -p -t ${shq(name)} '#{pane_dead}')" = 1 ] && { dead=1; break; }; done
if [ -n "$dead" ]; then tmux capture-pane -p -S -60 -t ${shq(name)} | grep -v '^ *$' | grep -v '^Pane is dead' | tail -n 8 | sed 's/^/@@D<:>/'; tmux kill-session -t ${shq(name)}; exit 11; fi
tmux set-option -t ${shq(name)} remain-on-exit off >/dev/null
tmux list-panes -t ${shq(name)} -F '@@P<:>#{pane_id}'`, 60000);
  const lines = (r.out || '').split('\n');
  const pane = (lines.find((l) => l.startsWith('@@P<:>')) || '').slice(6) || null;
  if (r.code === 4) throw new HttpError(409, 'no tmux on the PC', { noTmux: true });
  if (r.code === 9) throw new HttpError(409, 'the claude command was not found on the PC (also not in a login shell)', { noCli: true });
  if (r.code === 3) throw new HttpError(404, 'the session folder is not on the PC: ' + cwd);
  if (r.code === 10) throw new HttpError(409, 'a tmux session ' + name + ' is there already', { exists: true, name, pane });
  if (r.code === 12) {
    const running = lines.filter((l) => l.startsWith('@@R<:>')).map((l) => { const f = l.split('<:>'); return { pid: Number(f[1]), why: f[2], cmd: f[3] }; });
    throw new HttpError(409, 'the CLI is running on the PC: ' + running.map((x) => x.pid).join(', '), { running, likely: lines.includes('@@L<:>1'), lastChangeSec: (() => { const l = lines.find((x) => x.startsWith('@@A<:>')); const v = l ? Number(l.slice(6)) : NaN; return Number.isFinite(v) && v >= 0 ? v : null; })() });
  }
  if (r.code === 11) throw new HttpError(502, 'Claude did not stay up in tmux on the PC', { dead: true, output: lines.filter((l) => l.startsWith('@@D<:>')).map((l) => l.slice(6)).join('\n') });
  if (r.code !== 0) throw new HttpError(502, 'tmux could not start it: ' + (r.err || r.out).slice(0, 300));
  return { ok: true, name, pane };
}

// ---------------------------------------------------------------- connection check
// What the PC needs for the session view and a takeover, in one ssh login (이 대리 2026-12-19):
// it answers at all (time), its system (a Windows shell cannot run this: "sh" is not there),
// the claude command in a plain ssh command and in the login shell (nvm, asdf, ~/.local/bin are
// set up there; a takeover starts it that way), its version, tmux (and a server running), and
// the CLI's transcripts folder. The page turns these into lines with what to do.
// The login shell runs the PC's rc files (.bashrc, .zshrc, config.fish), as a takeover does; the
// part it runs has no "$(…)", which fish before 3.4 does not read (이 대리 0.74.2).
const LOGIN_PROBE = "printf '@@CL<:>'; command -v claude; printf '\\n@@CV<:>'; claude --version 2>/dev/null | head -n 1; printf '\\n'";
async function check({ host, dir } = {}) {
  const D = claudeDirSh(dir);
  const inner = LOGIN_PROBE;
  const t0 = Date.now();
  let r;
  try {
    // ssh-runs: uname printf claude tmux head grep (SERVER_COMMANDS; remote-test checks)
    r = await Remote.sshExec(host, `printf '@@OS<:>%s\\n' "$(uname -s 2>/dev/null)"
printf '@@SH<:>%s\\n' "\${SHELL:-}"
printf '@@CP<:>%s\\n' "$(command -v claude 2>/dev/null)"
if [ -n "$FW_PC_CLAUDE" ]; then printf '@@CL<:>%s\\n@@CV<:>test\\n' "$FW_PC_CLAUDE"
else "\${SHELL:-/bin/sh}" -lic ${shq(inner)} </dev/null 2>/dev/null | grep '^@@C'; fi
command -v tmux >/dev/null 2>&1 && printf '@@TM<:>%s\\n' "$(tmux -V 2>/dev/null)"
tmux list-sessions >/dev/null 2>&1 && printf '@@TS<:>1\\n'
if [ -d ${D}/projects ]; then set -- ${D}/projects/*/*.jsonl; n=$#; [ -e "$1" ] || n=0; printf '@@CD<:>%s<:>%s\\n' ${D} "$n"; else printf '@@CD<:>%s<:>-\\n' ${D}; fi
true`, 60000);
  } catch (e) {
    if (e.status === 502 && /not recognized|CommandNotFound|is not recognized/i.test(e.message)) return { host, ms: Date.now() - t0, windows: true };
    throw e;
  }
  const ms = Date.now() - t0;
  const text = `${r.out || ''}\n${r.err || ''}`;
  if (/not recognized as|CommandNotFoundException|'sh' is not/i.test(text) && !/@@OS<:>/.test(text)) return { host, ms, windows: true };
  const v = {};
  for (const l of String(r.out || '').split('\n')) { const m = /^@@(\w\w)<:>(.*)$/.exec(l); if (m && !(m[1] in v)) v[m[1]] = m[2].trim(); }
  const [cdir, cn] = (v.CD || '').split('<:>');
  return {
    host, ms, windows: /MINGW|MSYS|CYGWIN|Windows/i.test(v.OS || ''), os: v.OS || null, shell: v.SH || null,
    claude: { plain: v.CP || null, login: v.CL || null, version: v.CV || null },
    tmux: { version: v.TM || null, server: v.TS === '1' },
    transcripts: { dir: cdir || null, count: cn === '-' || cn == null ? null : Number(cn) },
  };
}

function paneOk(pane) { if (!PANE_OK.test(String(pane || ''))) throw new HttpError(400, 'bad tmux pane: ' + pane); }

// The pane's visible screen, and whether the CLI is asking something there (a menu: approvals,
// questions), with a fingerprint of that menu so a key is only sent to the menu the user saw.
// The fingerprint covers the whole question block, the command or diff shown above the choices
// included (two commands with the same choices are two different questions), from the box's top
// border to the last line; spinner and timer lines are left out.
const BORDER = /^\s*[╭┌╰└]?[─━╌═]{8,}/; // a plain rule or a box's corner first (CLI versions differ)
// only the CLI's own spinner/timer lines (a glyph of its spinner first, or "esc to interrupt"; its
// "·" and "*" frames only in the spinner's shape "* Word…" or "* Word… (12s"): a command line
// inside the box, or a "* item" of a plan, stays in the fingerprint
const NOISE = /^\s*[✻✶✳✢✽]\s|^\s*[·*]\s+\S+…\s*(\(|$)|esc to interrupt/i;
function readMenu(visible) {
  const lines = visible.split('\n').map((l) => l.replace(/\s+$/, '')).filter((l) => l.trim());
  const last = lines.slice(-15);
  const waiting = new RegExp(WAITING_RE, 'm').test(last.join('\n'));
  if (!waiting) return { waiting, menu: null };
  // the question: the menu with the pointer (❯ N.) nearest the bottom, then up to its "Do you
  // want …" line if there is one just above (not a numbered list in Claude's answer further up)
  let q = -1;
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 40); i--) if (/^\s*❯\s*\d+\.\s/.test(lines[i])) { q = i; break; }
  if (q >= 0) { for (let i = q; i >= Math.max(0, q - 12); i--) { if (/Do you want/.test(lines[i])) { q = i; break; } if (BORDER.test(lines[i])) break; } }
  else for (let i = lines.length - 1; i >= Math.max(0, lines.length - 40); i--) if (/Do you want/.test(lines[i])) { q = i; break; }
  let top = Math.max(0, q - 30);
  for (let i = q - 1; i >= Math.max(0, q - 30); i--) if (BORDER.test(lines[i])) { top = i; break; }
  const block = lines.slice(top < 0 ? 0 : top).filter((l) => !NOISE.test(l)).map((l) => l.trim()).join('\n');
  return { waiting, menu: crypto.createHash('sha1').update(block).digest('hex').slice(0, 12) };
}
async function visible(host, pane) {
  // ssh-runs: tmux (SERVER_COMMANDS; remote-test checks)
  const r = await Remote.sshExec(host, `tmux capture-pane -p -t ${shq(pane)}`, 30000);
  if (r.code) throw new HttpError(409, 'tmux could not show the pane: ' + (r.err || '').trim(), { tmux: true });
  return r.out;
}

// Text for the CLI's prompt, pasted (bracketed paste: several lines stay one message, no Escape
// that could stop a turn), then Enter. Refused while the CLI is asking something: the Enter would
// answer it.
async function type({ host, pane, text, enter = true } = {}) {
  paneOk(pane);
  const t = String(text || '');
  if (!t.trim() || t.length > 20000 || /[\0]/.test(t)) throw new HttpError(400, 'nothing to send, or too long');
  const P = shq(pane);
  const script = `tmux capture-pane -p -t ${P} | grep -v '^ *$' | tail -n 15 | grep -qE ${shq(WAITING_RE)} && exit 6
printf '%s' ${shq(t)} | tmux load-buffer -b fwpc - && tmux paste-buffer -p -d -b fwpc -t ${P} || exit 7
${enter ? `sleep 0.3
${t.includes('Esc to cancel') ? '' : `tmux capture-pane -p -t ${P} | grep -v '^ *$' | tail -n 15 | grep -q 'Esc to cancel' && exit 8`}
tmux send-keys -t ${P} Enter` : 'true'}`;
  // (a question that came up in those 0.3 s: no Enter, it would answer it. Only the menu's own
  // "Esc to cancel" line counts here: the pasted text is on the screen too and may look like a choice.)
  // ssh-runs: tmux grep tail printf sleep (SERVER_COMMANDS; remote-test checks)
  const r = await Remote.sshExec(host, script, 30000);
  if (r.code === 6) throw new HttpError(409, 'Claude on the PC is waiting for an answer: answer it on the PC screen first', { waiting: true });
  if (r.code === 8) throw new HttpError(409, 'the text went in, but Claude asked something meanwhile: Enter not sent', { waiting: true, typedNoEnter: true });
  if (r.code) throw new HttpError(409, 'tmux did not take it: ' + (r.err || '').trim(), { tmux: true });
  return { ok: true };
}

// One key for the CLI's own prompts and menus. A number picks a choice and decides (this CLI
// decides on Enter, so "1E" sends both). Keys that answer (numbers, Enter, y, n) go only to the
// menu the user saw: the app sends that menu's fingerprint and the screen is read again first.
const KEYS = { Enter: 'Enter', Escape: 'Escape', Up: 'Up', Down: 'Down', Tab: 'Tab', BTab: 'BTab', '1E': '1 Enter', '2E': '2 Enter', '3E': '3 Enter', '4E': '4 Enter', y: 'y', n: 'n', CtrlC: 'C-c' };
const ANSWERS = new Set(['1E', '2E', '3E', '4E', 'Enter', 'y', 'n']);
async function key({ host, pane, key: k, menu } = {}) {
  paneOk(pane);
  if (!KEYS[k]) throw new HttpError(400, 'not an allowed key: ' + k);
  if (ANSWERS.has(k)) {
    const now = readMenu(await visible(host, pane));
    // a number with no menu would become a message "1"; a changed menu is one the user did not see
    if (k !== 'Enter' && !now.waiting) throw new HttpError(409, 'no question on the PC screen now', { noMenu: true });
    if (now.waiting && now.menu !== menu) throw new HttpError(409, 'the question on the PC screen has changed: look at it again', { stale: true });
  }
  // ssh-runs: tmux (SERVER_COMMANDS; remote-test checks)
  const r = await Remote.sshExec(host, `tmux send-keys -t ${shq(pane)} ${KEYS[k]}`, 30000);
  if (r.code) throw new HttpError(409, 'tmux did not take it: ' + (r.err || '').trim(), { tmux: true });
  return { ok: true };
}

// What the pane shows (with some lines above it), whether it asks something, and that menu's fingerprint.
async function screen({ host, pane, lines = 40 } = {}) {
  paneOk(pane);
  const n = Math.min(200, Math.max(5, Number(lines) || 40));
  // ssh-runs: tmux printf (SERVER_COMMANDS; remote-test checks)
  const r = await Remote.sshExec(host, `tmux capture-pane -p -J -t ${shq(pane)} -S -${n}; printf '\\n@@V\\n'; tmux capture-pane -p -t ${shq(pane)}`, 30000);
  if (r.code) throw new HttpError(409, 'tmux could not show the pane: ' + (r.err || '').trim(), { tmux: true });
  const i = r.out.lastIndexOf('\n@@V\n');
  const text = (i >= 0 ? r.out.slice(0, i) : r.out).replace(/\s+$/, '');
  return { text, ...readMenu(i >= 0 ? r.out.slice(i + 5) : r.out) };
}

module.exports = { sessions, watch, poll, unwatch, panes, type, key, screen, takeOver, check, KEYS, _LOGIN_PROBE: LOGIN_PROBE, _watches: WATCHES, _readMenu: readMenu };
