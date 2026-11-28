// Tests proxies from INSIDE Iran with no server/device of ours: asks check-host.net (free public API, no key) to open a TCP
// connection from its Iranian nodes (Tehran, Shiraz, Tabriz, Esfahan, Karaj ...) and reads the result.
// It proves the IP:port is reachable from Iran (the most common block), NOT that the MTProto handshake survives DPI.
const sleep = ms => new Promise(r => setTimeout(r, ms));
const FALLBACK = ['ir1', 'ir3', 'ir4', 'ir5', 'ir6'].map(n => n + '.node.check-host.net');

// list: [{ id, host, port }]  →  { results: Map(id → { ok, of }), halted, nodes }   ok = nodes that connected, of = nodes that answered
export async function checkFromIran(list, { base = 'https://check-host.net', conc = 3, nodesPerCheck = 3, budgetMs = 90000, firstWaitMs = 4000, pollMs = 2500, log = () => {} } = {}) {
  const t0 = Date.now(), results = new Map(); let halted = '';
  const get = async path => {
    const r = await fetch(base + path, { headers: { accept: 'application/json', 'user-agent': 'proxy-hub (github actions)' }, signal: AbortSignal.timeout(15000) });
    if (r.status === 429 || r.status === 403) halted = 'HTTP ' + r.status;
    return r.json().catch(() => null);
  };
  let nodes = FALLBACK;
  try {
    const j = await get('/nodes/hosts');
    const n = Object.entries(j?.nodes || {}).filter(([h, v]) => /^ir\d/.test(h) || v?.location?.[0] === 'ir').map(([h]) => h);
    if (n.length) nodes = n;
  } catch {}
  log('iran nodes', nodes.length);
  const one = async it => {
    if (halted || Date.now() - t0 > budgetMs) return;
    const ns = [...nodes].sort(() => Math.random() - .5).slice(0, nodesPerCheck);
    const j = await get(`/check-tcp?host=${encodeURIComponent(it.host + ':' + it.port)}&` + ns.map(n => 'node=' + n).join('&'));
    if (typeof j?.error === 'string' && /limit/i.test(j.error)) halted = j.error;
    if (!j || j.ok !== 1 || !j.request_id) return;
    await sleep(firstWaitMs);
    let ok = 0, of = 0;
    for (let i = 0; i < 5; i++) {
      const v = Object.values(await get('/check-result/' + j.request_id) || {}).filter(x => Array.isArray(x) && x[0]);
      of = v.length; ok = v.filter(x => x[0].time != null && !x[0].error).length;
      if (of >= ns.length || halted || Date.now() - t0 > budgetMs + 20000) break;
      await sleep(pollMs);
    }
    if (of) results.set(it.id, { ok, of });          // nobody answered = unknown, record nothing
  };
  let i = 0;
  await Promise.all(Array.from({ length: conc }, async () => { while (i < list.length) await one(list[i++]).catch(() => {}); }));
  return { results, halted, nodes };
}
