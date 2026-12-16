// pocket-bridge: zip files for the file browser: make one from files and folders, and
// extract one into a new folder. Plain Node (zlib), no zip program needed. No zip64:
// files and archives up to 4 GB, 65535 entries.
'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const zlib = require('zlib');
const { pipeline } = require('stream/promises');
const { Transform } = require('stream');
const { CONFIG, HttpError, inRoots, safePath } = require('./core');

const MAX_ENTRIES = 65535;
const MAX_BYTES = 0xffffffff;
const MAX_EXTRACT_BYTES = 8 * 1024 * 1024 * 1024; // all files together (a zip bomb stops here)

// CRC-32 (zlib.crc32 from Node 22.2; a table on older Node).
let CRC_TABLE = null;
function crc32(buf, prev = 0) {
  if (zlib.crc32) return zlib.crc32(buf, prev);
  if (!CRC_TABLE) {
    CRC_TABLE = new Uint32Array(256);
    for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; CRC_TABLE[n] = c >>> 0; }
  }
  let c = (prev ^ 0xffffffff) >>> 0;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function dosTime(ms) {
  const d = new Date(ms);
  const year = Math.max(1980, d.getFullYear());
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}
function fromDos(date, time) {
  return new Date(((date >> 9) & 0x7f) + 1980, ((date >> 5) & 0xf) - 1, date & 0x1f, (time >> 11) & 0x1f, (time >> 5) & 0x3f, (time & 0x1f) * 2).getTime();
}

// Counts bytes and the CRC of what passes through.
class Meter extends Transform {
  constructor() { super(); this.crc = 0; this.size = 0; }
  _transform(chunk, enc, cb) { this.crc = crc32(chunk, this.crc); this.size += chunk.length; cb(null, chunk); }
}
class Counter extends Transform {
  constructor() { super(); this.size = 0; }
  _transform(chunk, enc, cb) { this.size += chunk.length; cb(null, chunk); }
}

// ---------------------------------------------------------------- make

// Files and folders under the sources, with their names inside the zip.
async function collect(sources, skip = new Set()) {
  const items = [];
  const walk = async (real, name, top) => {
    const st = await fsp.lstat(real);
    if (st.isSymbolicLink()) return; // links are left out (they could point anywhere)
    if (!top && st.isDirectory() && skip.has(path.basename(real))) return; // node_modules, .git ... (not a folder picked itself)
    if (st.isDirectory()) {
      items.push({ real, name: name + '/', dir: true, mtime: st.mtimeMs });
      const kids = await fsp.readdir(real);
      kids.sort();
      for (const k of kids) await walk(path.join(real, k), name + '/' + k, false);
    } else if (st.isFile()) {
      if (st.size > MAX_BYTES) throw new HttpError(400, 'a file is over 4 GB (not supported): ' + name);
      items.push({ real, name, dir: false, mtime: st.mtimeMs, size: st.size });
    }
    if (items.length > MAX_ENTRIES) throw new HttpError(400, 'too many files for one zip (over 65535)');
  };
  for (const src of sources) await walk(src, path.basename(src), true);
  return items;
}

function skipSet(exclude) {
  if (exclude == null) return new Set();
  if (!Array.isArray(exclude) || exclude.length > 50 || exclude.some((n) => typeof n !== 'string' || !n || /[/\0]/.test(n))) throw new HttpError(400, 'bad exclude');
  return new Set(exclude);
}

async function zipCreate({ paths, dest, exclude } = {}) {
  const skip = skipSet(exclude);
  if (!Array.isArray(paths) || !paths.length) throw new HttpError(400, 'paths required');
  const sources = [];
  for (const p of paths) sources.push(await safePath(p));
  const out = await safePath(dest, { mustExist: false });
  if (!/\.zip$/i.test(out)) throw new HttpError(400, 'the name must end in .zip');
  if (sources.some((s) => out === s || out.startsWith(s + '/'))) throw new HttpError(400, 'the zip cannot go inside what it packs');
  try { await fsp.lstat(out); throw new HttpError(409, 'already exists: ' + path.basename(out)); } catch (e) { if (e instanceof HttpError) throw e; }
  const items = await collect(sources, skip);
  const tmp = out + '.part-' + process.pid;
  const ws = fs.createWriteStream(tmp, { flags: 'wx' });
  let offset = 0;
  const write = (buf) => new Promise((resolve, reject) => { ws.write(buf, (e) => (e ? reject(e) : resolve())); offset += buf.length; });
  const central = [];
  try {
    for (const it of items) {
      const name = Buffer.from(it.name, 'utf8');
      const { time, date } = dosTime(it.mtime);
      const method = it.dir ? 0 : 8;
      const flags = 0x0800 | (it.dir ? 0 : 0x0008); // UTF-8 names; sizes after the data
      const at = offset;
      const lh = Buffer.alloc(30);
      lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(flags, 6); lh.writeUInt16LE(method, 8);
      lh.writeUInt16LE(time, 10); lh.writeUInt16LE(date, 12); lh.writeUInt16LE(name.length, 26);
      await write(Buffer.concat([lh, name]));
      let crc = 0; let csize = 0; let usize = 0;
      if (!it.dir) {
        const meter = new Meter(); const counter = new Counter();
        const deflate = zlib.createDeflateRaw({ level: 6 });
        counter.on('data', (c) => { offset += c.length; });
        counter.pipe(ws, { end: false }); // pipe keeps the write stream's back-pressure
        const ended = new Promise((resolve) => counter.once('end', resolve)); // every chunk handed to ws
        await pipeline(fs.createReadStream(it.real), meter, deflate, counter);
        await ended;
        counter.unpipe(ws);
        crc = meter.crc >>> 0; usize = meter.size; csize = counter.size;
        if (offset > MAX_BYTES) throw new HttpError(400, 'the zip would be over 4 GB (not supported)');
        const dd = Buffer.alloc(16);
        dd.writeUInt32LE(0x08074b50, 0); dd.writeUInt32LE(crc, 4); dd.writeUInt32LE(csize, 8); dd.writeUInt32LE(usize, 12);
        await write(dd);
      }
      const ch = Buffer.alloc(46);
      ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(0x031e, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(flags, 8); ch.writeUInt16LE(method, 10);
      ch.writeUInt16LE(time, 12); ch.writeUInt16LE(date, 14); ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(csize, 20); ch.writeUInt32LE(usize, 24);
      ch.writeUInt16LE(name.length, 28);
      ch.writeUInt32LE((((it.dir ? 0o40755 : 0o100644) << 16) | (it.dir ? 0x10 : 0)) >>> 0, 38); // unix mode + DOS dir bit
      ch.writeUInt32LE(at, 42);
      central.push(Buffer.concat([ch, name]));
    }
    const cdAt = offset;
    const cd = Buffer.concat(central);
    await write(cd);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(items.length, 8); end.writeUInt16LE(items.length, 10);
    end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(cdAt, 16);
    await write(end);
    await new Promise((resolve, reject) => ws.end((e) => (e ? reject(e) : resolve())));
    await fsp.rename(tmp, out);
  } catch (e) {
    ws.destroy();
    await fsp.rm(tmp, { force: true });
    throw e;
  }
  const st = await fsp.stat(out);
  return { path: out, entries: items.length, files: items.filter((i) => !i.dir).length, size: st.size };
}

// ---------------------------------------------------------------- read / extract

const UTF8 = new TextDecoder('utf-8', { fatal: true });
let KO = null; try { KO = new TextDecoder('euc-kr'); } catch { /* small ICU */ }
// Zips made on Korean Windows store names in CP949 without the UTF-8 flag.
function decodeName(buf, utf8Flag) {
  if (utf8Flag) return buf.toString('utf8');
  try { return UTF8.decode(buf); } catch { return KO ? KO.decode(buf) : buf.toString('latin1'); }
}

async function readEntries(fh, size) {
  const tail = Math.min(size, 22 + 65535);
  const buf = Buffer.alloc(tail);
  await fh.read(buf, 0, tail, size - tail);
  let at = -1;
  for (let i = tail - 22; i >= 0; i--) if (buf.readUInt32LE(i) === 0x06054b50) { at = i; break; }
  if (at < 0) throw new HttpError(400, 'not a zip file (or a damaged one)');
  const count = buf.readUInt16LE(at + 10);
  const cdSize = buf.readUInt32LE(at + 12);
  const cdAt = buf.readUInt32LE(at + 16);
  if (count === 0xffff || cdAt === 0xffffffff) throw new HttpError(400, 'zip64 files are not supported');
  if (cdAt + cdSize > size) throw new HttpError(400, 'damaged zip (central directory)');
  const cd = Buffer.alloc(cdSize);
  await fh.read(cd, 0, cdSize, cdAt);
  const entries = [];
  let p = 0;
  for (let n = 0; n < count; n++) {
    if (cd.readUInt32LE(p) !== 0x02014b50) throw new HttpError(400, 'damaged zip (entry ' + n + ')');
    const flags = cd.readUInt16LE(p + 8);
    const e = {
      flags, method: cd.readUInt16LE(p + 10), time: cd.readUInt16LE(p + 12), date: cd.readUInt16LE(p + 14),
      crc: cd.readUInt32LE(p + 16), csize: cd.readUInt32LE(p + 20), usize: cd.readUInt32LE(p + 24),
      external: cd.readUInt32LE(p + 38), offset: cd.readUInt32LE(p + 42),
    };
    const nl = cd.readUInt16LE(p + 28); const xl = cd.readUInt16LE(p + 30); const cl = cd.readUInt16LE(p + 32);
    e.name = decodeName(cd.subarray(p + 46, p + 46 + nl), flags & 0x0800).replace(/\\/g, '/');
    e.dir = e.name.endsWith('/');
    e.link = ((e.external >>> 16) & 0o170000) === 0o120000;
    entries.push(e);
    p += 46 + nl + xl + cl;
  }
  return entries;
}

// A name inside the zip -> a path under base, or null when it would land outside (zip slip).
function safeJoin(base, name) {
  const parts = name.split('/').filter((s) => s && s !== '.');
  if (!parts.length || parts.some((s) => s === '..' || s.includes('\0')) || /^[a-zA-Z]:/.test(parts[0])) return null;
  const out = path.join(base, ...parts);
  return out.startsWith(base + '/') ? out : null;
}

async function zipList(p) {
  const real = await safePath(p);
  const fh = await fsp.open(real, 'r');
  try {
    const entries = await readEntries(fh, (await fh.stat()).size);
    return {
      path: real, count: entries.length, size: entries.reduce((s, e) => s + e.usize, 0),
      encrypted: entries.some((e) => e.flags & 1),
      entries: entries.slice(0, 500).map((e) => ({ name: e.name, dir: e.dir, size: e.usize })),
    };
  } finally { await fh.close(); }
}

// Into a new folder beside the zip ("name", or "name (2)" when taken).
async function zipExtract({ path: p, dest } = {}) {
  const real = await safePath(p);
  const fh = await fsp.open(real, 'r');
  const size = (await fh.stat()).size;
  let made = null;
  try {
    const entries = await readEntries(fh, size);
    if (entries.some((e) => e.flags & 1)) throw new HttpError(400, 'password-protected zips are not supported');
    const bad = entries.find((e) => e.method !== 0 && e.method !== 8);
    if (bad) throw new HttpError(400, 'unsupported compression in ' + bad.name + ' (method ' + bad.method + ')');
    const total = entries.reduce((s, e) => s + e.usize, 0);
    if (total > MAX_EXTRACT_BYTES) throw new HttpError(400, 'the files would take over 8 GB');
    const dir = await safePath(dest, { mustExist: false });
    if (!inRoots(dir)) throw new HttpError(403, 'outside allowed roots: ' + dir);
    await fsp.mkdir(dir).catch((e) => { throw e.code === 'EEXIST' ? new HttpError(409, 'already exists: ' + path.basename(dir)) : e; }); // a new folder: nothing in it is overwritten
    made = dir;
    // Everything under one top folder ("proj/...") goes straight into dir: no dir/proj/ nesting.
    const tops = new Set(entries.map((e) => e.name.replace(/^\/+/, '').split('/')[0]));
    const strip = tops.size === 1 && entries.every((e) => e.name.replace(/^\/+/, '').includes('/')) ? [...tops][0] + '/' : '';
    let files = 0; let skipped = 0;
    for (const e of entries) {
      const rel = strip ? e.name.replace(/^\/+/, '').slice(strip.length) : e.name;
      if (!rel) continue; // the top folder itself
      const out = safeJoin(dir, rel);
      if (!out || e.link) { skipped++; continue; } // outside the folder, or a symbolic link
      if (e.dir) { await fsp.mkdir(out, { recursive: true }); continue; }
      await fsp.mkdir(path.dirname(out), { recursive: true });
      const lh = Buffer.alloc(30);
      await fh.read(lh, 0, 30, e.offset);
      if (lh.readUInt32LE(0) !== 0x04034b50) throw new HttpError(400, 'damaged zip (' + e.name + ')');
      const start = e.offset + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28);
      const src = fs.createReadStream(real, { start, end: start + e.csize - 1 });
      const meter = new Meter();
      const steps = [src];
      if (e.method === 8) steps.push(zlib.createInflateRaw());
      if (e.csize === 0) steps.length = 0; // empty file: nothing to read
      if (steps.length) await pipeline(...steps, meter, fs.createWriteStream(out, { flags: 'wx' }));
      else await fsp.writeFile(out, '', { flag: 'wx' });
      if (steps.length && ((meter.crc >>> 0) !== e.crc || meter.size !== e.usize)) throw new HttpError(400, 'damaged zip: ' + e.name + ' does not match its checksum');
      const t = fromDos(e.date, e.time);
      await fsp.utimes(out, t / 1000, t / 1000).catch(() => {});
      files++;
    }
    return { path: dir, files, skipped, unwrapped: strip ? strip.slice(0, -1) : null };
  } catch (e) {
    if (made) await fsp.rm(made, { recursive: true, force: true }); // no half-extracted folder
    throw e;
  } finally { await fh.close(); }
}

// For the share sheet: a zip of folders in <inbox>/shared, which keeps them a day.
const SHARE_KEEP_MS = 24 * 3600 * 1000;
async function zipForShare({ paths, name, exclude } = {}) {
  const dir = path.join(CONFIG.inbox, 'shared');
  await fsp.mkdir(dir, { recursive: true });
  const old = Date.now() - SHARE_KEEP_MS;
  for (const f of await fsp.readdir(dir)) {
    const full = path.join(dir, f);
    try { if ((await fsp.lstat(full)).mtimeMs < old) await fsp.rm(full, { recursive: true, force: true }); } catch { /* gone */ }
  }
  let base = String(name || 'shared').replace(/[/\0]/g, '_').replace(/\.zip$/i, '').slice(0, 120) || 'shared';
  let file = base + '.zip';
  for (let n = 2; await fsp.lstat(path.join(dir, file)).then(() => true, () => false); n++) file = `${base} (${n}).zip`;
  return zipCreate({ paths, dest: path.join(dir, file), exclude });
}

module.exports = { zipCreate, zipExtract, zipList, zipForShare, crc32, safeJoin };
