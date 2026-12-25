import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  deleteSub,
  diffNewMovies,
  diffSchedules,
  fetchCinemaSchedule,
  filterSchedule,
  formatShowtimesMessage,
  getAllSubs,
  loadKnownMovies,
  loadPreviousSchedule,
  resolveCinemas,
  saveKnownMovies,
  saveScheduleSnapshot,
  saveSub,
  sendTelegramMessage,
  splitTelegramMessage,
  TelegramApiError,
  type ScheduleEntry,
} from '../lib/vox.js';

const BATCH_SIZE = 10;

async function sendInBatches(tasks: Array<() => Promise<void>>): Promise<void> {
  for (let i = 0; i < tasks.length; i += BATCH_SIZE) {
    await Promise.allSettled(tasks.slice(i, i + BATCH_SIZE).map(fn => fn()));
  }
}

export async function runCheckCycle(options?: {
  onNewShowtimes?: (
    cinema: string,
    added: ScheduleEntry[],
  ) => Promise<void> | void;
}): Promise<{
  cinemasChecked: number;
  failedCinemas: Array<{ cinema: string; error: string }>;
  usersChecked: number;
  alertsSent: number;
  removed403: number;
}> {
  const subs = await getAllSubs();
  if (subs.length === 0) {
    return {
      cinemasChecked: 0,
      failedCinemas: [],
      usersChecked: 0,
      alertsSent: 0,
      removed403: 0,
    };
  }

  const uniqueCinemas = Array.from(
    new Set(subs.flatMap(s => resolveCinemas(s))),
  );
  const currentByCinema = new Map<string, ScheduleEntry[]>();
  const addedByCinema = new Map<string, ScheduleEntry[]>();
  const newMoviesByCinema = new Map<string, ScheduleEntry[]>();
  const failedCinemas: Array<{ cinema: string; error: string }> = [];

  const results = await Promise.allSettled(
    uniqueCinemas.map(async cinema => {
      const [prev, knownMovies] = await Promise.all([
        loadPreviousSchedule(cinema),
        loadKnownMovies(cinema),
      ]);
      const curr = await fetchCinemaSchedule(cinema);
      const added = diffSchedules(prev, curr);
      const newMovies = diffNewMovies(prev, curr, knownMovies);
      currentByCinema.set(cinema, curr);
      addedByCinema.set(cinema, added);
      newMoviesByCinema.set(cinema, newMovies);
      await Promise.all([
        saveScheduleSnapshot(cinema, curr),
        saveKnownMovies(cinema, knownMovies, curr),
      ]);
      if (added.length > 0 && options?.onNewShowtimes) {
        try {
          await options.onNewShowtimes(cinema, added);
        } catch (hookErr) {
          console.error(
            `onNewShowtimes hook failed for "${cinema}":`,
            hookErr,
          );
        }
      }
    }),
  );

  results.forEach((result, idx) => {
    if (result.status === 'rejected') {
      const cinema = uniqueCinemas[idx];
      const message =
        result.reason instanceof Error
          ? result.reason.message
          : String(result.reason);
      console.error(`Failed to check cinema "${cinema}":`, result.reason);
      failedCinemas.push({ cinema, error: message });
    }
  });

  const now = Date.now();
  let alertsSent = 0;
  let removed403 = 0;

  const tasks = subs.map(sub => async () => {
    const branches = resolveCinemas(sub);
    const sections: string[] = [];

    if (sub.notifyOnChange) {
      for (const cinema of branches) {
        const newMovies = newMoviesByCinema.get(cinema) ?? [];
        const matchedNewMovies = filterSchedule(newMovies, {
          ...sub,
          movies: [],
          experiences: [],
        });
        const notifiedNewMovieKeys = new Set(
          matchedNewMovies.map(e => e.movie.trim().toLowerCase()),
        );
        if (matchedNewMovies.length > 0) {
          sections.push(
            `New movie(s) dropped:\n${formatShowtimesMessage(cinema, matchedNewMovies)}`,
          );
        }

        const added = (addedByCinema.get(cinema) ?? []).filter(
          e => !notifiedNewMovieKeys.has(e.movie.trim().toLowerCase()),
        );
        const matchedAdded = filterSchedule(added, sub);
        if (matchedAdded.length > 0) {
          sections.push(
            `New showtimes added:\n${formatShowtimesMessage(cinema, matchedAdded)}`,
          );
        }
      }
    }

    if (sections.length === 0) return;

    try {
      for (const section of sections) {
        for (const chunk of splitTelegramMessage(section)) {
          await sendTelegramMessage(sub.chatId, chunk);
        }
      }
      alertsSent += 1;
      sub.lastSentAt = now;
      await saveSub(sub);
    } catch (err) {
      if (err instanceof TelegramApiError && err.status === 403) {
        await deleteSub(sub.chatId);
        removed403 += 1;
        return;
      }
      throw err;
    }
  });

  await sendInBatches(tasks);

  return {
    cinemasChecked: currentByCinema.size,
    failedCinemas,
    usersChecked: subs.length,
    alertsSent,
    removed403,
  };
}

export default async function handler(
  req: IncomingMessage,
  res: ServerResponse,
) {
  const cronSecret = process.env.CRON_SECRET;
  const auth = req.headers.authorization;
  if (!cronSecret || auth !== `Bearer ${cronSecret}`) {
    res.statusCode = 401;
    res.end('Unauthorized');
    return;
  }

  const result = await runCheckCycle();
  const allFailed =
    result.cinemasChecked === 0 && result.failedCinemas.length > 0;
  res.statusCode = allFailed ? 502 : 200;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(result));
}
