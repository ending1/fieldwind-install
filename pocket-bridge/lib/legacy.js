// pocket-bridge: Old Korean encoding (EUC-KR / CP949), as old projects keep their JSP and
// properties files and servers write their logs. Node's decoder (ICU "euc-kr") knows only
// KS X 1001; CP949 adds the 8822 other Hangul syllables (UHC) at fixed places, in Unicode
// order. Both directions are built here once: KS X 1001 from the decoder, UHC by that rule.
'use strict';

const { HttpError } = require('./core');

let ENC = null; // char -> two bytes (lead << 8 | trail)
let DEC = null; // two bytes -> char

function build() {
  if (ENC) return;
  let dec;
  try { dec = new TextDecoder('euc-kr', { fatal: true }); } catch { throw new HttpError(501, 'this Node has no EUC-KR support'); }
  ENC = new Map(); DEC = new Map();
  const two = new Uint8Array(2);
  for (let lead = 0xa1; lead <= 0xfe; lead++) {
    for (let trail = 0xa1; trail <= 0xfe; trail++) { // KS X 1001: both bytes 0xA1-0xFE
      two[0] = lead; two[1] = trail;
      let ch;
      try { ch = dec.decode(two); } catch { continue; }
      if (ch.length !== 1 || ch === '�') continue;
      const code = (lead << 8) | trail;
      DEC.set(code, ch);
      if (!ENC.has(ch)) ENC.set(ch, code);
    }
  }
  // UHC: the syllables KS X 1001 lacks, in order, into lead 0x81-0xA0 (trails 41-5A, 61-7A,
  // 81-FE) and lead 0xA1-0xC6 (trails 41-5A, 61-7A, 81-A0).
  const slots = [];
  const trails = (hi) => { const t = []; for (let x = 0x41; x <= 0x5a; x++) t.push(x); for (let x = 0x61; x <= 0x7a; x++) t.push(x); for (let x = 0x81; x <= hi; x++) t.push(x); return t; };
  for (let lead = 0x81; lead <= 0xa0; lead++) for (const tr of trails(0xfe)) slots.push((lead << 8) | tr);
  for (let lead = 0xa1; lead <= 0xc6; lead++) for (const tr of trails(0xa0)) slots.push((lead << 8) | tr);
  let i = 0;
  for (let cp = 0xac00; cp <= 0xd7a3 && i < slots.length; cp++) {
    const ch = String.fromCharCode(cp);
    if (ENC.has(ch)) continue;
    ENC.set(ch, slots[i]); DEC.set(slots[i], ch); i++;
  }
}

// Text -> CP949 bytes. Characters it cannot hold (emoji, some symbols) are listed in a 422.
function encodeEucKr(text) {
  build();
  const out = Buffer.allocUnsafe(text.length * 2);
  let n = 0;
  const bad = new Set();
  for (const ch of text) {
    const c = ch.codePointAt(0);
    if (c < 0x80) { out[n++] = c; continue; }
    const code = ENC.get(ch);
    if (code == null) { bad.add(ch); continue; }
    out[n++] = code >> 8; out[n++] = code & 0xff;
  }
  if (bad.size) throw new HttpError(422, 'these characters cannot be saved in EUC-KR: ' + [...bad].slice(0, 20).join(' '), { badChars: [...bad].slice(0, 50) });
  return out.subarray(0, n);
}

// CP949 bytes -> text; undecodable bytes become U+FFFD. fatal: throw instead (used to tell
// "is this CP949?").
function decodeEucKr(buf, fatal = false) {
  build();
  let s = '';
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i];
    if (b < 0x80) { s += String.fromCharCode(b); continue; }
    const ch = i + 1 < buf.length ? DEC.get((b << 8) | buf[i + 1]) : undefined;
    if (ch) { s += ch; i++; continue; }
    if (fatal) throw new Error('not CP949');
    s += '�';
  }
  return s;
}

module.exports = { encodeEucKr, decodeEucKr };
