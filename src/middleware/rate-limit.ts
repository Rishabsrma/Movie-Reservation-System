import { MemoryStore, rateLimit, type ClientRateLimitInfo, type Options, type Store } from "express-rate-limit";
import { RedisStore, type RedisReply } from "rate-limit-redis";
import { config } from "../config.js";
import { logger } from "../lib/logger.js";
import { getRedis } from "../lib/redis.js";

/**
 * Rate-limit counters live in Redis when REDIS_URL is set, so every API instance shares them
 * (otherwise each instance would allow the full limit on its own). If Redis is unreachable the
 * limiter switches to per-instance memory counters instead of letting everything through.
 */
export class StoreWithFallback implements Store {
  readonly localKeys = false;
  private readonly fallback = new MemoryStore();
  private lastWarning = 0;

  constructor(private readonly primary: Store) {}

  get prefix() {
    return this.primary.prefix;
  }

  init(options: Options) {
    this.fallback.init(options);
    // A failed initial script load is retried by RedisStore on first use.
    void Promise.resolve(this.primary.init?.(options)).catch(() => {});
  }

  private async attempt<T>(primary: () => Promise<T>, fallback: () => Promise<T> | T): Promise<T> {
    try {
      return await primary();
    } catch (err) {
      if (Date.now() - this.lastWarning > 30_000) {
        this.lastWarning = Date.now();
        logger.warn({ err: err instanceof Error ? err.message : err }, "Rate limiter using local memory (Redis unavailable)");
      }
      return fallback();
    }
  }

  increment(key: string): Promise<ClientRateLimitInfo> {
    return this.attempt(async () => this.primary.increment(key), () => this.fallback.increment(key));
  }
  decrement(key: string): Promise<void> {
    return this.attempt(async () => this.primary.decrement(key), () => this.fallback.decrement(key));
  }
  resetKey(key: string): Promise<void> {
    return this.attempt(async () => this.primary.resetKey(key), () => this.fallback.resetKey(key));
  }
  get(key: string): Promise<ClientRateLimitInfo | undefined> {
    return this.attempt(async () => this.primary.get?.(key), () => this.fallback.get(key));
  }
}

/** Each limiter needs its own store (and Redis key prefix). */
function storeFor(name: string): Store | undefined {
  const redis = getRedis();
  if (!redis) return undefined; // express-rate-limit's default in-memory store
  return new StoreWithFallback(
    new RedisStore({
      prefix: `rl:${name}:`,
      sendCommand: (command: string, ...args: string[]) => redis.call(command, ...args) as Promise<RedisReply>,
    }),
  );
}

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
  store: storeFor("api"),
  windowMs: config.RATE_LIMIT_WINDOW_MS,
  limit: config.RATE_LIMIT_MAX,
});

/**
 * Login / password change: only *failed* attempts count, per IP. Slows password guessing
 * without bothering people who simply log in a lot.
 */
export const loginLimiter = rateLimit({
  ...common,
  store: storeFor("login"),
  windowMs: config.AUTH_RATE_LIMIT_WINDOW_MS,
  limit: config.AUTH_RATE_LIMIT_MAX,
  skipSuccessfulRequests: true,
});

/** Signup: every attempt counts, per IP, to stop mass account creation. */
export const signupLimiter = rateLimit({
  ...common,
  store: storeFor("signup"),
  windowMs: config.AUTH_RATE_LIMIT_WINDOW_MS,
  limit: config.AUTH_RATE_LIMIT_MAX,
});
