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
const Legacy = require('./legacy');

const UTF8 = new TextDecoder('utf-8', { fatal: true });
// One output line: UTF-8, else CP949 (javac printing EUC-KR sources, old Korean tools).
function lineText(buf) { try { return UTF8.decode(buf); } catch { try { return Legacy.decodeEucKr(buf, true); } catch { return buf.toString('utf8'); } } }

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
    // No -q: a phone build takes minutes and a silent screen looks stuck. -o only as a second choice:
    // the first build needs the network to fill the local repository.
    if (has('pom.xml')) { add('Maven 빌드', 'mvn -DskipTests package', d); add('Maven 컴파일', 'mvn compile', d); add('Maven 빌드 (오프라인)', 'mvn -o -DskipTests package', d); add('Maven 테스트', 'mvn test', d); }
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

async function start({ cwd, cmd, jdk } = {}) {
  if (typeof cmd !== 'string' || !cmd.trim() || cmd.length > 2000 || /\0/.test(cmd)) throw new HttpError(400, 'a command is required');
  const dir = await safePath(cwd || CONFIG.defaultCwd);
  if (!fs.statSync(dir).isDirectory()) throw new HttpError(400, 'not a folder');
  gc();
  if ([...jobs.values()].filter((j) => !j.done).length >= MAX_JOBS) throw new HttpError(429, 'too many builds running');
  const id = crypto.randomBytes(6).toString('hex');
  const env = { ...process.env, TERM: 'dumb', MAVEN_OPTS: process.env.MAVEN_OPTS || '-Djansi.passthrough=false', NO_COLOR: '1' };
  for (const k of ['POCKET_PORT', 'POCKET_STATE_DIR']) delete env[k];
  if (jdk) { // a JDK from the list (JDK 8 for old projects): JAVA_HOME and its bin first on PATH
    const J = require('./debug-java');
    const hit = J.listJdks().find((j) => j.java === jdk);
    if (!hit) throw new HttpError(400, 'unknown JDK: ' + jdk);
    const home = path.dirname(path.dirname(hit.java));
    env.JAVA_HOME = home; env.PATH = path.join(home, 'bin') + ':' + (env.PATH || '');
  }
  const proc = spawn('bash', ['-lc', cmd], { cwd: dir, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const job = { id, cmd, cwd: dir, jdk: jdk || null, lines: [], first: 0, rest: Buffer.alloc(0), started: Date.now(), ended: 0, done: false, code: null, proc };
  const clean = (s) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r/g, ''); // no colour codes
  // Bytes are split into lines first, then decoded: a Hangul character cut between two chunks stays whole.
  const take = (d) => {
    let buf = job.rest.length ? Buffer.concat([job.rest, d]) : d;
    let s = 0;
    for (let i = buf.indexOf(0x0a); i >= 0; i = buf.indexOf(0x0a, s)) { job.lines.push(clean(lineText(buf.subarray(s, i)))); s = i + 1; }
    job.rest = Buffer.from(buf.subarray(s));
    if (job.rest.length > 64 * 1024) { job.lines.push(clean(lineText(job.rest))); job.rest = Buffer.alloc(0); } // a line without end
    if (job.lines.length > MAX_LINES) { const cut = job.lines.length - MAX_LINES; job.lines.splice(0, cut); job.first += cut; }
  };
  proc.stdout.on('data', take); proc.stderr.on('data', take);
  proc.on('error', (e) => { job.lines.push('! ' + e.message); });
  proc.on('close', (code, sig) => {
    if (job.rest.length) { job.lines.push(clean(lineText(job.rest))); job.rest = Buffer.alloc(0); }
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

function jdks() {
  try { const J = require('./debug-java'); const list = J.listJdks(); const def = J.defaultJdk(list); return { jdks: list.map((j) => ({ version: j.version, java: j.java })), default: def ? def.java : null }; }
  catch { return { jdks: [], default: null }; }
}

module.exports = { suggest, start, read, stop, jdks };
