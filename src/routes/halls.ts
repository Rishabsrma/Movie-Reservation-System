import { Router } from "express";
import { z } from "zod";
import { prisma } from "../db.js";
import { cache, markCache } from "../lib/cache.js";
import { conflict, notFound } from "../lib/http-error.js";
import { IdParam, parse } from "../lib/validate.js";
import { requireAdmin, requireAuth } from "../middleware/auth.js";
import { MAX_ROWS, generateSeats } from "../lib/seats.js";

export const hallsRouter = Router();

const HallBody = z.object({
  cinemaId: z.number().int().positive(),
  name: z.string().trim().min(1).max(100),
  rows: z.number().int().min(1).max(MAX_ROWS),
  seatsPerRow: z.number().int().min(1).max(50),
});

const cinemaSelect = { select: { id: true, name: true, city: true, timezone: true } } as const;

/** GET /api/halls?cinemaId= (public) */
hallsRouter.get("/", async (req, res) => {
  const q = parse(z.object({ cinemaId: z.coerce.number().int().positive().optional() }), req.query);
  const halls = await cache.wrap(["venues"], `halls:${q.cinemaId ?? "*"}`, async () => {
    const rows = await prisma.hall.findMany({
      where: { cinemaId: q.cinemaId },
      orderBy: [{ cinema: { name: "asc" } }, { name: "asc" }],
      include: { cinema: cinemaSelect, _count: { select: { seats: true } } },
    });
    return rows.map(({ _count, ...h }) => ({ ...h, capacity: _count.seats }));
  });
  res.json(markCache(res, halls));
});

/** GET /api/halls/:id (public): hall with its full seat list */
hallsRouter.get("/:id", async (req, res) => {
  const { id } = parse(IdParam, req.params);
  const hall = markCache(
    res,
    await cache.wrap(["venues"], `hall:${id}`, async () => {
      const row = await prisma.hall.findUnique({
        where: { id },
        include: { cinema: cinemaSelect, seats: { orderBy: [{ row: "asc" }, { number: "asc" }] } },
      });
      return row && { ...row, capacity: row.seats.length };
    }),
  );
  if (!hall) throw notFound("Hall");
  res.json(hall);
});

/** POST /api/halls { cinemaId, name, rows, seatsPerRow } (admin). Creates the hall and its seats. */
hallsRouter.post("/", requireAuth, requireAdmin, async (req, res) => {
  const body = parse(HallBody, req.body);
  if (!(await prisma.cinema.findUnique({ where: { id: body.cinemaId } }))) throw notFound("Cinema");
  if (await prisma.hall.findUnique({ where: { cinemaId_name: { cinemaId: body.cinemaId, name: body.name } } })) {
    throw conflict(`This cinema already has a hall called "${body.name}"`);
  }
  const hall = await prisma.hall.create({
    data: { cinemaId: body.cinemaId, name: body.name, seats: { create: generateSeats(body.rows, body.seatsPerRow) } },
    include: { cinema: cinemaSelect, _count: { select: { seats: true } } },
  });
  await cache.invalidate("venues");
  const { _count, ...rest } = hall;
  res.status(201).json({ ...rest, capacity: _count.seats });
});

/** DELETE /api/halls/:id (admin). Only allowed when the hall has no showtimes. */
hallsRouter.delete("/:id", requireAuth, requireAdmin, async (req, res) => {
  const { id } = parse(IdParam, req.params);
  const hall = await prisma.hall.findUnique({ where: { id }, include: { _count: { select: { showtimes: true } } } });
  if (!hall) throw notFound("Hall");
  if (hall._count.showtimes > 0) throw conflict("Hall has showtimes and cannot be deleted");
  await prisma.hall.delete({ where: { id } });
  await cache.invalidate("venues");
  res.status(204).end();
});
