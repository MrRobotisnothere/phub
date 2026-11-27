import PAGE from './page.html';

const flag = c => c && c !== 'XX'
  ? String.fromCodePoint(...[...c].map(x => 127397 + x.charCodeAt(0)))
  : '🌐';
const DN = new Intl.DisplayNames(['en'], { type: 'region' });
const cname = c => {
  try { return c === 'XX' ? 'Unknown' : DN.of(c); }
  catch { return c || 'Unknown'; }
};
const J = (o, status = 200) => new Response(JSON.stringify(o), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});
const link = p => `https://t.me/proxy?server=${encodeURIComponent(p.s)}&port=${p.p}&secret=${encodeURIComponent(p.k)}`;
const CC = /^(all|[A-Z]{2})$/;
const CNT = [5, 10, 20];

async function load(env) {
  if (!env.GH_REPO || env.GH_REPO.includes('YOUR_GITHUB_USER')) {
    throw new Error('GH_REPO is not configured');
  }
  const r = await fetch(`https://raw.githubusercontent.com/${env.GH_REPO}/data/proxies.json`, {
    cf: { cacheTtl: 60, cacheEverything: true },
  });
  if (!r.ok) throw new Error(`proxy dataset returned ${r.status}`);
  const db = await r.json();
  if (!Array.isArray(db.proxies)) throw new Error('invalid proxy dataset');
  return db;
}

const countries = db => {
  const counts = {};
  for (const proxy of db.proxies) {
    const code = proxy.c || 'XX';
    counts[code] = (counts[code] || 0) + 1;
  }
  return Object.entries(counts)
    .sort((a, b) => b[1] - a[1])
    .map(([c, k]) => ({ c, k, name: cname(c), flag: flag(c) }));
};

function pick(db, cc, n) {
  // Filter first, then take the fastest 3n candidates for the selected country.
  const candidates = (cc === 'all'
    ? db.proxies
    : db.proxies.filter(proxy => proxy.c === cc))
    .slice(0, n * 3);
  for (let i = candidates.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [candidates[i], candidates[j]] = [candidates[j], candidates[i]];
  }
  return candidates.slice(0, n).sort((a, b) =>
    a.c < b.c ? -1 : a.c > b.c ? 1 : a.ms - b.ms,
  );
}

function configuredAdmins(env) {
  return new Set(String(env.ADMIN_IDS || '').split(',').map(value => value.trim()).filter(Boolean));
}
const isAdmin = (env, userId) => configuredAdmins(env).has(String(userId || ''));

const menu = admin => ({
  text: '🛰 <b>Proxy Hub</b>\nچندتا پروکسی تست‌شده می‌خوای؟',
  reply_markup: {
    inline_keyboard: [
      CNT.map(n => ({ text: String(n), callback_data: `c:${n}` })),
      ...(admin ? [[{ text: '🛠 پنل مدیریت', callback_data: 'a:home' }]] : []),
    ],
  },
});

const adminPanel = () => ({
  text: '🛠 <b>پنل مدیریت Proxy Hub</b>\nاز این بخش می‌تونی جمع‌آوری پروکسی‌ها رو دستی اجرا کنی یا وضعیت آخرین دیتاست رو ببینی.',
  reply_markup: {
    inline_keyboard: [
      [{ text: '🔄 دریافت پروکسی‌ها الان', callback_data: 'a:refresh' }],
      [{ text: '📊 آمار و آخرین به‌روزرسانی', callback_data: 'a:stats' }],
      [{ text: '⬅️ منوی اصلی', callback_data: 'a:back' }],
    ],
  },
});

async function dispatchCollection(env) {
  if (!env.GH_TOKEN || !env.GH_REPO) {
    return { ok: false, error: 'GH_TOKEN یا GH_REPO تنظیم نشده است.' };
  }
  const [owner, repo] = env.GH_REPO.split('/');
  if (!owner || !repo || repo.includes('/')) {
    return { ok: false, error: 'GH_REPO باید به شکل owner/repository باشد.' };
  }
  const branch = env.GH_BRANCH || 'main';
  const response = await fetch(
    `https://api.github.com/repos/${owner}/${repo}/actions/workflows/collect.yml/dispatches`,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${env.GH_TOKEN}`,
        accept: 'application/vnd.github+json',
        'content-type': 'application/json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'proxy-hub-worker',
      },
      body: JSON.stringify({ ref: branch }),
    },
  );
  if (response.status !== 200 && response.status !== 204) {
    return { ok: false, error: `GitHub returned HTTP ${response.status}. Check the token, repository and workflow permissions.` };
  }
  return { ok: true };
}

async function bot(env, update) {
  if (!env.BOT_TOKEN) return;
  const api = (method, body) => fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ parse_mode: 'HTML', ...body }),
  });

  const callback = update.callback_query;
  const message = callback ? callback.message : update.message;
  if (!message?.chat?.id) return;
  const chatId = message.chat.id;
  const userId = callback?.from?.id ?? update.message?.from?.id;
  const admin = isAdmin(env, userId);

  if (!callback) {
    const command = String(update.message?.text || '').trim();
    if (/^\/(start|proxy)(@\w+)?(?:\s|$)/i.test(command)) {
      await api('sendMessage', { chat_id: chatId, ...menu(admin) });
      return;
    }
    if (/^\/admin(@\w+)?(?:\s|$)/i.test(command)) {
      if (!admin) {
        await api('sendMessage', { chat_id: chatId, text: '⛔ دسترسی این بخش فقط برای ادمین فعال است.' });
        return;
      }
      await api('sendMessage', { chat_id: chatId, ...adminPanel() });
    }
    return;
  }

  const edit = payload => api('editMessageText', {
    chat_id: chatId,
    message_id: message.message_id,
    disable_web_page_preview: true,
    ...payload,
  });
  await api('answerCallbackQuery', { callback_query_id: callback.id });

  const [action, value, countValue] = String(callback.data || '').split(':');
  if (action === 'a') {
    if (!admin) return edit({ text: '⛔ دسترسی غیرمجاز.' });
    if (value === 'home') return edit(adminPanel());
    if (value === 'back') return edit(menu(true));
    if (value === 'stats') {
      const db = await load(env).catch(() => null);
      if (!db) return edit({ text: '⚠️ دیتاست فعلاً در دسترس نیست.', reply_markup: adminPanel().reply_markup });
      const age = Math.max(0, Math.round((Date.now() - Date.parse(db.updated)) / 60000));
      return edit({
        text: `📊 <b>وضعیت Proxy Hub</b>\n\n✅ پروکسی‌های تاییدشده با هندشیک MTProto: <b>${Number(db.alive) || db.proxies.length}</b>\n🔎 کاندیداهای پیدا‌شده: <b>${Number(db.total) || 0}</b>\n🕒 آخرین جمع‌آوری: <b>${age} دقیقه پیش</b>\n📅 ${db.updated || 'نامشخص'}`,
        reply_markup: adminPanel().reply_markup,
      });
    }
    if (value === 'refresh') {
      const result = await dispatchCollection(env).catch(error => ({ ok: false, error: error.message }));
      return edit(result.ok
        ? { text: '✅ اجرای جمع‌آوری پروکسی‌ها در GitHub Actions شروع شد. پس از پایان کار، وب‌سایت به‌صورت خودکار دیتای جدید را می‌گیرد.', reply_markup: adminPanel().reply_markup }
        : { text: `❌ اجرای خودکار انجام نشد.\n${String(result.error || 'خطای نامشخص').slice(0, 500)}`, reply_markup: adminPanel().reply_markup });
    }
    return;
  }

  if (action === 's') return edit(menu(admin));
  const count = Number(action === 'c' ? value : countValue);
  if (!CNT.includes(count)) return;

  const db = await load(env).catch(() => null);
  if (!db) return edit({ text: '⚠️ هنوز داده‌ای جمع نشده یا منبع GitHub در دسترس نیست؛ کمی بعد دوباره امتحان کن.' });
  if (action === 'c') {
    const rows = [[{ text: `🌍 همه (${db.alive || db.proxies.length})`, callback_data: `g:all:${count}` }]];
    const countryButtons = countries(db).slice(0, 12).map(item => ({
      text: `${item.flag} ${item.name} (${item.k})`,
      callback_data: `g:${item.c}:${count}`,
    }));
    for (let i = 0; i < countryButtons.length; i += 2) rows.push(countryButtons.slice(i, i + 2));
    return edit({ text: `🌍 کدوم کشور؟ (${count} تا)`, reply_markup: { inline_keyboard: rows } });
  }
  if (action === 'g' && CC.test(value)) {
    const list = pick(db, value, count);
    if (!list.length) {
      return edit({
        text: 'برای این کشور پروکسی تاییدشده‌ای وجود ندارد.',
        reply_markup: { inline_keyboard: [[{ text: '🌍 انتخاب کشور', callback_data: `c:${count}` }]] },
      });
    }
    const mins = Math.max(0, Math.round((Date.now() - Date.parse(db.updated)) / 60000));
    const keyboard = [];
    for (let i = 0; i < list.length; i += 2) {
      keyboard.push(list.slice(i, i + 2).map(proxy => ({
        text: `🔌 ${flag(proxy.c)} ${proxy.c} · ${proxy.ms}ms`,
        url: link(proxy),
      })));
    }
    keyboard.push([
      { text: '🔄 دسته جدید', callback_data: `g:${value}:${count}` },
      { text: '🌍 کشور', callback_data: `c:${count}` },
      { text: '🔢 تعداد', callback_data: 's' },
    ]);
    return edit({
      text: `✅ <b>${list.length} پروکسی تاییدشده با هندشیک MTProto</b>${value === 'all' ? '' : ' · ' + flag(value) + ' ' + cname(value)}\n🕒 ${mins} دقیقه پیش بررسی شده، از ${db.alive || db.proxies.length} پروکسی سالم\n👇 روی هر دکمه بزن تا وصل بشی`,
      reply_markup: { inline_keyboard: keyboard },
    });
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    try {
      if (url.pathname === '/webhook' && request.method === 'POST') {
        if (!env.WEBHOOK_SECRET || request.headers.get('x-telegram-bot-api-secret-token') !== env.WEBHOOK_SECRET) {
          return new Response('no', { status: 403 });
        }
        ctx.waitUntil(bot(env, await request.json()).catch(error => console.error('telegram update failed:', error)));
        return new Response('ok');
      }

      if (url.pathname === '/setup' && url.searchParams.get('key') === env.WEBHOOK_SECRET) {
        const api = `https://api.telegram.org/bot${env.BOT_TOKEN}/`;
        const post = (method, body) => fetch(api + method, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }).then(response => response.json());
        return J([
          await post('setWebhook', {
            url: `${url.origin}/webhook`,
            secret_token: env.WEBHOOK_SECRET,
            allowed_updates: ['message', 'callback_query'],
          }),
          await post('setMyCommands', {
            commands: [
              { command: 'proxy', description: 'دریافت پروکسی تست‌شده' },
              { command: 'admin', description: 'پنل مدیریت (ادمین)' },
            ],
          }),
        ]);
      }

      if (url.pathname === '/api/proxies') {
        const db = await load(env);
        const count = Math.min(30, Math.max(1, Number(url.searchParams.get('n')) || 10));
        const country = url.searchParams.get('cc') || 'all';
        const selected = pick(db, CC.test(country) ? country : 'all', count);
        return J({
          updated: db.updated,
          alive: db.alive || db.proxies.length,
          countries: countries(db),
          proxies: selected.map(proxy => ({
            s: proxy.s,
            p: proxy.p,
            c: proxy.c,
            ms: proxy.ms,
            mode: proxy.mode || 'MTProto',
            dc: proxy.dc,
            link: link(proxy),
            flag: flag(proxy.c),
            cn: cname(proxy.c),
          })),
        });
      }
    } catch (error) {
      console.error('request failed:', error);
      if (url.pathname.startsWith('/api/')) return J({ error: 'service temporarily unavailable' }, 503);
    }

    return new Response(PAGE, {
      headers: { 'content-type': 'text/html;charset=utf-8', 'cache-control': 'no-store' },
    });
  },
};
