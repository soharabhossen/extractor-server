// GMV Extractor: অ্যাডমিনে দেওয়া ডাউনলোডার ওয়েবসাইটে লিংক পাঠিয়ে, ফলাফল পেজ থেকে ডাইরেক্ট লিংক বের করে।
// কোনো প্যাকেজ লাগে না (Node 18+). Render-এ Start command: node extractor-server.js
//
// Environment variables:
//   ALLOWED_SITES = সম্মতিপ্রাপ্ত ওয়েবসাইটের ডোমেইন, কমা দিয়ে (যেমন: example.com,other.net). না দিলে সব রিকোয়েস্ট বন্ধ থাকবে।
//   ALLOW_PRIVATE = 1 (শুধু লোকাল টেস্টের জন্য)

const http = require('http');
const { URL } = require('url');

const PORT = process.env.PORT || 3000;
const ALLOWED = (process.env.ALLOWED_SITES || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
const PLATFORM_HOSTS = ['youtube.com', 'youtu.be', 'facebook.com', 'fb.watch', 'fb.com', 'tiktok.com', 'instagram.com'];
const UA = 'Mozilla/5.0 (Linux; Android 11; TECNO POVA 2) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Mobile Safari/537.36';
const MEDIA_EXT = /\.(mp4|m4v|webm|mov|m4a|mp3|aac|ogg|jpg|jpeg|png|webp)(\?|#|$)/i;

// ---------- সহায়ক ----------
const hostOk = (host, list) => list.some(h => host === h || host.endsWith('.' + h));
const isPrivateHost = h => /^(localhost|127\.|10\.|192\.168\.|169\.254\.|0\.|172\.(1[6-9]|2\d|3[01])\.|\[?::1)/.test(h);
const unesc = s => s.replace(/\\u0026/g, '&').replace(/\\u002F/gi, '/').replace(/\\\//g, '/').replace(/&amp;/g, '&');
const strip = s => s.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
const hits = new Map();
function rateLimited(ip) {
  const now = Date.now(), arr = (hits.get(ip) || []).filter(t => now - t < 60000);
  arr.push(now); hits.set(ip, arr); return arr.length > 30;
}

async function getText(url, opts = {}) {
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 15000);
  try {
    const r = await fetch(url, { redirect: 'follow', signal: ctl.signal, ...opts, headers: { 'user-agent': UA, accept: 'text/html,application/json,*/*', ...(opts.headers || {}) } });
    const txt = (await r.text()).slice(0, 2_000_000);
    return { ok: r.ok, status: r.status, text: txt, finalUrl: r.url };
  } finally { clearTimeout(t); }
}

// ---------- HTML থেকে মিডিয়া লিংক বের করা ----------
function parseHtml(html, base) {
  const abs = u => { try { return new URL(unesc(u.trim()), base).href; } catch (e) { return null; } };
  const meta = name => {
    const m = html.match(new RegExp('<meta[^>]+(?:property|name)=["\']' + name + '["\'][^>]*content=["\']([^"\']*)["\']', 'i'))
           || html.match(new RegExp('<meta[^>]+content=["\']([^"\']*)["\'][^>]*(?:property|name)=["\']' + name + '["\']', 'i'));
    return m ? unesc(m[1]) : '';
  };
  const title = meta('og:title') || meta('twitter:title') || ((html.match(/<title[^>]*>([^<]*)/i) || [])[1] || '').trim();
  const thumbnail = abs(meta('og:image') || meta('twitter:image') || '') || '';

  const found = new Map(); // url -> label
  const add = (u, label) => {
    const a = u && abs(u); if (!a || !/^https?:/.test(a)) return;
    if (/\.(css|js|svg|ico|gif)(\?|$)/i.test(a)) return;
    if (!found.has(a) || (!found.get(a) && label)) found.set(a, label || '');
  };
  const q = s => ((s.match(/(\d{3,4})\s*p\b/i) || [])[0] || (/\b4k\b/i.test(s) ? '4K' : '') || ((s.match(/\b(hd|sd)\b/i) || [])[0] || '')).toUpperCase().replace(/\s+/g, '');

  ['og:video', 'og:video:url', 'og:video:secure_url', 'og:audio'].forEach(n => add(meta(n), ''));
  for (const m of html.matchAll(/<(?:video|source|audio)[^>]+src=["']([^"']+)["'][^>]*>/gi)) add(m[1], q(m[0]));
  for (const m of html.matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const txt = strip(m[2]), tag = m[0];
    if (MEDIA_EXT.test(m[1]) || /\bdownload\b/i.test(tag) || /download|save|mp4|mp3|hd|sd/i.test(txt)) {
      if (/^https?:|^\//.test(m[1]) && !/^#|javascript:/i.test(m[1])) add(m[1], q(txt + ' ' + m[1]));
    }
  }
  for (const m of html.matchAll(/["'](https?:(?:\\?\/){2}[^"'\s<>]+?\.(?:mp4|m4a|mp3|webm|mov)[^"'\s<>]*)["']/gi)) add(unesc(m[1]), q(m[1]));

  const formats = [...found].map(([url, label]) => {
    const ext = ((url.match(/\.(\w{2,4})(?:\?|#|$)/) || [])[1] || '').toUpperCase();
    return { quality: label || ext || 'Download', url };
  });
  const num = f => (/4K/.test(f.quality) ? 2160 : parseInt(f.quality) || (/HD/.test(f.quality) ? 720 : 0));
  formats.sort((a, b) => num(b) - num(a));
  return { title, thumbnail, formats: formats.slice(0, 12) };
}

// ---------- ওয়েবসাইটে লিংক জমা দেওয়ার চেষ্টা (GET, তারপর POST) ----------
async function extract(site, link) {
  const keys = ['url', 'link', 'q', 'u'];
  const attempts = [
    ...keys.map(k => () => getText(site + (site.includes('?') ? '&' : '?') + k + '=' + encodeURIComponent(link))),
    ...keys.map(k => () => getText(site, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: k + '=' + encodeURIComponent(link) }))
  ];
  let lastStatus = 0;
  for (const run of attempts) {
    try {
      const r = await run(); lastStatus = r.status;
      if (!r.ok) continue;
      const parsed = r.text.trim().startsWith('{') ? parseJson(r.text, r.finalUrl) : parseHtml(r.text, r.finalUrl);
      if (parsed.formats.length) return parsed;
    } catch (e) {}
  }
  const err = new Error('এই ওয়েবসাইট থেকে ডাউনলোড লিংক পাওয়া যায়নি (সাইটটি হয়তো JavaScript/ক্যাপচা/টোকেন ব্যবহার করে)। শেষ স্ট্যাটাস: ' + lastStatus);
  err.code = 422; throw err;
}
function parseJson(text, base) { // সাইট যদি সরাসরি JSON দেয়
  try {
    const found = [], seen = new Set(); let title = '', thumbnail = '';
    (function walk(o, k, par, d) {
      if (o == null || d > 8) return;
      if (typeof o === 'string') {
        if (!/^https?:/.test(o)) { if (!title && /^(title|caption|desc|description)$/i.test(k)) title = o; return; }
        if (/thumb|cover|image|poster/i.test(k)) { if (!thumbnail) thumbnail = o; return; }
        if (MEDIA_EXT.test(o) || /url|link|download|src|play|hd|sd/i.test(k)) if (!seen.has(o)) { seen.add(o); found.push({ quality: String((par && !Array.isArray(par) && (par.quality || par.resolution || par.label)) || k), url: o }); }
        return;
      }
      for (const kk in o) walk(o[kk], kk, o, d + 1);
    })(JSON.parse(text), '', null, 0);
    return { title, thumbnail, formats: found.slice(0, 12) };
  } catch (e) { return { title: '', thumbnail: '', formats: [] }; }
}

// ---------- সার্ভার ----------
const send = (res, code, obj) => {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' });
  res.end(JSON.stringify(obj));
};
http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') return send(res, 204, {});
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/') return send(res, 200, { ok: true, service: 'gmv-extractor' });
  if (u.pathname !== '/extract') return send(res, 404, { error: 'Not found' });

  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  if (rateLimited(ip)) return send(res, 429, { error: 'Too many requests' });

  let link, site;
  try { link = new URL(u.searchParams.get('url') || ''); site = new URL(u.searchParams.get('site') || ''); }
  catch (e) { return send(res, 400, { error: 'url ও site প্যারামিটার সঠিক হতে হবে' }); }

  if (!/^https?:$/.test(link.protocol) || !hostOk(link.hostname.toLowerCase(), PLATFORM_HOSTS)) return send(res, 400, { error: 'শুধু Facebook/YouTube/TikTok/Instagram লিংক চলবে' });
  if (!ALLOWED.length) return send(res, 403, { error: 'সার্ভারে ALLOWED_SITES সেট করা নেই' });
  const sh = site.hostname.toLowerCase();
  if (!/^https?:$/.test(site.protocol) || !hostOk(sh, ALLOWED) || (isPrivateHost(sh) && process.env.ALLOW_PRIVATE !== '1')) return send(res, 403, { error: 'এই ওয়েবসাইট অনুমোদিত নয়' });

  try { send(res, 200, await extract(site.href, link.href)); }
  catch (e) { send(res, e.code || 500, { error: e.message }); }
}).listen(PORT, () => console.log('GMV Extractor running on ' + PORT));
