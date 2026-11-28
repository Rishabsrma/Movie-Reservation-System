import { rateLimit, type Options } from "express-rate-limit";
import { config } from "../config.js";

const common: Partial<Options> = {
  standardHeaders: "draft-8", // RateLimit / RateLimit-Policy response headers
  legacyHeaders: false,
  handler: (_req, res, _next, options) => {
    res.status(options.statusCode).json({ error: "Too many requests, please try again later" });
  },
};

/** General limit for every API request, per client IP. */
export const apiLimiter = rateLimit({
  ...common,
  windowMs: config.RATE_LIMIT_WINDOW_MS,
  limit: config.RATE_LIMIT_MAX,
});

/**
 * Login / password change: only *failed* attempts count, per IP. Slows password guessing
 * without bothering people who simply log in a lot.
 */
export const loginLimiter = rateLimit({
  ...common,
  windowMs: config.AUTH_RATE_LIMIT_WINDOW_MS,
  limit: config.AUTH_RATE_LIMIT_MAX,
  skipSuccessfulRequests: true,
});

/** Signup: every attempt counts, per IP, to stop mass account creation. */
export const signupLimiter = rateLimit({
  ...common,
  windowMs: config.AUTH_RATE_LIMIT_WINDOW_MS,
  limit: config.AUTH_RATE_LIMIT_MAX,
});
