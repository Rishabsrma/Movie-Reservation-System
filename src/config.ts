import "dotenv/config";
import { z } from "zod";

const EXAMPLE_SECRET = "change-me-to-a-long-random-string";

/** "a, b ,c" -> ["a","b","c"] */
const csv = z
  .string()
  .default("")
  .transform((s) =>
    s
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean),
  );

const EnvSchema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    PORT: z.coerce.number().int().positive().default(3000),
    LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).optional(),

    DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),

    // Redis (optional): shared cache + rate-limit counters across instances
    REDIS_URL: z
      .string()
      .optional()
      .transform((s) => s?.trim() || undefined)
      .pipe(z.url({ protocol: /^rediss?$/, error: "REDIS_URL must look like redis://host:6379" }).optional()),
    /** redis (needs REDIS_URL) | memory (per process) | none. Defaults to redis when REDIS_URL is set, else memory. */
    CACHE_DRIVER: z.enum(["redis", "memory", "none"]).optional(),
    CACHE_TTL_SECONDS: z.coerce.number().int().min(1).max(86_400).default(60),

    // Auth
    JWT_SECRET: z.string().min(16, "JWT_SECRET must be at least 16 characters"),
    JWT_EXPIRES_IN: z.string().default("15m"),
    REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(7),
    /** bcrypt work factor. 12 is a good production default; tests lower it for speed. */
    BCRYPT_ROUNDS: z.coerce.number().int().min(4).max(15).default(12),

    // HTTP
    /** Browser origins allowed to call the API (comma-separated). */
    CORS_ORIGINS: csv.default(["http://localhost:5173"]),
    /** Number of reverse proxies in front of the app (Docker/nginx/load balancer), so client IPs are read correctly. */
    TRUST_PROXY: z.coerce.number().int().min(0).default(0),
    /** Serve Swagger UI at /docs and the OpenAPI document at /openapi.json. */
    API_DOCS: z.stringbool().default(true),

    // Rate limiting
    RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
    RATE_LIMIT_MAX: z.coerce.number().int().positive().default(300),
    AUTH_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(15 * 60_000),
    AUTH_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(10),

    // Business rules
    SHOWTIME_BUFFER_MINUTES: z.coerce.number().int().min(0).default(15),
    /** How long seats stay held during checkout before they are released. */
    HOLD_MINUTES: z.coerce.number().int().min(1).max(60).default(10),
    /** Most unexpired holds one user may have at once (across showtimes), to stop seat hoarding. */
    MAX_HOLDS_PER_USER: z.coerce.number().int().min(1).max(20).default(3),
  })
  .superRefine((env, ctx) => {
    if (env.CACHE_DRIVER === "redis" && !env.REDIS_URL) {
      ctx.addIssue({ code: "custom", path: ["CACHE_DRIVER"], message: "CACHE_DRIVER=redis needs REDIS_URL" });
    }
    if (env.NODE_ENV !== "production") return;
    // Refuse to boot in production with weak or example settings.
    if (env.JWT_SECRET.length < 32 || env.JWT_SECRET === EXAMPLE_SECRET) {
      ctx.addIssue({
        code: "custom",
        path: ["JWT_SECRET"],
        message: "In production JWT_SECRET must be a unique random string of at least 32 characters",
      });
    }
    if (env.CORS_ORIGINS.some((o) => o === "*")) {
      ctx.addIssue({ code: "custom", path: ["CORS_ORIGINS"], message: "Wildcard CORS origin is not allowed in production" });
    }
  });

const parsed = EnvSchema.safeParse(process.env);
if (!parsed.success) {
  console.error("Invalid environment configuration:");
  for (const issue of parsed.error.issues) console.error(`  ${issue.path.join(".")}: ${issue.message}`);
  process.exit(1);
}

export const config = parsed.data;
export const isProduction = config.NODE_ENV === "production";
export const cacheDriver = config.CACHE_DRIVER ?? (config.REDIS_URL ? "redis" : "memory");
