# vox-watcher

Multi-user Telegram bot that monitors VOX Cinemas Egypt showtimes and sends tailored alerts when new dates, formats, or screening times appear. Built with TypeScript, Cheerio, Upstash Redis, and Vercel Serverless Functions.

## Features

- Multi-user subscriptions stored in Upstash Redis
- Inline button menu inside Telegram for toggling multiple branches, movies, and experiences
- Supported formats: `Standard`, `IMAX`, `MAX`, `4DX`, `GOLD`, `KIDS` (word-boundary matching prevents `MAX` from matching `IMAX`)
- Defaults to all branches, all movies, and all formats until filtered
- Instant change alerts and optional periodic digests per user
- Scrapes each unique VOX branch once per check cycle and evaluates every user's rules against the cached snapshot
- Grouped Telegram output (Branch -> Date -> Movie) with automatic splitting for long messages
- Batched delivery (10 users per batch) with automatic cleanup on HTTP `403` blocked chats
- Protected `/api/check-vox` and `/api/subscribe` endpoints

## Project Structure

- `lib/vox.ts` — VOX scraper, schedule diffing, per-user filtering, message formatting, Redis and Telegram helpers
- `api/telegram.ts` — Telegram webhook handler with inline button menu and text command fallback
- `api/check-vox.ts` — Scheduled check endpoint triggered by cron-job.org
- `api/subscribe.ts` — Private REST route for managing subscriptions with `ADMIN_SECRET` or `CRON_SECRET`
- `dev-bot.ts` — Local long-polling runner for testing without a webhook or cron
- `test-vox.mjs` — Standalone scraper verification script

## Environment Variables

- `UPSTASH_REDIS_REST_URL` — Upstash Redis REST endpoint
- `UPSTASH_REDIS_REST_TOKEN` — Upstash Redis REST token
- `TELEGRAM_BOT_TOKEN` — Bot token from `@BotFather`
- `CRON_SECRET` — Bearer token required by `/api/check-vox` (and `/api/subscribe` if `ADMIN_SECRET` is unset)
- `TELEGRAM_WEBHOOK_SECRET` — Secret header verified by `/api/telegram`
- `ADMIN_SECRET` — Optional separate bearer token for `/api/subscribe`

## Local Development

Install dependencies:

```bash
pnpm install
```

Create `.env` from `.env.example` and fill in your credentials, then start the polling runner:

```bash
pnpm exec tsx --env-file=.env dev-bot.ts
```

Type `check` in the terminal to trigger a manual scrape and alert cycle.

## Deployment

1. Push the repository to GitHub (keep `.env` out of version control).
2. Import it into Vercel and configure the environment variables without surrounding quotes.
3. Register the webhook once per bot:

```bash
curl -X POST "[https://api.telegram.org/bot](https://api.telegram.org/bot)<TELEGRAM_BOT_TOKEN>/setWebhook" \
  -H "Content-Type: application/json" \
  -d '{
    "url": "https://<your-app>.vercel.app/api/telegram",
    "secret_token": "<TELEGRAM_WEBHOOK_SECRET>",
    "allowed_updates": ["message", "callback_query"]
  }'
```

4. Register the command menu once per bot:

```bash
curl -X POST "[https://api.telegram.org/bot](https://api.telegram.org/bot)<TELEGRAM_BOT_TOKEN>/setMyCommands" \
  -H "Content-Type: application/json" \
  -d '{
    "commands": [
      { "command": "status", "description": "Open settings menu" },
      { "command": "now", "description": "Show matching showtimes now" },
      { "command": "cinema", "description": "Pick VOX branches" },
      { "command": "movies", "description": "Filter movies" },
      { "command": "exp", "description": "Filter experiences" },
      { "command": "every", "description": "Set digest interval" },
      { "command": "alerts", "description": "Toggle instant change alerts" },
      { "command": "unavailable", "description": "Toggle full showtimes" },
      { "command": "subscribe", "description": "Subscribe to alerts" },
      { "command": "unsubscribe", "description": "Stop all alerts" }
    ]
  }'
```

5. Schedule `GET https://<your-app>.vercel.app/api/check-vox` every 5 minutes on `cron-job.org` with header `Authorization: Bearer <CRON_SECRET>`.

## Telegram Commands

- `/start` or `/subscribe` — Subscribe and open the settings menu
- `/status` or `/menu` — Open the interactive button menu
- `/now` — Show matching showtimes right now
- `/cinema` — Pick one or more branches (or pass comma-separated slugs, or `all`)
- `/movies` — Pick one or more movies (or pass comma-separated keywords, or `all`)
- `/exp` — Pick one or more formats (or pass comma-separated formats, or `all`)
- `/every` — Set periodic digest interval (for example `15m`, `2h`, or `off`)
- `/alerts` — Toggle instant change alerts
- `/unavailable` — Toggle sold-out or unavailable showtimes
- `/unsubscribe` or `/stop` — Remove your subscription
