import { afterAll, describe, expect, it } from "vitest";
import { prisma } from "../src/db.js";
import { api, hoursFromNow, makeHall, makeMovie, makeShowtime, makeUser } from "./helpers.js";

afterAll(() => prisma.$disconnect());

async function setup(hoursAhead = 24) {
  const { hall, seats } = await makeHall(3, 4);
  const movie = await makeMovie();
  const showtime = await makeShowtime({ hallId: hall.id, movieId: movie.id, startsAt: hoursFromNow(hoursAhead), price: 12.5 });
  return { hall, seats, movie, showtime };
}

describe("reserving seats", () => {
  it("reserves seats, prices them, and marks them taken on the seat map", async () => {
    const { seats, showtime } = await setup();
    const { auth } = await makeUser();

    const res = await api()
      .post("/api/reservations")
      .set("Authorization", auth)
      .send({ showtimeId: showtime.id, seatIds: [seats[1]!.id, seats[0]!.id] })
      .expect(201);
    expect(res.body.status).toBe("ACTIVE");
    expect(res.body.totalPrice).toBe("25");
    expect(res.body.seatLabels).toEqual(["A1", "A2"]);

    const map = await api().get(`/api/showtimes/${showtime.id}/seats`).expect(200);
    expect(map.body.capacity).toBe(12);
    expect(map.body.available).toBe(10);
    const rowA = map.body.rows.find((r: { row: string }) => r.row === "A");
    expect(rowA.seats.filter((s: { available: boolean }) => !s.available).map((s: { label: string }) => s.label)).toEqual(["A1", "A2"]);
  });

  it("refuses seats that are already taken and says which ones", async () => {
    const { seats, showtime } = await setup();
    const alice = await makeUser();
    const bob = await makeUser();

    await api().post("/api/reservations").set("Authorization", alice.auth).send({ showtimeId: showtime.id, seatIds: [seats[0]!.id] }).expect(201);
    const res = await api()
      .post("/api/reservations")
      .set("Authorization", bob.auth)
      .send({ showtimeId: showtime.id, seatIds: [seats[0]!.id, seats[1]!.id] })
      .expect(409);
    expect(res.body.details.takenSeats).toEqual(["A1"]);

    // All-or-nothing: Bob's free seat (A2) was not partially booked.
    expect(await prisma.reservationSeat.count({ where: { showtimeId: showtime.id } })).toBe(1);
  });

  it("rejects seats from another hall, duplicates, and past showtimes", async () => {
    const a = await setup();
    const b = await setup();
    const { auth } = await makeUser();

    await api().post("/api/reservations").set("Authorization", auth).send({ showtimeId: a.showtime.id, seatIds: [b.seats[0]!.id] }).expect(400);
    await api().post("/api/reservations").set("Authorization", auth).send({ showtimeId: a.showtime.id, seatIds: [a.seats[0]!.id, a.seats[0]!.id] }).expect(400);
    await api().post("/api/reservations").set("Authorization", auth).send({ showtimeId: a.showtime.id, seatIds: [] }).expect(400);

    const past = await setup(-3);
    await api().post("/api/reservations").set("Authorization", auth).send({ showtimeId: past.showtime.id, seatIds: [past.seats[0]!.id] }).expect(400);
  });

  it("requires login", async () => {
    await api().post("/api/reservations").send({ showtimeId: 1, seatIds: [1] }).expect(401);
  });
});

describe("overbooking protection", () => {
  it("20 users racing for the same seat: exactly one succeeds", async () => {
    const { seats, showtime } = await setup();
    const users = await Promise.all(Array.from({ length: 20 }, () => makeUser()));

    const results = await Promise.all(
      users.map((u) =>
        api().post("/api/reservations").set("Authorization", u.auth).send({ showtimeId: showtime.id, seatIds: [seats[5]!.id] }),
      ),
    );

    const statuses = results.map((r) => r.status);
    expect(statuses.filter((s) => s === 201)).toHaveLength(1);
    expect(statuses.filter((s) => s === 409)).toHaveLength(19);
    expect(await prisma.reservationSeat.count({ where: { showtimeId: showtime.id } })).toBe(1);
    expect(await prisma.reservation.count({ where: { showtimeId: showtime.id } })).toBe(1);
  });

  it("overlapping multi-seat requests never double-book any seat", async () => {
    const { seats, showtime } = await setup();
    const users = await Promise.all(Array.from({ length: 10 }, () => makeUser()));

    // Each user wants a sliding pair of seats: (0,1), (1,2), (2,3)...
    await Promise.all(
      users.map((u, i) =>
        api()
          .post("/api/reservations")
          .set("Authorization", u.auth)
          .send({ showtimeId: showtime.id, seatIds: [seats[i]!.id, seats[i + 1]!.id] }),
      ),
    );

    const held = await prisma.reservationSeat.findMany({ where: { showtimeId: showtime.id } });
    expect(new Set(held.map((h) => h.seatId)).size).toBe(held.length);
    const reservations = await prisma.reservation.findMany({ where: { showtimeId: showtime.id }, include: { seats: true } });
    for (const r of reservations) expect(r.seats).toHaveLength(2);
  });
});

describe("viewing and cancelling", () => {
  it("lists only the user's own reservations, filtered by scope", async () => {
    const upcoming = await setup(24);
    const past = await setup(-5);
    const me = await makeUser();
    const other = await makeUser();

    await api().post("/api/reservations").set("Authorization", me.auth).send({ showtimeId: upcoming.showtime.id, seatIds: [upcoming.seats[0]!.id] }).expect(201);
    await api().post("/api/reservations").set("Authorization", other.auth).send({ showtimeId: upcoming.showtime.id, seatIds: [upcoming.seats[1]!.id] }).expect(201);
    await prisma.reservation.create({
      data: { userId: me.user.id, showtimeId: past.showtime.id, totalPrice: 12.5, seatLabels: ["A1"] },
    });

    const all = await api().get("/api/reservations/me").set("Authorization", me.auth).expect(200);
    expect(all.body).toHaveLength(2);
    expect(all.body.every((r: { userId: number }) => r.userId === me.user.id)).toBe(true);

    const up = await api().get("/api/reservations/me?scope=upcoming").set("Authorization", me.auth).expect(200);
    expect(up.body.map((r: { showtimeId: number }) => r.showtimeId)).toEqual([upcoming.showtime.id]);
  });

  it("cancels an upcoming reservation and frees the seats", async () => {
    const { seats, showtime } = await setup();
    const alice = await makeUser();
    const bob = await makeUser();

    const r = await api().post("/api/reservations").set("Authorization", alice.auth).send({ showtimeId: showtime.id, seatIds: [seats[0]!.id] }).expect(201);

    // Bob can't see or cancel Alice's reservation.
    await api().get(`/api/reservations/${r.body.id}`).set("Authorization", bob.auth).expect(404);
    await api().post(`/api/reservations/${r.body.id}/cancel`).set("Authorization", bob.auth).expect(404);

    const cancelled = await api().post(`/api/reservations/${r.body.id}/cancel`).set("Authorization", alice.auth).expect(200);
    expect(cancelled.body.status).toBe("CANCELLED");
    expect(cancelled.body.seatLabels).toEqual(["A1"]);
    await api().post(`/api/reservations/${r.body.id}/cancel`).set("Authorization", alice.auth).expect(409);

    // Seat is free again.
    await api().post("/api/reservations").set("Authorization", bob.auth).send({ showtimeId: showtime.id, seatIds: [seats[0]!.id] }).expect(201);
  });

  it("does not allow cancelling reservations for past showtimes", async () => {
    const { seats, showtime } = await setup(-2);
    const me = await makeUser();
    const r = await prisma.reservation.create({
      data: {
        userId: me.user.id,
        showtimeId: showtime.id,
        totalPrice: 12.5,
        seatLabels: ["A1"],
        seats: { create: [{ showtimeId: showtime.id, seatId: seats[0]!.id, price: 12.5 }] },
      },
    });
    await api().post(`/api/reservations/${r.id}/cancel`).set("Authorization", me.auth).expect(400);
  });

  it("blocks deleting a showtime that has reservations", async () => {
    const { seats, showtime } = await setup();
    const admin = await makeUser("ADMIN");
    const me = await makeUser();
    await api().post("/api/reservations").set("Authorization", me.auth).send({ showtimeId: showtime.id, seatIds: [seats[0]!.id] }).expect(201);
    await api().delete(`/api/showtimes/${showtime.id}`).set("Authorization", admin.auth).expect(409);
  });
});
