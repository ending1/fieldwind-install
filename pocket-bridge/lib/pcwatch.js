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
const WAITING_RE = 'Esc to cancel|^ *❯ [0-9]+\\.';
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
  const sz = await Remote.sshExec(host, `stat -c %s ${shq(file)} 2>/dev/null || stat -f %z ${shq(file)}`, 30000);
  const size = Number(String(sz.out).trim());
  if (sz.code || !Number.isFinite(size)) throw new HttpError(404, 'no such transcript on the PC: ' + file);
  const start = Math.max(0, size - TAIL_START);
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
  return { id, items: w.items.filter((x) => x.seq > s).slice(0, 400), seq: w.seq, stopped: w.stopped, error: w.stopped && w.stopped !== 'stopped' ? w.errMsg || null : null };
}

function unwatch({ id } = {}) { const w = WATCHES.get(id); if (w) stopWatch(w, 'stopped'); return { ok: true }; }

setInterval(() => { for (const w of WATCHES.values()) if (!w.stopped && Date.now() - w.lastPoll > IDLE_MS) stopWatch(w, 'idle'); }, 15000).unref?.();

// ---------------------------------------------------------------- tmux: type into the CLI on the PC
// The panes on the PC running the CLI (claude, or node running it), with their folder: the one
// whose folder is the session's is the one to type into.
async function panes({ host, cwd } = {}) {
  const r = await Remote.sshExec(host, `command -v tmux >/dev/null 2>&1 || exit 4
tmux list-panes -a -F '#{pane_id}<:>#{pane_current_command}<:>#{pane_current_path}<:>#{session_name}:#{window_index}.#{pane_index}<:>#{pane_active}' 2>/dev/null || exit 5`, 30000);
  if (r.code === 4) return { host, tmux: false, panes: [] };
  if (r.code === 5) return { host, tmux: true, server: false, panes: [] };
  // (tmux prints a tab in a format as "_": a visible separator)
  const all = r.out.split('\n').filter(Boolean).map((l) => { const [id, cmd, path, name, active] = l.split('<:>'); return { id, cmd, path, name, active: active === '1' }; });
  const claude = all.filter((p) => /^(claude|node)$/.test(p.cmd));
  const match = cwd ? claude.filter((p) => p.path === cwd) : [];
  return { host, tmux: true, server: true, panes: claude, match: match.length === 1 ? match[0].id : null, matches: match.length };
}

function paneOk(pane) { if (!PANE_OK.test(String(pane || ''))) throw new HttpError(400, 'bad tmux pane: ' + pane); }

// Text typed into the CLI's prompt, then Enter (a separate send-keys, so it is not pasted with it).
async function type({ host, pane, text, enter = true } = {}) {
  paneOk(pane);
  const t = String(text || '');
  if (!t.trim() || t.length > 20000 || /[\0]/.test(t)) throw new HttpError(400, 'nothing to send, or too long');
  // newlines go in as Escape+Enter, the CLI's own "new line" (a bare Enter would send early)
  const parts = t.split('\n');
  // The CLI is asking something (an approval menu): typing now could answer it (the Enter would
  // pick the highlighted choice). Refused: answer on the PC screen first.
  // (the visible screen only: an answered menu can still be in the scrollback)
  let script = `tmux capture-pane -p -t ${shq(pane)} | grep -v '^ *$' | tail -n 15 | grep -qE ${shq(WAITING_RE)} && exit 6; `; // (blank lines below the text dropped first)
  parts.forEach((p, i) => {
    if (p) script += `tmux send-keys -t ${shq(pane)} -l -- ${shq(p)} && `;
    if (i < parts.length - 1) script += `tmux send-keys -t ${shq(pane)} Escape Enter && `;
  });
  script += enter ? `tmux send-keys -t ${shq(pane)} Enter` : 'true';
  const r = await Remote.sshExec(host, script, 30000);
  if (r.code === 6) throw new HttpError(409, 'Claude on the PC is waiting for an answer: answer it on the PC screen first', { waiting: true });
  if (r.code) throw new HttpError(409, 'tmux did not take it: ' + (r.err || '').trim(), { tmux: true });
  return { ok: true };
}

// One key for the CLI's own prompts and menus.
// A number picks a choice in the CLI's menus; this CLI decides on Enter, so "1⏎" sends both (in a
// version that decides on the number alone, the Enter after it lands on an empty prompt: nothing).
const KEYS = { Enter: 'Enter', Escape: 'Escape', Up: 'Up', Down: 'Down', Tab: 'Tab', BTab: 'BTab', 1: '1', 2: '2', 3: '3', 4: '4', '1E': '1 Enter', '2E': '2 Enter', '3E': '3 Enter', '4E': '4 Enter', y: 'y', n: 'n', CtrlC: 'C-c' };
async function key({ host, pane, key: k } = {}) {
  paneOk(pane);
  if (!KEYS[k]) throw new HttpError(400, 'not an allowed key: ' + k);
  const r = await Remote.sshExec(host, `tmux send-keys -t ${shq(pane)} ${KEYS[k]}`, 30000);
  if (r.code) throw new HttpError(409, 'tmux did not take it: ' + (r.err || '').trim(), { tmux: true });
  return { ok: true };
}

// What the pane shows now (the CLI's prompt, a question it asks), plain text.
async function screen({ host, pane, lines = 40 } = {}) {
  paneOk(pane);
  const n = Math.min(200, Math.max(5, Number(lines) || 40));
  const r = await Remote.sshExec(host, `tmux capture-pane -p -J -t ${shq(pane)} -S -${n}`, 30000);
  if (r.code) throw new HttpError(409, 'tmux could not show the pane: ' + (r.err || '').trim(), { tmux: true });
  return { text: r.out.replace(/\s+$/, '') };
}

module.exports = { sessions, watch, poll, unwatch, panes, type, key, screen, KEYS, _watches: WATCHES };
