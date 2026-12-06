import { prisma, Prisma } from "../db.js";

/**
 * Reporting queries are written in SQL. They aggregate across several tables, and SQL
 * is the clearest way to express them.
 *
 * Revenue / tickets come from reservation_seats of ACTIVE (confirmed) reservations, which store
 * the price paid per seat. Seats that are only on hold during checkout are not counted, and
 * cancelled bookings have no rows left.
 * Capacity = number of seats in the showtime's hall.
 * Every report can be narrowed to one cinema; days are counted in each cinema's local timezone.
 */

export interface DateRange {
  from: Date;
  to: Date;
}

export interface ReportFilter {
  movieId?: number;
  cinemaId?: number;
}

const cinemaFilter = (cinemaId?: number) => (cinemaId ? Prisma.sql`AND h.cinema_id = ${cinemaId}` : Prisma.empty);

export interface ShowtimeReportRow {
  showtimeId: number;
  movieId: number;
  movie: string;
  cinemaId: number;
  cinema: string;
  hall: string;
  startsAt: Date;
  price: Prisma.Decimal;
  capacity: number;
  ticketsSold: number;
  seatsAvailable: number;
  occupancyPct: Prisma.Decimal | null;
  revenue: Prisma.Decimal;
}

/** Per-showtime capacity, tickets sold, occupancy and revenue. */
export function showtimeReport({ from, to }: DateRange, { movieId, cinemaId }: ReportFilter = {}) {
  const movieFilter = movieId ? Prisma.sql`AND s.movie_id = ${movieId}` : Prisma.empty;
  return prisma.$queryRaw<ShowtimeReportRow[]>`
    SELECT
      s.id                                   AS "showtimeId",
      m.id                                   AS "movieId",
      m.title                                AS "movie",
      c.id                                   AS "cinemaId",
      c.name                                 AS "cinema",
      h.name                                 AS "hall",
      s.starts_at                            AS "startsAt",
      s.price                                AS "price",
      cap.capacity::int                      AS "capacity",
      COALESCE(sold.tickets, 0)::int         AS "ticketsSold",
      (cap.capacity - COALESCE(sold.tickets, 0))::int AS "seatsAvailable",
      ROUND(100.0 * COALESCE(sold.tickets, 0) / NULLIF(cap.capacity, 0), 1) AS "occupancyPct",
      COALESCE(sold.revenue, 0)::numeric(12,2) AS "revenue"
    FROM showtimes s
    JOIN movies m ON m.id = s.movie_id
    JOIN halls  h ON h.id = s.hall_id
    JOIN cinemas c ON c.id = h.cinema_id
    CROSS JOIN LATERAL (
      SELECT COUNT(*) AS capacity FROM seats WHERE seats.hall_id = s.hall_id
    ) cap
    LEFT JOIN LATERAL (
      SELECT COUNT(*) AS tickets, SUM(rs.price) AS revenue
      FROM reservation_seats rs
      JOIN reservations r ON r.id = rs.reservation_id AND r.status = 'ACTIVE'
      WHERE rs.showtime_id = s.id
    ) sold ON TRUE
    WHERE s.starts_at >= ${from} AND s.starts_at < ${to}
    ${movieFilter}
    ${cinemaFilter(cinemaId)}
    ORDER BY s.starts_at, c.name, h.name
  `;
}

interface TotalsRow {
  showtimes: number;
  capacity: number;
  ticketsSold: number;
  occupancyPct: Prisma.Decimal | null;
  revenue: Prisma.Decimal;
}

interface ReservationCountsRow {
  activeReservations: number;
  cancelledReservations: number;
}

interface MovieRow {
  movieId: number;
  movie: string;
  showtimes: number;
  capacity: number;
  ticketsSold: number;
  occupancyPct: Prisma.Decimal | null;
  revenue: Prisma.Decimal;
}

interface CinemaRow {
  cinemaId: number;
  cinema: string;
  city: string;
  showtimes: number;
  capacity: number;
  ticketsSold: number;
  occupancyPct: Prisma.Decimal | null;
  revenue: Prisma.Decimal;
}

interface DayRow {
  day: string;
  showtimes: number;
  ticketsSold: number;
  revenue: Prisma.Decimal;
}

/** Overall totals plus breakdowns by movie, by cinema and by day, for showtimes starting in the range. */
export async function summaryReport({ from, to }: DateRange, { cinemaId }: Pick<ReportFilter, "cinemaId"> = {}) {
  // One CTE reused by every breakdown: capacity + sales per showtime in the range.
  const perShowtime = Prisma.sql`
    WITH per_showtime AS (
      SELECT
        s.id, s.movie_id, s.starts_at, h.cinema_id, c.timezone,
        (SELECT COUNT(*) FROM seats WHERE seats.hall_id = s.hall_id) AS capacity,
        COUNT(rs.id)                AS tickets,
        COALESCE(SUM(rs.price), 0)  AS revenue
      FROM showtimes s
      JOIN halls h ON h.id = s.hall_id
      JOIN cinemas c ON c.id = h.cinema_id
      LEFT JOIN (
        reservation_seats rs JOIN reservations r ON r.id = rs.reservation_id AND r.status = 'ACTIVE'
      ) ON rs.showtime_id = s.id
      WHERE s.starts_at >= ${from} AND s.starts_at < ${to}
      ${cinemaFilter(cinemaId)}
      GROUP BY s.id, h.cinema_id, c.timezone
    )`;

  const [totals, counts, byMovie, byCinema, byDay] = await Promise.all([
    prisma.$queryRaw<TotalsRow[]>`
      ${perShowtime}
      SELECT
        COUNT(*)::int                          AS "showtimes",
        COALESCE(SUM(capacity), 0)::int        AS "capacity",
        COALESCE(SUM(tickets), 0)::int         AS "ticketsSold",
        ROUND(100.0 * SUM(tickets) / NULLIF(SUM(capacity), 0), 1) AS "occupancyPct",
        COALESCE(SUM(revenue), 0)::numeric(12,2) AS "revenue"
      FROM per_showtime`,

    prisma.$queryRaw<ReservationCountsRow[]>`
      SELECT
        COUNT(*) FILTER (WHERE r.status = 'ACTIVE')::int    AS "activeReservations",
        -- cancelled bookings only, not holds that were released before checkout
        COUNT(*) FILTER (WHERE r.status = 'CANCELLED' AND r.confirmed_at IS NOT NULL)::int AS "cancelledReservations"
      FROM reservations r
      JOIN showtimes s ON s.id = r.showtime_id
      JOIN halls h ON h.id = s.hall_id
      WHERE s.starts_at >= ${from} AND s.starts_at < ${to}
      ${cinemaFilter(cinemaId)}`,

    prisma.$queryRaw<MovieRow[]>`
      ${perShowtime}
      SELECT
        m.id                         AS "movieId",
        m.title                      AS "movie",
        COUNT(*)::int                AS "showtimes",
        SUM(ps.capacity)::int        AS "capacity",
        SUM(ps.tickets)::int         AS "ticketsSold",
        ROUND(100.0 * SUM(ps.tickets) / NULLIF(SUM(ps.capacity), 0), 1) AS "occupancyPct",
        SUM(ps.revenue)::numeric(12,2) AS "revenue"
      FROM per_showtime ps
      JOIN movies m ON m.id = ps.movie_id
      GROUP BY m.id, m.title
      ORDER BY SUM(ps.revenue) DESC, m.title`,

    prisma.$queryRaw<CinemaRow[]>`
      ${perShowtime}
      SELECT
        c.id                         AS "cinemaId",
        c.name                       AS "cinema",
        c.city                       AS "city",
        COUNT(*)::int                AS "showtimes",
        SUM(ps.capacity)::int        AS "capacity",
        SUM(ps.tickets)::int         AS "ticketsSold",
        ROUND(100.0 * SUM(ps.tickets) / NULLIF(SUM(ps.capacity), 0), 1) AS "occupancyPct",
        SUM(ps.revenue)::numeric(12,2) AS "revenue"
      FROM per_showtime ps
      JOIN cinemas c ON c.id = ps.cinema_id
      GROUP BY c.id, c.name, c.city
      ORDER BY SUM(ps.revenue) DESC, c.name`,

    prisma.$queryRaw<DayRow[]>`
      ${perShowtime}
      SELECT
        -- local calendar day at the cinema where the showtime runs
        to_char(starts_at AT TIME ZONE timezone, 'YYYY-MM-DD') AS "day",
        COUNT(*)::int                  AS "showtimes",
        SUM(tickets)::int              AS "ticketsSold",
        SUM(revenue)::numeric(12,2)    AS "revenue"
      FROM per_showtime
      GROUP BY 1
      ORDER BY 1`,
  ]);

  return {
    range: { from, to },
    totals: { ...totals[0], ...counts[0] },
    byMovie,
    byCinema,
    byDay,
  };
}
