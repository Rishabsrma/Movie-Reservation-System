import { Router } from "express";
import { z } from "zod";
import { prisma, Prisma } from "../db.js";
import { cache, markCache, type Namespace } from "../lib/cache.js";
import { badRequest, conflict, notFound } from "../lib/http-error.js";
import { apiDoc } from "../lib/openapi.js";
import { IdParam, Pagination, parse } from "../lib/validate.js";
import { requireAdmin, requireAuth } from "../middleware/auth.js";
import { hallSummary } from "../services/showtimes.js";

export const moviesRouter = Router();

const MovieBody = z.object({
  title: z.string().trim().min(1).max(200),
  description: z.string().trim().min(1).max(5000),
  posterUrl: z.url(),
  durationMinutes: z.number().int().min(1).max(600),
  genreIds: z.array(z.number().int().positive()).max(10).default([]),
});
const MovieUpdateBody = MovieBody.partial();
const CinemaFilter = z.object({ cinemaId: z.coerce.number().int().positive().optional() });
const MoviesQuery = Pagination.extend({
  search: z.string().trim().max(200).optional().meta({ description: "Part of the title" }),
  genreId: z.coerce.number().int().positive().optional(),
}).extend(CinemaFilter.shape);

const movieInclude = {
  genres: { select: { genre: true } },
} satisfies Prisma.MovieInclude;

type MovieWithGenres = Prisma.MovieGetPayload<{ include: typeof movieInclude }>;

/** Flatten the join table: { genres: [{ genre: {...} }] } -> { genres: [{...}] } */
const shapeMovie = <T extends MovieWithGenres>({ genres, ...movie }: T) => ({
  ...movie,
  genres: genres.map((g) => g.genre),
});

async function assertGenresExist(ids: number[]) {
  if (ids.length === 0) return;
  const unique = [...new Set(ids)];
  const count = await prisma.genre.count({ where: { id: { in: unique } } });
  if (count !== unique.length) throw badRequest("One or more genreIds do not exist");
}

apiDoc({
  method: "get", path: "/api/movies", tag: "Movies", access: "public",
  summary: "Search movies",
  description: "With cinemaId, only movies with upcoming showtimes at that cinema (now showing).",
  query: MoviesQuery,
  responses: { 200: "{ items, total, page, pageSize }" },
});
/**
 * GET /api/movies?search=&genreId=&cinemaId=&page=&pageSize= (public)
 * With cinemaId, only movies that have upcoming showtimes at that cinema ("now showing").
 */
moviesRouter.get("/", async (req, res) => {
  const q = parse(MoviesQuery, req.query);

  // With cinemaId the result also depends on the schedule ("has upcoming showtimes there").
  const deps: Namespace[] = q.cinemaId ? ["catalog", "schedule"] : ["catalog"];
  const result = await cache.wrap(deps, `movies:${JSON.stringify(q)}`, async () => {
    const where: Prisma.MovieWhereInput = {
      title: q.search ? { contains: q.search, mode: "insensitive" } : undefined,
      genres: q.genreId ? { some: { genreId: q.genreId } } : undefined,
      showtimes: q.cinemaId ? { some: { startsAt: { gt: new Date() }, hall: { cinemaId: q.cinemaId } } } : undefined,
    };
    const [items, total] = await Promise.all([
      prisma.movie.findMany({
        where,
        include: movieInclude,
        orderBy: { title: "asc" },
        skip: (q.page - 1) * q.pageSize,
        take: q.pageSize,
      }),
      prisma.movie.count({ where }),
    ]);
    return { items: items.map(shapeMovie), total, page: q.page, pageSize: q.pageSize };
  });
  res.json(markCache(res, result));
});

apiDoc({
  method: "get", path: "/api/movies/:id", tag: "Movies", access: "public",
  summary: "Movie details with upcoming showtimes",
  query: CinemaFilter,
  responses: { 200: "The movie, its genres and upcoming showtimes (optionally at one cinema)" },
});
/** GET /api/movies/:id?cinemaId= (public): movie details plus its upcoming showtimes (optionally at one cinema). */
moviesRouter.get("/:id", async (req, res) => {
  const { id } = parse(IdParam, req.params);
  const { cinemaId } = parse(CinemaFilter, req.query);
  const movie = markCache(
    res,
    await cache.wrap(["catalog", "venues", "schedule"], `movie:${id}:${cinemaId ?? "*"}`, async () => {
      const row = await prisma.movie.findUnique({
        where: { id },
        include: {
          ...movieInclude,
          showtimes: {
            where: { startsAt: { gt: new Date() }, hall: cinemaId ? { cinemaId } : undefined },
            orderBy: { startsAt: "asc" },
            include: { hall: hallSummary },
          },
        },
      });
      return row && shapeMovie(row);
    }),
  );
  if (!movie) throw notFound("Movie");
  // The cached copy may be up to a TTL old: drop showtimes that have started since.
  const now = Date.now();
  res.json({ ...movie, showtimes: movie.showtimes.filter((s) => new Date(s.startsAt).getTime() > now) });
});

apiDoc({
  method: "post", path: "/api/movies", tag: "Movies", access: "admin",
  summary: "Add a movie",
  body: MovieBody,
  responses: { 201: "The new movie" },
});
/** POST /api/movies (admin) */
moviesRouter.post("/", requireAuth, requireAdmin, async (req, res) => {
  const { genreIds, ...data } = parse(MovieBody, req.body);
  await assertGenresExist(genreIds);
  const movie = await prisma.movie.create({
    data: { ...data, genres: { create: [...new Set(genreIds)].map((genreId) => ({ genreId })) } },
    include: movieInclude,
  });
  await cache.invalidate("catalog");
  res.status(201).json(shapeMovie(movie));
});

apiDoc({
  method: "patch", path: "/api/movies/:id", tag: "Movies", access: "admin",
  summary: "Update a movie",
  description: "genreIds, if given, replaces the movie's genres. The duration can't change while the movie has upcoming showtimes.",
  body: MovieUpdateBody,
  responses: { 200: "The updated movie" },
  errors: [409],
});
/** PATCH /api/movies/:id (admin). If genreIds is given, it replaces the movie's genres. */
moviesRouter.patch("/:id", requireAuth, requireAdmin, async (req, res) => {
  const { id } = parse(IdParam, req.params);
  const { genreIds, ...data } = parse(MovieUpdateBody, req.body);
  if (!(await prisma.movie.findUnique({ where: { id } }))) throw notFound("Movie");

  if (data.durationMinutes !== undefined) {
    // Changing the length would invalidate the end times (and overlap checks) of scheduled showtimes.
    const upcoming = await prisma.showtime.count({ where: { movieId: id, startsAt: { gt: new Date() } } });
    if (upcoming > 0) throw conflict("Cannot change duration while the movie has upcoming showtimes");
  }
  if (genreIds) await assertGenresExist(genreIds);

  const movie = await prisma.movie.update({
    where: { id },
    data: {
      ...data,
      genres: genreIds
        ? { deleteMany: {}, create: [...new Set(genreIds)].map((genreId) => ({ genreId })) }
        : undefined,
    },
    include: movieInclude,
  });
  await cache.invalidate("catalog");
  res.json(shapeMovie(movie));
});

apiDoc({
  method: "delete", path: "/api/movies/:id", tag: "Movies", access: "admin",
  summary: "Delete a movie",
  description: "Only when it has no showtimes, so reservation history stays intact.",
  responses: { 204: "Deleted" },
  errors: [409],
});
/** DELETE /api/movies/:id (admin). Blocked while showtimes exist, to keep reservation history intact. */
moviesRouter.delete("/:id", requireAuth, requireAdmin, async (req, res) => {
  const { id } = parse(IdParam, req.params);
  const movie = await prisma.movie.findUnique({
    where: { id },
    include: { _count: { select: { showtimes: true } } },
  });
  if (!movie) throw notFound("Movie");
  if (movie._count.showtimes > 0) {
    throw conflict("Movie has showtimes. Delete its showtimes first (showtimes with reservations are kept for history).");
  }
  await prisma.movie.delete({ where: { id } });
  await cache.invalidate("catalog");
  res.status(204).end();
});
