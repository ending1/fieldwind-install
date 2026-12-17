// pocket-bridge: Build and run commands by hand (mvn, ant, gradle, npm, make ...): the app
// starts one, reads its output by line number and can stop it. The app turns "File:line"
// in the output into links to the editor. Commands come from the person (or the suggestions
// below), not from Claude.
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { CONFIG, HttpError, inRoots, safePath } = require('./core');

const MAX_LINES = 20000; // kept per job (older lines are dropped)
const MAX_JOBS = 4;
const KEEP_MS = 30 * 60 * 1000; // finished jobs are forgotten after this
const jobs = new Map();

// Suggestions from the project markers at or above dir (nearest first).
function suggest(dir) {
  const out = []; const seen = new Set();
  const add = (label, cmd, cwd) => { const k = cmd + '@' + cwd; if (!seen.has(k)) { seen.add(k); out.push({ label, cmd, cwd }); } };
  let d = dir;
  for (let i = 0; i < 8 && inRoots(d); i++) {
    const has = (f) => fs.existsSync(path.join(d, f));
    if (has('pom.xml')) { add('Maven 빌드', 'mvn -q -o -DskipTests package', d); add('Maven 컴파일', 'mvn -q -o compile', d); add('Maven 테스트', 'mvn -o test', d); }
    if (has('build.xml')) add('Ant 빌드', 'ant', d);
    if (has('gradlew')) add('Gradle 빌드', './gradlew build -x test --offline', d);
    else if (has('build.gradle') || has('build.gradle.kts')) add('Gradle 빌드', 'gradle build -x test --offline', d);
    if (has('package.json')) {
      let scripts = {};
      try { scripts = JSON.parse(fs.readFileSync(path.join(d, 'package.json'), 'utf8')).scripts || {}; } catch { /* broken json */ }
      for (const s of ['build', 'test', 'lint', 'start'].filter((x) => scripts[x])) add('npm ' + s, 'npm run ' + s, d);
    }
    if (has('Makefile')) add('make', 'make', d);
    if (has('pyproject.toml') || has('setup.py')) add('Python 테스트', 'python3 -m pytest -q', d);
    if (out.length) break; // the nearest project wins
    const up = path.dirname(d); if (up === d) break; d = up;
  }
  return out;
}

function gc() {
  const now = Date.now();
  for (const [id, j] of jobs) if (j.done && now - j.ended > KEEP_MS) jobs.delete(id);
}

async function start({ cwd, cmd } = {}) {
  if (typeof cmd !== 'string' || !cmd.trim() || cmd.length > 2000 || /\0/.test(cmd)) throw new HttpError(400, 'a command is required');
  const dir = await safePath(cwd || CONFIG.defaultCwd);
  if (!fs.statSync(dir).isDirectory()) throw new HttpError(400, 'not a folder');
  gc();
  if ([...jobs.values()].filter((j) => !j.done).length >= MAX_JOBS) throw new HttpError(429, 'too many builds running');
  const id = crypto.randomBytes(6).toString('hex');
  const env = { ...process.env, TERM: 'dumb', MAVEN_OPTS: process.env.MAVEN_OPTS || '-Djansi.passthrough=false', NO_COLOR: '1' };
  for (const k of ['POCKET_PORT', 'POCKET_STATE_DIR']) delete env[k];
  const proc = spawn('bash', ['-lc', cmd], { cwd: dir, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const job = { id, cmd, cwd: dir, lines: [], first: 0, rest: '', started: Date.now(), ended: 0, done: false, code: null, proc };
  const take = (d) => {
    const text = job.rest + d.toString('utf8').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ''); // no colour codes
    const parts = text.split(/\r?\n/);
    job.rest = parts.pop();
    for (const ln of parts) job.lines.push(ln.replace(/\r/g, ''));
    if (job.lines.length > MAX_LINES) { const cut = job.lines.length - MAX_LINES; job.lines.splice(0, cut); job.first += cut; }
  };
  proc.stdout.on('data', take); proc.stderr.on('data', take);
  proc.on('error', (e) => { job.lines.push('! ' + e.message); });
  proc.on('close', (code, sig) => {
    if (job.rest) { job.lines.push(job.rest); job.rest = ''; }
    job.done = true; job.code = code == null ? (sig ? -1 : 0) : code; job.ended = Date.now(); job.proc = null;
  });
  jobs.set(id, job);
  return { id, cmd, cwd: dir };
}

function read(id, since) {
  const j = jobs.get(id);
  if (!j) throw new HttpError(404, 'no such build (the bridge was restarted?)');
  const from = Math.max(Number(since) || 0, j.first);
  return { id, cmd: j.cmd, cwd: j.cwd, from, next: j.first + j.lines.length, lines: j.lines.slice(from - j.first),
    done: j.done, code: j.code, ms: (j.ended || Date.now()) - j.started };
}

function stop(id) {
  const j = jobs.get(id);
  if (!j) throw new HttpError(404, 'no such build');
  if (!j.done && j.proc) { try { process.kill(-j.proc.pid, 'SIGTERM'); } catch { try { j.proc.kill('SIGTERM'); } catch { /* gone */ } } }
  return { id, stopping: !j.done };
}

module.exports = { suggest, start, read, stop };
