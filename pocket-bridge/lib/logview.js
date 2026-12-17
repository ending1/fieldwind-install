// pocket-bridge: Big text files (server logs of hundreds of MB): read a slice by byte range,
// cut at line breaks, and search the whole file line by line without loading it.
'use strict';

const fs = require('fs');
const fsp = fs.promises;
const { HttpError, safePath } = require('./core');
const Legacy = require('./legacy');

const MAX_SLICE = 1024 * 1024;
const GREP_MAX_MS = 25000;
const UTF8 = new TextDecoder('utf-8', { fatal: true });

function decode(buf) {
  try { return { text: UTF8.decode(buf), enc: 'utf-8' }; } catch { /* old Korean logs */ }
  try { return { text: Legacy.decodeEucKr(buf, true), enc: 'euc-kr' }; } catch { return { text: buf.toString('utf8'), enc: 'utf-8?' }; }
}

// from < 0: the last -from bytes. The slice starts after a line break (unless at 0) and ends
// at one (unless at the end), so lines are never cut in half.
async function fsRange(p, from, len) {
  const real = await safePath(p);
  const st = await fsp.stat(real);
  if (!st.isFile()) throw new HttpError(400, 'not a file');
  len = Math.max(1, Math.min(Number(len) || 256 * 1024, MAX_SLICE));
  let start = Number(from);
  if (!Number.isFinite(start)) start = 0;
  if (start < 0) start = Math.max(0, st.size + start);
  start = Math.min(start, st.size);
  const fh = await fsp.open(real, 'r');
  try {
    const want = Math.min(len + 1, st.size - start);
    const buf = Buffer.alloc(Math.max(0, want));
    const { bytesRead } = await fh.read(buf, 0, buf.length, start);
    let a = 0; let b = bytesRead;
    if (start > 0) { // first line may be a tail: drop it, unless the byte before is a break
      const prev = Buffer.alloc(1);
      await fh.read(prev, 0, 1, start - 1);
      if (prev[0] !== 0x0a) { const nl = buf.indexOf(0x0a); a = nl < 0 ? b : nl + 1; }
    }
    if (start + b < st.size) { const nl = buf.lastIndexOf(0x0a, b - 1); if (nl >= a) b = nl + 1; }
    const { text, enc } = decode(buf.subarray(a, b));
    return { path: real, size: st.size, mtime: st.mtimeMs, from: start + a, to: start + b, enc, text };
  } finally { await fh.close(); }
}

// Lines that contain q (case-insensitive) or match it as a regex: [{ line, offset, text }].
async function fsGrep(p, q, { regex = false, max = 1000 } = {}) {
  if (typeof q !== 'string' || !q) throw new HttpError(400, 'q required');
  const real = await safePath(p);
  let test;
  if (regex) {
    let re; try { re = new RegExp(q, 'i'); } catch (e) { throw new HttpError(400, 'bad regex: ' + e.message); }
    test = (s) => re.test(s);
  } else { const low = q.toLowerCase(); test = (s) => s.toLowerCase().includes(low); }
  max = Math.max(1, Math.min(Number(max) || 1000, 5000));
  const hits = [];
  const until = Date.now() + GREP_MAX_MS;
  let lineNo = 0; let offset = 0; let rest = Buffer.alloc(0); let partial = false; let enc = null;
  const rs = fs.createReadStream(real, { highWaterMark: 256 * 1024 });
  const take = (lineBuf, at) => {
    lineNo++;
    if (!enc) enc = decode(lineBuf).enc === 'euc-kr' ? 'euc-kr' : null;
    const text = enc === 'euc-kr' ? Legacy.decodeEucKr(lineBuf) : lineBuf.toString('utf8');
    if (test(text)) hits.push({ line: lineNo, offset: at, text: text.replace(/\r$/, '').slice(0, 500) });
  };
  try {
    for await (const chunk of rs) {
      let buf = rest.length ? Buffer.concat([rest, chunk]) : chunk;
      let base = offset - rest.length;
      let s = 0;
      for (let i = buf.indexOf(0x0a); i >= 0; i = buf.indexOf(0x0a, s)) {
        take(buf.subarray(s, i), base + s);
        s = i + 1;
        if (hits.length >= max) break;
      }
      offset += chunk.length;
      rest = Buffer.from(buf.subarray(s));
      if (hits.length >= max || Date.now() > until) { partial = true; break; }
      if (rest.length > 4 * 1024 * 1024) { take(rest, offset - rest.length); rest = Buffer.alloc(0); } // one giant line
    }
    if (!partial && rest.length) take(rest, offset - rest.length);
  } finally { rs.destroy(); }
  return { path: real, hits, lines: partial ? null : lineNo, partial };
}

module.exports = { fsRange, fsGrep };
