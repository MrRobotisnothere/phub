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
const SUB_PREFIX = 'sub:';
const escapeHtml = value => String(value ?? '').replace(/[&<>\"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '\"': '&quot;', "'": '&#39;' })[ch]);
const subscriptionKey = (chatId, userId) => `${SUB_PREFIX}${chatId}:${userId}`;

async function load(env) {
  if (!env.GH_REPO || env.GH_REPO.includes('YOUR_GITHUB_USER')) {
    throw new Error('GH_REPO is not configured');
  }
  // Read the published data branch directly. Add a changing query parameter so
  // Cloudflare's fetch cache cannot keep serving an older raw GitHub response.
  const dataBranch = env.GH_DATA_BRANCH || 'data';
  const datasetUrl = new URL(`https://raw.githubusercontent.com/${env.GH_REPO}/${dataBranch}/proxies.json`);
  datasetUrl.searchParams.set('_refresh', String(Date.now()));
  const r = await fetch(datasetUrl.toString(), {
    headers: { 'cache-control': 'no-cache', 'pragma': 'no-cache' },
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

function proxyMessage(db, cc, count, subscribed = false) {
  const list = pick(db, cc, count);
  if (!list.length) {
    return {
      text: 'برای این کشور پروکسی تاییدشده‌ای وجود ندارد.',
      reply_markup: { inline_keyboard: [[{ text: '🌍 انتخاب کشور', callback_data: `c:${count}` }]] },
    };
  }

  const mins = Math.max(0, Math.round((Date.now() - Date.parse(db.updated)) / 60000));
  const keyboard = [];
  for (let i = 0; i < list.length; i += 2) {
    keyboard.push(list.slice(i, i + 2).map(proxy => ({
      text: `🔌 ${flag(proxy.c)} ${escapeHtml(proxy.c || 'XX')} · ${Number(proxy.ms) || 0}ms`,
      url: link(proxy),
    })));
  }
  keyboard.push([{
    text: subscribed ? '🔕 توقف بروزرسانی خودکار' : '🔔 بروزرسانی خودکار هر ۵ دقیقه',
    callback_data: subscribed ? 'unsub' : `sub:${cc}:${count}`,
  }]);
  keyboard.push([
    { text: '🔄 دسته جدید', callback_data: `g:${cc}:${count}` },
    { text: '🌍 کشور', callback_data: `c:${count}` },
    { text: '🔢 تعداد', callback_data: 's' },
  ]);

  const ageText = Number.isFinite(mins) ? `${mins} دقیقه پیش` : 'نامشخص';
  return {
    text: `✅ <b>${list.length} پروکسی تاییدشده با هندشیک MTProto</b>${cc === 'all' ? '' : ' · ' + flag(cc) + ' ' + escapeHtml(cname(cc))}` +
      `\n🕒 ${ageText} بررسی شده، از ${Number(db.alive) || db.proxies.length} پروکسی سالم` +
      (subscribed ? '\n🔔 <b>بروزرسانی خودکار هر ۵ دقیقه فعال است.</b>' : '\nبرای تازه‌شدن همین پیام هر ۵ دقیقه، دکمه بروزرسانی خودکار را بزن.') +
      '\n👇 روی هر دکمه بزن تا وصل بشی',
    reply_markup: { inline_keyboard: keyboard },
  };
}

async function countSubscriptions(env) {
  if (!env.SUBSCRIPTIONS) return null;
  let cursor;
  let count = 0;
  do {
    const page = await env.SUBSCRIPTIONS.list({ prefix: SUB_PREFIX, limit: 1000, ...(cursor ? { cursor } : {}) });
    count += page.keys.length;
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return count;
}

async function refreshSubscriptions(env) {
  if (!env.SUBSCRIPTIONS || !env.BOT_TOKEN) {
    console.warn('subscription refresh skipped: SUBSCRIPTIONS KV or BOT_TOKEN is not configured');
    return;
  }

  const db = await load(env);
  let cursor;
  let refreshed = 0;
  let removed = 0;
  let errors = 0;

  do {
    const page = await env.SUBSCRIPTIONS.list({ prefix: SUB_PREFIX, limit: 100, ...(cursor ? { cursor } : {}) });
    for (const item of page.keys) {
      try {
        const raw = await env.SUBSCRIPTIONS.get(item.name);
        if (!raw) {
          await env.SUBSCRIPTIONS.delete(item.name);
          removed++;
          continue;
        }
        const subscription = JSON.parse(raw);
        if (!subscription?.chatId || !subscription?.userId || !subscription?.messageId || !CC.test(subscription.country) || !CNT.includes(Number(subscription.count))) {
          await env.SUBSCRIPTIONS.delete(item.name);
          removed++;
          continue;
        }

        const payload = proxyMessage(db, subscription.country, Number(subscription.count), true);
        const response = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/editMessageText`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            chat_id: subscription.chatId,
            message_id: subscription.messageId,
            parse_mode: 'HTML',
            disable_web_page_preview: true,
            ...payload,
          }),
        });
        const result = await response.json().catch(() => ({}));
        const description = String(result.description || '').toLowerCase();
        if (result.ok || description.includes('message is not modified')) {
          refreshed++;
        } else if (
          (result.error_code === 400 && (description.includes('message to edit not found') || description.includes("message can't be edited") || description.includes('chat not found'))) ||
          result.error_code === 403
        ) {
          // The user deleted the message, the chat is unavailable, or the bot was blocked.
          await env.SUBSCRIPTIONS.delete(item.name);
          removed++;
        } else {
          errors++;
          console.error('Telegram subscription edit failed:', result.description || response.status);
        }
      } catch (error) {
        errors++;
        console.error('subscription refresh failed:', item.name, error);
      }
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);

  console.log(`subscription refresh complete: ${refreshed} updated, ${removed} removed, ${errors} errors`);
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
  text: '🛠 <b>پنل مدیریت Proxy Hub</b>\nجمع‌آوری پروکسی‌ها، وضعیت دیتاست و اشتراک‌های بروزرسانی خودکار.',
  reply_markup: {
    inline_keyboard: [
      [{ text: '🔄 دریافت پروکسی‌ها الان', callback_data: 'a:refresh' }],
      [{ text: '📊 آمار و آخرین به‌روزرسانی', callback_data: 'a:stats' }],
      [{ text: '🔔 تعداد پیام‌های خودکار', callback_data: 'a:subs' }],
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
    if (/^\/stop(@\w+)?(?:\s|$)/i.test(command)) {
      if (!env.SUBSCRIPTIONS) {
        await api('sendMessage', { chat_id: chatId, text: '⚠️ ذخیره‌سازی اشتراک‌ها هنوز در Worker تنظیم نشده است.' });
        return;
      }
      const key = subscriptionKey(chatId, userId);
      const active = await env.SUBSCRIPTIONS.get(key);
      if (active) {
        await env.SUBSCRIPTIONS.delete(key);
        try {
          const subscription = JSON.parse(active);
          const db = await load(env);
          if (subscription.messageId && subscription.country && subscription.count) {
            await api('editMessageText', {
              chat_id: chatId,
              message_id: subscription.messageId,
              disable_web_page_preview: true,
              ...proxyMessage(db, subscription.country, Number(subscription.count), false),
            });
          }
        } catch (error) {
          console.warn('could not restore the unsubscribed proxy message:', error);
        }
      }
      await api('sendMessage', { chat_id: chatId, text: active ? '🔕 بروزرسانی خودکار پیام پروکسی متوقف شد.' : 'اشتراک فعالی برای بروزرسانی خودکار پیدا نشد.' });
      return;
    }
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
    if (value === 'subs') {
      const total = await countSubscriptions(env).catch(() => null);
      return edit({
        text: total === null
          ? '⚠️ KV اشتراک‌ها تنظیم نشده است. Namespace مربوط به SUBSCRIPTIONS را در wrangler.toml متصل کن.'
          : `🔔 تعداد پیام‌های فعال برای بروزرسانی خودکار: <b>${total}</b>\nاین پیام‌ها هر ۵ دقیقه ویرایش می‌شوند.`,
        reply_markup: adminPanel().reply_markup,
      });
    }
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
        ? { text: '✅ اجرای جمع‌آوری در GitHub Actions پذیرفته شد. بعد از تمام‌شدن اجرای GitHub، پیام‌های دارای اشتراک بروزرسانی خودکار در چرخه بعدی Worker تازه می‌شوند.', reply_markup: adminPanel().reply_markup }
        : { text: `❌ اجرای خودکار انجام نشد.\n${String(result.error || 'خطای نامشخص').slice(0, 500)}`, reply_markup: adminPanel().reply_markup });
    }
    return;
  }

  if (action === 'sub') {
    const count = Number(countValue);
    if (!CC.test(value) || !CNT.includes(count)) return;
    if (!env.SUBSCRIPTIONS) {
      return edit({ text: '⚠️ قابلیت بروزرسانی خودکار هنوز نصب نشده است. ادمین باید KV با نام SUBSCRIPTIONS را متصل کند.' });
    }
    if (userId === undefined || userId === null) return edit({ text: '⚠️ شناسه کاربر قابل تشخیص نیست.' });
    const subscription = {
      chatId: String(chatId),
      userId: String(userId),
      messageId: Number(message.message_id),
      country: value,
      count,
      createdAt: Date.now(),
    };
    await env.SUBSCRIPTIONS.put(subscriptionKey(chatId, userId), JSON.stringify(subscription));
    const db = await load(env).catch(() => null);
    if (!db) return edit({ text: '✅ اشتراک ثبت شد، اما دیتاست الان در دسترس نیست. در بروزرسانی بعدی همین پیام تازه می‌شود.' });
    return edit(proxyMessage(db, value, count, true));
  }

  if (action === 'unsub') {
    if (!env.SUBSCRIPTIONS) return edit({ text: '⚠️ ذخیره‌سازی اشتراک‌ها در دسترس نیست.' });
    const key = subscriptionKey(chatId, userId);
    const raw = await env.SUBSCRIPTIONS.get(key);
    if (!raw) return edit({ text: 'اشتراک بروزرسانی خودکار فعالی پیدا نشد.', reply_markup: menu(admin).reply_markup });
    let current;
    try { current = JSON.parse(raw); } catch { current = null; }
    if (current?.userId && String(current.userId) !== String(userId)) return edit({ text: '⛔ فقط فعال‌کننده اشتراک می‌تواند آن را متوقف کند.' });
    if (current?.messageId && Number(current.messageId) !== Number(message.message_id)) {
      return edit({ text: 'این اشتراک به پیام دیگری منتقل شده است. از همان پیام یا دستور /stop برای توقف استفاده کن.' });
    }
    await env.SUBSCRIPTIONS.delete(key);
    const db = await load(env).catch(() => null);
    if (!db || !current) return edit({ text: '🔕 بروزرسانی خودکار متوقف شد.', reply_markup: menu(admin).reply_markup });
    return edit(proxyMessage(db, current.country, Number(current.count), false));
  }

  if (action === 's') {
    return edit({
      text: '🔢 چند پروکسی می‌خوای؟',
      reply_markup: { inline_keyboard: [CNT.map(n => ({ text: String(n), callback_data: `c:${n}` }))] },
    });
  }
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
    let subscribed = false;
    if (env.SUBSCRIPTIONS && userId !== undefined && userId !== null) {
      const key = subscriptionKey(chatId, userId);
      const raw = await env.SUBSCRIPTIONS.get(key);
      if (raw) {
        try {
          const current = JSON.parse(raw);
          current.chatId = String(chatId);
          current.userId = String(userId);
          current.messageId = Number(message.message_id);
          current.country = value;
          current.count = count;
          await env.SUBSCRIPTIONS.put(key, JSON.stringify(current));
          subscribed = true;
        } catch {
          await env.SUBSCRIPTIONS.delete(key);
        }
      }
    }
    return edit(proxyMessage(db, value, count, subscribed));
  }
}

export default {
  async scheduled(controller, env) {
    await refreshSubscriptions(env);
  },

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
              { command: 'stop', description: 'توقف بروزرسانی خودکار' },
              { command: 'admin', description: 'پنل مدیریت (ادمین)' },
            ],
          }),
        ]);
      }

      if (url.pathname === '/api/status') {
        try {
          const db = await load(env);
          return J({
            ok: true,
            repo: env.GH_REPO,
            dataBranch: env.GH_DATA_BRANCH || 'data',
            updated: db.updated || null,
            alive: Number(db.alive) || db.proxies.length,
            total: Number(db.total) || null,
            autoRefreshConfigured: Boolean(env.SUBSCRIPTIONS),
          });
        } catch (error) {
          return J({ ok: false, repo: env.GH_REPO || null, error: error.message }, 503);
        }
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
      if (url.pathname.startsWith('/api/')) return J({ error: error.message || 'service temporarily unavailable' }, 503);
    }

    return new Response(PAGE, {
      headers: { 'content-type': 'text/html;charset=utf-8', 'cache-control': 'no-store' },
    });
  },
};
