import { Redis } from '@upstash/redis';
import * as cheerio from 'cheerio';

export const redis = new Redis({
  url: process.env.UPSTASH_REDIS_REST_URL!,
  token: process.env.UPSTASH_REDIS_REST_TOKEN!,
});

export const SUBS_KEY = 'vox:subscriptions';
export const ALL_CINEMAS = [
  'city-centre-almaza',
  'mall-of-egypt',
  'city-centre-alexandria',
];

const CINEMA_LABELS: Record<string, string> = {
  'city-centre-almaza': 'City Centre Almaza',
  'mall-of-egypt': 'Mall of Egypt',
  'city-centre-alexandria': 'City Centre Alexandria',
};

const SCHEDULE_KEY_PREFIX = 'vox:schedule:';
const KNOWN_MOVIES_KEY_PREFIX = 'vox:known_movies:';
const KNOWN_MOVIES_TTL_MS = 14 * 86_400_000;
const BASE_URL = 'https://egy.voxcinemas.com';

export type ShowtimeSlot = {
  time: string;
  available: boolean;
};

export type ScheduleEntry = {
  cinema: string;
  date: string;
  movie: string;
  experience: string;
  times: ShowtimeSlot[];
};

export type Subscription = {
  chatId: string;
  cinemas: string[];
  cinema?: string;
  movies: string[];
  experiences: string[];
  includeUnavailable: boolean;
  notifyOnChange: boolean;
  lastSentAt: number;
};

export class TelegramApiError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'TelegramApiError';
    this.status = status;
  }
}

export type InlineButton = {
  text: string;
  callback_data: string;
};

export function normalizeCinemas(sub: Partial<Subscription>): string[] {
  if (Array.isArray(sub.cinemas)) {
    return Array.from(
      new Set(sub.cinemas.map(c => c.trim().toLowerCase()).filter(Boolean)),
    );
  }
  if (typeof sub.cinema === 'string' && sub.cinema.trim()) {
    return [sub.cinema.trim().toLowerCase()];
  }
  return [];
}

export function resolveCinemas(sub: Subscription): string[] {
  return sub.cinemas.length > 0 ? sub.cinemas : ALL_CINEMAS;
}

export function normalizeSub(
  raw: Partial<Subscription> & { chatId: string },
): Subscription {
  return {
    chatId: String(raw.chatId),
    cinemas: normalizeCinemas(raw),
    movies: Array.isArray(raw.movies)
      ? raw.movies.map(m => m.trim().toLowerCase()).filter(Boolean)
      : [],
    experiences: Array.isArray(raw.experiences)
      ? raw.experiences.map(e => e.trim().toLowerCase()).filter(Boolean)
      : [],
    includeUnavailable: Boolean(raw.includeUnavailable),
    notifyOnChange: raw.notifyOnChange !== false,
    lastSentAt:
      typeof raw.lastSentAt === 'number' && Number.isFinite(raw.lastSentAt)
        ? raw.lastSentAt
        : 0,
  };
}

export async function getSub(chatId: string): Promise<Subscription | null> {
  const raw = await redis.hget<Subscription | string>(SUBS_KEY, chatId);
  if (!raw) return null;
  const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  return normalizeSub({ ...parsed, chatId });
}

export async function saveSub(sub: Subscription): Promise<void> {
  const clean = normalizeSub(sub);
  await redis.hset(SUBS_KEY, { [clean.chatId]: JSON.stringify(clean) });
}

export async function deleteSub(chatId: string): Promise<void> {
  await redis.hdel(SUBS_KEY, chatId);
}

export async function getAllSubs(): Promise<Subscription[]> {
  const raw =
    await redis.hgetall<Record<string, string | Subscription>>(SUBS_KEY);
  if (!raw) return [];
  return Object.entries(raw).map(([chatId, value]) => {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    return normalizeSub({ ...parsed, chatId });
  });
}

export function getCairoToday(): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());

  const year = parts.find(p => p.type === 'year')?.value ?? '1970';
  const month = parts.find(p => p.type === 'month')?.value ?? '01';
  const day = parts.find(p => p.type === 'day')?.value ?? '01';
  return `${year}-${month}-${day}`;
}

function parseTimeToMinutes(raw: string): number {
  const match = raw
    .trim()
    .toLowerCase()
    .match(/^(\d{1,2}):(\d{2})\s*(am|pm)$/);
  if (!match) return 0;
  let hour = Number(match[1]);
  const minute = Number(match[2]);
  const period = match[3];
  if (period === 'pm' && hour !== 12) hour += 12;
  if (period === 'am' && hour === 12) hour = 0;
  return hour * 60 + minute;
}

function sortSlots(slots: ShowtimeSlot[]): ShowtimeSlot[] {
  const seen = new Map<string, ShowtimeSlot>();
  for (const slot of slots) {
    const key = slot.time.toLowerCase();
    const existing = seen.get(key);
    if (!existing || (slot.available && !existing.available)) {
      seen.set(key, slot);
    }
  }
  return Array.from(seen.values()).sort(
    (a, b) => parseTimeToMinutes(a.time) - parseTimeToMinutes(b.time),
  );
}

function extractShowtimesFromHtml(
  html: string,
  cinema: string,
  date: string,
): ScheduleEntry[] {
  const $ = cheerio.load(html);
  const grouped = new Map<string, ScheduleEntry>();

  $('article').each((_, articleEl) => {
    const article = $(articleEl);
    const title = article.find('h2, h3').first().text().trim();
    if (!title) return;

    article.find('ol, ul').each((__, listEl) => {
      const list = $(listEl);
      if (list.find('ol, ul').length > 0) return;

      const slots: ShowtimeSlot[] = [];
      list.find('li').each((___, liEl) => {
        const li = $(liEl);
        const text = li.text().replace(/\s+/g, ' ').trim();
        const timeMatch = text.match(/\b\d{1,2}:\d{2}\s*(?:am|pm)\b/i);
        if (!timeMatch) return;

        const cls = (li.attr('class') ?? '').toLowerCase();
        const anchor = li.find('a').first();
        const hasLink = anchor.length > 0 && Boolean(anchor.attr('href'));
        const unavailable =
          cls.includes('unavailable') ||
          cls.includes('sold-out') ||
          cls.includes('disabled') ||
          !hasLink;

        slots.push({
          time: timeMatch[0].toLowerCase().replace(/\s+/g, ''),
          available: !unavailable,
        });
      });

      if (slots.length === 0) return;

      const expHeading =
        list.prevAll('h3, h4, strong, p').first().text().trim() ||
        list.parent().find('h3, h4, strong').first().text().trim();
      const experience =
        expHeading && expHeading !== title ? expHeading : 'Standard';

      const key = `${date}|${title.toLowerCase()}|${experience.toLowerCase()}`;
      const existing = grouped.get(key);
      if (existing) {
        existing.times = sortSlots([...existing.times, ...slots]);
      } else {
        grouped.set(key, {
          cinema,
          date,
          movie: title,
          experience,
          times: sortSlots(slots),
        });
      }
    });
  });

  return Array.from(grouped.values()).sort((a, b) => {
    const byDate = a.date.localeCompare(b.date);
    if (byDate !== 0) return byDate;
    const byMovie = a.movie.localeCompare(b.movie);
    if (byMovie !== 0) return byMovie;
    return a.experience.localeCompare(b.experience);
  });
}

function discoverFutureDates(
  html: string,
  todayKey: string,
): Array<{ date: string; queryParam: string }> {
  const $ = cheerio.load(html);
  const byDate = new Map<string, string>();
  $('a[href*="?d="], a[href*="&d="]').each((_, el) => {
    const href = $(el).attr('href') ?? '';
    const match = href.match(/[?&]d=(\d{8}|\d{4}-\d{2}-\d{2})/);
    if (!match) return;
    const raw = match[1];
    const formatted =
      raw.length === 8
        ? `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`
        : raw;
    if (formatted !== todayKey && !byDate.has(formatted)) {
      byDate.set(formatted, raw);
    }
  });
  return Array.from(byDate.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, queryParam]) => ({ date, queryParam }));
}

const FETCH_TIMEOUT_MS = 12_000;
const FETCH_MAX_ATTEMPTS = 2;
const FETCH_RETRY_DELAY_MS = 1_000;

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function mergeCookies(jar: Map<string, string>, headers: Headers): void {
  const setCookies =
    typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [];
  for (const raw of setCookies) {
    const pair = raw.split(';')[0]?.trim();
    if (!pair) continue;
    const eqIdx = pair.indexOf('=');
    if (eqIdx <= 0) continue;
    const name = pair.slice(0, eqIdx).trim();
    const value = pair.slice(eqIdx + 1).trim();
    if (name) jar.set(name, value);
  }
}

function formatCookieHeader(jar: Map<string, string>): string | undefined {
  if (jar.size === 0) return undefined;
  return Array.from(jar.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

async function fetchHtml(
  url: string,
  cookieJar: Map<string, string>,
  referer?: string,
): Promise<string> {
  let lastError: unknown;

  for (let attempt = 1; attempt <= FETCH_MAX_ATTEMPTS; attempt += 1) {
    try {
      const headers: Record<string, string> = {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        Accept:
          'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        'Cache-Control': 'no-cache',
        Pragma: 'no-cache',
        'Upgrade-Insecure-Requests': '1',
      };
      const cookie = formatCookieHeader(cookieJar);
      if (cookie) headers.Cookie = cookie;
      if (referer) headers.Referer = referer;

      const res = await fetch(url, {
        headers,
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });

      mergeCookies(cookieJar, res.headers);

      if (!res.ok) {
        const err = new Error(`VOX fetch failed (${res.status}) for ${url}`);
        if (res.status >= 500 || res.status === 429) {
          throw err;
        }
        throw Object.assign(err, { nonRetryable: true });
      }

      return await res.text();
    } catch (err) {
      lastError = err;
      const nonRetryable =
        typeof err === 'object' &&
        err !== null &&
        'nonRetryable' in err &&
        Boolean((err as { nonRetryable?: boolean }).nonRetryable);
      if (nonRetryable || attempt === FETCH_MAX_ATTEMPTS) {
        throw err;
      }
      await sleep(FETCH_RETRY_DELAY_MS * attempt);
    }
  }

  throw lastError;
}

export async function fetchCinemaSchedule(
  cinema: string,
): Promise<ScheduleEntry[]> {
  const todayKey = getCairoToday();
  const rootUrl = `${BASE_URL}/showtimes/${cinema}`;
  const cookieJar = new Map<string, string>();
  const rootHtml = await fetchHtml(rootUrl, cookieJar);

  const entries: ScheduleEntry[] = extractShowtimesFromHtml(
    rootHtml,
    cinema,
    todayKey,
  );
  const futureDates = discoverFutureDates(rootHtml, todayKey);

  for (const { date, queryParam } of futureDates) {
    const html = await fetchHtml(
      `${rootUrl}?d=${queryParam}`,
      cookieJar,
      rootUrl,
    );
    entries.push(...extractShowtimesFromHtml(html, cinema, date));
  }

  return entries;
}

export async function loadPreviousSchedule(
  cinema: string,
): Promise<ScheduleEntry[]> {
  const raw = await redis.get<ScheduleEntry[] | string>(
    `${SCHEDULE_KEY_PREFIX}${cinema}`,
  );
  if (!raw) return [];
  return typeof raw === 'string' ? JSON.parse(raw) : raw;
}

export async function saveScheduleSnapshot(
  cinema: string,
  entries: ScheduleEntry[],
): Promise<void> {
  await redis.set(`${SCHEDULE_KEY_PREFIX}${cinema}`, JSON.stringify(entries));
}

export async function getScheduleForCinema(
  cinema: string,
  forceRefresh: boolean,
): Promise<ScheduleEntry[]> {
  if (!forceRefresh) {
    const cached = await loadPreviousSchedule(cinema);
    if (cached.length > 0) return cached;
  }
  const fresh = await fetchCinemaSchedule(cinema);
  await saveScheduleSnapshot(cinema, fresh);
  return fresh;
}

export async function loadKnownMovies(
  cinema: string,
): Promise<Map<string, number>> {
  const raw = await redis.get<Record<string, number> | string>(
    `${KNOWN_MOVIES_KEY_PREFIX}${cinema}`,
  );
  const parsed: Record<string, number> = !raw
    ? {}
    : typeof raw === 'string'
      ? JSON.parse(raw)
      : raw;
  const cutoff = Date.now() - KNOWN_MOVIES_TTL_MS;
  const result = new Map<string, number>();
  for (const [movie, seenAt] of Object.entries(parsed)) {
    if (typeof seenAt === 'number' && seenAt >= cutoff) {
      result.set(movie.toLowerCase(), seenAt);
    }
  }
  return result;
}

export async function saveKnownMovies(
  cinema: string,
  known: Map<string, number>,
  entries: ScheduleEntry[],
): Promise<void> {
  const now = Date.now();
  const cutoff = now - KNOWN_MOVIES_TTL_MS;
  const obj: Record<string, number> = {};
  for (const [movie, seenAt] of known.entries()) {
    if (seenAt >= cutoff) obj[movie] = seenAt;
  }
  for (const entry of entries) {
    const key = entry.movie.trim().toLowerCase();
    if (key) obj[key] = now;
  }
  await redis.set(`${KNOWN_MOVIES_KEY_PREFIX}${cinema}`, JSON.stringify(obj));
}

export function diffNewMovies(
  previous: ScheduleEntry[],
  current: ScheduleEntry[],
  knownMovies?: Map<string, number>,
): ScheduleEntry[] {
  if (previous.length === 0 && (!knownMovies || knownMovies.size === 0)) {
    return [];
  }
  const seen = new Set<string>(
    previous.map(e => e.movie.trim().toLowerCase()),
  );
  if (knownMovies) {
    for (const movie of knownMovies.keys()) {
      seen.add(movie.toLowerCase());
    }
  }
  return current.filter(
    entry => !seen.has(entry.movie.trim().toLowerCase()),
  );
}

export function diffSchedules(
  previous: ScheduleEntry[],
  current: ScheduleEntry[],
): ScheduleEntry[] {
  const prevKeys = new Set<string>();
  for (const entry of previous) {
    for (const slot of entry.times) {
      prevKeys.add(
        `${entry.date}|${entry.movie.toLowerCase()}|${entry.experience.toLowerCase()}|${slot.time.toLowerCase()}|${slot.available ? 1 : 0}`,
      );
    }
  }

  const added: ScheduleEntry[] = [];
  for (const entry of current) {
    const newSlots = entry.times.filter(slot => {
      const key = `${entry.date}|${entry.movie.toLowerCase()}|${entry.experience.toLowerCase()}|${slot.time.toLowerCase()}|${slot.available ? 1 : 0}`;
      return !prevKeys.has(key);
    });
    if (newSlots.length > 0) {
      added.push({ ...entry, times: newSlots });
    }
  }

  return added;
}

export function filterSchedule(
  entries: ScheduleEntry[],
  sub: Subscription,
): ScheduleEntry[] {
  const movieFilters = sub.movies.map(m => m.toLowerCase());
  const expFilters = sub.experiences.map(e => e.toLowerCase());

  const result: ScheduleEntry[] = [];
  for (const entry of entries) {
    if (movieFilters.length > 0) {
      const titleLower = entry.movie.toLowerCase();
      if (!movieFilters.some(kw => titleLower.includes(kw))) continue;
    }

    if (expFilters.length > 0) {
      const expLower = entry.experience.toLowerCase();
      const matched = expFilters.some(kw => {
        const escaped = kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return new RegExp(`\\b${escaped}\\b`, 'i').test(expLower);
      });
      if (!matched) continue;
    }

    const times = sub.includeUnavailable
      ? entry.times
      : entry.times.filter(t => t.available);
    if (times.length === 0) continue;

    result.push({ ...entry, times });
  }

  return result;
}

export function formatShowtimesMessage(
  cinema: string,
  entries: ScheduleEntry[],
): string {
  const label = CINEMA_LABELS[cinema] ?? cinema;
  const byDate = new Map<string, Map<string, ScheduleEntry[]>>();

  for (const entry of entries) {
    let moviesMap = byDate.get(entry.date);
    if (!moviesMap) {
      moviesMap = new Map<string, ScheduleEntry[]>();
      byDate.set(entry.date, moviesMap);
    }
    const list = moviesMap.get(entry.movie) ?? [];
    list.push(entry);
    moviesMap.set(entry.movie, list);
  }

  const lines: string[] = [label, `${BASE_URL}/showtimes/${cinema}`];

  for (const [date, moviesMap] of byDate.entries()) {
    lines.push('');
    lines.push(date);
    for (const [movie, items] of moviesMap.entries()) {
      lines.push(movie);
      for (const item of items) {
        const times = item.times
          .map(t => (t.available ? t.time : `${t.time} (full)`))
          .join(', ');
        lines.push(`  ${item.experience}: ${times}`);
      }
    }
  }

  return lines.join('\n');
}

export function splitTelegramMessage(text: string, maxLen = 3900): string[] {
  if (text.length <= maxLen) return [text];
  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > maxLen) {
    let cut = remaining.lastIndexOf('\n\n', maxLen);
    if (cut < 1) cut = remaining.lastIndexOf('\n', maxLen);
    if (cut < 1) cut = maxLen;
    chunks.push(remaining.slice(0, cut).trim());
    remaining = remaining.slice(cut).trim();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

export async function callTelegramApi(
  method: string,
  payload: Record<string, unknown>,
): Promise<unknown> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) {
    throw new Error('TELEGRAM_BOT_TOKEN is not set');
  }

  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new TelegramApiError(
      res.status,
      `Telegram ${method} failed (${res.status}): ${body}`,
    );
  }

  return res.json();
}

export async function sendTelegramMessage(
  chatId: string,
  text: string,
): Promise<void> {
  await callTelegramApi('sendMessage', {
    chat_id: chatId,
    text,
    disable_web_page_preview: true,
  });
}

export async function sendTelegramWithButtons(
  chatId: string,
  text: string,
  buttons: InlineButton[][],
): Promise<void> {
  await callTelegramApi('sendMessage', {
    chat_id: chatId,
    text,
    disable_web_page_preview: true,
    reply_markup: { inline_keyboard: buttons },
  });
}

export async function editTelegramMessage(
  chatId: string,
  messageId: number,
  text: string,
  buttons: InlineButton[][],
): Promise<void> {
  await callTelegramApi('editMessageText', {
    chat_id: chatId,
    message_id: messageId,
    text,
    disable_web_page_preview: true,
    reply_markup: { inline_keyboard: buttons },
  });
}

export async function answerCallback(callbackQueryId: string): Promise<void> {
  try {
    await callTelegramApi('answerCallbackQuery', {
      callback_query_id: callbackQueryId,
    });
  } catch (err) {
    if (err instanceof TelegramApiError && err.status === 400) {
      return;
    }
    throw err;
  }
}
