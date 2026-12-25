import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runCheckCycle } from '../api/check-vox.js';
import { sendTelegramMessage, type ScheduleEntry } from '../lib/vox.js';

type TimeWindowRule = {
  days?: string[];
  start: string;
  end: string;
  interval: string;
};

type ScheduleConfig = {
  timezone: string;
  defaultInterval: string;
  days?: Record<string, string>;
  windows?: TimeWindowRule[];
  errorAlertCooldown?: string;
  notifyOnRecovery?: boolean;
};

const CONFIG_PATH = path.resolve(process.cwd(), 'schedule.config.json');
const LOG_DIR = path.resolve(process.cwd(), 'logs');
const LOG_PATH = path.join(LOG_DIR, 'scheduler.log');
const MAX_SLEEP_SLICE_MS = 60_000;

const DEFAULT_CONFIG: ScheduleConfig = {
  timezone: 'Africa/Cairo',
  defaultInterval: '5m',
  days: { wednesday: '1m' },
  windows: [],
  errorAlertCooldown: '15m',
  notifyOnRecovery: true,
};

export function parseDurationMs(raw: string): number {
  const match = raw
    .trim()
    .toLowerCase()
    .match(/^(\d+(?:\.\d+)?)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)$/);

  if (!match) {
    throw new Error(
      `Invalid duration "${raw}". Use values like "30s", "1m", "5m", "2h", or "1d".`,
    );
  }

  const value = Number(match[1]);
  const unit = match[2];
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`Duration must be greater than 0: "${raw}"`);
  }

  if (unit.startsWith('s')) return Math.round(value * 1000);
  if (unit.startsWith('m')) return Math.round(value * 60_000);
  if (unit.startsWith('h')) return Math.round(value * 3_600_000);
  return Math.round(value * 86_400_000);
}

function parseClockMinutes(hhmm: string): number {
  const match = hhmm.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return -1;
  const h = Number(match[1]);
  const m = Number(match[2]);
  if (h < 0 || h > 23 || m < 0 || m > 59) return -1;
  return h * 60 + m;
}

function getZonedDayAndMinutes(
  date: Date,
  timeZone: string,
): { weekday: string; minutes: number } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'long',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);

  const weekday = (
    parts.find(p => p.type === 'weekday')?.value ?? 'monday'
  ).toLowerCase();
  const hour = Number(parts.find(p => p.type === 'hour')?.value ?? '0');
  const minute = Number(parts.find(p => p.type === 'minute')?.value ?? '0');
  return { weekday, minutes: hour * 60 + minute };
}

function isWithinWindow(
  currentMinutes: number,
  startMinutes: number,
  endMinutes: number,
): boolean {
  if (startMinutes < 0 || endMinutes < 0) return false;
  if (startMinutes <= endMinutes) {
    return currentMinutes >= startMinutes && currentMinutes <= endMinutes;
  }
  return currentMinutes >= startMinutes || currentMinutes <= endMinutes;
}

function resolveActiveInterval(
  config: ScheduleConfig,
  now: Date,
): { intervalMs: number; label: string } {
  const { weekday, minutes } = getZonedDayAndMinutes(
    now,
    config.timezone || 'Africa/Cairo',
  );

  for (const win of config.windows ?? []) {
    const days = (win.days ?? []).map(d => d.trim().toLowerCase());
    if (days.length > 0 && !days.includes(weekday)) continue;
    const startMin = parseClockMinutes(win.start);
    const endMin = parseClockMinutes(win.end);
    if (isWithinWindow(minutes, startMin, endMin)) {
      return {
        intervalMs: parseDurationMs(win.interval),
        label: `window(${win.start}-${win.end})=${win.interval}`,
      };
    }
  }

  if (config.days) {
    for (const [dayKey, val] of Object.entries(config.days)) {
      if (dayKey.trim().toLowerCase() === weekday && val) {
        return {
          intervalMs: parseDurationMs(val),
          label: `${weekday}=${val}`,
        };
      }
    }
  }

  return {
    intervalMs: parseDurationMs(config.defaultInterval),
    label: `default=${config.defaultInterval}`,
  };
}

function loadConfig(fallback: ScheduleConfig): {
  config: ScheduleConfig;
  error?: string;
} {
  try {
    const raw = fs.readFileSync(CONFIG_PATH, 'utf8');
    const parsed = JSON.parse(raw) as ScheduleConfig;
    parseDurationMs(parsed.defaultInterval);
    if (parsed.errorAlertCooldown) {
      parseDurationMs(parsed.errorAlertCooldown);
    }
    return { config: parsed };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { config: fallback, error: `Config error: ${msg}` };
  }
}

function logLine(level: 'INFO' | 'ERROR', message: string): void {
  const line = `[${new Date().toISOString()}] [${level}] ${message}`;
  if (level === 'ERROR') console.error(line);
  else console.log(line);

  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    fs.appendFileSync(LOG_PATH, `${line}\n`, 'utf8');
  } catch {
    // Ignore log file write errors
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function notifyAdmin(text: string): Promise<void> {
  const adminChatId = process.env.ADMIN_CHAT_ID?.trim();
  if (!adminChatId) return;
  try {
    await sendTelegramMessage(adminChatId, text);
  } catch (err) {
    logLine(
      'ERROR',
      `Failed to send admin Telegram alert: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

async function invokeLocalHook(
  cinema: string,
  added: ScheduleEntry[],
): Promise<void> {
  const hookSetting = process.env.ON_NEW_SHOWTIMES_HOOK?.trim();
  if (!hookSetting) return;
  const resolved = path.resolve(process.cwd(), hookSetting);
  if (!fs.existsSync(resolved)) return;
  const mod = (await import(pathToFileURL(resolved).href)) as {
    default?: (payload: {
      cinema: string;
      added: ScheduleEntry[];
    }) => Promise<void> | void;
  };
  if (typeof mod.default === 'function') {
    await mod.default({ cinema, added });
  }
}

async function main(): Promise<void> {
  let activeConfig = DEFAULT_CONFIG;
  let lastRunAt = 0;
  let lastErrorAlertAt = 0;
  let inErrorState = false;

  const loaded = loadConfig(activeConfig);
  activeConfig = loaded.config;
  if (loaded.error) {
    logLine('ERROR', loaded.error);
  }

  const adminId = process.env.ADMIN_CHAT_ID?.trim();
  logLine(
    'INFO',
    `Local VOX scheduler started (admin alerts: ${adminId ? `chat ${adminId}` : 'disabled — set ADMIN_CHAT_ID in .env'})`,
  );

  while (true) {
    const refreshed = loadConfig(activeConfig);
    activeConfig = refreshed.config;
    if (refreshed.error) {
      logLine('ERROR', refreshed.error);
    }

    const now = new Date();
    const { intervalMs, label } = resolveActiveInterval(activeConfig, now);
    const elapsed = Date.now() - lastRunAt;

    if (lastRunAt === 0 || elapsed >= intervalMs) {
      lastRunAt = Date.now();
      const cooldownMs = activeConfig.errorAlertCooldown
        ? parseDurationMs(activeConfig.errorAlertCooldown)
        : 15 * 60_000;

      try {
        const result = await runCheckCycle({
          onNewShowtimes: invokeLocalHook,
        });
        logLine(
          'INFO',
          `Check done (${label}): checked=${result.cinemasChecked}, failed=${result.failedCinemas.length}, users=${result.usersChecked}, alerts=${result.alertsSent}`,
        );

        if (result.failedCinemas.length > 0) {
          const details = result.failedCinemas
            .map(f => `- ${f.cinema}: ${f.error}`)
            .join('\n');
          logLine('ERROR', `Cinema check failures:\n${details}`);
          inErrorState = true;

          if (Date.now() - lastErrorAlertAt >= cooldownMs) {
            lastErrorAlertAt = Date.now();
            await notifyAdmin(
              `VOX Watcher error (${label}):\n${details}`,
            );
          }
        } else if (inErrorState) {
          inErrorState = false;
          if (activeConfig.notifyOnRecovery !== false) {
            await notifyAdmin(
              `VOX Watcher recovered (${label}): checked ${result.cinemasChecked} cinema(s) with 0 errors.`,
            );
          }
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        logLine('ERROR', `Uncaught check error: ${message}`);
        inErrorState = true;

        if (Date.now() - lastErrorAlertAt >= cooldownMs) {
          lastErrorAlertAt = Date.now();
          await notifyAdmin(`VOX Watcher crashed (${label}):\n${message}`);
        }
      }
    }

    const nextCheck = resolveActiveInterval(activeConfig, new Date());
    const remaining = Math.max(
      1_000,
      nextCheck.intervalMs - (Date.now() - lastRunAt),
    );
    await sleep(Math.min(remaining, MAX_SLEEP_SLICE_MS));
  }
}

void main();
