// Sarkari Hub updater v3 – Node 18+, zero dependencies.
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
  { name: 'Rojgar Result', feed: 'https://www.rojgarresult.com/feed/' },
  { name: 'FreeJobAlert', feed: 'https://www.freejobalert.com/feed/' },
  // Sarkari Yojana (government schemes). flat:true = article links have a single path level (/scheme-name/)
  { name: 'Sarkari Yojana', feed: 'https://sarkariyojana.com/feed/', type: 'yojana' },
  { name: 'Sarkari Yojana', page: 'https://sarkariyojana.com/', type: 'yojana', flat: true, skip: 'schemes? list|list of|all time|short updates|^download' }
]; // add more: { name, feed } for RSS or { name, page, type } for an HTML listing page. A feed that carries the whole article (content:encoded) needs no second download.

// priority: 1) Sarkari Result 2) Rojgar Result 3) everything else (only fills what is missing)
const RANK = n => /^sarkari result$/i.test(n) ? 0 : /^rojgar result$/i.test(n) ? 1 : 2;
const OUT = env.OUT || 'data';
const MAXNEW = Number(env.MAXNEW) || 80;       // new articles opened per run
const KEEP = Number(env.KEEP) || 500;          // items kept per file (old ones are only removed after PRUNE_DAYS)
const PRUNE_DAYS = Number(env.PRUNE_DAYS) || 1460; // very old archive items (4+ years) are dropped; everything else stays until KEEP is full
const REFRESH = Number(env.REFRESH) || 140;    // old articles re-opened per run (kept low on purpose: too many requests get a bot blocked)
const DAYS = Number(env.DAYS) || 90;           // how long an article is re-checked
const CONC = Number(env.CONC) || 3;            // parallel downloads
const GAP = Number(env.GAP_MS) || 500;         // minimum pause between two requests to the same website
const MAXPROXY = env.MAXPROXY === undefined ? 40 : Number(env.MAXPROXY); // pages that may be read through a fallback proxy when the website blocks us
const PROXIES = env.PROXIES ? JSON.parse(env.PROXIES) : ['https://sarkari-proxy.gunwantrao2000.workers.dev/?url={u}', 'https://api.allorigins.win/raw?url={u}', 'https://corsproxy.io/?{u}'];
const BUDGET = (Number(env.BUDGET_MIN) || 12) * 60e3; // stop starting new downloads after this many ms
const SCHEMA = 9;                              // items below this version are re-opened first
const TYPES = ['jobs', 'admit', 'results', 'answerkey', 'admission', 'syllabus', 'yojana'];
const UA = env.UA || 'Mozilla/5.0 (compatible; SarkariHubBot/2.0)';

/*<SHARED>*/ // pure functions, also embedded in index.html (live details). No Node APIs inside.
/* ---------------- link rules (shared by extraction and cleaning) ---------------- */
const OFFICIAL = /\.(gov|nic|ac|edu|res|mil)\.in$|\.gov$|(^|\.)(ibps|nta|sbi|rbi|cbse|ugc|aicte|upsc|ssc|nabard|sebi|epfindia|esic)\.(in|gov\.in|org\.in|co\.in|org|ac\.in|nic\.in)$|\.org\.in$|(^|\.)ibps\.in$/i;
// social, app stores, search engines, share buttons, ad / tracking hosts
const BADH = /(^|\.)(t\.me|telegram\.(me|org)|wa\.me|wa\.link|whatsapp\.com|facebook\.com|fb\.com|fb\.me|instagram\.com|youtube\.com|youtu\.be|vimeo\.com|twitter\.com|x\.com|linkedin\.com|play\.google\.com|apps\.apple\.com|itunes\.apple\.com|apple\.com|microsoft\.com|t\.co|snapchat\.com|pinterest\.com|threads\.(net|com)|reddit\.com|quora\.com|medium\.com|tumblr\.com|paypal\.com|razorpay\.com|buymeacoffee\.com|patreon\.com|googletagmanager\.com|google-analytics\.com|doubleclick\.net|gstatic\.com|googleusercontent\.com|w\.org|wordpress\.(org|com)|wp\.com|gravatar\.com|schema\.org|news\.google\.com|profile\.google\.com|accounts\.google\.com|support\.google\.com|policies\.google\.com|maps\.google\.com|plus\.google\.com)$|^(www\.)?google\.(com|co\.in)$/i;
// news / job-alert / coaching websites: their own pages are never "official" links
const AGG = /sarkari ?results?|sarkariresult|rojgar ?result|freejobalert|sarkariexam|sarkarijobfind|sarkarialert|jobsarkari|adda247|testbook|jagranjosh|careers360|oliveboard|byjus|unacademy|studyiq|gktoday|naukri|blogspot/i;
// words that never belong to an exam link
const JK = /telegram|whats ?app|join (us|our)|follow|subscribe|youtube|channel|video|instagram|facebook|twitter|threads|reddit|quora|google (news|discover)|preferred source|\bapps?\b|\bios\b|android|download (the |our )?apps?\b|privacy|contact us|about us|disclaimer|sitemap|dmca|terms (of|&)|sarkari ?result|rojgar ?result|free ?job ?alert|sarkari ?exam|job ?alert|converter|\b(pdf|word|excel|powerpoint|ppt|image|jpg|png|text) to (pdf|word|excel|powerpoint|ppt|image|jpg|png|text)\b|compress|merge pdf|split pdf|age calculat|calculator|resume|biodata|^share\b/i;
const GEN = /^(click( here| below| to (download|view|open|apply|visit|check))?( link)?|here|link|download( link| here| pdf)?|open( pdf)?|view( pdf)?|visit|get|check|go|direct link|official( website| site)?|website|home( ?page)?|apply( here| now)?|login( here)?|pdf|read more|more)$/i;
const LANG = /^(hindi|english|server ?[\divx]+|link ?-? ?\d+|option ?\d+|mirror ?\d*|pdf ?-? ?\d+|[\d.]+)$/i;
const decodeUrl = u => String(u || '').replace(/&(?:amp;)+/gi, '&').replace(/&#0*38;|&#x0*26;/gi, '&').replace(/[\u200b-\u200d\ufeff]/g, '').trim();
const host = u => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };
const isPdf = u => { try { return /\.(pdf|docx?|xlsx?|jpe?g|png|zip)$/i.test(new URL(u).pathname); } catch { return false; } };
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
  : /recruitment|vacanc|bharti/i.test(t) ? 'jobs'
  : /yojan[ae]|yojna|\bscheme\b|subsid(y|ies)|scholarship|pension|beneficiar|ladli|ladki|\bbima\b|samman|\bawas\b|ration card|labou?r card|e-?shram|kisan/i.test(t) ? 'yojana'
  : /online form|apply|notification|posts?\b/i.test(t) ? 'jobs' : null;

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
  ['ben', /benefits?\b|features?\b|highlights?|objective|key (features|points)|about (the )?(scheme|yojana)|scheme details?|what is\b/i],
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
  const head = c => { const p = plain(c); return !!p && p.length <= SECTION_HEAD_MAX && secKind(p) !== null && !/\d{3,}/.test(noDates(p)); };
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
  return t.length <= SECTION_HEAD_MAX && k && k !== 'skip' && !/[:：]/.test(t) && !/\d{3,}/.test(noDates(t)) ? { k: 'h', lvl: 4, t: ln.t } : ln;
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
const noDates = s => String(s || '').replace(/(as on\s*:?\s*)?\b\d{1,2}[\/.\-]\d{1,2}[\/.\-]\d{2,4}\b/gi, ' ').replace(/\b\d{1,2}(st|nd|rd|th)?\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*[\s,]*\d{4}/gi, ' ');
function parseAge(v) {
  const s = noDates(v), ok = n => +n >= 14 && +n <= 75 ? String(+n) : ''; let a = '', b = '', m;
  if ((m = s.match(/\bmin(?:imum)?\.?(?:\s*age)?(?:\s*limit)?\s*(?:is|of)?\s*[:=\-–]?\s*(\d{2})(?!\d)/i))) a = ok(m[1]);
  if ((m = s.match(/\bmax(?:imum)?\.?(?:\s*age)?(?:\s*limit)?\s*(?:is|of)?\s*[:=\-–]?\s*(\d{2})(?!\d)/i))) b = ok(m[1]);
  if ((!a || !b) && (m = s.match(/(?<!\d)(\d{2})\s*(?:to|-|–|—|se|and)\s*(\d{2})\s*(?:years?|yrs?|वर्ष)/i) || s.match(/\bage[^0-9|]{0,25}(\d{2})\s*(?:to|-|–)\s*(\d{2})(?!\d)/i))) { a = a || ok(m[1]); b = b || ok(m[2]); }
  if (!b && (m = s.match(/(?:not (?:exceed(?:ing)?|more than|above)|below|under|up ?to|less than)\s*(\d{2})\s*(?:years?|yrs?)/i) || s.match(/(\d{2})\s*(?:years?|yrs?)\s*\(?\s*max/i))) b = ok(m[1]);
  if (!a && (m = s.match(/(\d{2})\s*(?:years?|yrs?)\s*\(?\s*min/i))) a = ok(m[1]);
  return a && b && +a > +b ? ['', ''] : [a, b];
}
const AUTHOR = /^\s*(by\s*:|author(\s*name)?\s*[:\-–]|(written|posted|reviewed|edited|updated) by\b)|about the author|\b(written|posted|reviewed) by\s+[A-Z]|content writer|is an? (author|editor|writer)\b|years of experience (in|of) (writing|content|journalism)|^(post(ed)? )?author( name)?$/i;
function scrub(o) {
  const bad = v => typeof v === 'string' ? AUTHOR.test(v) : !!v && typeof v === 'object' && ['label', 'value', 'q', 'a', 'post'].some(k => typeof v[k] === 'string' && AUTHOR.test(v[k]));
  ['eligList', 'extra', 'faq', 'howto', 'instr', 'docs', 'pattern', 'benefits', 'posts'].forEach(k => { if (Array.isArray(o[k])) o[k] = o[k].filter(v => !bad(v)); });
  if (Array.isArray(o.more)) o.more.forEach(x => { if (Array.isArray(x.l)) x.l = x.l.filter(v => !bad(v)); });
  ['short', 'qualification', 'selection'].forEach(k => { if (typeof o[k] === 'string' && AUTHOR.test(o[k])) o[k] = o[k].split(/(?<=[.।])\s+/).filter(v => !AUTHOR.test(v)).join(' '); });
}
function derive(it) {
  scrub(it);
  if (it.fee) it.fee = it.fee.filter(r => !/\|/.test(r.value));
  if (it.age && !/\d{2}/.test(noDates(it.age))) it.age = '';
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
  html = html.replace(/<(div|span|p|section|aside|footer|ul|a)\b[^>]*(?:class|id|rel)\s*=\s*["'][^"']*\b(?:author|byline|posted-by|entry-meta|post-meta)\b[^"']*["'][^>]*>[\s\S]*?<\/\1>/gi, ' ');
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
      const all = [s.t, ...L, ...R.map(r => r.join(' : '))].join(' | '); const [a, b] = parseAge(all); if (a) o.amin = a; if (b) o.amax = b;
      const rx = L.filter(x => /relax/i.test(x)); if (rx.length) o.relax = rx.join(' ').slice(0, 300);
      const on = /(?:as on|cut.?off(?: date)?)\s*:?\s*(\d{1,2}[\/.\-]\d{1,2}[\/.\-]\d{4}|\d{1,2}\s+[a-z]+\s+\d{4})/i.exec(all); if (on) o.ageNote = 'Age as on ' + on[1];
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
    else if (k === 'ben') { if (L.length) o.benefits = L.slice(0, 18).map(x => x.slice(0, 320)); const tb = tableOf(s.t, R); if (tb) o.tables.push(tb); }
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
  const ageKv = kv.filter(([k, v]) => /\bage\b/i.test(k) && !/calculat|tool|check|click|relax/i.test(k) && (/\d{2}\s*(years?|yrs?)/i.test(v) || parseAge(k + ' ' + v).some(Boolean)))[0];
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
      let url = decodeUrl(m[2]); if (/^\/[^\/]/.test(url)) { try { url = new URL(url, pageUrl).href; } catch {} }
      const h = host(url), raw = m[1].trim();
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
      const SHIFT = /\b(shift|paper|phase|stage|tier|session|zone|set|day|group|trade|subject)\b|\b\d{1,2}[\/.\-]\d{1,2}[\/.\-]\d{2,4}\b/i;
      const pre = cleanLabel(before.split(/click here|\|+/i).pop().replace(BUL, ''));
      if (ln.k === 'tr' && j > 0 && pre && pre.length < 60 && SHIFT.test(pre) && !ctx.includes(pre)) ctx = ctx ? ctx + ' - ' + pre : pre;
      if (!note) { const nx = lines[i + 1]; if (nx && nx.k !== 'tr' && !nx.t.includes(MA)) note = findNote(plain(nx.t)); }
      const text = cleanLabel(raw);
      const bare = x => { const q = cleanLabel(x); return !q || /^(click|here|link|download|view|open|get|check|go|visit|pdf|more|read more|watch video)$/i.test(q); };
      const own = text && !bare(raw) && !LANG.test(text), rowT = ctx && !bare(ctx) && !LANG.test(ctx);
      let label;
      if (own && rowT && SHIFT.test(text) && text.length < 60 && !ctx.includes(text)) label = ctx + ' - ' + text;
      else if (own && !(rowT && GEN.test(text) && ctx.length > text.length)) label = text;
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
  if (!o.amin && !o.amax) { const [a, b] = parseAge(lines.map(l => plain(l.k === 'tr' ? l.cells.join(' : ') : l.t)).filter(x => /\bage\b/i.test(x)).join(' | ')); o.amin = a; o.amax = b; }
  const res = {
    short, vacancies: o.vacancies || vacF, salary: o.salary || (() => { const v = first(/\b(pay scale|salary|stipend|pay level)\b/i); return SD.test(v) && !/₹|rs\b|level|pay/i.test(v) ? '' : v; })(),
    age: o.age || (ageKv ? ageKv[1].slice(0, 220) : ''), amin: o.amin || '', amax: o.amax || '', relax: o.relax || '', ageNote: o.ageNote || '',
    qualification: o.qualification || first(/qualification|eligib|education/i), eligList: o.eligList || [], selection: o.selection || first(/selection|mode of/i),
    pattern: o.pattern || [], benefits: o.benefits || [], docs: o.docs || [], howto: o.howto || [], instr: o.instr || [], paymode: o.paymode || '',
    dates, fee, extra: uniq(o.extra).slice(0, 40), tables: o.tables.slice(0, 8), more: o.more, faq,
    links: dedupeLinks(links).slice(0, 200), posts: o.posts || [], catvac: o.catvac || null, posted
  };
  return derive(res);
}

/*</SHARED>*/

/* ---------------- network: polite, retries, circuit breaker, fallback proxy ---------------- */
const stats = { ok: 0, fail: 0, errors: {}, sample: [], via: 0, blocked: [], src: {} };
const RETRY = new Set([408, 425, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524]);
const HS = {}; // per website: next allowed request time + how many "blocked" answers in a row
const hs = h => HS[h] || (HS[h] = { next: 0, bad: 0, blocked: false });
async function polite(u) {
  const h = host(u), st = hs(h);
  if (st.blocked) { const e = new Error('host blocked'); e.code = 'blocked'; e.retry = false; throw e; }
  const at = Math.max(Date.now(), st.next); st.next = at + GAP;
  if (at > Date.now()) await sleep(at - Date.now());
  return st;
}
async function get(u, tries = 3) {
  for (let a = 1; ; a++) {
    const st = await polite(u);
    try {
      const r = await fetch(u, { headers: { 'user-agent': UA, 'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'accept-language': 'en-IN,en;q=0.9,hi;q=0.8' }, redirect: 'follow', signal: AbortSignal.timeout(30000) });
      if (r.ok) { st.bad = 0; return await r.text(); }
      const e = new Error('HTTP ' + r.status); e.code = 'HTTP ' + r.status; e.retry = RETRY.has(r.status);
      if (r.status === 403 || r.status === 429) { st.bad++; if (st.bad >= 6 && !st.blocked) { st.blocked = true; stats.blocked.push(host(u)); console.error('this website keeps refusing us, pausing it for this run:', host(u)); } }
      const ra = Number(r.headers.get('retry-after')); e.wait = ra > 0 ? Math.min(ra, 15) * 1000 : 0;
      throw e;
    } catch (e) {
      const retry = e.retry !== undefined ? e.retry : true; // network errors / timeouts are retried
      if (!retry || a >= tries || st.blocked) { e.code = e.code || (e.name === 'TimeoutError' ? 'timeout' : String(e.cause && e.cause.code || e.message).slice(0, 40)); throw e; }
      await sleep(e.wait || 1200 * a);
    }
  }
}
let proxyUsed = 0;
async function viaProxy(u) { // last resort when the website itself refuses us: read the page through a public proxy
  if (proxyUsed >= MAXPROXY) { const e = new Error('proxy budget used'); e.code = 'no-proxy'; throw e; }
  proxyUsed++; let last;
  for (const t of PROXIES) {
    try {
      const r = await fetch(t.replace('{u}', encodeURIComponent(u)), { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(30000) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const txt = await r.text();
      if (txt.length < 800 || !/<(h[1-6]|table|li|p)\b/i.test(txt)) throw new Error('empty answer');
      stats.via++; return txt;
    } catch (e) { last = e; }
  }
  throw last || new Error('proxy failed');
}
const altUrl = u => { try { const x = new URL(u); x.hostname = x.hostname.startsWith('www.') ? x.hostname.slice(4) : 'www.' + x.hostname; return x.href; } catch { return ''; } };
// your own Cloudflare worker: used first for sarkariresult.com (it blocks GitHub servers)
const OWN = env.OWN_PROXY === undefined ? 'https://sarkari-proxy.gunwantrao2000.workers.dev/?url={u}' : env.OWN_PROXY;
async function viaOwn(u) {
  const r = await fetch(OWN.replace('{u}', encodeURIComponent(u)) + '&fresh=1', { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const t = await r.text();
  if (t.length < 800 || !/<a\s/i.test(t)) throw new Error('empty answer');
  return t;
}
async function fetchPage(u) {
  if (OWN && host(u) === 'sarkariresult.com') { try { const t = await viaOwn(u); stats.via++; return t; } catch {} }
  try { return await get(u); }
  catch (e0) {
    const a = altUrl(u);
    if (a && e0.code !== 'blocked') { try { return await get(a, 2); } catch {} }
    try { return await viaProxy(u); } catch { throw e0; }
  }
}

/* ---------------- storage ---------------- */
const PRE = new Map(); // article HTML that came inside an RSS feed
const STOPW = new Set('recruitment online form apply post posts vacancy vacancies notification out released declared download now available various for of the and in to'.split(' '));
const toks = t => new Set(String(t).toLowerCase().replace(/[^a-z0-9]+/g, ' ').split(' ').filter(w => (w.length > 1 || /\d/.test(w)) && !STOPW.has(w)));
const TK = new WeakMap(); const tokOf = it => TK.get(it) || (TK.set(it, toks(it.title)), TK.get(it));
function similar(a, b) { // same exam written differently on two websites
  let sh = 0; for (const w of a) if (b.has(w)) sh++;
  if (sh < 3 || sh / (a.size + b.size - sh) < 0.75) return false; // strict on purpose: two different exams must never be merged
  const ya = [...a].filter(w => /^20\d\d$/.test(w)), yb = [...b].filter(w => /^20\d\d$/.test(w));
  return !(ya.length && yb.length && !ya.some(y => yb.includes(y)));
}
const norm = t => t.toLowerCase().replace(/[^a-z0-9]+/g, ' ').replace(/\b(out|released|declared|download|now|available)\b/g, '').replace(/\s+/g, ' ').trim();
const NAV = /^(home|contact|privacy|about|disclaimer|sitemap|dmca|terms|more|view all|click here|skip to content)/i;
const NAVX = /^(sarkari result( latest)?( jobs?| admit cards?| results?| answer keys?| syllabus| admission)?|latest jobs?|admit cards?|results?|answer keys?|syllabus|admission|up scholarship)$/i;
const SECT = /^\/(wp-content|wp-json|wp-admin|category|tag|author|feed|search|latestjob|admitcard|result|answerkey|syllabus|admission|contact|about|privacy|disclaimer)\/?$|^\/(wp-content|wp-json|wp-admin|category|tag|author|feed|search)\/|^\/page\/\d+\/?$/i;
const listingHosts = new Set(SOURCES.filter(s => s.page && !s.flat).map(s => host(s.page)));
// an article link has no #fragment and is not a section / menu page. On the listing site itself articles live two levels deep (/2026/slug/, /bank/slug/); RSS sites may use one level (/slug/).
const isArticleUrl = u => { try { const x = new URL(u), n = x.pathname.split('/').filter(Boolean).length; return !x.hash && n >= 1 && !SECT.test(x.pathname) && (n >= 2 || !listingHosts.has(x.hostname.replace(/^www\./, ''))); } catch { return false; } };
// an update whose title carries an old year (Result 2022, Admit Card 2023 ...) is archive material: its time is that year, not "just discovered"
function staleTime(t) {
  let y = 0, m; const re = /\b(20\d\d)(?:\s*[-\u2013\/]\s*(\d{2,4}))?\b/g;
  while ((m = re.exec(String(t)))) { const a = +m[1]; let b = m[2] ? (m[2].length === 2 ? Math.floor(a / 100) * 100 + (+m[2]) : +m[2]) : a; if (b < a) b = a; if (b > y) y = b; }
  const ny = new Date().getFullYear(); // two years old or more, or last year's (after February) whose date we cannot trust
  return y && (y <= ny - 2 || (y === ny - 1 && new Date().getMonth() >= 2)) ? new Date(Date.UTC(y, 11, 31)).toISOString() : '';
}
const read = f => { try { return JSON.parse(fs.readFileSync(`${OUT}/${f}.json`, 'utf8')); } catch { return { updated: null, items: [] }; } };
function writeJSON(name, obj, always) {
  const f = `${OUT}/${name}.json`, s = JSON.stringify(obj);
  try { if (!always && fs.readFileSync(f, 'utf8') === s) return false; } catch {}
  fs.writeFileSync(f + '.tmp', s); fs.renameSync(f + '.tmp', f); return true; // atomic: a half-written file can never be published
}
const uniqBy = (a, f) => { const s = new Set(); return a.filter(x => { const k = f(x); return s.has(k) ? 0 : s.add(k); }); };

// one-time / every-run cleanup of what is already stored
function cleanItem(it) {
  if (it.seed) return true;
  it.links = dedupeLinks((it.links || []).map(l => ({ ...l, url: decodeUrl(l.url), label: String(l.label || '').trim() })).filter(okLink)).slice(0, 200);
  it.sources = uniqBy((it.sources || [it.source]).filter(s => s && /^https?:\/\//i.test(s.url || '') && isArticleUrl(s.url)).map(s => ({ ...s, url: decodeUrl(s.url) })), s => s.url);
  if (!it.sources.length) return false;                    // not an article (e.g. "Skip to content", the listing page itself)
  it.source = it.sources.find(s => s.url === decodeUrl(it.source && it.source.url)) || it.sources[0];
  derive(it);
  it.title = ent(String(it.title || '')).replace(/\s+/g, ' ').trim();
  if (!it.title || NAV.test(it.title) || NAVX.test(it.title)) return false;
  if (listingHosts.has(host(it.source.url)) && !it.pr) { // listing items carry the time we first saw them; the page shows the real post time
    const p = postedFrom((it.dates || []).map(d => [d.label, d.value])); if (p) { it.posted = p; it.pr = 1; }
    else { const st = staleTime(it.title); if (st && it.posted > st) it.posted = st; }
  }
  return true;
}
function mergeEx(it, ex, primary = true) {
  const before = JSON.stringify([it.links, it.dates, it.fee, it.posts, it.qualification, it.age]);
  const nu = new Set((ex.links || []).map(l => l.url));
  // new titles win; links that vanished from the page are kept (they may be old but real)
  it.links = dedupeLinks([...(ex.links || []), ...(it.links || []).filter(l => !nu.has(l.url) && okLink(l))]).slice(0, 200);
  for (const k of ['dates', 'fee']) { if (ex[k] && ex[k].length && (primary || !(it[k] && it[k].length))) it[k] = ex[k]; else it[k] = it[k] || []; } // another website only fills what is missing
  for (const k of ['vacancies', 'salary', 'age', 'qualification', 'selection', 'short', 'paymode', 'relax', 'ageNote', 'amin', 'amax']) if (ex[k] && (primary || !it[k])) it[k] = ex[k]; else if (it[k] === undefined) it[k] = '';
  for (const k of ['eligList', 'pattern', 'benefits', 'docs', 'howto', 'instr', 'extra', 'tables', 'more', 'faq', 'posts']) if (ex[k] && ex[k].length && (primary || !(it[k] && it[k].length >= ex[k].length))) it[k] = ex[k];
  if (ex.catvac && (primary || !it.catvac)) it.catvac = ex.catvac;
  if (primary && ex.posted && listingHosts.has(host(it.source.url))) { it.posted = ex.posted; it.pr = 1; }
  derive(it); it.v = SCHEMA; delete it.ff; delete it.fa;
  if (JSON.stringify([it.links, it.dates, it.fee, it.posts, it.qualification, it.age]) !== before) it.updated = new Date().toISOString();
}
async function pool(items, n, fn) { let i = 0; await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) await fn(items[i++]); })); }

/* ---------------- Sarkari Yojana: well-known central schemes that are always available (news from the feeds is added on top) ---------------- */
const SEEDS = [
  { t: 'PM-KISAN Samman Nidhi Yojana', o: 'Ministry of Agriculture & Farmers Welfare', l: [['Official Website', 'https://pmkisan.gov.in/', 'site'], ['New Farmer Registration', 'https://pmkisan.gov.in/', 'apply']],
    s: 'Income support for eligible farmer families, paid directly into the bank account. Always confirm the latest rules on the official portal.',
    b: ['Income support of ₹6,000 per year for eligible farmer families', 'Paid in three equal instalments of ₹2,000 through Direct Benefit Transfer (DBT)', 'Money goes straight to the Aadhaar-linked bank account'],
    e: ['Farmer family holding cultivable land as per the scheme rules', 'Certain categories (for example income-tax payers and institutional landholders) are not eligible'],
    d: ['Aadhaar card', 'Bank account passbook (Aadhaar linked)', 'Land ownership records', 'Mobile number'],
    h: ['Open the PM-KISAN portal and choose Farmers Corner', 'Select New Farmer Registration and enter Aadhaar and mobile number', 'Fill land and bank details and submit', 'Complete e-KYC so that instalments are not stopped', 'Track the status with Know Your Status'] },
  { t: 'Ayushman Bharat PM-JAY (Health Insurance)', o: 'National Health Authority', l: [['Official Website', 'https://pmjay.gov.in/', 'site'], ['Check Eligibility / Beneficiary', 'https://beneficiary.nha.gov.in/', 'status']],
    s: 'Cashless hospital treatment for eligible families at empanelled government and private hospitals.',
    b: ['Health cover of up to ₹5 lakh per family per year', 'Cashless and paperless treatment at empanelled hospitals', 'Covers hospitalisation, surgery, medicines and diagnostics as per the scheme packages'],
    e: ['Families listed in the SECC database or the state lists', 'Eligibility can be checked on the beneficiary portal with a mobile number'],
    d: ['Aadhaar card', 'Ration card / family ID', 'Mobile number'],
    h: ['Open the beneficiary portal and check your name with mobile number or ration card', 'If eligible, visit the nearest CSC, empanelled hospital or Ayushman Mitra', 'Complete e-KYC and get the Ayushman card']},
  { t: 'PM Awas Yojana (Urban & Gramin) – Housing for All', o: 'Ministry of Housing & Urban Affairs / Rural Development', l: [['Official Website (Urban)', 'https://pmay-urban.gov.in/', 'site'], ['Official Website (Gramin)', 'https://pmayg.nic.in/', 'site']],
    s: 'Financial help to build or buy a pucca house for eligible urban and rural families.',
    b: ['Assistance for a pucca house for eligible beneficiaries', 'Interest subsidy on home loans under the urban component', 'Assistance paid in instalments linked to construction progress'],
    e: ['Family without a pucca house as per the scheme rules', 'Income and category limits apply (EWS / LIG / MIG for urban)', 'Rural beneficiaries are selected from the permanent wait list'],
    d: ['Aadhaar card', 'Income proof / certificate', 'Bank account details', 'Land or property documents', 'Passport size photograph'],
    h: ['Open the official portal (Urban or Gramin)', 'Check your category and eligibility', 'Fill the online application and upload documents', 'Save the application number and track the status'] },
  { t: 'PM Ujjwala Yojana (Free LPG Connection)', o: 'Ministry of Petroleum & Natural Gas', l: [['Official Website', 'https://www.pmuy.gov.in/', 'site'], ['Apply for New Connection', 'https://www.pmuy.gov.in/', 'apply']],
    s: 'LPG connection for women of eligible low-income households.',
    b: ['LPG connection in the name of an adult woman of the household', 'Support for the first refill and stove as per current scheme rules'],
    e: ['Adult woman from an eligible poor household', 'No existing LPG connection in the household'],
    d: ['Aadhaar card', 'Ration card / BPL proof', 'Bank account details', 'Passport size photograph'],
    h: ['Download the application form from the portal or collect it from an LPG distributor', 'Fill it and submit with KYC documents at the distributor', 'The connection is released after verification'] },
  { t: 'PM Jan Dhan Yojana (Zero Balance Bank Account)', o: 'Department of Financial Services', l: [['Official Website', 'https://pmjdy.gov.in/', 'site']],
    s: 'Basic savings bank account for every household, with RuPay debit card and insurance benefits.',
    b: ['Zero balance savings account', 'RuPay debit card with accident insurance cover', 'Direct Benefit Transfer of government payments'],
    e: ['Any Indian citizen without a bank account'], d: ['Aadhaar card or other officially valid document', 'Passport size photograph'],
    h: ['Visit any bank branch or Bank Mitra', 'Fill the account opening form with KYC documents', 'Receive the passbook and RuPay card'] },
  { t: 'Atal Pension Yojana (APY)', o: 'PFRDA / Department of Financial Services', l: [['Official Website', 'https://www.jansuraksha.gov.in/', 'site']],
    s: 'Guaranteed monthly pension after age 60 for workers in the unorganised sector.',
    b: ['Fixed monthly pension of ₹1,000 to ₹5,000 after the age of 60, based on the contribution', 'Pension continues to the spouse and then to the nominee'],
    e: ['Age 18 to 40 years', 'Savings bank account linked with Aadhaar / mobile number'], d: ['Aadhaar card', 'Bank account details', 'Mobile number'],
    h: ['Visit your bank or use net banking / mobile banking', 'Choose the pension amount and fill the APY form', 'Keep enough balance for the auto-debit of the contribution'] },
  { t: 'PM Suraksha Bima & PM Jeevan Jyoti Bima Yojana', o: 'Department of Financial Services', l: [['Official Website', 'https://www.jansuraksha.gov.in/', 'site']],
    s: 'Low-cost accident and life insurance for bank account holders.',
    b: ['PMSBY: accidental death and disability cover of ₹2 lakh for a small yearly premium', 'PMJJBY: life cover of ₹2 lakh for a small yearly premium'],
    e: ['PMSBY: age 18 to 70 with a savings bank account', 'PMJJBY: age 18 to 50 with a savings bank account'], d: ['Aadhaar card', 'Bank account details'],
    h: ['Contact your bank branch or use net banking', 'Give consent for auto-debit of the premium', 'Keep the account active so that cover continues'] },
  { t: 'Sukanya Samriddhi Yojana', o: 'Department of Posts / Banks', l: [['Official Website', 'https://www.indiapost.gov.in/', 'site']],
    s: 'Small savings scheme for the girl child with tax benefits.',
    b: ['Savings account for a girl child with government-notified interest', 'Tax benefit on deposits as per Income Tax rules'],
    e: ['Account can be opened for a girl child below 10 years of age', 'Only one account per girl child'], d: ['Birth certificate of the girl child', 'Aadhaar / ID of parent or guardian', 'Address proof', 'Passport size photographs'],
    h: ['Visit a post office or an authorised bank', 'Fill the Sukanya Samriddhi account form', 'Make the first deposit and collect the passbook'] },
  { t: 'PM Mudra Yojana (Business Loan)', o: 'MUDRA / Department of Financial Services', l: [['Official Website', 'https://www.mudra.org.in/', 'site']],
    s: 'Collateral-free loans for small and micro businesses.',
    b: ['Loans for non-farm small business under the Shishu, Kishor and Tarun categories', 'No collateral for Mudra loans'],
    e: ['Individuals or small units with a non-farm business plan'], d: ['Aadhaar card', 'PAN card', 'Business plan / proof', 'Bank statements', 'Passport size photograph'],
    h: ['Visit a bank, NBFC or microfinance institution', 'Submit the Mudra loan application with documents', 'Loan is sanctioned after verification'] },
  { t: 'PM SVANidhi (Street Vendor Loan)', o: 'Ministry of Housing & Urban Affairs', l: [['Official Website', 'https://pmsvanidhi.mohua.gov.in/', 'site']],
    s: 'Working capital loan for street vendors.',
    b: ['Collateral-free working capital loan', 'Interest subsidy and incentive for digital transactions'], e: ['Street vendors with a vending certificate / identity card'], d: ['Aadhaar card', 'Vending certificate / letter of recommendation', 'Bank account details'],
    h: ['Open the PM SVANidhi portal', 'Apply online with Aadhaar and vending details', 'Loan is processed through the lending institution'] },
  { t: 'PM Vishwakarma Yojana', o: 'Ministry of MSME / Skill Development', l: [['Official Website', 'https://pmvishwakarma.gov.in/', 'site']],
    s: 'Support for traditional artisans and craftspeople.',
    b: ['PM Vishwakarma certificate and ID card', 'Skill training with stipend', 'Toolkit incentive and collateral-free credit support'], e: ['Artisans and craftspeople engaged in the listed traditional trades'], d: ['Aadhaar card', 'Mobile number linked with Aadhaar', 'Bank account details'],
    h: ['Register on the official portal with Aadhaar and mobile number', 'Complete biometric / e-KYC at a CSC', 'Wait for verification and then training and benefits'] },
  { t: 'National Scholarship Portal (NSP)', o: 'Ministry of Education', l: [['Official Website', 'https://scholarships.gov.in/', 'site']],
    s: 'One portal for many central and state scholarships for students.',
    b: ['Apply for many scholarship schemes on one portal', 'Scholarship money is sent directly to the student bank account'], e: ['Students as per the rules of each scholarship scheme (income, marks, category)'], d: ['Aadhaar card', 'Previous marksheet', 'Income certificate', 'Bank account details', 'Institute / bonafide certificate'],
    h: ['Register on the portal and get the one-time registration ID', 'Login, choose the scheme and fill the application', 'Upload documents and submit before the last date', 'Institute and nodal officers verify the application'] },
  { t: 'e-Shram Card (Unorganised Workers)', o: 'Ministry of Labour & Employment', l: [['Official Website', 'https://eshram.gov.in/', 'site']],
    s: 'National database of unorganised workers with a Universal Account Number (UAN).',
    b: ['e-Shram card with a 12-digit UAN', 'Accident insurance cover under PMSBY for registered workers as per scheme rules', 'Access to future welfare schemes for unorganised workers'], e: ['Unorganised worker aged 16 to 59 years', 'Not a member of EPFO / ESIC / NPS'], d: ['Aadhaar card', 'Mobile number linked with Aadhaar', 'Bank account details'],
    h: ['Open the e-Shram portal and choose Register on e-Shram', 'Verify with Aadhaar-linked mobile number', 'Fill personal, occupation and bank details and submit'] },
  { t: 'MGNREGA (Rural Job Guarantee)', o: 'Ministry of Rural Development', l: [['Official Website', 'https://nrega.nic.in/', 'site']],
    s: 'Guaranteed wage employment for rural households.',
    b: ['Up to 100 days of wage employment per rural household in a financial year', 'Wages are paid to the bank / post office account'], e: ['Adult members of a rural household willing to do unskilled manual work'], d: ['Aadhaar card', 'Passport size photograph', 'Bank account details'],
    h: ['Apply for a Job Card at the Gram Panchayat', 'Submit a written / online request for work', 'Work is allotted within the time set by the scheme'] },
  { t: 'PM Fasal Bima Yojana (Crop Insurance)', o: 'Ministry of Agriculture & Farmers Welfare', l: [['Official Website', 'https://pmfby.gov.in/', 'site']],
    s: 'Crop insurance against loss from natural calamities, pests and diseases.',
    b: ['Insurance cover for notified crops against yield loss', 'Farmer pays a low fixed premium, the rest is shared by the government'], e: ['Farmers growing notified crops in notified areas'], d: ['Aadhaar card', 'Land record / sowing certificate', 'Bank account details'],
    h: ['Apply through the bank, CSC or the PMFBY portal before the cut-off date of the season', 'Pay the farmer share of the premium', 'Report crop loss within the time limit to claim'] },
  { t: 'PM Surya Ghar Muft Bijli Yojana (Rooftop Solar)', o: 'Ministry of New & Renewable Energy', l: [['Official Website', 'https://pmsuryaghar.gov.in/', 'site']],
    s: 'Subsidy for rooftop solar panels on homes.',
    b: ['Central financial assistance for rooftop solar', 'Lower electricity bills through free solar power generation'], e: ['Household with its own house and a valid electricity connection'], d: ['Electricity bill', 'Aadhaar card', 'Bank account details', 'Roof ownership proof'],
    h: ['Register on the official portal with state and electricity provider', 'Apply for rooftop solar and choose a registered vendor', 'After installation and inspection, subsidy is credited to the bank account'] },
  { t: 'PMEGP (Credit-linked Subsidy for New Enterprises)', o: 'Ministry of MSME / KVIC', l: [['Official Website', 'https://www.kviconline.gov.in/pmegpeportal/', 'site']],
    s: 'Subsidy support for starting new micro enterprises.',
    b: ['Credit-linked subsidy on the project cost for new enterprises', 'Support for manufacturing and service units'], e: ['Individuals above 18 years and eligible institutions as per the scheme rules', 'Education / project limits apply for higher project costs'], d: ['Aadhaar card', 'PAN card', 'Project report', 'Educational / training certificate', 'Bank account details'],
    h: ['Register on the PMEGP e-portal', 'Fill the online application with the project report', 'Bank and agency process the application'] },
  { t: 'Stand-Up India (Loans for SC/ST & Women Entrepreneurs)', o: 'Department of Financial Services', l: [['Official Website', 'https://www.standupmitra.in/', 'site']],
    s: 'Bank loans for first-time entrepreneurs from SC / ST and women.',
    b: ['Bank loans between ₹10 lakh and ₹1 crore for a new enterprise', 'Handholding support through the Stand-Up Mitra portal'], e: ['SC / ST and / or women entrepreneurs aged above 18', 'Greenfield (first-time) enterprise in manufacturing, services or trading'], d: ['Aadhaar card', 'PAN card', 'Caste certificate (if applicable)', 'Business plan', 'Bank account details'],
    h: ['Register on the Stand-Up Mitra portal', 'Prepare the project and apply for the loan online or at a bank', 'Loan is sanctioned by the bank after assessment'] },
  { t: 'Ration Card / National Food Security Act (NFSA)', o: 'Department of Food & Public Distribution', l: [['Official Website', 'https://nfsa.gov.in/', 'site']],
    s: 'Subsidised foodgrains for eligible households through ration cards.',
    b: ['Subsidised foodgrains for eligible households', 'One Nation One Ration Card lets you collect ration from any state'], e: ['Households identified under the NFSA by the state government'], d: ['Aadhaar card of all family members', 'Address proof', 'Income certificate (as required by the state)', 'Passport size photographs'],
    h: ['Apply on the food and civil supplies portal of your state', 'Upload documents and submit', 'Card is issued after verification'] },
  { t: 'Skill India – PMKVY Free Skill Training', o: 'Ministry of Skill Development & Entrepreneurship', l: [['Official Website', 'https://www.skillindiadigital.gov.in/', 'site']],
    s: 'Free short-term skill training with certification.',
    b: ['Free short-term training in many job roles', 'Government-recognised certificate after assessment'], e: ['Indian youth as per the rules of each course'], d: ['Aadhaar card', 'Educational certificates', 'Bank account details', 'Passport size photograph'],
    h: ['Register on the Skill India Digital Hub', 'Search a course and training centre near you', 'Enrol, complete the training and appear for assessment'] }
];
const slug = t => t.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
function seedYojana(d) {
  const have = new Set((d.items || []).map(i => i.id));
  for (const x of SEEDS) {
    const id = 'seed-' + slug(x.t); if (have.has(id)) continue;
    const links = x.l.map(([label, url, k]) => ({ label, text: label, url, kind: k, official: true, c: 1 }));
    d.items.push({ id, seed: 1, title: x.t, org: x.o, posted: '2025-01-01T00:00:00.000Z', pr: 1, updated: '2025-01-01T00:00:00.000Z', short: x.s, benefits: x.b, eligList: x.e, docs: x.d, howto: x.h, dates: [], fee: [], links,
      source: { name: 'Official Portal', url: '#' }, sources: [{ name: 'Official Portal', url: '#' }], v: SCHEMA });
  }
}

async function listPage(s) {
  const html = await fetchPage(s.page), out = [], base = new URL(s.page), skip = s.skip ? new RegExp(s.skip, 'i') : null;
  for (const m of html.matchAll(/<a\s[^>]*?href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    let url; try { url = new URL(decodeUrl(m[1]), s.page); } catch { continue; }
    const title = strip(m[2]).replace(/\s+/g, ' ').slice(0, 200);
    if (!/^https?:/i.test(url.protocol) || url.hostname !== base.hostname || title.length < (s.type ? 8 : 14) || NAV.test(title) || NAVX.test(title) || (skip && skip.test(title)) || !isArticleUrl(url.href)) continue;
    if (!out.some(o => o.link === url.href)) out.push({ title, link: url.href });
  }
  return out.slice(0, 300); // newest part of the list only; older posts must not be re-added on every run
}

async function main() {
  const t0 = Date.now(), deadline = t0 + BUDGET;
  fs.mkdirSync(OUT, { recursive: true });
  const start = new Date().toISOString(), db = Object.fromEntries(TYPES.map(t => [t, read(t)])), prevLen = Object.fromEntries(TYPES.map(t => [t, db[t].items.length]));
  seedYojana(db.yojana);
  const byUrl = new Map(), known = new Set(), byTitle = new Map(), fresh = [], merges = []; let dropped = 0;
  for (const t of TYPES) {
    db[t].items = (db[t].items || []).filter(i => { if (cleanItem(i)) return true; dropped++; return false; });
    for (const i of db[t].items) { i.sources.forEach(s => { known.add(s.url); byUrl.set(t + '|' + s.url, i); }); byTitle.set(t + '|' + norm(i.title), i); }
  }
  const add = (s, title, link, k, posted) => {
    if (!title || !link || !k || known.has(link)) return;
    known.add(link);
    const tk = k + '|' + norm(title); let old = byTitle.get(tk);
    if (!old) { const a = toks(title); old = db[k].items.find(c => !c.seed && similar(a, tokOf(c))); }
    if (old && RANK(s.name) < RANK(old.source.name)) { old.source = { name: s.name, url: link }; old.sources.unshift(old.source); delete old.pr; }
    if (old) { byUrl.set(k + '|' + link, old); merges.push({ it: old, link, src: s.name }); return; } // same exam on another website: merge its links, never a second entry
    const st0 = !s.feed ? staleTime(title) : ''; if (st0 && posted > st0) posted = st0;
    const it = { id: crypto.createHash('md5').update(link).digest('hex').slice(0, 12), title, org: title.replace(/\s*(recruitment|admit card|result|online form|notification|exam).*$/i, '').trim(), posted, updated: start, dates: [], fee: [], links: [], source: { name: s.name, url: link }, sources: [{ name: s.name, url: link }] };
    if (!s.page) it.pr = 1; // RSS publish time is real
    db[k].items.push(it); byTitle.set(tk, it); byUrl.set(k + '|' + link, it); fresh.push(it);
  };
  const runSource = async s => {
    try {
      const sk = s.name + ' ' + (s.type || 'auto') + (s.feed ? ' feed' : ' page'), n0 = fresh.length + merges.length;
      if (s.page) {
        const list = await listPage(s);
        list.forEach((a, i) => add(s, a.title, a.link, s.type || kind(a.title), new Date(Date.now() - i * 1000).toISOString()));
        if (s.type && RANK(s.name) === 0 && list.length > 20) { // same serial as Sarkari Result
          db[s.type].items.forEach(it => { delete it.sr; });
          list.forEach((a, i) => { const it = byUrl.get(s.type + '|' + a.link); if (it && it.sr === undefined) { it.sr = i; it.title = a.title; } });
        }
        stats.src[sk] = { ok: 1, new: fresh.length + merges.length - n0 }; return; }
      const xml = await fetchPage(s.feed);
      for (const it of xml.match(/<item[\s\S]*?<\/item>/gi) || []) {
        const title = ent(tag(it, 'title')), d = new Date(tag(it, 'pubDate'));
        const lk = decodeUrl(tag(it, 'link')), body = tag(it, 'content:encoded');
        if (body && body.length >= 1500 && lk) PRE.set(lk, body);
        add(s, title, lk, s.type || kind(title), isNaN(d) ? new Date().toISOString() : d.toISOString());
      }
      stats.src[sk] = { ok: 1, new: fresh.length + merges.length - n0 };
    } catch (e) { console.error('source failed', s.name, s.page || s.feed, e.code || e.message); stats.src[s.name + ' ' + (s.type || 'auto') + (s.feed ? ' feed' : ' page')] = { error: e.code || e.message }; stats.errors['source ' + (e.code || 'error')] = (stats.errors['source ' + (e.code || 'error')] || 0) + 1; }
  };
  for (const r of [0, 1, 2]) await pool(SOURCES.filter(s => RANK(s.name) === r), 3, runSource);

  // download queue, most useful first: 1) new articles  2) same exam from another site  3) articles that still miss data  4) oldest-checked recent articles
  const done = new Set(), queue = [];
  fresh.sort((a, b) => b.posted.localeCompare(a.posted));
  for (const it of fresh.slice(0, MAXNEW)) queue.push({ it, urls: [it.source.url] });
  for (const m of merges.slice(0, MAXNEW)) queue.push({ it: m.it, urls: [m.link], src: m }); // the other website fills what is still missing
  const queued = new Set(queue.map(q => q.it));
  const need = it => !it.v || it.v < SCHEMA;
  const retryOk = it => !it.ff || it.ff < 5 || Date.now() - new Date(it.fa || 0) > 864e5; // failing pages are retried daily
  const recent = Object.values(db).flatMap(d => d.items).filter(i => !i.seed && !queued.has(i) && Date.now() - new Date(i.posted) < DAYS * 864e5 && retryOk(i));
  const bySr = (a, b) => (a.sr ?? 1e9) - (b.sr ?? 1e9) || b.posted.localeCompare(a.posted);
  const a1 = recent.filter(need).sort(bySr);
  const a2 = recent.filter(i => !need(i) && Date.now() - new Date(i.chk || 0) > (Date.now() - new Date(i.posted) < 3 * 864e5 ? 36e5 : 216e5)).sort((a, b) => String(a.chk || '').localeCompare(String(b.chk || '')));
  const refresh = [...a1, ...a2].slice(0, REFRESH);
  for (const it of refresh) queue.push({ it, urls: [...it.sources].sort((a, b) => RANK(a.name) - RANK(b.name)).map(s => s.url) });

  await pool(queue, CONC, async q => {
    if (Date.now() > deadline) return;
    let ok = false;
    for (const u of q.urls) {
      if (Date.now() > deadline) break;
      try {
        let ex = PRE.has(u) ? extract(PRE.get(u), u) : null;
        if (!ex || (!ex.dates.length && !ex.links.length)) ex = extract(await fetchPage(u), u);
        mergeEx(q.it, ex, u === q.it.source.url); ok = true; stats.ok++;
      }
      catch (e) { stats.fail++; const c = e.code || e.message || 'error'; stats.errors[c] = (stats.errors[c] || 0) + 1; if (stats.sample.length < 8) stats.sample.push(c + ' ' + u); console.error('detail failed', u, c); }
    }
    if (ok) { q.it.chk = start; done.add(q.it); } else { q.it.ff = (q.it.ff || 0) + 1; q.it.fa = start; }
    if (q.src && q.it.sources.length < 6 && !q.it.sources.some(s => s.name === q.src.src)) q.it.sources.push({ name: q.src.src, url: q.src.link });
  });

  const now = new Date().toISOString(); let changed = 0;
  for (const t of TYPES) {
    const sorted = db[t].items.sort((x, y) => (x.sr ?? 1e9) - (y.sr ?? 1e9) || y.posted.localeCompare(x.posted));
    // data must never disappear: if the cleaning step alone removed more than 30% of a file something is wrong, so the old file stays untouched
    if (prevLen[t] > 20 && sorted.length < prevLen[t] * 0.7) { console.error('REFUSING to shrink', t, prevLen[t], '->', sorted.length); stats.errors['shrink-guard ' + t] = 1; continue; }
    const cut = Date.now() - PRUNE_DAYS * 864e5;
    const a = sorted.filter((i, ix) => ix < 150 || i.seed || new Date(i.posted) > cut).slice(0, KEEP);
    db[t].items = a;
    if (db[t].items.some(i => i.updated >= start) || !db[t].updated) db[t].updated = now;
    if (writeJSON(t, db[t])) changed++;
  }
  const all = Object.values(db).flatMap(d => d.items), cov = { items: all.length, opened: all.filter(i => i.v >= SCHEMA).length, withLinks: all.filter(i => i.links.length).length, withDates: all.filter(i => i.dates.length >= 2).length, withEligibility: all.filter(i => (i.eligList && i.eligList.length) || i.qualification).length };
  const meta = { checked: now, coverage: cov, sources: stats.src, blocked: stats.blocked, viaProxy: stats.via, added: fresh.length, merged: merges.length, refreshed: refresh.length, opened: stats.ok, failed: stats.fail, dropped, files: changed, seconds: Math.round((Date.now() - t0) / 1000), errors: stats.errors, sample: stats.sample };
  writeJSON('meta', meta, true);
  console.log('new items:', fresh.length, 'merged:', merges.length, 'opened:', stats.ok, 'failed:', stats.fail, 'dropped:', dropped, JSON.stringify(stats.errors));
}

// offline cleanup of the files that are already in data/ (no network)
function cleanOnly() {
  fs.mkdirSync(OUT, { recursive: true }); let links0 = 0, links1 = 0, drop = 0, n = 0;
  for (const t of TYPES) {
    const d = read(t); if (t === 'yojana') seedYojana(d); if (!d.items.length) continue;
    links0 += d.items.reduce((a, i) => a + (i.links || []).length, 0);
    d.items = (d.items || []).filter(i => { if (cleanItem(i)) return true; drop++; return false; }).sort((a, b) => b.posted.localeCompare(a.posted));
    links1 += d.items.reduce((a, i) => a + i.links.length, 0); n += d.items.length;
    d.updated = new Date().toISOString(); writeJSON(t, d, true);
  }
  console.log(`cleaned: ${n} items kept, ${drop} non-article items removed, links ${links0} -> ${links1}`);
}

if (process.argv.includes('--clean')) cleanOnly();
else if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main().catch(e => { console.error(e); process.exit(1); });
export { okLink, cleanItem, parsePosted, decodeUrl, isArticleUrl, extract, derive, staleTime };
