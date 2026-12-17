// FieldWind web UI: Build and run by hand (mvn, ant, gradle, npm ...): pick or type a command,
// the output streams into a tab, "File:line" in it opens the editor at that line.
// One of several classic scripts (ui/js/, order in index.html) sharing one global scope.
'use strict';

const BUILD_POLL_MS = 600;
const BUILD_FILE = String.raw`((?:file:\/\/)?(?:[A-Za-z]:)?[\w.\/\\$@+~-]*[\w$@+~-]\.(?:java|kt|kts|scala|groovy|jsp|jspf|xml|py|js|mjs|cjs|ts|tsx|jsx|vue|c|cc|cpp|h|hpp|go|rs|cs|properties|sql|gradle|php|rb|sh))`;
const BUILD_RES = [
  new RegExp(BUILD_FILE + String.raw`:\[(\d+),(\d+)\]`, 'g'), // maven: File.java:[12,5]
  new RegExp(BUILD_FILE + String.raw`\((\d+)(?:,(\d+))?\)`, 'g'), // tsc / C#: file.ts(12,5)
  new RegExp(BUILD_FILE + String.raw`:(\d+)(?::(\d+))?`, 'g'), // javac / gcc / node: File.java:12[:5]
  /File "([^"]+)", line (\d+)()/g, // python
];
const BUILD_ERR = /\b(ERROR|FAILURE|FAILED|FATAL)\b|\berror\b|Exception|Traceback|오류|실패/;
const BUILD_WARN = /\bWARN(ING)?\b|\bwarning\b|경고/;

function buildCmds(dir) { try { return JSON.parse(load('pocketBuild:' + dir) || '[]'); } catch { return []; } }
function buildRemember(dir, cmd) { store('pocketBuild:' + dir, JSON.stringify([cmd, ...buildCmds(dir).filter((c) => c !== cmd)].slice(0, 8))); }

// The menu: suggestions for the project, commands run here before, or your own.
async function openBuildMenu(dir, anchor) {
  let sug = []; let jd = { jdks: [], default: null };
  try { const r = await api('GET', '/api/build/suggest?' + q({ path: dir })); sug = r.suggestions; jd = r; } catch (e) { toast(e.message); }
  const root = sug.length ? sug[0].cwd : dir;
  // JDK per project (JDK 8 for old projects): kept for the next build here.
  const jdkSel = jd.jdks && jd.jdks.length > 1 ? h('select', { class: 'sheet-input build-jdk' }, h('option', { value: '' }, tr('JDK: 기본 ({v})', { v: (jd.jdks.find((x) => x.java === jd.default) || {}).version || '?' })),
    ...jd.jdks.map((x) => { const o = h('option', { value: x.java }, 'JDK ' + x.version); if (load('pocketBuildJdk:' + root) === x.java) o.selected = true; return o; })) : null;
  const jdk = () => { const v = jdkSel ? jdkSel.value : ''; store('pocketBuildJdk:' + root, v || null); return v || undefined; };
  const input = h('input', { class: 'rename-input', type: 'text', placeholder: tr('명령 (예: mvn -q package)'), autocapitalize: 'off', autocomplete: 'off', spellcheck: 'false' });
  const go = (cmd, cwd) => { if (!cmd.trim()) return; const j = jdk(); closeSheet(); runBuild(cwd || root, cmd.trim(), j); };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); go(input.value); } });
  const row = (main, sub, fn) => h('button', { class: 'opt-row', onclick: fn }, h('span', { class: 'check' }, '▶'), h('div', { class: 'grow' }, h('div', { class: 'main' }, main), sub ? h('div', { class: 'sub mono' }, sub) : null));
  const mine = buildCmds(root);
  fx.view = () => [h('div', { class: 'sheet-title' }, tr('빌드·실행'), h('span', { class: 'muted mono' }, fxShort(root))),
    ...mine.map((c) => row(c, tr('최근에 실행'), () => go(c))),
    ...sug.filter((s) => !mine.includes(s.cmd)).map((s) => row(tr(s.label), s.cmd, () => go(s.cmd, s.cwd))),
    h('div', { class: 'rename-box' }, input), jdkSel,
    h('div', { class: 'sheet-note' }, tr('명령은 이 폴더에서 실행되고, 출력의 "파일:줄"을 누르면 그 줄로 갑니다. 오프라인(-o)으로 시작하는 Maven 명령은 받은 라이브러리만 씁니다.')),
    h('div', { class: 'sheet-btns' }, h('button', { class: 'btn', onclick: () => closeSheet() }, tr('취소')), h('button', { class: 'btn primary', onclick: () => go(input.value) }, tr('실행')))];
  openSheet('fx', anchor);
}

// "File:line" links in one output line: [text, {path, line, col}, text, ...]
function buildLinks(line, cwd) {
  const hits = [];
  for (const re of BUILD_RES) {
    re.lastIndex = 0;
    for (let m = re.exec(line); m; m = re.exec(line)) {
      if (hits.some((x) => m.index < x.end && m.index + m[0].length > x.start)) continue;
      let p = m[1].replace(/^file:\/\//, '').replace(/\\/g, '/');
      if (!p.startsWith('/')) p = cwd.replace(/\/$/, '') + '/' + p.replace(/^\.\//, '');
      hits.push({ start: m.index, end: m.index + m[0].length, path: p, line: Number(m[2]) || 1, col: Number(m[3]) || 0 });
    }
  }
  hits.sort((a, b) => a.start - b.start);
  const out = []; let at = 0;
  for (const x of hits) { if (x.start > at) out.push(line.slice(at, x.start)); out.push(x); at = x.end; }
  if (at < line.length) out.push(line.slice(at));
  return out;
}

const buildOpen = (x) => openFile(x.path, undefined, x.line, x.col ? x.col - 1 : 0);

// opts: { label (tab name), remember: false (not a build command), onDone(code, lines, t) }
async function runBuild(cwd, cmd, jdk, opts = {}) {
  let job;
  try { job = await api('POST', '/api/build/start', { cwd, cmd, jdk }); } catch (e) { toast(tr('실행하지 못했습니다') + ': ' + e.message); return; }
  if (opts.remember !== false) buildRemember(cwd, cmd);
  const t = newTab(cwd, 'build', opts.label || tr('빌드') + ' · ' + cmd.split(/\s+/)[0]);
  const tail = []; // the last lines, for onDone
  t.title = cmd + '  (' + fxShort(cwd) + ')';
  showViewer(); activateTab(t);
  const b = t.build = { id: job.id, next: 0, errors: [], warns: 0, onlyErr: false, timer: null, done: false };
  const status = h('span', { class: 'muted build-status' }, tr('실행 중…'));
  const errBox = h('div', { class: 'build-errs hidden' });
  const out = h('pre', { class: 'log-text build-out' });
  const body = h('div', { class: 'log-body' }, out);
  const stopBtn = h('button', { class: 'btn small danger', onclick: () => api('POST', `/api/build/${b.id}/stop`).catch((e) => toast(e.message)) }, tr('중지'));
  const errBtn = h('button', { class: 'btn small', onclick: () => { b.onlyErr = !b.onlyErr; errBtn.classList.toggle('primary', b.onlyErr); out.classList.toggle('only-err', b.onlyErr); } }, tr('오류만'));
  t.el.replaceChildren(h('div', { class: 'log-view' },
    h('div', { class: 'log-bar' }, stopBtn, h('button', { class: 'btn small', onclick: () => { closeTab(t, true); runBuild(cwd, cmd, jdk); } }, tr('다시 실행')), errBtn, status),
    h('div', { class: 'sheet-note mono build-cmd' }, '$ ' + cmd), errBox, body));
  const showErrs = () => {
    if (!b.errors.length) { errBox.classList.add('hidden'); return; }
    errBox.classList.remove('hidden');
    errBox.replaceChildren(h('div', { class: 'log-hits-head' }, h('span', { class: 'grow' }, tr('오류 {n}곳', { n: b.errors.length }) + (b.warns ? ' · ' + tr('경고 {n}', { n: b.warns }) : ''))),
      ...b.errors.slice(0, 50).map((x) => h('div', { class: 'log-hit', onclick: () => buildOpen(x) },
        h('span', { class: 'ln' }, baseName(x.path) + ':' + x.line), h('span', null, x.text))));
  };
  const add = (lines) => {
    const atEnd = body.scrollTop + body.clientHeight >= body.scrollHeight - 40;
    const frag = document.createDocumentFragment();
    for (const ln of lines) {
      const err = BUILD_ERR.test(ln); const warn = !err && BUILD_WARN.test(ln);
      if (/offline mode|has not been downloaded|Cannot access .* in offline/i.test(ln)) b.offline = true;
      if (warn) b.warns++;
      const div = h('div', { class: 'log-line' + (err ? ' err' : warn ? ' warn' : '') });
      for (const part of buildLinks(ln, cwd)) {
        if (typeof part === 'string') div.append(part);
        else {
          div.append(h('a', { href: '#', class: 'build-link', onclick: (e) => { e.preventDefault(); buildOpen(part); } }, ln.slice(part.start, part.end)));
          if (err && !b.errors.some((x) => x.path === part.path && x.line === part.line)) b.errors.push({ ...part, text: ln.trim().slice(0, 200) });
        }
      }
      if (!ln) div.append(' ');
      frag.append(div);
    }
    out.append(frag);
    while (out.childElementCount > 20000) out.firstElementChild.remove();
    if (atEnd) requestAnimationFrame(() => { body.scrollTop = body.scrollHeight; });
  };
  const poll = async () => {
    if (!state.tabs.includes(t)) return; // tab closed: stop asking (the build keeps running)
    try {
      const r = await api('GET', `/api/build/${b.id}?` + q({ since: b.next }));
      b.next = r.next;
      if (r.lines.length) { add(r.lines); showErrs(); tail.push(...r.lines); if (tail.length > 60) tail.splice(0, tail.length - 60); }
      const secs = Math.round(r.ms / 1000);
      if (r.done) {
        b.done = true; stopBtn.disabled = true;
        status.textContent = (r.code === 0 ? tr('성공') : tr('실패 (종료 코드 {c})', { c: r.code })) + ' · ' + tr('{n}초', { n: secs });
        status.className = 'build-status ' + (r.code === 0 ? 'ok' : 'bad');
        if (r.code !== 0 && b.errors.length) toast(tr('빌드 실패: 오류 {n}곳. 위 목록을 누르면 그 줄로 갑니다', { n: b.errors.length }));
        else if (r.code !== 0 && /\s-o\b|--offline/.test(cmd) && b.offline) toast(tr('오프라인(-o)이라 아직 받지 않은 라이브러리를 못 찾았습니다. -o 없이 한 번 실행하세요'));
        if (opts.onDone) opts.onDone(r.code, tail, t);
        return;
      }
      status.textContent = tr('실행 중…') + ' ' + tr('{n}초', { n: secs });
    } catch (e) { status.textContent = e.message; return; }
    b.timer = setTimeout(poll, BUILD_POLL_MS);
  };
  t.logStop = () => clearTimeout(b.timer);
  poll();
  renderBar();
}
