'use strict';
// fw-inspect: see and drive the FieldWind app's screen (its WebView) from Termux, without
// ADB, through the pass-through the app opens while 앱 검사 허용 is on. The bridge copies
// this file to fw-inspect with STATE_FILE filled in (lib/inspect.js).
const fs = require('fs');
const os = require('os');
const path = require('path');

const STATE_FILE = '__STATE_FILE__';

const HELP = `fw-inspect: look at and use the FieldWind app screen (no ADB needed)

  fw-inspect status              is it on; the screens that can be inspected
  fw-inspect shot [file.png]     screenshot of the screen; prints the file path
  fw-inspect text [selector]     visible text of the page (or of one element)
  fw-inspect eval <js>           run JavaScript in the page and print the result
  fw-inspect click <selector>    tap the element (CSS selector), like a finger
  fw-inspect tap <x> <y>         tap at a point, in CSS pixels (see shot)
  fw-inspect type <text>         type into the focused field
  fw-inspect key <name>          Enter, Escape, Backspace, Tab, Delete, ArrowUp/Down/Left/Right
  fw-inspect scroll <dy> [x y]   scroll by dy CSS pixels (down is positive)
  fw-inspect wait <selector> [ms]  wait until the element is there (default 10000 ms)
  fw-inspect open <url> [--pc|--mobile]  open the page in FieldWind 브라우저 (the app's
                                 browser window; --pc: as a PC browser sees it)

  Which screen: the browser window when it is on screen, else the FieldWind app.
  --app             the FieldWind app screen (chat, approvals)
  --browser         the browser window
  --target <text>   the first screen whose address or title contains <text>

Works only while the user has 설정과 도구 > 앱 검사 허용 (Settings and tools > App
inspection) on in the app; it turns itself off after an hour (30 minutes with app 0.15.1 and older). Never tap the app's
approval cards (the 허용/거부 buttons): those are the user's decisions.`;

const OFF = 'App inspection is off. Ask the user to turn it on in the FieldWind app: '
  + '설정과 도구 > 앱 검사 허용 (Settings and tools > App inspection). It turns itself off after an hour (30 minutes with app 0.15.1 and older).';

function fail(msg, code = 1) { process.stderr.write(msg + '\n'); process.exit(code); }

function readState() {
  let s;
  try { s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch { fail(OFF, 2); }
  if (!s || !(s.until > Date.now())) fail(OFF, 2);
  return s;
}

// One request per connection: the app checks the key on a connection's first request only.
function listPages(s, ms = 5000) {
  return new Promise((resolve, reject) => {
    const req = require('http').get({ host: '127.0.0.1', port: s.port, path: `/${s.key}/json/list`, agent: false, timeout: ms, headers: { Connection: 'close' } }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { body += d; });
      res.on('end', () => {
        if (res.statusCode !== 200) { const e = new Error('the app answered ' + res.statusCode); e.status = res.statusCode; reject(e); return; }
        try { resolve(JSON.parse(body).filter((t) => t.type === 'page')); } catch (e) { reject(e); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('timed out')));
    req.on('error', reject);
  });
}

async function screens(s) {
  try { return await listPages(s); }
  catch (e) {
    if (e.status === 403) fail(OFF + ' (it was turned off and on again; the old key no longer works)', 2);
    if (e.status) fail(e.message);
    fail(OFF + ' (' + (e.code || e.message) + ')', 2);
  }
}

// The app's own page is the bridge's (127.0.0.1:8765, or POCKET_PORT); anything else is the browser.
const APP_PORT = process.env.POCKET_PORT || '8765';
const isApp = (p) => new RegExp(`^http://(127\\.0\\.0\\.1|localhost):${APP_PORT}/`).test(p.url || '');
// Android WebView targets say in description whether they are attached and on screen.
const visible = (p) => { try { const d = JSON.parse(p.description || '{}'); return d.visible !== false && d.attached !== false; } catch { return true; } };

function pick(pages, target) {
  if (target === '--app' || target === '--browser') {
    const t = pages.find((p) => (target === '--app') === isApp(p));
    if (!t) fail(target === '--app' ? 'the FieldWind app page is not open' : 'the browser window is not open; fw-inspect open <url> opens it');
    return t;
  }
  if (target) {
    const t = pages.find((p) => (p.url || '').includes(target) || (p.title || '').includes(target));
    if (!t) fail(`no screen matches "${target}". Screens: ` + pages.map((p) => p.url).join(', '));
    return t;
  }
  const t = pages.find((p) => !isApp(p) && visible(p)) || pages.find(isApp) || pages[0];
  if (!t) fail('the app shows no page right now (is FieldWind open?)');
  return t;
}

class Cdp {
  constructor(url) { this.url = url; this.id = 0; this.pend = new Map(); }
  open() {
    if (typeof WebSocket !== 'function') fail('this Node.js has no WebSocket; Node 22 or newer is needed');
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url);
      this.ws = ws;
      const t = setTimeout(() => reject(new Error('the app did not answer (is FieldWind in front?)')), 10000);
      ws.onopen = () => { clearTimeout(t); resolve(this); };
      ws.onerror = () => { clearTimeout(t); reject(new Error('could not connect to the app screen')); };
      ws.onmessage = (m) => {
        const d = JSON.parse(m.data);
        const p = d.id && this.pend.get(d.id);
        if (!p) return;
        this.pend.delete(d.id); clearTimeout(p.t);
        if (d.error) p.reject(new Error(d.error.message || JSON.stringify(d.error))); else p.resolve(d.result);
      };
    });
  }
  send(method, params = {}, ms = 15000) {
    return new Promise((resolve, reject) => {
      const id = ++this.id;
      const t = setTimeout(() => { this.pend.delete(id); reject(new Error(method + ': no answer in ' + ms / 1000 + ' s (is FieldWind in front, with the screen on?)')); }, ms);
      this.pend.set(id, { resolve, reject, t });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text);
    return r.result.value;
  }
  close() { try { this.ws.close(); } catch { /* closing anyway */ } }
}

// Where a tap would land, refusing the approval cards: approving is the user's call.
const PERM_CHECK = '(el) => el && el.closest && el.closest(".perm")';

async function tapAt(cdp, x, y) {
  const base = { x, y, button: 'left', clickCount: 1 };
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', buttons: 1, ...base });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', buttons: 0, ...base });
}

const KEYS = { Enter: 13, Escape: 27, Backspace: 8, Tab: 9, Delete: 46, Home: 36, End: 35, PageUp: 33, PageDown: 34, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40 };

// Screenshots and taps need the page drawn: with the screen off or another app in front
// the WebView draws nothing, and the call would only time out.
async function needVisible(cdp) {
  if (await cdp.eval('document.visibilityState') === 'hidden') {
    fail('the FieldWind app is not on screen (screen off, locked, or another app in front). '
      + 'Ask the user to open it and keep the screen on; text and eval work meanwhile.', 3);
  }
}

async function run(cmd, args, cdp, page) {
  const js = JSON.stringify;
  if (['shot', 'click', 'tap', 'type', 'key', 'scroll'].includes(cmd)) await needVisible(cdp);
  switch (cmd) {
    case 'shot': {
      const file = path.resolve(args[0] || path.join(os.tmpdir(), `fw-shot-${new Date().toISOString().replace(/[:.]/g, '-')}.png`));
      const m = await cdp.eval('({w: innerWidth, h: innerHeight, dpr: devicePixelRatio})');
      const r = await cdp.send('Page.captureScreenshot', { format: 'png' });
      const buf = Buffer.from(r.data, 'base64');
      fs.writeFileSync(file, buf);
      const pw = buf.readUInt32BE(16), ph = buf.readUInt32BE(20);
      return `${file}\n${pw}x${ph} px; the page is ${m.w}x${m.h} CSS px (devicePixelRatio ${m.dpr}). tap takes CSS px: divide image px by ${m.dpr}.`;
    }
    case 'text': {
      const v = await cdp.eval(`(() => { const el = ${args[0] ? `document.querySelector(${js(args[0])})` : 'document.body'}; return el ? el.innerText : null; })()`);
      if (v == null) fail('no element matches ' + args[0]);
      return v.length > 20000 ? v.slice(0, 20000) + '\n… (cut at 20000 characters)' : v;
    }
    case 'eval': {
      if (!args.length) fail('usage: fw-inspect eval <js>');
      const v = await cdp.eval(args.join(' '));
      return v === undefined ? 'undefined' : (typeof v === 'string' ? v : JSON.stringify(v, null, 2));
    }
    case 'click': {
      if (!args[0]) fail('usage: fw-inspect click <selector>');
      const r = await cdp.eval(`(() => { const el = document.querySelector(${js(args[0])}); if (!el) return { none: true };
        if ((${PERM_CHECK})(el)) return { perm: true };
        el.scrollIntoView({ block: 'center', inline: 'center' }); const b = el.getBoundingClientRect();
        return { x: b.left + b.width / 2, y: b.top + b.height / 2, w: b.width, h: b.height, tag: el.tagName.toLowerCase(), text: (el.innerText || el.value || el.getAttribute('aria-label') || '').trim().slice(0, 60) }; })()`);
      if (r.none) fail('no element matches ' + args[0]);
      if (r.perm) fail('refused: that is an approval card; approving or denying is for the user');
      if (!r.w || !r.h) fail('the element is not visible (no size): ' + args[0]);
      await tapAt(cdp, r.x, r.y);
      return `tapped <${r.tag}> "${r.text}" at ${Math.round(r.x)},${Math.round(r.y)}`;
    }
    case 'tap': {
      const x = Number(args[0]), y = Number(args[1]);
      if (!Number.isFinite(x) || !Number.isFinite(y)) fail('usage: fw-inspect tap <x> <y>   (CSS px)');
      const r = await cdp.eval(`(() => { const el = document.elementFromPoint(${x}, ${y}); return { perm: Boolean((${PERM_CHECK})(el)), tag: el ? el.tagName.toLowerCase() : null, text: el ? (el.innerText || el.getAttribute('aria-label') || '').trim().slice(0, 60) : '' }; })()`);
      if (r.perm) fail('refused: that point is on an approval card; approving or denying is for the user');
      await tapAt(cdp, x, y);
      return `tapped ${x},${y}` + (r.tag ? ` on <${r.tag}> "${r.text}"` : '');
    }
    case 'type': {
      if (!args.length) fail('usage: fw-inspect type <text>');
      await cdp.send('Input.insertText', { text: args.join(' ') });
      return 'typed';
    }
    case 'key': {
      const k = args[0];
      if (!KEYS[k]) fail('keys: ' + Object.keys(KEYS).join(', '));
      const p = { key: k, code: k, windowsVirtualKeyCode: KEYS[k], nativeVirtualKeyCode: KEYS[k] };
      await cdp.send('Input.dispatchKeyEvent', k === 'Enter' ? { type: 'keyDown', text: '\r', ...p } : { type: 'rawKeyDown', ...p });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...p });
      return 'pressed ' + k;
    }
    case 'scroll': {
      const dy = Number(args[0]);
      if (!Number.isFinite(dy)) fail('usage: fw-inspect scroll <dy> [x y]');
      const m = await cdp.eval('({w: innerWidth, h: innerHeight})');
      const x = args[1] != null ? Number(args[1]) : m.w / 2, y = args[2] != null ? Number(args[2]) : m.h / 2;
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY: dy });
      return `scrolled ${dy} at ${Math.round(x)},${Math.round(y)}`;
    }
    case 'wait': {
      if (!args[0]) fail('usage: fw-inspect wait <selector> [ms]');
      const end = Date.now() + (Number(args[1]) || 10000);
      while (Date.now() < end) {
        if (await cdp.eval(`Boolean(document.querySelector(${js(args[0])}))`)) return 'found ' + args[0];
        await new Promise((r) => setTimeout(r, 250));
      }
      fail('not there after ' + (Number(args[1]) || 10000) + ' ms: ' + args[0]);
      break;
    }
    default:
      fail(`unknown command "${cmd}"\n\n` + HELP);
  }
  return '';
}

(async () => {
  const argv = process.argv.slice(2);
  let target = null;
  const ti = argv.indexOf('--target');
  if (ti >= 0) { target = argv[ti + 1]; argv.splice(ti, 2); }
  for (const f of ['--app', '--browser']) { const i = argv.indexOf(f); if (i >= 0) { target = f; argv.splice(i, 1); } }
  let mode = '';
  for (const f of ['--pc', '--mobile']) { const i = argv.indexOf(f); if (i >= 0) { mode = f.slice(2); argv.splice(i, 1); } }
  const [cmd, ...args] = argv;
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') { console.log(HELP); return; }
  const s = readState();
  const pages = await screens(s);
  if (cmd === 'status') {
    console.log(`on, ${Math.max(0, Math.round((s.until - Date.now()) / 60000))} min left`);
    pages.forEach((p, i) => console.log(`${i + 1}. [${isApp(p) ? 'app' : 'browser'}${visible(p) ? ', on screen' : ''}] ${p.title || '(no title)'}  ${p.url}`));
    return;
  }
  if (cmd === 'open') {
    const url = args[0];
    if (!url || !/^https?:\/\//i.test(url)) fail('usage: fw-inspect open <http(s) url> [--pc|--mobile]');
    const app = pages.find(isApp);
    if (!app) fail('the FieldWind app page is not open');
    const cdp = await new Cdp(app.webSocketDebuggerUrl.replace(/^ws:\/\/[^/]+\//, `ws://127.0.0.1:${s.port}/${s.key}/`)).open();
    let ok;
    try { ok = await cdp.eval(`Boolean(window.PocketNative && PocketNative.openBrowser && PocketNative.openBrowser(${JSON.stringify(url)}, ${JSON.stringify(mode)}))`); }
    finally { cdp.close(); }
    if (!ok) fail('the app could not open its browser (FieldWind app 0.13.0 or newer is needed)');
    // Wait for the browser's page to show up with that address.
    const end = Date.now() + 15000;
    const want = url.replace(/\/$/, '');
    while (Date.now() < end) {
      await new Promise((r) => setTimeout(r, 500));
      // While the browser window is being made, the list can briefly fail: just ask again.
      const list = await listPages(s, 3000).catch(() => []);
      const b = list.find((p) => !isApp(p) && (p.url || '').replace(/\/$/, '').startsWith(want));
      if (b) { console.log(`opened ${b.url}${mode ? ' (' + mode + ' view)' : ''}: "${b.title || ''}". Next commands look at the browser while it is on screen.`); return; }
    }
    console.log('asked the app to open it; the page has not shown up yet (it may still be loading, or redirected). fw-inspect status lists the screens.');
    return;
  }
  const page = pick(pages, target);
  const ws = page.webSocketDebuggerUrl.replace(/^ws:\/\/[^/]+\//, `ws://127.0.0.1:${s.port}/${s.key}/`);
  const cdp = await new Cdp(ws).open();
  try { const out = await run(cmd, args, cdp, page); if (out) console.log(out); }
  finally { cdp.close(); }
})().then(() => process.exit(0), (e) => fail('fw-inspect: ' + e.message));
