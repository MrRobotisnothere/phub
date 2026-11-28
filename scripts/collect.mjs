import fs from 'node:fs'; import net from 'node:net'; import dns from 'node:dns/promises';
import { parseSecret, checkProxy } from '../worker/src/mtproto.mjs';
import { checkFromIran, idOf, irPlan, irApply, irState } from './iran.mjs';

const WORKER = (process.env.WORKER_URL || '').replace(/\/+$/, ''), KEY = process.env.INGEST_KEY || '';
const PAGES = 4, CONC = 200, TRIES = 2, TIMEOUT = 7000, KEEP = 1500, GEO_BATCHES = 10;
const T0 = Date.now();
const log = (...a) => console.log(`[${((Date.now() - T0) / 1000).toFixed(0)}s]`, ...a);
const hub = (path, init = {}) => fetch(WORKER + path, { ...init, headers: { 'x-hub-key': KEY, 'content-type': 'application/json' }, signal: AbortSignal.timeout(30000) });

// ---------- config (extra / removed channels from the bot's admin panel + geo cache) ----------
let cfg = { add: [], del: [], geo: {} };
if (WORKER && KEY) {
  try { const r = await hub('/internal/config'); if (r.ok) cfg = { ...cfg, ...(await r.json()) }; else log('config HTTP', r.status); }
  catch (e) { log('config unavailable:', e.message); }
}
const fromFile = fs.readFileSync('channels.txt', 'utf8').split('\n').map(s => s.trim().replace(/^@/, '')).filter(s => s && !s.startsWith('#'));
const del = new Set(cfg.del.map(s => s.toLowerCase()));
const channels = [...new Set([...fromFile, ...cfg.add])].filter(c => !del.has(c.toLowerCase()));
log('channels', channels.length);

// ---------- scrape ----------
// Matches proxy links wherever they are: visible text, hidden behind a word (<a href>), inline buttons.
const rx = /(?:tg:\/\/proxy|https?:\/\/(?:t|telegram)\.(?:me|dog)\/proxy)\/?\?([^"'<>\s]+)/gi;
const decode = h => h.replace(/&amp;/g, '&').replace(/&#0*38;|&#x0*26;/gi, '&').replace(/&#0*61;|&#x0*3d;/gi, '=').replace(/&quot;/g, '"');
const found = new Map(), perChan = new Map(), diag = new Map();
async function scrape(ch) {
  const mine = new Set(); perChan.set(ch, mine);
  let before = '', raw = 0, why = '';
  for (let i = 0; i < PAGES; i++) {
    try {
      const r = await fetch(`https://t.me/s/${ch}${before ? '?before=' + before : ''}`, { headers: { 'user-agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(15000) });
      if (!r.ok) { why = why || 'http' + r.status; break; }
      const h = await r.text();
      if (!h.includes('tgme_widget_message')) { why = why || 'nopreview'; break; }   // channel missing or web preview disabled
      for (const m of decode(h).matchAll(rx)) {
        raw++;
        const q = new URLSearchParams(m[1]);
        const server = (q.get('server') || '').trim().toLowerCase(), port = +q.get('port'), secret = (q.get('secret') || '').trim();
        if (!server || !(port > 0 && port < 65536) || !parseSecret(secret)) continue;
        const id = `${server}:${port}:${secret}`; mine.add(id);
        if (!found.has(id)) found.set(id, { server, port, secret });
      }
      const ids = [...h.matchAll(/data-post="[^/]+\/(\d+)"/g)].map(x => +x[1]);
      if (!ids.length) break; before = Math.min(...ids);
    } catch (e) { why = why || 'neterr'; break; }
  }
  if (!why && !raw) why = 'nolinks';           // reachable, posts visible, but no proxy links in them
  diag.set(ch, why);
}

// ---------- real MTProto handshake ----------
const open = (host, port) => new Promise((res, rej) => {
  const s = net.connect({ host, port }); s.setNoDelay(true);
  const q = []; let waiter = null, ended = false, err = null, up = false;
  const wake = () => { if (waiter) { const w = waiter; waiter = null; w(); } };
  s.on('data', d => { q.push(new Uint8Array(d)); wake(); });
  s.on('close', () => { ended = true; wake(); });
  s.on('error', e => { err = e; ended = true; if (!up) rej(e); wake(); });
  s.once('connect', () => { up = true; res({
    write: b => new Promise((r, j) => s.write(b, e => e ? j(e) : r())),
    read: async () => { while (!q.length && !ended) await new Promise(r => waiter = r); if (q.length) return q.shift(); if (err) throw err; return null; },
    close: () => s.destroy() }); });
});
const isPublic = ip => !/^(0\.|10\.|127\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|192\.0\.0\.|198\.1[89]\.|22[4-9]\.|2[3-5]\d\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(ip);

async function test(p) {
  let ip = p.server;
  if (net.isIPv6(ip)) return;
  if (!net.isIPv4(ip)) { try { ip = (await dns.lookup(p.server, { family: 4 })).address; } catch { return; } }
  if (!isPublic(ip) && !process.env.ALLOW_PRIVATE) return;   // ALLOW_PRIVATE is for local tests only
  const sec = parseSecret(p.secret); let best = null;
  for (let i = 0; i < TRIES; i++) {
    const r = await checkProxy({ open, host: ip, port: p.port, secret: sec, timeoutMs: TIMEOUT, attempt: i });
    if (r.ok && (best == null || r.ms < best)) best = r.ms;
  }
  if (best == null) return;
  return { ...p, ip, ms: best, t: sec.kind === 'ee' ? 'e' : sec.kind === 'dd' ? 'd' : 'p' };
}
async function pool(items, n, fn) {
  const out = []; let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const v = await fn(items[i++]).catch(() => null); if (v) out.push(v); } }));
  return out;
}

// ---------- geo (only for IPs we haven't seen; ip-api batch is limited to ~15 req/min) ----------
async function geo(list) {
  const map = { ...cfg.geo }, todo = [...new Set(list.map(p => p.ip))].filter(ip => !map[ip]);
  log('geo lookups needed', todo.length);
  for (let i = 0, b = 0; i < todo.length && b < GEO_BATCHES; i += 100, b++) {
    try {
      const r = await fetch('http://ip-api.com/batch?fields=status,countryCode,query', { method: 'POST', body: JSON.stringify(todo.slice(i, i + 100)), signal: AbortSignal.timeout(15000) });
      for (const x of await r.json()) if (x.status === 'success') map[x.query] = x.countryCode;
    } catch {}
    if (i + 100 < todo.length) await new Promise(r => setTimeout(r, 4500));
  }
  return map;
}

// ---------- run ----------
async function fail(reason) {
  console.error('FAIL:', reason);
  if (WORKER && KEY) await hub('/internal/fail', { method: 'POST', body: JSON.stringify({ reason }) }).catch(() => {});
  process.exit(0);   // old data stays; don't spam red runs
}
await pool(channels, 6, async c => { await scrape(c); return null; });
log('found', found.size);
if (!found.size) await fail('هیچ پروکسی‌ای از چنل‌ها پیدا نشد (چنل‌ها یا دسترسی t.me رو چک کن)');
const alive = await pool([...found.values()], CONC, test);
log('alive', alive.length);
if (!alive.length) await fail(`از ${found.size} پروکسی پیدا شده هیچ‌کدوم هندشیک MTProto رو رد نکرد`);
// ---------- STRICT FILTER: only proxies that connect from INSIDE Iran (check-host.net Iranian nodes) are published, the rest are dropped ----------
// Each run tests IR_PER_RUN proxies (never-tested first, then the stalest; re-checked every 3 h). Results live in db.hist, so progress carries over between runs.
// IR_STRICT=0 (or IR_PER_RUN=0) = publish everything except proxies that FAILED from Iran, untested ones included.
const IR_PER_RUN = +(process.env.IR_PER_RUN ?? 30), STRICT = IR_PER_RUN > 0 && process.env.IR_STRICT !== '0', hist = cfg.iq || {};
let irSent = 0;
if (IR_PER_RUN > 0) {
  const todo = irPlan(alive, hist, IR_PER_RUN); irSent = todo.length;
  const r = await checkFromIran(todo, { log, gapMs: +(process.env.IR_GAP_MS ?? 6000), budgetMs: +(process.env.IR_BUDGET_MS ?? 240000) }).catch(e => ({ results: new Map(), halted: e.message }));
  irApply(hist, r.results);
  for (const d of r.diag || []) log('  check-host:', d);
  log('iran-check: sent', todo.length, 'answered', r.results.size, 'reachable', [...r.results.values()].filter(v => v.ok / v.of >= .5).length, r.halted ? `(stopped: ${r.halted})` : '');
} else irApply(hist, new Map());
const st = alive.map(p => [p, irState(p, hist)]), cnt = k => st.filter(x => x[1] === k).length;
const keep = st.filter(([, k]) => STRICT ? k === 'ok' : k !== 'bad').map(x => x[0]);
const irStat = { verified: cnt('ok'), failed: cnt('bad'), pending: cnt('pending'), sent: irSent, strict: STRICT };
log('from Iran: verified', irStat.verified, '| failed', irStat.failed, '| not tested yet', irStat.pending, '| published', keep.length);
const irKeep = p => { const e = hist[idOf(p)]; return e ? { q: e.q, qt: e.qt } : {}; };
const cc = await geo(keep);
const proxies = keep.map(p => ({ s: p.server, p: p.port, k: p.secret, i: p.ip, ms: p.ms, c: cc[p.ip] || 'XX', t: p.t, ...irKeep(p) })).sort((a, b) => a.ms - b.ms).slice(0, KEEP);
const aliveKeys = new Set(keep.map(p => `${p.server}:${p.port}:${p.secret}`));
const chStats = channels.map(n => ({ n, f: perChan.get(n)?.size || 0, a: [...(perChan.get(n) || [])].filter(k => aliveKeys.has(k)).length, w: diag.get(n) || '' }));
const db = { updated: new Date().toISOString(), took: Math.round((Date.now() - T0) / 1000), total: found.size, alive: proxies.length, cand: alive.length, iran: irStat, hist, channels: chStats, proxies };
fs.mkdirSync('out', { recursive: true }); fs.writeFileSync('out/proxies.json', JSON.stringify(db));
if (WORKER && KEY) {
  const r = await hub('/internal/ingest', { method: 'POST', body: JSON.stringify(db) }).catch(e => ({ ok: false, status: e.message }));
  log('ingest', r.ok ? 'ok' : 'FAILED ' + r.status);
  if (!r.ok) process.exit(1);
} else log('WORKER_URL / INGEST_KEY not set: wrote out/proxies.json only');
