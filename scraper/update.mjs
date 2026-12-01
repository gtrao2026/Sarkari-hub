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
const BAD = /(^|\.)(t\.me|telegram\.(me|org)|wa\.me|whatsapp\.com|facebook\.com|fb\.com|instagram\.com|youtube\.com|youtu\.be|vimeo\.com|twitter\.com|x\.com|linkedin\.com|play\.google\.com|apps\.apple\.com|bit\.ly|tinyurl\.com|t\.co)$/i;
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

const DRE = /\d{1,2}[\s\/\-.]*(?:\d{1,2}|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*[\s\/\-.,]*\d{2,4}/i;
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
  const links = [], seen = new Set(), ph = host(pageUrl);
  for (const m of html.matchAll(/<a\s[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const url = m[1].trim(), text = strip(m[2]).slice(0, 70);
    if (!/^https?:/i.test(url) || host(url) === ph || BAD.test(host(url)) || seen.has(url) || !text) continue;
    const t = text.toLowerCase();
    const k = /city|intimation|slip/.test(t) ? 'city' : /answer key|response sheet|objection/.test(t) ? 'key' : /admit|hall ticket|call letter/.test(t) ? 'admit'
      : /cut ?off/.test(t) ? 'cutoff' : /result|score|merit/.test(t) ? 'result' : /correction|edit|modif/.test(t) ? 'correction' : /fee|payment|challan/.test(t) ? 'pay'
      : /status/.test(t) ? 'status' : /login|candidate/.test(t) ? 'login' : /apply|registration|register|online form/.test(t) ? 'apply'
      : /syllabus|pattern/.test(t) ? 'syllabus' : /notif|notice|advertis|advt|pdf|brochure|bulletin/.test(t) ? 'notice' : 'site'; seen.add(url); links.push({ label: text, url, kind: k, official: OFFICIAL.test(host(url)) });
  }
  links.sort((a, b) => b.official - a.official);
  return {
    vacancies: first(/total (post|vacanc)|^vacanc|no\.? of post/i), salary: first(/pay|salary|stipend/i), age: first(/age/i),
    qualification: first(/qualification|eligib|education/i), selection: first(/selection|mode of/i),
    dates: uniq(pick(/./, DRE)).slice(0, 30),
    fee: uniq(pick(/fee|general|obc|\bsc\b|\bst\b|ews|female|pwd|\bph\b/i, /₹|rs\.?|\d|nil|free/i)).slice(0, 12),
    links: links.slice(0, 40)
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
async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const db = Object.fromEntries(TYPES.map(t => [t, load(t)]));
  const known = new Set(Object.values(db).flatMap(d => d.items.map(i => i.id)));
  const titles = new Set(Object.entries(db).flatMap(([t, d]) => d.items.map(i => t + '|' + norm(i.title))));
  const fresh = [];
  const add = (s, title, link, k, posted) => {
    const id = link ? crypto.createHash('md5').update(link).digest('hex').slice(0, 12) : '', tk = k + '|' + norm(title || '');
    if (!title || !link || !k || known.has(id) || titles.has(tk)) return; // same exam is never added twice
    known.add(id); titles.add(tk); fresh.push({ id, type: k, title, link, posted, src: s.name });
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
  fresh.sort((a, b) => b.posted.localeCompare(a.posted));
  let n = 0;
  for (const f of fresh) {
    let ex = { dates: [], fee: [], links: [] };
    if (n++ < MAXNEW) { try { ex = extract(await get(f.link), f.link); } catch (e) { console.error('detail failed', f.link, e.message); } }
    db[f.type].items.push({ id: f.id, title: f.title, org: f.title.replace(/\s*(recruitment|admit card|result|online form|notification|exam).*$/i, '').trim(), posted: f.posted, updated: new Date().toISOString(), ...ex, source: { name: f.src, url: f.link } });
  }
  const now = new Date().toISOString();
  for (const t of TYPES) {
    db[t].items = db[t].items.sort((a, b) => b.posted.localeCompare(a.posted)).slice(0, KEEP);
    if (fresh.length || !db[t].updated) db[t].updated = now;
    fs.writeFileSync(`${OUT}/${t}.json`, JSON.stringify(db[t]));
  }
  fs.writeFileSync(`${OUT}/meta.json`, JSON.stringify({ checked: now, added: fresh.length }));
  console.log('new items:', fresh.length);
}
if (import.meta.url === `file://${process.argv[1]}`) main();
