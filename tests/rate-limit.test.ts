import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// This file needs low limits, so it sets them before loading the app.
// (Vitest isolates modules per test file, so other files keep the high test limits.)
let app: import("express").Express;
let disconnect: () => Promise<void>;

beforeAll(async () => {
  vi.stubEnv("AUTH_RATE_LIMIT_MAX", "3");
  vi.stubEnv("RATE_LIMIT_MAX", "8");
  const { createApp } = await import("../src/app.js");
  const { prisma } = await import("../src/db.js");
  app = createApp();
  disconnect = () => prisma.$disconnect();
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await disconnect();
});

describe("rate limiting", () => {
  it("blocks repeated failed logins with 429", async () => {
    const attempt = () => request(app).post("/api/auth/login").send({ email: "nobody@test.local", password: "wrong12345" });
    for (let i = 0; i < 3; i++) expect((await attempt()).status).toBe(401);

    const blocked = await attempt();
    expect(blocked.status).toBe(429);
    expect(blocked.body.error).toMatch(/Too many requests/);
    expect(blocked.headers["ratelimit-policy"]).toBeDefined();
  });

  it("applies a general per-IP limit to the whole API", async () => {
    // 4 requests were already used by the test above; the limit is 8.
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) statuses.push((await request(app).get("/api/genres")).status);
    expect(statuses.slice(0, 4).every((s) => s === 200)).toBe(true);
    expect(statuses.at(-1)).toBe(429);
  });
});

describe("shared (Redis) rate-limit store with fallback", () => {
  it("uses the shared store while it works and local memory when it fails", async () => {
    const { MemoryStore } = await import("express-rate-limit");
    const { StoreWithFallback } = await import("../src/middleware/rate-limit.js");

    const shared = new MemoryStore(); // stands in for Redis
    let sharedIsDown = false;
    const flaky = {
      init: (o: import("express-rate-limit").Options) => shared.init(o),
      increment: (k: string) => (sharedIsDown ? Promise.reject(new Error("ECONNREFUSED")) : shared.increment(k)),
      decrement: (k: string) => shared.decrement(k),
      resetKey: (k: string) => shared.resetKey(k),
    };
    const store = new StoreWithFallback(flaky);
    store.init({ windowMs: 60_000 } as import("express-rate-limit").Options);

    expect((await store.increment("ip")).totalHits).toBe(1);
    expect((await store.increment("ip")).totalHits).toBe(2); // counted in the shared store
    sharedIsDown = true;
    expect((await store.increment("ip")).totalHits).toBe(1); // counting continues locally
    expect((await store.increment("ip")).totalHits).toBe(2);
    shared.shutdown();
  });
});
