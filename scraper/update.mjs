
// Node 18+ (no dependencies). Reads RSS feeds, opens each NEW article, extracts facts, writes data/*.json
import fs from 'node:fs'; import crypto from 'node:crypto';
const SOURCES = process.env.SOURCES ? JSON.parse(process.env.SOURCES) : [
  { name: 'FreeJobAlert', feed: 'https://www.freejobalert.com/feed/' },
  { name: 'Rojgar Result', feed: 'https://www.rojgarresult.com/feed/' }
]; // yahan aur RSS feeds jod sakte ho
const OUT = process.env.OUT || 'data', MAXNEW = 30, KEEP = 300;
const OFFICIAL = /\.(gov|nic|ac|edu)\.in|\.gov\.in|ibps\.in|\.org\.in/i;
const H = { headers: { 'user-agent': 'Mozilla/5.0 (compatible; SarkariHubBot/1.0)' } };
const ent = s => s.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#8211;|&ndash;|&#8212;/g, '-').replace(/&#8217;|&#8216;/g, "'").replace(/&#8377;/g, '₹').replace(/&#?\w+;/g, ' ');
const strip = h => ent(h.replace(/<(script|style|nav|footer)[\s\S]*?<\/\1>/gi, ' ').replace(/<br\s*\/?>|<\/(p|div|li|tr|h\d|td|th)>/gi, '\n').replace(/<[^>]+>/g, ' ')).replace(/[ \t]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n+/g, '\n').trim();
const tag = (x, t) => { const m = x.match(new RegExp('<' + t + '[^>]*>([\\s\\S]*?)</' + t + '>', 'i')); return m ? m[1].replace(/<!\[CDATA\[|\]\]>/g, '').trim() : ''; };
const kind = t => /admit card|hall ticket|call letter|city (intimation|slip)|exam city/i.test(t) ? 'admit'
  : /result|merit list|score ?card|cut ?off|answer key/i.test(t) ? 'results'
  : /recruitment|vacanc|online form|apply|notification|bharti|posts?\b/i.test(t) ? 'jobs' : null;
const get = async u => { const r = await fetch(u, { ...H, signal: AbortSignal.timeout(20000) }); if (!r.ok) throw new Error(r.status); return r.text(); };
const host = u => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };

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
    if (!/^https?:/i.test(url) || host(url) === ph || seen.has(url) || !text) continue;
    const t = text.toLowerCase();
    const k = /answer key/.test(t) ? 'key' : /admit|hall ticket|call letter|city|slip/.test(t) ? 'admit' : /result|score|merit|cut ?off/.test(t) ? 'result'
      : /apply|registration|login|online form/.test(t) ? 'apply' : /notif|notice|advertis|advt|pdf|syllabus/.test(t) ? 'notice' : /official|website|home|click here/.test(t) ? 'site' : null;
    if (!k) continue; seen.add(url); links.push({ label: text, url, kind: k, official: OFFICIAL.test(host(url)) });
  }
  links.sort((a, b) => b.official - a.official);
  return {
    vacancies: first(/total (post|vacanc)|^vacanc|no\.? of post/i), salary: first(/pay|salary|stipend/i), age: first(/age/i),
    qualification: first(/qualification|eligib|education/i), selection: first(/selection|mode of/i),
    dates: uniq(pick(/date|begin|start|last|exam|admit|result|closing|correction|payment|schedule/i, /\d/)).slice(0, 10),
    fee: uniq(pick(/fee|general|obc|\bsc\b|\bst\b|ews|female|pwd|\bph\b/i, /₹|rs\.?|\d|nil|free/i)).slice(0, 8),
    links: links.slice(0, 10)
  };
}

const load = f => { try { return JSON.parse(fs.readFileSync(`${OUT}/${f}.json`, 'utf8')); } catch { return { updated: null, items: [] }; } };
async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const db = { jobs: load('jobs'), admit: load('admit'), results: load('results') };
  const known = new Set(Object.values(db).flatMap(d => d.items.map(i => i.id)));
  const fresh = [];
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
    let ex = { dates: [], fee: [], links: [] };
    if (n++ < MAXNEW) { try { ex = extract(await get(f.link), f.link); } catch (e) { console.error('detail failed', f.link, e.message); } }
    db[f.type].items.push({ id: f.id, title: f.title, org: f.title.replace(/\s*(recruitment|admit card|result|online form|notification|exam).*$/i, '').trim(), posted: f.posted, ...ex, source: { name: f.src, url: f.link } });
  }
  const now = new Date().toISOString();
  for (const t of Object.keys(db)) {
    db[t].items = db[t].items.sort((a, b) => b.posted.localeCompare(a.posted)).slice(0, KEEP);
    if (fresh.length || !db[t].updated) db[t].updated = now;
    fs.writeFileSync(`${OUT}/${t}.json`, JSON.stringify(db[t]));
  }
  fs.writeFileSync(`${OUT}/meta.json`, JSON.stringify({ checked: now, added: fresh.length }));
  console.log('new items:', fresh.length);
}
if (import.meta.url === `file://${process.argv[1]}`) main();
