import { afterAll, describe, expect, it } from "vitest";
import { prisma } from "../src/db.js";
import { api, makeCinema, makeMovie, makeShowtime, makeUser } from "./helpers.js";

afterAll(() => prisma.$disconnect());

// London is UTC+1 in June: 18:00 UTC = 19:00 local.
const LONDON_PRICING = {
  timezone: "Europe/London",
  currency: "gbp",
  matineePrice: 9,
  eveningPrice: 12,
  eveningStartsAt: "17:00",
  weekendSurcharge: 2,
  seatPrices: { VIP: 4, COUPLE: 10 },
};

async function makeHall(cinemaId: number, layout: Record<string, unknown> = {}) {
  const admin = await makeUser("ADMIN");
  const res = await api()
    .post("/api/halls")
    .set("Authorization", admin.auth)
    .send({ cinemaId, name: `Hall-${Date.now()}-${Math.random()}`, rows: 3, seatsPerRow: 4, ...layout })
    .expect(201);
  return res.body as { id: number };
}

describe("cinema pricing settings", () => {
  it("stores default prices, currency and seat-type surcharges", async () => {
    const cinema = await makeCinema(LONDON_PRICING);
    expect(cinema).toMatchObject({ currency: "GBP", matineePrice: "9", eveningPrice: "12", eveningStartsAt: "17:00", weekendSurcharge: "2" });

    const detail = await api().get(`/api/cinemas/${cinema.id}`).expect(200);
    expect(detail.body.seatPrices).toEqual({ STANDARD: "0", VIP: "4", ACCESSIBLE: "0", COUPLE: "10" });

    // PATCH only changes the seat types it names.
    const admin = await makeUser("ADMIN");
    const patched = await api().patch(`/api/cinemas/${cinema.id}`).set("Authorization", admin.auth).send({ seatPrices: { VIP: 5.5 } }).expect(200);
    expect(patched.body.seatPrices).toMatchObject({ VIP: "5.5", COUPLE: "10" });
  });

  it("rejects bad currencies and times", async () => {
    const admin = await makeUser("ADMIN");
    const base = { name: `Bad-${Date.now()}`, city: "X", address: "Y", timezone: "UTC" };
    await api().post("/api/cinemas").set("Authorization", admin.auth).send({ ...base, currency: "XYZW" }).expect(400);
    await api().post("/api/cinemas").set("Authorization", admin.auth).send({ ...base, eveningStartsAt: "25:00" }).expect(400);
    await api().post("/api/cinemas").set("Authorization", admin.auth).send({ ...base, seatPrices: { GOLD: 3 } }).expect(400);
  });
});

describe("default showtime prices", () => {
  it("uses matinee / evening prices by local start time, plus the weekend surcharge", async () => {
    const admin = await makeUser("ADMIN");
    const cinema = await makeCinema(LONDON_PRICING);
    const hall = await makeHall(cinema.id);
    const movie = await makeMovie(90);
    const schedule = (startsAt: string, price?: number) =>
      api().post("/api/showtimes").set("Authorization", admin.auth).send({ movieId: movie.id, hallId: hall.id, startsAt, price }).expect(201);

    expect((await schedule("2030-06-12T13:00:00Z")).body.price).toBe("9"); // Wed 14:00 local: matinee
    expect((await schedule("2030-06-12T18:00:00Z")).body.price).toBe("12"); // Wed 19:00: evening
    expect((await schedule("2030-06-15T18:00:00Z")).body.price).toBe("14"); // Sat 19:00: evening + weekend
    expect((await schedule("2030-06-16T10:00:00Z")).body.price).toBe("11"); // Sun 11:00: matinee + weekend
    expect((await schedule("2030-06-17T18:00:00Z", 7.5)).body.price).toBe("7.5"); // explicit price wins
  });
});

describe("seat types", () => {
  it("are set from the hall layout and can be changed later", async () => {
    const admin = await makeUser("ADMIN");
    const cinema = await makeCinema();
    const hall = await makeHall(cinema.id, { vipRows: ["b"], coupleRows: ["C"], accessibleSeats: ["A1"] });

    const detail = await api().get(`/api/halls/${hall.id}`).expect(200);
    const typeOf = (label: string) => detail.body.seats.find((s: { row: string; number: number }) => `${s.row}${s.number}` === label).type;
    expect([typeOf("A1"), typeOf("A2"), typeOf("B1"), typeOf("C4")]).toEqual(["ACCESSIBLE", "STANDARD", "VIP", "COUPLE"]);

    await api().patch(`/api/halls/${hall.id}/seats`).set("Authorization", admin.auth).send({ seats: ["A2", "A3"], type: "ACCESSIBLE" }).expect(200);
    const after = await api().get(`/api/halls/${hall.id}`).expect(200);
    expect(after.body.seats.filter((s: { type: string }) => s.type === "ACCESSIBLE")).toHaveLength(3);

    await api().patch(`/api/halls/${hall.id}/seats`).set("Authorization", admin.auth).send({ seats: ["Z9"], type: "VIP" }).expect(400);
  });

  it("rejects layouts that don't fit the hall", async () => {
    const admin = await makeUser("ADMIN");
    const cinema = await makeCinema();
    const send = (layout: object) =>
      api().post("/api/halls").set("Authorization", admin.auth).send({ cinemaId: cinema.id, name: `H-${Math.random()}`, rows: 2, seatsPerRow: 2, ...layout });
    await send({ vipRows: ["D"] }).expect(400);
    await send({ accessibleSeats: ["A9"] }).expect(400);
  });
});

describe("seat prices", () => {
  it("shows a price per seat and charges each seat its own price", async () => {
    const admin = await makeUser("ADMIN");
    const user = await makeUser();
    const cinema = await makeCinema({ ...LONDON_PRICING, seatPrices: { VIP: 4, ACCESSIBLE: -20 } });
    const hall = await makeHall(cinema.id, { vipRows: ["B"], accessibleSeats: ["A1"] });
    const movie = await makeMovie();
    const showtime = await makeShowtime({ hallId: hall.id, movieId: movie.id, startsAt: new Date("2030-07-01T18:00:00Z"), price: 12 });

    const map = await api().get(`/api/showtimes/${showtime.id}/seats`).expect(200);
    expect(map.body.showtime.hall.cinema.currency).toBe("GBP");
    expect(map.body.prices).toEqual({ ACCESSIBLE: "0", STANDARD: "12", VIP: "16" }); // never below 0
    const seat = (label: string) => map.body.rows.flatMap((r: { seats: object[] }) => r.seats).find((s: { label: string }) => s.label === label);
    expect(seat("B2")).toMatchObject({ type: "VIP", price: "16", available: true });

    const booked = await api()
      .post("/api/reservations")
      .set("Authorization", user.auth)
      .send({ showtimeId: showtime.id, seatIds: [seat("A2").id, seat("B2").id, seat("A1").id] })
      .expect(201);
    expect(booked.body.totalPrice).toBe("28");
    expect(booked.body.seats.map((s: { price: string; seat: { type: string } }) => [s.seat.type, s.price])).toEqual(
      expect.arrayContaining([["STANDARD", "12"], ["VIP", "16"], ["ACCESSIBLE", "0"]]),
    );

    // Later price changes don't touch existing bookings; reports count what was paid.
    await api().patch(`/api/cinemas/${cinema.id}`).set("Authorization", admin.auth).send({ seatPrices: { VIP: 10 } }).expect(200);
    const again = await api().get(`/api/reservations/${booked.body.id}`).set("Authorization", user.auth).expect(200);
    expect(again.body.totalPrice).toBe("28");
    const report = await api().get(`/api/admin/reports/showtimes?cinemaId=${cinema.id}&from=2030-07-01&to=2030-07-01`).set("Authorization", admin.auth).expect(200);
    expect(report.body.showtimes[0].revenue).toBe("28");
  });
});
