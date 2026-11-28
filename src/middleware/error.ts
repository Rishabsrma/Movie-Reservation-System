import type { NextFunction, Request, Response } from "express";
import { ZodError } from "zod";
import { Prisma } from "../db.js";
import { HttpError } from "../lib/http-error.js";
import { logger } from "../lib/logger.js";

export function notFoundHandler(req: Request, res: Response) {
  res.status(404).json({ error: `Route ${req.method} ${req.path} not found` });
}

export function errorHandler(err: unknown, req: Request, res: Response, _next: NextFunction) {
  if (err instanceof HttpError) {
    res.status(err.status).json({ error: err.message, ...(err.details ? { details: err.details } : {}) });
    return;
  }

  if (err instanceof ZodError) {
    res.status(400).json({
      error: "Validation failed",
      details: err.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
    });
    return;
  }

  // Errors from body parsing (malformed JSON, body too large, ...) carry their own 4xx status.
  const { status, type } = err as { status?: unknown; type?: unknown };
  if (typeof status === "number" && status >= 400 && status < 500 && typeof type === "string") {
    res.status(status).json({ error: status === 413 ? "Request body too large" : "Malformed request body" });
    return;
  }

  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    switch (err.code) {
      case "P2002":
        res.status(409).json({ error: "A record with these values already exists" });
        return;
      case "P2003":
        res.status(409).json({ error: "This record is still referenced by other records" });
        return;
      case "P2025":
        res.status(404).json({ error: "Resource not found" });
        return;
    }
  }

  // Unexpected: log the details server-side, never leak them to the client.
  (req.log ?? logger).error({ err }, "Unhandled error");
  res.status(500).json({ error: "Internal server error" });
}
