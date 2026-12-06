import { prisma, Prisma } from "../db.js";
import { config } from "../config.js";
import { cache } from "../lib/cache.js";
import { blockingReservation } from "./availability.js";
import { badRequest, conflict, notFound } from "../lib/http-error.js";
import { isConstraintViolation } from "../lib/db-errors.js";
import { SEAT_TYPES, defaultShowtimePrice, seatPrice, surchargeMap } from "../lib/pricing.js";

const OVERLAP_CONSTRAINT = "showtimes_no_overlap_per_hall";

type Tx = Prisma.TransactionClient;
type SeatType = (typeof SEAT_TYPES)[number];

/** Hall + the cinema it belongs to: how a showtime's location is shown everywhere in the API. */
export const hallSummary = {
  select: {
    id: true,
    name: true,
    cinema: { select: { id: true, name: true, city: true, timezone: true, currency: true } },
  },
} satisfies Prisma.HallDefaultArgs;

/** A showtime occupies the hall for the movie's duration plus a cleaning buffer. */
export function computeEndsAt(startsAt: Date, durationMinutes: number): Date {
  return new Date(startsAt.getTime() + (durationMinutes + config.SHOWTIME_BUFFER_MINUTES) * 60_000);
}

/** Finds a showtime in the same hall whose [start, end) window overlaps the given one. */
async function findOverlap(tx: Tx, hallId: number, startsAt: Date, endsAt: Date, excludeId?: number) {
  return tx.showtime.findFirst({
    where: {
      hallId,
      id: excludeId ? { not: excludeId } : undefined,
      startsAt: { lt: endsAt },
      endsAt: { gt: startsAt },
    },
    include: { movie: { select: { title: true } } },
  });
}

function overlapError(other: { id: number; startsAt: Date; endsAt: Date; movie: { title: string } }) {
  return conflict("Hall is already booked for an overlapping showtime", {
    showtimeId: other.id,
    movie: other.movie.title,
    startsAt: other.startsAt,
    endsAt: other.endsAt,
  });
}

/**
 * The explicit overlap query gives a friendly error message; the exclusion constraint in the
 * database is the real guarantee (it also catches two admins scheduling at the same moment).
 */
async function withOverlapGuard<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (isConstraintViolation(err, OVERLAP_CONSTRAINT)) {
      throw conflict("Hall is already booked for an overlapping showtime");
    }
    throw err;
  }
}

export async function createShowtime(input: { movieId: number; hallId: number; startsAt: Date; price?: number }) {
  if (input.startsAt.getTime() <= Date.now()) throw badRequest("Showtime must start in the future");

  const showtime = await withOverlapGuard(() =>
    prisma.$transaction(async (tx) => {
      const movie = await tx.movie.findUnique({ where: { id: input.movieId } });
      if (!movie) throw notFound("Movie");
      const hall = await tx.hall.findUnique({ where: { id: input.hallId }, include: { cinema: true } });
      if (!hall) throw notFound("Hall");
      const price = input.price ?? defaultShowtimePrice(hall.cinema, input.startsAt);

      const endsAt = computeEndsAt(input.startsAt, movie.durationMinutes);
      const clash = await findOverlap(tx, input.hallId, input.startsAt, endsAt);
      if (clash) throw overlapError(clash);

      return tx.showtime.create({
        data: { movieId: input.movieId, hallId: input.hallId, startsAt: input.startsAt, endsAt, price },
        include: { movie: true, hall: hallSummary },
      });
    }),
  );
  await cache.invalidate("schedule");
  return showtime;
}

export async function updateShowtime(id: number, input: { startsAt?: Date; price?: number }) {
  const showtime = await withOverlapGuard(() =>
    prisma.$transaction(async (tx) => {
      const existing = await tx.showtime.findUnique({ where: { id }, include: { movie: true } });
      if (!existing) throw notFound("Showtime");
      if (existing.startsAt.getTime() <= Date.now()) {
        throw badRequest("Cannot modify a showtime that has already started");
      }

      const data: Prisma.ShowtimeUpdateInput = {};
      if (input.price !== undefined) data.price = input.price;

      if (input.startsAt !== undefined) {
        if (input.startsAt.getTime() <= Date.now()) throw badRequest("Showtime must start in the future");
        const activeReservations = await tx.reservation.count({ where: { showtimeId: id, status: "ACTIVE" } });
        if (activeReservations > 0) {
          throw conflict("Cannot reschedule a showtime that has active reservations; cancel them first");
        }
        const endsAt = computeEndsAt(input.startsAt, existing.movie.durationMinutes);
        const clash = await findOverlap(tx, existing.hallId, input.startsAt, endsAt, id);
        if (clash) throw overlapError(clash);
        data.startsAt = input.startsAt;
        data.endsAt = endsAt;
      }

      return tx.showtime.update({ where: { id }, data, include: { movie: true, hall: hallSummary } });
    }),
  );
  await cache.invalidate("schedule");
  return showtime;
}

export async function deleteShowtime(id: number) {
  const showtime = await prisma.showtime.findUnique({
    where: { id },
    include: { _count: { select: { reservations: true } } },
  });
  if (!showtime) throw notFound("Showtime");
  if (showtime._count.reservations > 0) {
    throw conflict("Showtime has reservations and cannot be deleted (reservation history is kept for reporting)");
  }
  await prisma.showtime.delete({ where: { id } });
  await cache.invalidate("schedule");
}

/** Showtime with its movie, hall and cinema (cached; null if it doesn't exist). */
export function getShowtimeDetails(id: number) {
  return cache.wrap(["catalog", "venues", "schedule"], `showtime:${id}`, () =>
    prisma.showtime.findUnique({ where: { id }, include: { movie: true, hall: hallSummary } }),
  );
}

/**
 * Seat layout of a hall, grouped by row, plus its cinema's seat-type surcharges.
 * Cached: it only changes when the hall or cinema does.
 */
function getHallLayout(hallId: number) {
  return cache.wrap(["venues"], `layout:${hallId}`, async () => {
    const [seats, hall] = await Promise.all([
      prisma.seat.findMany({ where: { hallId }, orderBy: [{ row: "asc" }, { number: "asc" }] }),
      prisma.hall.findUniqueOrThrow({ where: { id: hallId }, select: { cinema: { select: { seatPrices: true } } } }),
    ]);
    const rows = new Map<string, { id: number; number: number; label: string; type: SeatType }[]>();
    for (const seat of seats) {
      const entry = { id: seat.id, number: seat.number, label: `${seat.row}${seat.number}`, type: seat.type };
      rows.set(seat.row, [...(rows.get(seat.row) ?? []), entry]);
    }
    return {
      capacity: seats.length,
      surcharges: surchargeMap(hall.cinema.seatPrices),
      rows: [...rows].map(([row, rowSeats]) => ({ row, seats: rowSeats })),
    };
  });
}

/** Ids of the seats of a showtime that are booked or on hold. Always read live from the database. */
export async function takenSeatIds(showtimeId: number): Promise<number[]> {
  const rows = await prisma.reservationSeat.findMany({
    where: { showtimeId, reservation: blockingReservation() },
    select: { seatId: true },
  });
  return rows.map((r) => r.seatId);
}

/** Number of booked or held seats per showtime. Always read live from the database. */
export async function takenSeatCounts(showtimeIds: number[]): Promise<Map<number, number>> {
  if (showtimeIds.length === 0) return new Map();
  const groups = await prisma.reservationSeat.groupBy({
    by: ["showtimeId"],
    where: { showtimeId: { in: showtimeIds }, reservation: blockingReservation() },
    _count: { _all: true },
  });
  return new Map(groups.map((g) => [g.showtimeId, g._count._all]));
}

/**
 * Seat map for a showtime: every seat in the hall, grouped by row and flagged available/taken.
 * Showtime details and the hall layout come from the cache; which seats are taken is always live.
 */
export async function getSeatMap(showtimeId: number) {
  const { value: showtime } = await getShowtimeDetails(showtimeId);
  if (!showtime) throw notFound("Showtime");

  const [{ value: layout }, taken] = await Promise.all([getHallLayout(showtime.hallId), takenSeatIds(showtimeId)]);
  const takenIds = new Set(taken);
  const priceOf = (type: SeatType) => seatPrice(showtime.price, layout.surcharges[type]);
  const typesInHall = [...new Set(layout.rows.flatMap((r) => r.seats.map((s) => s.type)))];

  return {
    showtime: {
      id: showtime.id,
      movie: { id: showtime.movie.id, title: showtime.movie.title },
      hall: showtime.hall,
      startsAt: showtime.startsAt,
      endsAt: showtime.endsAt,
      price: showtime.price,
      bookable: new Date(showtime.startsAt).getTime() > Date.now(),
    },
    capacity: layout.capacity,
    available: layout.capacity - takenIds.size,
    /** Price per seat type in this hall, e.g. { STANDARD: "12", VIP: "16" } */
    prices: Object.fromEntries(typesInHall.map((type) => [type, priceOf(type)])),
    rows: layout.rows.map(({ row, seats }) => ({
      row,
      seats: seats.map((seat) => ({ ...seat, price: priceOf(seat.type), available: !takenIds.has(seat.id) })),
    })),
  };
}
