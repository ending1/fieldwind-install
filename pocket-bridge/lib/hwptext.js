// HWP 5.0 / HWPX text, standalone: no bridge modules (lib/doctext.js uses it in the bridge;
// the fw-doc command is this file with a small main appended, so Claude can read HWP itself).
//   HWP 5.0  an OLE2 compound file: FileHeader (flags) + BodyText/SectionN streams of records;
//            a paragraph's text is the PARA_TEXT record (UTF-16LE with inline controls).
//   HWPX     a zip: Contents/sectionN.xml (<hp:p> paragraphs, <hp:t> runs).
// Reading is text only: no layout, pictures or styles. Tables read as rows, cells joined with " | ".
// fillHwpx (at the end) writes a filled-in copy of an HWPX form.
'use strict';

const zlib = require('zlib');
const { promisify } = require('util');
// Texts: in the bridge, lib/i18n.js answers in the phone's language; alone (fw-doc), Korean.
const tr = (() => {
  try { return require('./i18n').tr; } catch {
    return (ko, vars) => (vars ? ko.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m)) : ko);
  }
})();

const inflateRaw = promisify(zlib.inflateRaw);
const MAX_STREAM = 16 * 1024 * 1024; // one inflated section (a phone)
const MAX_CHARS = 2 * 1024 * 1024;   // text sent to the app

class DocError extends Error {}

// ---------------------------------------------------------------- compound file (OLE2 / CFB)
const CFB_SIG = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const END = 0xfffffffe; const FREE = 0xffffffff;

function cfbOpen(buf) {
  if (buf.length < 512 || !buf.subarray(0, 8).equals(CFB_SIG)) throw new DocError(tr('OLE2 파일이 아닙니다'));
  const shift = buf.readUInt16LE(30); const miniShift = buf.readUInt16LE(32);
  // the format fixes these: 512 or 4096-byte sectors, 64-byte mini sectors, mini streams under 4096 bytes
  if ((shift !== 9 && shift !== 12) || miniShift !== 6 || buf.readUInt32LE(56) !== 4096) throw new DocError(tr('파일 구조가 올바르지 않습니다 (섹터 크기)'));
  const ss = 1 << shift; const ms = 1 << miniShift;
  const nSectors = Math.floor((buf.length - ss) / ss) + 1; // the last sector may be short
  const sector = (n) => {
    if (n >= nSectors) throw new DocError(tr('파일이 잘렸거나 손상되었습니다'));
    const at = (n + 1) * ss; return buf.subarray(at, Math.min(at + ss, buf.length));
  };
  // FAT sectors: 109 in the header, the rest in the DIFAT chain
  // (no more than the header's count and the file's sectors, no repeats: the FAT is sized from this list)
  const fatSecs = []; const fatSeen = new Set();
  const maxFat = Math.min(buf.readUInt32LE(44), nSectors);
  const addFat = (s) => { if (s !== FREE && s !== END && s < nSectors && !fatSeen.has(s) && fatSecs.length < maxFat) { fatSeen.add(s); fatSecs.push(s); } };
  for (let i = 0; i < 109; i++) addFat(buf.readUInt32LE(76 + i * 4));
  let dif = buf.readUInt32LE(68); const seen = new Set();
  while (dif !== END && dif !== FREE && !seen.has(dif) && fatSecs.length < maxFat) {
    seen.add(dif); const b = sector(dif);
    for (let i = 0; i < ss / 4 - 1; i++) addFat(b.readUInt32LE(i * 4));
    dif = b.readUInt32LE(ss - 4);
  }
  const fat = new Uint32Array(fatSecs.length * (ss / 4));
  fatSecs.forEach((s, k) => { const b = sector(s); for (let i = 0; i * 4 + 4 <= b.length; i++) fat[k * (ss / 4) + i] = b.readUInt32LE(i * 4); });
  const chain = (start, table, limit) => {
    const out = []; const was = new Set();
    for (let s = start; s !== END && s !== FREE && s < table.length; s = table[s]) {
      if (was.has(s) || out.length > limit) throw new DocError(tr('파일 구조가 손상되었습니다 (순환)'));
      was.add(s); out.push(s);
    }
    return out;
  };
  const readChain = (start, size) => {
    const parts = chain(start, fat, size == null ? nSectors : Math.min(nSectors, Math.ceil(size / ss) + 1)).map(sector);
    const b = Buffer.concat(parts);
    return size == null ? b : b.subarray(0, size);
  };
  // directory: 128-byte entries
  const dirBuf = readChain(buf.readUInt32LE(48));
  const entries = [];
  for (let off = 0; off + 128 <= dirBuf.length; off += 128) {
    const nameLen = dirBuf.readUInt16LE(off + 64);
    entries.push({
      name: dirBuf.subarray(off, off + Math.max(0, Math.min(64, nameLen) - 2)).toString('utf16le'),
      type: dirBuf[off + 66], left: dirBuf.readUInt32LE(off + 68), right: dirBuf.readUInt32LE(off + 72), child: dirBuf.readUInt32LE(off + 76),
      start: dirBuf.readUInt32LE(off + 116), size: dirBuf.readUInt32LE(off + 120),
    });
  }
  if (!entries.length || entries[0].type !== 5) throw new DocError(tr('파일 구조가 올바르지 않습니다 (루트 없음)'));
  const cutoff = 4096;
  let mini = null; let miniFat = null;
  const miniStream = () => {
    if (!mini) {
      mini = readChain(entries[0].start, entries[0].size);
      const mf = readChain(buf.readUInt32LE(60));
      miniFat = new Uint32Array(Math.floor(mf.length / 4)); for (let i = 0; i < miniFat.length; i++) miniFat[i] = mf.readUInt32LE(i * 4);
    }
    return mini;
  };
  // full paths, walking the sibling trees with a guard against loops
  const paths = new Map(); const visited = new Set();
  const walk = (i, prefix, depth) => {
    const stack = [i];
    while (stack.length) {
      const k = stack.pop();
      if (k === FREE || k >= entries.length || visited.has(k) || depth > 32) continue;
      visited.add(k); const e = entries[k];
      stack.push(e.left, e.right);
      const p = prefix + '/' + e.name;
      paths.set(p.toLowerCase(), k);
      if (e.type === 1) walk(e.child, p, depth + 1);
    }
  };
  walk(entries[0].child, '', 0);
  const read = (k) => {
    const e = entries[k];
    if (e.size > buf.length * 2 && e.size > MAX_STREAM) throw new DocError(tr('파일 구조가 손상되었습니다 (크기)'));
    if (e.size < cutoff) {
      const m = miniStream();
      const parts = chain(e.start, miniFat, Math.min(Math.ceil(m.length / ms), Math.ceil(e.size / ms)) + 1).map((s) => m.subarray(s * ms, s * ms + ms));
      return Buffer.concat(parts).subarray(0, e.size);
    }
    return readChain(e.start, e.size);
  };
  return {
    has: (p) => paths.has(p.toLowerCase()),
    key: (p) => { const e = entries[paths.get(p.toLowerCase())]; return e ? `${e.start}:${e.size}` : null; }, // same data twice?
    get: (p) => (paths.has(p.toLowerCase()) ? read(paths.get(p.toLowerCase())) : null),
    list: () => [...paths.keys()],
  };
}

// ---------------------------------------------------------------- HWP 5.0
const TAG = { PARA_HEADER: 66, PARA_TEXT: 67, CTRL_HEADER: 71, LIST_HEADER: 72, TABLE: 77 };

// UTF-16LE with controls: 0, 10 (line break), 13 (paragraph end), 24-31 take one code unit; the others take 8.
function paraText(b) {
  let s = '';
  for (let i = 0; i + 1 < b.length;) {
    const c = b.readUInt16LE(i);
    if (c >= 32) { s += String.fromCharCode(c); i += 2; continue; }
    if (c === 0 || c === 10 || c === 13 || (c >= 24 && c <= 31)) {
      s += c === 10 ? '\n' : c === 24 ? '-' : c === 30 || c === 31 ? ' ' : ''; // 24 hyphen, 30 bound space, 31 fixed-width space
      i += 2; continue;
    }
    if (c === 9) s += '\t';
    i += 16;
  }
  return s;
}

// The records of one section: paragraphs in order; a table becomes one line per row.
function sectionLines(data) {
  const out = [];
  const tables = []; // open tables, innermost last: { level, cells: [{ row, col, lines }] }
  const sink = () => (tables.length && tables[tables.length - 1].cell ? tables[tables.length - 1].cell.lines : out);
  const closeTable = () => {
    const t = tables.pop();
    const rows = new Map();
    for (const c of t.cells) { if (!rows.has(c.row)) rows.set(c.row, []); rows.get(c.row).push(c); }
    const lines = [...rows.keys()].sort((a, b) => a - b)
      .map((r) => rows.get(r).sort((a, b) => a.col - b.col).map((c) => c.lines.join(' ').replace(/\s+/g, ' ').trim()).join(' | '))
      .filter((l) => l.replace(/[\s|]/g, ''));
    const to = sink();
    for (const l of lines) to.push(l);
  };
  for (let off = 0; off + 4 <= data.length;) {
    const h = data.readUInt32LE(off); off += 4;
    const tag = h & 0x3ff; const level = (h >>> 10) & 0x3ff;
    let size = (h >>> 20) & 0xfff;
    if (size === 0xfff) { if (off + 4 > data.length) break; size = data.readUInt32LE(off); off += 4; }
    if (off + size > data.length) break;
    const body = data.subarray(off, off + size); off += size;
    while (tables.length && level < tables[tables.length - 1].level) closeTable();
    const top = tables[tables.length - 1];
    if (tag === TAG.TABLE) { tables.push({ level, cells: [], cell: null }); continue; }
    if (tag === TAG.LIST_HEADER && top && level === top.level && body.length >= 12) {
      top.cell = { col: body.readUInt16LE(8), row: body.readUInt16LE(10), lines: [] };
      top.cells.push(top.cell);
      continue;
    }
    if (tag === TAG.PARA_HEADER && !top) out.push(null); // a paragraph starts (empty ones keep the spacing)
    if (tag === TAG.PARA_TEXT) {
      const t = paraText(body);
      const to = sink();
      if (to === out && out.length && out[out.length - 1] === null) out.pop();
      for (const l of t.split('\n')) to.push(l.replace(/\t/g, '    ').trimEnd());
    }
  }
  while (tables.length) closeTable();
  return out.map((l) => (l === null ? '' : l));
}

async function hwpText(buf) {
  const cfb = cfbOpen(buf);
  const head = cfb.get('/FileHeader');
  if (!head || !head.subarray(0, 17).toString('latin1').startsWith('HWP Document File')) throw new DocError(tr('한글(HWP 5.0) 문서가 아닙니다'));
  const flags = head.readUInt32LE(36);
  if (flags & 0x2) throw new DocError(tr('암호가 걸린 한글 문서는 글자로 볼 수 없습니다'));
  if (flags & 0x4) throw new DocError(tr('배포용(복사 방지) 한글 문서는 글자로 볼 수 없습니다'));
  const sections = cfb.list().filter((p) => /^\/bodytext\/section\d+$/.test(p)).sort((a, b) => Number(/\d+$/.exec(a)[0]) - Number(/\d+$/.exec(b)[0]));
  if (!sections.length) throw new DocError(tr('한글 문서에서 본문을 찾지 못했습니다'));
  const out = collector(); const done = new Set();
  for (const s of sections) {
    if (out.full) break;
    if (done.has(cfb.key(s))) continue; // two entries over the same data: read once
    done.add(cfb.key(s));
    let data = cfb.get(s);
    if (flags & 0x1) {
      try { data = await inflateRaw(data, { maxOutputLength: MAX_STREAM }); } catch (e) { throw new DocError(tr('한글 본문 압축을 풀지 못했습니다') + ': ' + e.message); }
    }
    out.section(sectionLines(data));
  }
  return { format: 'HWP', lines: out.lines, truncated: out.full };
}

// Lines of all sections, a blank line between sections, stopping once MAX_CHARS is reached.
function collector() {
  const c = { lines: [], chars: 0, full: false };
  c.section = (lines) => {
    if (c.lines.length) c.lines.push('');
    for (const l of lines) {
      if (c.chars + l.length + 1 > MAX_CHARS) { c.lines.push(l.slice(0, Math.max(0, MAX_CHARS - c.chars))); c.full = true; return; }
      c.lines.push(l); c.chars += l.length + 1;
    }
  };
  return c;
}

// ---------------------------------------------------------------- zip / HWPX
function zipOpen(buf) {
  const from = Math.max(0, buf.length - 65557);
  let eocd = -1;
  for (let i = buf.length - 22; i >= from; i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new DocError(tr('ZIP 파일 구조를 찾지 못했습니다'));
  const count = buf.readUInt16LE(eocd + 10); let p = buf.readUInt32LE(eocd + 16);
  if (p === 0xffffffff || count === 0xffff) throw new DocError(tr('ZIP64 파일은 지원하지 않습니다'));
  const files = new Map();
  for (let n = 0; n < count && p + 46 <= buf.length; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10); const csize = buf.readUInt32LE(p + 20); const usize = buf.readUInt32LE(p + 24);
    const nl = buf.readUInt16LE(p + 28); const xl = buf.readUInt16LE(p + 30); const cl = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    files.set(buf.subarray(p + 46, p + 46 + nl).toString('utf8'), { method, csize, usize, local });
    p += 46 + nl + xl + cl;
  }
  const get = async (name) => {
    const f = files.get(name);
    if (!f) return null;
    if (f.local + 30 > buf.length || buf.readUInt32LE(f.local) !== 0x04034b50) throw new DocError(tr('ZIP 항목이 손상되었습니다'));
    const at = f.local + 30 + buf.readUInt16LE(f.local + 26) + buf.readUInt16LE(f.local + 28);
    const raw = buf.subarray(at, at + f.csize);
    if (f.method === 0) return raw;
    if (f.method !== 8) throw new DocError(tr('지원하지 않는 ZIP 압축 방식입니다'));
    try { return await inflateRaw(raw, { maxOutputLength: MAX_STREAM }); } catch (e) { throw new DocError(tr('ZIP 항목을 풀지 못했습니다') + ': ' + e.message); }
  };
  return { names: () => [...files.keys()], get, key: (name) => (files.has(name) ? files.get(name).local : null) };
}

const xmlText = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Math.min(Number(n), 0x10ffff))).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(Math.min(parseInt(n, 16), 0x10ffff))).replace(/&amp;/g, '&');
// A section's lines, in one pass over the tags: paragraphs (<hp:p>) collect the text of their
// <hp:t> runs; a table (<hp:tbl>, maybe nested) becomes one line per row inside the paragraph that holds it.
function hwpxLines(xml) {
  const out = [];
  const paras = []; // open paragraphs: { text, depth } (depth: tables open when it started)
  const tables = []; // open tables: { rows: [[cellText]], row, cell }
  let inT = 0;
  const addText = (s) => { if (paras.length) paras[paras.length - 1].text += s; };
  for (const m of xml.matchAll(/<(\/?)([\w:.-]+)([^<>]*)>|([^<]+)/g)) { // [^<>]: a stray < fails at the next one, no rescans
    if (m[4] != null) { if (inT) addText(xmlText(m[4])); continue; }
    const close = m[1] === '/'; const name = m[2]; const selfClose = m[3].endsWith('/');
    const top = tables[tables.length - 1];
    switch (name) {
      case 'hp:t': if (!selfClose) inT += close ? (inT ? -1 : 0) : 1; break;
      case 'hp:tab': if (!close) addText('\t'); break;
      case 'hp:lineBreak': if (!close) addText('\n'); break;
      case 'hp:nbSpace': case 'hp:fwSpace': if (!close) addText(' '); break;
      case 'hp:hyphen': if (!close) addText('-'); break;
      case 'hp:p':
        if (!close && !selfClose) paras.push({ text: '', depth: tables.length });
        else if (close && paras.length) {
          const p = paras.pop();
          if (p.depth > 0 && tables[p.depth - 1] && tables[p.depth - 1].cell) tables[p.depth - 1].cell.push(p.text);
          else if (p.depth === 0) for (const l of p.text.split('\n')) out.push(l);
        }
        break;
      case 'hp:tbl':
        if (!close && !selfClose) tables.push({ rows: [], row: null, cell: null });
        else if (close && tables.length) {
          const t = tables.pop();
          const lines = t.rows.map((r) => r.join(' | ')).filter((l) => l.replace(/[\s|]/g, ''));
          if (lines.length) addText('\n' + lines.join('\n') + '\n');
        }
        break;
      case 'hp:tr': if (top && !close && !selfClose) { top.row = []; top.rows.push(top.row); } break;
      case 'hp:tc':
        if (top && top.row && !close && !selfClose) top.cell = [];
        else if (top && top.row && close && top.cell) { top.row.push(top.cell.join(' ').replace(/\s+/g, ' ').trim()); top.cell = null; }
        break;
      default:
    }
  }
  return out.map((l) => l.replace(/\t/g, '    ').trimEnd());
}

async function hwpxText(buf) {
  const z = zipOpen(buf);
  const names = z.names().filter((n) => /^Contents\/section\d+\.xml$/i.test(n)).sort((a, b) => Number(/(\d+)\.xml$/i.exec(a)[1]) - Number(/(\d+)\.xml$/i.exec(b)[1]));
  if (!names.length) throw new DocError(tr('한글(HWPX) 문서에서 본문을 찾지 못했습니다'));
  const out = collector(); const done = new Set();
  for (const n of names) {
    if (out.full) break;
    if (done.has(z.key(n))) continue;
    done.add(z.key(n));
    out.section(hwpxLines((await z.get(n)).toString('utf8')));
  }
  return { format: 'HWPX', lines: out.lines, truncated: out.full };
}

// ---------------------------------------------------------------- entry
// Empty lines: at most one in a row, none at the ends.
function tidy(lines) {
  const out = [];
  for (const l of lines) { if (!l.trim()) { if (out.length && out[out.length - 1] !== '') out.push(''); } else out.push(l); }
  while (out.length && out[out.length - 1] === '') out.pop();
  return out;
}

async function textOf(buf) {
  if (buf.subarray(0, 8).equals(CFB_SIG)) return hwpText(buf);
  if (buf.length >= 4 && buf.readUInt32LE(0) === 0x04034b50) return hwpxText(buf);
  if (buf.subarray(0, 17).toString('latin1') === 'HWP Document File') throw new DocError(tr('HWP 3.0 이하 형식은 글자로 볼 수 없습니다'));
  throw new DocError(tr('한글 문서(HWP, HWPX) 형식이 아닙니다. 문서보안(DRM)으로 암호화된 파일일 수 있습니다'));
}


// ---------------------------------------------------------------- HWPX fill (a copy with text put in)
// For office forms: the original stays, a copy gets the text; layout, fonts and borders are the
// form's own (only <hp:t> text changes; a changed paragraph drops its cached line layout
// <hp:linesegarray>, which the word processor computes again on opening).
//   cells   { "성명": "홍길동" }   the table cell right of the cell that reads "성명" (spaces and ":"
//                                  ignored), by the cells' own addresses (merged cells counted)
//   below   { "비고": "…" }        the cell below the label cell instead
//   replace { "○○○": "홍길동" }    text in paragraphs, also across runs of different character
//                                  styles (a placeholder typed in two goes); every place it appears
const xmlEsc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const labelKey = (s) => String(s).replace(/[\s:：]+/g, '');
let CRC_T = null;
function crc32(buf) {
  if (!CRC_T) { CRC_T = new Int32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; CRC_T[n] = c; } }
  let c = -1; for (let i = 0; i < buf.length; i++) c = CRC_T[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
// every entry with what is needed to write it again unchanged (order kept: mimetype stays first)
function zipEntries(buf) {
  const from = Math.max(0, buf.length - 65557); let eocd = -1;
  for (let i = buf.length - 22; i >= from; i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new DocError(tr('ZIP 파일 구조를 찾지 못했습니다'));
  const count = buf.readUInt16LE(eocd + 10); let p = buf.readUInt32LE(eocd + 16);
  if (p === 0xffffffff || count === 0xffff) throw new DocError(tr('ZIP64 파일은 지원하지 않습니다'));
  const out = [];
  for (let n = 0; n < count; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new DocError(tr('ZIP 항목이 손상되었습니다'));
    const nl = buf.readUInt16LE(p + 28); const xl = buf.readUInt16LE(p + 30); const cl = buf.readUInt16LE(p + 32);
    const e = { verMade: buf.readUInt16LE(p + 4), flags: buf.readUInt16LE(p + 8) & ~0x08, method: buf.readUInt16LE(p + 10), time: buf.readUInt16LE(p + 12), date: buf.readUInt16LE(p + 14),
      crc: buf.readUInt32LE(p + 16), csize: buf.readUInt32LE(p + 20), usize: buf.readUInt32LE(p + 24), extAttr: buf.readUInt32LE(p + 38), nameBuf: Buffer.from(buf.subarray(p + 46, p + 46 + nl)) };
    e.name = e.nameBuf.toString('utf8');
    const local = buf.readUInt32LE(p + 42);
    if (local + 30 > buf.length || buf.readUInt32LE(local) !== 0x04034b50) throw new DocError(tr('ZIP 항목이 손상되었습니다'));
    const at = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    e.data = buf.subarray(at, at + e.csize);
    out.push(e); p += 46 + nl + xl + cl;
  }
  return out;
}
function zipWrite(entries) {
  const parts = []; const central = []; let off = 0;
  for (const e of entries) {
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(e.flags, 6); lh.writeUInt16LE(e.method, 8); lh.writeUInt16LE(e.time, 10); lh.writeUInt16LE(e.date, 12);
    lh.writeUInt32LE(e.crc, 14); lh.writeUInt32LE(e.data.length, 18); lh.writeUInt32LE(e.usize, 22); lh.writeUInt16LE(e.nameBuf.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(e.verMade, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(e.flags, 8); ch.writeUInt16LE(e.method, 10); ch.writeUInt16LE(e.time, 12); ch.writeUInt16LE(e.date, 14);
    ch.writeUInt32LE(e.crc, 16); ch.writeUInt32LE(e.data.length, 20); ch.writeUInt32LE(e.usize, 24); ch.writeUInt16LE(e.nameBuf.length, 28); ch.writeUInt32LE(e.extAttr, 38); ch.writeUInt32LE(off, 42);
    parts.push(lh, e.nameBuf, e.data); central.push(ch, e.nameBuf); off += 30 + e.nameBuf.length + e.data.length;
  }
  const cd = Buffer.concat(central); const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...parts, cd, end]);
}
const applyEdits = (xml, edits) => { edits.sort((a, b) => b.start - a.start); for (const e of edits) xml = xml.slice(0, e.start) + e.text + xml.slice(e.end); return xml; };
const tAttr = (tag, name) => { const m = new RegExp('\\b' + name + '="(\\d+)"').exec(tag); return m ? Number(m[1]) : null; };
// The text a value becomes inside a run: lines joined by <hp:lineBreak/>.
const tXml = (v) => '<hp:t>' + String(v).split(/\r?\n/).map(xmlEsc).join('<hp:lineBreak/>') + '</hp:t>';
// A cell's content replaced by one value: its first paragraph keeps its style (paragraph and
// character shape ids) and gets the text; further paragraphs of the cell go.
function setCellText(tc, value) {
  const open = /<hp:subList\b[^>]*>/.exec(tc); const close = tc.lastIndexOf('</hp:subList>');
  if (!open || close < 0) return null;
  const body = tc.slice(open.index + open[0].length, close);
  const paras = [...body.matchAll(/<hp:p\b[^>]*?(?:\/>|>[\s\S]*?<\/hp:p>)/g)];
  if (!paras.length) return null;
  let p = paras[0][0].replace(/<hp:linesegarray\b[\s\S]*?<\/hp:linesegarray>|<hp:linesegarray\b[^>]*\/>/g, '');
  if (p.endsWith('/>')) p = p.slice(0, -2) + '></hp:p>';
  let first = true;
  p = p.replace(/<hp:run\b([^>]*?)(?:\/>|>([\s\S]*?)<\/hp:run>)/g, (m, attrs, inner) => {
    const rest = (inner || '').replace(/<hp:t\b[^>]*?(?:\/>|>[\s\S]*?<\/hp:t>)/g, '');
    const r = '<hp:run' + attrs + '>' + rest + (first ? tXml(value) : '') + '</hp:run>';
    first = false; return r;
  });
  if (first) p = p.replace(/^(<hp:p\b[^>]*>)/, '$1<hp:run charPrIDRef="0">' + tXml(value) + '</hp:run>');
  const before = tc.slice(0, open.index + open[0].length) + body.slice(0, paras[0].index);
  return before + p + tc.slice(close);
}
function fillCells(xml, spec, rep) {
  const edits = []; const tables = []; const tcs = [];
  for (const m of xml.matchAll(/<(\/?)([\w:.-]+)([^<>]*)>/g)) {
    const close = m[1] === '/'; const name = m[2]; const self = m[3].endsWith('/');
    if (name === 'hp:tbl') {
      if (!close && !self) tables.push({ cells: [], row: -1, col: 0 });
      else if (close && tables.length) {
        const t = tables.pop();
        for (const [mode, map] of [['right', spec.cells], ['below', spec.below]]) {
          for (const [label, value] of Object.entries(map || {})) {
            const k = labelKey(label);
            for (const c of t.cells) {
              if (!k || labelKey(c.text) !== k) continue;
              const target = t.cells.find((d) => (mode === 'right' ? d.row === c.row && d.col === c.col + c.cs : d.col === c.col && d.row === c.row + c.rs));
              const r = (rep.cells[mode + ':' + label] = rep.cells[mode + ':' + label] || []);
              if (!target) { r.push({ error: tr('옆(아래) 칸이 없습니다') }); continue; }
              if (target.nested) { r.push({ error: tr('칸 안에 표가 있어 채우지 않았습니다') }); continue; }
              if (edits.some((e) => e.start === target.start)) continue;
              const text = setCellText(xml.slice(target.start, target.end), value);
              if (text == null) { r.push({ error: tr('칸의 구조를 알 수 없습니다') }); continue; }
              edits.push({ start: target.start, end: target.end, text }); r.push({ was: target.text, now: String(value) });
            }
          }
        }
      }
    } else if (name === 'hp:tr' && !close && !self && tables.length) { const t = tables[tables.length - 1]; t.row++; t.col = 0; }
    else if (name === 'hp:tc' && tables.length) {
      const t = tables[tables.length - 1];
      if (!close && !self) { tcs.push({ start: m.index, depth: tables.length, row: t.row, col: t.col, cs: 1, rs: 1 }); }
      else if (close && tcs.length) {
        const c = tcs.pop(); c.end = m.index + m[0].length;
        c.text = hwpxLines(xml.slice(c.start, c.end)).join(' ').replace(/\s+/g, ' ').trim();
        c.nested = /<hp:tbl\b/.test(xml.slice(c.start, c.end));
        t.cells.push(c); t.col = c.col + c.cs;
      }
    } else if ((name === 'hp:cellAddr' || name === 'hp:cellSpan') && tcs.length && tcs[tcs.length - 1].depth === tables.length) {
      const c = tcs[tcs.length - 1];
      if (name === 'hp:cellAddr') { const col = tAttr(m[3], 'colAddr'); const row = tAttr(m[3], 'rowAddr'); if (col != null) c.col = col; if (row != null) c.row = row; }
      else { c.cs = tAttr(m[3], 'colSpan') || 1; c.rs = tAttr(m[3], 'rowSpan') || 1; }
    }
  }
  return applyEdits(xml, edits);
}
// Text replaced inside each paragraph: the paragraph's text runs read as one string (a tab, a
// line break or a table in it separates), the replacement goes into the run where the match
// starts, the rest of the match is taken out of the following runs.
function replaceText(xml, pairs, rep) {
  if (!pairs.length) return xml;
  const edits = []; const paras = []; let inT = 0;
  const SEP = { sep: true };
  for (const m of xml.matchAll(/<(\/?)([\w:.-]+)([^<>]*)>|([^<]+)/g)) {
    const top = paras[paras.length - 1];
    if (m[4] != null) { if (inT && top) top.segs.push({ start: m.index, end: m.index + m[4].length, text: xmlText(m[4]) }); continue; }
    const close = m[1] === '/'; const name = m[2]; const self = m[3].endsWith('/');
    if (name === 'hp:t') { if (!self) inT += close ? (inT ? -1 : 0) : 1; continue; }
    if (name === 'hp:p') {
      if (!close && !self) { if (top) top.segs.push(SEP); paras.push({ segs: [], ls: null }); }
      else if (close && paras.length) {
        const p = paras.pop();
        const texts = p.segs.map((g) => (g.sep ? null : g.text)); let changed = false;
        for (const [from, to] of pairs) {
          if (!from) continue;
          let at = 0;
          for (let guard = 0; guard < 1000; guard++) {
            const joined = texts.map((x) => (x == null ? '\u0000' : x)).join('');
            const i = joined.indexOf(from, at); if (i < 0) break;
            // which runs the match covers
            let pos = 0; let done = false; let first = true;
            for (let s = 0; s < texts.length && !done; s++) {
              const len = texts[s] == null ? 1 : texts[s].length; const a = pos; const b = pos + len; pos = b;
              if (texts[s] == null || b <= i || a >= i + from.length) continue;
              const lo = Math.max(i, a) - a; const hi = Math.min(i + from.length, b) - a;
              texts[s] = texts[s].slice(0, lo) + (first ? to : '') + texts[s].slice(hi);
              first = false; if (b >= i + from.length) done = true;
            }
            rep.replaced[from] = (rep.replaced[from] || 0) + 1; changed = true; at = i + to.length;
          }
        }
        if (changed) {
          p.segs.forEach((g, s) => { if (!g.sep && texts[s] !== g.text) edits.push({ start: g.start, end: g.end, text: xmlEsc(texts[s]) }); });
          if (p.ls) edits.push(p.ls);
        }
      }
      continue;
    }
    if (!top) continue;
    if (name === 'hp:linesegarray') { if (!close) top.lsStart = m.index; if (close || self) { top.ls = { start: top.lsStart, end: m.index + m[0].length, text: '' }; } continue; }
    if (name === 'hp:tab' || name === 'hp:lineBreak' || name === 'hp:tbl') top.segs.push(SEP);
  }
  return applyEdits(xml, edits);
}
async function fillHwpx(buf, spec = {}) {
  if (buf.subarray(0, 8).equals(CFB_SIG)) throw new DocError(tr('HWP(옛 형식) 파일은 채울 수 없습니다. 한컴 앱에서 "다른 이름으로 저장 → HWPX"로 저장한 파일을 쓰세요'));
  if (!(buf.length >= 4 && buf.readUInt32LE(0) === 0x04034b50)) throw new DocError(tr('한글(HWPX) 문서가 아닙니다. 문서보안(DRM)으로 암호화된 파일일 수 있습니다'));
  const entries = zipEntries(buf);
  const sections = entries.filter((e) => /^Contents\/section\d+\.xml$/i.test(e.name));
  if (!sections.length) throw new DocError(tr('한글(HWPX) 문서에서 본문을 찾지 못했습니다'));
  const pairs = Object.entries(spec.replace || {}).map(([a, b]) => [String(a), String(b)]);
  const rep = { cells: {}, replaced: {}, missing: [] };
  for (const e of sections) {
    if (e.method !== 0 && e.method !== 8) throw new DocError(tr('지원하지 않는 ZIP 압축 방식입니다'));
    const raw = e.method === 8 ? zlib.inflateRawSync(e.data, { maxOutputLength: MAX_STREAM }) : e.data;
    const xml = raw.toString('utf8');
    const out = replaceText(fillCells(xml, spec, rep), pairs, rep);
    if (out === xml) continue;
    const ub = Buffer.from(out, 'utf8');
    Object.assign(e, { data: zlib.deflateRawSync(ub), method: 8, crc: crc32(ub), usize: ub.length });
  }
  for (const [mode, map] of [['right', spec.cells], ['below', spec.below]]) for (const k of Object.keys(map || {})) if (!rep.cells[mode + ':' + k] || !rep.cells[mode + ':' + k].some((r) => !r.error)) rep.missing.push((mode === 'below' ? tr('아래 칸 ') : tr('칸 ')) + k);
  for (const [a] of pairs) if (!rep.replaced[a]) rep.missing.push(tr('글자 ') + a);
  const changed = Object.values(rep.cells).some((l) => l.some((r) => !r.error)) || Object.keys(rep.replaced).length > 0;
  return { buf: changed ? zipWrite(entries) : null, report: rep };
}

module.exports = { textOf, tidy, fillHwpx, DocError, _internal: { cfbOpen, zipOpen, sectionLines, hwpxLines, paraText, zipEntries, crc32 } };
