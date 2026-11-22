import { Prisma } from "../db.js";

/** True if the error is a unique-constraint violation (Postgres 23505 / Prisma P2002). */
export function isUniqueViolation(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002";
}

/** True if the error was raised by the named database constraint (e.g. our exclusion constraint). */
export function isConstraintViolation(err: unknown, constraint: string): boolean {
  if (!(err instanceof Error)) return false;
  const e = err as Error & { meta?: unknown; cause?: unknown };
  const text = [e.message, JSON.stringify(e.meta ?? {}), String(e.cause ?? "")].join(" ");
  return text.includes(constraint);
}
