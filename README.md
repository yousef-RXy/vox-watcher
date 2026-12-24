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
