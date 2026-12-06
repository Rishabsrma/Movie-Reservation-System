import type { Prisma } from "../db.js";

/**
 * Reservations whose seats are unavailable to others: confirmed bookings and holds that haven't
 * expired yet. (An expired hold stops blocking its seats immediately, even before the sweeper
 * has cleaned it up.)
 */
export const blockingReservation = (now = new Date()): Prisma.ReservationWhereInput => ({
  OR: [{ status: "ACTIVE" }, { status: "PENDING", expiresAt: { gt: now } }],
});
