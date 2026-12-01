import { Router } from "express";
import { z } from "zod";
import { prisma } from "../db.js";
import { cache, markCache } from "../lib/cache.js";
import { conflict, notFound } from "../lib/http-error.js";
import { IdParam, parse } from "../lib/validate.js";
import { requireAdmin, requireAuth } from "../middleware/auth.js";

export const genresRouter = Router();

const GenreBody = z.object({ name: z.string().trim().min(1).max(50) });

/** GET /api/genres (public) */
genresRouter.get("/", async (_req, res) => {
  const genres = await cache.wrap(["catalog"], "genres", async () => {
    const rows = await prisma.genre.findMany({
      orderBy: { name: "asc" },
      include: { _count: { select: { movies: true } } },
    });
    return rows.map(({ _count, ...g }) => ({ ...g, movieCount: _count.movies }));
  });
  res.json(markCache(res, genres));
});

/** POST /api/genres (admin) */
genresRouter.post("/", requireAuth, requireAdmin, async (req, res) => {
  const { name } = parse(GenreBody, req.body);
  const exists = await prisma.genre.findFirst({ where: { name: { equals: name, mode: "insensitive" } } });
  if (exists) throw conflict(`Genre "${exists.name}" already exists`);
  const genre = await prisma.genre.create({ data: { name } });
  await cache.invalidate("catalog");
  res.status(201).json(genre);
});

/** PATCH /api/genres/:id (admin) */
genresRouter.patch("/:id", requireAuth, requireAdmin, async (req, res) => {
  const { id } = parse(IdParam, req.params);
  const { name } = parse(GenreBody, req.body);
  if (!(await prisma.genre.findUnique({ where: { id } }))) throw notFound("Genre");
  const clash = await prisma.genre.findFirst({
    where: { name: { equals: name, mode: "insensitive" }, id: { not: id } },
  });
  if (clash) throw conflict(`Genre "${clash.name}" already exists`);
  const genre = await prisma.genre.update({ where: { id }, data: { name } });
  await cache.invalidate("catalog");
  res.json(genre);
});

/** DELETE /api/genres/:id (admin). Movies just lose this genre tag. */
genresRouter.delete("/:id", requireAuth, requireAdmin, async (req, res) => {
  const { id } = parse(IdParam, req.params);
  if (!(await prisma.genre.findUnique({ where: { id } }))) throw notFound("Genre");
  await prisma.genre.delete({ where: { id } });
  await cache.invalidate("catalog");
  res.status(204).end();
});
