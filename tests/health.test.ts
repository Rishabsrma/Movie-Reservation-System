import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { prisma } from "../src/db.js";
import { api } from "./helpers.js";

afterEach(() => vi.restoreAllMocks());
afterAll(() => prisma.$disconnect());

describe("health checks", () => {
  it("liveness only says the process is up", async () => {
    const res = await api().get("/health/live").expect(200);
    expect(res.body).toEqual({ status: "ok", uptimeSeconds: expect.any(Number) });
  });

  it("readiness checks the database and reports Redis as disabled when not configured", async () => {
    for (const path of ["/health", "/health/ready"]) {
      const res = await api().get(path).expect(200);
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.body).toEqual({
        status: "ok",
        uptimeSeconds: expect.any(Number),
        database: { status: "ok", latencyMs: expect.any(Number) },
        redis: { status: "disabled" },
        cache: "none",
      });
    }
  });

  it("is not ready (503) when the database is down", async () => {
    vi.spyOn(prisma, "$queryRaw").mockRejectedValueOnce(new Error("connection refused"));
    const res = await api().get("/health/ready").expect(503);
    expect(res.body).toMatchObject({ status: "error", database: { status: "unreachable" } });

    await api().get("/health/live").expect(200); // still alive: no restart needed for a DB blip
  });

  it("gives up on a database that doesn't answer instead of hanging", async () => {
    vi.spyOn(prisma, "$queryRaw").mockReturnValueOnce(new Promise(() => {}) as never);
    const started = Date.now();
    const res = await api().get("/health/ready").expect(503);
    expect(res.body.database).toEqual({ status: "timeout" });
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});
