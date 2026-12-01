import { afterAll, describe, expect, it } from "vitest";
import { prisma } from "../src/db.js";
import { api, hoursFromNow, makeCinema, makeHall, makeMovie, makeShowtime, makeUser } from "./helpers.js";

afterAll(() => prisma.$disconnect());

const uniqueCity = () => `City-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

describe("cinema management", () => {
  it("lets admins create, list, update and delete cinemas", async () => {
    const admin = await makeUser("ADMIN");
    const city = uniqueCity();
    const name = `Odeon-${Date.now()}`;

    const created = await api()
      .post("/api/cinemas")
      .set("Authorization", admin.auth)
      .send({ name, city, address: "1 High Street", timezone: "Europe/London" })
      .expect(201);
    expect(created.body).toMatchObject({ name, city, timezone: "Europe/London" });

    // Names are unique (case-insensitive), timezones must be real IANA names.
    await api().post("/api/cinemas").set("Authorization", admin.auth).send({ name: name.toUpperCase(), city, address: "x", timezone: "UTC" }).expect(409);
    const badTz = await api().post("/api/cinemas").set("Authorization", admin.auth).send({ name: `${name}-2`, city, address: "x", timezone: "Mars/Olympus" }).expect(400);
    expect(badTz.body.details[0].message).toMatch(/IANA timezone/);

    const listed = await api().get(`/api/cinemas?city=${city.toLowerCase()}`).expect(200);
    expect(listed.body).toEqual([expect.objectContaining({ id: created.body.id, hallCount: 0 })]);

    const updated = await api().patch(`/api/cinemas/${created.body.id}`).set("Authorization", admin.auth).send({ address: "2 High Street" }).expect(200);
    expect(updated.body.address).toBe("2 High Street");

    // Can't delete a cinema that still has halls.
    const { hall } = await makeHall(2, 2, created.body.id);
    const detail = await api().get(`/api/cinemas/${created.body.id}`).expect(200);
    expect(detail.body.halls).toEqual([expect.objectContaining({ id: hall.id, capacity: 4 })]);
    await api().delete(`/api/cinemas/${created.body.id}`).set("Authorization", admin.auth).expect(409);

    await api().delete(`/api/halls/${hall.id}`).set("Authorization", admin.auth).expect(204);
    await api().delete(`/api/cinemas/${created.body.id}`).set("Authorization", admin.auth).expect(204);
    await api().get(`/api/cinemas/${created.body.id}`).expect(404);
  });

  it("is admin-only for writes", async () => {
    const user = await makeUser();
    await api().post("/api/cinemas").set("Authorization", user.auth).send({ name: "Nope", city: "X", address: "Y", timezone: "UTC" }).expect(403);
  });

  it("hall names only need to be unique within a cinema", async () => {
    const admin = await makeUser("ADMIN");
    const a = await makeCinema();
    const b = await makeCinema();
    const hall = (cinemaId: number) =>
      api().post("/api/halls").set("Authorization", admin.auth).send({ cinemaId, name: "Hall 1", rows: 2, seatsPerRow: 2 });

    const created = await hall(a.id).expect(201);
    expect(created.body.cinema).toMatchObject({ id: a.id, timezone: "UTC" });
    await hall(b.id).expect(201);
    await hall(a.id).expect(409);
    await hall(999_999).expect(404);

    const listed = await api().get(`/api/halls?cinemaId=${a.id}`).expect(200);
    expect(listed.body).toHaveLength(1);
  });
});

describe("showtimes across cinemas and timezones", () => {
  it("lists showtimes by the cinema's local calendar day", async () => {
    const city = uniqueCity();
    const tokyo = await makeCinema({ timezone: "Asia/Tokyo", city });
    const utc = await makeCinema({ timezone: "UTC", city });
    const { hall: tokyoHall } = await makeHall(2, 2, tokyo.id);
    const { hall: utcHall } = await makeHall(2, 2, utc.id);
    const movie = await makeMovie();

    // 16:00 UTC on 10 March is already 01:00 on 11 March in Tokyo.
    const instant = new Date("2030-03-10T16:00:00Z");
    const inTokyo = await makeShowtime({ hallId: tokyoHall.id, movieId: movie.id, startsAt: instant });
    const inUtc = await makeShowtime({ hallId: utcHall.id, movieId: movie.id, startsAt: instant });

    const ids = (body: { movies: { showtimes: { id: number }[] }[] }) => body.movies.flatMap((m) => m.showtimes.map((s) => s.id));

    const tokyo11 = await api().get(`/api/showtimes?cinemaId=${tokyo.id}&date=2030-03-11`).expect(200);
    expect(ids(tokyo11.body)).toEqual([inTokyo.id]);
    expect(tokyo11.body.movies[0].showtimes[0].cinema).toMatchObject({ id: tokyo.id, timezone: "Asia/Tokyo" });
    const tokyo10 = await api().get(`/api/showtimes?cinemaId=${tokyo.id}&date=2030-03-10`).expect(200);
    expect(ids(tokyo10.body)).toEqual([]);

    // Searching a whole city: each cinema uses its own local day.
    const city10 = await api().get(`/api/showtimes?city=${encodeURIComponent(city)}&date=2030-03-10`).expect(200);
    expect(city10.body.date).toBe("2030-03-10");
    expect(ids(city10.body)).toEqual([inUtc.id]);
    const city11 = await api().get(`/api/showtimes?city=${encodeURIComponent(city)}&date=2030-03-11`).expect(200);
    expect(ids(city11.body)).toEqual([inTokyo.id]);

    await api().get(`/api/showtimes?cinemaId=999999`).expect(404);
    await api().get(`/api/showtimes?date=2030-02-31`).expect(400);
  });

  it("includes the cinema on seat maps and reservations", async () => {
    const user = await makeUser();
    const cinema = await makeCinema({ timezone: "America/New_York" });
    const { hall, seats } = await makeHall(1, 2, cinema.id);
    const movie = await makeMovie();
    const showtime = await makeShowtime({ hallId: hall.id, movieId: movie.id, startsAt: hoursFromNow(30) });

    const map = await api().get(`/api/showtimes/${showtime.id}/seats`).expect(200);
    expect(map.body.showtime.hall.cinema).toMatchObject({ id: cinema.id, timezone: "America/New_York" });

    const booked = await api().post("/api/reservations").set("Authorization", user.auth).send({ showtimeId: showtime.id, seatIds: [seats[0]!.id] }).expect(201);
    expect(booked.body.showtime.hall.cinema.name).toBe(cinema.name);
  });

  it("filters movies to those showing at a cinema", async () => {
    const a = await makeCinema();
    const b = await makeCinema();
    const { hall } = await makeHall(1, 1, a.id);
    const movie = await makeMovie();
    await makeShowtime({ hallId: hall.id, movieId: movie.id, startsAt: hoursFromNow(50) });

    const atA = await api().get(`/api/movies?cinemaId=${a.id}&pageSize=100`).expect(200);
    expect(atA.body.items.map((m: { id: number }) => m.id)).toContain(movie.id);
    const atB = await api().get(`/api/movies?cinemaId=${b.id}&pageSize=100`).expect(200);
    expect(atB.body.items.map((m: { id: number }) => m.id)).not.toContain(movie.id);

    const detail = await api().get(`/api/movies/${movie.id}?cinemaId=${b.id}`).expect(200);
    expect(detail.body.showtimes).toEqual([]);
  });
});

describe("reports per cinema", () => {
  it("filters by cinema, breaks down by cinema, and counts days in local time", async () => {
    const admin = await makeUser("ADMIN");
    const user = await makeUser();
    const tokyo = await makeCinema({ timezone: "Asia/Tokyo" });
    const { hall, seats } = await makeHall(1, 4, tokyo.id);
    const movie = await makeMovie();
    // 20:00 UTC on 20 May = 05:00 on 21 May in Tokyo.
    const showtime = await makeShowtime({ hallId: hall.id, movieId: movie.id, startsAt: new Date("2030-05-20T20:00:00Z"), price: 10 });
    await api().post("/api/reservations").set("Authorization", user.auth).send({ showtimeId: showtime.id, seatIds: [seats[0]!.id, seats[1]!.id] }).expect(201);

    // from/to are read in the cinema's timezone when cinemaId is given.
    const summary = await api()
      .get(`/api/admin/reports/summary?cinemaId=${tokyo.id}&from=2030-05-21&to=2030-05-21`)
      .set("Authorization", admin.auth)
      .expect(200);
    expect(summary.body.totals).toMatchObject({ showtimes: 1, capacity: 4, ticketsSold: 2, revenue: "20" });
    expect(summary.body.byCinema).toEqual([expect.objectContaining({ cinemaId: tokyo.id, ticketsSold: 2 })]);
    expect(summary.body.byDay).toEqual([expect.objectContaining({ day: "2030-05-21", ticketsSold: 2 })]);

    const perShowtime = await api()
      .get(`/api/admin/reports/showtimes?cinemaId=${tokyo.id}&from=2030-05-21&to=2030-05-21`)
      .set("Authorization", admin.auth)
      .expect(200);
    expect(perShowtime.body.showtimes).toEqual([expect.objectContaining({ showtimeId: showtime.id, cinemaId: tokyo.id, cinema: tokyo.name })]);

    const reservations = await api().get(`/api/admin/reservations?cinemaId=${tokyo.id}`).set("Authorization", admin.auth).expect(200);
    expect(reservations.body.total).toBe(1);
  });
});

describe("timestamps", () => {
  it("are stored as the exact UTC instant, whatever the database server's timezone", async () => {
    const { hall } = await makeHall(1, 1);
    const movie = await makeMovie();
    const startsAt = new Date("2030-08-01T18:30:00Z");
    const showtime = await makeShowtime({ hallId: hall.id, movieId: movie.id, startsAt });

    // Read it back with plain SQL (not through Prisma) so a timezone shift can't cancel itself out.
    const [row] = await prisma.$queryRaw<{ utc: string }[]>`
      SELECT to_char(starts_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS utc FROM showtimes WHERE id = ${showtime.id}`;
    expect(row!.utc).toBe("2030-08-01T18:30:00Z");
  });
});
