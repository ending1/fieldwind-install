// pocket-bridge: Language of the answers (Korean source text, English for other phones).
// The page sends X-Pocket-Lang (ko | en) with every request; while a request is handled,
// tr() answers in that language. Work that is not inside a request (session events,
// restored sessions) uses the language the app used last. Korean is the source text:
// tr('허용') looks it up in lib/i18n-en.js and falls back to the Korean.
'use strict';

const { AsyncLocalStorage } = require('async_hooks');
const EN = require('./i18n-en');

const als = new AsyncLocalStorage();
let lastLang = 'ko';

function langOf(req) {
  const h = String((req && req.headers && req.headers['x-pocket-lang']) || '').toLowerCase();
  return h === 'ko' || h === 'en' ? h : null;
}
// Runs fn (one request) with that request's language.
function run(req, fn) {
  const l = langOf(req);
  if (l) lastLang = l;
  return als.run({ lang: l || lastLang }, fn);
}
function lang() { const s = als.getStore(); return (s && s.lang) || lastLang; }

function tr(ko, vars) {
  let s = ko;
  if (lang() === 'en' && EN[ko] != null) s = EN[ko];
  if (vars) s = s.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m));
  return s;
}

module.exports = { lang, run, tr };
