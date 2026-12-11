import { Router, type CookieOptions, type Request, type Response } from "express";
import { z } from "zod";
import { isProduction } from "../config.js";
import { prisma } from "../db.js";
import { burnPasswordCheck, hashPassword, publicUser, verifyPassword } from "../lib/auth.js";
import { badRequest, conflict, notFound, unauthorized } from "../lib/http-error.js";
import { apiDoc } from "../lib/openapi.js";
import { parse } from "../lib/validate.js";
import { currentUserId, requireAuth } from "../middleware/auth.js";
import { loginLimiter, signupLimiter } from "../middleware/rate-limit.js";
import {
  createSession,
  refreshSession,
  revokeAllUserSessions,
  revokeSession,
  type ClientInfo,
  type IssuedTokens,
} from "../services/sessions.js";

export const authRouter = Router();

const REFRESH_COOKIE = "refresh_token";

/**
 * The refresh token goes in an httpOnly cookie for browsers: JavaScript (and so XSS) can't read
 * it, SameSite=Strict stops other sites from sending it, and it's only sent to /api/auth.
 * It's also returned in the JSON body for non-browser clients (mobile apps, scripts, api.http).
 */
const refreshCookieOptions = (expires?: Date): CookieOptions => ({
  httpOnly: true,
  secure: isProduction,
  sameSite: "strict",
  path: "/api/auth",
  expires,
});

const Password = z
  .string()
  .min(8, "Password must be at least 8 characters")
  // bcrypt only uses the first 72 bytes of a password
  .refine((p) => Buffer.byteLength(p, "utf8") <= 72, "Password is too long (max 72 bytes)")
  .refine((p) => /[a-zA-Z]/.test(p) && /\d/.test(p), "Password must contain at least one letter and one number");

const Email = z
  .email()
  .max(254)
  .transform((e) => e.toLowerCase());

const SignupBody = z.object({
  email: Email,
  password: Password,
  name: z.string().trim().min(1).max(100),
});

const LoginBody = z
  .object({
    email: Email,
    password: z.string().min(1).max(1024),
  })
  .meta({ example: { email: "user@cinema.local", password: "User@12345" } }); // the seeded demo user

const RefreshBody = z.object({ refreshToken: z.string().min(1).max(512).optional() }).optional();

const ChangePasswordBody = z.object({
  currentPassword: z.string().min(1).max(1024),
  newPassword: Password,
});

const clientInfo = (req: Request): ClientInfo => ({ userAgent: req.get("user-agent"), ip: req.ip });

function sendTokens(res: Response, status: number, user: object, tokens: IssuedTokens) {
  res.cookie(REFRESH_COOKIE, tokens.refreshToken, refreshCookieOptions(tokens.refreshTokenExpiresAt));
  res.status(status).json({
    user,
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken,
    refreshTokenExpiresAt: tokens.refreshTokenExpiresAt,
  });
}

/** Refresh token from the cookie (browsers) or the body (other clients). */
function presentedRefreshToken(req: Request): string | undefined {
  const fromCookie = (req.cookies as Record<string, string> | undefined)?.[REFRESH_COOKIE];
  return fromCookie ?? parse(RefreshBody, req.body)?.refreshToken;
}

apiDoc({
  method: "post", path: "/api/auth/signup", tag: "Auth", access: "public",
  summary: "Create an account",
  description: "Always creates a regular USER. Returns tokens like login. Rate limited per IP.",
  body: SignupBody,
  responses: { 201: "{ user, accessToken, refreshToken, refreshTokenExpiresAt }; the refresh token is also set as an httpOnly cookie" },
  errors: [409],
});
/** POST /api/auth/signup: create a regular user account. */
authRouter.post("/signup", signupLimiter, async (req, res) => {
  const body = parse(SignupBody, req.body);

  const existing = await prisma.user.findUnique({ where: { email: body.email } });
  if (existing) throw conflict("An account with this email already exists");

  // Role is never taken from the request: everyone signs up as USER.
  const user = await prisma.user.create({
    data: { email: body.email, name: body.name, passwordHash: await hashPassword(body.password) },
  });

  sendTokens(res, 201, publicUser(user), await createSession(user, clientInfo(req)));
});

apiDoc({
  method: "post", path: "/api/auth/login", tag: "Auth", access: "public",
  summary: "Log in",
  description: "Rate limited per IP. Paste the accessToken into Authorize to try the other endpoints.",
  body: LoginBody,
  responses: { 200: "{ user, accessToken, refreshToken, refreshTokenExpiresAt }; the refresh token is also set as an httpOnly cookie" },
  errors: [401],
});
/** POST /api/auth/login: exchange email + password for an access token and a refresh token. */
authRouter.post("/login", loginLimiter, async (req, res) => {
  const body = parse(LoginBody, req.body);

  const user = await prisma.user.findUnique({ where: { email: body.email } });
  if (!user) {
    await burnPasswordCheck(body.password); // keep timing identical to a wrong password
    throw unauthorized("Invalid email or password");
  }
  if (!(await verifyPassword(body.password, user.passwordHash))) throw unauthorized("Invalid email or password");

  sendTokens(res, 200, publicUser(user), await createSession(user, clientInfo(req)));
});

apiDoc({
  method: "post", path: "/api/auth/refresh", tag: "Auth", access: "public",
  summary: "Get a new access token",
  description: "Uses the refresh token from the cookie (browsers) or the body (other clients). Refresh tokens are single use: a new one is returned, and reusing an old one ends the whole session family.",
  body: RefreshBody,
  responses: { 200: "New tokens, as for login" },
  errors: [401],
});
/** POST /api/auth/refresh: get a new access token (and a new refresh token). */
authRouter.post("/refresh", async (req, res) => {
  const token = presentedRefreshToken(req);
  if (!token) throw unauthorized("Refresh token missing");

  try {
    const tokens = await refreshSession(token, clientInfo(req));
    const user = await prisma.user.findUniqueOrThrow({ where: { id: tokens.userId } });
    sendTokens(res, 200, publicUser(user), tokens);
  } catch (err) {
    res.clearCookie(REFRESH_COOKIE, refreshCookieOptions());
    throw err;
  }
});

apiDoc({
  method: "post", path: "/api/auth/logout", tag: "Auth", access: "public",
  summary: "Log out this session",
  description: "Uses the refresh token from the cookie or the body.",
  body: RefreshBody,
  responses: { 204: "Logged out" },
});
/** POST /api/auth/logout: end this session. */
authRouter.post("/logout", async (req, res) => {
  const token = presentedRefreshToken(req);
  if (token) await revokeSession(token);
  res.clearCookie(REFRESH_COOKIE, refreshCookieOptions());
  res.status(204).end();
});

apiDoc({
  method: "post", path: "/api/auth/logout-all", tag: "Auth", access: "user",
  summary: "Log out of all devices",
  responses: { 204: "All sessions ended" },
});
/** POST /api/auth/logout-all: end every session of the current user (all devices). */
authRouter.post("/logout-all", requireAuth, async (req, res) => {
  await revokeAllUserSessions(currentUserId(req));
  res.clearCookie(REFRESH_COOKIE, refreshCookieOptions());
  res.status(204).end();
});

apiDoc({
  method: "post", path: "/api/auth/change-password", tag: "Auth", access: "user",
  summary: "Change password",
  description: "Needs the current password. Ends all other sessions and returns fresh tokens for this one.",
  body: ChangePasswordBody,
  responses: { 200: "New tokens, as for login" },
});
/** POST /api/auth/change-password: requires the current password; logs out all other sessions. */
authRouter.post("/change-password", requireAuth, loginLimiter, async (req, res) => {
  const body = parse(ChangePasswordBody, req.body);
  const user = await prisma.user.findUnique({ where: { id: currentUserId(req) } });
  if (!user) throw notFound("User");
  if (!(await verifyPassword(body.currentPassword, user.passwordHash))) {
    throw unauthorized("Current password is incorrect");
  }
  if (body.currentPassword === body.newPassword) throw badRequest("New password must be different");

  await prisma.user.update({ where: { id: user.id }, data: { passwordHash: await hashPassword(body.newPassword) } });
  await revokeAllUserSessions(user.id);

  // Keep the caller logged in with a fresh session.
  sendTokens(res, 200, publicUser(user), await createSession(user, clientInfo(req)));
});

apiDoc({
  method: "get", path: "/api/auth/me", tag: "Auth", access: "user",
  summary: "The logged-in user",
  responses: { 200: "{ id, email, name, role, createdAt }" },
});
/** GET /api/auth/me: the logged-in user's profile. */
authRouter.get("/me", requireAuth, async (req, res) => {
  const user = await prisma.user.findUnique({ where: { id: currentUserId(req) } });
  if (!user) throw notFound("User");
  res.json(publicUser(user));
});
