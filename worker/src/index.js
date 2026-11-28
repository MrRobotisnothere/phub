import { connect } from 'cloudflare:sockets';
import PAGE from './page.html';
import { checkProxy } from './mtproto.mjs';

const flag = c => c && c !== 'XX' ? String.fromCodePoint(...[...c].map(x => 127397 + x.charCodeAt(0))) : '🌐';
const DN = new Intl.DisplayNames(['en'], { type: 'region' });
const cname = c => { try { return c === 'XX' ? 'Unknown' : DN.of(c); } catch { return c; } };
const J = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const link = p => `https://t.me/proxy?server=${encodeURIComponent(p.s)}&port=${p.p}&secret=${encodeURIComponent(p.k)}`;
const CC = /^(all|[A-Z]{2})$/, CNT = [5, 10, 20];
const H = s => String(s).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const same = (a, b) => { a = String(a || ''); b = String(b || ''); if (!b || a.length !== b.length) return false; let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i); return r === 0; };
const ago = t => { const m = Math.round((Date.now() - Date.parse(t)) / 6e4); return m < 1 ? 'همین الان' : m + ' دقیقه پیش'; };
const isAdmin = (env, id) => String(env.ADMIN_IDS || '').split(/[\s,]+/).filter(Boolean).includes(String(id));

// ---------- storage (KV binding HUB) ----------
// KV free plan allows ~1000 writes/day: we only write on ingest (every 5 min), admin actions.
const kvj = async (env, k) => { try { return await env.HUB.get(k, 'json'); } catch { return null; } };
let MEM = { t: 0, db: null };
async function load(env, fresh) {
  if (!fresh && MEM.db && Date.now() - MEM.t < 30e3) return MEM.db;
  const db = await env.HUB.get('db', { type: 'json', cacheTtl: 60 });
  if (db) MEM = { t: Date.now(), db };
  return db;
}
const getCfg = async env => ({ add: [], del: [], ...(await kvj(env, 'cfg') || {}) });

const countries = db => {
  const m = {}; for (const p of db.proxies) m[p.c] = (m[p.c] || 0) + 1;
  return Object.entries(m).sort((a, b) => b[1] - a[1]).map(([c, k]) => ({ c, k, name: cname(c), flag: flag(c) }));
};
function pick(db, cc, n) {                        // از ۳n تای سریع‌ترین، رندوم میچینه؛ بعد گروه‌بندی کشور + پینگ
  const l = (cc === 'all' ? db.proxies : db.proxies.filter(p => p.c === cc)).slice(0, n * 3);
  for (let i = l.length - 1; i > 0; i--) { const j = Math.random() * (i + 1) | 0; [l[i], l[j]] = [l[j], l[i]]; }
  return l.slice(0, n).sort((a, b) => a.c < b.c ? -1 : a.c > b.c ? 1 : a.ms - b.ms);
}

// ---------- signed test tokens: /api/test never needs to load the whole DB ----------
async function sign(env, s) {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.WEBHOOK_SECRET || 'x'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(s)));
  return btoa(String.fromCharCode(...sig.slice(0, 12))).replace(/\+/g, '-').replace(/\//g, '_');
}
const sigOf = (env, p) => sign(env, `${p.s}|${p.p}|${p.k}`);

// ---------- real MTProto handshake from the Cloudflare edge ----------
const open = async (hostname, port) => {
  const s = connect({ hostname, port }); await s.opened;
  const w = s.writable.getWriter(), r = s.readable.getReader();
  return { write: b => w.write(b), read: async () => { const { value, done } = await r.read(); return done ? null : value; }, close: () => { try { s.close().catch(() => {}); } catch {} } };
};
async function liveTest(h, p, k) {
  for (let i = 0; i < 2; i++) {
    const r = await checkProxy({ open, host: h, port: p, secret: k, timeoutMs: 4500, attempt: i });
    if (r.ok) return r.ms;
    if (r.err === 'secret' || r.err === 'connect' || /^connect|ECONN|refused/i.test(r.err)) break;
  }
  return null;
}

// ---------- GitHub Actions trigger ----------
async function dispatch(env) {
  if (!env.GH_TOKEN) return { ok: false, why: 'GH_TOKEN تنظیم نشده' };
  const r = await fetch(`https://api.github.com/repos/${env.GH_REPO}/actions/workflows/${env.GH_WORKFLOW || 'collect.yml'}/dispatches`, {
    method: 'POST', headers: { authorization: `Bearer ${env.GH_TOKEN}`, accept: 'application/vnd.github+json', 'user-agent': 'proxy-hub', 'x-github-api-version': '2022-11-28', 'content-type': 'application/json' },
    body: JSON.stringify({ ref: env.GH_REF || 'main' }) });
  return r.status === 204 ? { ok: true } : { ok: false, why: `GitHub ${r.status}: ${(await r.text()).slice(0, 160)}` };
}
// run record exists only for manual/auto-first runs, so the bot can report back when it finishes
async function runNow(env, watcher) {
  const run = await kvj(env, 'run');
  if (run && Date.now() - run.at < 10 * 6e4) {
    if (watcher && !run.w.some(x => x.c === watcher.c && x.m === watcher.m)) { run.w.push(watcher); await env.HUB.put('run', JSON.stringify(run), { expirationTtl: 900 }); }
    return { state: 'already', since: run.at };
  }
  const d = await dispatch(env);
  if (!d.ok) return { state: 'err', why: d.why };
  await env.HUB.put('run', JSON.stringify({ at: Date.now(), w: watcher ? [watcher] : [] }), { expirationTtl: 900 });
  return { state: 'started' };
}

// ---------- bot ----------
const ADD_PROMPT = '➕ آیدی چنل عمومی رو ریپلای کن';
const back = [[{ text: '◀️ پنل', callback_data: 'ad:home' }]];
const menu = admin => ({
  text: '🛰 <b>Proxy Hub</b>\nچندتا پروکسی تست‌شده می‌خوای؟',
  reply_markup: { inline_keyboard: [CNT.map(n => ({ text: String(n), callback_data: 'c:' + n })), ...(admin ? [[{ text: '🛠 پنل ادمین', callback_data: 'ad:home' }, { text: '🔄 دریافت همین الان', callback_data: 'ad:run' }]] : [])] }
});

async function panel(env) {
  const [db, run, paused] = await Promise.all([load(env, true).catch(() => null), kvj(env, 'run'), env.HUB.get('paused')]);
  const running = run && Date.now() - run.at < 10 * 6e4;
  const next = 5 - new Date().getUTCMinutes() % 5;
  const t = ['🛠 <b>پنل ادمین</b>', '',
    db ? `📦 سالم: <b>${db.alive}</b> از ${db.total} پیدا شده` : '📦 هنوز داده‌ای جمع نشده',
    db ? `🕒 آخرین جمع‌آوری: ${ago(db.updated)}${db.took ? ` (${db.took} ثانیه طول کشید)` : ''}` : '',
    `⏱ خودکار: ${paused ? '⏸ متوقف' : '✅ هر ۵ دقیقه' + ` (بعدی تا ~${next} دقیقه)`}`,
    `⚙️ اجرا: ${running ? `⏳ در حال انجام (${Math.max(0, Math.round((Date.now() - run.at) / 6e4))} دقیقه پیش شروع شد)` : 'آماده'}`].filter(x => x !== '').join('\n');
  return { text: t, reply_markup: { inline_keyboard: [
    [{ text: '🔄 دریافت پروکسی همین الان', callback_data: 'ad:run' }],
    [{ text: '📡 چنل‌ها', callback_data: 'ad:ch' }, { text: paused ? '▶️ روشن‌کردن خودکار' : '⏸ توقف خودکار', callback_data: 'ad:pause' }],
    [{ text: '🔁 تازه‌سازی', callback_data: 'ad:home' }, { text: '◀️ منوی اصلی', callback_data: 's' }]] } };
}
async function channelsView(env) {
  const [db, cfg] = await Promise.all([load(env, true).catch(() => null), getCfg(env)]);
  const del = new Set(cfg.del.map(x => x.toLowerCase())), st = new Map((db?.channels || []).map(c => [c.n.toLowerCase(), c]));
  const names = [...new Set([...(db?.channels || []).map(c => c.n), ...cfg.add])].filter(n => !del.has(n.toLowerCase()));
  const kb = names.slice(0, 40).map(n => { const s = st.get(n.toLowerCase()); return [{ text: `🗑 ${n}${s ? ` (${s.a}/${s.f})` : ' (جدید)'}`, callback_data: 'ad:rm:' + n }]; });
  kb.push([{ text: '➕ افزودن چنل', callback_data: 'ad:add' }]);
  if (cfg.del.length) kb.push([{ text: `♻️ حذف‌شده‌ها (${cfg.del.length})`, callback_data: 'ad:rs' }]);
  kb.push(...back);
  return { text: `📡 <b>چنل‌ها</b> (${names.length})\nعدد کنار هر چنل: سالم/پیداشده در آخرین جمع‌آوری.\nبا زدن روی هر چنل حذف میشه؛ تغییرات از اجرای بعدی اعمال میشه.`, reply_markup: { inline_keyboard: kb } };
}
async function restoreView(env) {
  const cfg = await getCfg(env);
  const kb = cfg.del.slice(0, 40).map(n => [{ text: `♻️ ${n}`, callback_data: 'ad:un:' + n }]); kb.push([{ text: '◀️ چنل‌ها', callback_data: 'ad:ch' }]);
  return { text: '♻️ <b>چنل‌های حذف‌شده</b>\nبرای برگردوندن بزن.', reply_markup: { inline_keyboard: kb } };
}
const normChan = s => { const m = String(s || '').trim().match(/^(?:https?:\/\/)?(?:t\.me\/(?:s\/)?|@)?([A-Za-z][A-Za-z0-9_]{3,31})\/?$/); return m ? m[1] : null; };

async function bot(env, u, ctx) {
  const api = (m, b) => fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${m}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ parse_mode: 'HTML', ...b }) });
  const cb = u.callback_query, msg = cb ? cb.message : u.message; if (!msg) return;
  const chat = msg.chat.id, from = (cb || msg).from, admin = !!from && isAdmin(env, from.id) && msg.chat.type === 'private';
  const send = o => api('sendMessage', { chat_id: chat, ...o });

  if (!cb) {
    const text = msg.text || '';
    if (/^\/id(@\w+)?(\s|$)/i.test(text)) return send({ text: `🆔 <code>${from.id}</code>` });
    if (admin && /^\/admin(@\w+)?(\s|$)/i.test(text)) return send(await panel(env));
    if (admin && (msg.reply_to_message?.text || '').startsWith(ADD_PROMPT)) {
      const ch = normChan(text);
      if (!ch) return send({ text: '❌ آیدی نامعتبره. مثل <code>@name</code> یا <code>t.me/name</code> بفرست.', reply_markup: { inline_keyboard: back } });
      const cfg = await getCfg(env); cfg.del = cfg.del.filter(x => x.toLowerCase() !== ch.toLowerCase());
      if (!cfg.add.some(x => x.toLowerCase() === ch.toLowerCase())) cfg.add.push(ch);
      await env.HUB.put('cfg', JSON.stringify(cfg));
      return send({ text: `✅ <code>${H(ch)}</code> اضافه شد. از اجرای بعدی استفاده میشه.`, reply_markup: { inline_keyboard: [[{ text: '🔄 همین الان اجرا کن', callback_data: 'ad:run' }], [{ text: '📡 چنل‌ها', callback_data: 'ad:ch' }]] } });
    }
    if (/^\/(start|proxy)(@\w+)?(\s|$)/i.test(text)) await send(menu(admin));
    return;
  }

  const [a, x, y] = cb.data.split(':');
  const edit = o => api('editMessageText', { chat_id: chat, message_id: msg.message_id, link_preview_options: { is_disabled: true }, ...o });
  if (a === 'ad' && !admin) return api('answerCallbackQuery', { callback_query_id: cb.id, text: '⛔ فقط ادمین', show_alert: true });
  await api('answerCallbackQuery', { callback_query_id: cb.id });

  if (a === 'ad') {
    if (x === 'home') return edit(await panel(env));
    if (x === 'ch') return edit(await channelsView(env));
    if (x === 'rs') return edit(await restoreView(env));
    if (x === 'add') return send({ text: ADD_PROMPT + ' (مثلا @name):', reply_markup: { force_reply: true, input_field_placeholder: '@channel' } });
    if (x === 'pause') { if (await env.HUB.get('paused')) await env.HUB.delete('paused'); else await env.HUB.put('paused', '1'); return edit(await panel(env)); }
    if (x === 'rm' || x === 'un') {
      const cfg = await getCfg(env), lc = (y || '').toLowerCase();
      if (x === 'un') cfg.del = cfg.del.filter(n => n.toLowerCase() !== lc);
      else if (cfg.add.some(n => n.toLowerCase() === lc)) cfg.add = cfg.add.filter(n => n.toLowerCase() !== lc);
      else if (!cfg.del.some(n => n.toLowerCase() === lc)) cfg.del.push(y);
      await env.HUB.put('cfg', JSON.stringify(cfg));
      return edit(x === 'un' && cfg.del.length ? await restoreView(env) : await channelsView(env));
    }
    if (x === 'run') {
      const r = await runNow(env, { c: chat, m: msg.message_id });
      const kb = { inline_keyboard: [[{ text: '🔁 وضعیت', callback_data: 'ad:home' }]] };
      if (r.state === 'started') return edit({ text: '⏳ <b>جمع‌آوری شروع شد.</b>\nتست واقعی هندشیک MTProto معمولاً ۱ تا ۳ دقیقه طول می‌کشه. تموم شد همین‌جا خبرت می‌کنم.', reply_markup: kb });
      if (r.state === 'already') return edit({ text: '⏳ یه جمع‌آوری همین الان در حال انجامه. تموم شد همین‌جا خبرت می‌کنم.', reply_markup: kb });
      return edit({ text: `❌ نتونستم اجرا کنم:\n<code>${H(r.why)}</code>`, reply_markup: { inline_keyboard: back } });
    }
    return;
  }
  if (a === 's') return edit(menu(admin));
  const n = +(a === 'c' ? x : y);
  if (!CNT.includes(n)) return;
  const db = await load(env).catch(() => null);
  if (!db) { ctx.waitUntil(runNow(env, null).catch(() => {})); return edit({ text: '⚠️ هنوز داده‌ای جمع نشده. جمع‌آوری شروع شد، چند دقیقه بعد دوباره امتحان کن.' }); }
  if (a === 'c') {
    const rows = [[{ text: `🌍 همه (${db.alive})`, callback_data: `g:all:${n}` }]];
    const cs = countries(db).slice(0, 12).map(o => ({ text: `${o.flag} ${o.name} (${o.k})`, callback_data: `g:${o.c}:${n}` }));
    for (let i = 0; i < cs.length; i += 2) rows.push(cs.slice(i, i + 2));
    return edit({ text: `🌍 کدوم کشور؟ (${n} تا)`, reply_markup: { inline_keyboard: rows } });
  }
  if (a === 'g' && CC.test(x)) {
    const l = pick(db, x, n);
    if (!l.length) return edit({ text: 'برای این کشور پروکسی زنده‌ای نیست.', reply_markup: { inline_keyboard: [[{ text: '🌍 کشور', callback_data: 'c:' + n }]] } });
    const kb = [];
    for (let i = 0; i < l.length; i += 2) kb.push(l.slice(i, i + 2).map(p => ({ text: `🔌 ${flag(p.c)} ${p.c} · ${p.ms}ms`, url: link(p) })));
    kb.push([{ text: '🔄 دسته جدید', callback_data: `g:${x}:${n}` }, { text: '🌍 کشور', callback_data: 'c:' + n }, { text: '🔢 تعداد', callback_data: 's' }]);
    return edit({ text: `✅ <b>${l.length} پروکسی زنده</b>${x === 'all' ? '' : ' · ' + flag(x) + ' ' + cname(x)}\n🕒 ${ago(db.updated)} با هندشیک واقعی MTProto تست شده، از ${db.alive} پروکسی سالم\n👇 روی هر دکمه بزن تا وصل بشی`, reply_markup: { inline_keyboard: kb } });
  }
}

async function notifyDone(env, text) {
  const run = await kvj(env, 'run'); if (!run) return;
  await env.HUB.delete('run');
  await Promise.all(run.w.map(w => fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/editMessageText`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: w.c, message_id: w.m, parse_mode: 'HTML', text, reply_markup: { inline_keyboard: [[{ text: '🛠 پنل', callback_data: 'ad:home' }, { text: '◀️ منو', callback_data: 's' }]] } }) }).catch(() => {})));
}

const SEC = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' };
export default {
  async scheduled(_e, env, ctx) {        // Cloudflare cron: every 5 min → trigger the GitHub Action
    ctx.waitUntil((async () => { if (await env.HUB.get('paused')) return; const d = await dispatch(env); if (!d.ok) console.error('dispatch failed', d.why); })());
  },
  async fetch(req, env, ctx) {
    const u = new URL(req.url);
    try {
      if (u.pathname === '/webhook' && req.method === 'POST') {
        if (!same(req.headers.get('x-telegram-bot-api-secret-token'), env.WEBHOOK_SECRET)) return new Response('no', { status: 403 });
        ctx.waitUntil(bot(env, await req.json(), ctx).catch(console.error)); return new Response('ok');
      }
      if (u.pathname === '/setup' && same(u.searchParams.get('key'), env.WEBHOOK_SECRET)) {
        const t = `https://api.telegram.org/bot${env.BOT_TOKEN}/`, post = (m, b) => fetch(t + m, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) }).then(r => r.json());
        const base = [{ command: 'proxy', description: 'دریافت پروکسی تست‌شده' }, { command: 'id', description: 'آیدی عددی من' }];
        const out = [await post('setWebhook', { url: u.origin + '/webhook', secret_token: env.WEBHOOK_SECRET, allowed_updates: ['message', 'callback_query'] }), await post('setMyCommands', { commands: base })];
        for (const id of String(env.ADMIN_IDS || '').split(/[\s,]+/).filter(Boolean)) out.push(await post('setMyCommands', { commands: [...base, { command: 'admin', description: 'پنل ادمین' }], scope: { type: 'chat', chat_id: +id } }));
        return J({ checks: { kv: !!env.HUB, github_token: !!env.GH_TOKEN, ingest_key: !!env.INGEST_KEY, admins: String(env.ADMIN_IDS || '').split(/[\s,]+/).filter(Boolean).length }, telegram: out });
      }
      if (u.pathname.startsWith('/internal/')) {         // used by the GitHub Action only
        if (!same(req.headers.get('x-hub-key'), env.INGEST_KEY)) return new Response('no', { status: 403 });
        if (u.pathname === '/internal/config') {
          const [cfg, db] = await Promise.all([getCfg(env), load(env, true)]);
          const geo = {}; for (const p of db?.proxies || []) if (p.c && p.c !== 'XX') geo[p.i] = p.c;
          return J({ ...cfg, geo });
        }
        if (u.pathname === '/internal/ingest' && req.method === 'POST') {
          const db = await req.json();
          if (!Array.isArray(db.proxies) || !db.proxies.length || !db.proxies.every(p => p.s && p.p && p.k && p.c)) return J({ error: 'bad' }, 400);
          await env.HUB.put('db', JSON.stringify(db)); MEM = { t: Date.now(), db };
          await notifyDone(env, `✅ <b>تموم شد</b>\n📦 ${db.alive} پروکسی سالم از ${db.total} پیدا شده\n⏱ ${db.took} ثانیه`);
          return J({ ok: true });
        }
        if (u.pathname === '/internal/fail' && req.method === 'POST') {
          const { reason } = await req.json().catch(() => ({}));
          await notifyDone(env, `❌ <b>جمع‌آوری ناموفق بود</b>\n${H(String(reason || '').slice(0, 300))}\nداده‌ی قبلی سر جاشه.`);
          return J({ ok: true });
        }
        return J({ error: 'nf' }, 404);
      }
      if (u.pathname === '/api/proxies') {
        const db = await load(env);
        if (!db) { ctx.waitUntil(runNow(env, null).catch(() => {})); return J({ empty: true }, 503); }
        const n = Math.min(30, Math.max(1, +u.searchParams.get('n') || 10)), cc = u.searchParams.get('cc') || 'all';
        const proxies = await Promise.all(pick(db, CC.test(cc) ? cc : 'all', n).map(async p => ({ s: p.s, p: p.p, k: p.k, c: p.c, ms: p.ms, t: p.t || 'p', sig: await sigOf(env, p), link: link(p), flag: flag(p.c), cn: cname(p.c) })));
        return J({ updated: db.updated, alive: db.alive, countries: countries(db), proxies });
      }
      if (u.pathname === '/api/test' && req.method === 'POST') {   // live MTProto handshake from the edge, only for signed items
        const { h, p, k, sig } = await req.json();
        if (!same(sig, await sigOf(env, { s: h, p, k }))) return J({ error: 'unknown' }, 400);
        return J({ ms: await liveTest(h, +p, k) });
      }
    } catch (e) { console.error(e); return J({ error: 'fail' }, 500); }
    return new Response(PAGE, { headers: { 'content-type': 'text/html;charset=utf-8', ...SEC } });
  }
};
