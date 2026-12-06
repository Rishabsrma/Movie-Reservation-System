/**
 * Timezone helpers (no dependencies; uses the IANA database built into Node's Intl).
 *
 * All instants are stored in UTC. A cinema's timezone decides which *local* calendar day a
 * showtime belongs to: in Tokyo, 2026-03-10T16:00Z is 01:00 on 11 March.
 */

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatters.set(timeZone, f);
  }
  return f;
}

/** True for valid IANA timezone names such as "Europe/London" or "UTC". */
export function isValidTimeZone(timeZone: string): boolean {
  try {
    formatterFor(timeZone);
    return true;
  } catch {
    return false;
  }
}

/** Wall-clock fields of an instant in a timezone. */
function zonedParts(instant: Date, timeZone: string) {
  const parts: Record<string, number> = {};
  for (const p of formatterFor(timeZone).formatToParts(instant)) {
    if (p.type !== "literal") parts[p.type] = Number(p.value);
  }
  return parts as { year: number; month: number; day: number; hour: number; minute: number; second: number };
}

/** How far ahead of UTC the timezone is at that instant, in ms (e.g. +9h for Tokyo). */
function offsetMs(instant: Date, timeZone: string): number {
  const p = zonedParts(instant, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(instant.getTime() / 1000) * 1000;
}

/**
 * The UTC instant at which the given local wall-clock time occurs in the timezone.
 * Handles DST: the offset is re-checked at the candidate instant.
 */
export function zonedTimeToUtc(
  local: { year: number; month: number; day: number; hour?: number; minute?: number },
  timeZone: string,
): Date {
  const wall = Date.UTC(local.year, local.month - 1, local.day, local.hour ?? 0, local.minute ?? 0);
  let guess = wall - offsetMs(new Date(wall), timeZone);
  guess = wall - offsetMs(new Date(guess), timeZone);
  return new Date(guess);
}

const parseDate = (date: string) => {
  const [year, month, day] = date.split("-").map(Number) as [number, number, number];
  return { year, month, day };
};

/** [start, end) of a local calendar day (YYYY-MM-DD) in the timezone. 23 or 25 hours long on DST days. */
export function zonedDayRange(date: string, timeZone: string): { start: Date; end: Date } {
  const d = parseDate(date);
  const next = new Date(Date.UTC(d.year, d.month - 1, d.day + 1));
  return {
    start: zonedTimeToUtc(d, timeZone),
    end: zonedTimeToUtc({ year: next.getUTCFullYear(), month: next.getUTCMonth() + 1, day: next.getUTCDate() }, timeZone),
  };
}

/** The local calendar date (YYYY-MM-DD) of an instant in the timezone. */
export function zonedDate(instant: Date, timeZone: string): string {
  const p = zonedParts(instant, timeZone);
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

/** Adds whole calendar days to a YYYY-MM-DD string. */
export function addDays(date: string, days: number): string {
  const d = parseDate(date);
  return new Date(Date.UTC(d.year, d.month - 1, d.day + days)).toISOString().slice(0, 10);
}

/** Local wall-clock details of an instant: minutes after midnight and whether it's a weekend (Sat/Sun). */
export function zonedClock(instant: Date, timeZone: string): { minutes: number; weekend: boolean } {
  const p = zonedParts(instant, timeZone);
  const weekday = new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay(); // 0 = Sunday
  return { minutes: p.hour * 60 + p.minute, weekend: weekday === 0 || weekday === 6 };
}

/** "17:30" -> 1050 minutes after midnight, and back. */
export const parseClock = (hhmm: string) => {
  const [h, m] = hhmm.split(":").map(Number) as [number, number];
  return h * 60 + m;
};
export const formatClock = (minutes: number) =>
  `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
