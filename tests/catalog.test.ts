import { afterAll, describe, expect, it } from "vitest";
import { prisma } from "../src/db.js";
import { api, hoursFromNow, makeHall, makeMovie, makeUser } from "./helpers.js";

afterAll(() => prisma.$disconnect());

describe("movie management", () => {
  it("lets admins create, update and delete movies with genres", async () => {
    const admin = await makeUser("ADMIN");
    const g1 = await api().post("/api/genres").set("Authorization", admin.auth).send({ name: `Noir-${Date.now()}` }).expect(201);
    const g2 = await api().post("/api/genres").set("Authorization", admin.auth).send({ name: `Western-${Date.now()}` }).expect(201);

    const created = await api()
      .post("/api/movies")
      .set("Authorization", admin.auth)
      .send({
        title: "Test Noir",
        description: "Dark streets",
        posterUrl: "https://example.com/noir.jpg",
        durationMinutes: 95,
        genreIds: [g1.body.id],
      })
      .expect(201);
    expect(created.body.genres.map((g: { id: number }) => g.id)).toEqual([g1.body.id]);

    const updated = await api()
      .patch(`/api/movies/${created.body.id}`)
      .set("Authorization", admin.auth)
      .send({ title: "Test Noir II", genreIds: [g2.body.id] })
      .expect(200);
    expect(updated.body.title).toBe("Test Noir II");
    expect(updated.body.genres.map((g: { id: number }) => g.id)).toEqual([g2.body.id]);

    const filtered = await api().get(`/api/movies?genreId=${g2.body.id}`).expect(200);
    expect(filtered.body.items.map((m: { id: number }) => m.id)).toContain(created.body.id);

    await api().delete(`/api/movies/${created.body.id}`).set("Authorization", admin.auth).expect(204);
    await api().get(`/api/movies/${created.body.id}`).expect(404);
  });

  it("rejects unknown genre ids", async () => {
    const admin = await makeUser("ADMIN");
    await api()
      .post("/api/movies")
      .set("Authorization", admin.auth)
      .send({ title: "X", description: "Y", posterUrl: "https://example.com/x.jpg", durationMinutes: 90, genreIds: [999999] })
      .expect(400);
  });
});

describe("showtime scheduling", () => {
  it("computes end time from duration + buffer and rejects overlaps in the same hall", async () => {
    const admin = await makeUser("ADMIN");
    const { hall } = await makeHall();
    const { hall: otherHall } = await makeHall();
    const movie = await makeMovie(120);
    const startsAt = hoursFromNow(48);

    const first = await api()
      .post("/api/showtimes")
      .set("Authorization", admin.auth)
      .send({ movieId: movie.id, hallId: hall.id, startsAt: startsAt.toISOString(), price: 12.5 })
      .expect(201);
    expect(new Date(first.body.endsAt).getTime() - startsAt.getTime()).toBe((120 + 15) * 60_000);

    // Starts 1h into the first one: overlaps.
    const clash = await api()
      .post("/api/showtimes")
      .set("Authorization", admin.auth)
      .send({ movieId: movie.id, hallId: hall.id, startsAt: new Date(startsAt.getTime() + 3_600_000).toISOString(), price: 10 })
      .expect(409);
    expect(clash.body.details.showtimeId).toBe(first.body.id);

    // Same time in a different hall is fine.
    await api()
      .post("/api/showtimes")
      .set("Authorization", admin.auth)
      .send({ movieId: movie.id, hallId: otherHall.id, startsAt: startsAt.toISOString(), price: 10 })
      .expect(201);

    // Starting exactly when the first one ends (incl. buffer) is fine.
    await api()
      .post("/api/showtimes")
      .set("Authorization", admin.auth)
      .send({ movieId: movie.id, hallId: hall.id, startsAt: first.body.endsAt, price: 10 })
      .expect(201);
  });

  it("enforces no-overlap in the database even if app checks are bypassed", async () => {
    const { hall } = await makeHall();
    const movie = await makeMovie();
    const startsAt = hoursFromNow(72);
    const endsAt = hoursFromNow(74);
    await prisma.showtime.create({ data: { hallId: hall.id, movieId: movie.id, startsAt, endsAt, price: 10 } });
    await expect(
      prisma.showtime.create({ data: { hallId: hall.id, movieId: movie.id, startsAt: hoursFromNow(73), endsAt: hoursFromNow(75), price: 10 } }),
    ).rejects.toThrow(/showtimes_no_overlap_per_hall/);
  });

  it("concurrent admin requests for the same slot: only one wins", async () => {
    const admin = await makeUser("ADMIN");
    const { hall } = await makeHall();
    const movie = await makeMovie();
    const startsAt = hoursFromNow(96).toISOString();

    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        api().post("/api/showtimes").set("Authorization", admin.auth).send({ movieId: movie.id, hallId: hall.id, startsAt, price: 10 }),
      ),
    );
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(4);
  });

  it("rejects showtimes in the past", async () => {
    const admin = await makeUser("ADMIN");
    const { hall } = await makeHall();
    const movie = await makeMovie();
    await api()
      .post("/api/showtimes")
      .set("Authorization", admin.auth)
      .send({ movieId: movie.id, hallId: hall.id, startsAt: hoursFromNow(-1).toISOString(), price: 10 })
      .expect(400);
  });

  it("lists movies and showtimes for a date with seat availability", async () => {
    const admin = await makeUser("ADMIN");
    const { hall } = await makeHall(2, 5);
    const movie = await makeMovie();
    const startsAt = hoursFromNow(24 * 10);
    const date = startsAt.toISOString().slice(0, 10);

    const st = await api()
      .post("/api/showtimes")
      .set("Authorization", admin.auth)
      .send({ movieId: movie.id, hallId: hall.id, startsAt: startsAt.toISOString(), price: 10 })
      .expect(201);

    const res = await api().get(`/api/showtimes?date=${date}&movieId=${movie.id}`).expect(200);
    expect(res.body.movies).toHaveLength(1);
    expect(res.body.movies[0].movie.id).toBe(movie.id);
    expect(res.body.movies[0].showtimes[0]).toMatchObject({ id: st.body.id, capacity: 10, seatsAvailable: 10 });

    await api().get("/api/showtimes?date=not-a-date").expect(400);
  });
});
