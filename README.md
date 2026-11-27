# Proxy Hub

Telegram MTProxy collector, Cloudflare Worker website, and Telegram bot.

## What changed

- Proxy health is now measured with an MTProxy obfuscated2 / FakeTLS handshake followed by an MTProto `req_pq_multi` request and a validated `resPQ` response. A TCP port accepting a connection is no longer treated as a healthy proxy.
- GitHub Actions collects and validates the sources every 5 minutes (`workflow_dispatch` remains available for manual runs).
- The website reloads its proxy list every 5 minutes and shows the handshake round-trip time stored by the collector. It no longer makes a TCP-only `/api/test` request.
- The website country filter now filters before taking the fastest candidates, and it refreshes its country options on every data load.
- The bot has an admin panel with a **Get proxies now** action, dataset statistics, and active auto-refresh subscription count. Non-admin users cannot invoke admin actions.
- Users can opt in from a proxy result to have that same Telegram message edited with a fresh batch every five minutes, and can stop it with the inline button or `/stop`.

## 1. GitHub repository setup

1. Push this project to a GitHub repository. The `collect` workflow must be on the repository's default branch for scheduled runs.
2. In `worker/wrangler.toml`, set `GH_REPO` to `owner/repository` (without a URL). `GH_BRANCH` should be the branch containing the workflow, usually `main`.
3. Enable GitHub Actions for the repository. The workflow needs `contents: write` to publish the JSON data to the `data` branch; the workflow's `GITHUB_TOKEN` is configured with that permission.
4. Check **Actions → collect** once after pushing. The schedule runs automatically every 5 minutes, but GitHub scheduled workflows are best-effort and can be delayed by platform load. The first run may take longer while dependencies are installed.

The collector installs the MIT-licensed `mtproxy-checker` project from its upstream Git repository. The checker supports raw, `dd` and FakeTLS (`ee`) secret formats and validates Telegram's protocol response. Its upstream project is at <https://github.com/alimghmi/mtproxychecker>.

## 2. Cloudflare Worker setup

Install Wrangler and deploy from the `worker` folder:

```sh
cd worker
npx wrangler secret put BOT_TOKEN
npx wrangler secret put WEBHOOK_SECRET
npx wrangler secret put GH_TOKEN
npx wrangler deploy
```

Configure the variables in `wrangler.toml`:

- `GH_REPO`: `owner/repository` of this project.
- `GH_BRANCH`: branch where `collect.yml` exists, normally `main`.
- `ADMIN_IDS`: comma-separated Telegram numeric user IDs, for example `123456789,987654321`. Leave empty until admin IDs are known.

`GH_TOKEN` must be a GitHub fine-grained personal access token for this repository with **Actions: Read and write** permission. It is only stored as a Cloudflare Worker secret and is used by the bot's manual refresh button to dispatch `collect.yml`. Do not put this token in source code or commit it to Git.

The `SUBSCRIPTIONS` KV namespace is required for Telegram message auto-refresh. The Wrangler configuration declares the binding without an ID so current Wrangler can provision the namespace during `npx wrangler deploy` and write the new ID into `wrangler.toml`. The Worker Cron Trigger runs every five minutes and edits the previously sent bot message for every user who opted in. Cloudflare Cron Triggers use a `scheduled()` handler and are configured in Wrangler with `[triggers] crons = [\"*/5 * * * *\"]`. See the [Cloudflare Cron Trigger documentation](https://developers.cloudflare.com/workers/configuration/cron-triggers/) and [KV binding documentation](https://developers.cloudflare.com/kv/concepts/kv-bindings/).

After deployment, set the Telegram webhook once by opening:

```text
https://YOUR-WORKER-DOMAIN/setup?key=YOUR-WEBHOOK-SECRET
```

The setup endpoint registers `/webhook` and the `/proxy`, `/stop`, and `/admin` bot commands. Keep the setup URL private because it contains the webhook secret.

## 3. Admin bot panel

Set `ADMIN_IDS` to one or more numeric Telegram user IDs, then redeploy the Worker. Admin users can use `/admin` or the **پنل مدیریت** button shown in `/start`.

The panel provides:

- **دریافت پروکسی‌ها الان**: starts a GitHub Actions `workflow_dispatch` run. The button reports whether GitHub accepted the request; it does not claim that collection has already finished.
- **آمار و آخرین به‌روزرسانی**: shows the number of protocol-verified proxies and the last dataset timestamp.
- **تعداد پیام‌های خودکار**: counts messages opted in to five-minute edits.

All refresh callbacks are checked against `ADMIN_IDS` on the Worker; hiding the button is not the only access control.

## 4. Local collector checks

Use Node.js 20+ and Python 3.10+:

```sh
python -m pip install 'git+https://github.com/alimghmi/mtproxychecker.git'
node scripts/collect.mjs
```

The successful output is written to `out/proxies.json`. If no proxy completes a valid MTProto handshake, the collector exits with an error so the previously published `data` branch remains intact.

## Notes

- Keep `channels.txt` populated with public channels that publish Telegram MTProxy links.
- The website and bot read `data/proxies.json` from the configured GitHub repository. Worker requests use a cache-busting query parameter so each refresh reads the latest published dataset. The website refreshes every 5 minutes and immediately when a background tab becomes visible again.
- After deploying, open `https://YOUR-WORKER-DOMAIN/api/status`. It should return `ok: true`, `repo: "MrRobotisnothere/phub"`, `dataBranch: "data"`, an `updated` timestamp, and an `alive` count.
- GitHub's scheduled event is not a hard real-time scheduler. The manual admin button is available when an immediate run is needed.


## 5. Refresh behavior

GitHub Actions publishes the data every five minutes. The Worker also has a five-minute Cloudflare Cron Trigger. A user selects a proxy batch and presses **🔔 بروزرسانی خودکار هر ۵ دقیقه**; the bot stores that chat, user, message ID, country, and batch size in the `SUBSCRIPTIONS` KV namespace. Each scheduled run reads the latest `data/proxies.json` file and edits that same Telegram message with a new batch. The inline **🔕 توقف بروزرسانی خودکار** button or `/stop` removes the subscription. Each user has one active auto-updating message per chat; selecting a different country or batch in that message updates the saved preference.

Messages that were sent before the user opted in are not automatically tracked. The admin panel includes a count of active subscriptions. Telegram messages that have been deleted, become uneditable, or belong to a chat that blocked the bot are removed from the subscription list. The admin refresh button only starts the GitHub workflow and returns immediately; the Worker cron refreshes subscribed messages on its next scheduled run after the new dataset is published.
