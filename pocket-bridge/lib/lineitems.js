// pocket-bridge: one line of Claude Code's JSONL transcript as the items the app draws.
// Standalone (no server.js): used by lib/history.js and lib/pcwatch.js.
'use strict';

const { tr } = require('./i18n');

const MAX_RESULT_CHARS = 20000;
function blockText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((b) => (b.type === 'text' ? b.text : b.type === 'image' ? '[' + tr('이미지') + ']' : '[' + b.type + ']')).join('\n');
}

const INTERNAL_USER_TEXT = /^\s*(<(command-|local-command|system-reminder|bash-|task-notification)|\[(?:(?:FieldWind|Pocket Code) 앱 알림|FieldWind app note)\])/; // old transcripts carry the old name

// One line of the CLI's JSONL log as the items the UI draws: user text, assistant text, tool
// calls and their results. Everything else in the log is internal. (Also used for a PC
// session watched live, lib/pcwatch.js.)
function lineItems(m) {
  const items = [];
  if (!m || (m.type !== 'user' && m.type !== 'assistant') || m.isSidechain || m.isMeta || m.isApiErrorMessage || !m.message) return items;
  if (m.message.model === '<synthetic>') return items; // filler the CLI writes itself, e.g. "No response requested."
  const ts = Date.parse(m.timestamp) || 0;
  const c = m.message.content;
  if (m.type === 'user') {
    if (typeof c === 'string') { if (c.trim() && !INTERNAL_USER_TEXT.test(c)) items.push({ t: 'user', text: c, ts, id: m.uuid }); return items; }
    if (!Array.isArray(c)) return items;
    const userText = [];
    for (const b of c) {
      if (b.type === 'tool_result') {
        let r = blockText(b.content);
        if (r.length > MAX_RESULT_CHARS) r = r.slice(0, MAX_RESULT_CHARS) + '\n…' + tr('(생략)');
        items.push({ t: 'tool_result', toolUseId: b.tool_use_id, isError: Boolean(b.is_error), text: r, ts });
      } else if (b.type === 'text' && b.text.trim() && !INTERNAL_USER_TEXT.test(b.text)) userText.push(b.text);
      else if (b.type === 'image') userText.push('[' + tr('이미지') + ']');
    }
    if (userText.length) items.push({ t: 'user', text: userText.join('\n'), ts, id: m.uuid });
  } else if (Array.isArray(c)) {
    for (const b of c) {
      if (b.type === 'text' && b.text.trim()) items.push({ t: 'text', text: b.text, ts });
      else if (b.type === 'tool_use') items.push({ t: 'tool_use', id: b.id, name: b.name, input: b.input, ts });
    }
  }
  return items;
}

module.exports = { lineItems, blockText, INTERNAL_USER_TEXT, MAX_RESULT_CHARS };
