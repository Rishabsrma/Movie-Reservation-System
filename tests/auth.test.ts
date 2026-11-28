import { afterAll, describe, expect, it } from "vitest";
import { prisma } from "../src/db.js";
import { api, makeUser } from "./helpers.js";

afterAll(() => prisma.$disconnect());

describe("authentication", () => {
  const email = `signup-${Date.now()}@test.local`;

  it("signs up a new user as a regular USER and returns a token", async () => {
    const res = await api()
      .post("/api/auth/signup")
      .send({ email: email.toUpperCase(), password: "supersecret1", name: "Alice", role: "ADMIN" })
      .expect(201);
    expect(res.body.accessToken).toBeTypeOf("string");
    expect(res.body.refreshToken).toBeTypeOf("string");
    expect(res.body.user).toMatchObject({ email, name: "Alice", role: "USER" });
    expect(res.body.user.passwordHash).toBeUndefined();
  });

  it("rejects a duplicate email", async () => {
    await api().post("/api/auth/signup").send({ email, password: "supersecret1", name: "Alice" }).expect(409);
  });

  it("validates input", async () => {
    const res = await api().post("/api/auth/signup").send({ email: "nope", password: "short", name: "" }).expect(400);
    expect(res.body.details.map((d: { path: string }) => d.path)).toEqual(expect.arrayContaining(["email", "password", "name"]));
  });

  it("logs in with correct credentials and rejects wrong ones", async () => {
    const ok = await api().post("/api/auth/login").send({ email, password: "supersecret1" }).expect(200);
    const me = await api().get("/api/auth/me").set("Authorization", `Bearer ${ok.body.accessToken}`).expect(200);
    expect(me.body.email).toBe(email);

    await api().post("/api/auth/login").send({ email, password: "wrong-password" }).expect(401);
    await api().post("/api/auth/login").send({ email: "nobody@test.local", password: "whatever1" }).expect(401);
  });

  it("rejects missing or invalid tokens", async () => {
    await api().get("/api/auth/me").expect(401);
    await api().get("/api/auth/me").set("Authorization", "Bearer not-a-token").expect(401);
  });
});

describe("authorization & roles", () => {
  it("blocks regular users from admin endpoints", async () => {
    const { auth } = await makeUser();
    await api().post("/api/genres").set("Authorization", auth).send({ name: "Nope" }).expect(403);
    await api().get("/api/users").set("Authorization", auth).expect(403);
    await api().get("/api/admin/reports/summary").set("Authorization", auth).expect(403);
  });

  it("lets an admin promote a user, and the new role applies immediately", async () => {
    const admin = await makeUser("ADMIN");
    const target = await makeUser();

    await api().get("/api/users").set("Authorization", target.auth).expect(403);
    const res = await api()
      .patch(`/api/users/${target.user.id}/role`)
      .set("Authorization", admin.auth)
      .send({ role: "ADMIN" })
      .expect(200);
    expect(res.body.role).toBe("ADMIN");

    // Same (old) token now works for admin routes because the role is checked in the DB.
    await api().get("/api/users").set("Authorization", target.auth).expect(200);
  });

  it("prevents an admin from demoting themselves", async () => {
    const admin = await makeUser("ADMIN");
    await api()
      .patch(`/api/users/${admin.user.id}/role`)
      .set("Authorization", admin.auth)
      .send({ role: "USER" })
      .expect(400);
  });
});
