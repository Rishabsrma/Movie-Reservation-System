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

/** Creates a cinema through the API (UTC unless another IANA timezone is given). */
export async function makeCinema(opts: { timezone?: string; city?: string } & Record<string, unknown> = {}) {
  const admin = await makeUser("ADMIN");
  const res = await api()
    .post("/api/cinemas")
    .set("Authorization", admin.auth)
    .send({ name: unique("Cinema"), address: "1 Test Road", ...opts, city: opts.city ?? "Testville", timezone: opts.timezone ?? "UTC" })
    .expect(201);
  return res.body as { id: number; name: string; city: string; timezone: string; currency: string };
}

/** Creates a hall (and its seats) through the API, in a new cinema unless cinemaId is given. */
export async function makeHall(rows = 3, seatsPerRow = 4, cinemaId?: number) {
  const admin = await makeUser("ADMIN");
  cinemaId ??= (await makeCinema()).id;
  const res = await api()
    .post("/api/halls")
    .set("Authorization", admin.auth)
    .send({ cinemaId, name: unique("Hall"), rows, seatsPerRow })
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

/** Books seats the way a customer does: hold them, then confirm (check out). Returns the confirmed booking. */
export async function book(auth: string, showtimeId: number, seatIds: number[]) {
  const hold = await api().post("/api/reservations").set("Authorization", auth).send({ showtimeId, seatIds }).expect(201);
  const confirmed = await api().post(`/api/reservations/${hold.body.id}/confirm`).set("Authorization", auth).expect(200);
  return confirmed;
}
