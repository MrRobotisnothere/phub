import { connect } from 'cloudflare:sockets';
import PAGE from './page.html';

const flag = c => c && c !== 'XX' ? String.fromCodePoint(...[...c].map(x => 127397 + x.charCodeAt(0))) : '🌐';
const DN = new Intl.DisplayNames(['en'], { type: 'region' });
const cname = c => { try { return c === 'XX' ? 'Unknown' : DN.of(c); } catch { return c; } };
const J = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const link = p => `https://t.me/proxy?server=${encodeURIComponent(p.s)}&port=${p.p}&secret=${encodeURIComponent(p.k)}`;
const CC = /^(all|[A-Z]{2})$/, CNT = [5, 10, 20];

async function load(env) {                        // دیتا از برنچ data گیت‌هاب، ۵ دقیقه کش لبه
  const r = await fetch(`https://raw.githubusercontent.com/${env.GH_REPO}/data/proxies.json`, { cf: { cacheTtl: 300, cacheEverything: true } });
  if (!r.ok) throw new Error('no data'); return r.json();
}
const countries = db => {
  const m = {}; for (const p of db.proxies) m[p.c] = (m[p.c] || 0) + 1;
  return Object.entries(m).sort((a, b) => b[1] - a[1]).map(([c, k]) => ({ c, k, name: cname(c), flag: flag(c) }));
};
function pick(db, cc, n) {                        // از ۳n تای سریع‌ترین، رندوم میچینه؛ بعد گروه‌بندی کشور + پینگ
  const l = (cc === 'all' ? db.proxies : db.proxies.filter(p => p.c === cc)).slice(0, n * 3);
  for (let i = l.length - 1; i > 0; i--) { const j = Math.random() * (i + 1) | 0; [l[i], l[j]] = [l[j], l[i]]; }
  return l.slice(0, n).sort((a, b) => a.c < b.c ? -1 : a.c > b.c ? 1 : a.ms - b.ms);
}

async function tcpTest(h, p) {                    // تست زنده TCP از لبه Cloudflare
  const t = Date.now(); let s;
  try {
    s = connect({ hostname: h, port: p });
    await Promise.race([s.opened, new Promise((_, r) => setTimeout(() => r(0), 3000))]);
    return Date.now() - t;
  } catch { return null; } finally { try { s && s.close(); } catch {} }
}

const menu = () => ({ text: '🛰 <b>Proxy Hub</b>\nچندتا پروکسی تست‌شده می‌خوای؟', reply_markup: { inline_keyboard: [CNT.map(n => ({ text: String(n), callback_data: 'c:' + n }))] } });

async function bot(env, u) {
  const api = (m, b) => fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${m}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ parse_mode: 'HTML', ...b }) });
  const cb = u.callback_query, msg = cb ? cb.message : u.message; if (!msg) return;
  const chat = msg.chat.id;
  if (!cb) { if (/^\/(start|proxy)(@\w+)?(\s|$)/i.test(msg.text || '')) await api('sendMessage', { chat_id: chat, ...menu() }); return; }
  const [a, x, y] = cb.data.split(':'), n = +(a === 'c' ? x : y);
  const edit = o => api('editMessageText', { chat_id: chat, message_id: msg.message_id, disable_web_page_preview: true, ...o });
  await api('answerCallbackQuery', { callback_query_id: cb.id });
  if (a === 's') return edit(menu());
  if (!CNT.includes(n)) return;
  const db = await load(env).catch(() => null);
  if (!db) return edit({ text: '⚠️ هنوز داده‌ای جمع نشده، چند دقیقه بعد دوباره امتحان کن.' });
  if (a === 'c') {
    const rows = [[{ text: `🌍 همه (${db.alive})`, callback_data: `g:all:${n}` }]];
    const cs = countries(db).slice(0, 12).map(o => ({ text: `${o.flag} ${o.name} (${o.k})`, callback_data: `g:${o.c}:${n}` }));
    for (let i = 0; i < cs.length; i += 2) rows.push(cs.slice(i, i + 2));
    return edit({ text: `🌍 کدوم کشور؟ (${n} تا)`, reply_markup: { inline_keyboard: rows } });
  }
  if (a === 'g' && CC.test(x)) {
    const l = pick(db, x, n);
    if (!l.length) return edit({ text: 'برای این کشور پروکسی زنده‌ای نیست.', reply_markup: { inline_keyboard: [[{ text: '🌍 کشور', callback_data: 'c:' + n }]] } });
    const mins = Math.round((Date.now() - Date.parse(db.updated)) / 6e4), kb = [];
    for (let i = 0; i < l.length; i += 2) kb.push(l.slice(i, i + 2).map(p => ({ text: `🔌 ${flag(p.c)} ${p.c} · ${p.ms}ms`, url: link(p) })));
    kb.push([{ text: '🔄 دسته جدید', callback_data: `g:${x}:${n}` }, { text: '🌍 کشور', callback_data: 'c:' + n }, { text: '🔢 تعداد', callback_data: 's' }]);
    return edit({ text: `✅ <b>${l.length} پروکسی زنده</b>${x === 'all' ? '' : ' · ' + flag(x) + ' ' + cname(x)}\n🕒 ${mins} دقیقه پیش تست شده، از ${db.alive} پروکسی سالم\n👇 روی هر دکمه بزن تا وصل بشی`, reply_markup: { inline_keyboard: kb } });
  }
}

export default {
  async fetch(req, env, ctx) {
    const u = new URL(req.url);
    try {
      if (u.pathname === '/webhook' && req.method === 'POST') {
        if (req.headers.get('x-telegram-bot-api-secret-token') !== env.WEBHOOK_SECRET) return new Response('no', { status: 403 });
        ctx.waitUntil(bot(env, await req.json()).catch(console.error)); return new Response('ok');
      }
      if (u.pathname === '/setup' && u.searchParams.get('key') === env.WEBHOOK_SECRET) {
        const t = `https://api.telegram.org/bot${env.BOT_TOKEN}/`, post = (m, b) => fetch(t + m, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) }).then(r => r.json());
        return J([await post('setWebhook', { url: u.origin + '/webhook', secret_token: env.WEBHOOK_SECRET, allowed_updates: ['message', 'callback_query'] }),
          await post('setMyCommands', { commands: [{ command: 'proxy', description: 'دریافت پروکسی تست‌شده' }] })]);
      }
      if (u.pathname === '/api/proxies') {
        const db = await load(env), n = Math.min(30, Math.max(1, +u.searchParams.get('n') || 10)), cc = u.searchParams.get('cc') || 'all';
        return J({ updated: db.updated, alive: db.alive, countries: countries(db), proxies: pick(db, CC.test(cc) ? cc : 'all', n).map(p => ({ s: p.s, p: p.p, c: p.c, ms: p.ms, link: link(p), flag: flag(p.c), cn: cname(p.c) })) });
      }
      if (u.pathname === '/api/test') {              // فقط پروکسی‌های داخل لیست، که اسکنر پورت نشه
        const h = u.searchParams.get('h') || '', p = +u.searchParams.get('p'), db = await load(env);
        if (!db.proxies.some(x => x.s === h && x.p === p)) return J({ error: 'unknown' }, 400);
        return J({ ms: await tcpTest(h, p) });
      }
    } catch (e) { return J({ error: 'fail' }, 500); }
    return new Response(PAGE, { headers: { 'content-type': 'text/html;charset=utf-8' } });
  }
};
