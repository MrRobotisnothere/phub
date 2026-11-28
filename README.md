# Proxy Hub

Telegram MTProto proxy collector + web page + bot (with admin panel).

```
Cloudflare cron (every 5 min) ─► GitHub Action (scrape channels, REAL MTProto handshake test)
                                        │ POST /internal/ingest
                                        ▼
                    Cloudflare Worker (KV) ─► web page, Telegram bot, admin panel
```

**What "alive" means:** the proxy accepts our secret (obfuscated2 / fake-TLS for `ee` secrets) *and* relays a
`req_pq_multi` to a Telegram DC and returns a valid `resPQ`. A plain TCP connect is no longer enough.
The web page's live test does the same handshake from the Cloudflare edge.

## Setup (once)

1. **Repo must be public** (every-5-min runs need unlimited free Actions minutes). Push this folder, branch `main`.
2. **GitHub token**: Settings → Developer settings → Fine-grained token → only this repo → *Actions: Read and write*.
3. **GitHub repo secrets**: `WORKER_URL` (e.g. `https://proxy-hub.you.workers.dev`), `INGEST_KEY` (any long random string).
4. **Worker**:
   ```bash
   cd worker
   npx wrangler kv namespace create HUB        # paste the id into wrangler.toml
   # edit wrangler.toml: GH_REPO, ADMIN_IDS (send /id to your bot to learn your id)
   npx wrangler secret put BOT_TOKEN
   npx wrangler secret put WEBHOOK_SECRET
   npx wrangler secret put GH_TOKEN            # the token from step 2
   npx wrangler secret put INGEST_KEY          # same value as the GitHub secret
   npx wrangler deploy
   ```
5. Open `https://<worker>/setup?key=<WEBHOOK_SECRET>` once (sets webhook + commands, shows a config checklist).

First data appears ~2 minutes after the first cron tick, or press **🔄 Get proxies now** in `/admin`.

## Bot

- `/start`, `/proxy` – users pick count → country → proxies. Admins also see **🛠 Admin panel** and **🔄 Get now**.
- `/admin` – status, **get proxies now** (reports back in the same message when finished), pause/resume the 5-min schedule,
  add/remove channels (per-channel alive/found stats), restore removed ones.
- `/id` – shows your numeric Telegram id.

## Notes

- `channels.txt` is the base list; the admin panel adds/removes on top of it without touching the repo.
- Free Workers KV allows ~1000 writes/day; this uses ~300/day.
- Free Workers plan gives 10 ms CPU per request; the live test is I/O bound and should fit, otherwise use the paid plan.
- The workflow has no GitHub `schedule` on purpose (GitHub disables scheduled workflows after 60 days of inactivity). Only the Cloudflare cron triggers it.
- If it ever stops: check the GitHub token hasn't expired (set no expiry or renew it), then press the admin button; a failed trigger shows the GitHub error there.
