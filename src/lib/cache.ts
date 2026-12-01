import type { Response } from "express";
import type { Redis } from "ioredis";
import { cacheDriver, config } from "../config.js";
import { logger } from "./logger.js";
import { getRedis } from "./redis.js";

/**
 * Read-through cache for public, read-heavy data (movies, genres, cinemas, halls, schedules).
 *
 * Invalidation uses namespace versions. Each cached entry depends on one or more namespaces,
 * and the current version of each is part of its key:
 *
 *     cache:catalog3.venues7.schedule12:showtimes:{...}
 *
 * A write bumps the versions of the namespaces it touches, so every dependent entry is
 * instantly unreachable (and simply expires later via its TTL). This is O(1) per write,
 * needs no key scanning, and is race-safe: a reader that loaded data before a write finished
 * stores it under the *old* version, which no one reads again.
 *
 * Seat availability is never cached; routes combine cached schedule data with live counts.
 */

/** catalog = movies + genres, venues = cinemas + halls + seats, schedule = showtimes. */
export type Namespace = "catalog" | "venues" | "schedule";

export interface CacheBackend {
  versions(namespaces: Namespace[]): Promise<number[]>;
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
  bump(namespaces: Namespace[]): Promise<void>;
}

const versionKey = (ns: Namespace) => `cache:ver:${ns}`;

export class RedisBackend implements CacheBackend {
  constructor(private readonly redis: Redis) {}

  async versions(namespaces: Namespace[]) {
    const values = await this.redis.mget(namespaces.map(versionKey));
    return values.map((v) => Number(v ?? 0));
  }
  get(key: string) {
    return this.redis.get(key);
  }
  async set(key: string, value: string, ttlSeconds: number) {
    await this.redis.set(key, value, "EX", ttlSeconds);
  }
  async bump(namespaces: Namespace[]) {
    const pipeline = this.redis.multi();
    for (const ns of namespaces) pipeline.incr(versionKey(ns));
    await pipeline.exec();
  }
}

/** In-process cache for a single instance (or local development without Redis). */
export class MemoryBackend implements CacheBackend {
  private readonly entries = new Map<string, { value: string; expiresAt: number }>();
  private readonly nsVersions = new Map<Namespace, number>();

  constructor(private readonly maxEntries = 5_000) {}

  async versions(namespaces: Namespace[]) {
    return namespaces.map((ns) => this.nsVersions.get(ns) ?? 0);
  }
  async get(key: string) {
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      this.entries.delete(key);
      return null;
    }
    return entry.value;
  }
  async set(key: string, value: string, ttlSeconds: number) {
    // Maps iterate in insertion order, so the first key is the oldest entry.
    if (this.entries.size >= this.maxEntries) this.entries.delete(this.entries.keys().next().value!);
    this.entries.set(key, { value, expiresAt: Date.now() + ttlSeconds * 1000 });
  }
  async bump(namespaces: Namespace[]) {
    for (const ns of namespaces) this.nsVersions.set(ns, (this.nsVersions.get(ns) ?? 0) + 1);
    // Old-version entries can never be read again; drop them now instead of waiting for the TTL.
    for (const key of this.entries.keys()) {
      const deps = key.split(":")[1] ?? ""; // e.g. "catalog3.venues7"
      if (namespaces.some((ns) => deps.split(".").some((d) => d.startsWith(ns)))) this.entries.delete(key);
    }
  }
}

/** The shape a value has after JSON.stringify + JSON.parse (Date and Decimal become strings). */
export type Jsonified<T> = T extends { toJSON(): infer R }
  ? R
  : T extends (infer U)[]
    ? Jsonified<U>[]
    : T extends object
      ? { [K in keyof T]: Jsonified<T[K]> }
      : T;

export interface Cached<T> {
  value: T;
  hit: boolean;
}

export class Cache {
  constructor(
    private readonly backend: CacheBackend | undefined,
    private readonly defaultTtl = config.CACHE_TTL_SECONDS,
  ) {}

  get enabled() {
    return this.backend !== undefined;
  }

  /**
   * Returns the cached value for `key`, or runs `load` and caches its result.
   * Values go through JSON (Dates become ISO strings, Decimals become strings), exactly as they
   * would in an HTTP response, and are returned in that form on both hits and misses.
   * Any cache failure falls back to `load`, so a broken cache can never break a request.
   */
  async wrap<T>(namespaces: Namespace[], key: string, load: () => Promise<T>, ttlSeconds = this.defaultTtl): Promise<Cached<Jsonified<T>>> {
    if (!this.backend) return { value: toJson(await load()), hit: false };

    let fullKey: string | undefined;
    try {
      const versions = await this.backend.versions(namespaces);
      fullKey = `cache:${namespaces.map((ns, i) => `${ns}${versions[i]}`).join(".")}:${key}`;
      const raw = await this.backend.get(fullKey);
      if (raw !== null) return { value: JSON.parse(raw) as Jsonified<T>, hit: true };
    } catch (err) {
      logCacheError(err);
      fullKey = undefined;
    }

    const json = JSON.stringify(await load()) ?? "null";
    if (fullKey) this.backend.set(fullKey, json, ttlSeconds).catch(logCacheError);
    return { value: JSON.parse(json) as Jsonified<T>, hit: false };
  }

  /** Call after a successful write so dependent cached data is refreshed on next read. */
  async invalidate(...namespaces: Namespace[]): Promise<void> {
    if (!this.backend) return;
    try {
      await this.backend.bump(namespaces);
    } catch (err) {
      // Entries expire via their TTL anyway, so the worst case is briefly stale public data.
      logCacheError(err);
    }
  }
}

const toJson = <T>(value: T): Jsonified<T> => JSON.parse(JSON.stringify(value) ?? "null") as Jsonified<T>;

let lastCacheErrorLog = 0;
function logCacheError(err: unknown) {
  // At most one log line per 30s, so an outage doesn't flood the logs.
  if (Date.now() - lastCacheErrorLog < 30_000) return;
  lastCacheErrorLog = Date.now();
  logger.warn({ err: err instanceof Error ? err.message : err }, "Cache unavailable; serving from the database");
}

/** Sets the X-Cache header (HIT / MISS) and returns the value, for routes that serve cached data. */
export function markCache<T>(res: Response, result: Cached<T>): T {
  res.setHeader("X-Cache", result.hit ? "HIT" : "MISS");
  return result.value;
}

function createBackend(): CacheBackend | undefined {
  if (cacheDriver === "none") return undefined;
  const redis = cacheDriver === "redis" ? getRedis() : undefined;
  return redis ? new RedisBackend(redis) : new MemoryBackend();
}

export const cache = new Cache(createBackend());
