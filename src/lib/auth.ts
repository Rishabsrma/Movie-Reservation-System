import bcrypt from "bcryptjs";
import jwt, { type SignOptions } from "jsonwebtoken";
import { config } from "../config.js";
import type { Role } from "../db.js";

export interface TokenPayload {
  sub: number;
  role: Role;
}

export const hashPassword = (plain: string) => bcrypt.hash(plain, 10);
export const verifyPassword = (plain: string, hash: string) => bcrypt.compare(plain, hash);

export function signToken(user: { id: number; role: Role }): string {
  return jwt.sign({ role: user.role }, config.JWT_SECRET, {
    subject: String(user.id),
    expiresIn: config.JWT_EXPIRES_IN as SignOptions["expiresIn"],
  });
}

export function verifyToken(token: string): TokenPayload {
  const decoded = jwt.verify(token, config.JWT_SECRET) as jwt.JwtPayload;
  return { sub: Number(decoded.sub), role: decoded.role as Role };
}

/** Strip the password hash before sending a user to the client. */
export function publicUser<T extends { passwordHash: string }>(user: T): Omit<T, "passwordHash"> {
  const { passwordHash: _ignored, ...rest } = user;
  return rest;
}
