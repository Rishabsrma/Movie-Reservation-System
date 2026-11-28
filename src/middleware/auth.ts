import type { NextFunction, Request, Response } from "express";
import { verifyAccessToken, type TokenPayload } from "../lib/auth.js";
import { forbidden, unauthorized } from "../lib/http-error.js";
import { prisma } from "../db.js";

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: TokenPayload;
    }
  }
}

/**
 * Requires a valid `Authorization: Bearer <token>` header.
 * The role is re-read from the database so promotions/demotions take effect immediately
 * instead of waiting for the old token to expire.
 */
export async function requireAuth(req: Request, _res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (!header?.startsWith("Bearer ")) throw unauthorized();

  let payload: TokenPayload;
  try {
    payload = verifyAccessToken(header.slice("Bearer ".length));
  } catch {
    throw unauthorized("Invalid or expired token");
  }

  const user = await prisma.user.findUnique({ where: { id: payload.sub }, select: { id: true, role: true } });
  if (!user) throw unauthorized("User no longer exists");

  req.user = { sub: user.id, role: user.role };
  next();
}

export function requireAdmin(req: Request, _res: Response, next: NextFunction) {
  if (!req.user) throw unauthorized();
  if (req.user.role !== "ADMIN") throw forbidden("Admin access required");
  next();
}

/** Convenience: the authenticated user's id (only call after requireAuth). */
export const currentUserId = (req: Request): number => {
  if (!req.user) throw unauthorized();
  return req.user.sub;
};
