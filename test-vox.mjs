import * as cheerio from 'cheerio';

const BASE_URL = 'https://egy.voxcinemas.com';
const CINEMA_SLUG = process.env.CINEMA_SLUG ?? 'city-centre-almaza';

const MOVIE_FILTER = (process.env.MOVIE_FILTER ?? '')
  .split(',')
  .map(s => s.trim().toLowerCase())
  .filter(Boolean);

const EXPERIENCE_FILTER = (process.env.EXPERIENCE_FILTER ?? '')
  .split(',')
  .map(s => s.trim().toLowerCase())
  .filter(Boolean);

const KNOWN_EXPERIENCES = [
  'sensory friendly',
  'imax',
  'max',
  '4dx',
  'gold',
  'kids',
  'theatre',
  'standard',
  'vip',
  'premium',
];

const REQUEST_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml',
};

function getCairoToday() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function formatDateLabel(raw) {
  if (/^\d{8}$/.test(raw)) {
    return `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`;
  }
  return raw;
}

function normalizeTime(value) {
  return value.replace(/\s+/g, '').toLowerCase();
}

function timeToMinutes(t) {
  const m = t.match(/^(\d{1,2}):(\d{2})(am|pm)$/i);
  if (!m) return 0;
  let hours = Number(m[1]);
  const mins = Number(m[2]);
  const period = m[3].toLowerCase();
  if (period === 'am' && hours === 12) hours = 0;
  if (period === 'pm' && hours !== 12) hours += 12;
  return hours * 60 + mins;
}

function matchesAny(text, filters) {
  if (filters.length === 0) return true;
  const lower = text.toLowerCase();
  return filters.some(f => lower.includes(f));
}

function matchesExperience(expName, filters) {
  if (filters.length === 0) return true;
  const lower = expName.toLowerCase();
  return filters.some(f => lower === f || lower.split(/\s+/).includes(f));
}

function extractAvailableDates(html) {
  const $ = cheerio.load(html);
  const dates = new Set();

  $('a[href]').each((_, el) => {
    const href = $(el).attr('href') ?? '';
    const qMatch = href.match(/[?&](?:d|date)=(\d{8}|\d{4}-\d{2}-\d{2})/i);
    if (qMatch) dates.add(qMatch[1].replaceAll('-', ''));
    const pMatch = href.match(/\/(\d{8}|\d{4}-\d{2}-\d{2})(?:\/|$|\?)/);
    if (pMatch) dates.add(pMatch[1].replaceAll('-', ''));
  });

  $('[data-date], [data-d]').each((_, el) => {
    const val = $(el).attr('data-date') ?? $(el).attr('data-d') ?? '';
    if (/^\d{8}$/.test(val)) dates.add(val);
    if (/^\d{4}-\d{2}-\d{2}$/.test(val)) dates.add(val.replaceAll('-', ''));
  });

  return Array.from(dates).sort();
}

function detectExperienceLabel($, listEl) {
  const el = $(listEl);
  const candidates = [
    el.prevAll('strong, h4, h3, p, span, .title').first().text(),
    el.parent().children('strong, h4, h3, p, span, .title').first().text(),
    el.closest('li').children('strong, h4, h3, p, span, .title').first().text(),
  ];

  for (const raw of candidates) {
    const clean = raw.replace(/\s+/g, ' ').trim();
    if (!clean) continue;
    const lower = clean.toLowerCase();
    const matched = KNOWN_EXPERIENCES.find(
      exp => lower === exp || lower.split(/\s+/).includes(exp),
    );
    if (matched) return clean;
  }

  return null;
}

function isUnavailableSlot($, liEl) {
  const li = $(liEl);
  const link = li.find('a').first();
  const classText =
    `${li.attr('class') ?? ''} ${link.attr('class') ?? ''}`.toLowerCase();
  const hasDisabledClass = /(sold|unavailable|disabled|full|inactive)/.test(
    classText,
  );
  const ariaDisabled =
    li.attr('aria-disabled') === 'true' ||
    link.attr('aria-disabled') === 'true';
  const href = (link.attr('href') ?? '').trim();
  const hasValidHref = link.length > 0 && href !== '' && href !== '#';

  return hasDisabledClass || ariaDisabled || !hasValidHref;
}

function parsePageSchedule(html, dateKey, target) {
  const $ = cheerio.load(html);
  const dateLabel = formatDateLabel(dateKey);
  const articles = $('article.movie-compare').length
    ? $('article.movie-compare')
    : $('article');

  articles.each((_, article) => {
    const block = $(article);
    const titleText = block
      .find('h2, h3')
      .first()
      .text()
      .replace(/\s+/g, ' ')
      .trim();
    if (!titleText || !matchesAny(titleText, MOVIE_FILTER)) return;

    block.find('ol, ul').each((__, listEl) => {
      if ($(listEl).find('ol, ul').length > 0) return;

      const slots = new Map();

      $(listEl)
        .children('li')
        .each((___, liEl) => {
          const text = $(liEl).text().replace(/\s+/g, ' ').trim();
          const match = text.match(/\b(\d{1,2}:\d{2}\s?(?:am|pm))\b/i);
          if (!match) return;

          const time = normalizeTime(match[1]);
          const available = !isUnavailableSlot($, liEl);
          const prev = slots.get(time);
          if (prev === undefined || (!prev && available)) {
            slots.set(time, available);
          }
        });

      if (slots.size === 0) return;

      const experience = detectExperienceLabel($, listEl);
      if (!experience) return;
      if (!matchesExperience(experience, EXPERIENCE_FILTER)) return;

      const key = `${titleText} | ${dateLabel} | ${experience}`;
      const existing = target[key] ?? [];
      const merged = new Map();

      for (const entry of existing) {
        const isUnavail = entry.endsWith('(unavailable)');
        const rawTime = entry.replace(' (unavailable)', '').trim();
        merged.set(rawTime, !isUnavail);
      }

      for (const [time, available] of slots.entries()) {
        const prev = merged.get(time);
        if (prev === undefined || (!prev && available)) {
          merged.set(time, available);
        }
      }

      target[key] = Array.from(merged.entries())
        .sort(([a], [b]) => timeToMinutes(a) - timeToMinutes(b))
        .map(([time, available]) =>
          available ? time : `${time} (unavailable)`,
        );
    });
  });
}

async function fetchHtml(url) {
  const res = await fetch(url, {
    headers: REQUEST_HEADERS,
    cache: 'no-store',
  });
  const text = await res.text();
  console.log(`[${res.status}] ${url} (${text.length} bytes)`);
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} for ${url}`);
  }
  return text;
}

async function main() {
  const rootUrl = `${BASE_URL}/showtimes/${CINEMA_SLUG}`;
  const rootHtml = await fetchHtml(rootUrl);
  const today = getCairoToday();
  const todayKey = today.replaceAll('-', '');
  const futureDates = extractAvailableDates(rootHtml).filter(
    d => d !== todayKey,
  );

  console.log('Cinema:', CINEMA_SLUG);
  console.log('Movie filter:', MOVIE_FILTER);
  console.log('Experience filter:', EXPERIENCE_FILTER);
  console.log('Today (Cairo):', today);
  console.log('Future dates:', futureDates);

  const schedule = {};

  parsePageSchedule(rootHtml, today, schedule);

  for (const d of futureDates) {
    const html = await fetchHtml(`${rootUrl}?d=${d}`);
    parsePageSchedule(html, d, schedule);
  }

  console.log('\nParsed schedule:');
  console.log(JSON.stringify(schedule, null, 2));
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
