import { prisma, Prisma } from "../db.js";
import { badRequest, conflict, notFound } from "../lib/http-error.js";
import { isUniqueViolation } from "../lib/db-errors.js";
import { seatPrice, surchargeMap } from "../lib/pricing.js";
import { hallSummary } from "./showtimes.js";

export const MAX_SEATS_PER_RESERVATION = 10;

type Requester = { sub: number; role: string };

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
 * Reserve seats for a showtime.
 *
 * Overbooking protection: every held seat is a row in reservation_seats with
 * UNIQUE(showtime_id, seat_id). Everything runs in one transaction, so if any seat is already
 * taken (including by a request racing us right now) the insert fails, the whole reservation is
 * rolled back, and the user gets 409. A seat can never be sold twice.
 */
export async function createReservation(userId: number, showtimeId: number, seatIds: number[]) {
  const uniqueSeatIds = [...new Set(seatIds)];
  if (uniqueSeatIds.length !== seatIds.length) throw badRequest("Duplicate seats in request");

  try {
    return await prisma.$transaction(async (tx) => {
      const showtime = await tx.showtime.findUnique({
        where: { id: showtimeId },
        include: { hall: { select: { cinema: { select: { seatPrices: true } } } } },
      });
      if (!showtime) throw notFound("Showtime");
      if (showtime.startsAt.getTime() <= Date.now()) throw badRequest("This showtime has already started");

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
      return tx.reservation.create({
        data: {
          userId,
          showtimeId,
          totalPrice: priced.reduce((sum, p) => sum.add(p.price), new Prisma.Decimal(0)),
          seatLabels: seats.map((s) => `${s.row}${s.number}`),
          seats: { create: priced.map((p) => ({ showtimeId, seatId: p.seat.id, price: p.price })) },
        },
        include: reservationInclude,
      });
    });
  } catch (err) {
    // Lost a race: another reservation grabbed one of these seats between our check and our insert.
    if (isUniqueViolation(err)) throw conflict("Some seats were just taken by someone else. Please pick again.");
    throw err;
  }
}

export async function listUserReservations(userId: number, scope: "upcoming" | "past" | "all") {
  const now = new Date();
  const showtimeFilter =
    scope === "upcoming" ? { startsAt: { gt: now } } : scope === "past" ? { startsAt: { lte: now } } : undefined;

  return prisma.reservation.findMany({
    where: { userId, showtime: showtimeFilter },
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

/** Cancel an upcoming reservation. Deleting its reservation_seats rows frees the seats. */
export async function cancelReservation(id: number, requester: Requester) {
  return prisma.$transaction(async (tx) => {
    const reservation = await tx.reservation.findUnique({ where: { id }, include: { showtime: true } });
    if (!reservation || (reservation.userId !== requester.sub && requester.role !== "ADMIN")) {
      throw notFound("Reservation");
    }
    if (reservation.showtime.startsAt.getTime() <= Date.now()) {
      throw badRequest("Only upcoming reservations can be cancelled");
    }

    // Conditional update: if two cancel requests race, only one flips ACTIVE -> CANCELLED.
    const { count } = await tx.reservation.updateMany({
      where: { id, status: "ACTIVE" },
      data: { status: "CANCELLED", cancelledAt: new Date() },
    });
    if (count === 0) throw conflict("Reservation is already cancelled");

    await tx.reservationSeat.deleteMany({ where: { reservationId: id } });
    return tx.reservation.findUniqueOrThrow({ where: { id }, include: reservationInclude });
  });
}
