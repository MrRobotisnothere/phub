import fs from 'node:fs';
import net from 'node:net';
import dns from 'node:dns/promises';
import { execFileSync } from 'node:child_process';

const channels = fs.readFileSync('channels.txt', 'utf8')
  .split('\n').map(s => s.trim().replace(/^@/, ''))
  .filter(s => s && !s.startsWith('#'));
const PAGES = 4;
const CONC = 120;
const TIMEOUT = 15000;
const rx = /(?:tg:\/\/proxy|https?:\/\/t\.me\/proxy)\?([^"'<\s]+)/g;
const found = new Map();

async function scrape(ch) {
  let before = '';
  for (let i = 0; i < PAGES; i++) {
    try {
      const r = await fetch(`https://t.me/s/${ch}${before ? '?before=' + before : ''}`, {
        headers: { 'user-agent': 'Mozilla/5.0' },
        signal: AbortSignal.timeout(TIMEOUT),
      });
      if (!r.ok) break;
      const html = await r.text();
      for (const m of html.matchAll(rx)) {
        const q = new URLSearchParams(m[1].replace(/&amp;/g, '&'));
        const server = q.get('server');
        const port = Number(q.get('port'));
        const secret = q.get('secret');
        if (server && Number.isInteger(port) && port > 0 && port < 65536 && secret) {
          found.set(`${server}:${port}:${secret}`, { server, port, secret });
        }
      }
      const ids = [...html.matchAll(/data-post="[^/]+\/(\d+)"/g)].map(x => Number(x[1]));
      if (!ids.length) break;
      before = String(Math.min(...ids));
    } catch (error) {
      console.warn(`scrape failed for ${ch}: ${error.message}`);
      break;
    }
  }
}

async function pool(items, n, fn) {
  const out = [];
  let index = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (index < items.length) {
      const item = items[index++];
      try {
        const value = await fn(item);
        if (value) out.push(value);
      } catch (error) {
        console.warn('candidate processing failed:', error.message);
      }
    }
  }));
  return out;
}

async function geo(list) {
  const ips = [...new Set(list.map(p => p.ip))];
  const map = {};
  for (let i = 0; i < ips.length; i += 100) {
    try {
      const r = await fetch('http://ip-api.com/batch?fields=status,countryCode,query', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(ips.slice(i, i + 100)),
        signal: AbortSignal.timeout(10000),
      });
      if (r.ok) {
        for (const x of await r.json()) if (x.status === 'success') map[x.query] = x.countryCode;
      }
    } catch (error) {
      console.warn('geo lookup failed:', error.message);
    }
    if (i + 100 < ips.length) await new Promise(resolve => setTimeout(resolve, 4500));
  }
  return map;
}

await pool(channels, 6, async channel => scrape(channel));
console.log('unique candidates found:', found.size);
if (!found.size) {
  console.error('No MTProxy candidates found; keeping the previous data set.');
  process.exit(1);
}

// Resolve hostnames once for country lookups; the checker itself performs the
// protocol-level MTProxy handshake against the advertised host and port.
const candidates = await pool([...found.values()], CONC, async proxy => {
  let ip = proxy.server;
  if (!net.isIP(ip)) {
    try { ip = (await dns.lookup(proxy.server)).address; }
    catch { return null; }
  }
  return { ...proxy, ip };
});

fs.mkdirSync('.tmp', { recursive: true });
fs.mkdirSync('out', { recursive: true });
fs.writeFileSync('.tmp/candidates.json', JSON.stringify(candidates));
console.log('resolved candidates:', candidates.length);

// This Python helper performs MTProxy obfuscated2 / FakeTLS negotiation and
// validates a Telegram resPQ response. A TCP connect alone is never accepted.
execFileSync('python', ['scripts/check.py', '.tmp/candidates.json', 'out/alive.json'], { stdio: 'inherit' });
const alive = JSON.parse(fs.readFileSync('out/alive.json', 'utf8'));
console.log('MTProto handshake successes:', alive.length);
if (!alive.length) {
  console.error('No proxy completed a valid MTProto handshake; keeping the previous data set.');
  process.exit(1);
}

const cc = await geo(alive);
const data = alive.map(p => ({
  s: p.server,
  p: p.port,
  k: p.secret,
  i: p.ip,
  ms: p.ping,
  c: cc[p.ip] || 'XX',
  mode: p.mode,
  dc: p.dc,
})).sort((a, b) => a.ms - b.ms);

fs.writeFileSync('out/proxies.json', JSON.stringify({
  updated: new Date().toISOString(),
  total: found.size,
  resolved: candidates.length,
  alive: data.length,
  check: 'mtproto-respq',
  proxies: data,
}));
fs.rmSync('out/alive.json', { force: true });
console.log('published dataset prepared:', data.length);
