# Proxy Hub

Telegram MTProxy collector, Cloudflare Worker website, and Telegram bot.

## What changed

- Proxy health is now measured with an MTProxy obfuscated2 / FakeTLS handshake followed by an MTProto `req_pq_multi` request and a validated `resPQ` response. A TCP port accepting a connection is no longer treated as a healthy proxy.
- GitHub Actions collects and validates the sources every 5 minutes (`workflow_dispatch` remains available for manual runs).
- The website reloads its proxy list every 5 minutes and shows the handshake round-trip time stored by the collector. It no longer makes a TCP-only `/api/test` request.
- The website country filter now filters before taking the fastest candidates, and it refreshes its country options on every data load.
- The bot has an admin panel with a **Get proxies now** action and dataset statistics. Non-admin users cannot invoke these actions.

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

After deployment, set the Telegram webhook once by opening:

```text
https://YOUR-WORKER-DOMAIN/setup?key=YOUR-WEBHOOK-SECRET
```

The setup endpoint registers `/webhook` and the `/proxy` and `/admin` bot commands. Keep the setup URL private because it contains the webhook secret.

## 3. Admin bot panel

Set `ADMIN_IDS` to one or more numeric Telegram user IDs, then redeploy the Worker. Admin users can use `/admin` or the **پنل مدیریت** button shown in `/start`.

The panel provides:

- **دریافت پروکسی‌ها الان**: starts a GitHub Actions `workflow_dispatch` run. The button reports whether GitHub accepted the request; it does not claim that collection has already finished.
- **آمار و آخرین به‌روزرسانی**: shows the number of protocol-verified proxies and the last dataset timestamp.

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
- The website reads `data/proxies.json` from the configured GitHub repository. It uses a short edge cache, then refreshes its page data every 5 minutes.
- GitHub's scheduled event is not a hard real-time scheduler. The manual admin button is available when an immediate run is needed.
