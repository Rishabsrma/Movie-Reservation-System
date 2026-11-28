import request from "supertest";
import { createApp } from "../src/app.js";
import { prisma } from "../src/db.js";
import { hashPassword, signAccessToken } from "../src/lib/auth.js";

export const app = createApp();
export const api = () => request(app);

let counter = 0;
const unique = (prefix: string) => `${prefix}-${process.pid}-${Date.now()}-${++counter}`;

/** Creates a user directly in the DB and returns it with a valid bearer token. */
export async function makeUser(role: "USER" | "ADMIN" = "USER") {
  const user = await prisma.user.create({
    data: {
      email: `${unique("user")}@test.local`,
      name: "Test User",
      role,
      passwordHash: await hashPassword("password123"),
    },
  });
  return { user, auth: `Bearer ${signAccessToken(user)}` };
}

export async function makeHall(rows = 3, seatsPerRow = 4) {
  const admin = await makeUser("ADMIN");
  const res = await api()
    .post("/api/halls")
    .set("Authorization", admin.auth)
    .send({ name: unique("Hall"), rows, seatsPerRow })
    .expect(201);
  const seats = await prisma.seat.findMany({ where: { hallId: res.body.id }, orderBy: [{ row: "asc" }, { number: "asc" }] });
  return { hall: res.body as { id: number; name: string }, seats };
}

export async function makeMovie(durationMinutes = 100) {
  return prisma.movie.create({
    data: {
      title: unique("Movie"),
      description: "A test movie",
      posterUrl: "https://example.com/poster.jpg",
      durationMinutes,
    },
  });
}

/** Creates a showtime directly in the DB (bypasses the "must be in the future" rule, useful for past showtimes). */
export async function makeShowtime(opts: { hallId: number; movieId: number; startsAt: Date; durationMinutes?: number; price?: number }) {
  const endsAt = new Date(opts.startsAt.getTime() + ((opts.durationMinutes ?? 100) + 15) * 60_000);
  return prisma.showtime.create({
    data: { hallId: opts.hallId, movieId: opts.movieId, startsAt: opts.startsAt, endsAt, price: opts.price ?? 10 },
  });
}

export const hoursFromNow = (h: number) => new Date(Date.now() + h * 3_600_000);
