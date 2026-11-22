import { Router } from "express";
import { z } from "zod";
import { prisma } from "../db.js";
import { hashPassword, publicUser, signToken, verifyPassword } from "../lib/auth.js";
import { conflict, notFound, unauthorized } from "../lib/http-error.js";
import { parse } from "../lib/validate.js";
import { currentUserId, requireAuth } from "../middleware/auth.js";

export const authRouter = Router();

const SignupBody = z.object({
  email: z.email().transform((e) => e.toLowerCase()),
  // bcrypt only uses the first 72 bytes of a password
  password: z.string().min(8, "Password must be at least 8 characters").max(72),
  name: z.string().trim().min(1).max(100),
});

const LoginBody = z.object({
  email: z.email().transform((e) => e.toLowerCase()),
  password: z.string().min(1),
});

/** POST /api/auth/signup: create a regular user account. */
authRouter.post("/signup", async (req, res) => {
  const body = parse(SignupBody, req.body);

  const existing = await prisma.user.findUnique({ where: { email: body.email } });
  if (existing) throw conflict("An account with this email already exists");

  // Role is never taken from the request: everyone signs up as USER.
  const user = await prisma.user.create({
    data: { email: body.email, name: body.name, passwordHash: await hashPassword(body.password) },
  });

  res.status(201).json({ user: publicUser(user), token: signToken(user) });
});

/** POST /api/auth/login: exchange email + password for a JWT. */
authRouter.post("/login", async (req, res) => {
  const body = parse(LoginBody, req.body);

  const user = await prisma.user.findUnique({ where: { email: body.email } });
  // Same message whether the email or the password is wrong, so emails can't be enumerated.
  if (!user || !(await verifyPassword(body.password, user.passwordHash))) {
    throw unauthorized("Invalid email or password");
  }

  res.json({ user: publicUser(user), token: signToken(user) });
});

/** GET /api/auth/me: the logged-in user's profile. */
authRouter.get("/me", requireAuth, async (req, res) => {
  const user = await prisma.user.findUnique({ where: { id: currentUserId(req) } });
  if (!user) throw notFound("User");
  res.json(publicUser(user));
});
