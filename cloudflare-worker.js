// Sarkari Hub proxy: dash.cloudflare.com > Workers > sarkari-proxy > Edit code > paste this > Deploy
// Optional (makes the saved data update on time): Settings > Variables: GH_REPO = yourname/yourrepo,
// secret GH_TOKEN = GitHub fine-grained token with "Actions: Read and write" for that repo.
// Then Settings > Triggers > Cron Triggers > add  */10 * * * *
const HOSTS = /(^|\.)(sarkariresult\.com|rojgarresult\.com|freejobalert\.com|sarkariexam\.com|sarkarijobfind\.com)$/i;
export default {
  async fetch(request) {
    const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' };
    if (request.method === 'OPTIONS') return new Response(null, { headers: cors });
    let target, fresh;
    try {
      const q = new URL(request.url).searchParams;
      target = new URL(q.get('url'));
      fresh = q.has('fresh'); // Fetch button: skip the edge cache
    } catch { return new Response('bad url', { status: 400, headers: cors }); }
    if (target.protocol !== 'https:' || !HOSTS.test(target.hostname)) return new Response('not allowed', { status: 403, headers: cors });
    const r = await fetch(target, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/json', 'Accept-Language': 'en-IN,en;q=0.9,hi;q=0.8'
      },
      cf: fresh ? { cacheTtl: 0 } : { cacheEverything: true, cacheTtlByStatus: { '200-299': 240, '300-599': 0 } }
    });
    return new Response(r.body, { status: r.status, headers: { ...cors, 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
  },
  async scheduled(event, env) {
    if (!env.GH_REPO || !env.GH_TOKEN) return;
    const r = await fetch(`https://api.github.com/repos/${env.GH_REPO}/actions/workflows/update.yml/dispatches`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${env.GH_TOKEN}`, 'Accept': 'application/vnd.github+json', 'User-Agent': 'sarkari-hub-cron' },
      body: JSON.stringify({ ref: env.GH_BRANCH || 'main' })
    });
    if (!r.ok) console.log('workflow start failed', r.status, await r.text());
  }
};
