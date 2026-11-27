import fs from 'node:fs'; import net from 'node:net'; import dns from 'node:dns/promises';
const channels = fs.readFileSync('channels.txt', 'utf8').split('\n').map(s => s.trim().replace(/^@/, '')).filter(s => s && !s.startsWith('#'));
const PAGES = 4, CONC = 150, TRIES = 3, TIMEOUT = 2500;
const rx = /(?:tg:\/\/proxy|https?:\/\/t\.me\/proxy)\?([^"'<\s]+)/g;
const found = new Map();

async function scrape(ch) {
  let before = '';
  for (let i = 0; i < PAGES; i++) {
    try {
      const r = await fetch(`https://t.me/s/${ch}${before ? '?before=' + before : ''}`, { headers: { 'user-agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(15000) });
      if (!r.ok) break; const h = await r.text();
      for (const m of h.matchAll(rx)) {
        const q = new URLSearchParams(m[1].replace(/&amp;/g, '&'));
        const server = q.get('server'), port = +q.get('port'), secret = q.get('secret');
        if (server && port > 0 && port < 65536 && secret) found.set(`${server}:${port}`, { server, port, secret });
      }
      const ids = [...h.matchAll(/data-post="[^/]+\/(\d+)"/g)].map(x => +x[1]);
      if (!ids.length) break; before = Math.min(...ids);
    } catch { break; }
  }
}

const tcp = (host, port) => new Promise(res => {
  const t = performance.now(), s = net.connect({ host, port, timeout: TIMEOUT });
  s.once('connect', () => { const ms = Math.round(performance.now() - t); s.destroy(); res(ms); });
  s.once('timeout', () => { s.destroy(); res(null); }); s.once('error', () => res(null));
});

async function test(p) {
  let ip = p.server;
  if (!net.isIP(ip)) { try { ip = (await dns.lookup(p.server)).address; } catch { return; } }
  const ok = []; for (let i = 0; i < TRIES; i++) { const ms = await tcp(ip, p.port); if (ms != null) ok.push(ms); }
  if (ok.length < 2) return;                       // حداقل ۲ از ۳ تلاش باید وصل بشه
  ok.sort((a, b) => a - b); return { ...p, ip, ping: ok[ok.length >> 1] };
}

async function pool(items, n, fn) {
  const out = []; let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const v = await fn(items[i++]); if (v) out.push(v); } }));
  return out;
}

async function geo(list) {                          // ip-api batch: ۱۰۰ تایی، با فاصله تا به لیمیت نخوره
  const ips = [...new Set(list.map(p => p.ip))], map = {};
  for (let i = 0; i < ips.length; i += 100) {
    try {
      const r = await fetch('http://ip-api.com/batch?fields=status,countryCode,query', { method: 'POST', body: JSON.stringify(ips.slice(i, i + 100)) });
      for (const x of await r.json()) if (x.status === 'success') map[x.query] = x.countryCode;
    } catch {}
    if (i + 100 < ips.length) await new Promise(r => setTimeout(r, 4500));
  }
  return map;
}

await pool(channels, 6, async c => { await scrape(c); });
console.log('found', found.size);
const alive = await pool([...found.values()], CONC, test);
const cc = await geo(alive);
const data = alive.map(p => ({ s: p.server, p: p.port, k: p.secret, i: p.ip, ms: p.ping, c: cc[p.ip] || 'XX' })).sort((a, b) => a.ms - b.ms);
console.log('alive', data.length);
if (!data.length) { console.error('no live proxies; keeping old data'); process.exit(1); }
fs.mkdirSync('out', { recursive: true });
fs.writeFileSync('out/proxies.json', JSON.stringify({ updated: new Date().toISOString(), total: found.size, alive: data.length, proxies: data }));
