// Pocket bridge: the text of Hangul word processor documents, to read on the phone.
//
//   HWP 5.0  an OLE2 compound file: FileHeader (flags) + BodyText/SectionN streams of records;
//            a paragraph's text is the PARA_TEXT record (UTF-16LE with inline controls).
//   HWPX     a zip: Contents/sectionN.xml (<hp:p> paragraphs, <hp:t> runs).
// Text only: no layout, pictures or styles. Tables read as rows, cells joined with " | ".
// No libraries: a small compound-file reader and a small zip reader, both bounded by the file.
'use strict';

const fsp = require('fs').promises;
const { HttpError, safePath } = require('./core');
const { tr } = require('./i18n');
const { textOf, tidy, DocError, _internal } = require('./hwptext');

const MAX_IN = 50 * 1024 * 1024; // the whole file is read into memory

let queue = Promise.resolve();
function docText(p) {
  const run = queue.then(() => readDoc(p));
  queue = run.catch(() => {});
  return run;
}

async function readDoc(p) {
  const real = await safePath(String(p || ''));
  const st = await fsp.stat(real);
  if (!st.isFile()) throw new HttpError(400, 'not a file');
  if (st.size > MAX_IN) throw new HttpError(413, tr('파일이 너무 큽니다 ({n}MB 초과)', { n: MAX_IN / 1048576 }));
  const buf = await fsp.readFile(real);
  try {
    const r = await textOf(buf);
    return { path: real, size: st.size, mtime: st.mtimeMs, format: r.format, text: tidy(r.lines).join('\n'), truncated: Boolean(r.truncated) };
  } catch (e) {
    if (e instanceof DocError) throw new HttpError(422, e.message);
    throw new HttpError(422, tr('문서를 읽지 못했습니다') + ': ' + String(e.message || e).slice(0, 200));
  }
}

module.exports = { docText, textOf, _internal };
