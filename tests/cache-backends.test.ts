import RedisMock from "ioredis-mock";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Cache, MemoryBackend, RedisBackend, type CacheBackend } from "../src/lib/cache.js";

// Unit tests for the cache itself. The Redis backend runs against ioredis-mock (an in-process
// fake Redis), so no Redis server is needed.

afterEach(() => {
  vi.useRealTimers();
});

describe("Redis cache backend", () => {
  it("caches values as JSON with a TTL, and invalidates by namespace", async () => {
    const redis = new RedisMock();
    const cache = new Cache(new RedisBackend(redis), 60);
    const load = vi.fn(async () => ({ when: new Date("2030-01-01T10:00:00Z"), n: 1 }));

    const miss = await cache.wrap(["catalog"], "k", load);
    expect(miss).toEqual({ hit: false, value: { when: "2030-01-01T10:00:00.000Z", n: 1 } });
    const hit = await cache.wrap(["catalog"], "k", load);
    expect(hit).toEqual({ hit: true, value: miss.value });
    expect(load).toHaveBeenCalledTimes(1);

    const [key] = await redis.keys("cache:catalog*");
    expect(await redis.ttl(key!)).toBeGreaterThan(55);

    // Unrelated namespace: still cached. Same namespace: reloaded.
    await cache.invalidate("venues");
    expect((await cache.wrap(["catalog"], "k", load)).hit).toBe(true);
    await cache.invalidate("catalog");
    expect((await cache.wrap(["catalog"], "k", load)).hit).toBe(false);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("shares invalidation between API instances using the same Redis", async () => {
    const redis = new RedisMock();
    const instanceA = new Cache(new RedisBackend(redis), 60);
    const instanceB = new Cache(new RedisBackend(redis), 60);
    const load = async () => "data";

    await instanceA.wrap(["schedule", "venues"], "day", load);
    expect((await instanceB.wrap(["schedule", "venues"], "day", load)).hit).toBe(true);
    await instanceB.invalidate("schedule"); // e.g. an admin edit handled by instance B
    expect((await instanceA.wrap(["schedule", "venues"], "day", load)).hit).toBe(false);
  });
});

describe("memory cache backend", () => {
  it("expires entries after their TTL", async () => {
    vi.useFakeTimers();
    const cache = new Cache(new MemoryBackend(), 30);
    await cache.wrap(["catalog"], "k", async () => 1);
    expect((await cache.wrap(["catalog"], "k", async () => 1)).hit).toBe(true);
    vi.advanceTimersByTime(31_000);
    expect((await cache.wrap(["catalog"], "k", async () => 1)).hit).toBe(false);
  });

  it("evicts the oldest entries when full", async () => {
    const cache = new Cache(new MemoryBackend(2), 60);
    for (const k of ["a", "b", "c"]) await cache.wrap(["catalog"], k, async () => k);
    expect((await cache.wrap(["catalog"], "a", async () => "a")).hit).toBe(false);
    expect((await cache.wrap(["catalog"], "c", async () => "c")).hit).toBe(true);
  });
});

describe("cache failures", () => {
  it("fall back to loading from the database and never throw", async () => {
    const broken: CacheBackend = {
      versions: () => Promise.reject(new Error("connection refused")),
      get: () => Promise.reject(new Error("connection refused")),
      set: () => Promise.reject(new Error("connection refused")),
      bump: () => Promise.reject(new Error("connection refused")),
    };
    const cache = new Cache(broken, 60);
    expect(await cache.wrap(["catalog"], "k", async () => ({ ok: true }))).toEqual({ hit: false, value: { ok: true } });
    await expect(cache.invalidate("catalog")).resolves.toBeUndefined();
  });

  it("is a pass-through when disabled", async () => {
    const cache = new Cache(undefined);
    const load = vi.fn(async () => 42);
    await cache.wrap(["catalog"], "k", load);
    await cache.wrap(["catalog"], "k", load);
    expect(load).toHaveBeenCalledTimes(2);
  });
});
