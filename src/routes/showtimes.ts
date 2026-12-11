import { Router } from "express";
import { z } from "zod";
import { prisma, Prisma } from "../db.js";
import { cache, markCache } from "../lib/cache.js";
import { onSeatChange, trackStream, type SeatChange } from "../lib/live.js";
import { notFound } from "../lib/http-error.js";
import { zonedDate, zonedDayRange } from "../lib/time.js";
import { DateString, IdParam, parse } from "../lib/validate.js";
import { requireAdmin, requireAuth } from "../middleware/auth.js";
import {
  createShowtime,
  deleteShowtime,
  getSeatMap,
  getShowtimeDetails,
  hallSummary,
  takenSeatCounts,
  takenSeatIds,
  updateShowtime,
} from "../services/showtimes.js";

export const showtimesRouter = Router();

const ShowtimeBody = z.object({
  movieId: z.number().int().positive(),
  hallId: z.number().int().positive(),
  startsAt: z.coerce.date(),
  /** Optional: defaults to the cinema's matinee / evening / weekend price for that start time. */
  price: z.number().min(0).max(10_000).multipleOf(0.01).optional(),
});
const ShowtimeUpdateBody = ShowtimeBody.pick({ startsAt: true, price: true }).partial();

/** One day's schedule for some cinemas. Cached; seat availability is added live per request. */
async function loadSchedule(windows: Prisma.ShowtimeWhereInput[], movieId?: number, genreId?: number) {
  const rows = await prisma.showtime.findMany({
    where: {
      OR: windows,
      movieId,
      movie: genreId ? { genres: { some: { genreId } } } : undefined,
    },
    orderBy: { startsAt: "asc" },
    include: {
      movie: { include: { genres: { select: { genre: true } } } },
      hall: { select: { ...hallSummary.select, _count: { select: { seats: true } } } },
    },
  });
  return rows.map(({ movie: { genres, ...movie }, hall: { _count, cinema, ...hall }, ...s }) => ({
    id: s.id,
    startsAt: s.startsAt,
    endsAt: s.endsAt,
    price: s.price,
    movie: { ...movie, genres: genres.map((g) => g.genre) },
    cinema,
    hall,
    capacity: _count.seats,
  }));
}

/**
 * GET /api/showtimes?date=YYYY-MM-DD&cinemaId=&city=&movieId=&genreId=  (public)
 * Movies showing on a given day, each with its showtimes and live seat availability.
 * The date is a *local* calendar day at each cinema (its timezone), and defaults to today there.
 * Past showtimes of today are hidden unless includePast=true.
 */
showtimesRouter.get("/", async (req, res) => {
  const q = parse(
    z.object({
      date: DateString.optional(),
      cinemaId: z.coerce.number().int().positive().optional(),
      city: z.string().trim().min(1).max(100).optional(),
      movieId: z.coerce.number().int().positive().optional(),
      genreId: z.coerce.number().int().positive().optional(),
      includePast: z.stringbool().default(false),
    }),
    req.query,
  );
  const city = q.city?.toLowerCase();

  const { value: cinemas } = await cache.wrap(["venues"], `cinema-zones:${q.cinemaId ?? "*"}:${city ?? "*"}`, () =>
    prisma.cinema.findMany({
      where: { id: q.cinemaId, city: city ? { equals: city, mode: "insensitive" } : undefined },
      select: { id: true, timezone: true },
      orderBy: { id: "asc" },
    }),
  );
  if (q.cinemaId && cinemas.length === 0) throw notFound("Cinema");

  // Cinemas in the same timezone share the same UTC window for "that day".
  const now = new Date();
  const byTimezone = new Map<string, number[]>();
  for (const c of cinemas) byTimezone.set(c.timezone, [...(byTimezone.get(c.timezone) ?? []), c.id]);
  const zones = [...byTimezone].map(([timezone, cinemaIds]) => ({ timezone, cinemaIds, day: q.date ?? zonedDate(now, timezone) }));
  const windows: Prisma.ShowtimeWhereInput[] = zones.map(({ timezone, cinemaIds, day }) => {
    const { start, end } = zonedDayRange(day, timezone);
    return { hall: { cinemaId: { in: cinemaIds } }, startsAt: { gte: start, lt: end } };
  });

  // The whole day is cached; showtimes that have already started are filtered out per request.
  const schedule = windows.length
    ? await cache.wrap(["catalog", "venues", "schedule"], `day:${JSON.stringify([zones, q.movieId, q.genreId])}`, () =>
        loadSchedule(windows, q.movieId, q.genreId),
      )
    : { value: [], hit: false };
  const showtimes = markCache(res, schedule).filter((s) => q.includePast || new Date(s.startsAt) >= now);

  // Availability is always live: one grouped count query, never cached.
  const taken = await takenSeatCounts(showtimes.map((s) => s.id));

  // Group showtimes under their movie.
  const byMovie = new Map<number, { movie: object; showtimes: object[] }>();
  for (const { movie, capacity, ...s } of showtimes) {
    const entry = byMovie.get(movie.id) ?? { movie, showtimes: [] };
    entry.showtimes.push({ ...s, capacity, seatsAvailable: capacity - (taken.get(s.id) ?? 0) });
    byMovie.set(movie.id, entry);
  }

  // When no date was given and the cinemas are in different timezones, "today" differs per cinema.
  const days = new Set(zones.map((z) => z.day));
  res.json({ date: days.size === 1 ? [...days][0] : (q.date ?? null), movies: [...byMovie.values()] });
});

/** GET /api/showtimes/:id (public) */
showtimesRouter.get("/:id", async (req, res) => {
  const { id } = parse(IdParam, req.params);
  const showtime = markCache(res, await getShowtimeDetails(id));
  if (!showtime) throw notFound("Showtime");
  res.json(showtime);
});

/** GET /api/showtimes/:id/seats (public): seat map with live availability */
showtimesRouter.get("/:id/seats", async (req, res) => {
  const { id } = parse(IdParam, req.params);
  res.json(await getSeatMap(id));
});

/**
 * GET /api/showtimes/:id/live (public): live seat updates as Server-Sent Events.
 *
 *   event: snapshot   data: { "takenSeatIds": [..] }               (on connect / reconnect)
 *   event: seats      data: { "seatIds": [..], "available": bool }  (whenever seats change)
 *
 * Browsers use it with `new EventSource(url)`, which reconnects automatically.
 */
showtimesRouter.get("/:id/live", async (req, res) => {
  const { id } = parse(IdParam, req.params);
  if (!(await getShowtimeDetails(id)).value) throw notFound("Showtime");

  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no", // tell nginx-style proxies not to buffer the stream
  });
  const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

  // Subscribe before reading the snapshot so no change can slip through the gap; changes that
  // arrive meanwhile are sent right after the snapshot (applying them twice is harmless).
  let queued: SeatChange[] | null = [];
  const unsubscribe = onSeatChange(id, (change) => {
    if (queued) queued.push(change);
    else send("seats", { seatIds: change.seatIds, available: change.available });
  });
  const untrack = trackStream(res);
  const ping = setInterval(() => res.write(": ping\n\n"), 25_000); // keeps proxies from closing idle streams
  req.on("close", () => {
    clearInterval(ping);
    unsubscribe();
    untrack();
  });

  res.write("retry: 3000\n\n"); // reconnect after 3s if the connection drops
  send("snapshot", { takenSeatIds: await takenSeatIds(id) });
  for (const change of queued) send("seats", { seatIds: change.seatIds, available: change.available });
  queued = null;
});

/** POST /api/showtimes { movieId, hallId, startsAt, price? } (admin) */
showtimesRouter.post("/", requireAuth, requireAdmin, async (req, res) => {
  const body = parse(ShowtimeBody, req.body);
  res.status(201).json(await createShowtime(body));
});

/** PATCH /api/showtimes/:id { startsAt?, price? } (admin) */
showtimesRouter.patch("/:id", requireAuth, requireAdmin, async (req, res) => {
  const { id } = parse(IdParam, req.params);
  res.json(await updateShowtime(id, parse(ShowtimeUpdateBody, req.body)));
});

/** DELETE /api/showtimes/:id (admin). Only allowed when it has no reservations. */
showtimesRouter.delete("/:id", requireAuth, requireAdmin, async (req, res) => {
  const { id } = parse(IdParam, req.params);
  await deleteShowtime(id);
  res.status(204).end();
});
