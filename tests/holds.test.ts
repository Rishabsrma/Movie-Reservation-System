import { afterAll, describe, expect, it } from "vitest";
import { prisma } from "../src/db.js";
import { expireHolds } from "../src/services/reservations.js";
import { api, hoursFromNow, makeHall, makeMovie, makeShowtime, makeUser } from "./helpers.js";

afterAll(() => prisma.$disconnect());

async function setup() {
  const { hall, seats } = await makeHall(2, 4);
  const movie = await makeMovie();
  const showtime = await makeShowtime({ hallId: hall.id, movieId: movie.id, startsAt: hoursFromNow(48), price: 10 });
  return { seats, showtime };
}

const hold = (auth: string, showtimeId: number, seatIds: number[]) =>
  api().post("/api/reservations").set("Authorization", auth).send({ showtimeId, seatIds });

const seatAvailable = async (showtimeId: number, seatId: number) => {
  const map = await api().get(`/api/showtimes/${showtimeId}/seats`).expect(200);
  return map.body.rows.flatMap((r: { seats: { id: number; available: boolean }[] }) => r.seats).find((s: { id: number }) => s.id === seatId)
    .available as boolean;
};

/** Pretend the hold was made long ago. */
const expire = (id: number) => prisma.reservation.update({ where: { id }, data: { expiresAt: new Date(Date.now() - 1000) } });

describe("seat holds", () => {
  it("holds seats for a limited time, then confirms them into a booking", async () => {
    const { seats, showtime } = await setup();
    const user = await makeUser();

    const held = await hold(user.auth, showtime.id, [seats[0]!.id]).expect(201);
    expect(held.body.status).toBe("PENDING");
    const minutesLeft = (new Date(held.body.expiresAt).getTime() - Date.now()) / 60_000;
    expect(minutesLeft).toBeGreaterThan(9);
    expect(minutesLeft).toBeLessThanOrEqual(10);
    expect(await seatAvailable(showtime.id, seats[0]!.id)).toBe(false); // nobody else can take it

    const confirmed = await api().post(`/api/reservations/${held.body.id}/confirm`).set("Authorization", user.auth).expect(200);
    expect(confirmed.body).toMatchObject({ status: "ACTIVE", expiresAt: null });
    expect(confirmed.body.confirmedAt).toBeTruthy();
    await api().post(`/api/reservations/${held.body.id}/confirm`).set("Authorization", user.auth).expect(409);
  });

  it("only the person holding the seats can confirm them", async () => {
    const { seats, showtime } = await setup();
    const alice = await makeUser();
    const bob = await makeUser();
    const held = await hold(alice.auth, showtime.id, [seats[0]!.id]).expect(201);
    await api().post(`/api/reservations/${held.body.id}/confirm`).set("Authorization", bob.auth).expect(404);
  });

  it("an expired hold frees its seats and can no longer be confirmed", async () => {
    const { seats, showtime } = await setup();
    const alice = await makeUser();
    const bob = await makeUser();

    const held = await hold(alice.auth, showtime.id, [seats[0]!.id]).expect(201);
    await expire(held.body.id);

    expect(await seatAvailable(showtime.id, seats[0]!.id)).toBe(true); // immediately, before any cleanup
    const late = await api().post(`/api/reservations/${held.body.id}/confirm`).set("Authorization", alice.auth).expect(409);
    expect(late.body.error).toMatch(/expired/);

    // Bob can take the seat; the stale hold is cleaned up as part of his request.
    await hold(bob.auth, showtime.id, [seats[0]!.id]).expect(201);
    expect((await prisma.reservation.findUniqueOrThrow({ where: { id: held.body.id } })).status).toBe("EXPIRED");
  });

  it("the background sweeper expires holds and frees their seats", async () => {
    const { seats, showtime } = await setup();
    const user = await makeUser();
    const held = await hold(user.auth, showtime.id, [seats[0]!.id, seats[1]!.id]).expect(201);
    await expire(held.body.id);

    const expired = await expireHolds();
    expect(expired).toContainEqual({ id: held.body.id, showtimeId: showtime.id, seatIds: expect.arrayContaining([seats[0]!.id, seats[1]!.id]) });
    expect(await prisma.reservationSeat.count({ where: { reservationId: held.body.id } })).toBe(0);
    expect((await expireHolds()).map((e) => e.id)).not.toContain(held.body.id); // idempotent
  });

  it("holding again for the same showtime replaces your previous hold", async () => {
    const { seats, showtime } = await setup();
    const user = await makeUser();
    const first = await hold(user.auth, showtime.id, [seats[0]!.id]).expect(201);
    const second = await hold(user.auth, showtime.id, [seats[0]!.id, seats[1]!.id]).expect(201); // may include the same seat

    expect((await prisma.reservation.findUniqueOrThrow({ where: { id: first.body.id } })).status).toBe("CANCELLED");
    expect(second.body.seatLabels).toEqual(["A1", "A2"]);
    const mine = await api().get("/api/reservations/me").set("Authorization", user.auth).expect(200);
    expect(mine.body.map((r: { id: number }) => r.id)).toEqual([second.body.id]); // released holds aren't listed
  });

  it("limits how many showtimes one user can hold seats for at once", async () => {
    const user = await makeUser();
    const showtimes = await Promise.all([setup(), setup(), setup(), setup()]);
    for (const s of showtimes.slice(0, 3)) await hold(user.auth, s.showtime.id, [s.seats[0]!.id]).expect(201);
    const fourth = await hold(user.auth, showtimes[3]!.showtime.id, [showtimes[3]!.seats[0]!.id]).expect(409);
    expect(fourth.body.error).toMatch(/on hold/);
  });

  it("releasing a hold frees the seats", async () => {
    const { seats, showtime } = await setup();
    const user = await makeUser();
    const held = await hold(user.auth, showtime.id, [seats[0]!.id]).expect(201);
    await api().post(`/api/reservations/${held.body.id}/cancel`).set("Authorization", user.auth).expect(200);
    expect(await seatAvailable(showtime.id, seats[0]!.id)).toBe(true);
    await api().post(`/api/reservations/${held.body.id}/confirm`).set("Authorization", user.auth).expect(409);
  });

  it("held seats are not counted as sold in reports", async () => {
    const admin = await makeUser("ADMIN");
    const user = await makeUser();
    const { hall, seats } = await makeHall(1, 4);
    const movie = await makeMovie();
    const showtime = await makeShowtime({ hallId: hall.id, movieId: movie.id, startsAt: new Date("2031-02-03T18:00:00Z"), price: 10 });
    await hold(user.auth, showtime.id, [seats[0]!.id]).expect(201);

    const report = await api().get("/api/admin/reports/showtimes?from=2031-02-03&to=2031-02-03").set("Authorization", admin.auth).expect(200);
    expect(report.body.showtimes[0]).toMatchObject({ ticketsSold: 0, revenue: "0" });
  });
});
