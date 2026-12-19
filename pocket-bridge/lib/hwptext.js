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
    if (e.type !== 2 || !e.size) return Buffer.alloc(0); // a folder, or an empty stream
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
    // for cfbWrite: the directory as it is, and each stream's data by entry number
    raw: { entries, dirBuf, read, paths },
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
// Screen width of text: Korean, Chinese and full-width characters take two columns.
const textWidth = (t) => { let w = 0; for (const ch of String(t)) w += ch.codePointAt(0) >= 0x1100 ? 2 : 1; return w; };
// The form's own spacing: fw-doc shows a run of spaces as one, so Claude writes "1. 성 명 :" for
// "1. 성       명 :" (seen on the phone with a 재활장비대여신청서, 2026-12-19). Any run of spaces
// (also no-break and full-width ones) in `from` matches any run there. Returns { i, text } or null.
const LOOSE_SP = '[ \\u00a0\\u3000]+';
const reEsc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, (ch) => '\\' + ch);
function findLoose(s, from, at) {
  const re = new RegExp(from.split(/[  　]+/).map(reEsc).join(LOOSE_SP), 'g');
  re.lastIndex = at;
  const m = re.exec(s);
  return m && m[0] ? { i: m.index, text: m[0] } : null;
}
// "1. 성 명 :" -> "1. 성 명 : 홍길동" written as "1. 성       명 : 홍길동": the label keeps the form's spaces.
function keepLabel(from, found, to) { return found !== from && to.startsWith(from) ? found + to.slice(from.length) : to; }
// A blank typed as spaces ("성  명 :          (서명)"): when the new text is wider than the old,
// as many of the spaces right after it are taken out, so the rest of the line stays put
// (at least one space is kept).
function spacesToTake(joined, end, from, to) {
  const grow = textWidth(to) - textWidth(from); if (grow <= 0) return 0;
  let n = 0; while (joined[end + n] === ' ') n++;
  return n >= 2 ? Math.min(grow, n - 1) : 0;
}
const valueLines = (v) => String(v).replace(/\r\n?/g, '\n').split('\n');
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
  let tpl = paras[0][0].replace(/<hp:linesegarray\b[\s\S]*?<\/hp:linesegarray>|<hp:linesegarray\b[^>]*\/>/g, '');
  if (tpl.endsWith('/>')) tpl = tpl.slice(0, -2) + '></hp:p>';
  // each line of the value is a paragraph of its own, in the style of the cell's first one
  // (a numbered list stays a list); the cell's other paragraphs go
  const para = (line) => {
    let first = true;
    let p = tpl.replace(/<hp:run\b([^>]*?)(?:\/>|>([\s\S]*?)<\/hp:run>)/g, (m, attrs, inner) => {
      const rest = (inner || '').replace(/<hp:t\b[^>]*?(?:\/>|>[\s\S]*?<\/hp:t>)/g, '');
      const r = '<hp:run' + attrs + '>' + rest + (first ? tXml(line) : '') + '</hp:run>';
      first = false; return r;
    });
    if (first) p = p.replace(/^(<hp:p\b[^>]*>)/, '$1<hp:run charPrIDRef="0">' + tXml(line) + '</hp:run>');
    return p;
  };
  const before = tc.slice(0, open.index + open[0].length) + body.slice(0, paras[0].index);
  return before + valueLines(value).map(para).join('') + tc.slice(close);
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
            const hit = findLoose(joined, from, at); if (!hit) break;
            const i = hit.i; const put = keepLabel(from, hit.text, to);
            const take = spacesToTake(joined, i + hit.text.length, hit.text, put); const mlen = hit.text.length + take;
            if (take) rep.spaces[from] = (rep.spaces[from] || 0) + take;
            // which runs the match covers
            let pos = 0; let done = false; let first = true;
            for (let s = 0; s < texts.length && !done; s++) {
              const len = texts[s] == null ? 1 : texts[s].length; const a = pos; const b = pos + len; pos = b;
              if (texts[s] == null || b <= i || a >= i + mlen) continue;
              const lo = Math.max(i, a) - a; const hi = Math.min(i + mlen, b) - a;
              texts[s] = texts[s].slice(0, lo) + (first ? put : '') + texts[s].slice(hi);
              first = false; if (b >= i + mlen) done = true;
            }
            rep.replaced[from] = (rep.replaced[from] || 0) + 1; changed = true; at = i + put.length;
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
// ---------------------------------------------------------------- filling an HWP 5.0 form
// The same three kinds as for HWPX, on the binary records of BodyText/SectionN. Only paragraph
// text changes: PARA_TEXT, the character count in PARA_HEADER, the character-shape positions
// (moved with the text, a replacement takes the shape where the match starts) and range tags.
// A changed paragraph loses its PARA_LINE_SEG (line layout), which the word processor computes
// again on opening, as with HWPX's linesegarray. The compound file is written again in full.

// A compound file written again: same directory (names, tree, CLSIDs, times), streams in new
// sectors, `swap` (entry number -> data) for the changed ones. 512-byte sectors (version 3).
function cfbWrite(cfb, swap) {
  const { entries, dirBuf, read } = cfb.raw;
  const SS = 512; const MS = 64; const CUT = 4096;
  const data = entries.map((e, k) => (e.type === 2 ? (swap.has(k) ? swap.get(k) : read(k)) : null));
  const big = []; const small = [];
  data.forEach((d, k) => { if (d && d.length >= CUT) big.push(k); else if (d && d.length) small.push(k); });
  // the mini stream: small streams in 64-byte blocks, chained in the mini FAT
  const miniFat = []; const miniParts = []; const start = new Map();
  for (const k of small) {
    const n = Math.ceil(data[k].length / MS); const first = miniFat.length; start.set(k, first);
    for (let i = 0; i < n; i++) miniFat.push(i === n - 1 ? END : first + i + 1);
    const pad = Buffer.alloc(n * MS); data[k].copy(pad); miniParts.push(pad);
  }
  const mini = Buffer.concat(miniParts);
  const secs = (len) => Math.ceil(len / SS);
  const dirOut = Buffer.from(dirBuf.subarray(0, Math.ceil(entries.length * 128 / SS) * SS));
  // sectors in order: big streams, mini stream, mini FAT, directory, then the FAT and DIFAT
  const plan = []; let next = 0;
  const place = (len, what) => { const n = secs(len); const at = n ? next : END; if (n) plan.push({ at, n, what }); next += n; return at; };
  for (const k of big) start.set(k, place(data[k].length, data[k]));
  const miniAt = place(mini.length, mini);
  const mfBuf = Buffer.alloc(secs(miniFat.length * 4) * SS, 0xff); miniFat.forEach((v, i) => mfBuf.writeUInt32LE(v, i * 4));
  const mfAt = place(mfBuf.length, mfBuf);
  const dirAt = place(dirOut.length, dirOut);
  // FAT and DIFAT sectors are counted into the FAT itself
  let nFat = 0; let nDif = 0;
  for (;;) {
    const total = next + nFat + nDif;
    const f = Math.ceil(total / (SS / 4)); const d = f > 109 ? Math.ceil((f - 109) / (SS / 4 - 1)) : 0;
    if (f === nFat && d === nDif) break;
    nFat = f; nDif = d;
  }
  const fatAt = next; const difAt = next + nFat; const total = next + nFat + nDif;
  const fat = new Uint32Array(nFat * (SS / 4)).fill(FREE);
  for (const p of plan) for (let i = 0; i < p.n; i++) fat[p.at + i] = i === p.n - 1 ? END : p.at + i + 1;
  for (let i = 0; i < nFat; i++) fat[fatAt + i] = 0xfffffffd; // FATSECT
  for (let i = 0; i < nDif; i++) fat[difAt + i] = 0xfffffffc; // DIFSECT
  // directory: start sector and size per entry; the root holds the mini stream
  entries.forEach((e, k) => {
    const o = k * 128;
    if (e.type === 5) { dirOut.writeUInt32LE(mini.length ? miniAt : END, o + 116); dirOut.writeUInt32LE(mini.length, o + 120); }
    else if (e.type === 2) { const d = data[k]; dirOut.writeUInt32LE(d && d.length ? start.get(k) : END, o + 116); dirOut.writeUInt32LE(d ? d.length : 0, o + 120); }
    else { dirOut.writeUInt32LE(0, o + 116); dirOut.writeUInt32LE(0, o + 120); }
    dirOut.writeUInt32LE(0, o + 124);
  });
  const head = Buffer.alloc(SS);
  CFB_SIG.copy(head, 0); head.writeUInt16LE(0x3e, 24); head.writeUInt16LE(3, 26); head.writeUInt16LE(0xfffe, 28);
  head.writeUInt16LE(9, 30); head.writeUInt16LE(6, 32); head.writeUInt32LE(nFat, 44); head.writeUInt32LE(dirAt, 48);
  head.writeUInt32LE(CUT, 56); head.writeUInt32LE(miniFat.length ? mfAt : END, 60); head.writeUInt32LE(secs(miniFat.length * 4), 64);
  head.writeUInt32LE(nDif ? difAt : END, 68); head.writeUInt32LE(nDif, 72);
  for (let i = 0; i < 109; i++) head.writeUInt32LE(i < nFat ? fatAt + i : FREE, 76 + i * 4);
  const out = Buffer.alloc(SS + total * SS);
  head.copy(out, 0);
  for (const p of plan) p.what.copy(out, SS + p.at * SS);
  for (let i = 0; i < fat.length; i++) out.writeUInt32LE(fat[i], SS + fatAt * SS + i * 4);
  for (let d = 0; d < nDif; d++) {
    const o = SS + (difAt + d) * SS; const per = SS / 4 - 1;
    for (let i = 0; i < per; i++) { const f = 109 + d * per + i; out.writeUInt32LE(f < nFat ? fatAt + f : FREE, o + i * 4); }
    out.writeUInt32LE(d + 1 < nDif ? difAt + d + 1 : END, o + per * 4);
  }
  return out;
}

function parseRecs(data) {
  const out = [];
  for (let off = 0; off + 4 <= data.length;) {
    const h = data.readUInt32LE(off); off += 4;
    let size = h >>> 20;
    if (size === 0xfff) { if (off + 4 > data.length) throw new DocError(tr('한글 본문 구조가 손상되었습니다')); size = data.readUInt32LE(off); off += 4; }
    if (off + size > data.length) throw new DocError(tr('한글 본문 구조가 손상되었습니다'));
    out.push({ tag: h & 0x3ff, level: (h >>> 10) & 0x3ff, body: data.subarray(off, off + size) });
    off += size;
  }
  return out;
}
function writeRecs(recs) {
  const parts = [];
  for (const r of recs) {
    const n = r.body.length; const h = Buffer.alloc(n >= 0xfff ? 8 : 4);
    h.writeUInt32LE(((r.tag & 0x3ff) | ((r.level & 0x3ff) << 10) | (Math.min(n, 0xfff) << 20)) >>> 0, 0);
    if (n >= 0xfff) h.writeUInt32LE(n, 4);
    parts.push(h, r.body);
  }
  return Buffer.concat(parts);
}

const PT = { HEADER: 66, TEXT: 67, SHAPE: 68, LINESEG: 69, RANGE: 70, CTRL: 71, LIST: 72 };
// one-unit characters; every other code below 32 is a control taking 8 units
const oneUnit = (c) => c >= 32 || c === 0 || c === 10 || c === 13 || (c >= 24 && c <= 31);
const recEnd = (recs, i) => { let j = i + 1; while (j < recs.length && recs[j].level > recs[i].level) j++; return j; };
// A paragraph: its header and the records under it.
function paraAt(recs, i) {
  const end = recEnd(recs, i); const p = { i, end, kids: {} };
  for (let j = i + 1; j < end; j++) if (recs[j].level === recs[i].level + 1 && p.kids[recs[j].tag] == null) p.kids[recs[j].tag] = j;
  const t = p.kids[PT.TEXT];
  p.units = t != null ? Array.from({ length: recs[t].body.length >> 1 }, (_, k) => recs[t].body.readUInt16LE(k * 2)) : [13];
  const sh = p.kids[PT.SHAPE] != null ? recs[p.kids[PT.SHAPE]].body : Buffer.alloc(0);
  p.shapes = Array.from({ length: sh.length >> 3 }, (_, k) => [sh.readUInt32LE(k * 8), sh.readUInt32LE(k * 8 + 4)]);
  const rg = p.kids[PT.RANGE] != null ? recs[p.kids[PT.RANGE]].body : Buffer.alloc(0);
  p.ranges = Array.from({ length: Math.floor(rg.length / 12) }, (_, k) => [rg.readUInt32LE(k * 12), rg.readUInt32LE(k * 12 + 4), rg.readUInt32LE(k * 12 + 8)]);
  p.hasCtrl = false;
  for (let k = 0; k < p.units.length;) { if (oneUnit(p.units[k])) k++; else { p.hasCtrl = true; k += 8; } }
  return p;
}
// The paragraph's text with one "\0" per control, and the unit where each character sits.
function paraPlain(units) {
  let s = ''; const at = [];
  for (let k = 0; k < units.length;) {
    const c = units[k];
    if (c >= 32) { s += String.fromCharCode(c); at.push(k); k++; continue; }
    s += '\u0000'; at.push(k); k += oneUnit(c) ? 1 : 8;
  }
  return { s, at };
}
// a value's units: line breaks kept (10), a tab becomes a space, other controls dropped
const valueUnits = (v) => String(v).replace(/\r\n?/g, '\n').replace(/\t/g, ' ').replace(/[\u0000-\u0009\u000b-\u001f]/g, '').split('').map((ch) => ch.charCodeAt(0));
// Units [u0, u1) become `put`; shapes and range tags follow the text.
function paraSplice(p, u0, u1, put) {
  const L = u1 - u0; const M = put.length; const d = M - L;
  const map = (x) => (x <= u0 ? x : x >= u1 ? x + d : u0 + M);
  p.units.splice(u0, L, ...put);
  const inside = p.shapes.filter(([x]) => x > u0 && x < u1);
  const keep = p.shapes.filter(([x]) => x <= u0 || x >= u1).map(([x, id]) => [map(x), id]);
  if (inside.length && !p.shapes.some(([x]) => x === u1)) keep.push([u0 + M, inside[inside.length - 1][1]]);
  keep.sort((a, b) => a[0] - b[0]);
  p.shapes = keep.filter((s, k) => !(keep[k + 1] && keep[k + 1][0] === s[0])); // same place: the later one counts
  p.shapes = p.shapes.filter(([x], k) => k === 0 || x < p.units.length);
  p.ranges = p.ranges.map(([a, b, t]) => [map(a), map(b), t]);
  p.changed = true;
}
// The edits for a changed paragraph, record by record (a paragraph that holds a table keeps
// the table's records: only its own header, text, shapes, range tags and line layout change).
function paraEdits(recs, p, flagFrom) {
  const h = Buffer.from(recs[p.i].body); const lv = recs[p.i].level;
  const flag = ((flagFrom != null ? flagFrom : h.readUInt32LE(0)) & 0x80000000) >>> 0;
  h.writeUInt32LE((flag | p.units.length) >>> 0, 0);
  if (h.length >= 18) { h.writeUInt16LE(p.shapes.length, 12); h.writeUInt16LE(p.ranges.length, 14); h.writeUInt16LE(0, 16); }
  const text = Buffer.alloc(p.units.length * 2); p.units.forEach((u, k) => text.writeUInt16LE(u, k * 2));
  const shape = Buffer.alloc(p.shapes.length * 8); p.shapes.forEach(([x, id], k) => { shape.writeUInt32LE(x, k * 8); shape.writeUInt32LE(id, k * 8 + 4); });
  const range = Buffer.alloc(p.ranges.length * 12); p.ranges.forEach(([a, b, t], k) => { range.writeUInt32LE(a, k * 12); range.writeUInt32LE(b, k * 12 + 4); range.writeUInt32LE(t, k * 12 + 8); });
  const one = (j, body) => ({ start: j, end: j + 1, recs: body ? [{ tag: recs[j].tag, level: recs[j].level, body }] : [] });
  const out = [one(p.i, h)];
  if (p.kids[PT.TEXT] == null) out.push({ start: p.i + 1, end: p.i + 1, recs: [{ tag: PT.TEXT, level: lv + 1, body: text }] });
  else out.push(one(p.kids[PT.TEXT], text));
  if (p.kids[PT.SHAPE] != null) out.push(one(p.kids[PT.SHAPE], shape));
  if (p.kids[PT.RANGE] != null) out.push(one(p.kids[PT.RANGE], p.ranges.length ? range : null));
  for (let j = p.i + 1; j < p.end; j++) if (recs[j].level === lv + 1 && recs[j].tag === PT.LINESEG) out.push(one(j, null));
  return out;
}
// A new paragraph after another: its header (paragraph shape, style) with the text in one
// character shape, no line layout (the word processor lays it out).
function newPara(headRec, line, shape, flagFrom) {
  const units = [...valueUnits(line), 13];
  const h = Buffer.from(headRec.body);
  h.writeUInt32LE(((flagFrom & 0x80000000) | units.length) >>> 0, 0); h.writeUInt32LE(0, 4); // no controls in it
  if (h.length >= 18) { h.writeUInt16LE(1, 12); h.writeUInt16LE(0, 14); h.writeUInt16LE(0, 16); }
  const text = Buffer.alloc(units.length * 2); units.forEach((u, k) => text.writeUInt16LE(u, k * 2));
  const sh = Buffer.alloc(8); sh.writeUInt32LE(0, 0); sh.writeUInt32LE(shape ? shape[1] : 0, 4);
  return [{ tag: PT.HEADER, level: headRec.level, body: h }, { tag: PT.TEXT, level: headRec.level + 1, body: text }, { tag: PT.SHAPE, level: headRec.level + 1, body: sh }];
}
// last place first; at one place the replacement before the insertion, so an inserted record lands in front
const applyRecEdits = (recs, edits) => { edits.sort((a, b) => b.start - a.start || b.end - a.end); for (const e of edits) recs.splice(e.start, e.end - e.start, ...e.recs); return recs; };

// Tables: every 'tbl ' control, its cells (LIST_HEADER at the level below) and their paragraphs.
function hwpTables(recs) {
  const tables = [];
  for (let i = 0; i < recs.length; i++) {
    const r = recs[i];
    if (r.tag !== PT.CTRL || r.body.length < 4 || r.body.readUInt32LE(0) !== 0x74626c20) continue; // 'tbl '
    const end = recEnd(recs, i); const cells = []; let c = null;
    for (let j = i + 1; j < end; j++) {
      const x = recs[j];
      if (x.level !== r.level + 1) continue;
      if (x.tag === PT.LIST && x.body.length >= 16) {
        c = { li: j, col: x.body.readUInt16LE(8), row: x.body.readUInt16LE(10), cs: x.body.readUInt16LE(12) || 1, rs: x.body.readUInt16LE(14) || 1, paras: [] };
        cells.push(c);
      } else if (x.tag === PT.HEADER && c) c.paras.push(j);
    }
    for (const cell of cells) {
      const ps = cell.paras.map((j) => paraAt(recs, j));
      cell.text = ps.map((p) => paraText(Buffer.from(Uint16Array.from(p.units).buffer))).join(' ').replace(/\s+/g, ' ').trim();
      cell.nested = ps.some((p) => p.hasCtrl);
      cell.end = cell.paras.length ? ps[ps.length - 1].end : cell.li + 1;
    }
    tables.push({ cells });
  }
  return tables;
}
function hwpFillCells(recs, spec, rep) {
  const edits = [];
  for (const t of hwpTables(recs)) {
    for (const [mode, map] of [['right', spec.cells], ['below', spec.below]]) {
      for (const [label, value] of Object.entries(map || {})) {
        const k = labelKey(label);
        for (const c of t.cells) {
          if (!k || labelKey(c.text) !== k) continue;
          const target = t.cells.find((d) => (mode === 'right' ? d.row === c.row && d.col === c.col + c.cs : d.col === c.col && d.row === c.row + c.rs));
          const r = (rep.cells[mode + ':' + label] = rep.cells[mode + ':' + label] || []);
          if (!target || !target.paras.length) { r.push({ error: tr('옆(아래) 칸이 없습니다') }); continue; }
          if (target.nested) { r.push({ error: tr('칸 안에 표나 그림이 있어 채우지 않았습니다') }); continue; }
          if (edits.some((e) => e.li === target.li)) continue;
          // the first paragraph gets the value in its first character shape; the others go
          // each line of the value is a paragraph in the style of the cell's first one; the others go
          const lines = valueLines(value);
          const p = paraAt(recs, target.paras[0]);
          const lastFlag = recs[target.paras[target.paras.length - 1]].body.readUInt32LE(0);
          p.units = [...valueUnits(lines[0]), 13]; p.shapes = p.shapes.slice(0, 1); if (!p.shapes.length) p.shapes = [[0, 0]];
          p.ranges = []; p.changed = true;
          const lh = Buffer.from(recs[target.li].body); lh.writeInt16LE(lines.length, 0);
          edits.push({ li: target.li, start: target.li, end: target.li + 1, recs: [{ tag: PT.LIST, level: recs[target.li].level, body: lh }] });
          edits.push(...paraEdits(recs, p, lines.length > 1 ? 0 : lastFlag));
          const more = lines.slice(1).map((line, n) => newPara(recs[p.i], line, p.shapes[0], n === lines.length - 2 ? lastFlag : 0)).flat();
          edits.push({ start: p.end, end: target.end, recs: more });
          r.push({ was: target.text, now: String(value) });
        }
      }
    }
  }
  return applyRecEdits(recs, edits);
}
function hwpReplace(recs, pairs, rep) {
  if (!pairs.length) return recs;
  const edits = [];
  for (let i = 0; i < recs.length; i++) {
    if (recs[i].tag !== PT.HEADER) continue;
    const p = paraAt(recs, i);
    for (const [from, to] of pairs) {
      if (!from || /[\u0000-\u001f]/.test(from)) continue;
      let at = 0;
      for (let guard = 0; guard < 1000; guard++) {
        const { s, at: pos } = paraPlain(p.units);
        const hit = findLoose(s, from, at); if (!hit) break;
        const k = hit.i; const put = keepLabel(from, hit.text, to);
        const take = spacesToTake(s, k + hit.text.length, hit.text, put);
        if (take) rep.spaces[from] = (rep.spaces[from] || 0) + take;
        paraSplice(p, pos[k], pos[k + hit.text.length + take - 1] + 1, valueUnits(put));
        rep.replaced[from] = (rep.replaced[from] || 0) + 1; at = k + put.length;
      }
    }
    if (p.changed) edits.push(...paraEdits(recs, p));
  }
  return applyRecEdits(recs, edits);
}
async function fillHwp(buf, spec) {
  const cfb = cfbOpen(buf);
  const head = cfb.get('/FileHeader');
  if (!head || !head.subarray(0, 17).toString('latin1').startsWith('HWP Document File')) throw new DocError(tr('한글(HWP 5.0) 문서가 아닙니다'));
  const flags = head.readUInt32LE(36);
  if (flags & 0x2) throw new DocError(tr('암호가 걸린 한글 문서는 채울 수 없습니다'));
  if (flags & 0x4) throw new DocError(tr('배포용(복사 방지) 한글 문서는 채울 수 없습니다'));
  if (flags & 0x10) throw new DocError(tr('문서보안(DRM)이 걸린 한글 문서는 채울 수 없습니다'));
  const { paths } = cfb.raw;
  const sections = cfb.list().filter((p) => /^\/bodytext\/section\d+$/.test(p));
  if (!sections.length) throw new DocError(tr('한글 문서에서 본문을 찾지 못했습니다'));
  const pairs = Object.entries(spec.replace || {}).map(([a, b]) => [String(a), String(b)]);
  const rep = { cells: {}, replaced: {}, spaces: {}, missing: [] };
  const swap = new Map();
  for (const s of sections) {
    let data = cfb.get(s);
    if (flags & 0x1) {
      try { data = zlib.inflateRawSync(data, { maxOutputLength: MAX_STREAM }); } catch (e) { throw new DocError(tr('한글 본문 압축을 풀지 못했습니다') + ': ' + e.message); }
    }
    const before = writeRecs(parseRecs(data));
    if (!before.equals(data)) throw new DocError(tr('한글 본문 구조를 알 수 없어 채우지 않았습니다'));
    const out = writeRecs(hwpReplace(hwpFillCells(parseRecs(data), spec, rep), pairs, rep));
    if (out.equals(data)) continue;
    swap.set(paths.get(s), flags & 0x1 ? zlib.deflateRawSync(out) : out);
  }
  for (const [mode, map] of [['right', spec.cells], ['below', spec.below]]) for (const k of Object.keys(map || {})) if (!rep.cells[mode + ':' + k] || !rep.cells[mode + ':' + k].some((r) => !r.error)) rep.missing.push((mode === 'below' ? tr('아래 칸 ') : tr('칸 ')) + k);
  for (const [a] of pairs) if (!rep.replaced[a]) rep.missing.push(tr('글자 ') + a);
  if (!swap.size) return { buf: null, report: rep };
  // the copy is opened again before it is handed out: every stream as it was except the
  // changed sections, and those read back as records
  const out = cfbWrite(cfb, swap);
  try {
    const back = cfbOpen(out);
    for (const p of cfb.list()) {
      const k = paths.get(p); if (cfb.raw.entries[k].type !== 2) continue;
      const want = swap.has(k) ? swap.get(k) : cfb.get(p); const got = back.get(p);
      if (!got || !got.equals(want)) throw new Error(p);
      if (swap.has(k)) parseRecs(flags & 0x1 ? zlib.inflateRawSync(got, { maxOutputLength: MAX_STREAM }) : got);
    }
  } catch (e) { throw new DocError(tr('채운 사본을 다시 열어 보니 맞지 않아 쓰지 않았습니다') + ' (' + e.message + ')'); }
  return { buf: out, report: rep };
}

async function fillHwpx(buf, spec = {}) {
  if (buf.subarray(0, 8).equals(CFB_SIG)) return fillHwp(buf, spec);
  if (!(buf.length >= 4 && buf.readUInt32LE(0) === 0x04034b50)) throw new DocError(tr('한글(HWPX) 문서가 아닙니다. 문서보안(DRM)으로 암호화된 파일일 수 있습니다'));
  const entries = zipEntries(buf);
  const sections = entries.filter((e) => /^Contents\/section\d+\.xml$/i.test(e.name));
  if (!sections.length) throw new DocError(tr('한글(HWPX) 문서에서 본문을 찾지 못했습니다'));
  const pairs = Object.entries(spec.replace || {}).map(([a, b]) => [String(a), String(b)]);
  const rep = { cells: {}, replaced: {}, spaces: {}, missing: [] };
  const touched = new Set();
  for (const e of sections) {
    if (e.method !== 0 && e.method !== 8) throw new DocError(tr('지원하지 않는 ZIP 압축 방식입니다'));
    const raw = e.method === 8 ? zlib.inflateRawSync(e.data, { maxOutputLength: MAX_STREAM }) : e.data;
    const xml = raw.toString('utf8');
    const out = replaceText(fillCells(xml, spec, rep), pairs, rep);
    if (out === xml) continue;
    const ub = Buffer.from(out, 'utf8');
    Object.assign(e, { data: zlib.deflateRawSync(ub), method: 8, crc: crc32(ub), usize: ub.length }); touched.add(e);
  }
  for (const [mode, map] of [['right', spec.cells], ['below', spec.below]]) for (const k of Object.keys(map || {})) if (!rep.cells[mode + ':' + k] || !rep.cells[mode + ':' + k].some((r) => !r.error)) rep.missing.push((mode === 'below' ? tr('아래 칸 ') : tr('칸 ')) + k);
  for (const [a] of pairs) if (!rep.replaced[a]) rep.missing.push(tr('글자 ') + a);
  const changed = Object.values(rep.cells).some((l) => l.some((r) => !r.error)) || Object.keys(rep.replaced).length > 0;
  if (!changed) return { buf: null, report: rep };
  // the copy is opened again before it is handed out: same entries in the same order, the
  // unchanged ones byte for byte, the changed ones inflate to what was written (CRC right)
  const out = zipWrite(entries);
  try {
    const back = zipEntries(out); const orig = zipEntries(buf);
    if (back.length !== orig.length) throw new Error('entries');
    back.forEach((b, n) => {
      if (b.name !== orig[n].name) throw new Error(b.name);
      if (touched.has(entries[n])) {
        const raw = b.method === 8 ? zlib.inflateRawSync(b.data, { maxOutputLength: MAX_STREAM }) : b.data;
        if (crc32(raw) !== b.crc || raw.length !== b.usize) throw new Error(b.name);
      } else if (!b.data.equals(orig[n].data)) throw new Error(b.name);
    });
  } catch (e) { throw new DocError(tr('채운 사본을 다시 열어 보니 맞지 않아 쓰지 않았습니다') + ' (' + e.message + ')'); }
  return { buf: out, report: rep };
}

module.exports = { textOf, tidy, fillHwpx, DocError, _internal: { cfbOpen, cfbWrite, parseRecs, writeRecs, zipOpen, sectionLines, hwpxLines, paraText, zipEntries, crc32 } };
