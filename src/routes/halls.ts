import { Router } from "express";
import { z } from "zod";
import { prisma } from "../db.js";
import { cache, markCache } from "../lib/cache.js";
import { badRequest, conflict, notFound } from "../lib/http-error.js";
import { SEAT_TYPES } from "../lib/pricing.js";
import { apiDoc } from "../lib/openapi.js";
import { IdParam, parse } from "../lib/validate.js";
import { requireAdmin, requireAuth } from "../middleware/auth.js";
import { MAX_ROWS, generateSeats, parseSeatLabel } from "../lib/seats.js";

export const hallsRouter = Router();

const RowName = z.string().trim().toUpperCase().regex(/^[A-Z]$/, "Rows are single letters A-Z");
const SeatLabel = z.string().trim().toUpperCase().regex(/^[A-Z]\d{1,2}$/, "Seats look like A1 or B12");

const HallBody = z.object({
  cinemaId: z.number().int().positive(),
  name: z.string().trim().min(1).max(100),
  rows: z.number().int().min(1).max(MAX_ROWS),
  seatsPerRow: z.number().int().min(1).max(50),
  vipRows: z.array(RowName).max(MAX_ROWS).optional(),
  coupleRows: z.array(RowName).max(MAX_ROWS).optional(),
  accessibleSeats: z.array(SeatLabel).max(100).optional(),
}).meta({
  example: { cinemaId: 1, name: "Screen 4", rows: 8, seatsPerRow: 12, vipRows: ["G"], coupleRows: ["H"], accessibleSeats: ["A1", "A2"] },
});

const SeatTypeBody = z.object({
  seats: z.array(SeatLabel).min(1).max(500),
  type: z.enum(SEAT_TYPES),
});

const CinemaFilter = z.object({ cinemaId: z.coerce.number().int().positive().optional() });

const cinemaSelect = { select: { id: true, name: true, city: true, timezone: true } } as const;

apiDoc({
  method: "get", path: "/api/halls", tag: "Halls", access: "public",
  summary: "List halls",
  query: CinemaFilter,
  responses: { 200: "Halls with their cinema and capacity" },
});
/** GET /api/halls?cinemaId= (public) */
hallsRouter.get("/", async (req, res) => {
  const q = parse(CinemaFilter, req.query);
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

apiDoc({
  method: "get", path: "/api/halls/:id", tag: "Halls", access: "public",
  summary: "One hall with its seats",
  responses: { 200: "The hall and every seat with its type" },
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

apiDoc({
  method: "post", path: "/api/halls", tag: "Halls", access: "admin",
  summary: "Add a hall",
  description: "Generates the seats: rows A.. with seatsPerRow each. vipRows, coupleRows and accessibleSeats set seat types.",
  body: HallBody,
  responses: { 201: "The new hall" },
  errors: [404, 409],
});
/**
 * POST /api/halls (admin). Creates the hall and its seats.
 * { cinemaId, name, rows, seatsPerRow, vipRows?: ["E"], coupleRows?: ["H"], accessibleSeats?: ["A1"] }
 */
hallsRouter.post("/", requireAuth, requireAdmin, async (req, res) => {
  const body = parse(HallBody, req.body);
  if (!(await prisma.cinema.findUnique({ where: { id: body.cinemaId } }))) throw notFound("Cinema");
  if (await prisma.hall.findUnique({ where: { cinemaId_name: { cinemaId: body.cinemaId, name: body.name } } })) {
    throw conflict(`This cinema already has a hall called "${body.name}"`);
  }
  const hall = await prisma.hall.create({
    data: {
      cinemaId: body.cinemaId,
      name: body.name,
      seats: { create: generateSeats(body.rows, body.seatsPerRow, body) },
    },
    include: { cinema: cinemaSelect, _count: { select: { seats: true } } },
  });
  await cache.invalidate("venues");
  const { _count, ...rest } = hall;
  res.status(201).json({ ...rest, capacity: _count.seats });
});

apiDoc({
  method: "patch", path: "/api/halls/:id/seats", tag: "Halls", access: "admin",
  summary: "Change seat types",
  description: "Existing bookings keep the price they were made at.",
  body: SeatTypeBody,
  responses: { 200: "The updated seats" },
});
/**
 * PATCH /api/halls/:id/seats { seats: ["A1", "A2"], type: "ACCESSIBLE" } (admin)
 * Changes seat types. Existing bookings keep the price they were made at.
 */
hallsRouter.patch("/:id/seats", requireAuth, requireAdmin, async (req, res) => {
  const { id } = parse(IdParam, req.params);
  const body = parse(SeatTypeBody, req.body);
  if (!(await prisma.hall.findUnique({ where: { id } }))) throw notFound("Hall");

  const wanted = [...new Set(body.seats)].map((label) => ({ label, ...parseSeatLabel(label)! }));
  const seats = await prisma.seat.findMany({
    where: { hallId: id, OR: wanted.map(({ row, number }) => ({ row, number })) },
  });
  if (seats.length !== wanted.length) {
    const found = new Set(seats.map((s) => `${s.row}${s.number}`));
    throw badRequest("Some seats do not exist in this hall", { unknownSeats: wanted.map((w) => w.label).filter((l) => !found.has(l)) });
  }

  await prisma.seat.updateMany({ where: { id: { in: seats.map((s) => s.id) } }, data: { type: body.type } });
  await cache.invalidate("venues");
  res.json({ updated: seats.length, type: body.type });
});

apiDoc({
  method: "delete", path: "/api/halls/:id", tag: "Halls", access: "admin",
  summary: "Delete a hall",
  description: "Only when it has no showtimes.",
  responses: { 204: "Deleted" },
  errors: [409],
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
