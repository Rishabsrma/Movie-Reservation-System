import { Router } from "express";
import { z } from "zod";
import { prisma, Prisma } from "../db.js";
import { badRequest } from "../lib/http-error.js";
import { DateString, Pagination, dayRangeUtc, parse } from "../lib/validate.js";
import { requireAdmin, requireAuth } from "../middleware/auth.js";
import { showtimeReport, summaryReport } from "../services/reports.js";

/** Admin-only reservation listing and reports. */
export const adminRouter = Router();
adminRouter.use(requireAuth, requireAdmin);

/** from/to are inclusive calendar days (UTC). Defaults to the last 30 days through the next 30. */
const RangeQuery = z.object({
  from: DateString.optional(),
  to: DateString.optional(),
});

function resolveRange(q: z.infer<typeof RangeQuery>) {
  const DAY = 24 * 60 * 60 * 1000;
  const now = Date.now();
  const from = q.from ? dayRangeUtc(q.from).start : new Date(now - 30 * DAY);
  const to = q.to ? dayRangeUtc(q.to).end : new Date(now + 30 * DAY);
  if (from >= to) throw badRequest("'from' must be before 'to'");
  return { from, to };
}

/**
 * GET /api/admin/reservations?status=&showtimeId=&movieId=&userId=&from=&to=&page=&pageSize=
 * All reservations, filterable, newest first. from/to filter by showtime date.
 */
adminRouter.get("/reservations", async (req, res) => {
  const q = parse(
    Pagination.extend(RangeQuery.shape).extend({
      status: z.enum(["ACTIVE", "CANCELLED"]).optional(),
      showtimeId: z.coerce.number().int().positive().optional(),
      movieId: z.coerce.number().int().positive().optional(),
      userId: z.coerce.number().int().positive().optional(),
    }),
    req.query,
  );

  const startsAt: Prisma.DateTimeFilter = {};
  if (q.from) startsAt.gte = dayRangeUtc(q.from).start;
  if (q.to) startsAt.lt = dayRangeUtc(q.to).end;

  const where: Prisma.ReservationWhereInput = {
    status: q.status,
    showtimeId: q.showtimeId,
    userId: q.userId,
    showtime: { movieId: q.movieId, startsAt: q.from || q.to ? startsAt : undefined },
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
            hall: { select: { id: true, name: true } },
          },
        },
      },
    }),
    prisma.reservation.count({ where }),
  ]);

  res.json({ items, total, page: q.page, pageSize: q.pageSize });
});

/** GET /api/admin/reports/showtimes?from=&to=&movieId=: capacity, tickets sold, occupancy, revenue per showtime */
adminRouter.get("/reports/showtimes", async (req, res) => {
  const q = parse(RangeQuery.extend({ movieId: z.coerce.number().int().positive().optional() }), req.query);
  const range = resolveRange(q);
  res.json({ range, showtimes: await showtimeReport(range, q.movieId) });
});

/** GET /api/admin/reports/summary?from=&to=: totals plus breakdowns by movie and by day */
adminRouter.get("/reports/summary", async (req, res) => {
  const range = resolveRange(parse(RangeQuery, req.query));
  res.json(await summaryReport(range));
});
