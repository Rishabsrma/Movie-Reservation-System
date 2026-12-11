import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// Points the app at a Redis that isn't running. Everything must keep working: the cache falls
// back to the database and rate limits fall back to local memory (they must still apply).
let app: import("express").Express;
let cleanup: () => Promise<void>;

beforeAll(async () => {
  vi.stubEnv("REDIS_URL", "redis://127.0.0.1:6399"); // nothing listens here
  vi.stubEnv("CACHE_DRIVER", "redis");
  vi.stubEnv("AUTH_RATE_LIMIT_MAX", "2");
  const { createApp } = await import("../src/app.js");
  const { prisma } = await import("../src/db.js");
  const { closeRedis } = await import("../src/lib/redis.js");
  app = createApp();
  cleanup = async () => {
    await closeRedis();
    await prisma.$disconnect();
  };
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await cleanup();
});

describe("when Redis is unreachable", () => {
  it("still serves requests straight from the database", async () => {
    for (let i = 0; i < 2; i++) {
      const res = await request(app).get("/api/genres").expect(200);
      expect(res.headers["x-cache"]).toBe("MISS");
    }
  });

  it("reports Redis as unreachable without failing the health check", async () => {
    const res = await request(app).get("/health").expect(200);
    expect(res.body).toMatchObject({ status: "degraded", database: { status: "ok" }, redis: { status: "unreachable" }, cache: "redis" });
  });

  it("keeps enforcing rate limits using local memory", async () => {
    const attempt = () => request(app).post("/api/auth/login").send({ email: "nobody@test.local", password: "wrong12345" });
    expect((await attempt()).status).toBe(401);
    expect((await attempt()).status).toBe(401);
    expect((await attempt()).status).toBe(429);
  });
});
