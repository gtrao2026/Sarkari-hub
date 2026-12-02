// Node 18+ (no dependencies). Reads RSS feeds, opens each NEW article, extracts facts, writes data/*.json
import fs from 'node:fs'; import crypto from 'node:crypto';
const SOURCES = process.env.SOURCES ? JSON.parse(process.env.SOURCES) : [
  // Sarkari Result category pages (type is fixed by the page) + home page (type detected from title)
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
const OUT = process.env.OUT || 'data', MAXNEW = 80, KEEP = 300;
const OFFICIAL = /\.(gov|nic|ac|edu)\.in|\.gov\.in|ibps\.in|\.org\.in/i;
const BAD = /(^|\.)(t\.me|telegram\.(me|org)|wa\.me|whatsapp\.com|facebook\.com|fb\.com|instagram\.com|youtube\.com|youtu\.be|vimeo\.com|twitter\.com|x\.com|linkedin\.com|play\.google\.com|apps\.apple\.com|bit\.ly|tinyurl\.com|t\.co|snapchat\.com|pinterest\.com|threads\.net|wa\.link)$/i;
const AGG = /sarkariresults?\.|rojgarresult|freejobalert/i, JUNKH = /generatepress|wordpress\.(org|com)|gravatar|wp\.com|schema\.org|sarkariexam|sarkarijobfind|adda247|testbook|jagranjosh|careers360|oliveboard|byjus|unacademy|studyiq|gktoday|naukri|blogspot|jobsarkari/i;
const H = { headers: { 'user-agent': 'Mozilla/5.0 (compatible; SarkariHubBot/1.0)' } };
const ent = s => s.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#8211;|&ndash;|&#8212;/g, '-').replace(/&#8217;|&#8216;/g, "'").replace(/&#8377;/g, '₹').replace(/&#?\w+;/g, ' ');
const strip = h => ent(h.replace(/<(script|style|nav|footer)[\s\S]*?<\/\1>/gi, ' ').replace(/<br\s*\/?>|<\/(p|div|li|tr|h\d|td|th)>/gi, '\n').replace(/<[^>]+>/g, ' ')).replace(/[ \t]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n+/g, '\n').trim();
const tag = (x, t) => { const m = x.match(new RegExp('<' + t + '[^>]*>([\\s\\S]*?)</' + t + '>', 'i')); return m ? m[1].replace(/<!\[CDATA\[|\]\]>/g, '').trim() : ''; };
const kind = t => /answer key|response sheet|objection/i.test(t) ? 'answerkey'
  : /syllabus|exam pattern/i.test(t) ? 'syllabus'
  : /admit card|hall ticket|call letter|city (intimation|slip)|exam city/i.test(t) ? 'admit'
  : /result|merit list|score ?card|cut ?off/i.test(t) ? 'results'
  : /admission|counsell?ing|entrance|\bcuet\b|\bneet\b|\bjee\b/i.test(t) ? 'admission'
  : /recruitment|vacanc|online form|apply|notification|bharti|posts?\b/i.test(t) ? 'jobs' : null;
const get = async u => { const r = await fetch(u, { ...H, signal: AbortSignal.timeout(20000) }); if (!r.ok) throw new Error(r.status); return r.text(); };
const host = u => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };

const SD = /\b\d{1,2}[\/\-.]\d{1,2}[\/\-.]\d{2,4}\b|\b\d{1,2}(?:st|nd|rd|th)?[\s\-.,]*(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*[\s\-.,]+\d{1,2}(?:st|nd|rd|th)?[\s,.\-]*\d{4}\b|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*[\s,.\-]+\d{4}\b/i, DL = /date|begin|start|last|closing|deadline|exam|admit|hall ticket|result|correction|payment|schedule|release|declared|interview|verification|upload|window|opening|merit|answer key|objection/i, ND = /\b(post|posts|vacanc\w*|total|name|age|qualif\w*|salary|pay scale|eligib\w*|category|gen|general|obc|ews|sc|st|female|pwd|fee)\b/i;
const isDate = (k, v) => SD.test(v) && (DL.test(k) || !ND.test(k)) && !/calculat|\btools?\b/i.test(k);
export function extract(html, pageUrl) {
  const kv = [];
  for (const tr of html.match(/<tr[\s\S]*?<\/tr>/gi) || []) {
    const c = (tr.match(/<t[dh][\s\S]*?<\/t[dh]>/gi) || []).map(strip);
    if (c.length >= 2 && c[0].length < 70) kv.push([c[0].replace(/[:\-–]+$/, '').trim(), c.slice(1).join(' | ')]);
  }
  for (const line of strip(html).split('\n')) {
    const m = line.match(/^([A-Za-z][A-Za-z .\/()&]{2,55}?)\s*[:–-]\s*(.{2,200})$/); if (m) kv.push([m[1].trim(), m[2].trim()]);
  }
  const pick = (re, val) => kv.filter(([k, v]) => re.test(k) && (!val || val.test(v))).map(([k, v]) => ({ label: k, value: v.slice(0, 220) }));
  const uniq = a => { const s = new Set(); return a.filter(x => { const k = x.label.toLowerCase() + x.value; return s.has(k) ? 0 : s.add(k); }); };
  const first = re => (pick(re)[0] || {}).value || '';
  const links = [], seen = new Set(), ph = host(pageUrl), low = html.toLowerCase();
  const GEN = /^(click( here| below)?|here|link|download( link| here)?|view|open|visit|get|check|go|official( website| site)?|website|home( page)?|direct link|apply( here| now)?|login( here)?)$/i;
  const JK = /telegram|whatsapp|join (us|our)|follow|subscribe|youtube|channel|video|instagram|facebook|mobile app|download app|privacy|contact us|about us|disclaimer|sarkari ?result|rojgar ?result|free ?job ?alert|sarkari ?exam|job ?alert|\bapp\b|converter|resume|biodata|calculator/i;
  const clean = x => x.replace(/click here|click below|\bhere\b/ig, ' ').replace(/^[\s:|\-–—>»•*]+|[\s:|\-–—>»•*]+$/g, '').replace(/\s+/g, ' ').trim();
  for (const m of html.matchAll(/<a\s[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const url = m[1].trim(), text = strip(m[2]).slice(0, 150), h = host(url);
    const inRow = low.lastIndexOf('<tr', m.index) > low.lastIndexOf('</tr>', m.index); // same-site links kept only inside the post's own table rows
    if (!/^https?:/i.test(url) || (h === ph && !inRow) || BAD.test(h) || JUNKH.test(h)) continue;
    // the wording the source site uses: the link text, or (for "Click Here") the label in the same row / line
    const at = m.index, st = Math.max(0, ...['<tr', '<li', '<p', '<div', '<br', '<h2', '<h3'].map(x => low.lastIndexOf(x, at)));
    const before = clean(strip(html.slice(st, at))).slice(-150), after = clean(strip(html.slice(at + m[0].length, at + m[0].length + 160).split(/<\/(?:tr|li|p|div)>|<br/i)[0])).slice(0, 150);
    const label = (GEN.test(clean(text)) || !clean(text) ? (before || after || text) : text).trim().slice(0, 150);
    const t = (label + ' ' + text).toLowerCase();
    const k = /city|intimation|slip/.test(t) ? 'city' : /answer key|response sheet|objection/.test(t) ? 'key' : /admit|hall ticket|call letter/.test(t) ? 'admit'
      : /cut ?off/.test(t) ? 'cutoff' : /result|score|merit/.test(t) ? 'result' : /correction|edit|modif/.test(t) ? 'correction' : /fee|payment|challan/.test(t) ? 'pay'
      : /status/.test(t) ? 'status' : /login|candidate/.test(t) ? 'login' : /apply|registration|register|online form/.test(t) ? 'apply'
      : /syllabus|pattern/.test(t) ? 'syllabus' : /notif|notice|advertis|advt|pdf|brochure|bulletin/.test(t) ? 'notice'
      : 'site'; // every other direct link is kept too, named by the source's own wording
    if (!k || !label || JK.test(label) || (AGG.test(h) && k !== 'notice')) continue;
    const key = url + '|' + label.toLowerCase(); if (seen.has(key)) continue; // same link under a different title is kept
    seen.add(key); links.push({ label, text, url, kind: k, official: OFFICIAL.test(h) && !AGG.test(h), c: 1 });
  }
  // links stay in the same order and with the same titles as on the source page
  // post name / total post / category-wise vacancy tables go to their own sections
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
    vacancies: first(/total (post|vacanc)|^vacanc|no\.? of post/i), salary: first(/pay|salary|stipend/i), age: ((kv.filter(([k, v]) => /\bage\b/i.test(k) && !/calculat|tool|check|click|relax/i.test(k) && /\d/.test(v))[0]) || [])[1]?.slice(0, 220) || '',
    qualification: first(/qualification|eligib|education/i), selection: first(/selection|mode of/i),
    dates: uniq(kv.filter(([k, v]) => isDate(k, v)).map(([k, v]) => ({ label: k, value: v.slice(0, 220) }))).slice(0, 30),
    fee: uniq(pick(/fee|general|obc|\bsc\b|\bst\b|ews|female|pwd|\bph\b/i, /₹|rs\.?|\d|nil|free/i)).slice(0, 12),
    links: links.slice(0, 200), posts, catvac
  };
}

const TYPES = ['jobs', 'admit', 'results', 'answerkey', 'admission', 'syllabus'];
const norm = t => t.toLowerCase().replace(/[^a-z0-9]+/g, ' ').replace(/\b(out|released|declared|download|now|available)\b/g, '').replace(/\s+/g, ' ').trim();
const NAV = /^(home|contact|privacy|about|disclaimer|sitemap|dmca|terms|more|view all|click here)/i;
const load = f => { try { return JSON.parse(fs.readFileSync(`${OUT}/${f}.json`, 'utf8')); } catch { return { updated: null, items: [] }; } };
async function listPage(s) {
  const html = await get(s.page), out = [];
  for (const m of html.matchAll(/<a\s[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    let url; try { url = new URL(m[1].trim(), s.page); } catch { continue; }
    const title = strip(m[2]).slice(0, 200);
    if (!/^https?:/i.test(url.protocol) || url.hostname !== new URL(s.page).hostname || title.length < 14 || NAV.test(title) || url.pathname.length < 4) continue;
    out.push({ title, link: url.href });
  }
  return out;
}
const REFRESH = Number(process.env.REFRESH) || 150, DAYS = 90;
const uniqBy = (a, f) => { const s = new Set(); return a.filter(x => { const k = f(x); return s.has(k) ? 0 : s.add(k); }); };
// New facts win, nothing already found is lost: links and dates only ever get added upward over time.
function mergeEx(it, ex) {
  const before = JSON.stringify([it.links, it.dates, it.fee]);
  it.links = uniqBy([...(ex.links || []), ...(it.links || []).filter(l => l.c || l.kind !== 'site')], l => l.url + '|' + String(l.label || '').toLowerCase()).slice(0, 200); it.v = 5; // new labels win; old unlabeled 'site' links are dropped
  for (const k of ['dates', 'fee']) { const nl = new Set((ex[k] || []).map(r => r.label.toLowerCase())); it[k] = [...(ex[k] || []), ...(it[k] || []).filter(r => !nl.has(r.label.toLowerCase()) && (k !== 'dates' || isDate(r.label, r.value)))].slice(0, 40); }
  for (const k of ['vacancies', 'salary', 'age', 'qualification', 'selection']) it[k] = ex[k] || it[k] || '';
  if (ex.posts && ex.posts.length) it.posts = ex.posts; if (ex.catvac) it.catvac = ex.catvac;
  if (JSON.stringify([it.links, it.dates, it.fee]) !== before) it.updated = new Date().toISOString();
}
async function pool(items, n, fn) { let i = 0; await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) await fn(items[i++]); })); }
async function pull(it, url) { try { mergeEx(it, extract(await get(url), url)); } catch (e) { console.error('detail failed', url, e.message); } }
async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const start = new Date().toISOString(), db = Object.fromEntries(TYPES.map(t => [t, load(t)]));
  const known = new Set(), byTitle = new Map(), fresh = [], merges = [];
  for (const t of TYPES) for (const i of db[t].items) { i.sources = i.sources || [i.source]; i.sources.forEach(s => known.add(s.url)); byTitle.set(t + '|' + norm(i.title), i); }
  const add = (s, title, link, k, posted) => {
    if (!title || !link || !k || known.has(link)) return;
    known.add(link);
    const tk = k + '|' + norm(title), old = byTitle.get(tk);
    if (old) { merges.push({ it: old, link, src: s.name }); return; } // same exam on another website: merge its links, never a second entry
    const it = { id: crypto.createHash('md5').update(link).digest('hex').slice(0, 12), title, org: title.replace(/\s*(recruitment|admit card|result|online form|notification|exam).*$/i, '').trim(), posted, updated: start, dates: [], fee: [], links: [], source: { name: s.name, url: link }, sources: [{ name: s.name, url: link }] };
    db[k].items.push(it); byTitle.set(tk, it); fresh.push(it);
  };
  for (const s of SOURCES) {
    try {
      if (s.page) { (await listPage(s)).forEach((a, i) => add(s, a.title, a.link, s.type || kind(a.title), new Date(Date.now() - i * 1000).toISOString())); continue; }
      const xml = await get(s.feed);
      for (const it of xml.match(/<item[\s\S]*?<\/item>/gi) || []) {
        const title = ent(tag(it, 'title')), d = new Date(tag(it, 'pubDate'));
        add(s, title, tag(it, 'link'), kind(title), isNaN(d) ? new Date().toISOString() : d.toISOString());
      }
    } catch (e) { console.error('source failed', s.name, e.message); }
  }
  const done = new Set();
  fresh.sort((a, b) => b.posted.localeCompare(a.posted));
  for (const it of fresh.slice(0, MAXNEW)) { await pull(it, it.source.url); it.chk = start; done.add(it); }
  for (const m of merges.slice(0, MAXNEW)) {
    await pull(m.it, m.link); done.add(m.it);
    if (m.it.sources.length < 6 && !m.it.sources.some(s => s.name === m.src)) m.it.sources.push({ name: m.src, url: m.link });
  }
  // Re-check recent posts so links that appear later (admit card, answer key, result) are added automatically
  const recent = Object.values(db).flatMap(d => d.items).filter(i => !done.has(i) && Date.now() - new Date(i.posted) < DAYS * 864e5).sort((a, b) => (String(a.v || 0) + (a.chk || '')).localeCompare(String(b.v || 0) + (b.chk || ''))).slice(0, REFRESH);
  await pool(recent, 6, async it => { for (const s of it.sources) await pull(it, s.url); it.chk = start; });
  const now = new Date().toISOString();
  for (const t of TYPES) {
    db[t].items = db[t].items.sort((a, b) => b.posted.localeCompare(a.posted)).slice(0, KEEP);
    if (db[t].items.some(i => i.updated >= start) || !db[t].updated) db[t].updated = now;
    fs.writeFileSync(`${OUT}/${t}.json`, JSON.stringify(db[t]));
  }
  fs.writeFileSync(`${OUT}/meta.json`, JSON.stringify({ checked: now, added: fresh.length, merged: merges.length, refreshed: recent.length }));
  console.log('new items:', fresh.length, 'merged:', merges.length, 'refreshed:', recent.length);
}
if (import.meta.url === `file://${process.argv[1]}`) main();
