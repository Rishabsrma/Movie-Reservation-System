import { Router } from "express";
import { z } from "zod";
import { prisma, Prisma } from "../db.js";
import { cache, markCache } from "../lib/cache.js";
import { conflict, notFound } from "../lib/http-error.js";
import { isValidTimeZone } from "../lib/time.js";
import { IdParam, parse } from "../lib/validate.js";
import { requireAdmin, requireAuth } from "../middleware/auth.js";

export const cinemasRouter = Router();

const CinemaBody = z.object({
  name: z.string().trim().min(1).max(100),
  city: z.string().trim().min(1).max(100),
  address: z.string().trim().min(1).max(300),
  timezone: z.string().trim().refine(isValidTimeZone, "Must be an IANA timezone such as Europe/London"),
});
const CinemaUpdateBody = CinemaBody.partial();

const cinemaSummary = {
  _count: { select: { halls: true } },
} satisfies Prisma.CinemaInclude;

async function assertNameFree(name: string, exceptId?: number) {
  const clash = await prisma.cinema.findFirst({
    where: { name: { equals: name, mode: "insensitive" }, id: exceptId ? { not: exceptId } : undefined },
  });
  if (clash) throw conflict(`Cinema "${clash.name}" already exists`);
}

/** GET /api/cinemas?city= (public) */
cinemasRouter.get("/", async (req, res) => {
  const q = parse(z.object({ city: z.string().trim().min(1).max(100).optional() }), req.query);
  const city = q.city?.toLowerCase();
  const cinemas = await cache.wrap(["venues"], `cinemas:${city ?? "*"}`, async () => {
    const rows = await prisma.cinema.findMany({
      where: { city: city ? { equals: city, mode: "insensitive" } : undefined },
      orderBy: [{ city: "asc" }, { name: "asc" }],
      include: cinemaSummary,
    });
    return rows.map(({ _count, ...c }) => ({ ...c, hallCount: _count.halls }));
  });
  res.json(markCache(res, cinemas));
});

/** GET /api/cinemas/:id (public): cinema with its halls and their capacity */
cinemasRouter.get("/:id", async (req, res) => {
  const { id } = parse(IdParam, req.params);
  const cinema = markCache(
    res,
    await cache.wrap(["venues"], `cinema:${id}`, async () => {
      const row = await prisma.cinema.findUnique({
        where: { id },
        include: { halls: { orderBy: { name: "asc" }, include: { _count: { select: { seats: true } } } } },
      });
      return row && { ...row, halls: row.halls.map(({ _count, ...h }) => ({ ...h, capacity: _count.seats })) };
    }),
  );
  if (!cinema) throw notFound("Cinema");
  res.json(cinema);
});

/** POST /api/cinemas { name, city, address, timezone } (admin) */
cinemasRouter.post("/", requireAuth, requireAdmin, async (req, res) => {
  const body = parse(CinemaBody, req.body);
  await assertNameFree(body.name);
  const cinema = await prisma.cinema.create({ data: body });
  await cache.invalidate("venues");
  res.status(201).json(cinema);
});

/**
 * PATCH /api/cinemas/:id (admin).
 * Changing the timezone doesn't move any showtimes (they are fixed instants in UTC); it only
 * changes which local day they are listed under.
 */
cinemasRouter.patch("/:id", requireAuth, requireAdmin, async (req, res) => {
  const { id } = parse(IdParam, req.params);
  const body = parse(CinemaUpdateBody, req.body);
  if (!(await prisma.cinema.findUnique({ where: { id } }))) throw notFound("Cinema");
  if (body.name) await assertNameFree(body.name, id);
  const cinema = await prisma.cinema.update({ where: { id }, data: body });
  await cache.invalidate("venues");
  res.json(cinema);
});

/** DELETE /api/cinemas/:id (admin). Only allowed once all its halls are deleted. */
cinemasRouter.delete("/:id", requireAuth, requireAdmin, async (req, res) => {
  const { id } = parse(IdParam, req.params);
  const cinema = await prisma.cinema.findUnique({ where: { id }, include: cinemaSummary });
  if (!cinema) throw notFound("Cinema");
  if (cinema._count.halls > 0) throw conflict("Cinema still has halls; delete them first");
  await prisma.cinema.delete({ where: { id } });
  await cache.invalidate("venues");
  res.status(204).end();
});
