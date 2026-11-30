// Node 18+ (no dependencies). RSS feeds (with pagination) -> structured JSON for every section.
import fs from 'node:fs'; import crypto from 'node:crypto';
const SOURCES = process.env.SOURCES ? JSON.parse(process.env.SOURCES) : [
  { name: 'FreeJobAlert', feed: 'https://www.freejobalert.com/feed/', pages: 4 },
  { name: 'Rojgar Result', feed: 'https://www.rojgarresult.com/feed/', pages: 4 },
  { name: 'Sarkari Exam', feed: 'https://www.sarkariexam.com/feed/', pages: 3 },
  { name: 'Sarkari Job Find', feed: 'https://sarkarijobfind.com/feed/', pages: 3 }
]; // aur RSS feed jodne ho to yahan { name, feed, pages } add karo
const OUT = process.env.OUT || 'data', MAXNEW = 40, BACKFILL = 25, KEEP = 500, VER = 5;
const TYPES = ['jobs', 'admit', 'results', 'key', 'admission', 'syllabus'];
const FILE = { jobs: 'jobs', admit: 'admit', results: 'results', key: 'answerkey', admission: 'admission', syllabus: 'syllabus' };
const OFFICIAL = /\.(gov|nic|ac|edu)\.in|\.gov\.in|ibps\.in|\.org\.in|\.res\.in/i;
// Never keep: tools/video/social/personal channels, shorteners, other aggregator or coaching sites
const JUNK = /\bto pdf\b|pdf to|word to|image to|converter|compress|merge|resize|typing|whatsapp|telegram|join |follow|subscribe|facebook|instagram|youtube|twitter|video|watch|channel|\bgroup\b|\bapp\b|download app|privacy|contact us|about us|disclaimer|calculator|resume|biodata|\btools?\b|sarkari ?result|rojgar ?result|free ?job ?alert|sarkari ?exam/i;
const JUNKHOST = /(^|\.)(t\.me|telegram\.(me|org)|wa\.me|whatsapp\.com|facebook\.com|fb\.com|instagram\.com|youtube\.com|youtu\.be|vimeo\.com|twitter\.com|x\.com|linkedin\.com|pinterest\.com|play\.google\.com|apps\.apple\.com|bit\.ly|tinyurl\.com|t\.co|goo\.gl|cutt\.ly|rb\.gy|shorturl\.at)$/i;
const AGG = /(sarkariresult|sarkari-result|freejobalert|rojgarresult|rojgar-result|sarkarijobfind|sarkariexam|jobsarkari|adda247|testbook|jagranjosh|careers360|oliveboard|byjus|unacademy|pw\.live|physicswallah|studyiq|gktoday|bankersadda|naukri|indeed|quora|medium|blogspot|wordpress)\./i;
const LINKS = [['apply', /apply|registration|online form/i, 'Apply Online'], ['pay', /fee payment|pay (fee|online|now)|payment link/i, 'Pay Application Fee'], ['login', /login|sign in/i, 'Candidate Login'],
  ['status', /status/i, 'Check Application Status'], ['correction', /correction|edit form|modify/i, 'Correction / Edit Form'], ['key', /answer key|response sheet|objection/i, 'Download Answer Key'],
  ['cutoff', /cut ?off/i, 'Check Cut Off'], ['admit', /admit|hall ticket|call letter/i, 'Download Admit Card'], ['city', /\bcity\b|intimation|slip/i, 'Check Exam City / Slip'],
  ['result', /result|score ?card|merit/i, 'Check Result'], ['syllabus', /syllabus|exam pattern/i, 'Download Syllabus'], ['notice', /notif|notice|advertis|advt|brochure|bulletin|detailed/i, 'Download Notification'],
  ['site', /official|website|home ?page/i, 'Official Website']];
const LABEL = Object.fromEntries(LINKS.map(l => [l[0], l[2]])), ORDER = LINKS.map(l => l[0]);
const H = { headers: { 'user-agent': 'Mozilla/5.0 (compatible; SarkariHubBot/1.0)' } };
const ent = s => s.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#8211;|&ndash;|&#8212;/g, '-').replace(/&#8217;|&#8216;/g, "'").replace(/&#8377;/g, '₹').replace(/&#?\w+;/g, ' ');
const strip = h => ent(h.replace(/<(script|style|nav|footer)[\s\S]*?<\/\1>/gi, ' ').replace(/<br\s*\/?>|<\/(p|div|li|tr|h\d|td|th)>/gi, '\n').replace(/<[^>]+>/g, ' ')).replace(/[ \t]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n+/g, '\n').trim();
const tag = (x, t) => { const m = x.match(new RegExp('<' + t + '[^>]*>([\\s\\S]*?)</' + t + '>', 'i')); return m ? m[1].replace(/<!\[CDATA\[|\]\]>/g, '').trim() : ''; };
const SKIP = /\b(top \d+|how to (crack|prepare|download)|tips?|quiz|current affairs|mock test|test series|previous year|question paper|study material|ebook|salary of|difference between)\b/i;
const kind = t => SKIP.test(t) ? null : /admit card|hall ticket|call letter|city (intimation|slip)|exam city/i.test(t) ? 'admit'
  : /answer key|response sheet|objection/i.test(t) ? 'key' : /syllabus|exam pattern/i.test(t) ? 'syllabus'
  : /result|merit list|score ?card|cut ?off|final selection/i.test(t) ? 'results'
  : /admission|counsell?ing|scholarship|entrance|\bcuet\b/i.test(t) ? 'admission'
  : /recruitment|vacanc|online form|apply|application|notification|bharti|posts?\b|\btet\b|ctet|exam|registration|notice|walk.?in|apprentice|opening|requirement|\bform\b/i.test(t) ? 'jobs' : null;
const get = async u => { const r = await fetch(u, { ...H, signal: AbortSignal.timeout(20000) }); if (!r.ok) throw new Error(r.status); return r.text(); };
const host = u => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };
const classify = ctx => { if (JUNK.test(ctx)) return null; for (const [k, re] of LINKS) if (re.test(ctx)) return k; return null; };
const tkey = t => t.toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 70);
const A = /<a\s[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, GENERIC = /^(click|here|link|download|view|open|visit|get)\b/i;

export function extract(html, pageUrl) {
  const kv = [], cand = [], ph = host(pageUrl), bad = new Set();
  for (const tr of html.match(/<tr[\s\S]*?<\/tr>/gi) || []) {
    const c = (tr.match(/<t[dh][\s\S]*?<\/t[dh]>/gi) || []).map(strip);
    if (c.length >= 2 && c[0].length < 70) kv.push([c[0].replace(/[:\-–]+$/, '').trim(), c.slice(1).join(' | ')]);
    if (c.length >= 2 && c[0].length < 60) for (const m of tr.matchAll(A)) { const t = strip(m[2]), ctx = c[0] + ' ' + t; if (JUNK.test(ctx)) bad.add(m[1].trim()); cand.push({ url: m[1].trim(), ctx, text: GENERIC.test(t) || !t ? c[0] : t }); }
  }
  const lines = strip(html).split('\n');
  for (const line of lines) { const m = line.match(/^([A-Za-z][A-Za-z .\/()&]{2,55}?)\s*[:–-]\s*(.{2,200})$/); if (m) kv.push([m[1].trim(), m[2].trim()]); }
  for (const m of html.matchAll(A)) { const t = strip(m[2]); cand.push({ url: m[1].trim(), ctx: t, text: t }); }
  const links = [], seen = new Set();
  for (const c of cand) {
    const hh = host(c.url); if (!/^https?:/i.test(c.url) || hh === ph || seen.has(c.url) || bad.has(c.url) || JUNKHOST.test(hh) || AGG.test(hh + '.') || JUNK.test(c.ctx)) continue;
    const k = classify(c.ctx.toLowerCase()); if (!k) continue; seen.add(c.url);
    links.push({ kind: k, label: LABEL[k], text: c.text.slice(0, 60), url: c.url, host: hh, official: OFFICIAL.test(hh) });
  }
  links.sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind) || b.official - a.official);
  const pick = (re, val) => kv.filter(([k, v]) => re.test(k) && (!val || val.test(v))).map(([k, v]) => ({ label: k, value: v.slice(0, 220) }));
  const uniq = a => { const s = new Set(); return a.filter(x => { const k = x.label.toLowerCase() + x.value; return s.has(k) ? 0 : s.add(k); }); };
  const first = re => (pick(re)[0] || {}).value || '';
  let posts = [], catvac = null;
  for (const tb of html.match(/<table[\s\S]*?<\/table>/gi) || []) {
    const rs = (tb.match(/<tr[\s\S]*?<\/tr>/gi) || []).map(r => (r.match(/<t[dh][\s\S]*?<\/t[dh]>/gi) || []).map(c => strip(c).slice(0, 160)));
    if (rs.length < 2) continue; const hd = rs[0], hj = hd.join(' ');
    if (!posts.length && /post|name/i.test(hd[0] || '') && /total|vacanc|no\.? of|age|qualification|eligib/i.test(hj)) {
      const ix = re => hd.findIndex(h => re.test(h)), ti = ix(/total|vacanc|no\.? of/i), mn = ix(/min(imum)?\s*age/i), mx = ix(/max(imum)?\s*age/i), ag = ix(/^age|age limit/i), used = [0, ti, mn, mx, ag];
      posts = rs.slice(1, 40).filter(r => r[0]).map(r => ({ post: r[0].slice(0, 90), total: ti > -1 ? (r[ti] || '').slice(0, 20) : '', amin: mn > -1 ? r[mn] || '' : '', amax: mx > -1 ? r[mx] || '' : '', age: ag > -1 ? r[ag] || '' : '', elig: r.filter((_, i) => !used.includes(i)).join(' | ').slice(0, 200) }));
    }
    if (!catvac && rs.length > 1 && /\bur\b|general/i.test(hj) && /obc/i.test(hj) && /\bsc\b/i.test(hj)) catvac = { h: hd.map(c => c.slice(0, 40)), r: rs.slice(1, 12).map(r => r.map(c => c.slice(0, 40))) };
  }
  const sect = (re, n) => { const i = lines.findIndex(l => l.length < 70 && re.test(l)); return i > -1 ? lines.slice(i + 1, i + 1 + n * 2).filter(l => l.length > 14).slice(0, n) : []; };
  return {
    short: (lines.find(l => l.length > 90 && /recruitment|notification|admit|result|exam/i.test(l)) || '').slice(0, 320),
    vacancies: first(/total (post|vacanc)|^vacanc|no\.? of post/i), salary: first(/pay (scale|level|matrix|band)|^pay$|salary|stipend/i),
    age: ((pick(/^age|age limit/i).filter(r => !/relax|min|max/i.test(r.label)))[0] || {}).value || '', amin: first(/min(imum)? age/i), amax: first(/max(imum)? age/i),
    qualification: first(/qualification|eligib|education/i), selection: first(/selection|mode of/i),
    dates: uniq(pick(/date|begin|start|last|exam|admit|result|closing|correction|payment|schedule|answer key|city|slip|verification|interview|merit|cut ?off|objection|deadline/i, /\d/)).slice(0, 18),
    fee: uniq(pick(/fee|general|obc|\bsc\b|\bst\b|ews|female|pwd|\bph\b/i, /₹|rs\.?|\d|nil|free/i).filter(r => !/date|last|window|mode/i.test(r.label))).slice(0, 8),
    extra: uniq(pick(/advt|advertisement|notification no|notice no|organi[sz]ation|department|job location|^location|mode of (apply|exam)|exam mode|duration|medium|language|helpline|helpdesk|e-?mail|total marks|negative|marking|nationality|domicile/i)).slice(0, 12),
    paymode: first(/payment mode|mode of payment|fee mode/i), relax: first(/relax/i),
    posts, catvac, howto: sect(/^how to (apply|fill)/i, 7), docs: sect(/^(documents? required|required documents?)/i, 8), pattern: sect(/^exam pattern/i, 6), instr: sect(/^(important )?instructions?/i, 6),
    links: links.slice(0, 24), v: VER
  };
}

const load = f => { try { return JSON.parse(fs.readFileSync(`${OUT}/${f}.json`, 'utf8')); } catch { return { updated: null, items: [] }; } };
async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const db = {}; for (const t of TYPES) db[t] = load(FILE[t]);
  const all = TYPES.flatMap(t => db[t].items.map(it => [kind(it.title) || t, it]));   // re-sort old items into the right section
  for (const t of TYPES) db[t].items = [];
  for (const [k, it] of all) { it.links = (it.links || []).filter(l => !JUNK.test(l.label + ' ' + (l.text || '')) && !JUNKHOST.test(host(l.url)) && !AGG.test(host(l.url) + '.')).map(l => ({ ...l, label: LABEL[l.kind] || l.label, host: l.host || host(l.url) })); db[k].items.push(it); }
  const known = new Set(all.map(([, i]) => i.id)), titles = new Set(all.map(([, i]) => tkey(i.title))), fresh = [];
  for (const s of SOURCES) {
    for (let p = 1; p <= (s.pages || 1); p++) {
      let xml; try { xml = await get(p === 1 ? s.feed : s.feed + (s.feed.includes('?') ? '&' : '?') + 'paged=' + p); } catch (e) { if (p === 1) console.error('feed failed', s.name, e.message); break; }
      const items = xml.match(/<item[\s\S]*?<\/item>/gi) || []; if (!items.length) break;
      for (const it of items) {
        const title = ent(tag(it, 'title')), link = tag(it, 'link'), k = kind(title);
        const id = crypto.createHash('md5').update(link).digest('hex').slice(0, 12);
        if (!title || !link || !k || known.has(id) || titles.has(tkey(title))) continue;
        const d = new Date(tag(it, 'pubDate')); known.add(id); titles.add(tkey(title));
        fresh.push({ id, type: k, title, link, posted: isNaN(d) ? new Date().toISOString() : d.toISOString(), src: s.name });
      }
    }
  }
  fresh.sort((a, b) => b.posted.localeCompare(a.posted));
  let n = 0;
  for (const f of fresh) {
    let ex = { dates: [], fee: [], links: [], posts: [], howto: [] };
    if (n++ < MAXNEW) { try { ex = extract(await get(f.link), f.link); } catch (e) { console.error('detail failed', f.link, e.message); } }
    db[f.type].items.push({ id: f.id, title: f.title, org: f.title.replace(/\s*(recruitment|admit card|result|online form|notification|exam|answer key|syllabus).*$/i, '').trim(), posted: f.posted, ...ex, source: { name: f.src, url: f.link } });
  }
  let b = 0;   // old items get the newest details (post-wise age, direct links, extras) a few per run
  for (const t of TYPES) for (const it of db[t].items) if (it.v !== VER && b++ < BACKFILL) { try { Object.assign(it, extract(await get(it.source.url), it.source.url)); } catch (e) { it.v = VER; } }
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
