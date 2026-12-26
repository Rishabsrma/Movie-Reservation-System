import { Redis } from "ioredis";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * Runs against a real Redis server, so the parts a fake Redis can't cover are tested too: the
 * rate limiter's Lua scripts, key expiry and pub/sub between API instances.
 * Skipped unless TEST_REDIS_URL is set (CI sets it). Locally, point it at a database you don't
 * use for anything else, e.g. TEST_REDIS_URL=redis://localhost:6379/15: the rate-limit and
 * cache keys there are cleared before the run.
 */
const TEST_REDIS_URL = process.env.TEST_REDIS_URL;

describe.skipIf(!TEST_REDIS_URL)("with a real Redis", () => {
  let app: import("express").Express;
  let redis: Redis;
  let cleanup: () => Promise<void>;
  let helpers: typeof import("./helpers.js");

  beforeAll(async () => {
    redis = new Redis(TEST_REDIS_URL!);
    for (const pattern of ["rl:*", "cache:*"]) {
      const keys = await redis.keys(pattern);
      if (keys.length) await redis.del(...keys);
    }

    vi.stubEnv("REDIS_URL", TEST_REDIS_URL!);
    vi.stubEnv("CACHE_DRIVER", "redis");
    vi.stubEnv("AUTH_RATE_LIMIT_MAX", "2");
    const { createApp } = await import("../src/app.js");
    const { prisma } = await import("../src/db.js");
    const { closeRedis, getRedis } = await import("../src/lib/redis.js");
    const { closeLive } = await import("../src/lib/live.js");
    helpers = await import("./helpers.js");
    app = createApp();

    // The app's client connects in the background and refuses commands until it's connected
    // (so it fails fast when Redis is down). Wait for it, or the first test races the connection.
    const client = getRedis()!;
    if (client.status !== "ready") await new Promise((resolve) => client.once("ready", resolve));
    cleanup = async () => {
      await closeLive();
      await closeRedis();
      await prisma.$disconnect();
    };
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await cleanup?.();
    redis?.disconnect();
  });

  it("reports Redis as healthy", async () => {
    const res = await request(app).get("/health/ready").expect(200);
    expect(res.body).toMatchObject({ status: "ok", redis: { status: "ok", latencyMs: expect.any(Number) }, cache: "redis" });
  });

  it("keeps rate-limit counters in Redis", async () => {
    const attempt = () => request(app).post("/api/auth/login").send({ email: "nobody@test.local", password: "wrong12345" });
    expect((await attempt()).status).toBe(401);
    expect((await attempt()).status).toBe(401);
    expect((await attempt()).status).toBe(429);

    // The counter lives in Redis (shared by every API instance) and expires with the window.
    const [key] = await redis.keys("rl:login:*");
    expect(Number(await redis.get(key!))).toBeGreaterThanOrEqual(2);
    expect(await redis.pttl(key!)).toBeGreaterThan(0);
  });

  it("caches public reads in Redis", async () => {
    expect((await request(app).get("/api/genres").expect(200)).headers["x-cache"]).toBe("MISS");
    expect((await request(app).get("/api/genres").expect(200)).headers["x-cache"]).toBe("HIT");
    expect(await redis.keys("cache:catalog*")).not.toHaveLength(0);
  });

  it("publishes seat changes through Redis, so viewers on other instances see them", async () => {
    const { publishSeatChanges } = await import("../src/lib/live.js");
    const { makeHall, makeMovie, makeShowtime, makeUser, hoursFromNow } = helpers;

    // Plays "another API instance": a separate connection subscribed to the same channel.
    const otherInstance = new Redis(TEST_REDIS_URL!);
    const messages: { showtimeId: number; seatIds: number[]; available: boolean }[] = [];
    otherInstance.on("message", (_channel: string, raw: string) => messages.push(JSON.parse(raw)));
    await otherInstance.subscribe("seat-changes");

    try {
      // The app's own subscriber connects lazily; publish pings until messages go through Redis.
      for (let i = 0; i < 50 && messages.length === 0; i++) {
        await publishSeatChanges([{ showtimeId: -1, seatIds: [1], available: true }]);
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(messages.length).toBeGreaterThan(0);

      const { hall, seats } = await makeHall(1, 4);
      const movie = await makeMovie();
      const showtime = await makeShowtime({ hallId: hall.id, movieId: movie.id, startsAt: hoursFromNow(24) });
      const user = await makeUser();
      await request(app).post("/api/reservations").set("Authorization", user.auth).send({ showtimeId: showtime.id, seatIds: [seats[0]!.id] }).expect(201);

      await vi.waitFor(() => {
        expect(messages).toContainEqual({ showtimeId: showtime.id, seatIds: [seats[0]!.id], available: false });
      });
    } finally {
      otherInstance.disconnect();
    }
  });
});
