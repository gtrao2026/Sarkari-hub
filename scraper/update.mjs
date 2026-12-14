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
const REFRESH = Number(env.REFRESH) || 200;    // old articles re-opened per run
const DAYS = Number(env.DAYS) || 90;           // how long an article is re-checked
const CONC = Number(env.CONC) || 5;            // parallel downloads
const BUDGET = (Number(env.BUDGET_MIN) || 12) * 60e3; // stop starting new downloads after this many ms
const SCHEMA = 6;                              // items below this version are re-opened first
const TYPES = ['jobs', 'admit', 'results', 'answerkey', 'admission', 'syllabus'];
const UA = env.UA || 'Mozilla/5.0 (compatible; SarkariHubBot/2.0)';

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

// the table row (cells) that contains the link at position `at`; null if the link is not in a normal small row
function rowOf(html, low, at) {
  const a = low.lastIndexOf('<tr', at), b = low.lastIndexOf('</tr>', at);
  if (a < 0 || a < b) return null;
  let e = low.indexOf('</tr>', at); if (e < 0) return null;
  if (e - a > 5000) return null; // layout rows that wrap the whole page are not link rows
  const row = html.slice(a, e), rel = at - a, cells = [];
  for (const c of row.matchAll(/<t[dh]\b[^>]*>([\s\S]*?)(?=<\/t[dh]>|<t[dh]\b|$)/gi)) cells.push({ s: c.index, e: c.index + c[0].length, t: strip(c[1]) });
  const idx = cells.findIndex(c => rel >= c.s && rel < c.e);
  return idx < 0 ? null : { cells: cells.map(c => c.t), idx };
}
export function extract(html, pageUrl) {
  const kv = [];
  for (const tr of html.match(/<tr[\s\S]*?<\/tr>/gi) || []) {
    const c = (tr.match(/<t[dh][\s\S]*?<\/t[dh]>/gi) || []).map(strip);
    if (c.length < 2 || c[0].length >= 70) continue;
    let val = c.slice(1).join(' | '), lab = c[0].replace(/[:\-–]+$/, '').trim();
    if (/click here|click to|^link-?\d/i.test(val)) {          // a link row, not a fact
      const n = findNote(val); if (!n || !SD.test(n)) continue;
      val = n.replace(/^link\s*(?:will\s*be\s*)?active\s*(?:on|from|date|after)?\s*[:\-–]?\s*/i, ''); lab += ' (Link Active)';
    }
    kv.push([lab, val]);
  }
  for (const line of strip(html).split('\n')) {
    const m = line.match(/^([A-Za-z][A-Za-z .\/()&]{2,55}?)\s*[:–-]\s*(.{2,200})$/); if (m) kv.push([m[1].trim(), m[2].trim()]);
  }
  const pick = (re, val) => kv.filter(([k, v]) => re.test(k) && (!val || val.test(v))).map(([k, v]) => ({ label: k, value: v.slice(0, 220) }));
  const uniq = a => { const s = new Set(); return a.filter(x => { const k = x.label.toLowerCase() + x.value; return s.has(k) ? 0 : s.add(k); }); };
  const first = re => (pick(re)[0] || {}).value || '';

  const links = [], seen = new Set(), ph = host(pageUrl), low = html.toLowerCase();
  const skip = []; for (const r of low.matchAll(/<(nav|aside)\b[\s\S]*?<\/\1>/g)) skip.push([r.index, r.index + r[0].length]);
  const foot = low.indexOf('<footer'); if (foot > 0) skip.push([foot, low.length]);
  for (const m of html.matchAll(/<a\s[^>]*?href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    if (skip.some(r => m.index >= r[0] && m.index < r[1])) continue;
    const url = decodeUrl(m[1]), h = host(url);
    if (!/^https?:\/\//i.test(url) || !h || BADH.test(h) || /generatepress|gravatar/i.test(h)) continue;
    if (AGG.test(h) && !isPdf(url)) continue;                 // news / alert websites are never exam links
    const row = rowOf(html, low, m.index);
    if (h === ph && !row && !isPdf(url)) continue;           // same-site links only inside the post's own table rows
    const raw = strip(m[2]).slice(0, 150), text = cleanLabel(raw);
    let ctx = '', note = '';
    if (row && row.cells.length >= 2) {
      const mine = row.cells[row.idx] || '', head = row.cells[0] || '';
      ctx = row.idx > 0 ? cleanLabel(head.slice(0, 150)) : cleanLabel(mine.replace(raw, ' ').split('\n')[0].replace(/\|.*$/, ''));
      note = findNote(mine.replace(raw, ' ') + ' ' + row.cells.slice(row.idx + 1).join(' '));
    } else {
      const at = m.index, st = Math.max(0, ...['<tr', '<li', '<p', '<div', '<br', '<h2', '<h3'].map(x => low.lastIndexOf(x, at)));
      ctx = cleanLabel(strip(html.slice(st, at))).slice(-150);
      const after = strip(html.slice(at + m[0].length, at + m[0].length + 160).split(/<\/(?:tr|li|p|div)>|<br/i)[0]);
      note = findNote(after); if (!ctx) ctx = cleanLabel(after).slice(0, 150);
    }
    const bare = x => { const c = cleanLabel(x); return !c || /^(click|here|link|download|view|open|get|check|go|visit|pdf|more|read more)$/i.test(c); };
    const own = text && !bare(raw) && !LANG.test(text), rowT = ctx && !bare(ctx);
    let label;
    if (own && !(rowT && GEN.test(text) && ctx.length > text.length)) label = text;      // the link's own wording
    else if (rowT) label = LANG.test(text) && text ? ctx + ' (' + text + ')' : ctx;       // wording of the row ("Download Admit Card (CBT 1)")
    else label = text || raw;
    label = label.slice(0, 150).trim();
    const t = (label + ' ' + raw).toLowerCase();
    const k = /city|intimation|slip/.test(t) ? 'city' : /answer key|response sheet|objection/.test(t) ? 'key' : /admit|hall ticket|call letter/.test(t) ? 'admit'
      : /cut ?off/.test(t) ? 'cutoff' : /result|score|merit/.test(t) ? 'result' : /correction|edit form|modif/.test(t) ? 'correction' : /fee|payment|challan/.test(t) ? 'pay'
      : /status/.test(t) ? 'status' : /login|candidate/.test(t) ? 'login' : /apply|registration|register|online form/.test(t) ? 'apply'
      : /syllabus|pattern/.test(t) ? 'syllabus' : /notif|notice|advertis|advt|brochure|bulletin/.test(t) || isPdf(url) ? 'notice'
      : 'site'; // every other direct link is kept too, named by the source's own wording
    if (!label || JK.test(label)) continue;
    const key = url + '|' + label.toLowerCase(); if (seen.has(key)) continue;
    seen.add(key);
    const o = { label, text: raw, url, kind: k, official: OFFICIAL.test(h) && !AGG.test(h), c: 1 };
    if (note) o.note = note;
    links.push(o);
  }
  // links stay in the same order and with the same titles as on the source page
  const posts = [], TB = (html.match(/<table[\s\S]*?<\/table>/gi) || []).map(t => (t.match(/<tr[\s\S]*?<\/tr>/gi) || []).map(tr => (tr.match(/<t[dh][\s\S]*?<\/t[dh]>/gi) || []).map(c => strip(c).replace(/\s*\n\s*/g, ' ').trim())));
  let catvac = null;
  for (const t of TB) {
    const hi = t.findIndex(r => r.length > 1 && r.some(c => /post name|name of (the )?post|^post( name)?$/i.test(c)));
    if (hi < 0) continue;
    const h = t[hi], pi = h.findIndex(c => /post/i.test(c)), ti = h.findIndex(c => /total|vacanc|no\.? of/i.test(c)), ei = h.findIndex(c => /eligib|qualif/i.test(c));
    if (h.filter(c => /^(ur|gen|general|obc|ebc|ews|sc|st)\b/i.test(c)).length >= 3 && !catvac) catvac = { h, r: t.slice(hi + 1).filter(r => r.length === h.length).slice(0, 40) };
    if (ti > -1) for (const r of t.slice(hi + 1)) if (r[pi] && /\d/.test(r[ti] || '') && posts.length < 40) posts.push({ post: r[pi], total: r[ti], elig: ei > -1 ? (r[ei] || '') : '' });
  }
  return {
    vacancies: first(/total (post|vacanc)|^vacanc|no\.? of post/i), salary: first(/pay|salary|stipend/i),
    age: ((kv.filter(([k, v]) => /\bage\b/i.test(k) && !/calculat|tool|check|click|relax/i.test(k) && /\d/.test(v))[0]) || [])[1]?.slice(0, 220) || '',
    qualification: first(/qualification|eligib|education/i), selection: first(/selection|mode of/i),
    dates: uniq(kv.filter(([k, v]) => isDate(k, v)).map(([k, v]) => ({ label: k, value: v.slice(0, 220) }))).slice(0, 30),
    fee: uniq(pick(/fee|general|obc|\bsc\b|\bst\b|ews|female|pwd|\bph\b/i, /₹|rs\.?|\d|nil|free/i)).slice(0, 12),
    links: dedupeLinks(links).slice(0, 120), posts, catvac, posted: postedFrom(kv)
  };
}

/* ---------------- storage ---------------- */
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
  it.title = ent(String(it.title || '')).replace(/\s+/g, ' ').trim();
  if (!it.title || NAV.test(it.title) || NAVX.test(it.title)) return false;
  if (listingHosts.has(host(it.source.url)) && !it.pr) { // listing items carry the time we first saw them; the page shows the real post time
    const p = postedFrom((it.dates || []).map(d => [d.label, d.value])); if (p) { it.posted = p; it.pr = 1; }
  }
  return true;
}
function mergeEx(it, ex) {
  const before = JSON.stringify([it.links, it.dates, it.fee]);
  const nu = new Set((ex.links || []).map(l => l.url));
  // new titles win; links that vanished from the page are kept (they may be old but real)
  it.links = dedupeLinks([...(ex.links || []), ...(it.links || []).filter(l => !nu.has(l.url) && okLink(l))]).slice(0, 200);
  for (const k of ['dates', 'fee']) { const nl = new Set((ex[k] || []).map(r => r.label.toLowerCase())); it[k] = [...(ex[k] || []), ...(it[k] || []).filter(r => !nl.has(r.label.toLowerCase()) && (k !== 'dates' || isDate(r.label, r.value)))].slice(0, 40); }
  for (const k of ['vacancies', 'salary', 'age', 'qualification', 'selection']) it[k] = ex[k] || it[k] || '';
  if (ex.posts && ex.posts.length) it.posts = ex.posts; if (ex.catvac) it.catvac = ex.catvac;
  if (ex.posted && listingHosts.has(host(it.source.url))) { it.posted = ex.posted; it.pr = 1; }
  it.v = SCHEMA; delete it.ff; delete it.fa;
  if (JSON.stringify([it.links, it.dates, it.fee]) !== before) it.updated = new Date().toISOString();
}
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
        add(s, title, decodeUrl(tag(it, 'link')), kind(title), isNaN(d) ? new Date().toISOString() : d.toISOString());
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
      try { mergeEx(q.it, extract(await get(u), u)); ok = true; stats.ok++; }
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
  const meta = { checked: now, added: fresh.length, merged: merges.length, refreshed: refresh.length, opened: stats.ok, failed: stats.fail, dropped, files: changed, seconds: Math.round((Date.now() - t0) / 1000), errors: stats.errors, sample: stats.sample };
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
export { okLink, cleanItem, parsePosted, decodeUrl, isArticleUrl };
