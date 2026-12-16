// Sarkari Hub updater v2 – Node 18+, zero dependencies.
// Reads RSS feeds / listing pages, opens each article, extracts the facts and writes data/*.json (+ data/meta.json).
//   node update.mjs            normal run (what the GitHub Action does)
//   node update.mjs --clean    offline: only clean the existing data/*.json (junk links, &amp; in URLs, real post dates)
import fs from 'node:fs';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const env = process.env;
const SOURCES = env.SOURCES ? JSON.parse(env.SOURCES) : [
  // Sarkari Result category pages (type is fixed by the page) + home page (type detected from the title)
  { name: 'Sarkari Result', page: 'https://www.sarkariresult.com/latestjob/', type: 'jobs' },
  { name: 'Sarkari Result', page: 'https://www.sarkariresult.com/admitcard/', type: 'admit' },
  { name: 'Sarkari Result', page: 'https://www.sarkariresult.com/result/', type: 'results' },
  { name: 'Sarkari Result', page: 'https://www.sarkariresult.com/answerkey/', type: 'answerkey' },
  { name: 'Sarkari Result', page: 'https://www.sarkariresult.com/syllabus/', type: 'syllabus' },
  { name: 'Sarkari Result', page: 'https://www.sarkariresult.com/admission/', type: 'admission' },
  { name: 'Sarkari Result', page: 'https://www.sarkariresult.com/', type: null },
  { name: 'FreeJobAlert', feed: 'https://www.freejobalert.com/feed/' },
  { name: 'Rojgar Result', feed: 'https://www.rojgarresult.com/feed/' }
]; // add more: { name, feed } for RSS or { name, page, type } for an HTML listing page

const OUT = env.OUT || 'data';
const MAXNEW = Number(env.MAXNEW) || 120;      // new articles opened per run
const KEEP = Number(env.KEEP) || 300;          // items kept per file
const REFRESH = Number(env.REFRESH) || 400;    // old articles re-opened per run
const DAYS = Number(env.DAYS) || 90;           // how long an article is re-checked
const CONC = Number(env.CONC) || 5;            // parallel downloads
const BUDGET = (Number(env.BUDGET_MIN) || 12) * 60e3; // stop starting new downloads after this many ms
const SCHEMA = 7;                              // items below this version are re-opened first
const TYPES = ['jobs', 'admit', 'results', 'answerkey', 'admission', 'syllabus'];
const UA = env.UA || 'Mozilla/5.0 (compatible; SarkariHubBot/2.0)';

/*<SHARED>*/ // pure functions, also embedded in index.html (live details). No Node APIs inside.
/* ---------------- link rules (shared by extraction and cleaning) ---------------- */
const OFFICIAL = /\.(gov|nic|ac|edu|res|mil)\.in$|\.gov$|(^|\.)(ibps|nta|sbi|rbi|cbse|ugc|aicte|upsc|ssc|nabard|sebi|epfindia|esic)\.(in|gov\.in|org\.in|co\.in|org|ac\.in|nic\.in)$|\.org\.in$|(^|\.)ibps\.in$/i;
// social, app stores, search engines, share buttons, ad / tracking hosts
const BADH = /(^|\.)(t\.me|telegram\.(me|org)|wa\.me|wa\.link|whatsapp\.com|facebook\.com|fb\.com|fb\.me|instagram\.com|youtube\.com|youtu\.be|vimeo\.com|twitter\.com|x\.com|linkedin\.com|play\.google\.com|apps\.apple\.com|itunes\.apple\.com|apple\.com|microsoft\.com|bit\.ly|tinyurl\.com|t\.co|goo\.gl|snapchat\.com|pinterest\.com|threads\.(net|com)|reddit\.com|quora\.com|medium\.com|tumblr\.com|paypal\.com|razorpay\.com|buymeacoffee\.com|patreon\.com|googletagmanager\.com|google-analytics\.com|doubleclick\.net|gstatic\.com|googleusercontent\.com|w\.org|wordpress\.(org|com)|wp\.com|gravatar\.com|schema\.org|news\.google\.com|profile\.google\.com|accounts\.google\.com|support\.google\.com|policies\.google\.com|maps\.google\.com|plus\.google\.com)$|^(www\.)?google\.(com|co\.in)$/i;
// news / job-alert / coaching websites: their own pages are never "official" links
const AGG = /sarkari ?results?|sarkariresult|rojgar ?result|freejobalert|sarkariexam|sarkarijobfind|sarkarialert|jobsarkari|adda247|testbook|jagranjosh|careers360|oliveboard|byjus|unacademy|studyiq|gktoday|naukri|blogspot/i;
// words that never belong to an exam link
const JK = /telegram|whats ?app|join (us|our)|follow|subscribe|youtube|channel|video|instagram|facebook|twitter|threads|reddit|quora|google (news|discover)|preferred source|\bapps?\b|\bios\b|android|download (the |our )?apps?\b|privacy|contact us|about us|disclaimer|sitemap|dmca|terms (of|&)|sarkari ?result|rojgar ?result|free ?job ?alert|sarkari ?exam|job ?alert|converter|\b(pdf|word|excel|powerpoint|ppt|image|jpg|png|text) to (pdf|word|excel|powerpoint|ppt|image|jpg|png|text)\b|compress|merge pdf|split pdf|age calculat|calculator|resume|biodata|^share\b/i;
const GEN = /^(click( here| below| to (download|view|open|apply|visit|check))?( link)?|here|link|download( link| here| pdf)?|open( pdf)?|view( pdf)?|visit|get|check|go|direct link|official( website| site)?|website|home( ?page)?|apply( here| now)?|login( here)?|pdf|read more|more)$/i;
const LANG = /^(hindi|english|server ?[\divx]+|link ?-? ?\d+|option ?\d+|mirror ?\d*|pdf ?-? ?\d+|[\d.]+)$/i;
const decodeUrl = u => String(u || '').replace(/&(?:amp;)+/gi, '&').replace(/&#0*38;|&#x0*26;/gi, '&').replace(/[\u200b-\u200d\ufeff]/g, '').trim();
const host = u => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };
const isPdf = u => { try { return /\.(pdf|docx?|xlsx?)$/i.test(new URL(u).pathname); } catch { return false; } };
const cleanLabel = s => String(s || '').replace(/\(?\s*link\s*(?:will\s*be\s*)?active[^)|\n]*\)?/ig, ' ').replace(/click here( to \w+)?|click below|\bhere\b/ig, ' ').replace(/^[\s:|\-–—>»•*()]+|[\s:|\-–—>»•*(]+$/g, '').replace(/\s+/g, ' ').trim();
const isGenLabel = s => { const c = cleanLabel(s); return !c || GEN.test(c) || GEN.test(String(s).trim()); };
const findNote = t => { const m = /(link\s*(?:will\s*be\s*)?active[^|\n]{0,50}|(?:available|live)\s*(?:on|from|after)\s*[^|\n]{3,40})/i.exec(t || ''); return m ? m[1].replace(/[\s.,;:\-–]+$/, '').trim().slice(0, 60) : ''; };
function okLink(l) {
  if (!l || !/^https?:\/\//i.test(l.url || '')) return false;
  const h = host(l.url);
  if (!h || BADH.test(h) || /generatepress|gravatar/i.test(h)) return false;
  if (AGG.test(h) && !isPdf(l.url)) return false;
  const lab = String(l.label || '').trim();
  return !!lab && !JK.test(lab);
}
const dedupeLinks = a => {
  const seen = new Set(), good = new Set(a.filter(l => !isGenLabel(l.label)).map(l => l.url));
  return a.filter(l => { const k = l.url + '|' + String(l.label).toLowerCase(); if (seen.has(k)) return false; seen.add(k); return !(isGenLabel(l.label) && good.has(l.url)); });
};

/* ---------------- text helpers ---------------- */
const NAMED = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", ndash: '-', mdash: '-', hellip: '...', rsquo: "'", lsquo: "'", ldquo: '"', rdquo: '"', rupee: '₹', bull: '•', middot: '·' };
const ent = s => String(s).replace(/&(?:#(\d+)|#x([0-9a-f]+)|(\w+));/gi, (m, d, x, n) => {
  try {
    if (d) { const c = +d; return c === 8211 || c === 8212 ? '-' : c === 8217 || c === 8216 ? "'" : c === 8220 || c === 8221 ? '"' : c === 160 ? ' ' : String.fromCodePoint(c); }
    if (x) return String.fromCodePoint(parseInt(x, 16));
    return NAMED[n.toLowerCase()] ?? ' ';
  } catch { return ' '; }
});
const strip = h => ent(String(h).replace(/<(script|style|nav|footer|noscript)[\s\S]*?<\/\1>/gi, ' ').replace(/<br\s*\/?>|<\/(p|div|li|tr|h\d|td|th)>/gi, '\n').replace(/<[^>]+>/g, ' ')).replace(/[ \t\u00a0]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n+/g, '\n').trim();
const tag = (x, t) => { const m = x.match(new RegExp('<' + t + '[^>]*>([\\s\\S]*?)</' + t + '>', 'i')); return m ? m[1].replace(/<!\[CDATA\[|\]\]>/g, '').trim() : ''; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const kind = t => /answer key|response sheet|objection/i.test(t) ? 'answerkey'
  : /syllabus|exam pattern/i.test(t) ? 'syllabus'
  : /admit card|hall ticket|call letter|city (intimation|slip)|exam city/i.test(t) ? 'admit'
  : /result|merit list|score ?card|cut ?off/i.test(t) ? 'results'
  : /admission|counsell?ing|entrance|\bcuet\b|\bneet\b|\bjee\b/i.test(t) ? 'admission'
  : /recruitment|vacanc|online form|apply|notification|bharti|posts?\b/i.test(t) ? 'jobs' : null;

/* ---------------- date helpers ---------------- */
const MON = 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' ');
// "11 December 2026 | 08:50 PM" or "12-12-2026" (site shows Indian time) -> ISO (UTC); '' if not a sane date
function parsePosted(v) {
  v = String(v || ''); let y, mo, d, h = 0, mi = 0, m;
  if ((m = v.match(/(\d{1,2})[\s\-\/.]*(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*[\s\-\/.,]*(\d{4})/i))) { d = +m[1]; mo = MON.indexOf(m[2].toLowerCase()); y = +m[3]; }
  else if ((m = v.match(/(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{4})/))) { d = +m[1]; mo = +m[2] - 1; y = +m[3]; }
  else return '';
  const t = v.match(/(\d{1,2}):(\d{2})\s*(am|pm)?/i);
  if (t) { h = +t[1]; mi = +t[2]; if (t[3]) { const p = t[3].toLowerCase() === 'pm'; if (p && h < 12) h += 12; if (!p && h === 12) h = 0; } }
  const ms = Date.UTC(y, mo, d, h, mi) - 330 * 60000; // IST -> UTC
  if (isNaN(ms) || mo < 0 || mo > 11 || d < 1 || d > 31 || y < 2015 || ms > Date.now() + 36e5 * 30) return '';
  return new Date(ms).toISOString();
}
const POSTL = /^post(ed)?( date)?( ?[\/&] ?update(d)?)?( date)?$|^post (date|update)|^published( on)?$|^update(d)? (date|on)$/i;
const postedFrom = kv => { const hit = kv.find(([k, v]) => POSTL.test(String(k).trim()) && parsePosted(v)); return hit ? parsePosted(hit[1]) : ''; };

/* ---------------- article extraction ---------------- */
const SD = /\b\d{1,2}[\/\-.]\d{1,2}[\/\-.]\d{2,4}\b|\b\d{1,2}(?:st|nd|rd|th)?[\s\-.,]*(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*[\s\-.,]+\d{1,2}(?:st|nd|rd|th)?[\s,.\-]*\d{4}\b|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*[\s,.\-]+\d{4}\b/i;
const DL = /date|begin|start|last|closing|deadline|exam|admit|hall ticket|result|correction|payment|schedule|release|declared|interview|verification|upload|window|opening|merit|answer key|objection|post|update/i;
const ND = /\b(post|posts|vacanc\w*|total|name|age|qualif\w*|salary|pay scale|eligib\w*|category|gen|general|obc|ews|sc|st|female|pwd|fee)\b/i;
const isDate = (k, v) => SD.test(v) && (DL.test(k) || !ND.test(k)) && !/calculat|\btools?\b/i.test(k);

/* ---------------- article extraction: page -> ordered lines -> sections -> structured facts ---------------- */
const MA = '\u0002', MT = '\u0003', ME = '\u0004', MH = '\u0005', ML = '\u0006', MR = '\u0007', MC = '\u0001', MN = '\u0008';
const LRE = () => new RegExp('\\u0002([^\\u0003]*)\\u0003([^\\u0004]*)\\u0004', 'g');
const plain = s => String(s == null ? '' : s).replace(LRE(), '$1').replace(/[\u0001-\u0008]/g, ' ').replace(/\s+/g, ' ').trim();
const BUL = /^[•●▪◦·\-–—*>»✔✓➤►■□☑\s]+/;
const bullets = a => a.map(x => x.replace(BUL, '').trim()).filter(Boolean);
const splitKV = x => {
  x = String(x).replace(BUL, '');
  let m = x.match(/^(.{2,80}?)\s*[:：]\s*(.+)$/); if (m) return [m[1].trim(), m[2].trim()];
  m = x.match(/^(.{3,60}?)\s+[-–—]\s+(.+)$/); if (m) return [m[1].trim(), m[2].trim()];
  return null;
};
// text that is boilerplate of the source website, never part of the exam information
const BOILER = /registered trademark|official website of sarkari result|for feedback|this website is not affiliated|unauthori[sz]ed use|all rights reserved|copyright\s*©|for the latest updates on|always visit|download the (sarkari|rojgar)|mobile app|android app|ios app|join (us|our)\b|follow (us|now)|whatsapp channel|telegram channel|sarkariresult\.com|rojgarresult\.com|freejobalert\.com|thank you for visiting/i;
const SEC = [
  ['skip', /related (post|job|update)s?|comments?\b|leave a reply|share (this|on)|follow us|subscribe|you may also|recent posts|popular posts|trademark|copyright|welcome to|mobile app|app\b.*sarkari|sarkari result.{0,3}(android|apple|app)|join (us|our|sarkari|rojgar)|advertis(e|ing)\b|contact us|sponsored|download the (sarkari|rojgar)|^page$|^app$|^follow/i],
  ['links', /important links|useful (important )?links|download links|direct links|quick links/i],
  ['faq', /frequently asked|\bfaqs?\b/i],
  ['dates', /important dates?|key dates?|exam schedule|^dates?\b|^schedule\b|event dates?/i],
  ['fee', /application fees?|exam fees?|fee details?|fee structure|payment of fee|^fees?\b|fee payment/i],
  ['age', /\bage (limit|details?|criteria|relaxation)\b/i],
  ['vac', /vacanc|post name|total posts?\b|post[- ]wise|post details?|number of posts|seat details?/i],
  ['elig', /eligib|qualification|educational/i],
  ['sel', /selection (process|procedure|mode|criteria)|mode of selection|how to select|recruitment process/i],
  ['pat', /exam pattern|scheme of (the )?exam|marking scheme|test pattern|paper pattern|exam scheme/i],
  ['sal', /salary|pay scale|pay level|pay matrix|stipend|remuneration|pay structure/i],
  ['phys', /physical (standard|test|efficiency|measurement|eligibility)|\bpet\b|\bpst\b|medical standard/i],
  ['docs', /documents?\s*(required|list|needed|to carry)|required documents?|documents? to (carry|upload)/i],
  ['how', /how to (fill|apply|download|check|register|submit)|apply process|steps to|process to (apply|fill|download)/i],
  ['ins', /instructions?\b|important notes?|general conditions|guidelines/i]
];
const secKind = t => { t = String(t || ''); if (!t) return null; for (const [k, re] of SEC) if (re.test(t)) return k; return null; };
const SECTION_HEAD_MAX = 48;

// HTML -> list of {k:'h'|'li'|'p'|'tr', ...}; links stay inside the text as markers so their position is known
function toLines(html) {
  let h = String(html).replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|template|iframe|button|select|head)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(nav|aside|footer)\b[\s\S]*?<\/\1>/gi, ' ');
  h = h.replace(/<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a>/gi,
    (m, a, b, t) => MA + ent(t.replace(/<[^>]+>/g, ' ')).replace(/[\u0001-\u0008]/g, ' ').replace(/\s+/g, ' ').trim() + MT + decodeUrl(a != null ? a : b) + ME);
  // tables: one line per row (innermost rows first); a layout row that wraps other rows is unwrapped
  for (let i = 0; i < 6 && /<tr\b/i.test(h); i++) {
    h = h.replace(/<tr\b[^>]*>((?:(?!<tr\b)[\s\S])*?)<\/tr>/gi, (m, inner) => {
      if (inner.includes(MR)) return '\n' + inner.replace(/<\/?t[dh]\b[^>]*>/gi, '\n') + '\n';
      const cells = [...inner.matchAll(/<t[dh]\b[^>]*>([\s\S]*?)(?=<\/t[dh]>|<t[dh]\b|$)/gi)]
        .map(c => c[1].replace(/<(br|\/p|\/li|\/div|\/h[1-6]|\/ul|\/ol)\b[^>]*>/gi, MN).replace(/<[^>]+>/g, ' '));
      return '\n' + MR + cells.join(MC) + '\n';
    });
  }
  h = h.replace(/<h([1-6])\b[^>]*>/gi, (m, n) => '\n' + MH + n + ' ').replace(/<\/h[1-6]>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '\n' + ML + ' ').replace(/<\/li>/gi, '\n')
    .replace(/<\/?(p|div|section|article|ul|ol|table|tbody|thead|tfoot|details|summary|blockquote|br|hr|main|figure|figcaption|dl|dt|dd|tr|td|th)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  h = ent(h);
  const out = [];
  for (const raw of h.split('\n')) {
    let s = raw.replace(/[ \t\u00a0]+/g, ' ').trim(); if (!s) continue;
    let k = 'p', lvl = 0;
    if (s[0] === MH) { k = 'h'; lvl = +s[1]; s = s.slice(2).trim(); }
    else if (s[0] === ML) { k = 'li'; s = s.slice(1).trim(); }
    else if (s[0] === MR) { const cells = s.slice(1).split(MC).map(c => c.trim()); if (cells.every(c => !plain(c) && !c.includes(MA))) continue; out.push({ k: 'tr', cells }); continue; }
    for (const part of s.split(MC)) { const t = part.trim(); if (!plain(t) && !t.includes(MA)) continue; if (BOILER.test(plain(t)) && !t.includes(MA)) continue; out.push({ k, lvl, t }); }
  }
  return out;
}
// side-by-side columns ("Important Dates | Application Fee") become ordinary headings followed by their lines
function expandRows(lines) {
  const out = []; let pend = null;
  const head = c => { const p = plain(c); return !!p && p.length <= SECTION_HEAD_MAX && secKind(p) !== null && !/\d{3,}/.test(p); };
  const subsOf = ln => ln.cells.map(c => c.split(MN).map(x => x.trim()).filter(x => plain(x) || x.includes(MA)));
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    if (ln.k !== 'tr') { pend = null; out.push(ln); continue; }
    const cs = ln.cells, subs = subsOf(ln);
    if (cs.length === 1 && subs[0].length === 1 && head(subs[0][0]) && !subs[0][0].includes(MA)) { pend = null; out.push({ k: 'h', lvl: 2, t: subs[0][0] }); continue; }
    if (cs.length >= 2 && subs.every(a => a.length === 1) && subs.every(a => head(a[0]))) {
      const nx = lines[i + 1];
      if (nx && nx.k === 'tr' && nx.cells.length === cs.length && subsOf(nx).some(a => a.length >= 2)) { pend = subs.map(a => a[0]); continue; }
    }
    if (pend && pend.length === cs.length) { cs.forEach((c, j) => { out.push({ k: 'h', lvl: 3, t: pend[j] }); subs[j].forEach(x => out.push({ k: 'li', t: x })); }); pend = null; continue; }
    pend = null;
    if (cs.length >= 2 && subs.every(a => a.length >= 2) && subs.some(a => head(a[0]))) { cs.forEach((c, j) => { const a = subs[j]; out.push({ k: 'h', lvl: 3, t: a[0] }); a.slice(1).forEach(x => out.push({ k: 'li', t: x })); }); continue; }
    out.push({ k: 'tr', cells: cs.map(c => c.split(MN).map(x => x.trim()).filter(Boolean).join(' ; ')) });
  }
  return out;
}
const promote = lines => lines.map(ln => {
  if ((ln.k !== 'p' && ln.k !== 'li') || ln.t.includes(MA)) return ln;
  const t = plain(ln.t), k = secKind(t);
  return t.length <= SECTION_HEAD_MAX && k && k !== 'skip' && !/[:：]/.test(t) && !/\d{3,}/.test(t) ? { k: 'h', lvl: 4, t: ln.t } : ln;
});
const tableOf = (title, rows) => {
  rows = rows.filter(r => r.some(Boolean)); if (rows.length < 2) return null;
  const w = Math.max(...rows.map(r => r.length)); if (w < 2) return null;
  const pad = r => Array.from({ length: w }, (_, i) => String(r[i] || '').slice(0, 300));
  return { t: String(title || 'Details').slice(0, 90), h: pad(rows[0]), r: rows.slice(1, 41).map(pad) };
};
const CATH = /^(ur|gen|general|obc|ebc|ews|sc|st)\b/i;
const NOD = /post\s*date|post\s*update|short (information|details?)|^updated?\b|posted/i;
// facts that can be calculated from other facts (and wrong values that older versions stored)
function derive(it) {
  const P = it.posts || [];
  if ((!it.eligList || !it.eligList.length) && P.some(p => p.elig)) it.eligList = P.filter(p => p.elig).slice(0, 14).map(p => (p.post + ': ' + p.elig).slice(0, 320));
  if (!it.vacancies && P.length && P.every(p => /^\d[\d,]*$/.test(String(p.total || '')))) it.vacancies = String(P.reduce((a, p) => a + parseInt(String(p.total).replace(/,/g, ''), 10), 0));
  if (it.salary && (/^[\d\s\/\-.:,]+$/.test(it.salary) || (SD.test(it.salary) && !/₹|rs\.?\s*\d|level|pay|per month|p\.m/i.test(it.salary)))) it.salary = '';
  it.fee = (it.fee || []).filter(r => r && !/\bdate\b|last|height|chest|weight/i.test(r.label) && !/\bcm\b|meter|\bmin\b|\bsec\b|\bkg\b/i.test(r.value));
  it.dates = (it.dates || []).filter(r => r && !NOD.test(r.label) && String(r.value).length <= 160);
  return it;
}

function parsePosts(sec) {
  const posts = []; let catvac = null, total = '';
  const hm = sec.t.match(/total[^0-9]{0,14}(\d[\d,]*)/i); if (hm) total = hm[1];
  const rows = sec.lines.filter(l => l.k === 'tr').map(l => l.cells.map(plain));
  const other = sec.lines.filter(l => l.k !== 'tr');
  if (rows.length) {
    const hi = rows.findIndex(r => r.length > 1 && r.some(c => /post|name|designation|trade|discipline/i.test(c)) && r.some(c => /total|vacanc|no\.? of|posts?$/i.test(c)));
    if (hi > -1) {
      const h = rows[hi], pi = h.findIndex(c => /post|name|designation|trade|discipline/i.test(c)), ti = h.findIndex(c => /total|vacanc|no\.? of/i.test(c)), ei = h.findIndex(c => /eligib|qualif/i.test(c));
      if (h.filter(c => CATH.test(c)).length >= 3) catvac = { h, r: rows.slice(hi + 1).filter(r => r.length === h.length).slice(0, 40) };
      if (ti > -1) for (const r of rows.slice(hi + 1)) if (r[pi] && /\d/.test(r[ti] || '') && posts.length < 40) posts.push({ post: r[pi].slice(0, 160), total: r[ti].slice(0, 20), elig: ei > -1 ? (r[ei] || '').slice(0, 500) : '' });
    }
  }
  if (!posts.length) {                                           // list design: "Post Name 23" followed by eligibility bullets
    let cur = null;
    for (const ln of other) {
      const t = plain(ln.t).replace(BUL, '').trim(); if (!t || t.includes(MA)) continue;
      if (/post name.*total|total post.*eligib/i.test(t)) continue;
      const m = t.match(/^(.{2,100}?)\s*[:\-–]?\s*(\d[\d,]{0,6})$/);
      if (m && !/^(age|minimum|maximum|class|\d)/i.test(m[1]) && t.length <= 110) { cur = { post: m[1].replace(/[:\-–\s]+$/, ''), total: m[2], elig: '' }; if (posts.length < 40) posts.push(cur); continue; }
      if (cur) cur.elig = (cur.elig ? cur.elig + ' | ' : '') + t.slice(0, 400);
    }
    posts.forEach(p => { p.elig = p.elig.slice(0, 600); });
  }
  let vac = total;
  if (!vac && posts.length && posts.every(p => /^\d[\d,]*$/.test(p.total))) vac = String(posts.reduce((a, p) => a + parseInt(p.total.replace(/,/g, ''), 10), 0));
  return { posts, catvac, vac };
}

function extract(html, pageUrl) {
  html = String(html || ''); const ph = host(pageUrl);
  const lines = expandRows(promote(toLines(html)));
  /* ---- sections in source order ---- */
  const secs = []; let cur = { t: '', k: null, lvl: 0, lines: [] };
  for (const ln of lines) {
    if (ln.k === 'h') { secs.push(cur); const t = plain(ln.t); cur = { t, k: secKind(t), lvl: ln.lvl, lines: [] }; } else cur.lines.push(ln);
  }
  secs.push(cur);
  const faq = [];
  for (const s of secs) {                                          // question headings with their answer
    if (s.t && s.lines.length && (/\?\s*$/.test(s.t) || /^(q\.?\s*)?\d{1,2}[.)]\s*\S/i.test(s.t))) {
      const a = s.lines.map(l => plain(l.k === 'tr' ? l.cells.join(' ') : l.t)).filter(x => x && !BOILER.test(x)).join(' ').replace(BUL, '').slice(0, 400);
      if (a && faq.length < 10) faq.push({ q: s.t.replace(/^(q\.?\s*)?\d{1,2}[.)]\s*/i, '').slice(0, 200), a }); s.k = 'faqq';
    }
  }
  const o = { dates: [], fee: [], extra: [], tables: [], more: [] }; let paymode = [];
  const hasLink = l => l.k === 'tr' ? l.cells.some(c => c.includes(MA)) : l.t.includes(MA) && !plain(l.t).replace(/click here|watch video|join us|telegram|whatsapp/gi, '').replace(BUL, '').trim();
  const txt = s => bullets(s.lines.filter(l => l.k !== 'tr' && !hasLink(l)).map(l => plain(l.t)).filter(x => x && !/^(click here|read more|watch video)$/i.test(x)));
  const rowsOf = s => s.lines.filter(l => l.k === 'tr' && !hasLink(l)).map(l => l.cells.map(plain));
  const kvOf = s => s.lines.filter(l => !hasLink(l)).map(l => l.k === 'tr' ? [plain(l.cells[0]), l.cells.slice(1).map(plain).filter(Boolean).join(' | ')] : splitKV(plain(l.t))).filter(x => x && x[0] && x[1] && x[0].length <= 70);
  let short = '', postedTxt = '';
  for (const s of secs) {
    const k = s.k, L = txt(s), R = rowsOf(s);
    if (k === 'skip' || k === 'links' || k === 'faqq' || k === 'faq') continue;
    if (!s.t) {                                                    // top block: Name of post / Post date / Short information
      for (const [a, b] of kvOf(s)) {
        if (/short (information|details?|info)|^about\b|^description$/i.test(a)) short = b.slice(0, 900);
        else if (/post\s*date|post\s*update|^updated?\b|posted/i.test(a) && !postedTxt) postedTxt = b;
        else if (/^name of post|^post name$/i.test(a)) continue;
        else if (!/click here/i.test(b) && o.extra.length < 40) o.extra.push({ label: a.slice(0, 70), value: b.slice(0, 300) });
      }
      continue;
    }
    if (k === 'dates') { for (const [a, b] of kvOf(s)) if (o.dates.length < 30) o.dates.push({ label: a, value: b.slice(0, 220) }); }
    else if (k === 'fee') {
      for (const [a, b] of kvOf(s)) if (!/\bdate\b/i.test(a) && /\d|free|nil|exempt/i.test(b) && !/\bcm\b|meter|\bmin\b|\bsec\b|\bkg\b/i.test(b) && o.fee.length < 14) o.fee.push({ label: a.slice(0, 80), value: b.slice(0, 160) });
      for (const x of L) if (!splitKV(x) && /fee|pay|payment|online|offline|debit|credit|net banking|challan/i.test(x)) paymode.push(x);
    }
    else if (k === 'age') {
      const t = L.join(' | ');
      let m = t.match(/min(?:imum)?\.?\s*age[^0-9]{0,14}(\d{1,2})/i); if (m) o.amin = m[1];
      m = t.match(/max(?:imum)?\.?\s*age[^0-9]{0,14}(\d{1,2})/i); if (m) o.amax = m[1];
      if (!o.amin && !o.amax) { m = t.match(/(\d{2})\s*(?:to|-|–)\s*(\d{2})\s*(?:years?|yrs?)/i); if (m) { o.amin = m[1]; o.amax = m[2]; } }
      const rx = L.filter(x => /relax/i.test(x)); if (rx.length) o.relax = rx.join(' ').slice(0, 300);
      const on = L.filter(x => /as on|cut.?off/i.test(x)); if (on.length) o.ageNote = on[0].slice(0, 160);
      if (L.length) o.age = L.filter(x => !/relax/i.test(x)).join(' | ').slice(0, 220) || o.age;
      const tb = tableOf(s.t, R); if (tb) o.tables.push(tb);
    }
    else if (k === 'vac') {
      const p = parsePosts(s); if (p.posts.length) o.posts = p.posts; if (p.catvac) o.catvac = p.catvac; if (p.vac) o.vacancies = p.vac;
      if (!p.posts.length && L.length && !o.more.some(m => m.t === s.t) && o.more.length < 12) o.more.push({ t: s.t.slice(0, 90), l: L.slice(0, 20).map(x => x.slice(0, 300)) });
    }
    else if (k === 'elig') { if (L.length) { o.eligList = L.slice(0, 14).map(x => x.slice(0, 300)); o.qualification = L.join(' ').slice(0, 450); } const tb = tableOf(s.t, R); if (tb) o.tables.push(tb); }
    else if (k === 'sel') { if (L.length) o.selection = L.join(' -> ').slice(0, 450); const tb = tableOf(s.t, R); if (tb) o.tables.push(tb); }
    else if (k === 'pat') { if (L.length) o.pattern = L.slice(0, 16).map(x => x.slice(0, 300)); const tb = tableOf(s.t, R); if (tb) o.tables.push(tb); }
    else if (k === 'sal') { if (L.length) o.salary = L.join(' | ').slice(0, 240); const tb = tableOf(s.t, R); if (tb) o.tables.push(tb); }
    else if (k === 'phys') { const tb = tableOf(s.t, R); if (tb) o.tables.push(tb); if (L.length && o.more.length < 12) o.more.push({ t: s.t.slice(0, 90), l: L.slice(0, 20).map(x => x.slice(0, 300)) }); }
    else if (k === 'docs') { if (L.length) o.docs = L.slice(0, 24).map(x => x.slice(0, 200)); }
    else if (k === 'how') { if (L.length) o.howto = L.slice(0, 16).map(x => x.slice(0, 300)); }
    else if (k === 'ins') { if (L.length) o.instr = L.slice(0, 16).map(x => x.slice(0, 300)); }
    else {                                                         // any other section is kept as it is on the source page
      const kvs = R.length && R.every(r => r.length === 2) && R.length <= 25;
      if (kvs) R.forEach(r => { if (r[0] && r[1] && !/click here/i.test(r[1]) && o.extra.length < 40) o.extra.push({ label: r[0].slice(0, 70), value: r[1].slice(0, 300) }); });
      else { const tb = tableOf(s.t, R); if (tb && o.tables.length < 8) o.tables.push(tb); }
      if (L.length && o.more.length < 12 && !/^click here$/i.test(s.t)) o.more.push({ t: s.t.slice(0, 90), l: L.slice(0, 20).map(x => x.slice(0, 300)) });
    }
  }
  if (!o.posts || !o.posts.length) { const p = parsePosts({ t: '', lines: lines.filter(l => l.k === 'tr' && !l.cells.some(c => c.includes(MA))) }); if (p.posts.length) { o.posts = p.posts; if (!o.vacancies && p.vac) o.vacancies = p.vac; } if (p.catvac && !o.catvac) o.catvac = p.catvac; }
  if (paymode.length) o.paymode = paymode.join(' ').slice(0, 220);
  /* ---- fallback: plain "label : value" facts anywhere on the page ---- */
  const kv = [];
  for (const ln of lines) {
    if (ln.k === 'tr') { if (ln.cells.some(c => c.includes(MA))) continue; const c = ln.cells.map(plain); if (c.length >= 2 && c[0] && c[0].length < 70 && !/click here/i.test(c.slice(1).join(' '))) kv.push([c[0].replace(/[:\-–]+$/, '').trim(), c.slice(1).filter(Boolean).join(' | ')]); }
    else if (ln.k !== 'h' && !ln.t.includes(MA)) { const x = splitKV(plain(ln.t)); if (x && x[0].length <= 55 && /^[A-Za-z]/.test(x[0])) kv.push(x); }
  }
  const pick = (re, val) => kv.filter(([k, v]) => re.test(k) && (!val || val.test(v))).map(([k, v]) => ({ label: k, value: v.slice(0, 220) }));
  const uniq = a => { const s = new Set(); return a.filter(x => { const k = x.label.toLowerCase() + x.value; return s.has(k) ? 0 : s.add(k); }); };
  const first = re => (pick(re)[0] || {}).value || '';
  const dates = uniq((o.dates.length ? o.dates : kv.filter(([k, v]) => isDate(k, v) && !/click here/i.test(v) && !NOD.test(k) && v.length <= 160).map(([k, v]) => ({ label: k, value: v.slice(0, 220) }))).filter(r => !NOD.test(r.label))).slice(0, 36);
  const fee = o.fee.length ? uniq(o.fee) : uniq(pick(/fee|general|obc|\bsc\b|\bst\b|ews|female|pwd|\bph\b/i, /₹|rs\.?|\d|nil|free/i).filter(r => !/date|last|height|chest|weight|race|jump|run/i.test(r.label) && !/\bcm\b|meter|\bmin\b|\bsec\b|\bkg\b/i.test(r.value))).slice(0, 12);
  const ageKv = kv.filter(([k, v]) => /\bage\b/i.test(k) && !/calculat|tool|check|click|relax/i.test(k) && /\d/.test(v))[0];
  const vacF = first(/total (post|vacanc)|^vacanc|no\.? of post/i);
  /* ---- posted time: the page's own "Post Date / Update" ---- */
  const meta = p => { const m = html.match(new RegExp('<meta[^>]+(?:property|name)=["\']' + p + '["\'][^>]*content=["\']([^"\']+)["\']', 'i')) || html.match(new RegExp('<meta[^>]+content=["\']([^"\']+)["\'][^>]+(?:property|name)=["\']' + p + '["\']', 'i')); return m ? m[1] : ''; };
  let posted = parsePosted(postedTxt) || postedFrom(kv);
  if (!posted) { const d = new Date(meta('article:modified_time') || meta('article:published_time')); if (!isNaN(d) && d.getFullYear() > 2014 && d < new Date(Date.now() + 36e5 * 30)) posted = d.toISOString(); }
  /* ---- links: title = the row / list text in front of the link, or the heading above it ---- */
  const links = [], seen = new Set();
  let skipNow = false;
  const secOfLine = new Map(); secs.forEach(s => s.lines.forEach(l => secOfLine.set(l, s)));
  lines.forEach((ln, i) => {
    const sec = secOfLine.get(ln); if (sec && (sec.k === 'skip' || sec.k === 'faqq')) return;
    const parts = ln.k === 'tr' ? ln.cells.map((c, j) => ({ c, j })) : [{ c: ln.t, j: 0 }];
    for (const { c, j } of parts) for (const m of c.matchAll(LRE())) {
      const url = decodeUrl(m[2]), h = host(url), raw = m[1].trim();
      if (!/^https?:\/\//i.test(url) || !h || BADH.test(h) || /generatepress|gravatar/i.test(h)) continue;
      if (AGG.test(h) && !isPdf(url)) continue;
      if (h === ph && !isPdf(url)) continue;
      let ctx = '', note = '';
      const before = plain(c.slice(0, m.index)), after = plain(c.slice(m.index + m[0].length));
      if (ln.k === 'tr' && ln.cells.length >= 2 && j > 0) { ctx = cleanLabel(plain(ln.cells[0]).slice(0, 150)); note = findNote(after + ' ' + ln.cells.slice(j + 1).map(plain).join(' ')); }
      else {
        ctx = cleanLabel(before.replace(BUL, '').replace(/[\s·:|]+$/, '').slice(-150));
        note = findNote(after);
        if (!ctx || isGenLabel(ctx) && !before) { for (let q = i - 1; q >= 0 && q >= i - 3; q--) { const p = lines[q]; if (p.k === 'tr' || p.t.includes(MA)) break; const pt = plain(p.t); if (pt && pt.length <= 140) { ctx = cleanLabel(pt.replace(BUL, '')); break; } } }
      }
      if (!note) { const nx = lines[i + 1]; if (nx && nx.k !== 'tr' && !nx.t.includes(MA)) note = findNote(plain(nx.t)); }
      const text = cleanLabel(raw);
      const bare = x => { const q = cleanLabel(x); return !q || /^(click|here|link|download|view|open|get|check|go|visit|pdf|more|read more|watch video)$/i.test(q); };
      const own = text && !bare(raw) && !LANG.test(text), rowT = ctx && !bare(ctx) && !LANG.test(ctx);
      let label;
      if (own && !(rowT && GEN.test(text) && ctx.length > text.length)) label = text;
      else if (rowT) label = LANG.test(text) && text ? ctx + ' (' + text + ')' : ctx;
      else label = text || raw;
      label = label.slice(0, 150).trim();
      const t = (label + ' ' + raw).toLowerCase();
      const kd = /city|intimation|slip/.test(t) ? 'city' : /answer key|response sheet|objection/.test(t) ? 'key' : /admit|hall ticket|call letter/.test(t) ? 'admit'
        : /cut ?off/.test(t) ? 'cutoff' : /result|score|merit/.test(t) ? 'result' : /correction|edit form|modif/.test(t) ? 'correction' : /fee|payment|challan/.test(t) ? 'pay'
        : /status/.test(t) ? 'status' : /login|candidate/.test(t) ? 'login' : /apply|registration|register|online form/.test(t) ? 'apply'
        : /syllabus|pattern/.test(t) ? 'syllabus' : /notif|notice|advertis|advt|brochure|bulletin/.test(t) || isPdf(url) ? 'notice' : 'site';
      if (!label || JK.test(label)) continue;
      const key = url + '|' + label.toLowerCase(); if (seen.has(key)) continue; seen.add(key);
      const lk = { label, text: raw, url, kind: kd, official: OFFICIAL.test(h) && !AGG.test(h), c: 1 }; if (note) lk.note = note; links.push(lk);
    }
  });
  const res = {
    short, vacancies: o.vacancies || vacF, salary: o.salary || (() => { const v = first(/\b(pay scale|salary|stipend|pay level)\b/i); return SD.test(v) && !/₹|rs\b|level|pay/i.test(v) ? '' : v; })(),
    age: o.age || (ageKv ? ageKv[1].slice(0, 220) : ''), amin: o.amin || '', amax: o.amax || '', relax: o.relax || '', ageNote: o.ageNote || '',
    qualification: o.qualification || first(/qualification|eligib|education/i), eligList: o.eligList || [], selection: o.selection || first(/selection|mode of/i),
    pattern: o.pattern || [], docs: o.docs || [], howto: o.howto || [], instr: o.instr || [], paymode: o.paymode || '',
    dates, fee, extra: uniq(o.extra).slice(0, 40), tables: o.tables.slice(0, 8), more: o.more, faq,
    links: dedupeLinks(links).slice(0, 120), posts: o.posts || [], catvac: o.catvac || null, posted
  };
  return derive(res);
}

/*</SHARED>*/

/* ---------------- network: retry + backoff, never hangs ---------------- */
const stats = { ok: 0, fail: 0, errors: {}, sample: [] };
const RETRY = new Set([408, 425, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524]);
async function get(u, tries = 3) {
  for (let a = 1; ; a++) {
    try {
      const r = await fetch(u, { headers: { 'user-agent': UA, 'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'accept-language': 'en-IN,en;q=0.9,hi;q=0.8' }, redirect: 'follow', signal: AbortSignal.timeout(30000) });
      if (r.ok) return await r.text();
      const e = new Error('HTTP ' + r.status); e.code = 'HTTP ' + r.status; e.retry = RETRY.has(r.status);
      const ra = Number(r.headers.get('retry-after')); e.wait = ra > 0 ? Math.min(ra, 15) * 1000 : 0;
      throw e;
    } catch (e) {
      const retry = e.retry !== undefined ? e.retry : true; // network errors / timeouts are retried
      if (!retry || a >= tries) { e.code = e.code || (e.name === 'TimeoutError' ? 'timeout' : String(e.cause?.code || e.message).slice(0, 40)); throw e; }
      await sleep(e.wait || 1200 * a);
    }
  }
}

/* ---------------- storage ---------------- */
const PRE = new Map(); // article HTML that came inside an RSS feed
const norm = t => t.toLowerCase().replace(/[^a-z0-9]+/g, ' ').replace(/\b(out|released|declared|download|now|available)\b/g, '').replace(/\s+/g, ' ').trim();
const NAV = /^(home|contact|privacy|about|disclaimer|sitemap|dmca|terms|more|view all|click here|skip to content)/i;
const NAVX = /^(sarkari result( latest)?( jobs?| admit cards?| results?| answer keys?| syllabus| admission)?|latest jobs?|admit cards?|results?|answer keys?|syllabus|admission|up scholarship)$/i;
const SECT = /^\/(wp-content|wp-json|wp-admin|category|tag|author|feed|search|latestjob|admitcard|result|answerkey|syllabus|admission|contact|about|privacy|disclaimer)\/?$|^\/(wp-content|wp-json|wp-admin|category|tag|author|feed|search)\/|^\/page\/\d+\/?$/i;
const listingHosts = new Set(SOURCES.filter(s => s.page).map(s => host(s.page)));
// an article link has no #fragment and is not a section / menu page. On the listing site itself articles live two levels deep (/2026/slug/, /bank/slug/); RSS sites may use one level (/slug/).
const isArticleUrl = u => { try { const x = new URL(u), n = x.pathname.split('/').filter(Boolean).length; return !x.hash && n >= 1 && !SECT.test(x.pathname) && (n >= 2 || !listingHosts.has(x.hostname.replace(/^www\./, ''))); } catch { return false; } };
const read = f => { try { return JSON.parse(fs.readFileSync(`${OUT}/${f}.json`, 'utf8')); } catch { return { updated: null, items: [] }; } };
function writeJSON(name, obj, always) {
  const f = `${OUT}/${name}.json`, s = JSON.stringify(obj);
  try { if (!always && fs.readFileSync(f, 'utf8') === s) return false; } catch {}
  fs.writeFileSync(f + '.tmp', s); fs.renameSync(f + '.tmp', f); return true; // atomic: a half-written file can never be published
}
const uniqBy = (a, f) => { const s = new Set(); return a.filter(x => { const k = f(x); return s.has(k) ? 0 : s.add(k); }); };

// one-time / every-run cleanup of what is already stored
function cleanItem(it) {
  it.links = dedupeLinks((it.links || []).map(l => ({ ...l, url: decodeUrl(l.url), label: String(l.label || '').trim() })).filter(okLink)).slice(0, 200);
  it.sources = uniqBy((it.sources || [it.source]).filter(s => s && /^https?:\/\//i.test(s.url || '') && isArticleUrl(s.url)).map(s => ({ ...s, url: decodeUrl(s.url) })), s => s.url);
  if (!it.sources.length) return false;                    // not an article (e.g. "Skip to content", the listing page itself)
  it.source = it.sources.find(s => s.url === decodeUrl(it.source && it.source.url)) || it.sources[0];
  derive(it);
  it.title = ent(String(it.title || '')).replace(/\s+/g, ' ').trim();
  if (!it.title || NAV.test(it.title) || NAVX.test(it.title)) return false;
  if (listingHosts.has(host(it.source.url)) && !it.pr) { // listing items carry the time we first saw them; the page shows the real post time
    const p = postedFrom((it.dates || []).map(d => [d.label, d.value])); if (p) { it.posted = p; it.pr = 1; }
  }
  return true;
}
function mergeEx(it, ex) {
  const before = JSON.stringify([it.links, it.dates, it.fee, it.posts, it.qualification, it.age]);
  const nu = new Set((ex.links || []).map(l => l.url));
  // new titles win; links that vanished from the page are kept (they may be old but real)
  it.links = dedupeLinks([...(ex.links || []), ...(it.links || []).filter(l => !nu.has(l.url) && okLink(l))]).slice(0, 200);
  for (const k of ['dates', 'fee']) if (ex[k] && ex[k].length) it[k] = ex[k]; else it[k] = it[k] || [];
  for (const k of ['vacancies', 'salary', 'age', 'qualification', 'selection', 'short', 'paymode', 'relax', 'ageNote', 'amin', 'amax']) if (ex[k]) it[k] = ex[k]; else if (it[k] === undefined) it[k] = '';
  for (const k of ['eligList', 'pattern', 'docs', 'howto', 'instr', 'extra', 'tables', 'more', 'faq', 'posts']) if (ex[k] && ex[k].length) it[k] = ex[k];
  if (ex.catvac) it.catvac = ex.catvac;
  if (ex.posted && listingHosts.has(host(it.source.url))) { it.posted = ex.posted; it.pr = 1; }
  derive(it); it.v = SCHEMA; delete it.ff; delete it.fa;
  if (JSON.stringify([it.links, it.dates, it.fee, it.posts, it.qualification, it.age]) !== before) it.updated = new Date().toISOString();
}
const altUrl = u => { try { const x = new URL(u); x.hostname = x.hostname.startsWith('www.') ? x.hostname.slice(4) : 'www.' + x.hostname; return x.href; } catch { return ''; } };
async function pool(items, n, fn) { let i = 0; await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) await fn(items[i++]); })); }

async function listPage(s) {
  const html = await get(s.page), out = [], base = new URL(s.page);
  for (const m of html.matchAll(/<a\s[^>]*?href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    let url; try { url = new URL(decodeUrl(m[1]), s.page); } catch { continue; }
    const title = strip(m[2]).replace(/\s+/g, ' ').slice(0, 200);
    if (!/^https?:/i.test(url.protocol) || url.hostname !== base.hostname || title.length < 14 || NAV.test(title) || NAVX.test(title) || !isArticleUrl(url.href)) continue;
    out.push({ title, link: url.href });
  }
  return out;
}

async function main() {
  const t0 = Date.now(), deadline = t0 + BUDGET;
  fs.mkdirSync(OUT, { recursive: true });
  const start = new Date().toISOString(), db = Object.fromEntries(TYPES.map(t => [t, read(t)]));
  const known = new Set(), byTitle = new Map(), fresh = [], merges = []; let dropped = 0;
  for (const t of TYPES) {
    db[t].items = (db[t].items || []).filter(i => { if (cleanItem(i)) return true; dropped++; return false; });
    for (const i of db[t].items) { i.sources.forEach(s => known.add(s.url)); byTitle.set(t + '|' + norm(i.title), i); }
  }
  const add = (s, title, link, k, posted) => {
    if (!title || !link || !k || known.has(link)) return;
    known.add(link);
    const tk = k + '|' + norm(title), old = byTitle.get(tk);
    if (old) { merges.push({ it: old, link, src: s.name }); return; } // same exam on another website: merge its links, never a second entry
    const it = { id: crypto.createHash('md5').update(link).digest('hex').slice(0, 12), title, org: title.replace(/\s*(recruitment|admit card|result|online form|notification|exam).*$/i, '').trim(), posted, updated: start, dates: [], fee: [], links: [], source: { name: s.name, url: link }, sources: [{ name: s.name, url: link }] };
    if (!s.page) it.pr = 1; // RSS publish time is real
    db[k].items.push(it); byTitle.set(tk, it); fresh.push(it);
  };
  await pool(SOURCES, 3, async s => {
    try {
      if (s.page) { (await listPage(s)).forEach((a, i) => add(s, a.title, a.link, s.type || kind(a.title), new Date(Date.now() - i * 1000).toISOString())); return; }
      const xml = await get(s.feed);
      for (const it of xml.match(/<item[\s\S]*?<\/item>/gi) || []) {
        const title = ent(tag(it, 'title')), d = new Date(tag(it, 'pubDate'));
        const lk = decodeUrl(tag(it, 'link')), body = tag(it, 'content:encoded');
        if (body && body.length >= 1500 && lk) PRE.set(lk, body);
        add(s, title, lk, kind(title), isNaN(d) ? new Date().toISOString() : d.toISOString());
      }
    } catch (e) { console.error('source failed', s.name, s.page || s.feed, e.code || e.message); stats.errors['source ' + (e.code || 'error')] = (stats.errors['source ' + (e.code || 'error')] || 0) + 1; }
  });

  // download queue, most useful first: 1) new articles  2) same exam from another site  3) articles that still miss data  4) oldest-checked recent articles
  const done = new Set(), queue = [];
  fresh.sort((a, b) => b.posted.localeCompare(a.posted));
  for (const it of fresh.slice(0, MAXNEW)) queue.push({ it, urls: [it.source.url] });
  for (const m of merges.slice(0, MAXNEW)) queue.push({ it: m.it, urls: [m.link], src: m });
  const queued = new Set(queue.map(q => q.it));
  const need = it => !it.v || it.v < SCHEMA;
  const retryOk = it => !it.ff || it.ff < 5 || Date.now() - new Date(it.fa || 0) > 864e5; // failing pages are retried daily
  const recent = Object.values(db).flatMap(d => d.items).filter(i => !queued.has(i) && Date.now() - new Date(i.posted) < DAYS * 864e5 && retryOk(i));
  const a1 = recent.filter(need).sort((a, b) => b.posted.localeCompare(a.posted));
  const a2 = recent.filter(i => !need(i) && Date.now() - new Date(i.chk || 0) > (Date.now() - new Date(i.posted) < 3 * 864e5 ? 36e5 : 216e5)).sort((a, b) => String(a.chk || '').localeCompare(String(b.chk || '')));
  const refresh = [...a1, ...a2].slice(0, REFRESH);
  for (const it of refresh) queue.push({ it, urls: it.sources.map(s => s.url) });

  await pool(queue, CONC, async q => {
    if (Date.now() > deadline) return;
    let ok = false;
    for (const u of q.urls) {
      if (Date.now() > deadline) break;
      try {
        let ex = PRE.has(u) ? extract(PRE.get(u), u) : null;
        if (!ex || (!ex.dates.length && !ex.links.length)) { let html; try { html = await get(u); } catch (e0) { const a = altUrl(u); if (!a) throw e0; try { html = await get(a, 2); } catch { throw e0; } } ex = extract(html, u); }
        mergeEx(q.it, ex); ok = true; stats.ok++;
      }
      catch (e) { stats.fail++; const c = e.code || e.message || 'error'; stats.errors[c] = (stats.errors[c] || 0) + 1; if (stats.sample.length < 8) stats.sample.push(c + ' ' + u); console.error('detail failed', u, c); }
    }
    if (ok) { q.it.chk = start; done.add(q.it); } else { q.it.ff = (q.it.ff || 0) + 1; q.it.fa = start; }
    if (q.src && q.it.sources.length < 6 && !q.it.sources.some(s => s.name === q.src.src)) q.it.sources.push({ name: q.src.src, url: q.src.link });
  });

  const now = new Date().toISOString(); let changed = 0;
  for (const t of TYPES) {
    db[t].items = db[t].items.sort((a, b) => b.posted.localeCompare(a.posted)).slice(0, KEEP);
    if (db[t].items.some(i => i.updated >= start) || !db[t].updated) db[t].updated = now;
    if (writeJSON(t, db[t])) changed++;
  }
  const all = Object.values(db).flatMap(d => d.items), cov = { items: all.length, opened: all.filter(i => i.v >= SCHEMA).length, withLinks: all.filter(i => i.links.length).length, withDates: all.filter(i => i.dates.length >= 2).length, withEligibility: all.filter(i => (i.eligList && i.eligList.length) || i.qualification).length };
  const meta = { checked: now, coverage: cov, added: fresh.length, merged: merges.length, refreshed: refresh.length, opened: stats.ok, failed: stats.fail, dropped, files: changed, seconds: Math.round((Date.now() - t0) / 1000), errors: stats.errors, sample: stats.sample };
  writeJSON('meta', meta, true);
  console.log('new items:', fresh.length, 'merged:', merges.length, 'opened:', stats.ok, 'failed:', stats.fail, 'dropped:', dropped, JSON.stringify(stats.errors));
}

// offline cleanup of the files that are already in data/ (no network)
function cleanOnly() {
  fs.mkdirSync(OUT, { recursive: true }); let links0 = 0, links1 = 0, drop = 0, n = 0;
  for (const t of TYPES) {
    const d = read(t); if (!d.items.length) continue;
    links0 += d.items.reduce((a, i) => a + (i.links || []).length, 0);
    d.items = (d.items || []).filter(i => { if (cleanItem(i)) return true; drop++; return false; }).sort((a, b) => b.posted.localeCompare(a.posted));
    links1 += d.items.reduce((a, i) => a + i.links.length, 0); n += d.items.length;
    d.updated = new Date().toISOString(); writeJSON(t, d, true);
  }
  console.log(`cleaned: ${n} items kept, ${drop} non-article items removed, links ${links0} -> ${links1}`);
}

if (process.argv.includes('--clean')) cleanOnly();
else if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main().catch(e => { console.error(e); process.exit(1); });
export { okLink, cleanItem, parsePosted, decodeUrl, isArticleUrl, extract, derive };
