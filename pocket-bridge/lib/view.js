// pocket-bridge: "보기" — a page Claude made (index.html with its css, js, pictures) shown in the
// app's browser window. Served on its own port (bridge port + 1), so the page is another origin:
// its scripts cannot read the app's token (localStorage is per origin). A ticket names one folder;
// only files inside it are served, read only, for 2 hours after the last use.
'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { CONFIG, HttpError, inRoots, safePath, log } = require('./core');

const PORT = () => Number(process.env.POCKET_VIEW_PORT) || CONFIG.port + 1;
const TTL = 2 * 60 * 60 * 1000;
const tickets = new Map(); // ticket -> { root, until }
const HIDDEN = /(^|[\\/])\.[^\\/]/; // .env, .git, .svn, .ssh ...
const SECRET = /(^|[\\/])(WEB-INF|META-INF)([\\/]|$)|\.(properties|pem|key|p12|pfx|jks|keystore|kdbx|env|ini|conf|cfg|yml|yaml|toml|sqlite|db|xml|sql|bak|old|orig|log|dump|dmp|war|jar|class|java|jsp|csv|tsv|xlsx|xls)$|(^|[\\/])(id_(rsa|ed25519|ecdsa)|credentials[^\\/]*|secrets?[^\\/]*)$/i;

const NO_RTC = '<script>(function(){for(var k of ["RTCPeerConnection","webkitRTCPeerConnection","RTCDataChannel","RTCSessionDescription","RTCIceCandidate"]){try{Object.defineProperty(window,k,{value:undefined,writable:false,configurable:false})}catch(e){}}})()</script>\n';

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8', '.csv': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.mp3': 'audio/mpeg', '.mp4': 'video/mp4', '.pdf': 'application/pdf',
};

// A link to view `file` (its folder becomes the ticket's root).
async function viewUrl(file) {
  const real = await safePath(file);
  const st = await fsp.stat(real);
  const root = st.isDirectory() ? real : path.dirname(real);
  const name = st.isDirectory() ? 'index.html' : path.basename(real);
  let ticket = null;
  for (const [t, v] of tickets) if (v.root === root && v.until > Date.now()) { ticket = t; v.until = Date.now() + TTL; }
  if (!ticket) { ticket = crypto.randomBytes(16).toString('hex'); tickets.set(ticket, { root, until: Date.now() + TTL }); }
  return { url: `http://127.0.0.1:${PORT()}/v/${ticket}/${encodeURIComponent(name)}`, root };
}

async function handle(req, res) {
  const send = (code, text) => { res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(text); };
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, '읽기만 됩니다');
  const m = /^\/v\/([0-9a-f]{32})\/(.*)$/.exec(req.url.split('?')[0]);
  if (!m) return send(404, '없는 주소입니다');
  const t = tickets.get(m[1]);
  if (!t || t.until < Date.now()) { tickets.delete(m[1]); return send(410, '이 보기 링크는 끝났습니다. 앱에서 다시 "보기"를 누르세요.'); }
  t.until = Date.now() + TTL;
  let rel;
  try { rel = decodeURIComponent(m[2] || 'index.html'); } catch { return send(400, 'bad path'); }
  if (rel.includes('\0')) return send(400, 'bad path');
  // Hidden and secret-looking files are never served (a page's script could read and send them).
  if (HIDDEN.test('/' + rel) || SECRET.test(rel)) return send(403, '이 파일은 보기로 열 수 없습니다 (숨김·설정 파일)');
  let real;
  try { real = await fsp.realpath(path.join(t.root, rel)); } catch { return send(404, '파일이 없습니다: ' + rel); }
  // after following links: the whole path inside the folder (a link named conf -> WEB-INF)
  if (HIDDEN.test(real.slice(t.root.length)) || SECRET.test(real.slice(t.root.length).replace(/^[\\/]/, ''))) return send(403, '이 파일은 보기로 열 수 없습니다 (숨김·설정 파일)');
  if (!(real === t.root || real.startsWith(t.root + path.sep)) || !inRoots(real)) return send(403, '이 폴더 밖의 파일은 열 수 없습니다');
  let st;
  try { st = await fsp.stat(real); } catch { return send(404, '파일이 없습니다'); }
  if (st.isDirectory()) { real = path.join(real, 'index.html'); try { st = await fsp.stat(real); } catch { return send(404, '이 폴더에 index.html이 없습니다'); } }
  const isHtml = /\.html?$/i.test(real);
  res.writeHead(200, {
    'Content-Type': TYPES[path.extname(real).toLowerCase()] || 'application/octet-stream',
    'Content-Length': st.size + (isHtml ? Buffer.byteLength(NO_RTC) : 0), 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
    // A page cannot send data out (fetch, forms, frames); pictures only from the folder or data:.
    // Outside requests only to well-known library CDNs and Google Fonts (a script URL elsewhere
    // could carry data out in its query).
    'Content-Security-Policy': "default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:; script-src 'self' 'unsafe-inline' 'unsafe-eval' https://cdn.jsdelivr.net https://unpkg.com https://cdnjs.cloudflare.com; style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net https://unpkg.com https://cdnjs.cloudflare.com https://fonts.googleapis.com; font-src 'self' data: https://fonts.gstatic.com https://cdn.jsdelivr.net; connect-src 'self'; img-src 'self' data: blob:; frame-src 'none'; form-action 'none'; base-uri 'self'",
  });
  if (req.method === 'HEAD') return res.end();
  // Pages: WebRTC (its STUN addresses) is another way out that CSP does not cover; switched off
  // before the page's own scripts run.
  if (/\.html?$/i.test(real)) { res.write(NO_RTC); }
  fs.createReadStream(real).pipe(res);
}

function start() {
  const srv = http.createServer((req, res) => { handle(req, res).catch((e) => { try { res.writeHead(500); res.end(String(e.message)); } catch { /* sent */ } }); });
  // A quick restart can find the old bridge still holding this port while it shuts down (seen
  // 2026-12-19 after a restart from the app: "보기" stayed dead until the next restart), so try
  // again for half a minute.
  let tries = 0;
  srv.on('error', (e) => {
    log('view server:', e.message);
    if (e.code === 'EADDRINUSE' && ++tries <= 30) setTimeout(() => srv.listen(PORT(), CONFIG.host), 1000).unref();
  });
  srv.listen(PORT(), CONFIG.host, () => log('view server on', `http://${CONFIG.host}:${PORT()}`));
  return srv;
}

module.exports = { viewUrl, start, PORT };
