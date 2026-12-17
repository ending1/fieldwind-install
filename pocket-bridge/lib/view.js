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
const SECRET = /(^|[\\/])(WEB-INF|META-INF)([\\/]|$)|\.(properties|pem|key|p12|pfx|jks|keystore|kdbx|env|ini|conf|cfg|yml|yaml|toml|sqlite|db)$|(^|[\\/])(id_(rsa|ed25519|ecdsa)|credentials[^\\/]*|secrets?[^\\/]*)$/i;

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
  if (HIDDEN.test(real.slice(t.root.length)) || SECRET.test(path.basename(real))) return send(403, '이 파일은 보기로 열 수 없습니다 (숨김·설정 파일)');
  if (!(real === t.root || real.startsWith(t.root + path.sep)) || !inRoots(real)) return send(403, '이 폴더 밖의 파일은 열 수 없습니다');
  let st;
  try { st = await fsp.stat(real); } catch { return send(404, '파일이 없습니다'); }
  if (st.isDirectory()) { real = path.join(real, 'index.html'); try { st = await fsp.stat(real); } catch { return send(404, '이 폴더에 index.html이 없습니다'); } }
  res.writeHead(200, {
    'Content-Type': TYPES[path.extname(real).toLowerCase()] || 'application/octet-stream',
    'Content-Length': st.size, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
    // Scripts may come from CDNs, but a page cannot send data out (fetch, forms) or load other
    // pages in frames; pictures only from the folder or data:.
    'Content-Security-Policy': "default-src 'self' https: 'unsafe-inline' 'unsafe-eval' data: blob:; connect-src 'self'; img-src 'self' data: blob:; frame-src 'none'; form-action 'none'; base-uri 'self'",
  });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(real).pipe(res);
}

function start() {
  const srv = http.createServer((req, res) => { handle(req, res).catch((e) => { try { res.writeHead(500); res.end(String(e.message)); } catch { /* sent */ } }); });
  srv.on('error', (e) => log('view server:', e.message));
  srv.listen(PORT(), CONFIG.host, () => log('view server on', `http://${CONFIG.host}:${PORT()}`));
  return srv;
}

module.exports = { viewUrl, start, PORT };
