import { createHash, randomBytes, randomUUID } from "node:crypto";
import { config } from "../config.js";
import { prisma } from "../db.js";
import { signAccessToken } from "../lib/auth.js";
import { unauthorized } from "../lib/http-error.js";

/**
 * Login sessions = short-lived access token (JWT, ~15 min) + long-lived refresh token.
 *
 * Refresh tokens are random strings; only their SHA-256 hash is stored. They are rotated on
 * every use: the old one is revoked and a new one is issued in the same family. If a revoked
 * token is ever presented again, someone is replaying a stolen token, so the entire family is
 * revoked and both the attacker and the real user must log in again.
 */

export interface ClientInfo {
  userAgent?: string;
  ip?: string;
}

export interface IssuedTokens {
  userId: number;
  accessToken: string;
  refreshToken: string;
  refreshTokenExpiresAt: Date;
}

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

async function issueRefreshToken(userId: number, familyId: string, client: ClientInfo) {
  const refreshToken = randomBytes(48).toString("base64url");
  const expiresAt = new Date(Date.now() + config.REFRESH_TOKEN_TTL_DAYS * 86_400_000);
  await prisma.refreshToken.create({
    data: {
      userId,
      familyId,
      tokenHash: hashToken(refreshToken),
      expiresAt,
      userAgent: client.userAgent?.slice(0, 255),
      ip: client.ip,
    },
  });
  return { refreshToken, expiresAt };
}

/** Start a new session (login / signup). */
export async function createSession(user: { id: number; role: "USER" | "ADMIN" }, client: ClientInfo): Promise<IssuedTokens> {
  const { refreshToken, expiresAt } = await issueRefreshToken(user.id, randomUUID(), client);
  return { userId: user.id, accessToken: signAccessToken(user), refreshToken, refreshTokenExpiresAt: expiresAt };
}

/** Exchange a refresh token for a new access token + new refresh token (rotation). */
export async function refreshSession(presented: string, client: ClientInfo): Promise<IssuedTokens> {
  const stored = await prisma.refreshToken.findUnique({
    where: { tokenHash: hashToken(presented) },
    include: { user: { select: { id: true, role: true } } },
  });
  if (!stored) throw unauthorized("Invalid refresh token");

  if (stored.revokedAt) {
    // Reuse of a rotated token: assume theft and kill the whole session family.
    await revokeFamily(stored.familyId);
    throw unauthorized("Refresh token has already been used; please log in again");
  }
  if (stored.expiresAt <= new Date()) throw unauthorized("Refresh token expired; please log in again");

  // Conditional revoke so two simultaneous refreshes with the same token can't both succeed.
  const { count } = await prisma.refreshToken.updateMany({
    where: { id: stored.id, revokedAt: null },
    data: { revokedAt: new Date() },
  });
  if (count === 0) {
    await revokeFamily(stored.familyId);
    throw unauthorized("Refresh token has already been used; please log in again");
  }

  const { refreshToken, expiresAt } = await issueRefreshToken(stored.userId, stored.familyId, client);
  return { userId: stored.userId, accessToken: signAccessToken(stored.user), refreshToken, refreshTokenExpiresAt: expiresAt };
}

/** Log out one session. Unknown tokens are ignored so logout is always safe to call. */
export async function revokeSession(presented: string): Promise<void> {
  const stored = await prisma.refreshToken.findUnique({ where: { tokenHash: hashToken(presented) } });
  if (stored) await revokeFamily(stored.familyId);
}

export async function revokeFamily(familyId: string): Promise<void> {
  await prisma.refreshToken.updateMany({ where: { familyId, revokedAt: null }, data: { revokedAt: new Date() } });
}

/** Log out everywhere (e.g. after a password change). */
export async function revokeAllUserSessions(userId: number): Promise<void> {
  await prisma.refreshToken.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } });
}

/** Housekeeping: delete tokens that expired more than a day ago. */
export async function purgeExpiredTokens(): Promise<number> {
  const { count } = await prisma.refreshToken.deleteMany({
    where: { expiresAt: { lt: new Date(Date.now() - 86_400_000) } },
  });
  return count;
}
