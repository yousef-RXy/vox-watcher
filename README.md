# vox-watcher

Multi-user Telegram bot that monitors VOX Cinemas Egypt showtimes and sends instant alerts when new dates, formats, or screening times appear. Built with TypeScript, Cheerio, Upstash Redis, and Vercel Serverless Functions.

## How It Works

Because `egy.voxcinemas.com` (behind Akamai) blocks/tarpits cloud datacenter IPs (AWS/Vercel, Azure/GitHub Actions), the app splits work cleanly across two pieces that share the same **Upstash Redis** database:

1. **Local PC Scheduler (`scripts/local-scheduler.ts`)** — Runs on your PC on a flexible schedule (`schedule.config.json`):
   - Fetches `egy.voxcinemas.com` directly from your local network.
   - Compares against the previous snapshot in **Upstash Redis** and updates the cached snapshot on every run.
   - If new showtimes match a subscriber's filters (and `Instant` alerts are ON), sends the alert **directly to Telegram** (does not call Vercel).
   - If any check fails or crashes, sends an error alert **only to `ADMIN_CHAT_ID`** on Telegram (with cooldown and recovery notification).
2. **Vercel Serverless Bot (`api/telegram.ts`)** — Runs 24/7 to handle interactive Telegram commands and inline buttons (`/menu`, `/now`, filters), reading the latest cached schedules from **Upstash Redis**.

## Features

- Multi-user subscriptions stored in Upstash Redis
- Inline button menu inside Telegram for toggling multiple branches, movies, and experiences
- Supported formats: `Standard`, `IMAX`, `MAX`, `4DX`, `GOLD`, `KIDS` (word-boundary matching prevents `MAX` from matching `IMAX`)
- Defaults to all branches, all movies, and all formats until filtered
- Instant change alerts when new showtimes appear + on-demand `/now` lookup
- Flexible local scheduler with live-reloaded `schedule.config.json` (seconds, minutes, hours, days, per-day overrides, and time windows)
- Admin-only Telegram error & recovery alerts via `ADMIN_CHAT_ID`
- Scrapes each unique VOX branch once per check cycle with timeouts, retries, and session cookie reuse
- Grouped Telegram output (Branch -> Date -> Movie) with automatic splitting for long messages
- Batched delivery (10 users per batch) with automatic cleanup on HTTP `403` blocked chats

## Project Structure

- `lib/vox.ts` — VOX scraper (with timeouts, retries, cookie jar), schedule diffing, per-user filtering, message formatting, Redis and Telegram helpers
- `api/telegram.ts` — Telegram webhook handler with inline button menu and text command fallback
- `api/check-vox.ts` — Core `runCheckCycle()` logic (also exposed as a protected HTTP endpoint)
- `api/subscribe.ts` — Private REST route for managing subscriptions with `ADMIN_SECRET` or `CRON_SECRET`
- `scripts/local-scheduler.ts` — Local PC daemon that runs `runCheckCycle()` according to `schedule.config.json` and sends admin error alerts
- `scripts/run-check.ts` — One-shot CLI runner for a single check cycle (`pnpm check`)
- `scripts/install-startup.ps1` / `scripts/uninstall-startup.ps1` — Install/remove the silent Windows startup background task
- `schedule.config.json` — Live-reloaded schedule configuration (intervals, weekday overrides, time windows, alert cooldown)
- `dev-bot.ts` — Local long-polling runner for testing without a webhook
- `test-vox.mjs` — Standalone scraper verification script

## Environment Variables

- `UPSTASH_REDIS_REST_URL` — Upstash Redis REST endpoint
- `UPSTASH_REDIS_REST_TOKEN` — Upstash Redis REST token
- `TELEGRAM_BOT_TOKEN` — Bot token from `@BotFather`
- `CRON_SECRET` — Bearer token required by `/api/check-vox` (and `/api/subscribe` if `ADMIN_SECRET` is unset)
- `TELEGRAM_WEBHOOK_SECRET` — Secret header verified by `/api/telegram`
- `ADMIN_CHAT_ID` — Your personal Telegram chat ID for error/recovery alerts from the local scheduler
- `ADMIN_SECRET` — Optional separate bearer token for `/api/subscribe`

## Local Scheduler Setup (Windows)

Install dependencies:

```bash
pnpm install
```

Create `.env` from `.env.example` and fill in your credentials (including `ADMIN_CHAT_ID`).

### Configure Schedule (`schedule.config.json`)

Changes are picked up automatically within 1 minute without restarting:

```json
{
  "timezone": "Africa/Cairo",
  "defaultInterval": "5m",
  "days": {
    "wednesday": "1m"
  },
  "windows": [],
  "errorAlertCooldown": "15m",
  "notifyOnRecovery": true
}
```

- **Intervals**: any number + unit — `s` (seconds), `m` (minutes), `h` (hours), `d` (days), e.g. `"30s"`, `"1m"`, `"5m"`, `"2h"`, `"1d"`.
- **`days`**: per-weekday overrides (`sunday`–`saturday`), e.g. `"wednesday": "1m"`.
- **`windows`**: optional time-range overrides (takes priority over `days` and `defaultInterval`), e.g.:
  ```json
  "windows": [
    { "days": ["wednesday"], "start": "10:00", "end": "23:00", "interval": "1m" }
  ]
  ```

### Run Commands

- **Single manual check**:
  ```powershell
  pnpm check
  ```
- **Run scheduler in terminal**:
  ```powershell
  pnpm scheduler
  ```
- **Install silent background task (auto-starts at Windows logon)**:
  ```powershell
  .\scripts\install-startup.ps1
  ```
  Logs are written to `logs/scheduler.log`.
- **Stop & remove background task**:
  ```powershell
  .\scripts\uninstall-startup.ps1
  ```

## Local Bot Development

To test Telegram interactions locally without a webhook:

```bash
pnpm exec tsx --env-file=.env dev-bot.ts
```

Type `check` in the terminal to trigger a manual scrape and alert cycle.

## Deployment (Vercel Telegram Webhook)

1. Push the repository to GitHub (keep `.env` out of version control).
2. Import it into Vercel and configure the environment variables without surrounding quotes.
3. Register the webhook once per bot:

```bash
curl -X POST "https://api.telegram.org/bot<TELEGRAM_BOT_TOKEN>/setWebhook" \
  -H "Content-Type: application/json" \
  -d '{
    "url": "https://<your-app>.vercel.app/api/telegram",
    "secret_token": "<TELEGRAM_WEBHOOK_SECRET>",
    "allowed_updates": ["message", "callback_query"]
  }'
```

4. Register the command menu once per bot:

```bash
curl -X POST "https://api.telegram.org/bot<TELEGRAM_BOT_TOKEN>/setMyCommands" \
  -H "Content-Type: application/json" \
  -d '{
    "commands": [
      { "command": "status", "description": "Open settings menu" },
      { "command": "now", "description": "Show matching showtimes now" },
      { "command": "cinema", "description": "Pick VOX branches" },
      { "command": "movies", "description": "Filter movies" },
      { "command": "exp", "description": "Filter experiences" },
      { "command": "alerts", "description": "Toggle instant change alerts" },
      { "command": "unavailable", "description": "Toggle full showtimes" },
      { "command": "subscribe", "description": "Subscribe to alerts" },
      { "command": "unsubscribe", "description": "Stop all alerts" }
    ]
  }'
```

## Telegram Commands

- `/start` or `/subscribe` — Subscribe and open the settings menu
- `/status` or `/menu` — Open the interactive button menu
- `/now` — Show matching showtimes right now (from the Redis cache updated by your PC)
- `/cinema` — Pick one or more branches (or pass comma-separated slugs, or `all`)
- `/movies` — Pick one or more movies (or pass comma-separated keywords, or `all`)
- `/exp` — Pick one or more formats (or pass comma-separated formats, or `all`)
- `/alerts` — Toggle instant change alerts
- `/unavailable` — Toggle sold-out or unavailable showtimes
- `/unsubscribe` or `/stop` — Remove your subscription
