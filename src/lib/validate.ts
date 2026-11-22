import { z } from "zod";

/** Parse with a zod schema; throws ZodError (mapped to 400 by the error handler). */
export const parse = <T extends z.ZodType>(schema: T, data: unknown): z.infer<T> => schema.parse(data);

export const IdParam = z.object({ id: z.coerce.number().int().positive() });

/** YYYY-MM-DD, interpreted as a UTC calendar day. */
export const DateString = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Expected a date like 2026-12-31");

export const Pagination = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});

export function dayRangeUtc(date: string): { start: Date; end: Date } {
  const start = new Date(`${date}T00:00:00.000Z`);
  if (Number.isNaN(start.getTime())) throw new z.ZodError([{ code: "custom", path: ["date"], message: "Invalid date", input: date }]);
  const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
  return { start, end };
}
