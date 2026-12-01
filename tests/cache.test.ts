import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// Other test files run with the cache off; this one turns on the in-memory cache before loading
// the app (Vitest isolates modules per test file).
let h: typeof import("./helpers.js");
let disconnect: () => Promise<void>;

beforeAll(async () => {
  vi.stubEnv("CACHE_DRIVER", "memory");
  h = await import("./helpers.js");
  const { prisma } = await import("../src/db.js");
  disconnect = () => prisma.$disconnect();
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await disconnect();
});

type Listing = { movies: { movie: { title: string }; showtimes: { id: number; seatsAvailable: number }[] }[] };
const showtimesOf = (body: Listing) => body.movies.flatMap((m) => m.showtimes);

describe("response cache", () => {
  it("serves repeat reads from the cache and refreshes after a write", async () => {
    const admin = await h.makeUser("ADMIN");
    const first = await h.api().get("/api/genres").expect(200);
    expect(first.headers["x-cache"]).toBe("MISS");
    const second = await h.api().get("/api/genres").expect(200);
    expect(second.headers["x-cache"]).toBe("HIT");
    expect(second.body).toEqual(first.body);

    const name = `Cached-${Date.now()}`;
    await h.api().post("/api/genres").set("Authorization", admin.auth).send({ name }).expect(201);
    const after = await h.api().get("/api/genres").expect(200);
    expect(after.headers["x-cache"]).toBe("MISS");
    expect(after.body.map((g: { name: string }) => g.name)).toContain(name);
  });

  it("caches the schedule but always shows live seat availability", async () => {
    const admin = await h.makeUser("ADMIN");
    const user = await h.makeUser();
    const cinema = await h.makeCinema();
    const { hall, seats } = await h.makeHall(1, 4, cinema.id);
    const movie = await h.makeMovie();
    const startsAt = h.hoursFromNow(24 * 20);
    const date = startsAt.toISOString().slice(0, 10);
    const url = `/api/showtimes?cinemaId=${cinema.id}&date=${date}`;

    const st = await h.api().post("/api/showtimes").set("Authorization", admin.auth).send({ movieId: movie.id, hallId: hall.id, startsAt, price: 10 }).expect(201);

    expect((await h.api().get(url)).headers["x-cache"]).toBe("MISS");
    const cached = await h.api().get(url).expect(200);
    expect(cached.headers["x-cache"]).toBe("HIT");
    expect(showtimesOf(cached.body)).toEqual([expect.objectContaining({ id: st.body.id, seatsAvailable: 4 })]);

    // Booking doesn't invalidate the schedule, but availability is still up to date.
    await h.api().post("/api/reservations").set("Authorization", user.auth).send({ showtimeId: st.body.id, seatIds: [seats[0]!.id] }).expect(201);
    const afterBooking = await h.api().get(url).expect(200);
    expect(afterBooking.headers["x-cache"]).toBe("HIT");
    expect(showtimesOf(afterBooking.body)[0]!.seatsAvailable).toBe(3);

    await h.api().get(`/api/showtimes/${st.body.id}/seats`).expect(200); // fills the layout cache
    const map = await h.api().get(`/api/showtimes/${st.body.id}/seats`).expect(200);
    expect(map.body.available).toBe(3);
    expect(map.body.rows[0].seats[0]).toMatchObject({ id: seats[0]!.id, available: false });

    // A new showtime invalidates the cached schedule.
    const later = new Date(startsAt.getTime() + 4 * 3_600_000);
    const st2 = await h.api().post("/api/showtimes").set("Authorization", admin.auth).send({ movieId: movie.id, hallId: hall.id, startsAt: later, price: 10 }).expect(201);
    const refreshed = await h.api().get(url).expect(200);
    expect(refreshed.headers["x-cache"]).toBe("MISS");
    expect(showtimesOf(refreshed.body).map((s) => s.id)).toEqual(expect.arrayContaining([st.body.id, st2.body.id]));

    // Renaming the movie (catalog) refreshes schedules that show it.
    await h.api().patch(`/api/movies/${movie.id}`).set("Authorization", admin.auth).send({ title: "Renamed Feature" }).expect(200);
    const renamed = await h.api().get(url).expect(200);
    expect(renamed.body.movies[0].movie.title).toBe("Renamed Feature");
  });

  it("refreshes cinemas and halls when a cinema changes", async () => {
    const admin = await h.makeUser("ADMIN");
    const cinema = await h.makeCinema();
    await h.makeHall(1, 1, cinema.id);

    await h.api().get(`/api/halls?cinemaId=${cinema.id}`).expect(200);
    expect((await h.api().get(`/api/halls?cinemaId=${cinema.id}`)).headers["x-cache"]).toBe("HIT");

    const newName = `Renamed Cinema ${Date.now()}`;
    await h.api().patch(`/api/cinemas/${cinema.id}`).set("Authorization", admin.auth).send({ name: newName }).expect(200);
    const halls = await h.api().get(`/api/halls?cinemaId=${cinema.id}`).expect(200);
    expect(halls.headers["x-cache"]).toBe("MISS");
    expect(halls.body[0].cinema.name).toBe(newName);
  });

  it("never caches personal data", async () => {
    const user = await h.makeUser();
    const res = await h.api().get("/api/reservations/me").set("Authorization", user.auth).expect(200);
    expect(res.headers["x-cache"]).toBeUndefined();
  });
});
