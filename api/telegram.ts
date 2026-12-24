import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  answerCallback,
  deleteSub,
  editTelegramMessage,
  filterSchedule,
  formatShowtimesMessage,
  getScheduleForCinema,
  getSub,
  redis,
  resolveCinemas,
  saveSub,
  sendTelegramMessage,
  sendTelegramWithButtons,
  splitTelegramMessage,
  type InlineButton,
  type Subscription,
} from '../lib/vox.js';

const CINEMA_OPTIONS = [
  { label: 'Almaza', value: 'city-centre-almaza' },
  { label: 'Mall of Egypt', value: 'mall-of-egypt' },
  { label: 'Alexandria', value: 'city-centre-alexandria' },
];

const EXPERIENCE_OPTIONS = [
  { label: 'Standard', value: 'standard' },
  { label: 'IMAX', value: 'imax' },
  { label: 'MAX', value: 'max' },
  { label: '4DX', value: '4dx' },
  { label: 'GOLD', value: 'gold' },
  { label: 'KIDS', value: 'kids' },
];

const INTERVAL_OPTIONS = [
  { label: 'Off', value: 0 },
  { label: '5m', value: 5 },
  { label: '15m', value: 15 },
  { label: '30m', value: 30 },
  { label: '1h', value: 60 },
  { label: '2h', value: 120 },
  { label: '6h', value: 360 },
];

const MOVIE_CACHE_PREFIX = 'vox:movies_idx:';

type TelegramUpdate = {
  message?: {
    chat: { id: number };
    text?: string;
  };
  callback_query?: {
    id: string;
    data?: string;
    message?: {
      chat: { id: number };
      message_id: number;
    };
  };
};

function normalizeList(raw: string): string[] {
  return Array.from(
    new Set(
      raw
        .split(',')
        .map(s => s.trim().toLowerCase())
        .filter(Boolean),
    ),
  );
}

function toggleValue(list: string[], value: string): string[] {
  const target = value.toLowerCase();
  const exists = list.some(item => item.toLowerCase() === target);
  if (exists) {
    return list.filter(item => item.toLowerCase() !== target);
  }
  return [...list, target];
}

function mark(label: string, active: boolean): string {
  return active ? `[${label}]` : label;
}

function defaultSub(chatId: string): Subscription {
  return {
    chatId,
    cinemas: [],
    movies: [],
    experiences: [],
    includeUnavailable: false,
    notifyOnChange: true,
    intervalMinutes: 0,
    lastSentAt: 0,
  };
}

function statusText(sub: Subscription): string {
  return [
    'Your current settings:',
    `Cinemas: ${sub.cinemas.length ? sub.cinemas.join(', ') : 'All'}`,
    `Movies: ${sub.movies.length ? sub.movies.join(', ') : 'All'}`,
    `Experiences: ${sub.experiences.length ? sub.experiences.join(', ') : 'All'}`,
    `Include unavailable: ${sub.includeUnavailable ? 'on' : 'off'}`,
    `Instant change alerts: ${sub.notifyOnChange ? 'on' : 'off'}`,
    `Digest interval: ${sub.intervalMinutes > 0 ? `every ${sub.intervalMinutes} min` : 'off'}`,
  ].join('\n');
}

function mainMenuKeyboard(sub: Subscription): InlineButton[][] {
  return [
    [
      { text: 'Cinemas', callback_data: 'menu:cinema' },
      { text: 'Movies', callback_data: 'menu:movies' },
    ],
    [
      { text: 'Experiences', callback_data: 'menu:exp' },
      { text: 'Digest Interval', callback_data: 'menu:every' },
    ],
    [
      {
        text: `Unavailable: ${sub.includeUnavailable ? 'ON' : 'OFF'}`,
        callback_data: 'toggle:unavail',
      },
      {
        text: `Instant: ${sub.notifyOnChange ? 'ON' : 'OFF'}`,
        callback_data: 'toggle:alerts',
      },
    ],
    [
      { text: 'Showtimes Now', callback_data: 'action:now' },
      { text: 'Unsubscribe', callback_data: 'action:unsub' },
    ],
  ];
}

function cinemaKeyboard(sub: Subscription): InlineButton[][] {
  const row = CINEMA_OPTIONS.map(opt => ({
    text: mark(opt.label, sub.cinemas.includes(opt.value)),
    callback_data: `cinema:${opt.value}`,
  }));
  return [
    row,
    [
      {
        text: mark('All', sub.cinemas.length === 0),
        callback_data: 'cinema:clear',
      },
      { text: 'Done', callback_data: 'menu:main' },
    ],
  ];
}

function experiencesKeyboard(sub: Subscription): InlineButton[][] {
  const active = sub.experiences.map(e => e.toLowerCase());
  return [
    EXPERIENCE_OPTIONS.slice(0, 3).map(opt => ({
      text: mark(opt.label, active.includes(opt.value)),
      callback_data: `exp:${opt.value}`,
    })),
    EXPERIENCE_OPTIONS.slice(3).map(opt => ({
      text: mark(opt.label, active.includes(opt.value)),
      callback_data: `exp:${opt.value}`,
    })),
    [
      { text: mark('All', active.length === 0), callback_data: 'exp:clear' },
      { text: 'Done', callback_data: 'menu:main' },
    ],
  ];
}

function intervalKeyboard(sub: Subscription): InlineButton[][] {
  return [
    INTERVAL_OPTIONS.slice(0, 4).map(opt => ({
      text: mark(opt.label, sub.intervalMinutes === opt.value),
      callback_data: `every:${opt.value}`,
    })),
    INTERVAL_OPTIONS.slice(4).map(opt => ({
      text: mark(opt.label, sub.intervalMinutes === opt.value),
      callback_data: `every:${opt.value}`,
    })),
    [{ text: 'Back', callback_data: 'menu:main' }],
  ];
}

function movieCacheKey(cinemas: string[]): string {
  return `${MOVIE_CACHE_PREFIX}${[...cinemas].sort().join('+')}`;
}

async function getMovieTitles(cinemas: string[]): Promise<string[]> {
  const schedules = await Promise.all(
    cinemas.map(cinema => getScheduleForCinema(cinema, false)),
  );
  const titles = Array.from(
    new Set(
      schedules
        .flat()
        .map(entry => entry.movie.trim())
        .filter(Boolean),
    ),
  ).sort((a, b) => a.localeCompare(b));

  await redis.set(movieCacheKey(cinemas), JSON.stringify(titles), { ex: 3600 });
  return titles;
}

async function loadMovieIndex(cinemas: string[]): Promise<string[]> {
  const raw = await redis.get<string[] | string>(movieCacheKey(cinemas));
  if (raw) {
    return typeof raw === 'string' ? JSON.parse(raw) : raw;
  }
  return getMovieTitles(cinemas);
}

function shortMovieLabel(title: string): string {
  return title.length > 26 ? `${title.slice(0, 23)}...` : title;
}

async function moviesKeyboard(
  sub: Subscription,
): Promise<{ text: string; buttons: InlineButton[][] }> {
  const titles = await getMovieTitles(resolveCinemas(sub));
  if (titles.length === 0) {
    return {
      text: 'No movies found in the schedule yet. Try /movies <keyword>.',
      buttons: [[{ text: 'Back', callback_data: 'menu:main' }]],
    };
  }

  const active = sub.movies.map(m => m.toLowerCase());
  const rows: InlineButton[][] = titles.slice(0, 20).map((title, idx) => [
    {
      text: mark(shortMovieLabel(title), active.includes(title.toLowerCase())),
      callback_data: `movie:${idx}`,
    },
  ]);

  rows.push([
    { text: mark('All', active.length === 0), callback_data: 'movie:clear' },
    { text: 'Done', callback_data: 'menu:main' },
  ]);

  return {
    text: 'Tap movies to toggle multiple (or use /movies keyword1, keyword2):',
    buttons: rows,
  };
}

async function sendMainMenu(
  chatId: string,
  sub: Subscription,
  messageId?: number,
): Promise<void> {
  const text = statusText(sub);
  const buttons = mainMenuKeyboard(sub);
  if (messageId) {
    await editTelegramMessage(chatId, messageId, text, buttons);
  } else {
    await sendTelegramWithButtons(chatId, text, buttons);
  }
}

async function handleNow(chatId: string, sub: Subscription): Promise<void> {
  const branches = resolveCinemas(sub);
  let sentAny = false;

  for (const cinema of branches) {
    const schedule = await getScheduleForCinema(cinema, false);
    const filtered = filterSchedule(schedule, sub);
    if (filtered.length === 0) continue;

    sentAny = true;
    const chunks = splitTelegramMessage(
      formatShowtimesMessage(cinema, filtered),
    );
    for (let i = 0; i < chunks.length; i += 1) {
      const isLast = i === chunks.length - 1;
      if (isLast) {
        await sendTelegramWithButtons(chatId, chunks[i], [
          [{ text: 'Edit Filters', callback_data: 'menu:main' }],
        ]);
      } else {
        await sendTelegramMessage(chatId, chunks[i]);
      }
    }
  }

  if (!sentAny) {
    await sendTelegramWithButtons(
      chatId,
      'No showtimes currently match your filters.',
      [[{ text: 'Edit Filters', callback_data: 'menu:main' }]],
    );
  }
}

export async function handleTelegramUpdate(
  update: TelegramUpdate,
): Promise<void> {
  if (update.callback_query) {
    const cb = update.callback_query;
    const chatId = cb.message ? String(cb.message.chat.id) : '';
    const messageId = cb.message?.message_id;
    const data = cb.data ?? '';

    await answerCallback(cb.id);
    if (!chatId || !messageId) return;

    let sub = await getSub(chatId);
    if (!sub) {
      if (data === 'action:sub') {
        sub = defaultSub(chatId);
        await saveSub(sub);
        await sendMainMenu(chatId, sub, messageId);
        return;
      }
      await sendTelegramWithButtons(chatId, 'You are not subscribed yet.', [
        [{ text: 'Subscribe', callback_data: 'action:sub' }],
      ]);
      return;
    }

    if (data === 'menu:main') {
      await sendMainMenu(chatId, sub, messageId);
      return;
    }

    if (data === 'menu:cinema') {
      await editTelegramMessage(
        chatId,
        messageId,
        'Tap VOX branches to toggle multiple:',
        cinemaKeyboard(sub),
      );
      return;
    }

    if (data === 'menu:exp') {
      await editTelegramMessage(
        chatId,
        messageId,
        'Tap experiences to toggle multiple:',
        experiencesKeyboard(sub),
      );
      return;
    }

    if (data === 'menu:movies') {
      const view = await moviesKeyboard(sub);
      await editTelegramMessage(chatId, messageId, view.text, view.buttons);
      return;
    }

    if (data === 'menu:every') {
      await editTelegramMessage(
        chatId,
        messageId,
        'Pick periodic digest interval:',
        intervalKeyboard(sub),
      );
      return;
    }

    if (data === 'cinema:clear') {
      sub.cinemas = [];
      await saveSub(sub);
      await editTelegramMessage(
        chatId,
        messageId,
        'Tap VOX branches to toggle multiple:',
        cinemaKeyboard(sub),
      );
      return;
    }

    if (data.startsWith('cinema:')) {
      sub.cinemas = toggleValue(sub.cinemas, data.slice('cinema:'.length));
      await saveSub(sub);
      await editTelegramMessage(
        chatId,
        messageId,
        'Tap VOX branches to toggle multiple:',
        cinemaKeyboard(sub),
      );
      return;
    }

    if (data === 'exp:clear') {
      sub.experiences = [];
      await saveSub(sub);
      await editTelegramMessage(
        chatId,
        messageId,
        'Tap experiences to toggle multiple:',
        experiencesKeyboard(sub),
      );
      return;
    }

    if (data.startsWith('exp:')) {
      sub.experiences = toggleValue(sub.experiences, data.slice('exp:'.length));
      await saveSub(sub);
      await editTelegramMessage(
        chatId,
        messageId,
        'Tap experiences to toggle multiple:',
        experiencesKeyboard(sub),
      );
      return;
    }

    if (data === 'movie:clear') {
      sub.movies = [];
      await saveSub(sub);
      const view = await moviesKeyboard(sub);
      await editTelegramMessage(chatId, messageId, view.text, view.buttons);
      return;
    }

    if (data.startsWith('movie:')) {
      const idx = Number(data.slice('movie:'.length));
      const titles = await loadMovieIndex(resolveCinemas(sub));
      const title = titles[idx];
      if (title) {
        sub.movies = toggleValue(sub.movies, title);
        await saveSub(sub);
      }
      const view = await moviesKeyboard(sub);
      await editTelegramMessage(chatId, messageId, view.text, view.buttons);
      return;
    }

    if (data.startsWith('every:')) {
      sub.intervalMinutes = Number(data.slice('every:'.length)) || 0;
      await saveSub(sub);
      await editTelegramMessage(
        chatId,
        messageId,
        'Pick periodic digest interval:',
        intervalKeyboard(sub),
      );
      return;
    }

    if (data === 'toggle:unavail') {
      sub.includeUnavailable = !sub.includeUnavailable;
      await saveSub(sub);
      await sendMainMenu(chatId, sub, messageId);
      return;
    }

    if (data === 'toggle:alerts') {
      sub.notifyOnChange = !sub.notifyOnChange;
      await saveSub(sub);
      await sendMainMenu(chatId, sub, messageId);
      return;
    }

    if (data === 'action:now') {
      await handleNow(chatId, sub);
      return;
    }

    if (data === 'action:unsub') {
      await deleteSub(chatId);
      await editTelegramMessage(
        chatId,
        messageId,
        'Unsubscribed. Send /subscribe to join again.',
        [],
      );
      return;
    }

    return;
  }

  const msg = update.message;
  if (!msg?.text) return;

  const chatId = String(msg.chat.id);
  const text = msg.text.trim();
  const [rawCmd, ...rest] = text.split(/\s+/);
  const cmd = rawCmd.split('@')[0].toLowerCase();
  const arg = rest.join(' ').trim();

  if (cmd === '/start' || cmd === '/subscribe') {
    const existing = await getSub(chatId);
    const sub = existing ?? defaultSub(chatId);
    if (!existing) await saveSub(sub);
    await sendMainMenu(chatId, sub);
    return;
  }

  const sub = await getSub(chatId);
  if (!sub) {
    await sendTelegramWithButtons(
      chatId,
      'You are not subscribed yet. Tap Subscribe or send /subscribe.',
      [[{ text: 'Subscribe', callback_data: 'action:sub' }]],
    );
    return;
  }

  if (cmd === '/status' || cmd === '/menu' || cmd === '/help') {
    await sendMainMenu(chatId, sub);
    return;
  }

  if (cmd === '/stop' || cmd === '/unsubscribe') {
    await deleteSub(chatId);
    await sendTelegramWithButtons(chatId, 'Unsubscribed.', [
      [{ text: 'Subscribe', callback_data: 'action:sub' }],
    ]);
    return;
  }

  if (cmd === '/now') {
    await handleNow(chatId, sub);
    return;
  }

  if (cmd === '/movies') {
    if (!arg) {
      const view = await moviesKeyboard(sub);
      await sendTelegramWithButtons(chatId, view.text, view.buttons);
      return;
    }
    sub.movies =
      arg.toLowerCase() === 'clear' || arg.toLowerCase() === 'all'
        ? []
        : normalizeList(arg);
    await saveSub(sub);
    await sendMainMenu(chatId, sub);
    return;
  }

  if (cmd === '/exp') {
    if (!arg) {
      await sendTelegramWithButtons(
        chatId,
        'Tap experiences to toggle multiple:',
        experiencesKeyboard(sub),
      );
      return;
    }
    sub.experiences =
      arg.toLowerCase() === 'clear' || arg.toLowerCase() === 'all'
        ? []
        : normalizeList(arg);
    await saveSub(sub);
    await sendMainMenu(chatId, sub);
    return;
  }

  if (cmd === '/cinema') {
    if (!arg) {
      await sendTelegramWithButtons(
        chatId,
        'Tap VOX branches to toggle multiple:',
        cinemaKeyboard(sub),
      );
      return;
    }
    sub.cinemas =
      arg.toLowerCase() === 'clear' || arg.toLowerCase() === 'all'
        ? []
        : normalizeList(arg);
    await saveSub(sub);
    await sendMainMenu(chatId, sub);
    return;
  }

  if (cmd === '/unavailable') {
    if (arg.toLowerCase() === 'on') sub.includeUnavailable = true;
    else if (arg.toLowerCase() === 'off') sub.includeUnavailable = false;
    else sub.includeUnavailable = !sub.includeUnavailable;
    await saveSub(sub);
    await sendMainMenu(chatId, sub);
    return;
  }

  if (cmd === '/alerts') {
    if (arg.toLowerCase() === 'on') sub.notifyOnChange = true;
    else if (arg.toLowerCase() === 'off') sub.notifyOnChange = false;
    else sub.notifyOnChange = !sub.notifyOnChange;
    await saveSub(sub);
    await sendMainMenu(chatId, sub);
    return;
  }

  if (cmd === '/every') {
    if (!arg) {
      await sendTelegramWithButtons(
        chatId,
        'Pick periodic digest interval:',
        intervalKeyboard(sub),
      );
      return;
    }
    const lower = arg.toLowerCase();
    if (lower === 'off' || lower === '0') {
      sub.intervalMinutes = 0;
    } else {
      const match = lower.match(/^(\d+)\s*(m|min|h|hr)?$/);
      if (!match) {
        await sendTelegramWithButtons(
          chatId,
          'Use values like 15m, 2h, or off.',
          intervalKeyboard(sub),
        );
        return;
      }
      const num = Number(match[1]);
      const unit = match[2] ?? 'm';
      sub.intervalMinutes = unit.startsWith('h') ? num * 60 : num;
    }
    await saveSub(sub);
    await sendMainMenu(chatId, sub);
    return;
  }

  await sendMainMenu(chatId, sub);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

export default async function handler(
  req: IncomingMessage,
  res: ServerResponse,
) {
  if (req.method !== 'POST') {
    res.statusCode = 405;
    res.end('Method Not Allowed');
    return;
  }

  const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
  if (secret) {
    const header = req.headers['x-telegram-bot-api-secret-token'];
    if (header !== secret) {
      res.statusCode = 401;
      res.end('Unauthorized');
      return;
    }
  }

  const body = await readBody(req);
  const update = JSON.parse(body) as TelegramUpdate;
  await handleTelegramUpdate(update);

  res.statusCode = 200;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ ok: true }));
}
