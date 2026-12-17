// FieldWind web UI: Log viewer for big text files (server logs of hundreds of MB): the end of
// the file first, earlier parts on demand, follow new lines, search the whole file.
// One of several classic scripts (ui/js/, order in index.html) sharing one global scope.
'use strict';

const LOG_CHUNK = 256 * 1024;
const LOG_KEEP = 3 * 1024 * 1024; // characters kept on screen; older ones are dropped
const LOG_FOLLOW_MS = 2000;
const LOG_LEVEL = /\b(ERROR|FATAL|SEVERE|Exception|에러|오류)\b|(WARN(ING)?|경고)\b/;

function logView(t, sizeText) {
  t.kind = 'log';
  if (t.ed) { t.ed.destroy(); t.ed = null; }
  const lg = t.log = { from: 0, to: 0, size: 0, enc: '', follow: false, timer: null, busy: false };
  const pre = h('pre', { class: 'log-text' });
  const status = h('span', { class: 'muted log-status' }, tr('불러오는 중…'));
  const qIn = h('input', { type: 'search', class: 'log-q', placeholder: tr('찾기 (전체 파일)'), enterkeyhint: 'search' });
  const hitsBox = h('div', { class: 'log-hits hidden' });
  const followBtn = h('button', { class: 'btn small', title: tr('새 줄을 따라가기') }, tr('따라가기'));
  const bar = h('div', { class: 'log-bar' },
    h('button', { class: 'btn small', onclick: () => loadAt(0) }, tr('처음')),
    h('button', { class: 'btn small', onclick: () => more() }, tr('↑ 앞쪽 더')),
    h('button', { class: 'btn small', onclick: () => loadAt(-LOG_CHUNK) }, tr('끝')),
    followBtn, status);
  const rx = h('input', { type: 'checkbox' });
  const findBar = h('div', { class: 'log-find' }, qIn,
    h('label', { class: 'log-rx', title: tr('정규식') }, rx, ' .*'),
    h('button', { class: 'btn small', onclick: () => find() }, tr('찾기')),
    h('button', { class: 'btn small', title: tr('ERROR, FATAL, Exception 줄만'), onclick: () => { qIn.value = 'ERROR|FATAL|SEVERE|Exception'; rx.checked = true; find(); } }, tr('오류만')));
  const body = h('div', { class: 'log-body' }, pre);
  t.el.replaceChildren(h('div', { class: 'log-view' }, bar, findBar, hitsBox, body));

  const paint = (text, mode) => {
    const lines = text.split('\n');
    if (lines[lines.length - 1] === '') lines.pop();
    const frag = document.createDocumentFragment();
    for (const ln of lines) {
      const m = LOG_LEVEL.exec(ln);
      frag.append(h('div', { class: 'log-line' + (m ? (m[1] ? ' err' : ' warn') : '') }, ...logLinkify(ln || ' ')));
    }
    if (mode === 'replace') pre.replaceChildren(frag);
    else if (mode === 'before') pre.prepend(frag);
    else pre.append(frag);
    // Keep the page light: drop lines from the far side.
    while (pre.textContent.length > LOG_KEEP && pre.childElementCount > 200) {
      if (mode === 'before') { pre.lastElementChild.remove(); lg.trimmedEnd = true; } else { pre.firstElementChild.remove(); lg.trimmedStart = true; }
    }
  };
  const showStatus = () => {
    status.textContent = `${fxSize(lg.from)}–${fxSize(lg.to)} / ${fxSize(lg.size)}` + (lg.enc && lg.enc !== 'utf-8' ? ' · ' + lg.enc.toUpperCase() : '') + (lg.follow ? ' · ' + tr('따라가는 중') : '');
  };
  const get = (from, len) => api('GET', '/api/fs/range?' + q({ path: t.path, from, len }));

  async function loadAt(from, scrollTo) {
    if (lg.busy) return; lg.busy = true;
    try {
      const r = await get(from, from < 0 ? -from : LOG_CHUNK);
      Object.assign(lg, { from: r.from, to: r.to, size: r.size, enc: r.enc, trimmedStart: false, trimmedEnd: false });
      paint(r.text, 'replace');
      showStatus();
      requestAnimationFrame(() => {
        if (scrollTo) { scrollTo(); return; }
        body.scrollTop = from < 0 ? body.scrollHeight : 0;
      });
    } catch (e) { status.textContent = tr('읽기 실패') + ': ' + e.message; } finally { lg.busy = false; }
  }
  async function more() { // earlier part, kept above what is on screen
    if (lg.busy || lg.from <= 0) { if (lg.from <= 0) toast(tr('파일의 처음입니다')); return; }
    lg.busy = true;
    try {
      const start = Math.max(0, lg.from - LOG_CHUNK);
      const r = await get(start, lg.from - start);
      const h0 = body.scrollHeight;
      paint(r.text, 'before');
      lg.from = r.from; lg.size = r.size;
      requestAnimationFrame(() => { body.scrollTop += body.scrollHeight - h0; });
      showStatus();
    } catch (e) { toast(e.message); } finally { lg.busy = false; }
  }
  async function tail() { // new lines at the end (follow)
    if (lg.busy || !t.log) return;
    lg.busy = true;
    try {
      const st = await api('GET', '/api/fs/stat?' + q({ path: t.path }));
      if (!st.exists) { status.textContent = tr('파일이 없어졌습니다'); return; }
      if (st.size < lg.to) { lg.busy = false; toast(tr('파일이 새로 시작되었습니다 (로그 교체)')); return loadAt(-LOG_CHUNK); }
      if (st.size === lg.to) return;
      const atEnd = body.scrollTop + body.clientHeight >= body.scrollHeight - 40;
      const r = await get(lg.to, Math.min(st.size - lg.to, 1024 * 1024));
      if (r.to > lg.to) { paint(r.text, 'after'); lg.to = r.to; }
      lg.size = r.size;
      showStatus();
      if (atEnd) requestAnimationFrame(() => { body.scrollTop = body.scrollHeight; });
    } catch { /* try again next time */ } finally { lg.busy = false; }
  }
  const setFollow = (on) => {
    lg.follow = on; followBtn.classList.toggle('primary', on);
    clearInterval(lg.timer); lg.timer = on ? setInterval(() => { if (state.activeTab === t.id) tail(); }, LOG_FOLLOW_MS) : null;
    if (on) tail();
    showStatus();
  };
  followBtn.onclick = () => setFollow(!lg.follow);
  t.logStop = () => { clearInterval(lg.timer); };

  async function find() {
    const s = qIn.value.trim(); if (!s) { hitsBox.classList.add('hidden'); return; }
    hitsBox.classList.remove('hidden'); hitsBox.replaceChildren(h('div', { class: 'muted' }, tr('찾는 중…')));
    try {
      const r = await api('GET', '/api/fs/grep?' + q({ path: t.path, q: s, max: 500, regex: rx.checked ? 1 : 0 }));
      hitsBox.replaceChildren(
        h('div', { class: 'log-hits-head' }, h('span', { class: 'grow' }, tr('{n}줄', { n: r.hits.length }) + (r.partial ? ' ' + tr('(일부만)') : '')),
          h('button', { class: 'btn small', onclick: () => hitsBox.classList.add('hidden') }, '✕')),
        ...r.hits.map((x) => h('div', { class: 'log-hit', onclick: () => jump(x, s) }, h('span', { class: 'ln' }, String(x.line)), h('span', null, x.text))));
      if (!r.hits.length) hitsBox.append(h('div', { class: 'muted' }, tr('찾는 글자가 없습니다')));
    } catch (e) { hitsBox.replaceChildren(h('div', { class: 'muted' }, e.message)); }
  }
  qIn.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); find(); } });
  function jump(hit, s) {
    setFollow(false);
    loadAt(Math.max(0, hit.offset - 64 * 1024), () => {
      const want = hit.text.slice(0, 80);
      const el = [...pre.children].find((d) => d.textContent.startsWith(want)) || (!rx.checked && [...pre.children].find((d) => d.textContent.toLowerCase().includes(s.toLowerCase())));
      if (el) { el.classList.add('hit'); el.scrollIntoView({ block: 'center' }); }
    });
  }
  loadAt(-LOG_CHUNK);
  renderBar();
}

// From the file browser: any text file as a log (the end first, follow new lines).
function openLog(p) {
  let t = state.tabs.find((x) => x.kind === 'log' && x.path === p);
  if (!t) { const old = tabFor(p); if (old && !old.dirty) closeTab(old, true); t = newTab(p, 'log'); }
  showViewer(); activateTab(t);
  if (!t.log) logView(t, '');
}

// "at shop.OrderDao.total(OrderDao.java:42)" and "File.py, line 9": the file and line become a
// link that finds the source in the work folder and opens it at that line.
const LOG_SRC = /(?:at ([\w$.]+)\.[\w$<>]+\()?([\w$-]+\.(?:java|kt|scala|groovy|jsp|py|js|ts|mjs|go|rb|php|cs|c|cpp|xml)):(\d+)\)?|File "([^"]+\.py)", line (\d+)/g;
function logLinkify(ln) {
  const out = []; let last = 0;
  LOG_SRC.lastIndex = 0;
  for (let m = LOG_SRC.exec(ln); m; m = LOG_SRC.exec(ln)) {
    const file = m[2] || m[4]; const line = Number(m[3] || m[5]); const pkg = m[1] || '';
    const at = m.index + m[0].indexOf(file);
    if (at > last) out.push(ln.slice(last, at));
    const text = m[2] ? file + ':' + m[3] : file + '", line ' + m[5];
    out.push(h('a', { class: 'log-src', href: '#', onclick: (e) => { e.preventDefault(); e.stopPropagation(); logOpenSource(file, line, pkg); } }, text));
    last = at + text.length;
  }
  if (last < ln.length) out.push(ln.slice(last));
  return out.length ? out : [ln];
}

async function logOpenSource(file, line, pkg) {
  if (file.startsWith('/')) { openFiles(true); openFile(file, null, line); return; }
  const root = state.sessionCwd || state.newCwd || (state.info && state.info.defaultCwd);
  let r;
  try { r = await api('GET', '/api/fs/search?' + q({ path: root, q: file, mode: 'name', limit: 50 })); } catch (e) { toast(e.message); return; }
  // the package (shop.OrderDao -> /shop/OrderDao.java) picks among files of the same name
  const pkgPath = pkg ? '/' + pkg.split('.').slice(0, -1).join('/') + '/' + file : null;
  let hits = r.results.filter((x) => x.path.split('/').pop() === file);
  if (pkgPath && hits.some((x) => x.path.endsWith(pkgPath))) hits = hits.filter((x) => x.path.endsWith(pkgPath));
  if (!hits.length) { toast(tr('작업 폴더({d})에서 {f}를 찾지 못했습니다. 소스가 있는 폴더를 작업 폴더로 고르세요', { d: fxShort(root), f: file })); return; }
  if (hits.length === 1) { openFiles(true); openFile(hits[0].path, null, line); return; }
  fx.view = () => [h('div', { class: 'sheet-title' }, file + ':' + line, h('span', { class: 'muted' }, tr('{n}곳', { n: hits.length }))),
    ...hits.slice(0, 30).map((x) => h('button', { class: 'opt-row', onclick: () => { closeSheet(); openFiles(true); openFile(x.path, null, line); } }, h('span', { class: 'check' }, '📄'), h('div', { class: 'grow' }, h('div', { class: 'main mono' }, fxShort(x.path))))),
    h('div', { class: 'sheet-btns' }, h('button', { class: 'btn', onclick: () => closeSheet() }, tr('닫기')))];
  openSheet('fx');
}
