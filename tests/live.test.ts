import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "../src/db.js";
import { sweepExpiredHolds } from "../src/services/reservations.js";
import { api, app, hoursFromNow, makeHall, makeMovie, makeShowtime, makeUser } from "./helpers.js";

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await prisma.$disconnect();
});

type SseEvent = { event: string; data: unknown };

/** Opens a live seat stream and lets the test wait for its events one by one. */
async function openStream(showtimeId: number) {
  const abort = new AbortController();
  const res = await fetch(`${baseUrl}/api/showtimes/${showtimeId}/live`, { signal: abort.signal });
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  const pending: SseEvent[] = [];

  async function next(timeoutMs = 3000): Promise<SseEvent> {
    const deadline = Date.now() + timeoutMs;
    while (pending.length === 0) {
      const timer = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("Timed out waiting for an event")), Math.max(0, deadline - Date.now())),
      );
      const { value, done } = await Promise.race([reader.read(), timer]);
      if (done) throw new Error("Stream ended");
      buffer += value;
      let end: number;
      while ((end = buffer.indexOf("\n\n")) !== -1) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const lines = block.split("\n");
        const event = lines.find((l) => l.startsWith("event: "))?.slice(7);
        const data = lines.find((l) => l.startsWith("data: "))?.slice(6);
        if (event && data) pending.push({ event, data: JSON.parse(data) });
      }
    }
    return pending.shift()!;
  }

  return { res, next, close: () => abort.abort() };
}

async function setup() {
  const { hall, seats } = await makeHall(2, 4);
  const movie = await makeMovie();
  const showtime = await makeShowtime({ hallId: hall.id, movieId: movie.id, startsAt: hoursFromNow(48), price: 10 });
  return { seats, showtime };
}

describe("live seat map", () => {
  it("sends a snapshot, then seat changes as they happen", async () => {
    const { seats, showtime } = await setup();
    const user = await makeUser();
    const [a1, a2, a3] = [seats[0]!.id, seats[1]!.id, seats[2]!.id];

    // A seat taken before the viewer connects is in the snapshot.
    const first = await api().post("/api/reservations").set("Authorization", user.auth).send({ showtimeId: showtime.id, seatIds: [a1] }).expect(201);

    const stream = await openStream(showtime.id);
    try {
      expect(stream.res.status).toBe(200);
      expect(stream.res.headers.get("content-type")).toMatch(/text\/event-stream/);
      expect(await stream.next()).toEqual({ event: "snapshot", data: { takenSeatIds: [a1] } });

      // Changing the selection releases A1 and takes A2 + A3.
      await api().post("/api/reservations").set("Authorization", user.auth).send({ showtimeId: showtime.id, seatIds: [a2, a3] }).expect(201);
      expect(await stream.next()).toEqual({ event: "seats", data: { seatIds: [a1], available: true } });
      const taken = await stream.next();
      expect(taken.event).toBe("seats");
      expect(taken.data).toMatchObject({ available: false });
      expect((taken.data as { seatIds: number[] }).seatIds.sort()).toEqual([a2, a3].sort());

      // Releasing the hold frees them again.
      const mine = await api().get("/api/reservations/me").set("Authorization", user.auth).expect(200);
      await api().post(`/api/reservations/${mine.body[0].id}/cancel`).set("Authorization", user.auth).expect(200);
      const freed = await stream.next();
      expect(freed).toMatchObject({ event: "seats", data: { available: true } });
      expect((freed.data as { seatIds: number[] }).seatIds.sort()).toEqual([a2, a3].sort());
      expect(first.body.id).not.toBe(mine.body[0].id);
    } finally {
      stream.close();
    }
  });

  it("announces seats freed by expired holds", async () => {
    const { seats, showtime } = await setup();
    const user = await makeUser();
    const held = await api().post("/api/reservations").set("Authorization", user.auth).send({ showtimeId: showtime.id, seatIds: [seats[0]!.id] }).expect(201);

    const stream = await openStream(showtime.id);
    try {
      await stream.next(); // snapshot
      await prisma.reservation.update({ where: { id: held.body.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
      await sweepExpiredHolds();
      expect(await stream.next()).toEqual({ event: "seats", data: { seatIds: [seats[0]!.id], available: true } });
    } finally {
      stream.close();
    }
  });

  it("only sends changes for the showtime being watched", async () => {
    const watched = await setup();
    const other = await setup();
    const user = await makeUser();

    const stream = await openStream(watched.showtime.id);
    try {
      expect(await stream.next()).toEqual({ event: "snapshot", data: { takenSeatIds: [] } });
      await api().post("/api/reservations").set("Authorization", user.auth).send({ showtimeId: other.showtime.id, seatIds: [other.seats[0]!.id] }).expect(201);
      await api().post("/api/reservations").set("Authorization", user.auth).send({ showtimeId: watched.showtime.id, seatIds: [watched.seats[1]!.id] }).expect(201);
      expect(await stream.next()).toEqual({ event: "seats", data: { seatIds: [watched.seats[1]!.id], available: false } });
    } finally {
      stream.close();
    }
  });

  it("404s for an unknown showtime", async () => {
    await api().get("/api/showtimes/999999999/live").expect(404);
  });
});
