import { Prisma } from "../db.js";
import type { SeatType } from "../generated/prisma/client.js";
import { zonedClock } from "./time.js";

/**
 * Ticket pricing.
 *
 *   showtime price  = set by the admin, or by default from the cinema's rules:
 *                     matinee / evening price by local start time, plus a weekend surcharge
 *   seat price      = showtime price + the cinema's surcharge for that seat type (never below 0)
 *
 * The price actually paid is stored on every reservation seat, so later price changes never
 * rewrite history.
 */

type Money = Prisma.Decimal | string | number;

export const SEAT_TYPES = ["STANDARD", "VIP", "ACCESSIBLE", "COUPLE"] as const satisfies readonly SeatType[];

export interface CinemaPricing {
  timezone: string;
  matineePrice: Money;
  eveningPrice: Money;
  eveningStartsAt: number;
  weekendSurcharge: Money;
}

/** Default price for a showtime starting at `startsAt`, following the cinema's rules. */
export function defaultShowtimePrice(cinema: CinemaPricing, startsAt: Date): Prisma.Decimal {
  const { minutes, weekend } = zonedClock(startsAt, cinema.timezone);
  const base = new Prisma.Decimal(minutes >= cinema.eveningStartsAt ? cinema.eveningPrice : cinema.matineePrice);
  return weekend ? base.add(cinema.weekendSurcharge) : base;
}

/** Surcharge per seat type, from a cinema's seat_type_prices rows (missing types = 0). */
export function surchargeMap(rows: { seatType: SeatType; surcharge: Money }[]): Record<SeatType, Prisma.Decimal> {
  const map = Object.fromEntries(SEAT_TYPES.map((t) => [t, new Prisma.Decimal(0)])) as Record<SeatType, Prisma.Decimal>;
  for (const r of rows) map[r.seatType] = new Prisma.Decimal(r.surcharge);
  return map;
}

/** Price of one seat: showtime price + seat-type surcharge, never negative. */
export function seatPrice(showtimePrice: Money, surcharge: Money): Prisma.Decimal {
  return Prisma.Decimal.max(0, new Prisma.Decimal(showtimePrice).add(surcharge));
}
