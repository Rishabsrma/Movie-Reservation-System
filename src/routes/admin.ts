import { Router } from "express";
import { z } from "zod";
import { prisma, Prisma } from "../db.js";
import { badRequest, notFound } from "../lib/http-error.js";
import { apiDoc } from "../lib/openapi.js";
import { zonedDayRange } from "../lib/time.js";
import { DateString, Pagination, parse } from "../lib/validate.js";
import { requireAdmin, requireAuth } from "../middleware/auth.js";
import { showtimeReport, summaryReport } from "../services/reports.js";
import { hallSummary } from "../services/showtimes.js";

/** Admin-only reservation listing and reports. */
export const adminRouter = Router();
adminRouter.use(requireAuth, requireAdmin);

/**
 * from/to are inclusive calendar days. They are read in the cinema's timezone when cinemaId is
 * given, otherwise in UTC. Defaults to the last 30 days through the next 30.
 */
const RangeQuery = z.object({
  from: DateString.optional(),
  to: DateString.optional(),
  cinemaId: z.coerce.number().int().positive().optional(),
});

async function timezoneFor(cinemaId?: number): Promise<string> {
  if (!cinemaId) return "UTC";
  const cinema = await prisma.cinema.findUnique({ where: { id: cinemaId }, select: { timezone: true } });
  if (!cinema) throw notFound("Cinema");
  return cinema.timezone;
}

async function resolveRange(q: z.infer<typeof RangeQuery>) {
  const DAY = 24 * 60 * 60 * 1000;
  const now = Date.now();
  const tz = await timezoneFor(q.cinemaId);
  const from = q.from ? zonedDayRange(q.from, tz).start : new Date(now - 30 * DAY);
  const to = q.to ? zonedDayRange(q.to, tz).end : new Date(now + 30 * DAY);
  if (from >= to) throw badRequest("'from' must be before 'to'");
  return { from, to };
}

const ReservationsQuery = Pagination.extend(RangeQuery.shape).extend({
  status: z.enum(["PENDING", "ACTIVE", "CANCELLED", "EXPIRED"]).optional(),
  showtimeId: z.coerce.number().int().positive().optional(),
  movieId: z.coerce.number().int().positive().optional(),
  userId: z.coerce.number().int().positive().optional(),
});
const ShowtimeReportQuery = RangeQuery.extend({ movieId: z.coerce.number().int().positive().optional() });

const RANGE_NOTE = "from/to are inclusive days, read in the cinema's timezone when cinemaId is given (else UTC).";

apiDoc({
  method: "get", path: "/api/admin/reservations", tag: "Admin", access: "admin",
  summary: "All reservations, filterable",
  description: `Newest first. from/to filter by showtime date. ${RANGE_NOTE}`,
  query: ReservationsQuery,
  responses: { 200: "{ items, total, page, pageSize }" },
  errors: [404],
});
/**
 * GET /api/admin/reservations?status=&showtimeId=&movieId=&cinemaId=&userId=&from=&to=&page=&pageSize=
 * All reservations, filterable, newest first. from/to filter by showtime date.
 */
adminRouter.get("/reservations", async (req, res) => {
  const q = parse(ReservationsQuery, req.query);

  const tz = await timezoneFor(q.cinemaId);
  const startsAt: Prisma.DateTimeFilter = {};
  if (q.from) startsAt.gte = zonedDayRange(q.from, tz).start;
  if (q.to) startsAt.lt = zonedDayRange(q.to, tz).end;

  const where: Prisma.ReservationWhereInput = {
    status: q.status,
    showtimeId: q.showtimeId,
    userId: q.userId,
    showtime: {
      movieId: q.movieId,
      hall: q.cinemaId ? { cinemaId: q.cinemaId } : undefined,
      startsAt: q.from || q.to ? startsAt : undefined,
    },
  };

  const [items, total] = await Promise.all([
    prisma.reservation.findMany({
      where,
      orderBy: { createdAt: "desc" },
      skip: (q.page - 1) * q.pageSize,
      take: q.pageSize,
      include: {
        user: { select: { id: true, name: true, email: true } },
        showtime: {
          select: {
            id: true,
            startsAt: true,
            movie: { select: { id: true, title: true } },
            hall: hallSummary,
          },
        },
      },
    }),
    prisma.reservation.count({ where }),
  ]);

  res.json({ items, total, page: q.page, pageSize: q.pageSize });
});

apiDoc({
  method: "get", path: "/api/admin/reports/showtimes", tag: "Admin", access: "admin",
  summary: "Report per showtime",
  description: `Capacity, tickets sold, occupancy and revenue for each showtime (confirmed bookings only). Defaults to the last 30 days through the next 30. ${RANGE_NOTE}`,
  query: ShowtimeReportQuery,
  responses: { 200: "{ range, showtimes }" },
  errors: [404],
});
/** GET /api/admin/reports/showtimes?from=&to=&movieId=&cinemaId=: capacity, tickets sold, occupancy, revenue per showtime */
adminRouter.get("/reports/showtimes", async (req, res) => {
  const q = parse(ShowtimeReportQuery, req.query);
  const range = await resolveRange(q);
  res.json({ range, showtimes: await showtimeReport(range, { movieId: q.movieId, cinemaId: q.cinemaId }) });
});

apiDoc({
  method: "get", path: "/api/admin/reports/summary", tag: "Admin", access: "admin",
  summary: "Summary report",
  description: `Totals plus breakdowns by movie, cinema and day. ${RANGE_NOTE}`,
  query: RangeQuery,
  responses: { 200: "Totals and breakdowns" },
  errors: [404],
});
/** GET /api/admin/reports/summary?from=&to=&cinemaId=: totals plus breakdowns by movie, cinema and day */
adminRouter.get("/reports/summary", async (req, res) => {
  const q = parse(RangeQuery, req.query);
  res.json(await summaryReport(await resolveRange(q), { cinemaId: q.cinemaId }));
});
