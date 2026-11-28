import bcrypt from "bcryptjs";
import jwt, { type SignOptions } from "jsonwebtoken";
import { config } from "../config.js";
import type { Role } from "../db.js";

export interface TokenPayload {
  sub: number;
  role: Role;
}

const JWT_OPTIONS = { algorithm: "HS256", issuer: "movie-reservation-api", audience: "movie-reservation-client" } as const;
const BCRYPT_COST = config.BCRYPT_ROUNDS;

export const hashPassword = (plain: string) => bcrypt.hash(plain, BCRYPT_COST);
export const verifyPassword = (plain: string, hash: string) => bcrypt.compare(plain, hash);

/**
 * A real bcrypt hash of a random string. When a login email doesn't exist we still compare the
 * password against this, so "unknown email" takes as long as "wrong password" and response
 * timing can't reveal which emails are registered.
 */
const DUMMY_HASH = bcrypt.hashSync("timing-equaliser-not-a-real-password", BCRYPT_COST);
export const burnPasswordCheck = (plain: string) => bcrypt.compare(plain, DUMMY_HASH);

/** Short-lived access token sent as `Authorization: Bearer <token>`. */
export function signAccessToken(user: { id: number; role: Role }): string {
  return jwt.sign({ role: user.role }, config.JWT_SECRET, {
    ...JWT_OPTIONS,
    subject: String(user.id),
    expiresIn: config.JWT_EXPIRES_IN as SignOptions["expiresIn"],
  });
}

export function verifyAccessToken(token: string): TokenPayload {
  // Pinning the algorithm prevents "alg: none" and algorithm-confusion attacks.
  const decoded = jwt.verify(token, config.JWT_SECRET, {
    algorithms: [JWT_OPTIONS.algorithm],
    issuer: JWT_OPTIONS.issuer,
    audience: JWT_OPTIONS.audience,
  }) as jwt.JwtPayload;
  const sub = Number(decoded.sub);
  if (!Number.isInteger(sub) || sub <= 0) throw new Error("Invalid subject");
  return { sub, role: decoded.role as Role };
}

/** Strip the password hash before sending a user to the client. */
export function publicUser<T extends { passwordHash: string }>(user: T): Omit<T, "passwordHash"> {
  const { passwordHash: _ignored, ...rest } = user;
  return rest;
}
