import { Redis } from "ioredis";
import { config } from "../config.js";
import { logger } from "./logger.js";

/**
 * One shared Redis connection (only if REDIS_URL is set).
 *
 * Redis is an optimisation, never a dependency: commands fail fast while it's unreachable
 * (no offline queue, short timeouts) so callers can fall back to the database / local memory,
 * and the client keeps reconnecting in the background.
 */
let client: Redis | undefined;
let unavailable = false;

export function getRedis(): Redis | undefined {
  if (!config.REDIS_URL) return undefined;
  if (!client) {
    client = new Redis(config.REDIS_URL, {
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
      connectTimeout: 2_000,
      commandTimeout: 500,
      retryStrategy: (attempt) => Math.min(attempt * 250, 5_000),
    });
    // Log state changes only, not every failed reconnect attempt.
    client.on("error", (err: Error) => {
      if (!unavailable) logger.warn({ err: err.message }, "Redis unavailable; falling back to the database and local memory");
      unavailable = true;
    });
    client.on("ready", () => {
      if (unavailable) logger.info("Redis connection restored");
      unavailable = false;
    });
  }
  return client;
}

/** "disabled" (no REDIS_URL), "ok" or "unreachable". Used by the health check. */
export async function redisStatus(): Promise<"disabled" | "ok" | "unreachable"> {
  const redis = getRedis();
  if (!redis) return "disabled";
  try {
    return (await redis.ping()) === "PONG" ? "ok" : "unreachable";
  } catch {
    return "unreachable";
  }
}

export async function closeRedis(): Promise<void> {
  if (!client) return;
  const c = client;
  client = undefined;
  await c.quit().catch(() => c.disconnect());
}
