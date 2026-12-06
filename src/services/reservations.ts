import { config } from "../config.js";
import { prisma, Prisma } from "../db.js";
import { isUniqueViolation } from "../lib/db-errors.js";
import { badRequest, conflict, notFound } from "../lib/http-error.js";
import { publishSeatChanges, type SeatChange } from "../lib/live.js";
import { seatPrice, surchargeMap } from "../lib/pricing.js";
import { hallSummary } from "./showtimes.js";

export const MAX_SEATS_PER_RESERVATION = 10;

type Requester = { sub: number; role: string };
type Db = Prisma.TransactionClient | typeof prisma;

const reservationInclude = {
  showtime: {
    select: {
      id: true,
      startsAt: true,
      endsAt: true,
      price: true,
      movie: { select: { id: true, title: true, posterUrl: true } },
      hall: hallSummary,
    },
  },
  seats: { select: { price: true, seat: { select: { id: true, row: true, number: true, type: true } } } },
} satisfies Prisma.ReservationInclude;

/**
 * Booking is two steps:
 *
 *   1. Hold:    POST /reservations creates a PENDING reservation. Its seats are inserted into
 *               reservation_seats straight away, so nobody else can take them, and it expires
 *               after HOLD_MINUTES.
 *   2. Confirm: POST /reservations/:id/confirm turns the hold into an ACTIVE booking (this is
 *               where payment will plug in).
 *
 * Overbooking protection is the same for holds and bookings: UNIQUE(showtime_id, seat_id) on
 * reservation_seats, inside one transaction. Expired holds stop counting as taken immediately,
 * and their rows are cleared by expireHolds(): before every new hold on that showtime and by a
 * background sweeper.
 */

/**
 * Marks holds past their expiry as EXPIRED and frees their seats (optionally for one showtime).
 * Returns what was expired, with the freed seats. Safe to run concurrently and from several instances.
 */
export async function expireHolds(db: Db = prisma, showtimeId?: number) {
  const showtimeFilter = showtimeId ? Prisma.sql`AND showtime_id = ${showtimeId}` : Prisma.empty;
  return db.$queryRaw<{ id: number; showtimeId: number; seatIds: number[] }[]>`
    WITH expired AS (
      UPDATE reservations SET status = 'EXPIRED'
      WHERE status = 'PENDING' AND expires_at <= now() ${showtimeFilter}
      RETURNING id, showtime_id
    ), freed AS (
      DELETE FROM reservation_seats rs USING expired e WHERE rs.reservation_id = e.id
      RETURNING rs.reservation_id, rs.seat_id
    )
    SELECT e.id, e.showtime_id AS "showtimeId",
           COALESCE(array_agg(f.seat_id) FILTER (WHERE f.seat_id IS NOT NULL), '{}') AS "seatIds"
    FROM expired e LEFT JOIN freed f ON f.reservation_id = e.id
    GROUP BY e.id, e.showtime_id`;
}

/** Background job: expire due holds everywhere and tell open seat maps. */
export async function sweepExpiredHolds() {
  const expired = await expireHolds();
  await publishSeatChanges(expired.map((e) => ({ showtimeId: e.showtimeId, seatIds: e.seatIds, available: true })));
  return expired;
}

/** Releases a hold (or cancels a booking). Returns the freed seat ids, or null if it wasn't releasable. */
async function release(db: Db, id: number, fromStatuses: ("PENDING" | "ACTIVE")[]) {
  const { count } = await db.reservation.updateMany({
    where: { id, status: { in: fromStatuses } },
    data: { status: "CANCELLED", cancelledAt: new Date() },
  });
  if (count === 0) return null;
  const seats = await db.reservationSeat.findMany({ where: { reservationId: id }, select: { seatId: true } });
  await db.reservationSeat.deleteMany({ where: { reservationId: id } });
  return seats.map((s) => s.seatId);
}

/**
 * Step 1: hold seats for HOLD_MINUTES.
 * Holding again for the same showtime replaces the user's previous hold there (e.g. they changed
 * their seat selection), and a user can hold seats for at most MAX_HOLDS_PER_USER showtimes at once.
 */
export async function createHold(userId: number, showtimeId: number, seatIds: number[]) {
  const uniqueSeatIds = [...new Set(seatIds)];
  if (uniqueSeatIds.length !== seatIds.length) throw badRequest("Duplicate seats in request");

  try {
    const { hold, freedSeatIds } = await prisma.$transaction(async (tx) => {
      const showtime = await tx.showtime.findUnique({
        where: { id: showtimeId },
        include: { hall: { select: { cinema: { select: { seatPrices: true } } } } },
      });
      if (!showtime) throw notFound("Showtime");
      if (showtime.startsAt.getTime() <= Date.now()) throw badRequest("This showtime has already started");

      // Free seats from expired holds on this showtime, and replace the user's own previous hold.
      const freedSeatIds = (await expireHolds(tx, showtimeId)).flatMap((e) => e.seatIds);
      const previous = await tx.reservation.findMany({ where: { userId, showtimeId, status: "PENDING" }, select: { id: true } });
      for (const p of previous) freedSeatIds.push(...((await release(tx, p.id, ["PENDING"])) ?? []));

      const otherHolds = await tx.reservation.count({
        where: { userId, status: "PENDING", expiresAt: { gt: new Date() } },
      });
      if (otherHolds >= config.MAX_HOLDS_PER_USER) {
        throw conflict(`You already have seats on hold for ${otherHolds} showtimes; check out or release one first`);
      }

      const seats = await tx.seat.findMany({
        where: { id: { in: uniqueSeatIds }, hallId: showtime.hallId },
        orderBy: [{ row: "asc" }, { number: "asc" }],
      });
      if (seats.length !== uniqueSeatIds.length) {
        const found = new Set(seats.map((s) => s.id));
        throw badRequest("Some seats do not exist in this showtime's hall", {
          invalidSeatIds: uniqueSeatIds.filter((id) => !found.has(id)),
        });
      }

      // Friendly pre-check so we can tell the user *which* seats are gone.
      // (Not sufficient on its own under concurrency; the unique constraint is the real guard.)
      const alreadyTaken = await tx.reservationSeat.findMany({
        where: { showtimeId, seatId: { in: uniqueSeatIds } },
        include: { seat: true },
      });
      if (alreadyTaken.length > 0) {
        throw conflict("Some seats are already taken", {
          takenSeats: alreadyTaken.map((t) => `${t.seat.row}${t.seat.number}`),
        });
      }

      // Each seat costs the showtime price plus its seat type's surcharge (read fresh, never cached).
      const surcharges = surchargeMap(showtime.hall.cinema.seatPrices);
      const priced = seats.map((s) => ({ seat: s, price: seatPrice(showtime.price, surcharges[s.type]) }));
      const hold = await tx.reservation.create({
        data: {
          userId,
          showtimeId,
          status: "PENDING",
          expiresAt: new Date(Date.now() + config.HOLD_MINUTES * 60_000),
          totalPrice: priced.reduce((sum, p) => sum.add(p.price), new Prisma.Decimal(0)),
          seatLabels: seats.map((s) => `${s.row}${s.number}`),
          seats: { create: priced.map((p) => ({ showtimeId, seatId: p.seat.id, price: p.price })) },
        },
        include: reservationInclude,
      });
      return { hold, freedSeatIds };
    });

    const taken = new Set(uniqueSeatIds);
    await publishSeatChanges([
      { showtimeId, seatIds: freedSeatIds.filter((id) => !taken.has(id)), available: true },
      { showtimeId, seatIds: uniqueSeatIds, available: false },
    ]);
    return hold;
  } catch (err) {
    // Lost a race: another reservation grabbed one of these seats between our check and our insert.
    if (isUniqueViolation(err)) throw conflict("Some seats were just taken by someone else. Please pick again.");
    throw err;
  }
}

/**
 * Step 2: confirm a hold, making it a booking. Only the person who holds the seats can do this,
 * and only before the hold expires and the showtime starts.
 */
export async function confirmReservation(id: number, requester: Requester) {
  const reservation = await prisma.reservation.findUnique({ where: { id }, include: { showtime: true } });
  if (!reservation || reservation.userId !== requester.sub) throw notFound("Reservation");
  if (reservation.status === "ACTIVE") throw conflict("This booking is already confirmed");
  if (reservation.showtime.startsAt.getTime() <= Date.now()) throw badRequest("This showtime has already started");

  // Conditional update: succeeds only while the hold is still PENDING and unexpired, so a hold
  // can't be confirmed after it ran out (even if the sweeper hasn't cleaned it up yet).
  const { count } = await prisma.reservation.updateMany({
    where: { id, status: "PENDING", expiresAt: { gt: new Date() } },
    data: { status: "ACTIVE", confirmedAt: new Date(), expiresAt: null },
  });
  if (count === 0) {
    throw conflict(
      reservation.status === "CANCELLED"
        ? "This hold was released; please pick your seats again"
        : "Your hold has expired; please pick your seats again",
    );
  }
  return prisma.reservation.findUniqueOrThrow({ where: { id }, include: reservationInclude });
}

/** The user's bookings and current holds (holds that were never confirmed are left out once they end). */
export async function listUserReservations(userId: number, scope: "upcoming" | "past" | "all") {
  const now = new Date();
  const showtimeFilter =
    scope === "upcoming" ? { startsAt: { gt: now } } : scope === "past" ? { startsAt: { lte: now } } : undefined;

  return prisma.reservation.findMany({
    where: {
      userId,
      showtime: showtimeFilter,
      OR: [{ confirmedAt: { not: null } }, { status: "PENDING", expiresAt: { gt: now } }],
    },
    include: reservationInclude,
    orderBy: { showtime: { startsAt: scope === "past" ? "desc" : "asc" } },
  });
}

export async function getReservation(id: number, requester: Requester) {
  const reservation = await prisma.reservation.findUnique({
    where: { id },
    include: { ...reservationInclude, user: { select: { id: true, name: true, email: true } } },
  });
  // Regular users get 404 for other people's reservations, so they can't probe which ids exist.
  if (!reservation || (reservation.userId !== requester.sub && requester.role !== "ADMIN")) {
    throw notFound("Reservation");
  }
  return reservation;
}

/** Cancel an upcoming booking, or release a hold. Deleting its reservation_seats rows frees the seats. */
export async function cancelReservation(id: number, requester: Requester) {
  const { cancelled, change } = await prisma.$transaction(async (tx) => {
    const reservation = await tx.reservation.findUnique({ where: { id }, include: { showtime: true } });
    if (!reservation || (reservation.userId !== requester.sub && requester.role !== "ADMIN")) {
      throw notFound("Reservation");
    }
    if (reservation.showtime.startsAt.getTime() <= Date.now()) {
      throw badRequest("Only upcoming reservations can be cancelled");
    }

    // Conditional update: if two cancel requests race, only one flips the status.
    const freed = await release(tx, id, ["PENDING", "ACTIVE"]);
    if (!freed) {
      throw conflict(reservation.status === "EXPIRED" ? "This hold has already expired" : "Reservation is already cancelled");
    }
    const change: SeatChange = { showtimeId: reservation.showtimeId, seatIds: freed, available: true };
    return { cancelled: await tx.reservation.findUniqueOrThrow({ where: { id }, include: reservationInclude }), change };
  });
  await publishSeatChanges([change]);
  return cancelled;
}
