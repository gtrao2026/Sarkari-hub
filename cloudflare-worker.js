// Free private proxy: dash.cloudflare.com > Workers > Create > paste this > Deploy
const HOSTS = /(^|\.)(sarkariresult\.com|rojgarresult\.com|freejobalert\.com|sarkariexam\.com|sarkarijobfind\.com)$/i;
export default {
  async fetch(request) {
    const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' };
    if (request.method === 'OPTIONS') return new Response(null, { headers: cors });
    let target;
    try { target = new URL(new URL(request.url).searchParams.get('url')); } catch { return new Response('bad url', { status: 400, headers: cors }); }
    if (target.protocol !== 'https:' || !HOSTS.test(target.hostname)) return new Response('not allowed', { status: 403, headers: cors });
    const r = await fetch(target, { headers: { 'User-Agent': 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36', 'Accept': 'text/html,application/xhtml+xml', 'Accept-Language': 'en-IN,en;q=0.9,hi;q=0.8' }, cf: { cacheTtl: 300, cacheEverything: true } });
    return new Response(r.body, { status: r.status, headers: { ...cors, 'Content-Type': 'text/html; charset=utf-8' } });
  }
};
