import { Router } from "express";
import { z } from "zod";
import { prisma, Prisma } from "../db.js";
import { notFound } from "../lib/http-error.js";
import { DateString, IdParam, dayRangeUtc, parse } from "../lib/validate.js";
import { requireAdmin, requireAuth } from "../middleware/auth.js";
import { createShowtime, deleteShowtime, getSeatMap, updateShowtime } from "../services/showtimes.js";

export const showtimesRouter = Router();

const today = () => new Date().toISOString().slice(0, 10);

const ShowtimeBody = z.object({
  movieId: z.number().int().positive(),
  hallId: z.number().int().positive(),
  startsAt: z.coerce.date(),
  price: z.number().min(0).max(10_000).multipleOf(0.01),
});
const ShowtimeUpdateBody = ShowtimeBody.pick({ startsAt: true, price: true }).partial();

/**
 * GET /api/showtimes?date=YYYY-MM-DD&movieId=&genreId=  (public)
 * Movies showing on a given (UTC) day, each with its showtimes and live seat availability.
 * Past showtimes of today are hidden unless includePast=true.
 */
showtimesRouter.get("/", async (req, res) => {
  const q = parse(
    z.object({
      date: DateString.default(today),
      movieId: z.coerce.number().int().positive().optional(),
      genreId: z.coerce.number().int().positive().optional(),
      includePast: z.stringbool().default(false),
    }),
    req.query,
  );
  const { start, end } = dayRangeUtc(q.date);
  const now = new Date();

  const where: Prisma.ShowtimeWhereInput = {
    startsAt: { gte: q.includePast || start > now ? start : now, lt: end },
    movieId: q.movieId,
    movie: q.genreId ? { genres: { some: { genreId: q.genreId } } } : undefined,
  };

  const showtimes = await prisma.showtime.findMany({
    where,
    orderBy: { startsAt: "asc" },
    include: {
      movie: { include: { genres: { select: { genre: true } } } },
      hall: { select: { id: true, name: true, _count: { select: { seats: true } } } },
      _count: { select: { reservationSeats: true } },
    },
  });

  // Group showtimes under their movie.
  const byMovie = new Map<number, { movie: object; showtimes: object[] }>();
  for (const s of showtimes) {
    const { genres, ...movie } = s.movie;
    const entry = byMovie.get(movie.id) ?? {
      movie: { ...movie, genres: genres.map((g) => g.genre) },
      showtimes: [],
    };
    entry.showtimes.push({
      id: s.id,
      startsAt: s.startsAt,
      endsAt: s.endsAt,
      price: s.price,
      hall: { id: s.hall.id, name: s.hall.name },
      capacity: s.hall._count.seats,
      seatsAvailable: s.hall._count.seats - s._count.reservationSeats,
    });
    byMovie.set(movie.id, entry);
  }

  res.json({ date: q.date, movies: [...byMovie.values()] });
});

/** GET /api/showtimes/:id (public) */
showtimesRouter.get("/:id", async (req, res) => {
  const { id } = parse(IdParam, req.params);
  const showtime = await prisma.showtime.findUnique({
    where: { id },
    include: { movie: true, hall: { select: { id: true, name: true } } },
  });
  if (!showtime) throw notFound("Showtime");
  res.json(showtime);
});

/** GET /api/showtimes/:id/seats (public): seat map with availability */
showtimesRouter.get("/:id/seats", async (req, res) => {
  const { id } = parse(IdParam, req.params);
  res.json(await getSeatMap(id));
});

/** POST /api/showtimes { movieId, hallId, startsAt, price } (admin) */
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
