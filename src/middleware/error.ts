import type { NextFunction, Request, Response } from "express";
import { ZodError } from "zod";
import { Prisma } from "../db.js";
import { HttpError } from "../lib/http-error.js";

export function notFoundHandler(req: Request, res: Response) {
  res.status(404).json({ error: `Route ${req.method} ${req.path} not found` });
}

export function errorHandler(err: unknown, _req: Request, res: Response, _next: NextFunction) {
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

  // Malformed JSON body (thrown by express.json())
  if (err instanceof SyntaxError && "body" in err) {
    res.status(400).json({ error: "Malformed JSON body" });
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

  console.error(err);
  res.status(500).json({ error: "Internal server error" });
}
