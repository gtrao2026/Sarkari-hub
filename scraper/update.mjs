// Node 18+ (no dependencies). RSS feeds -> structured JSON (jobs, admit, results, answer key, admission, syllabus)
import fs from 'node:fs'; import crypto from 'node:crypto';
const SOURCES = process.env.SOURCES ? JSON.parse(process.env.SOURCES) : [
  { name: 'FreeJobAlert', feed: 'https://www.freejobalert.com/feed/' },
  { name: 'Rojgar Result', feed: 'https://www.rojgarresult.com/feed/' }
];
const OUT = process.env.OUT || 'data', MAXNEW = 30, BACKFILL = 15, KEEP = 300;
const TYPES = ['jobs', 'admit', 'results', 'key', 'admission', 'syllabus'];
const FILE = { jobs: 'jobs', admit: 'admit', results: 'results', key: 'answerkey', admission: 'admission', syllabus: 'syllabus' };
const OFFICIAL = /\.(gov|nic|ac|edu)\.in|\.gov\.in|ibps\.in|\.org\.in/i;
const JUNK = /\bto pdf\b|pdf to|word to|image to|converter|compress|merge|resize|photo|signature|typing|whatsapp|telegram|join |follow|subscribe|facebook|instagram|youtube|twitter|download app|app download|privacy|contact us|about us|disclaimer|calculator|resume|biodata|\btools?\b/i;
const JUNKHOST = /(^|\.)(t\.me|wa\.me|whatsapp\.com|facebook\.com|instagram\.com|youtube\.com|youtu\.be|twitter\.com|x\.com|play\.google\.com|linkedin\.com)$/i;
const LINKS = [['apply', /apply|registration|online form/i, 'Apply Online'], ['login', /login|sign in/i, 'Candidate Login'], ['status', /status/i, 'Check Application Status'],
  ['correction', /correction|edit form|modify/i, 'Correction / Edit Form'], ['key', /answer key|response sheet/i, 'Download Answer Key'], ['cutoff', /cut ?off/i, 'Check Cut Off'],
  ['admit', /admit|hall ticket|call letter/i, 'Download Admit Card'], ['city', /\bcity\b|intimation|slip/i, 'Check Exam City / Slip'], ['result', /result|score ?card|merit/i, 'Check Result'],
  ['syllabus', /syllabus|exam pattern/i, 'Download Syllabus'], ['notice', /notif|notice|advertis|advt|brochure|bulletin|detailed/i, 'Download Notification'], ['site', /official|website|home ?page/i, 'Official Website']];
const LABEL = Object.fromEntries(LINKS.map(l => [l[0], l[2]])), ORDER = LINKS.map(l => l[0]);
const H = { headers: { 'user-agent': 'Mozilla/5.0 (compatible; SarkariHubBot/1.0)' } };
const ent = s => s.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#8211;|&ndash;|&#8212;/g, '-').replace(/&#8217;|&#8216;/g, "'").replace(/&#8377;/g, '₹').replace(/&#?\w+;/g, ' ');
const strip = h => ent(h.replace(/<(script|style|nav|footer)[\s\S]*?<\/\1>/gi, ' ').replace(/<br\s*\/?>|<\/(p|div|li|tr|h\d|td|th)>/gi, '\n').replace(/<[^>]+>/g, ' ')).replace(/[ \t]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n+/g, '\n').trim();
const tag = (x, t) => { const m = x.match(new RegExp('<' + t + '[^>]*>([\\s\\S]*?)</' + t + '>', 'i')); return m ? m[1].replace(/<!\[CDATA\[|\]\]>/g, '').trim() : ''; };
const kind = t => /admit card|hall ticket|call letter|city (intimation|slip)|exam city/i.test(t) ? 'admit'
  : /answer key|response sheet|objection/i.test(t) ? 'key' : /syllabus|exam pattern/i.test(t) ? 'syllabus'
  : /result|merit list|score ?card|cut ?off|final selection/i.test(t) ? 'results'
  : /admission|counsell?ing|scholarship|entrance|\bcuet\b/i.test(t) ? 'admission'
  : /recruitment|vacanc|online form|apply|notification|bharti|posts?\b/i.test(t) ? 'jobs' : null;
const get = async u => { const r = await fetch(u, { ...H, signal: AbortSignal.timeout(20000) }); if (!r.ok) throw new Error(r.status); return r.text(); };
const host = u => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };
const classify = ctx => { if (JUNK.test(ctx)) return null; for (const [k, re] of LINKS) if (re.test(ctx)) return k; return null; };
const A = /<a\s[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;

export function extract(html, pageUrl) {
  const kv = [], cand = [], ph = host(pageUrl), bad = new Set();
  for (const tr of html.match(/<tr[\s\S]*?<\/tr>/gi) || []) {
    const c = (tr.match(/<t[dh][\s\S]*?<\/t[dh]>/gi) || []).map(strip);
    if (c.length >= 2 && c[0].length < 70) kv.push([c[0].replace(/[:\-–]+$/, '').trim(), c.slice(1).join(' | ')]);
    if (c.length >= 2 && c[0].length < 60) for (const m of tr.matchAll(A)) { const ctx = c[0] + ' ' + strip(m[2]); if (JUNK.test(ctx)) bad.add(m[1].trim()); cand.push({ url: m[1].trim(), ctx }); }
  }
  const lines = strip(html).split('\n');
  for (const line of lines) { const m = line.match(/^([A-Za-z][A-Za-z .\/()&]{2,55}?)\s*[:–-]\s*(.{2,200})$/); if (m) kv.push([m[1].trim(), m[2].trim()]); }
  for (const m of html.matchAll(A)) cand.push({ url: m[1].trim(), ctx: strip(m[2]) });
  const links = [], seen = new Set();
  for (const c of cand) {
    const hh = host(c.url); if (!/^https?:/i.test(c.url) || hh === ph || seen.has(c.url) || bad.has(c.url) || JUNKHOST.test(hh)) continue;
    const k = classify(c.ctx.toLowerCase()); if (!k) continue; seen.add(c.url);
    links.push({ kind: k, label: LABEL[k], url: c.url, host: hh, official: OFFICIAL.test(hh) });
  }
  links.sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind) || b.official - a.official);
  const pick = (re, val) => kv.filter(([k, v]) => re.test(k) && (!val || val.test(v))).map(([k, v]) => ({ label: k, value: v.slice(0, 220) }));
  const uniq = a => { const s = new Set(); return a.filter(x => { const k = x.label.toLowerCase() + x.value; return s.has(k) ? 0 : s.add(k); }); };
  const first = re => (pick(re)[0] || {}).value || '';
  let posts = [];
  for (const tb of html.match(/<table[\s\S]*?<\/table>/gi) || []) {
    const rs = (tb.match(/<tr[\s\S]*?<\/tr>/gi) || []).map(r => (r.match(/<t[dh][\s\S]*?<\/t[dh]>/gi) || []).map(strip));
    if (rs.length > 2 && /post|name/i.test(rs[0][0] || '') && /total|vacanc|no\.? of/i.test(rs[0].join(' '))) {
      const ti = rs[0].findIndex(h => /total|vacanc|no\.? of/i.test(h));
      posts = rs.slice(1, 25).filter(r => r[0]).map(r => ({ post: r[0].slice(0, 90), total: (r[ti] || '').slice(0, 20), elig: r.filter((_, i) => i && i !== ti).join(' | ').slice(0, 200) })); break;
    }
  }
  let catvac = null;
  for (const tb of html.match(/<table[\s\S]*?<\/table>/gi) || []) {
    const rs = (tb.match(/<tr[\s\S]*?<\/tr>/gi) || []).map(r => (r.match(/<t[dh][\s\S]*?<\/t[dh]>/gi) || []).map(c => strip(c).slice(0, 40)));
    if (rs.length > 1 && /\bur\b|general/i.test(rs[0].join(' ')) && /obc/i.test(rs[0].join(' ')) && /\bsc\b/i.test(rs[0].join(' '))) { catvac = { h: rs[0], r: rs.slice(1, 12) }; break; }
  }
  const sect = (re, n) => { const i = lines.findIndex(l => l.length < 70 && re.test(l)); return i > -1 ? lines.slice(i + 1, i + 1 + n * 2).filter(l => l.length > 14).slice(0, n) : []; };
  return {
    short: (lines.find(l => l.length > 90 && /recruitment|notification|admit|result|exam/i.test(l)) || '').slice(0, 320),
    vacancies: first(/total (post|vacanc)|^vacanc|no\.? of post/i), salary: first(/pay (scale|level|matrix|band)|^pay$|salary|stipend/i), age: ((pick(/^age|age limit|maximum age|upper age/i).filter(r => !/relax/i.test(r.label)))[0] || {}).value || '',
    qualification: first(/qualification|eligib|education/i), selection: first(/selection|mode of/i),
    dates: uniq(pick(/date|begin|start|last|exam|admit|result|closing|correction|payment|schedule|answer key|city|slip|verification|interview|merit|cut ?off|objection|deadline/i, /\d/)).slice(0, 18),
    fee: uniq(pick(/fee|general|obc|\bsc\b|\bst\b|ews|female|pwd|\bph\b/i, /₹|rs\.?|\d|nil|free/i).filter(r => !/date|last|window|mode/i.test(r.label))).slice(0, 8),
    posts, catvac, relax: first(/relax/i), paymode: first(/payment mode|mode of payment|fee mode/i), howto: sect(/^how to (apply|fill)/i, 7), docs: sect(/^(documents? required|required documents?)/i, 8), pattern: sect(/^exam pattern/i, 6), instr: sect(/^(important )?instructions?/i, 6), links: links.slice(0, 14), v: 4
  };
}

const load = f => { try { return JSON.parse(fs.readFileSync(`${OUT}/${f}.json`, 'utf8')); } catch { return { updated: null, items: [] }; } };
async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const db = {}; for (const t of TYPES) db[t] = load(FILE[t]);
  const all = TYPES.flatMap(t => db[t].items.map(it => [kind(it.title) || t, it]));   // re-sort old items into the right section
  for (const t of TYPES) db[t].items = [];
  for (const [k, it] of all) { it.links = (it.links || []).filter(l => !JUNK.test(l.label || '') && !JUNKHOST.test(host(l.url))).map(l => ({ ...l, label: LABEL[l.kind] || l.label, host: l.host || host(l.url) })); db[k].items.push(it); }
  const known = new Set(all.map(([, i]) => i.id)), fresh = [];
  for (const s of SOURCES) {
    try {
      const xml = await get(s.feed);
      for (const it of xml.match(/<item[\s\S]*?<\/item>/gi) || []) {
        const title = ent(tag(it, 'title')), link = tag(it, 'link'), k = kind(title);
        const id = crypto.createHash('md5').update(link).digest('hex').slice(0, 12);
        if (!title || !link || !k || known.has(id)) continue;
        const d = new Date(tag(it, 'pubDate')); known.add(id);
        fresh.push({ id, type: k, title, link, posted: isNaN(d) ? new Date().toISOString() : d.toISOString(), src: s.name });
      }
    } catch (e) { console.error('feed failed', s.name, e.message); }
  }
  fresh.sort((a, b) => b.posted.localeCompare(a.posted));
  let n = 0;
  for (const f of fresh) {
    let ex = { dates: [], fee: [], links: [], posts: [], howto: [] };
    if (n++ < MAXNEW) { try { ex = extract(await get(f.link), f.link); } catch (e) { console.error('detail failed', f.link, e.message); } }
    db[f.type].items.push({ id: f.id, title: f.title, org: f.title.replace(/\s*(recruitment|admit card|result|online form|notification|exam|answer key|syllabus).*$/i, '').trim(), posted: f.posted, ...ex, source: { name: f.src, url: f.link } });
  }
  let b = 0;   // old items get the new details (vacancy table, how to apply, clean links) a few per run
  for (const t of TYPES) for (const it of db[t].items) if (it.v !== 4 && b++ < BACKFILL) { try { Object.assign(it, extract(await get(it.source.url), it.source.url)); } catch (e) { it.v = 4; } }
  const now = new Date().toISOString();
  for (const t of TYPES) {
    db[t].items = db[t].items.sort((a, b) => b.posted.localeCompare(a.posted)).slice(0, KEEP);
    if (fresh.length || !db[t].updated) db[t].updated = now;
    fs.writeFileSync(`${OUT}/${FILE[t]}.json`, JSON.stringify(db[t]));
  }
  fs.writeFileSync(`${OUT}/meta.json`, JSON.stringify({ checked: now, added: fresh.length }));
  console.log('new items:', fresh.length, '| backfilled:', Math.min(b, BACKFILL));
}
if (import.meta.url === `file://${process.argv[1]}`) main();
