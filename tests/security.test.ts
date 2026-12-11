import jwt from "jsonwebtoken";
import { afterAll, describe, expect, it } from "vitest";
import { prisma } from "../src/db.js";
import { api } from "./helpers.js";

afterAll(() => prisma.$disconnect());

let n = 0;
async function signup(password = "password123") {
  const email = `sec-${Date.now()}-${++n}@test.local`;
  const res = await api().post("/api/auth/signup").send({ email, password, name: "Sec" }).expect(201);
  return { email, password, ...res.body } as {
    email: string;
    password: string;
    accessToken: string;
    refreshToken: string;
    user: { id: number };
  };
}

const cookieHeader = (res: { headers: Record<string, unknown> }) => {
  const raw = res.headers["set-cookie"] as string[] | string | undefined;
  return (Array.isArray(raw) ? raw : raw ? [raw] : []).find((c) => c.startsWith("refresh_token="));
};

describe("refresh tokens", () => {
  it("sets a secure httpOnly cookie scoped to /api/auth", async () => {
    const email = `cookie-${Date.now()}@test.local`;
    const res = await api().post("/api/auth/signup").send({ email, password: "password123", name: "C" }).expect(201);
    const cookie = cookieHeader(res)!;
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Strict/i);
    expect(cookie).toMatch(/Path=\/api\/auth/i);
  });

  it("rotates on refresh, and reusing an old token revokes the whole session", async () => {
    const s = await signup();

    const r1 = await api().post("/api/auth/refresh").send({ refreshToken: s.refreshToken }).expect(200);
    expect(r1.body.refreshToken).not.toBe(s.refreshToken);
    await api().get("/api/auth/me").set("Authorization", `Bearer ${r1.body.accessToken}`).expect(200);

    // Attacker replays the original (already rotated) token -> rejected...
    await api().post("/api/auth/refresh").send({ refreshToken: s.refreshToken }).expect(401);
    // ...and the legitimate newer token is revoked too (whole family killed).
    await api().post("/api/auth/refresh").send({ refreshToken: r1.body.refreshToken }).expect(401);
  });

  it("works with the cookie instead of the body", async () => {
    const email = `cookie2-${Date.now()}@test.local`;
    const login = await api().post("/api/auth/signup").send({ email, password: "password123", name: "C" }).expect(201);
    const cookie = cookieHeader(login)!.split(";")[0]!;
    const res = await api().post("/api/auth/refresh").set("Cookie", cookie).expect(200);
    expect(res.body.accessToken).toBeTypeOf("string");
  });

  it("only one of two simultaneous refreshes with the same token succeeds", async () => {
    const s = await signup();
    const results = await Promise.all([
      api().post("/api/auth/refresh").send({ refreshToken: s.refreshToken }),
      api().post("/api/auth/refresh").send({ refreshToken: s.refreshToken }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 401]);
  });

  it("logout revokes the session", async () => {
    const s = await signup();
    await api().post("/api/auth/logout").send({ refreshToken: s.refreshToken }).expect(204);
    await api().post("/api/auth/refresh").send({ refreshToken: s.refreshToken }).expect(401);
  });

  it("logout-all revokes every session of the user", async () => {
    const s = await signup();
    const second = await api().post("/api/auth/login").send({ email: s.email, password: s.password }).expect(200);
    await api().post("/api/auth/logout-all").set("Authorization", `Bearer ${s.accessToken}`).expect(204);
    await api().post("/api/auth/refresh").send({ refreshToken: s.refreshToken }).expect(401);
    await api().post("/api/auth/refresh").send({ refreshToken: second.body.refreshToken }).expect(401);
  });

  it("rejects garbage and expired refresh tokens", async () => {
    await api().post("/api/auth/refresh").send({ refreshToken: "nope" }).expect(401);
    await api().post("/api/auth/refresh").send({}).expect(401);

    const s = await signup();
    await prisma.refreshToken.updateMany({ where: { userId: s.user.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await api().post("/api/auth/refresh").send({ refreshToken: s.refreshToken }).expect(401);
  });

  it("stores only a hash of the refresh token", async () => {
    const s = await signup();
    const rows = await prisma.refreshToken.findMany({ where: { userId: s.user.id } });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.tokenHash).not.toContain(s.refreshToken);
    expect(rows[0]!.tokenHash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("passwords", () => {
  it("enforces the password policy", async () => {
    const res = await api()
      .post("/api/auth/signup")
      .send({ email: `weak-${Date.now()}@test.local`, password: "onlyletters", name: "W" })
      .expect(400);
    expect(res.body.details[0].message).toMatch(/letter and one number/);
  });

  it("changes password: requires the current one and logs out other sessions", async () => {
    const s = await signup("oldpass123");
    const auth = `Bearer ${s.accessToken}`;

    await api().post("/api/auth/change-password").set("Authorization", auth).send({ currentPassword: "wrong1234", newPassword: "newpass123" }).expect(401);
    const ok = await api().post("/api/auth/change-password").set("Authorization", auth).send({ currentPassword: "oldpass123", newPassword: "newpass123" }).expect(200);

    await api().post("/api/auth/refresh").send({ refreshToken: s.refreshToken }).expect(401); // old session gone
    await api().post("/api/auth/refresh").send({ refreshToken: ok.body.refreshToken }).expect(200); // new one works
    await api().post("/api/auth/login").send({ email: s.email, password: "oldpass123" }).expect(401);
    await api().post("/api/auth/login").send({ email: s.email, password: "newpass123" }).expect(200);
  });
});

describe("access tokens", () => {
  it("rejects tokens with alg=none, a wrong secret, wrong audience, or expired", async () => {
    const s = await signup();
    const sub = String(s.user.id);
    const base = { issuer: "movie-reservation-api", audience: "movie-reservation-client", subject: sub };

    const none = jwt.sign({ role: "ADMIN" }, "", { ...base, algorithm: "none" });
    const wrongSecret = jwt.sign({ role: "ADMIN" }, "some-other-secret-value", base);
    const wrongAudience = jwt.sign({ role: "ADMIN" }, "test-secret-that-is-long-enough", { ...base, audience: "someone-else" });
    const expired = jwt.sign({ role: "USER", exp: Math.floor(Date.now() / 1000) - 60 }, "test-secret-that-is-long-enough", base);

    for (const token of [none, wrongSecret, wrongAudience, expired]) {
      await api().get("/api/auth/me").set("Authorization", `Bearer ${token}`).expect(401);
    }
  });
});

describe("HTTP hardening", () => {
  it("sends security headers and a request id, and hides the framework", async () => {
    const res = await api().get("/api/genres").expect(200);
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["content-security-policy"]).toContain("default-src 'none'");
    expect(res.headers["x-powered-by"]).toBeUndefined();
    expect(res.headers["x-request-id"]).toMatch(/^[\w-]+$/);
  });

  it("allows CORS only for configured origins", async () => {
    const allowed = await api().get("/api/genres").set("Origin", "http://localhost:5173").expect(200);
    expect(allowed.headers["access-control-allow-origin"]).toBe("http://localhost:5173");
    expect(allowed.headers["access-control-allow-credentials"]).toBe("true");

    const blocked = await api().get("/api/genres").set("Origin", "https://evil.example").expect(200);
    expect(blocked.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("rejects oversized and malformed bodies cleanly", async () => {
    await api().post("/api/auth/login").set("Content-Type", "application/json").send("{bad json").expect(400);
    const big = JSON.stringify({ email: "a@b.c", password: "x".repeat(200_000) });
    const res = await api().post("/api/auth/login").set("Content-Type", "application/json").send(big).expect(413);
    expect(res.body.error).toMatch(/too large/);
  });

  it("health check reports database status", async () => {
    const res = await api().get("/health").expect(200);
    expect(res.body).toMatchObject({ status: "ok", database: { status: "ok" }, redis: { status: "disabled" }, cache: "none" });
  });
});
