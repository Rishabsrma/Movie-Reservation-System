import { Router } from "express";
import { z } from "zod";
import { prisma } from "../db.js";
import { conflict, notFound } from "../lib/http-error.js";
import { IdParam, parse } from "../lib/validate.js";
import { requireAdmin, requireAuth } from "../middleware/auth.js";
import { MAX_ROWS, generateSeats } from "../lib/seats.js";

export const hallsRouter = Router();

const HallBody = z.object({
  name: z.string().trim().min(1).max(100),
  rows: z.number().int().min(1).max(MAX_ROWS),
  seatsPerRow: z.number().int().min(1).max(50),
});

/** GET /api/halls (public) */
hallsRouter.get("/", async (_req, res) => {
  const halls = await prisma.hall.findMany({
    orderBy: { name: "asc" },
    include: { _count: { select: { seats: true } } },
  });
  res.json(halls.map(({ _count, ...h }) => ({ ...h, capacity: _count.seats })));
});

/** GET /api/halls/:id (public): hall with its full seat list */
hallsRouter.get("/:id", async (req, res) => {
  const { id } = parse(IdParam, req.params);
  const hall = await prisma.hall.findUnique({
    where: { id },
    include: { seats: { orderBy: [{ row: "asc" }, { number: "asc" }] } },
  });
  if (!hall) throw notFound("Hall");
  res.json({ ...hall, capacity: hall.seats.length });
});

/** POST /api/halls { name, rows, seatsPerRow } (admin). Creates the hall and its seats. */
hallsRouter.post("/", requireAuth, requireAdmin, async (req, res) => {
  const body = parse(HallBody, req.body);
  if (await prisma.hall.findUnique({ where: { name: body.name } })) {
    throw conflict(`Hall "${body.name}" already exists`);
  }
  const hall = await prisma.hall.create({
    data: { name: body.name, seats: { create: generateSeats(body.rows, body.seatsPerRow) } },
    include: { _count: { select: { seats: true } } },
  });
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
  res.status(204).end();
});
