// FieldWind web UI: The conversation: events from Claude, tool cards, approvals, sending, attachments.
// One of several classic scripts (ui/js/, order in index.html) sharing one global scope.
'use strict';

// ------------------------------------------------------------------ chat

const log = () => $('#log');
function scrollDown(force) {
  const l = log();
  if (force || l.scrollHeight - l.scrollTop - l.clientHeight < 200) l.scrollTop = l.scrollHeight;
}
function sys(text, cls) { log().append(h('div', { class: 'sys ' + (cls || '') }, text)); scrollDown(); updateEmpty(); }
function updateEmpty() { $('#empty').classList.toggle('hidden', Boolean(state.sessionId) || log().children.length > 0); }

// Tool names in words. MCP tools (mcp__server__tool) show as "server · tool".
const TOOL_KO = {
  Bash: '명령', Read: '읽기', Edit: '수정', MultiEdit: '수정', Write: '쓰기', NotebookEdit: '노트북 수정',
  Grep: '검색', Glob: '파일 찾기', Task: '하위 작업', Agent: '하위 작업', TodoWrite: '할 일',
  WebSearch: '웹 검색', WebFetch: '웹 페이지', Skill: '스킬', ToolSearch: '도구 찾기', Monitor: '지켜보기',
  ScheduleWakeup: '예약', TaskStop: '작업 멈춤', AskUserQuestion: '질문', ExitPlanMode: '계획',
};
function toolLabel(name) {
  if (TOOL_KO[name]) return tr(TOOL_KO[name]);
  const m = /^mcp__(.+?)__(.+)$/.exec(name || '');
  return m ? m[1].replace(/^claude_ai_/, '') + ' · ' + m[2] : name;
}
const isSubagent = (name) => name === 'Task' || name === 'Agent';
function todoCount(input) {
  const list = Array.isArray(input && input.todos) ? input.todos : [];
  return tr('{done}/{all} 완료', { done: list.filter((t) => t.status === 'completed').length, all: list.length });
}
function toolSummary(name, input) {
  input = input || {};
  if (isSubagent(name)) return input.description || (input.prompt || '').slice(0, 120);
  if (name === 'TodoWrite') return todoCount(input);
  if (name === 'WebSearch') return input.query || '';
  if (name === 'Skill') return input.skill || input.command || '';
  if (name === 'Grep') return input.pattern + (input.path ? '  · ' + input.path : '');
  return input.command || input.file_path || input.notebook_path || input.pattern || input.url
    || input.description || input.prompt || JSON.stringify(input).slice(0, 120);
}
// Status line while a tool runs: "명령 실행 중: npm test", "하위 작업 중: 원인 찾기 (단계 3)".
function workingWords(card) {
  const name = card.dataset.name;
  const sum = String(toolSummary(name, card.toolInput) || '').replace(/\s+/g, ' ').slice(0, 60);
  if (isSubagent(name)) return tr('하위 작업 중: {sum}', { sum }) + (card.subCount ? ' (' + tr('단계 {n}', { n: card.subCount }) + ')' : '');
  return tr('{tool} 실행 중', { tool: toolLabel(name) }) + (sum ? ': ' + sum : '');
}
// A checklist from TodoWrite (not every CLI version uses it).
function todoList(input) {
  const list = Array.isArray(input && input.todos) ? input.todos : [];
  return h('ul', { class: 'todo-list' }, ...list.map((t) => h('li', { class: 'todo ' + (t.status || '') },
    h('span', { class: 'todo-mark' }, t.status === 'completed' ? '☑' : t.status === 'in_progress' ? '◐' : '☐'),
    h('span', null, t.status === 'in_progress' ? (t.activeForm || t.content) : t.content))));
}

// A subagent's answer comes wrapped by the CLI (tool list, a hand-back frame, the agent id,
// a usage tag, every line indented). Only the report is shown, plus a short usage line.
function subagentReport(raw) {
  let t = String(raw || '').replace(/<tools-used-before-summary>[\s\S]*?<\/tools-used-before-summary>/g, '');
  let usage = '';
  t = t.replace(/<usage>([\s\S]*?)<\/usage>/g, (all, u) => {
    const num = (k) => { const m = new RegExp(k + ':\\s*(\\d+)').exec(u); return m ? Number(m[1]) : null; };
    const parts = [];
    if (num('subagent_tokens') != null) parts.push(tr('토큰 {n}', { n: num('subagent_tokens').toLocaleString() }));
    if (num('tool_uses') != null) parts.push(tr('도구 {n}회', { n: num('tool_uses') }));
    if (num('duration_ms') != null) parts.push(tr('{s}초', { s: (num('duration_ms') / 1000).toFixed(1) }));
    usage = parts.join(' · ');
    return '';
  });
  const follows = t.indexOf('The report follows:');
  if (/\[Subagent hand-back\]/.test(t) && follows >= 0) t = t.slice(follows + 'The report follows:'.length);
  t = t.replace(/\n?\s*agentId: [0-9a-f]+ \(use SendMessage[^\n]*\)\s*$/, '');
  // Take away the indent the CLI put on every line.
  const lines = t.replace(/^\s*\n/, '').replace(/\s+$/, '').split('\n');
  const indent = Math.min(...lines.filter((l) => l.trim()).map((l) => l.match(/^ */)[0].length));
  if (indent > 0 && Number.isFinite(indent)) t = lines.map((l) => l.slice(indent)).join('\n'); else t = lines.join('\n');
  return { text: t.trim() || String(raw || ''), usage };
}

// Messages from inside a subagent carry parent_tool_use_id: they go into its card as
// steps instead of into the conversation.
function addSubStep(m, ts) {
  const card = state.toolCards.get(m.parent_tool_use_id);
  const steps = card && $('.sub-steps', card);
  if (!steps) return false;
  if (m.type === 'assistant') {
    for (const c of m.message.content || []) {
      if (c.type === 'tool_use') {
        card.subCount = (card.subCount || 0) + 1;
        const row = h('li', { class: 'sub-step running', 'data-name': c.name, 'data-id': c.id }, h('span', { class: 'sub-name' }, toolLabel(c.name)), h('span', { class: 'sub-sum' }, toolSummary(c.name, c.input)));
        row.toolInput = c.input; // a step the safety check stops gets the same notice as a main one
        state.subSteps.set(c.id, row);
        steps.append(row);
        steps.scrollTop = steps.scrollHeight;
        $('.tool-sum', card).textContent = toolSummary(card.dataset.name, card.toolInput) + ' · ' + tr('단계 {n}', { n: card.subCount });
      } else if (c.type === 'text' && c.text.trim()) {
        const note = $('.sub-note', card);
        note.textContent = c.text.trim().slice(0, 300);
        note.classList.remove('hidden');
      }
    }
  } else if (m.type === 'user' && Array.isArray(m.message && m.message.content)) {
    for (const c of m.message.content) {
      const row = c.type === 'tool_result' && state.subSteps.get(c.tool_use_id);
      if (row) {
        row.classList.remove('running'); if (c.is_error) row.classList.add('error'); state.subSteps.delete(c.tool_use_id);
        if (c.is_error) { let t = c.content; if (Array.isArray(t)) t = t.map((x) => (x.type === 'text' ? x.text : '')).join('\n'); autoDenied(row, String(t ?? ''), ts); }
      }
    }
  }
  tick();
  return true;
}

function addToolCard(block, ts) {
  const input = block.input || {};
  let body;
  let extra = null;
  if (isSubagent(block.name)) {
    // Steps show without opening the card; the full request is one tap away.
    extra = h('div', { class: 'sub-box' }, h('div', { class: 'sub-note hidden' }), h('ul', { class: 'sub-steps' }));
    body = h('div', { class: 'tool-body' }, h('div', { class: 'sys' }, tr('요청') + (input.subagent_type ? ' · ' + input.subagent_type : '')), h('pre', null, input.prompt || JSON.stringify(input, null, 2)));
  } else if (block.name === 'TodoWrite') {
    state.todos = Array.isArray(input.todos) ? input.todos : null;
    extra = todoList(input);
    body = h('div', { class: 'tool-body' });
  } else body = h('div', { class: 'tool-body' }, h('pre', null, JSON.stringify(block.input, null, 2)));
  const card = h('div', { class: 'tool running' + (isSubagent(block.name) ? ' subagent' : ''), 'data-id': block.id, 'data-name': block.name, 'data-start': String(ts || Date.now()) },
    h('div', { class: 'tool-head', onclick: () => card.classList.toggle('open') },
      h('span', { class: 'tool-name', title: block.name }, toolLabel(block.name)), h('span', { class: 'tool-sum' }, toolSummary(block.name, block.input)),
      h('span', { class: 'tool-state' }, tr('실행 중'))),
    toolActions(block.name, block.input, () => card),
    extra,
    body);
  card.toolInput = block.input;
  state.toolCards.set(block.id, card);
  if (groupable(block.name)) {
    const g = toolGroup();
    card.group = g; g.cards.push(card);
    $('.group-list', g).append(card);
    updateGroup(g);
  } else log().append(card);
  tick();
}

// Tool steps in a row fold into one line, as in the desktop app: "작업 중 · <what>" while
// they run, "명령 3개 · 읽기 1개" after; a tap opens the cards. File edits, subagents, the
// checklist and questions stay as cards of their own. Anything else in the log ends a group.
const groupable = (name) => !(isSubagent(name) || EDIT_TOOLS.has(name) || ['TodoWrite', 'AskUserQuestion', 'ExitPlanMode'].includes(name));
function toolGroup() {
  const last = log().lastElementChild;
  if (last && last.classList.contains('tool-group')) return last;
  const g = h('div', { class: 'tool-group' },
    h('div', { class: 'group-head', onclick: () => g.classList.toggle('open') },
      h('span', { class: 'group-mark' }), h('span', { class: 'group-text' }), h('span', { class: 'group-state' })),
    h('div', { class: 'group-list' }));
  g.cards = [];
  log().append(g);
  return g;
}
function updateGroup(g) {
  const cards = g.cards;
  const now = Date.now();
  const running = cards.filter((c) => c.classList.contains('running'));
  const errors = cards.filter((c) => c.classList.contains('error')).length;
  const start = Math.min(...cards.map((c) => Number(c.dataset.start) || now));
  const what = (c) => String((c.dataset.name === 'Bash' && c.toolInput && c.toolInput.description) || toolSummary(c.dataset.name, c.toolInput) || '').replace(/\s+/g, ' ');
  let text, st;
  if (running.length) {
    // A step still waiting for approval comes first; otherwise the newest running one.
    const asked = new Set([...state.permCards.values()].filter((p) => p.answer).map((p) => p.toolUseId));
    const c = running.find((x) => asked.has(x.dataset.id)) || running[running.length - 1];
    const waiting = asked.has(c.dataset.id);
    text = (waiting ? tr('승인 대기') : tr('작업 중')) + ' · ' + toolLabel(c.dataset.name) + (what(c) ? ': ' + what(c) : '');
    st = fmtElapsed(now - start);
  } else {
    if (cards.length === 1) text = toolLabel(cards[0].dataset.name) + (what(cards[0]) ? ' · ' + what(cards[0]) : '');
    else {
      const counts = new Map();
      for (const c of cards) { const l = toolLabel(c.dataset.name); counts.set(l, (counts.get(l) || 0) + 1); }
      text = [...counts].map(([l, n]) => tr('{label} {n}개', { label: l, n })).join(' · ');
    }
    // A step with no end time was cut off (stopped, session ended) and never got a result.
    const cut = cards.filter((c) => !c.dataset.end).length;
    const end = Math.max(...cards.map((c) => Number(c.dataset.end) || Number(c.dataset.start) || 0));
    st = (errors ? tr(easyOn() ? '안 된 시도 {n}' : '오류 {n}', { n: errors }) : cut ? tr('중단됨') : tr('완료')) + (end > start ? ' · ' + fmtElapsed(end - start) : '');
  }
  g.classList.toggle('running', running.length > 0);
  g.classList.toggle('error', errors > 0);
  $('.group-text', g).textContent = text;
  $('.group-state', g).textContent = st;
}

function addToolResult(block, ts) {
  const card = state.toolCards.get(block.tool_use_id);
  if (!card) return;
  let text = block.content;
  if (Array.isArray(text)) text = text.map((c) => (c.type === 'text' ? c.text : '[' + c.type + ']')).join('\n');
  text = String(text ?? '');
  if (block.is_error) card.classList.add('error');
  card.dataset.end = String(ts || Date.now());
  finishTool(card, block.is_error ? tr('오류') : tr('완료'));
  if (!block.is_error) afterToolEdit(card, ts);
  if (block.is_error) autoDenied(card, text, ts); // the auto mode's safety check said no: say so, offer to decide
  if (isSubagent(card.dataset.name) && !block.is_error) {
    for (const r of card.querySelectorAll('.sub-step.running')) r.classList.remove('running');
    const rep = subagentReport(text);
    $('.sub-box', card).append(h('div', { class: 'sub-result' }, renderMarkdown(rep.text.length > 20000 ? rep.text.slice(0, 20000) + '\n…' + tr('(생략)') : rep.text)),
      rep.usage ? h('div', { class: 'sub-usage' }, rep.usage) : null);
    return;
  }
  if (card.dataset.name === 'TodoWrite') return; // the checklist says it all
  $('.tool-body', card).append(h('div', { class: 'sys' }, tr('결과')), h('pre', null, text.length > 20000 ? text.slice(0, 20000) + '\n…' + tr('(생략)') : text));
}

function diffView(oldS, newS) {
  const pre = h('pre');
  for (const l of String(oldS ?? '').split('\n')) pre.append(h('span', { class: 'diff-del' }, '- ' + l));
  for (const l of String(newS ?? '').split('\n')) pre.append(h('span', { class: 'diff-add' }, '+ ' + l));
  return pre;
}

function permDetail(p) {
  const i = p.input || {};
  switch (p.toolName) {
    case 'Bash': return h('div', null, i.description ? h('div', { class: 'sys' }, i.description) : null, h('pre', null, i.command));
    case 'Edit': return h('div', null, h('div', { class: 'sys' }, i.file_path), diffView(i.old_string, i.new_string));
    case 'MultiEdit': return h('div', null, h('div', { class: 'sys' }, i.file_path), ...(i.edits || []).map((e) => diffView(e.old_string, e.new_string)));
    case 'Write': return h('div', null, h('div', { class: 'sys' }, i.file_path), h('pre', null, String(i.content || '').split('\n').slice(0, 60).join('\n')));
    case 'ExitPlanMode': return h('div', { class: 'plan-md' }, renderMarkdown(String(i.plan || '')));
    case 'AskUserQuestion': if (Array.isArray(i.questions)) return null; // the questions are the buttons below
      return h('pre', null, JSON.stringify(i, null, 2));
    default: return h('pre', null, JSON.stringify(i, null, 2));
  }
}

// The CLI's own "from now on" suggestions for one approval, in words.
function ruleWords(r) {
  const c = r.ruleContent;
  if (!c) return tr('{tool} 도구 전체', { tool: r.toolName });
  if (r.toolName === 'Bash') {
    const pre = c.match(/^(.+?)(?::\*| \*)$/);
    return pre ? tr("'{p}'(으)로 시작하는 명령", { p: pre[1] }) : tr("명령 '{c}'", { c });
  }
  return `${r.toolName}(${c})`;
}
function alwaysChoices(p) {
  const out = [];
  (p.suggestions || []).forEach((s, index) => {
    if (!s || typeof s !== 'object') return;
    if (s.type === 'addRules' && Array.isArray(s.rules) && s.rules.length) {
      const what = s.rules.map(ruleWords).join(', ');
      out.push({ index, scope: 'session', label: tr('이 세션 동안 묻지 않기'), sub: what });
      out.push({ index, scope: 'folder', label: tr('이 폴더에서 계속 묻지 않기'), sub: what + ' · ' + tr('폴더의 .claude/settings.local.json 에 저장') });
    } else if (s.type === 'setMode' && s.mode) {
      const label = s.mode === 'acceptEdits' ? tr('이 세션 동안 파일 수정은 묻지 않기') : tr("이 세션 동안 '{mode}' 모드로", { mode: s.mode });
      out.push({ index, scope: 'session', label, sub: s.mode === 'acceptEdits' ? tr("권한 모드가 '수정 자동 허용'으로 바뀝니다") : '' });
    } else if (s.type === 'addDirectories' && Array.isArray(s.directories) && s.directories.length) {
      out.push({ index, scope: 'session', label: tr('이 세션 동안 이 폴더도 작업 폴더로'), sub: s.directories.join(', ') });
    }
  });
  return out;
}

// "고쳐서 허용": the person rewrites what Claude proposed (the new text of an edit, a whole
// file, a command) and allows that instead. Claude is told the tool ran with this input.
const EDITABLE_INPUT = { Edit: 'new_string', Write: 'content', Bash: 'command' };
function editThenAllow(p, field, answer) {
  const i = p.input || {};
  const ta = h('textarea', { class: 'allow-edit', spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off', rows: p.toolName === 'Bash' ? '4' : '14' });
  ta.value = i[field];
  const what = p.toolName === 'Bash' ? tr('실행할 명령') : p.toolName === 'Write' ? tr('파일 전체 내용') : tr('바꿀 내용 (새 글)');
  fx.view = () => [h('div', { class: 'sheet-title' }, tr('고쳐서 허용'), h('span', { class: 'muted' }, p.toolName)),
    i.file_path ? h('div', { class: 'sheet-note mono' }, i.file_path) : null,
    p.toolName === 'Edit' && i.old_string ? h('details', { class: 'allow-old' }, h('summary', null, tr('바뀔 원래 부분 보기')), h('pre', null, i.old_string)) : null,
    h('div', { class: 'sheet-note' }, what), ta,
    h('div', { class: 'sheet-note' }, tr('고친 내용으로 실행합니다. Claude에게는 이 내용으로 실행되었다고 전해집니다.')),
    h('div', { class: 'sheet-btns' }, h('button', { class: 'btn', onclick: () => closeSheet() }, tr('취소')),
      h('button', { class: 'btn ok', onclick: () => {
        const v = ta.value;
        if (!v.trim() && p.toolName === 'Bash') { toast(tr('명령이 비어 있습니다')); return; }
        closeSheet();
        answer('allow', v === i[field] ? undefined : { updatedInput: { ...i, [field]: v } });
      } }, tr('이대로 허용')))];
  openSheet('fx');
  setTimeout(() => ta.focus(), 60);
}

// An MCP server asks the user something: a form (fields from its schema), or a page to open
// (a sign-in, say) and then "done".
function addElicitCard(e) {
  if (document.querySelector(`.elicit[data-id="${CSS.escape(e.requestId)}"]`)) return;
  const send = async (action, content) => {
    try { await api('POST', `/api/sessions/${state.sessionId}/elicitation/${encodeURIComponent(e.requestId)}`, { action, ...(content ? { content } : {}) }); }
    catch (err) { toast(tr('응답 실패') + ': ' + err.message); }
  };
  const fields = [];
  const props = (e.schema && e.schema.properties) || {};
  const required = new Set((e.schema && e.schema.required) || []);
  for (const key of (e.order && e.order.length ? e.order : Object.keys(props))) {
    const f = props[key] || {};
    const label = (f.title || key) + (required.has(key) ? ' *' : '');
    let input;
    if (Array.isArray(f.enum)) input = h('select', { class: 'sheet-input' }, h('option', { value: '' }, ''), ...f.enum.map((v, k) => h('option', { value: String(v) }, (f.enumNames && f.enumNames[k]) || String(v))));
    else if (f.type === 'boolean') input = h('input', { type: 'checkbox' });
    else input = h('input', { class: 'sheet-input', type: f.type === 'number' || f.type === 'integer' ? 'number' : f.format === 'email' ? 'email' : 'text', autocapitalize: 'off' });
    fields.push({ key, f, input });
  }
  const collect = () => {
    const c = {};
    for (const { key, f, input } of fields) {
      if (f.type === 'boolean') c[key] = input.checked;
      else if (input.value === '') { if (required.has(key)) return null; }
      else c[key] = f.type === 'number' || f.type === 'integer' ? Number(input.value) : input.value;
    }
    return c;
  };
  const url = e.mode === 'url' && /^https?:\/\//.test(e.url || '') ? e.url : null;
  const card = h('div', { class: 'perm elicit', 'data-id': e.requestId },
    h('h4', null, tr('{s} 서비스의 요청', { s: e.server || 'MCP' }) + (e.title ? ' · ' + e.title : '')),
    e.message ? h('div', { class: 'detail' }, renderMarkdown(String(e.message))) : null,
    url ? h('div', { class: 'sys mono' }, url) : null,
    ...fields.map(({ key, f, input }) => h('label', { class: 'elicit-field' }, h('div', { class: 'main' }, (f.title || key) + (required.has(key) ? ' *' : '')), f.description ? h('div', { class: 'sub' }, f.description) : null, input)),
    h('div', { class: 'actions' },
      url ? h('button', { class: 'btn', onclick: () => window.open(url, '_blank', 'noopener') }, tr('페이지 열기')) : null,
      h('button', { class: 'btn ok', onclick: () => { if (url) { send('accept'); return; } const c = collect(); if (!c) { toast(tr('* 표시한 칸을 채우세요')); return; } send('accept', c); } }, url ? tr('마쳤습니다') : tr('보내기')),
      h('button', { class: 'btn', onclick: () => send('decline') }, tr('거절')),
      h('button', { class: 'btn danger', onclick: () => send('cancel') }, tr('취소'))),
    h('div', { class: 'sys elicit-state' }));
  log().append(card); scrollDown(); updateEmpty();
}

// Plan mode: "keep planning" with what to change, sent back to Claude as the reason.
function planFeedback(answer) {
  const ta = h('textarea', { class: 'allow-edit', rows: '5', placeholder: tr('예: 3단계는 빼고, 테스트를 먼저 쓰세요') });
  fx.view = () => [h('div', { class: 'sheet-title' }, tr('계속 계획')), h('div', { class: 'sheet-note' }, tr('계획에서 고칠 점을 쓰면 Claude가 계획을 다시 세웁니다.')), ta,
    h('div', { class: 'sheet-btns' }, h('button', { class: 'btn', onclick: () => closeSheet() }, tr('취소')),
      h('button', { class: 'btn primary', onclick: () => { const v = ta.value.trim(); closeSheet(); answer('deny', { message: v ? tr('계획을 고쳐 주세요: ') + v : tr('아직 진행하지 말고 계획을 더 다듬어 주세요.') }); } }, tr('보내기')))];
  openSheet('fx');
  setTimeout(() => ta.focus(), 60);
}

// Edited input that turned risky: always asked (fingerprint when set up, else a plain question).
async function confirmEdited(risk, what) {
  if (nativeConfirm && confirmMode() !== 'off') {
    const r = await confirmUser(tr('위험한 승인') + ' · ' + risk, what);
    if (r.result === 'ok') return true;
    if (r.result !== 'none') return false;
  }
  return confirm(tr('고친 내용이 위험한 작업입니다: {r}\n\n{w}\n\n이대로 허용할까요?', { r: risk, w: what }));
}

function addPermCard(p) {
  if (state.permCards.has(p.requestId)) return;
  const answer = async (behavior, extra) => {
    if (behavior === 'allow') {
      const why = p.risk || (extra && extra.always ? tr('계속 허용 설정') : null);
      const i = p.input || {};
      const what = `${p.toolName}: ${String(i.command || i.file_path || i.notebook_path || i.url || '').slice(0, 280)}`;
      if (!await confirmAllow(why, what)) return;
    }
    for (const b of card.querySelectorAll('button')) b.disabled = true;
    const send = (body) => api('POST', `/api/sessions/${state.sessionId}/permissions/${encodeURIComponent(p.requestId)}`, body);
    try { await send({ behavior, ...extra }); }
    catch (e) {
      // Edited into something risky: asked again, on what will really run.
      if (e.status === 409 && e.body && e.body.risk && extra && extra.updatedInput) {
        const u = extra.updatedInput;
        const what = `${p.toolName}: ${String(u.command || u.file_path || '').slice(0, 280)}`;
        if (await confirmEdited(e.body.risk, what)) {
          try { await send({ behavior, ...extra, riskAck: true }); return; } catch (e2) { toast(tr('응답 실패') + ': ' + e2.message); }
        } else toast(tr('허용하지 않았습니다'));
      } else toast(tr('응답 실패') + ': ' + e.message);
      for (const b of card.querySelectorAll('button')) b.disabled = false;
    }
  };
  const actions = h('div', { class: 'actions' });
  // AskUserQuestion: the CLI's own answer format — allow with updatedInput.answers, one string
  // per question (several choices joined by ", "; "Other" is the typed text). Not checked against
  // the real CLI yet: the fake CLI in test/flow-test.js checks what is sent.
  if (p.toolName === 'AskUserQuestion' && Array.isArray(p.input?.questions)) {
    const picked = new Map(); // question -> Set of labels
    const other = new Map(); // question -> textarea
    const send = h('button', { class: 'btn ok', disabled: true }, tr('답변 보내기'));
    const answersNow = () => {
      const a = {};
      for (const qq of p.input.questions) {
        const labels = [...(picked.get(qq.question) || [])];
        const typed = (other.get(qq.question) || {}).value ? other.get(qq.question).value.trim() : '';
        const all = typed ? [...labels, typed] : labels;
        if (!all.length) return null;
        a[qq.question] = all.join(', ');
      }
      return a;
    };
    const refresh = () => { send.disabled = !answersNow(); };
    for (const qq of p.input.questions) {
      const multi = Boolean(qq.multiSelect);
      picked.set(qq.question, new Set());
      const box = h('div', { class: 'ask-q' }, h('div', { class: 'ask-head' }, qq.header ? h('span', { class: 'ask-chip' }, qq.header) : null, h('span', null, qq.question)),
        multi ? h('div', { class: 'sub' }, tr('여러 개 고를 수 있습니다')) : null);
      for (const o of qq.options || []) {
        const b = h('button', { class: 'btn opt', onclick: () => {
          const set = picked.get(qq.question);
          if (multi) { if (set.has(o.label)) set.delete(o.label); else set.add(o.label); }
          else { set.clear(); set.add(o.label); const ta = other.get(qq.question); if (ta) ta.value = ''; }
          for (const x of box.querySelectorAll('.opt')) x.classList.toggle('primary', set.has(x.dataset.label));
          refresh();
        }, 'data-label': o.label }, h('span', { class: 'ask-label' }, o.label), o.description ? h('span', { class: 'ask-desc' }, o.description) : null);
        box.append(b);
      }
      const ta = h('textarea', { class: 'allow-edit ask-other', rows: '2', placeholder: tr('기타 (직접 입력)') });
      ta.addEventListener('input', () => {
        if (!multi && ta.value.trim()) { picked.get(qq.question).clear(); for (const x of box.querySelectorAll('.opt')) x.classList.remove('primary'); }
        refresh();
      });
      other.set(qq.question, ta);
      box.append(ta);
      actions.append(box);
    }
    send.onclick = () => { const a = answersNow(); if (a) answer('allow', { updatedInput: { ...p.input, answers: a } }); };
    actions.append(send);
  } else if (p.toolName === 'ExitPlanMode') {
    // As on the PC: go ahead with edits allowed, go ahead asking for each edit, or keep planning.
    actions.append(h('button', { class: 'btn ok', onclick: () => answer('allow', { setMode: 'acceptEdits' }) }, tr('진행 · 편집 자동 승인')));
    actions.append(h('button', { class: 'btn', onclick: () => answer('allow') }, tr('진행 · 편집마다 확인')));
    actions.append(h('button', { class: 'btn', onclick: () => planFeedback(answer) }, tr('계속 계획 (고칠 점 쓰기)…')));
  } else {
    actions.append(h('button', { class: 'btn ok', onclick: () => answer('allow') }, tr('허용')));
    const field = EDITABLE_INPUT[p.toolName];
    if (field && typeof (p.input || {})[field] === 'string') actions.append(h('button', { class: 'btn', onclick: () => editThenAllow(p, field, answer) }, tr('고쳐서 허용…')));
  }
  // "Allow from now on": the choices open under the buttons.
  // Easy mode: no rules kept for the folder (what they allow is too technical to show).
  const choices = p.toolName === 'AskUserQuestion' || p.toolName === 'ExitPlanMode' ? [] : alwaysChoices(p).filter((c) => !(easyOn() && c.scope === 'folder'));
  const list = h('div', { class: 'always-list hidden' }, ...choices.map((c) => h('button', { class: 'opt-row', onclick: () => answer('allow', { always: { scope: c.scope, index: c.index } }) },
    h('span', { class: 'check' }, '✓'), h('div', { class: 'grow' }, h('div', { class: 'main' }, easyOn() ? (c.scope === 'folder' ? tr('이 폴더에서는 다시 묻지 않기') : tr('이번 대화에서는 다시 묻지 않기')) : c.label), c.sub && !easyOn() ? h('div', { class: 'sub' }, c.sub) : null))));
  if (choices.length) actions.append(h('button', { class: 'btn', onclick: () => list.classList.toggle('hidden') }, tr('계속 허용…')));
  actions.append(h('button', { class: 'btn danger', onclick: () => answer('deny') }, tr('거부')));
  const easy = easyOn() && p.toolName !== 'ExitPlanMode' && p.toolName !== 'AskUserQuestion';
  const card = h('div', { class: 'perm' + (p.risk ? ' risky' : '') }, h('h4', null, p.toolName === 'AskUserQuestion' ? tr('Claude의 질문') : tr('승인 요청') + ' · ' + (easyOn() ? toolLabel(p.toolName) : p.toolName)), p.risk ? h('div', { class: 'risk' }, '⚠ ' + p.risk) : null,
    easy ? h('div', { class: 'easy-sum' }, easyPermSummary(p)) : null,
    easy ? h('details', { class: 'detail easy-detail', ...(p.risk || (p.toolName === 'Bash' && easyCompound((p.input || {}).command)) ? { open: '' } : {}) }, h('summary', null, tr('자세히 보기')), permDetail(p)) : h('div', { class: 'detail' }, permDetail(p)), actions, choices.length ? list : null);
  // Keyboard (wide screens): Y allows, N denies the oldest open request.
  // AskUserQuestion needs a choice first, so Y does not answer it.
  card.answer = answer; card.simple = p.toolName !== 'AskUserQuestion'; card.toolUseId = p.toolUseId; card.perm = p;
  if (card.simple) for (const [b, k] of [[actions.querySelector('.btn.ok'), 'Y'], [actions.querySelector('.btn.danger'), 'N']]) b.append(h('span', { class: 'kbd wide-only' }, k));
  state.permCards.set(p.requestId, card);
  log().append(card);
  scrollDown(true);
}

function resolvePerm(e) {
  const card = state.permCards.get(e.requestId);
  if (!card) return;
  card.classList.add('done');
  card.answer = null;
  // Run time starts when the tool is allowed, not when approval was asked.
  const tool = card.toolUseId && state.toolCards.get(card.toolUseId);
  if (tool && e.behavior === 'allow' && tool.classList.contains('running')) tool.dataset.start = String(e.ts || Date.now());
  const label = tr({ allow: '허용함', deny: '거부함', cancelled: '취소됨', dropped: '세션 종료로 무효' }[e.behavior] || e.behavior)
    + (e.always === 'session' ? ' · ' + tr('이 세션 동안 계속') : e.always === 'folder' ? ' · ' + tr('이 폴더에서 계속') : '');
  $('.actions', card).replaceWith(h('div', { class: 'verdict' }, label));
  const list = $('.always-list', card); if (list) list.remove();
}

function onEvent(e) {
  switch (e.kind) {
    case 'ready': if (state.status === 'starting') setStatus('idle'); if (!state.models.length) setTimeout(loadModels, 1500);
      setTimeout(fetchMcp, 8000); // drawer count; connectors connect a few seconds after start
      break;
    case 'settings':
      state.cur = { model: e.model, resolvedModel: e.resolvedModel, effort: e.effort, permissionMode: e.permissionMode };
      renderChips(); break;
    case 'user_sent': {
      state.suggestStale = true; setSuggestion(null);
      log().append(userBubble(e.text, e));
      const t = e.text || (e.images ? tr('사진 {n}장', { n: e.images }) : '');
      if (!state.title && t) { state.title = t; $('#session-label').textContent = t; }
      setStatus('busy', e.ts); state.busySince = e.ts; // a new turn starts the clock again
      scrollDown(true); break;
    }
    case 'permission_request': addPermCard(e); tick(); break;
    case 'permission_resolved': resolvePerm(e); tick(); break;
    case 'elicitation': addElicitCard(e); tick(); break;
    case 'elicitation_resolved': { const c = document.querySelector(`.elicit[data-id="${CSS.escape(e.requestId)}"]`); if (c) { c.classList.add('done'); for (const b of c.querySelectorAll('button, input, select, textarea')) b.disabled = true; const st = c.querySelector('.elicit-state'); if (st) st.textContent = e.action === 'accept' ? tr('보냈습니다') : e.action === 'decline' ? tr('거절했습니다') : tr('취소했습니다'); } break; }
    case 'interrupt_sent': sys(tr('중지 요청함')); break;
    case 'procs_killed': sys(tr('실행 중이던 명령 {n}개를 종료했습니다', { n: e.count })); pollProcs(); break;
    case 'renamed':
      state.title = e.title; $('#session-label').textContent = e.title || tr('새 대화'); break;
    case 'files_rewound':
      sys('↶ ' + tr('파일 {n}개를 요청 전 상태로 되돌렸습니다 (다음 메시지에서 Claude에게 알립니다)', { n: (e.files || []).length }));
      refreshOpenTabs(e.files || []); if (sheetKind === 'changes') loadChanges(); break;
    case 'file_reverted':
      sys(`↶ ${baseName(e.path)} ${e.removed ? tr('휴지통으로 옮김 (이 대화에서 새로 만든 파일)') : tr('대화 시작 전 내용으로 되돌림')}`);
      refreshOpenTabs([e.path]); break;
    case 'made_files': { // documents a turn's commands made (a Write already has its own card)
      const docs = (e.files || []).filter(isDocFile);
      if (docs.length && !state.inReplay) {
        log().append(madeFilesCard(docs)); scrollDown();
        if (typeof fxRecentTouch === 'function') for (const p of docs) fxRecentTouch(p, 'claude'); // "🤖 Claude가 만든 파일" lists them too
      }
      break;
    }
    case 'restored': {
      setStatus('starting');
      const more = (e.interrupted ? ' ' + tr('하던 작업은 중간에 끊겼으니, 이어서 하려면 메시지를 보내세요.') : '')
        + (e.droppedApprovals ? ' ' + tr('승인 대기 {n}건은 취소되었습니다.', { n: e.droppedApprovals }) : '');
      sys('↻ ' + tr('브리지가 다시 시작되어 이 대화를 자동으로 이어서 열었습니다.') + more);
      refreshSessions(); break;
    }
    case 'prefs':
      if (state.info) state.info.promptSuggestions = e.promptSuggestions;
      renderSuggestion(); if (sheetKind === 'mode') renderSheet(); break;
    case 'exited':
      setSuggestion(null);
      if (e.restarting) { setStatus('exited'); sys(tr('브리지가 다시 시작되는 중입니다. 이 대화는 다시 켜지면 자동으로 이어집니다.')); break; }
      setStatus('exited');
      log().append(h('div', { class: 'sys' }, tr('세션 종료됨 (code {code})', { code: e.code }) + ' ',
        h('button', { class: 'btn small', onclick: () => resumeSession(state.sessionId) }, tr('이어가기'))));
      break;
    case 'stderr':
      if (/dangerously-skip-permissions cannot be used with root/.test(e.text)) {
        sys(tr('모든 권한 허용 모드는 Claude가 root 계정에서 거부합니다. 권한 모드에서 실행 계정을 일반 사용자로 고른 뒤 새 세션을 시작하세요.'), 'err');
      } else if (easyOn() && prefs.mode === 'auto' && /auto mode|permission[- ]mode[^\n]*auto/i.test(e.text)) {
        easyAutoFallback();
      } else if (e.text.trim()) {
        if (easyOn()) { log().append(easyErrorLine(tr('Claude 쪽에서 알림이 왔습니다. 대부분 그대로 두어도 됩니다.'), e.text.trim().slice(0, 2000))); scrollDown(); }
        else sys(e.text.trim().slice(0, 500), 'err');
      }
      break;
    case 'bridge_error':
      if (easyOn()) { log().append(easyErrorLine(tr('문제가 생겼습니다. 다시 보내 보거나, 메뉴의 상태 점검을 눌러 보세요.'), e.message)); scrollDown(); }
      else sys(tr('브리지 오류') + ': ' + e.message, 'err');
      break;
    case 'bridge_warning': sys(e.message); break;
    case 'cwd':
      // Claude moved into a worktree (EnterWorktree) or back: the files and changes follow
      state.sessionCwd = e.cwd;
      sys(e.why === 'worktree' ? tr('작업 폴더가 worktree로 바뀌었습니다: {p}', { p: shortPath(e.cwd) }) + (e.branch ? ' (' + e.branch + ')' : '') : tr('작업 폴더가 원래 자리로 돌아왔습니다: {p}', { p: shortPath(e.cwd) }));
      if (typeof chg !== 'undefined') chg.data = null;
      break;
    case 'claude': onClaude(e.data, e.ts); break;
    default: break;
  }
  scrollDown();
}

function onClaude(m, ts) {
  // A suggestion made just before the CLI read the new message can arrive after
  // user_sent: from user_sent until that turn's result, suggestions are stale.
  if (m.type === 'prompt_suggestion') { if (!state.suggestStale) setSuggestion(m.suggestion); return; }
  if (m.type === 'assistant') setSuggestion(null); // a turn is running again
  if (m.type === 'result') state.suggestStale = false;
  if (m.type === 'system' && m.subtype === 'init') {
    if (state.cur && !state.cur.resolvedModel) { state.cur.resolvedModel = m.model; renderChips(); }
    if (Array.isArray(m.slash_commands)) slash.list = m.slash_commands;
    // Easy mode asked for "auto"; a plan or CLI without it starts in another mode: use
    // "accept edits" instead (asks before commands), and say so once.
    if (easyOn() && prefs.mode === 'auto' && m.permissionMode && m.permissionMode !== 'auto' && m.permissionMode !== 'plan') easyAutoFallback();
    return;
  }
  if (m.type === 'system' && m.subtype === 'status' && m.status === 'compacting') { sys(tr('대화를 압축하는 중…')); return; }
  if (m.type === 'system' && m.subtype === 'compact_boundary') {
    const md = m.compact_metadata || {};
    const k = (n) => (n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n));
    if (md.post_tokens) { state.ctxTokens = md.post_tokens; renderCtx(); }
    sys(tr('대화를 압축했습니다') + (md.pre_tokens && md.post_tokens ? ' (' + tr('{a} → {b} 토큰', { a: k(md.pre_tokens), b: k(md.post_tokens) }) + ')' : '') + (md.trigger === 'auto' ? ' · ' + tr('자동') : ''));
    return;
  }
  if (m.parent_tool_use_id && (m.type === 'assistant' || m.type === 'user') && addSubStep(m, ts)) return;
  if (m.type === 'assistant') {
    // After /compact the CLI sends the kept recent messages again, with the same uuid.
    if (m.uuid) { if (state.seenUuids.has(m.uuid)) return; state.seenUuids.add(m.uuid); }
    const u = m.message.usage; // what this call sent + wrote = how full the context is now
    if (u && (u.input_tokens || u.cache_read_input_tokens)) { state.ctxTokens = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.output_tokens || 0); renderCtx(); }
    for (const c of m.message.content || []) {
      if (c.type === 'text' && c.text.trim()) log().append(h('div', { class: 'msg assistant' }, renderMarkdown(c.text)));
      else if (c.type === 'tool_use') addToolCard(c, ts);
    }
    return;
  }
  if (m.type === 'user') {
    const content = m.message?.content;
    if (Array.isArray(content)) for (const c of content) if (c.type === 'tool_result') addToolResult(c, ts);
    return;
  }
  if (m.type === 'result') {
    setStatus('idle');
    autoRestore(ts);
    const secs = m.duration_ms ? tr('{s}초', { s: (m.duration_ms / 1000).toFixed(1) }) : '';
    const c = ctxInfo();
    const extra = (c ? ' · ' + tr('컨텍스트 {k} ({p}%)', { k: c.k, p: c.pct }) : '') + (typeof m.total_cost_usd === 'number' && m.total_cost_usd > 0 ? ' · ' + tr('누적 API 환산 ${c}', { c: m.total_cost_usd.toFixed(2) }) : '');
    if ((m.subtype !== 'success' || m.is_error) && easyOn()) { log().append(easyErrorLine(tr(EASY_ERR[m.subtype] || '작업이 끝나지 못했습니다. "다시 해 줘"라고 보내 보세요.'), m.subtype + (typeof m.result === 'string' ? '\n' + m.result.slice(0, 1500) : ''))); scrollDown(); }
    else if (m.subtype !== 'success' || m.is_error) sys(tr('오류로 끝남 ({kind})', { kind: m.subtype }) + ' ' + secs + extra, 'err');
    else sys(tr('완료') + ' · ' + secs + extra);
    if (c && c.pct >= 70 && !state.compactOffered) {
      state.compactOffered = true;
      log().append(h('div', { class: 'sys' }, tr('컨텍스트가 {p}% 찼습니다. 압축하면 앞 대화를 요약해 이어 갑니다.', { p: c.pct }) + ' ',
        h('button', { class: 'btn small', onclick: async () => { const i = $('#input'); const draft = i.value; i.value = '/compact'; await send(); if (draft && !i.value) { i.value = draft; autosize(); } } }, tr('지금 압축 (/compact)'))));
      scrollDown();
    }
    fetchUsage(); // a turn just spent some of the plan limit
  }
}

// How full the context is, from the last main-thread call (1M for [1m] models, else 200k).
function ctxInfo() {
  if (!state.ctxTokens) return null;
  const model = String((state.cur && (state.cur.resolvedModel || state.cur.model)) || '');
  const limit = /\[1m\]|-1m\b/i.test(model) ? 1e6 : 2e5;
  const n = state.ctxTokens;
  return { n, pct: Math.min(100, Math.round((n / limit) * 100)), k: n >= 1000 ? Math.round(n / 1000) + 'k' : String(n) };
}
function renderCtx() {
  const c = ctxInfo();
  let el = $('#ctx-mini');
  if (!el) { el = h('span', { id: 'ctx-mini', class: 'ctx-mini' }); $('#session-cwd').after(el); }
  el.textContent = c ? tr('컨텍스트 {k} · {p}%', { k: c.k, p: c.pct }) : '';
  el.classList.toggle('warn-text', Boolean(c && c.pct >= 70));
  if (c && c.pct < 60) state.compactOffered = false;
}

function setHeader(title, cwd) {
  $('#session-label').textContent = title;
  $('#session-cwd').textContent = cwd || '';
}

async function connect(id) {
  if (state.es) { state.es.close(); state.es = null; }
  clearTimeout(state.reconnectTimer);
  state.sessionId = id; store('pocketSession', id);
  state.replayUntil = 0; state.inReplay = false; // until this session's own count comes
  if (state.mcp && state.mcp.sessionId !== id) resetMcp();
  state.lastSeq = 0; state.reconnectNoted = false; state.title = null; state.suggestStale = false; setSuggestion(null);
  state.toolCards.clear(); state.permCards.clear(); state.subSteps.clear(); state.todos = null; state.seenUuids.clear(); state.ctxTokens = 0; state.compactOffered = false; renderCtx();
  log().replaceChildren(); updateEmpty();
  $('#btn-changes').classList.remove('hidden'); chg.data = null;
  setHeader(tr('불러오는 중…'), '');
  setStatus('starting');
  closeOverlays();
  try {
    const s = await api('GET', '/api/sessions/' + id);
    if (id !== state.sessionId) return;
    state.replayUntil = Number(s.lastSeq) || 0; // events up to here happened before this view: a replay
    state.sessionCwd = s.cwd; state.title = s.title;
    state.cur = { model: s.model, resolvedModel: s.resolvedModel, effort: s.effort, permissionMode: s.permissionMode };
    state.curRunAs = s.runAs || null;
    renderChips();
    setHeader(s.title || tr('새 대화'), s.cwd);
    // Wide: the file pane follows the session's folder unless already inside it.
    if (isWide() && paneOpen('right') && !(state.filesPath === s.cwd || (state.filesPath || '').startsWith(s.cwd + '/'))) openDir(s.cwd);
    if (s.resumed) await renderHistory(id);
    if (s.status !== 'starting') setStatus(s.status);
  } catch { /* the stream below reports problems */ }
  if (id === state.sessionId) openStream(id);
  if (drawerOpen()) refreshSessions(); // mark the current session
}

// "새 세션": an empty chat. The session itself starts with the first message, in
// the folder shown under the greeting and with the chosen model and mode.
function startNew(cwd) {
  if (state.es) { state.es.close(); state.es = null; }
  clearTimeout(state.reconnectTimer);
  state.sessionId = null; store('pocketSession', null);
  resetMcp();
  state.cur = null; state.title = null; state.sessionCwd = null; state.suggestStale = false; setSuggestion(null);
  state.toolCards.clear(); state.permCards.clear(); state.subSteps.clear(); state.todos = null; state.seenUuids.clear(); state.ctxTokens = 0; state.compactOffered = false; renderCtx();
  state.newCwd = cwd || state.newCwd || state.info.defaultCwd;
  state.newWorktree = null; // set again by "새 git worktree에서 새 세션" after this
  log().replaceChildren();
  $('#btn-changes').classList.add('hidden'); chg.data = null;
  setHeader(tr('새 세션'), '');
  $('#empty-cwd').textContent = state.newCwd;
  setStatus(null);
  renderChips();
  updateEmpty();
  closeOverlays();
  if (drawerOpen()) refreshSessions();
}

// Folder the drawer's history and a new file browser start from.
function currentCwd() { return state.sessionCwd || state.newCwd || state.filesPath || state.info.defaultCwd; }

// Earlier turns of a resumed session, read by the bridge from the CLI's own log.
async function renderHistory(id) {
  let hist;
  try { hist = await api('GET', `/api/sessions/${id}/history`); } catch (e) { sys(tr('이전 대화를 불러오지 못했습니다') + ': ' + e.message, 'err'); return; }
  if (id !== state.sessionId) return;
  if (!hist.found || !hist.items.length) { sys(tr('이전 대화 기록이 없습니다')); return; }
  if (hist.total > hist.items.length) sys(tr('앞의 {n}개 항목은 생략했습니다', { n: hist.total - hist.items.length }));
  state.histReplay = true; // old steps: what happened, no live buttons
  for (const it of hist.items) {
    if (it.t === 'user') log().append(userBubble(it.text, { id: it.id }));
    else if (it.t === 'text') log().append(h('div', { class: 'msg assistant' }, renderMarkdown(it.text)));
    else if (it.t === 'tool_use') addToolCard({ id: it.id, name: it.name, input: it.input }, it.ts);
    else if (it.t === 'tool_result') addToolResult({ tool_use_id: it.toolUseId, content: it.text, is_error: it.isError }, it.ts);
  }
  state.histReplay = false;
  for (const card of state.toolCards.values()) if (card.classList.contains('running')) finishTool(card, tr('결과 없음'));
  log().append(h('div', { class: 'divider' }, tr('여기부터 이어서')));
  scrollDown(true);
}

// The event stream authenticates with a one-time ticket (EventSource cannot send
// headers). Browser auto-reconnect is disabled: on any error we close the stream,
// re-verify the server, get a fresh ticket and resume from the last event seen.
// The bridge stopped answering while the app is open (Android ended Termux, or it
// crashed): after 10 s the app starts it again, at most once a minute. The app checks
// first that nothing answers on the port, and reloads this page when the bridge is back.
function reviveBridge() {
  if (!NATIVE || !NATIVE.bridgeGone || !state.downSince) return;
  if (Date.now() - state.downSince < 10000 || Date.now() - (state.reviveAt || 0) < 60000) return;
  state.reviveAt = Date.now();
  sys(tr('브리지가 응답하지 않아 다시 켜는 중…'));
  NATIVE.bridgeGone();
}

async function openStream(id) {
  if (id !== state.sessionId) return;
  // Only the latest call opens a stream: the watchdog may call again while an earlier call waits
  // for its ticket, and two streams would both stay open (박 부장 0.74.2).
  const gen = state.streamGen = (state.streamGen || 0) + 1;
  let ticket;
  try { ticket = (await api('POST', `/api/sessions/${id}/ticket`)).ticket; }
  catch (e) {
    if (gen !== state.streamGen) return;
    if (e.status === 404) { // the bridge restarted and no longer has this session
      setStatus('exited');
      log().append(h('div', { class: 'sys' }, tr('세션이 닫혔습니다 (오래 쉬었거나 브리지가 다시 시작됨)') + ' ',
        h('button', { class: 'btn small', onclick: () => resumeSession(id) }, tr('이어가기'))));
      scrollDown(true);
      return;
    }
    if (e.status === 503 && e.body && e.body.restoring) {
      if (!state.restoreNoted) { sys(tr('브리지가 다시 시작되어 이 대화를 여는 중…')); state.restoreNoted = true; }
    } else {
      if (!state.reconnectNoted) { if (easyOn()) sys(tr('앱이 휴대폰의 작업 프로그램(브리지)에 다시 연결하는 중입니다. 잠시 기다려 주세요.'), 'err'); else sys(tr('브리지 연결 대기 중…') + ' (' + e.message + ')', 'err'); state.reconnectNoted = true; state.downSince = Date.now(); }
      reviveBridge();
    }
    state.reconnectTimer = setTimeout(() => openStream(id), 3000);
    return;
  }
  if (id !== state.sessionId || gen !== state.streamGen) return;
  if (state.es) { try { state.es.close(); } catch { /* closed */ } state.es = null; }
  const es = new EventSource(`/api/sessions/${id}/events?${q({ since: state.lastSeq, ticket })}`);
  es.onopen = () => {
    const back = state.reconnectNoted || state.restoreNoted || state.streamDropped; // after a break: maybe a new bridge
    state.downSince = 0; state.restoreNoted = false; state.streamDropped = false;
    if (state.reconnectNoted) { sys(tr('다시 연결됨')); state.reconnectNoted = false; }
    if (back) checkBridgeVersion();
  };
  state.streamAlive = Date.now();
  es.addEventListener('ping', () => { state.streamAlive = Date.now(); });
  // the bridge keeps the last few thousand events; away longer, the ones before were dropped (이 대리 0.74.2)
  es.addEventListener('gap', (ev) => {
    let n = 0; try { n = JSON.parse(ev.data).missed; } catch { /* no count */ }
    sys(tr('오래 떨어져 있던 사이의 진행 내용 일부({n}개)는 화면에 다시 받지 못했습니다. 무엇을 했는지는 Claude에게 물어보세요.', { n }));
  });
  es.onmessage = (ev) => {
    state.streamAlive = Date.now();
    try {
      const e = JSON.parse(ev.data);
      if (e.seq <= state.lastSeq) return;
      state.lastSeq = e.seq;
      state.inReplay = e.seq <= (state.replayUntil || 0);
      if (e.ts) state.bridgeTs = e.ts; // the bridge's clock (a PC browser's may differ)
      onEvent(e);
    } catch (err) { console.error(err); }
  };
  es.onerror = () => {
    es.close();
    if (state.es !== es) return;
    state.verifiedAt = 0; state.streamDropped = true;
    state.reconnectTimer = setTimeout(() => openStream(id), 2000);
  };
  state.es = es;
}

// A stream can die without an error (the app in the background, Android cutting its network):
// the bridge sends a ping every 15 s, so 40 s of nothing means it is gone; open it again from the
// last event seen. Coming back to the app checks at once. (2026-12-19: a turn Claude started on
// its own, after a background job, showed only when the conversation was opened again.)
function streamStale(ms) { return state.es && state.sessionId && Date.now() - (state.streamAlive || 0) > ms; }
function reopenStream() {
  const es = state.es; state.es = null; try { es.close(); } catch { /* closed */ }
  clearTimeout(state.reconnectTimer); state.streamDropped = true;
  openStream(state.sessionId);
}
// (not only while visible: the app's page has been seen saying "hidden" while on screen)
setInterval(() => { if (streamStale(40000)) reopenStream(); }, 5000);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && streamStale(20000)) reopenStream(); });

let sending = false;
async function send() {
  const input = $('#input');
  let text = input.value.trim();
  if ((!text && !attach.items.length) || sending) return;
  if (attach.busy) { toast(tr('사진을 준비하는 중입니다. 잠시 후 다시 보내 주세요.')); return; }
  if (voice.on) voiceEnd(true); // what is in the box is what gets sent
  sending = true; $('#btn-send').disabled = true;
  try {
    if (!state.sessionId) await newSession(state.newCwd || currentCwd());
    else if (state.status === 'exited') await resumeSession(state.sessionId, true);
    const items = attach.items.slice();
    const files = items.filter((a) => a.kind === 'file');
    for (const a of files) if (!a.path) a.path = await uploadAttachment(a); // kept on the item, so a retry does not upload twice
    if (files.length) text = (text ? text + '\n\n' : '') + tr('첨부 파일:') + '\n' + files.map((a) => a.path).join('\n');
    const images = items.filter((a) => a.kind === 'image');
    const body = { text };
    if (images.length) {
      body.images = images.map((a) => ({ mediaType: a.mediaType, data: a.data }));
      body.attachId = 'a' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
      rememberThumbs(body.attachId, images.map((a) => a.url));
    }
    try {
      try { await api('POST', `/api/sessions/${state.sessionId}/messages`, body); }
      catch (e) {
        // The bridge closed it meanwhile (idle while the app was in the background, or a
        // restart): open it again and send once more, instead of failing the message.
        if (e.status !== 404 && !(e.status === 409 && e.body && e.body.exited)) throw e;
        await resumeSession(state.sessionId, true);
        sys(tr('쉬는 동안 닫힌 대화를 다시 열었습니다'));
        await api('POST', `/api/sessions/${state.sessionId}/messages`, body);
      }
    } catch (e) { if (body.attachId) sentThumbs.delete(body.attachId); throw e; }
    input.value = ''; autosize();
    // Only what was sent: anything added meanwhile stays. Sent photos' URLs now belong to the bubble.
    attach.items = attach.items.filter((a) => !items.includes(a));
    renderAttach();
  } catch (e) { toast(tr('전송 실패') + ': ' + e.message); }
  finally { sending = false; $('#btn-send').disabled = false; }
}

// ------------------------------------------------------------------ attachments
// The + button: camera, photos, files (and paste / drop on wide screens). Photos are
// shrunk here and go with the message as image blocks, so Claude sees them at once.
// Other files are uploaded to the inbox folder and their paths added to the message.

const ATT_MAX_IMAGES = 8;
// Long side. Enough to read code off a monitor photo, and within the API's 2000 px
// limit for requests that carry many images (the whole conversation is resent each turn).
const ATT_MAX_EDGE = 2000;
const ATT_MAX_TOTAL_B64 = 20 * 1024 * 1024; // per message, as the bridge allows
const ATT_KEEP_BYTES = 1536 * 1024; // PNG/GIF/WebP this small and this size are sent unchanged
const ATT_MAX_FILE = 25 * 1024 * 1024; // the bridge's upload limit
const ATT_KEEP_TYPES = ['image/png', 'image/gif', 'image/webp'];
const attach = { items: [], busy: 0 };
const sentThumbs = new Map(); // attachId -> object URLs, for the sent message bubble

function rememberThumbs(id, urls) {
  sentThumbs.set(id, urls);
  while (sentThumbs.size > 40) {
    const [old, list] = sentThumbs.entries().next().value;
    list.forEach((u) => URL.revokeObjectURL(u)); sentThumbs.delete(old);
  }
}

function blobToB64(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ''));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

// A photo ready to send, or null when the WebView cannot decode it (HEIC, say).
// Drawn through an <img>, which knows the size before decoding the pixels and
// applies the camera's EXIF rotation.
async function prepareImage(file) {
  const src = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = src;
    try { await img.decode(); } catch { return null; }
    const w = img.naturalWidth; const hh = img.naturalHeight;
    if (!w || !hh) return null;
    const scale = Math.min(1, ATT_MAX_EDGE / Math.max(w, hh));
    let blob = file; let mediaType = file.type;
    // JPEGs are always redrawn: the redraw bakes in the camera's rotation.
    if (scale < 1 || file.size > ATT_KEEP_BYTES || !ATT_KEEP_TYPES.includes(file.type)) {
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(w * scale)); c.height = Math.max(1, Math.round(hh * scale));
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height); // transparent PNG -> white, not black
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, 0, 0, c.width, c.height);
      blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.88));
      mediaType = 'image/jpeg';
      c.width = c.height = 0; // free the canvas memory now
      if (!blob) return null;
    }
    const data = await blobToB64(blob);
    if (data.length > 5 * 1024 * 1024) return null;
    return { kind: 'image', name: file.name || tr('사진'), mediaType, data, size: blob.size, url: URL.createObjectURL(blob) };
  } finally { URL.revokeObjectURL(src); }
}

async function addAttachments(files) {
  files = [...files];
  if (!files.length) return;
  attach.busy++; renderAttach();
  try {
    for (const f of files) {
      const isImage = /^image\//.test(f.type) && f.type !== 'image/svg+xml';
      if (isImage && attach.items.filter((a) => a.kind === 'image').length < ATT_MAX_IMAGES) {
        const img = await prepareImage(f);
        const total = attach.items.reduce((n, a) => n + (a.data ? a.data.length : 0), 0);
        if (img && total + img.data.length > ATT_MAX_TOTAL_B64) {
          URL.revokeObjectURL(img.url);
          toast(tr('사진이 너무 많습니다. 나눠서 보내 주세요.')); continue;
        }
        if (img) { attach.items.push(img); renderAttach(); continue; }
      } else if (isImage) {
        toast(tr('사진은 한 번에 {n}장까지 보낼 수 있습니다. 나머지는 파일로 올립니다.', { n: ATT_MAX_IMAGES }));
      }
      if (f.size > ATT_MAX_FILE) { toast(f.name + ': ' + tr('25MB가 넘어 첨부할 수 없습니다')); continue; }
      attach.items.push({ kind: 'file', name: f.name || 'file', size: f.size, file: f });
      renderAttach();
    }
  } catch (e) { toast(tr('첨부 실패') + ': ' + e.message); }
  finally { attach.busy--; renderAttach(); }
}

function removeAttachment(item) {
  if (sending) { toast(tr('보내는 중에는 뺄 수 없습니다')); return; }
  attach.items = attach.items.filter((a) => a !== item);
  if (item.url) URL.revokeObjectURL(item.url);
  renderAttach();
}

function renderAttach() {
  const tray = $('#attach-tray');
  const kids = attach.items.map((a) => a.kind === 'image'
    ? h('div', { class: 'att-thumb', title: a.name },
      h('img', { src: a.url, alt: a.name }),
      h('button', { class: 'att-x', title: tr('빼기'), onclick: () => removeAttachment(a) }, '✕'))
    : h('div', { class: 'att-file', title: a.path || a.name },
      h('span', { class: 'att-icon' }, '📄'),
      h('span', { class: 'att-name' }, a.name), h('span', { class: 'muted' }, fmtSize(a.size)),
      h('button', { class: 'att-x', title: tr('빼기'), onclick: () => removeAttachment(a) }, '✕')));
  if (attach.busy) kids.push(h('div', { class: 'att-busy' }, h('span', { class: 'spinner' }), tr('준비 중')));
  tray.replaceChildren(...kids);
  tray.classList.toggle('hidden', !kids.length);
}

async function uploadAttachment(a) {
  const d = new Date();
  const stamp = `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
  const safe = a.name.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(-120) || 'file';
  const inbox = (state.info && state.info.inbox) || '/root/pocket-inbox';
  for (let n = 0; ; n++) {
    const p = `${inbox}/${stamp}${n ? '-' + n : ''}-${safe}`;
    try { await api('POST', '/api/fs/upload?' + q({ path: p }), a.file); return p; }
    catch (e) { if (e.status !== 409 || n >= 20) throw new Error(a.name + ': ' + e.message); }
  }
}

function attachSheet() {
  const tile = (icon, label, input) => h('button', { class: 'att-tile', onclick: () => { closeSheet(); $(input).click(); } },
    h('span', { class: 'att-tile-icon' }, icon), h('span', null, label));
  return [
    h('div', { class: 'sheet-title' }, tr('첨부'), h('span', { class: 'muted' }, tr('사진은 {n}장까지', { n: ATT_MAX_IMAGES }))),
    h('div', { class: 'att-tiles' }, tile('📷', tr('카메라'), '#att-camera'), tile('🖼', tr('사진'), '#att-photo'), tile('📄', tr('파일'), '#att-file')),
    h('div', { class: 'sheet-note' }, tr('사진은 줄여서 메시지와 함께 보내고, 다른 파일은 {dir} 에 올린 뒤 경로를 붙입니다.', { dir: (state.info && state.info.inbox) || '~/pocket-inbox' })),
  ];
}

function userBubble(text, e = {}) {
  const urls = e.attachId ? sentThumbs.get(e.attachId) : null;
  const pics = urls ? h('div', { class: 'msg-pics' }, ...urls.map((u) => h('img', { src: u, alt: tr('첨부 사진') })))
    : e.images ? h('div', { class: 'msg-pics-note' }, '📷 ' + tr('사진 {n}장', { n: e.images })) : null;
  const el = h('div', { class: 'msg user' }, pics, text || null);
  // A tap shows what can be done with the message: copy it, or put files back to before it.
  if (e.id) el.onclick = () => { if (!String(window.getSelection ? window.getSelection() : '')) toggleMsgActs(el, e.id, text); };
  return el;
}

function toggleMsgActs(el, id, text) {
  const next = el.nextElementSibling;
  const open = next && next.classList.contains('msg-acts');
  for (const o of log().querySelectorAll('.msg-acts')) o.remove();
  if (open) return;
  el.after(h('div', { class: 'msg-acts' },
    text ? h('button', { class: 'btn small', onclick: () => copyText(text) }, tr('복사')) : null,
    h('button', { class: 'btn small', onclick: (ev) => rewindAsk(id, text, ev.currentTarget) }, '↶ ' + tr('이 요청 전으로 파일 되돌리기'))));
}

function copyText(text) {
  const done = () => toast(tr('복사했습니다'));
  const fallback = () => { // WebViews without the clipboard API
    const ta = h('textarea'); ta.style.position = 'fixed'; ta.style.opacity = '0'; // CSSOM: allowed by the page's CSP
    ta.value = text; document.body.append(ta); ta.select();
    try { document.execCommand('copy'); done(); } catch { toast(tr('복사하지 못했습니다')); }
    ta.remove();
  };
  if (navigator.clipboard) navigator.clipboard.writeText(text).then(done, fallback); else fallback();
}

// ------------------------------------------------------------------ next-request suggestion
// After a reply the CLI may guess the next request (bridge setting 다음 요청 제안).
// It shows greyed in the empty box while Claude is idle; ↵ or Tab puts it in the box
// to edit or send. Nothing is sent by itself.

const INPUT_HINT = tr('Claude에게 요청…');
// Voice input is listening (start.js's voice state is not loaded yet when this file runs).
const listening = () => $('#btn-mic').classList.contains('on');
function setSuggestion(text) {
  state.suggestion = typeof text === 'string' && text.trim() ? text.trim().slice(0, 500) : null;
  renderSuggestion();
}
function shownSuggestion() {
  const i = $('#input');
  if (!state.suggestion || state.status !== 'idle' || listening() || i.value) return null;
  return state.info && state.info.promptSuggestions === false ? null : state.suggestion;
}
function renderSuggestion() {
  const i = $('#input');
  if (listening()) return; // voiceUi owns the placeholder while listening
  const s = shownSuggestion();
  i.placeholder = s || INPUT_HINT;
  i.classList.toggle('suggesting', Boolean(s));
  $('#btn-suggest').classList.toggle('hidden', !s);
}
function useSuggestion() {
  const s = shownSuggestion();
  if (!s) return false;
  const i = $('#input');
  i.value = s; autosize(); renderSuggestion(); i.focus();
  i.setSelectionRange(s.length, s.length);
  return true;
}

// Also refreshes the suggestion: every place that sets the box's text calls this.
function autosize() { const i = $('#input'); i.style.height = 'auto'; i.style.height = Math.min(i.scrollHeight, window.innerHeight * 0.4) + 'px'; renderSuggestion(); }
function insertText(t) { const i = $('#input'); i.value = (i.value ? i.value.replace(/\s*$/, ' ') : '') + t; autosize(); closeOverlays(); i.focus(); }
