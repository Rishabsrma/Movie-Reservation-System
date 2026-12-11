import { Router } from "express";
import { z } from "zod";
import { prisma, Prisma } from "../db.js";
import { cache, markCache } from "../lib/cache.js";
import { conflict, notFound } from "../lib/http-error.js";
import { SEAT_TYPES, surchargeMap } from "../lib/pricing.js";
import { formatClock, isValidTimeZone, parseClock } from "../lib/time.js";
import { apiDoc } from "../lib/openapi.js";
import { IdParam, parse } from "../lib/validate.js";
import { requireAdmin, requireAuth } from "../middleware/auth.js";

export const cinemasRouter = Router();

const CURRENCIES = new Set(Intl.supportedValuesOf("currency"));
const Price = z.number().min(0).max(10_000).multipleOf(0.01);
const Surcharge = z.number().min(-1_000).max(1_000).multipleOf(0.01);

const CinemaBody = z.object({
  name: z.string().trim().min(1).max(100),
  city: z.string().trim().min(1).max(100),
  address: z.string().trim().min(1).max(300),
  timezone: z.string().trim().refine(isValidTimeZone, "Must be an IANA timezone such as Europe/London"),
  currency: z
    .string()
    .trim()
    .toUpperCase()
    .refine((c) => CURRENCIES.has(c), "Must be an ISO 4217 currency code such as GBP or USD")
    .optional(),
  // Default ticket prices for showtimes scheduled without a price
  matineePrice: Price.optional(),
  eveningPrice: Price.optional(),
  /** Local time from which the evening price applies, e.g. "17:00" */
  eveningStartsAt: z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Expected a time like 17:00")
    .transform(parseClock)
    .optional(),
  weekendSurcharge: Surcharge.optional(),
  /** Extra charge per seat type, e.g. { "VIP": 4, "COUPLE": 12 } */
  seatPrices: z.partialRecord(z.enum(SEAT_TYPES), Surcharge).optional(),
}).meta({
  example: {
    name: "Riverside Screens",
    city: "London",
    address: "1 Riverside Walk",
    timezone: "Europe/London",
    currency: "GBP",
    matineePrice: 9,
    eveningPrice: 12.5,
    eveningStartsAt: "17:00",
    weekendSurcharge: 2,
    seatPrices: { VIP: 4, COUPLE: 10 },
  },
});
const CinemaUpdateBody = CinemaBody.partial();
const CityFilter = z.object({ city: z.string().trim().min(1).max(100).optional() });

const cinemaSummary = {
  _count: { select: { halls: true } },
  seatPrices: true,
} satisfies Prisma.CinemaInclude;

type CinemaRow = Prisma.CinemaGetPayload<{ include: { seatPrices: true } }>;

/** API shape: evening start as "HH:MM" and seat-type surcharges as a { TYPE: amount } map. */
const shapeCinema = <T extends CinemaRow>({ seatPrices, eveningStartsAt, ...cinema }: T) => ({
  ...cinema,
  eveningStartsAt: formatClock(eveningStartsAt),
  seatPrices: surchargeMap(seatPrices),
});

const seatPriceRows = (prices: z.infer<typeof CinemaBody>["seatPrices"] = {}) =>
  Object.entries(prices).map(([seatType, surcharge]) => ({ seatType: seatType as (typeof SEAT_TYPES)[number], surcharge: surcharge! }));

async function assertNameFree(name: string, exceptId?: number) {
  const clash = await prisma.cinema.findFirst({
    where: { name: { equals: name, mode: "insensitive" }, id: exceptId ? { not: exceptId } : undefined },
  });
  if (clash) throw conflict(`Cinema "${clash.name}" already exists`);
}

apiDoc({
  method: "get", path: "/api/cinemas", tag: "Cinemas", access: "public",
  summary: "List cinemas",
  query: CityFilter,
  responses: { 200: "Cinemas with pricing and hall counts" },
});
/** GET /api/cinemas?city= (public) */
cinemasRouter.get("/", async (req, res) => {
  const q = parse(CityFilter, req.query);
  const city = q.city?.toLowerCase();
  const cinemas = await cache.wrap(["venues"], `cinemas:${city ?? "*"}`, async () => {
    const rows = await prisma.cinema.findMany({
      where: { city: city ? { equals: city, mode: "insensitive" } : undefined },
      orderBy: [{ city: "asc" }, { name: "asc" }],
      include: cinemaSummary,
    });
    return rows.map(({ _count, ...c }) => ({ ...shapeCinema(c), hallCount: _count.halls }));
  });
  res.json(markCache(res, cinemas));
});

apiDoc({
  method: "get", path: "/api/cinemas/:id", tag: "Cinemas", access: "public",
  summary: "One cinema with its halls",
  responses: { 200: "The cinema, its pricing and halls with capacity" },
});
/** GET /api/cinemas/:id (public): cinema with its halls and their capacity */
cinemasRouter.get("/:id", async (req, res) => {
  const { id } = parse(IdParam, req.params);
  const cinema = markCache(
    res,
    await cache.wrap(["venues"], `cinema:${id}`, async () => {
      const row = await prisma.cinema.findUnique({
        where: { id },
        include: {
          seatPrices: true,
          halls: { orderBy: { name: "asc" }, include: { _count: { select: { seats: true } } } },
        },
      });
      return row && { ...shapeCinema(row), halls: row.halls.map(({ _count, ...h }) => ({ ...h, capacity: _count.seats })) };
    }),
  );
  if (!cinema) throw notFound("Cinema");
  res.json(cinema);
});

apiDoc({
  method: "post", path: "/api/cinemas", tag: "Cinemas", access: "admin",
  summary: "Add a cinema",
  description: "timezone is an IANA name such as Europe/London. Prices are used for showtimes scheduled without one.",
  body: CinemaBody,
  responses: { 201: "The new cinema" },
  errors: [409],
});
/**
 * POST /api/cinemas (admin)
 * { name, city, address, timezone, currency?, matineePrice?, eveningPrice?, eveningStartsAt?, weekendSurcharge?, seatPrices? }
 */
cinemasRouter.post("/", requireAuth, requireAdmin, async (req, res) => {
  const { seatPrices, ...body } = parse(CinemaBody, req.body);
  await assertNameFree(body.name);
  const cinema = await prisma.cinema.create({
    data: { ...body, seatPrices: { create: seatPriceRows(seatPrices) } },
    include: { seatPrices: true },
  });
  await cache.invalidate("venues");
  res.status(201).json(shapeCinema(cinema));
});

apiDoc({
  method: "patch", path: "/api/cinemas/:id", tag: "Cinemas", access: "admin",
  summary: "Update a cinema",
  description: "Price changes only affect future bookings. seatPrices only changes the seat types it names.",
  body: CinemaUpdateBody,
  responses: { 200: "The updated cinema" },
  errors: [409],
});
/**
 * PATCH /api/cinemas/:id (admin).
 * Price changes apply to future bookings only (each booking keeps the price it was made at).
 * Changing the timezone doesn't move any showtimes (they are fixed instants in UTC); it only
 * changes which local day they are listed under.
 */
cinemasRouter.patch("/:id", requireAuth, requireAdmin, async (req, res) => {
  const { id } = parse(IdParam, req.params);
  const { seatPrices, ...body } = parse(CinemaUpdateBody, req.body);
  if (!(await prisma.cinema.findUnique({ where: { id } }))) throw notFound("Cinema");
  if (body.name) await assertNameFree(body.name, id);
  const cinema = await prisma.cinema.update({
    where: { id },
    data: {
      ...body,
      // Only the seat types given are changed.
      seatPrices: {
        upsert: seatPriceRows(seatPrices).map(({ seatType, surcharge }) => ({
          where: { cinemaId_seatType: { cinemaId: id, seatType } },
          create: { seatType, surcharge },
          update: { surcharge },
        })),
      },
    },
    include: { seatPrices: true },
  });
  await cache.invalidate("venues");
  res.json(shapeCinema(cinema));
});

apiDoc({
  method: "delete", path: "/api/cinemas/:id", tag: "Cinemas", access: "admin",
  summary: "Delete a cinema",
  description: "Only once all its halls are deleted.",
  responses: { 204: "Deleted" },
  errors: [409],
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
