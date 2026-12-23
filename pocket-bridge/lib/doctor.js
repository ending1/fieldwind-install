// pocket-bridge: The health check (상태 점검) shown in the app.
'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const {
  BRIDGE_IS_ROOT, CLAUDE_USER, CONFIG, NATIVE, ROOTS
} = require('./core');
const Native = require('./native');
const Account = require('./account');
const Lsp = require('./lsp');
const Debug = require('./debug');
const Models = require('./models');
const Server = require('../server');
const Update = require('./update');
const { tr, lang } = require('./i18n');

// ---------------------------------------------------------------- doctor (상태 점검)
// One look at everything that tends to break on site: network, clock, Claude login,
// plan limits, disk, memory, sessions, version. Each check: ok | warn | fail | info,
// plus an optional fix the app offers as a button.

const STARTED_AT = Date.now();

function timed(p, ms, what) {
  let t;
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(what + ' timed out')), ms); })]).finally(() => clearTimeout(t));
}

async function netCheck() {
  const t0 = Date.now();
  try {
    const r = await fetch('https://api.anthropic.com/', { method: 'HEAD', signal: AbortSignal.timeout(10000) });
    return { ok: true, ms: Date.now() - t0, date: r.headers.get('date') };
  } catch (e) {
    return { ok: false, code: (e.cause && e.cause.code) || e.name, message: (e.cause && e.cause.message) || e.message };
  }
}

function onPath(cmd) {
  for (const d of (process.env.PATH || '').split(':')) {
    if (!d) continue;
    try { fs.accessSync(path.join(d, cmd), fs.constants.X_OK); return true; } catch { /* next */ }
  }
  return false;
}

function memAvailable() {
  try {
    const m = /MemAvailable:\s+(\d+)\s*kB/.exec(fs.readFileSync('/proc/meminfo', 'utf8'));
    return m ? Number(m[1]) * 1024 : null;
  } catch { return null; }
}

// Android version from the system properties (null in proot or off Android).
function getprop(name) {
  try { return require('child_process').execFileSync('/system/bin/getprop', [name], { timeout: 3000, encoding: 'utf8' }).trim(); } catch { return ''; }
}
const androidSdk = () => Number(getprop('ro.build.version.sdk')) || 0;
const androidRelease = () => getprop('ro.build.version.release');

const fmtBytes = (n) => (n >= 1073741824 ? (n / 1073741824).toFixed(1) + ' GB' : Math.round(n / 1048576) + ' MB');
function fmtDuration(ms) {
  const m = Math.floor(ms / 60000);
  return m < 60 ? tr('{m}분', { m }) : m < 1440 ? tr('{h}시간 {m}분', { h: Math.floor(m / 60), m: m % 60 }) : tr('{d}일 {h}시간', { d: Math.floor(m / 1440), h: Math.floor((m % 1440) / 60) });
}

async function doctor() {
  const checks = [];
  const add = (id, label, status, detail, fix) => checks.push({ id, label: tr(label), status, detail: detail || '', fix: fix || null });
  const [net, auth, upd, usage] = await Promise.allSettled([
    netCheck(),
    timed(Account.authStatus(true), 35000, 'claude auth status'),
    timed(Update.updateCheck(), 15000, 'update check'),
    timed(Models.readUsage(), 15000, 'usage'),
  ]);

  add('bridge', '브리지', 'ok', `${Server.VERSION} · ${tr('켜진 지 {t}', { t: fmtDuration(Date.now() - STARTED_AT) })} · Node ${process.version}`);

  const n = net.value;
  if (n && n.ok) add('net', '인터넷 (Claude 서버)', n.ms > 3000 ? 'warn' : 'ok', n.ms > 3000 ? tr('응답이 느립니다 ({ms} ms)', { ms: n.ms }) : tr('응답 {ms} ms', { ms: n.ms }));
  else {
    const c = String((n && n.code) || '');
    const why = /ENOTFOUND|EAI_AGAIN/.test(c) ? tr('주소를 찾지 못했습니다. 와이파이·모바일 데이터·VPN을 확인하세요.')
      : /ETIMEDOUT|Timeout|ABORT/i.test(c) ? tr('응답이 없습니다. 망이 막혀 있거나 매우 느립니다.')
        : /CERT|SSL|TLS/i.test(c) ? tr('보안 연결에 실패했습니다. 휴대폰 시계나 회사 프록시를 확인하세요.')
          : tr('연결하지 못했습니다.');
    add('net', '인터넷 (Claude 서버)', 'fail', `${why} (${c || (n && n.message) || 'error'})`);
  }

  if (n && n.ok && n.date) {
    const skew = Math.round((Date.now() - Date.parse(n.date)) / 1000);
    if (Number.isFinite(skew) && Math.abs(skew) > 300) add('clock', '휴대폰 시계', 'warn', tr(skew > 0 ? '서버보다 {m}분 빠릅니다. 로그인과 연결이 실패할 수 있습니다. 설정 > 날짜 및 시간에서 자동 설정을 켜세요.' : '서버보다 {m}분 느립니다. 로그인과 연결이 실패할 수 있습니다. 설정 > 날짜 및 시간에서 자동 설정을 켜세요.', { m: Math.round(Math.abs(skew) / 60) }));
    else add('clock', '휴대폰 시계', 'ok', tr('서버 시간과 맞습니다'));
  }

  const cliNew = upd.value && upd.value.claude && upd.value.claude.newer ? upd.value.claude : null;
  if (Server.CLAUDE_VERSION) add('cli', 'Claude Code', cliNew ? 'warn' : 'ok', Server.CLAUDE_VERSION + (cliNew ? ' · ' + tr('새 버전 {v} 있음', { v: cliNew.latest }) : ''), cliNew ? 'update' : null);
  else add('cli', 'Claude Code', 'fail', tr('claude 명령을 실행하지 못했습니다. 설치 명령을 다시 실행하세요.'));
  if (NATIVE) {
    const n = Native.runtimeStatus();
    const miss = [!n.glibc && 'glibc', !n.launcher && tr('실행기'), !n.termuxExec && 'termux-exec', !n.payload && tr('Claude 실행 파일')].filter(Boolean);
    if (miss.length) add('native', '실행 방식', 'fail', tr('기본 모드(Termux)인데 {what}이(가) 없습니다. 설치 명령을 다시 실행하세요.', { what: miss.join(', ') }));
    else add('native', '실행 방식', 'ok', tr('기본 모드 (Termux, proot 없음)') + ` · Claude ${n.current}`);
    // The claude wrapper tests Claude again after Termux or the launcher changed (lib/claude.sh).
    const c = n.check;
    if (c && c.result === 'fail') add('native-check', 'Claude 시작 점검', 'fail', `${c.at}: ` + tr('Termux가 바뀐 뒤 Claude {v}가 시작하지 않습니다. 쓸 수 있는 이전 버전도 없습니다. 설치 명령을 다시 실행하세요.', { v: c.version }));
    else if (c && c.result === 'fallback') add('native-check', 'Claude 시작 점검', 'warn', `${c.at}: ` + tr('Termux가 바뀐 뒤 Claude {v}가 시작하지 않아 {now}로 바꿨습니다. 설치 명령을 다시 실행하면 정해진 버전으로 돌아갑니다.', { v: c.version, now: c.now }));
    else if (c) add('native-check', 'Claude 시작 점검', 'ok', `${c.at} ` + tr('확인 (Termux·실행기가 바뀌면 다음 실행 때 다시 확인합니다)'));
  } else add('native', '실행 방식', 'info', tr('Ubuntu 모드 (proot, 선택 설치)'));
  if (CLAUDE_USER) add('runas', 'Claude 실행 계정', 'ok', tr('새 세션 기본: {who} · 권한 모드 시트에서 세션마다 고를 수 있습니다', { who: CONFIG.runAs === 'root' ? 'root' : tr('일반 사용자') + ' ' + CLAUDE_USER.name + ' (uid ' + CLAUDE_USER.uid + ')' }));
  else if (BRIDGE_IS_ROOT) add('runas', 'Claude 실행 계정', 'warn', tr('root로 실행됩니다 (uid 1000 계정이 없거나 proot가 아님). 모든 권한 허용 모드는 쓸 수 없습니다.'));

  const a = auth.value;
  if (a && a.loggedIn === true) add('auth', 'Claude 로그인', 'ok', [a.subscriptionType ? tr('{p} 플랜', { p: a.subscriptionType }) : null, a.authMethod].filter(Boolean).join(' · ') || tr('로그인됨'));
  else if (a && a.loggedIn === false) add('auth', 'Claude 로그인', 'fail', tr('로그인되어 있지 않습니다.'), 'login');
  else add('auth', 'Claude 로그인', 'warn', tr('확인하지 못했습니다') + ': ' + ((a && a.error) || (auth.reason && auth.reason.message) || ''), 'login');

  const u = usage.value && usage.value.data;
  if (u && Array.isArray(u.limits) && u.limits.length) {
    const top = u.limits.reduce((x, y) => ((y.percent || 0) > (x.percent || 0) ? y : x));
    const pct = Math.round(top.percent || 0);
    const when = top.resetsAt ? ' · ' + tr('{at} 초기화', { at: new Date(top.resetsAt).toLocaleString(lang() === 'en' ? 'en-US' : 'ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) }) : '';
    const name = top.group === 'weekly' ? tr('주간') : top.group === 'session' ? tr('5시간') : String(top.kind || '').replace(/_/g, ' ');
    add('usage', '사용 한도', pct >= 100 ? 'fail' : pct >= 80 ? 'warn' : 'ok', tr('{name} 한도 {pct}% 사용', { name, pct }) + when + (usage.value.stale ? ' ' + tr('(지난번 확인 값)') : ''), pct >= 80 ? 'usage' : null);
  } else add('usage', '사용 한도', 'info', tr('실행 중인 대화가 있어야 확인할 수 있습니다'));

  try {
    const st = await fsp.statfs(os.homedir());
    const free = st.bavail * st.bsize; const total = st.blocks * st.bsize;
    add('disk', '저장 공간', free < 512 * 1048576 ? 'fail' : free < 2 * 1073741824 ? 'warn' : 'ok',
      tr('{free} 남음 (전체 {total})', { free: fmtBytes(free), total: fmtBytes(total) }) + (free < 2 * 1073741824 ? '. ' + tr('빌드·설치가 실패할 수 있습니다. 큰 파일이나 ~/.m2, ~/.npm 캐시를 정리하세요.') : ''));
  } catch (e) { add('disk', '저장 공간', 'info', tr('확인하지 못했습니다') + ': ' + e.message); }

  const mem = memAvailable();
  const lspN = Lsp.lspServers.size;
  if (mem != null) {
    const low = mem < 400 * 1048576;
    add('memory', '메모리', low ? 'warn' : 'ok',
      tr('{mem} 여유', { mem: fmtBytes(mem) }) + (lspN ? ' · ' + tr('언어 서버 {n}개 실행 중', { n: lspN }) : '') + (low ? '. ' + tr('부족하면 Android가 Termux를 종료할 수 있습니다.') : ''),
      low && lspN ? 'lsp-stop' : null);
  }

  // Android 12+ kills background child processes past a limit ("phantom processes"). An app
  // cannot read that setting, so this only says what to do when processes die for no reason.
  const sdk = androidSdk();
  if (sdk >= 31) {
    add('phantom', '백그라운드 프로세스 제한', 'info', `Android ${androidRelease() || tr('12 이상')}: ` + tr('실행 중인 프로세스가 많으면 Android가 빌드·언어 서버·대화를 강제로 끝낼 수 있습니다. 이유 없이 "Killed"로 끊기면 개발자 옵션 > "자식 프로세스 제한 해제"를 켜세요.'));
  }

  const live = [...Server.sessions.values()].filter((x) => x.status !== 'exited');
  const stuck = live.filter((x) => x.status === 'busy' && !x.pending.size && Date.now() - x.lastActivity > 20 * 60 * 1000);
  const waiting = live.filter((x) => x.pending.size);
  add('sessions', '대화', stuck.length ? 'warn' : 'ok',
    tr('실행 중 {n}개 / 최대 {max}개', { n: live.length, max: CONFIG.maxLiveSessions }) + (waiting.length ? ' · ' + tr('승인 대기 {n}개', { n: waiting.length }) : '')
    + (stuck.length ? ' · ' + tr('20분 넘게 출력이 없는 대화 {n}개 (중지 후 다시 요청해 보세요)', { n: stuck.length }) : ''), stuck.length || waiting.length ? 'sessions' : null);

  const up = upd.value;
  if (up && up.bridge) add('update', '업데이트', up.bridge.newer ? 'warn' : 'ok', up.bridge.newer ? tr('새 브리지 {v}가 있습니다', { v: up.bridge.latest }) : tr('브리지 {v} 최신', { v: up.bridge.current }), up.bridge.newer ? 'update' : null);
  else add('update', '업데이트', 'info', tr('확인하지 못했습니다') + (upd.reason ? ': ' + upd.reason.message : ''));

  try { await fsp.mkdir(CONFIG.inbox, { recursive: true }); await fsp.access(CONFIG.inbox, fs.constants.W_OK); add('inbox', '받은 파일 폴더', 'ok', CONFIG.inbox); }
  catch (e) { add('inbox', '받은 파일 폴더', 'warn', `${CONFIG.inbox}: ${e.code || e.message}`); }

  const sd = ROOTS.includes('/sdcard') || ROOTS.some((r) => r.startsWith('/storage/'));
  add('sdcard', '휴대폰 저장소 (/sdcard)', sd ? 'ok' : 'info', sd ? tr('파일 탭에서 열 수 있습니다') : tr('연결되어 있지 않습니다 (파일 탭에서 사진·다운로드 폴더를 볼 수 없음)'));

  const tools = ['git', 'svn', 'java', 'mvn', 'python3', 'ssh'];
  const have = tools.filter(onPath);
  add('tools', '개발 도구', 'info', tr('있음') + ': ' + (have.join(', ') || tr('없음')) + (have.length < tools.length ? ' · ' + tr('없음') + ': ' + tools.filter((t) => !have.includes(t)).join(', ') : ''), 'tools');

  if (have.includes('python3')) {
    const d = await timed(Debug.checkPython(), 25000, 'debugpy').catch((e) => ({ installed: false, reason: e.message }));
    add('debug', '디버거 (Python)', d.installed ? 'ok' : 'info', d.installed ? `debugpy ${d.debugpy} · Python ${d.python}` : tr('없음 ({why}). .py 파일 편집기 ⋯ > 디버그 실행에서 받을 수 있습니다', { why: d.reason }));
  }
  {
    const d = await timed(Debug.checkNode(), 25000, 'node').catch((e) => ({ installed: false, reason: e.message }));
    if (d.node) {
      add('debug-js', '디버거 (JavaScript/TypeScript)', d.installed && !d.warn ? 'ok' : d.warn ? 'warn' : 'info',
        d.installed ? `js-debug ${d.jsDebug} · node ${d.node}${d.warn ? ` · ${d.warn}` : ''}` : tr('없음 ({why}). .js/.ts 파일 편집기 ⋯ > 디버그 실행에서 받을 수 있습니다', { why: d.reason }) + (d.warn ? ` · ${d.warn}` : ''));
    }
  }
  {
    const d = await Debug.checkJava().catch((e) => ({ installed: false, javals: false, reason: e.message }));
    if (d.javals) {
      const jdks = (d.jdks || []).map((j) => j.version).join(', ');
      add('debug-java', '디버거 (Java)', d.installed ? 'ok' : 'info',
        d.installed ? `java-debug ${d.plugin} · JDK ${jdks || tr('없음')}` : tr('없음 ({why}). .java 파일 편집기 ⋯ > 디버그 실행에서 받을 수 있습니다', { why: d.reason }));
    }
  }

  return { at: Date.now(), checks };
}

module.exports.doctor = doctor;
