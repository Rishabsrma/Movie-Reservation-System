import { afterAll, describe, expect, it } from "vitest";
import { prisma } from "../src/db.js";
import { api, makeHall, makeMovie, makeShowtime, makeUser } from "./helpers.js";

afterAll(() => prisma.$disconnect());

describe("admin reporting", () => {
  it("reports capacity, tickets, occupancy and revenue, ignoring cancelled reservations", async () => {
    const admin = await makeUser("ADMIN");
    const user = await makeUser();
    const { hall, seats } = await makeHall(2, 5); // 10 seats
    const movie = await makeMovie();

    // Put the showtime on a far-future day nothing else uses, so totals are isolated.
    const startsAt = new Date(Date.UTC(2030, 0, 15, 18, 0, 0));
    const showtime = await makeShowtime({ hallId: hall.id, movieId: movie.id, startsAt, price: 12.5 });

    await api().post("/api/reservations").set("Authorization", user.auth).send({ showtimeId: showtime.id, seatIds: [seats[0]!.id, seats[1]!.id, seats[2]!.id] }).expect(201);
    const toCancel = await api().post("/api/reservations").set("Authorization", user.auth).send({ showtimeId: showtime.id, seatIds: [seats[3]!.id] }).expect(201);
    await api().post(`/api/reservations/${toCancel.body.id}/cancel`).set("Authorization", user.auth).expect(200);

    const perShowtime = await api()
      .get(`/api/admin/reports/showtimes?from=2030-01-15&to=2030-01-15`)
      .set("Authorization", admin.auth)
      .expect(200);
    expect(perShowtime.body.showtimes).toHaveLength(1);
    expect(perShowtime.body.showtimes[0]).toMatchObject({
      showtimeId: showtime.id,
      capacity: 10,
      ticketsSold: 3,
      seatsAvailable: 7,
      occupancyPct: "30",
      revenue: "37.5",
    });

    const summary = await api()
      .get(`/api/admin/reports/summary?from=2030-01-15&to=2030-01-15`)
      .set("Authorization", admin.auth)
      .expect(200);
    expect(summary.body.totals).toMatchObject({
      showtimes: 1,
      capacity: 10,
      ticketsSold: 3,
      revenue: "37.5",
      activeReservations: 1,
      cancelledReservations: 1,
    });
    expect(summary.body.byMovie).toEqual([expect.objectContaining({ movieId: movie.id, ticketsSold: 3, revenue: "37.5" })]);
    expect(summary.body.byDay).toEqual([expect.objectContaining({ day: "2030-01-15", ticketsSold: 3 })]);

    const list = await api()
      .get(`/api/admin/reservations?showtimeId=${showtime.id}`)
      .set("Authorization", admin.auth)
      .expect(200);
    expect(list.body.total).toBe(2);
    const cancelledOnly = await api()
      .get(`/api/admin/reservations?showtimeId=${showtime.id}&status=CANCELLED`)
      .set("Authorization", admin.auth)
      .expect(200);
    expect(cancelledOnly.body.items.map((r: { id: number }) => r.id)).toEqual([toCancel.body.id]);
  });
});
