// FieldWind web UI: Language (load before everything else).
// Korean is the source text. tr('허용') gives the Korean on a Korean phone, and on any other
// phone the English from I18N_EN (ui/js/i18n-en.js), or the Korean when a text has no
// English yet. {name} in a text is filled from vars: tr('{n}개', { n: 3 }).
// The choice: 설정과 도구 > 언어 (localStorage pocketLang = ko | en), else the phone's language.
'use strict';

const LANG = (() => {
  let pick = null;
  try { pick = localStorage.getItem('pocketLang'); } catch { /* private mode */ }
  if (pick === 'ko' || pick === 'en') return pick;
  const l = (navigator.languages && navigator.languages[0]) || navigator.language || '';
  return /^ko\b/i.test(l) ? 'ko' : 'en';
})();
document.documentElement.lang = LANG;
// The Android app's own texts (notifications) follow the same choice ('' = automatic).
try {
  let pick = ''; try { pick = localStorage.getItem('pocketLang') || ''; } catch { /* private mode */ }
  if (window.PocketNative && window.PocketNative.setLang) window.PocketNative.setLang(pick === 'ko' || pick === 'en' ? pick : '');
} catch { /* older app */ }

const I18N_EN = Object.create(null); // filled by i18n-en.js
const i18nMissing = new Set(); // English mode: texts without English (for checking)

function tr(ko, vars) {
  let s = ko;
  if (LANG === 'en') {
    const en = I18N_EN[ko];
    if (en != null) s = en; else if (/[가-힣]/.test(ko)) i18nMissing.add(ko);
  }
  if (vars) s = s.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m));
  if (vars && LANG === 'en') s = singular1(s);
  return s;
}
// English: "1 files" -> "1 file" after the numbers are filled in.
function singular1(s) {
  return s.replace(/(^|[^\d.,])1 ([A-Za-z]+)\b/g, (m, pre, w) => pre + '1 ' + (/(ss|x|ch|sh)es$/.test(w) ? w.slice(0, -2) : /ies$/.test(w) ? w.slice(0, -3) + 'y' : /[^s]s$/.test(w) ? w.slice(0, -1) : w));
}


// The fixed text in index.html: text nodes and title / placeholder / aria-label.
function translateStatic(root = document.body) {
  if (LANG === 'ko') return;
  const HANGUL = /[가-힣]/;
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    const v = n.nodeValue; const k = v.trim();
    if (k && HANGUL.test(k)) n.nodeValue = v.replace(k, tr(k));
  }
  for (const el of root.querySelectorAll('[title], [placeholder], [aria-label]')) {
    for (const a of ['title', 'placeholder', 'aria-label']) {
      const v = el.getAttribute(a);
      if (v && HANGUL.test(v)) el.setAttribute(a, tr(v));
    }
  }
}
