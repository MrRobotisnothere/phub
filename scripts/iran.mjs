// Tests proxies from INSIDE Iran with no server/device of ours: asks check-host.net (free public API, no key) to open a TCP
// connection from its Iranian nodes and reads the result. Proves IP:port is reachable from Iran, NOT that the MTProto handshake survives DPI.
// check-host rate-limits bursts (HTTP 429 / {"error":"limit_exceeded"}), so: checks are STARTED one at a time with a gap, polling runs in
// the background, and a limit answer means "wait 20 s, then 40 s, and slow down" instead of giving up on the first one.
const sleep = ms => new Promise(r => setTimeout(r, ms));
const FALLBACK = ['ir1', 'ir3', 'ir4', 'ir5', 'ir6'].map(n => n + '.node.check-host.net');

// list: [{ id, host, port }]  →  { results: Map(id → { ok, of }), halted, nodes, diag }   ok = nodes that connected, of = nodes that answered
export async function checkFromIran(list, { base = 'https://check-host.net', nodesPerCheck = 3, budgetMs = 150000, gapMs = 8000, firstWaitMs = 5000, pollMs = 3000, polls = 6, retryMs = [20000, 40000], log = () => {} } = {}) {
  const t0 = Date.now(), results = new Map(), diag = [], miss = new Map(); let halted = '', gap = gapMs, lastStart = 0, nodes = FALLBACK;
  const call = async path => {                       // never throws
    try {
      const r = await fetch(base + path, { headers: { accept: 'application/json', 'user-agent': 'proxy-hub (github actions)' }, signal: AbortSignal.timeout(15000) });
      const txt = await r.text(); let j = null; try { j = JSON.parse(txt); } catch {}
      const limited = r.status === 429 || (typeof j?.error === 'string' && /limit/i.test(j.error));
      if ((!r.ok || j?.error) && diag.length < 4) diag.push(`${path.split('?')[0]} -> HTTP ${r.status} ${txt.slice(0, 140).replace(/\s+/g, ' ')}`);
      return { j, limited, forbidden: r.status === 403, ra: (+r.headers.get('retry-after') || 0) * 1000 };
    } catch (e) { if (diag.length < 4) diag.push(`${path.split('?')[0]} -> ${e.message}`); return { j: null }; }
  };
  const nj = (await call('/nodes/hosts')).j;
  const found = Object.entries(nj?.nodes || {}).filter(([h, v]) => /^ir\d/.test(h) || v?.location?.[0] === 'ir').map(([h]) => h);
  if (found.length) nodes = found;
  log('iran nodes', nodes.length);

  const start = async it => {                        // → { id, ns } | undefined
    const ns = nodes.filter(n => (miss.get(n) || 0) < 2).sort(() => Math.random() - .5).slice(0, nodesPerCheck);
    if (!ns.length) return;
    const path = `/check-tcp?host=${encodeURIComponent(it.host + ':' + it.port)}&` + ns.map(n => 'node=' + n).join('&');
    for (let a = 0; a <= retryMs.length; a++) {
      const w = lastStart + gap - Date.now(); if (w > 0) await sleep(w);
      lastStart = Date.now();
      const r = await call(path);
      if (r.j?.ok === 1 && r.j.request_id) return { id: r.j.request_id, ns };
      if (r.forbidden) { halted = 'HTTP 403 (check-host refused this IP)'; return; }
      if (!r.limited) return;                        // some other error: skip this proxy only
      if (a === retryMs.length || Date.now() - t0 + retryMs[a] > budgetMs) { halted = 'rate limited'; return; }
      gap = Math.min(gap * 2, 30000); log(`rate limited, waiting ${(r.ra || retryMs[a]) / 1000}s, gap now ${gap / 1000}s`);
      await sleep(r.ra || retryMs[a]);
    }
  };
  const poll = async (it, { id, ns }) => {
    await sleep(firstWaitMs);
    let ok = 0, of = 0, last = {};
    for (let i = 0; i < polls; i++) {
      const r = await call('/check-result/' + id);
      if (r.limited) { await sleep(r.ra || 10000); continue; }
      last = r.j || {};
      const v = Object.values(last).filter(x => Array.isArray(x) && x[0]);
      of = v.length; ok = v.filter(x => x[0].time != null && !x[0].error).length;
      if (of >= ns.length) break;
      await sleep(pollMs);
    }
    for (const n of ns) if (!(Array.isArray(last[n]) && last[n][0])) miss.set(n, (miss.get(n) || 0) + 1);   // node never answered: stop using it this run
    if (of) results.set(it.id, { ok, of });          // nobody answered = unknown, record nothing
  };
  const tasks = [];
  for (const it of list) {
    if (halted || Date.now() - t0 > budgetMs) break;
    const s = await start(it);
    if (s) tasks.push(poll(it, s));                  // polling continues in the background while the next check is started
  }
  await Promise.all(tasks);
  return { results, halted, nodes, diag };
}

// ---- bookkeeping: hist = { id: { q: last 6 results 'g'/'b', qt: time of last check } }, kept inside the db so failed/untested proxies are remembered ----
export const IR_RECHECK = 3 * 36e5, IR_KEEP = 24 * 36e5;
export const idOf = p => `${p.server}:${p.port}:${p.secret.slice(0, 12)}`;     // must match pid() in the worker
// who to test now: never-tested first (fastest first), then the ones checked longest ago; nobody checked < 3 h ago
export const irPlan = (alive, hist, perRun, now = Date.now()) => alive.filter(p => { const e = hist[idOf(p)]; return !e || now - e.qt > IR_RECHECK; })
  .sort((a, b) => (hist[idOf(a)]?.qt || 0) - (hist[idOf(b)]?.qt || 0) || a.ms - b.ms).slice(0, perRun).map(p => ({ id: idOf(p), host: p.server, port: p.port }));
export function irApply(hist, results, now = Date.now()) {                       // reachable = at least half of the Iranian nodes that answered connected
  for (const [id, v] of results) hist[id] = { q: ((hist[id]?.q || '') + (v.ok / v.of >= .5 ? 'g' : 'b')).slice(-6), qt: now };
  for (const id of Object.keys(hist)) if (now - hist[id].qt > IR_KEEP) delete hist[id];
  const all = Object.entries(hist); if (all.length > 2000) for (const [id] of all.sort((a, b) => a[1].qt - b[1].qt).slice(0, all.length - 2000)) delete hist[id];
}
export const irState = (p, hist, now = Date.now()) => { const e = hist[idOf(p)]; return !e || now - e.qt >= IR_KEEP ? 'pending' : e.q.endsWith('g') ? 'ok' : 'bad'; };
