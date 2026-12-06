/**
 * Seed data: initial admin, a demo user, genres, cinemas with halls (and seats), movies and a week
 * of showtimes per hall.
 * Safe to run more than once: existing records are reused rather than duplicated.
 */
import "dotenv/config";
import { prisma } from "../src/db.js";
import { hashPassword } from "../src/lib/auth.js";
import type { Cinema, SeatType } from "../src/generated/prisma/client.js";
import { defaultShowtimePrice } from "../src/lib/pricing.js";
import { generateSeats, type SeatLayout } from "../src/lib/seats.js";
import { addDays, zonedDate, zonedTimeToUtc } from "../src/lib/time.js";
import { computeEndsAt } from "../src/services/showtimes.js";

const ADMIN_EMAIL = (process.env.ADMIN_EMAIL ?? "").toLowerCase();
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD ?? "";

const GENRES = ["Action", "Comedy", "Drama", "Sci-Fi", "Horror", "Animation", "Thriller", "Romance"];

interface HallSpec extends SeatLayout {
  name: string;
  rows: number;
  seatsPerRow: number;
}

const CINEMAS: {
  details: {
    name: string;
    city: string;
    address: string;
    timezone: string;
    currency: string;
    matineePrice: number;
    eveningPrice: number;
    eveningStartsAt: number;
    weekendSurcharge: number;
  };
  seatPrices: Partial<Record<SeatType, number>>;
  halls: HallSpec[];
}[] = [
  {
    details: {
      name: "Central Picture House",
      city: "London",
      address: "12 Market Street",
      timezone: "Europe/London",
      currency: "GBP",
      matineePrice: 9,
      eveningPrice: 12.5,
      eveningStartsAt: 17 * 60,
      weekendSurcharge: 2,
    },
    seatPrices: { VIP: 4, COUPLE: 12 },
    halls: [
      { name: "Hall 1", rows: 8, seatsPerRow: 12, vipRows: ["F", "G"], coupleRows: ["H"], accessibleSeats: ["A1", "A2", "A11", "A12"] },
      { name: "Hall 2", rows: 6, seatsPerRow: 10, vipRows: ["F"], accessibleSeats: ["A1", "A10"] },
    ],
  },
  {
    details: {
      name: "Riverside Screens",
      city: "London",
      address: "4 Embankment Walk",
      timezone: "Europe/London",
      currency: "GBP",
      matineePrice: 8,
      eveningPrice: 11,
      eveningStartsAt: 18 * 60,
      weekendSurcharge: 1.5,
    },
    seatPrices: { VIP: 3 },
    halls: [{ name: "Screen A", rows: 7, seatsPerRow: 10, vipRows: ["G"], accessibleSeats: ["A1", "A2"] }],
  },
  {
    details: {
      name: "Liberty Cinema",
      city: "New York",
      address: "250 Hudson Avenue",
      timezone: "America/New_York",
      currency: "USD",
      matineePrice: 12,
      eveningPrice: 16,
      eveningStartsAt: 17 * 60,
      weekendSurcharge: 3,
    },
    seatPrices: { VIP: 5, COUPLE: 15 },
    halls: [
      { name: "Hall 1", rows: 10, seatsPerRow: 14, vipRows: ["H", "I"], coupleRows: ["J"], accessibleSeats: ["A1", "A2", "A13", "A14"] },
      { name: "Hall 2", rows: 6, seatsPerRow: 8, accessibleSeats: ["A1"] },
    ],
  },
];

/** Name of the placeholder cinema the multi-cinema migration creates for pre-existing halls. */
const PLACEHOLDER_CINEMA = "Main Cinema";

const poster = (title: string) => `https://placehold.co/400x600?text=${encodeURIComponent(title)}`;

const MOVIES = [
  { title: "The Last Orbit", durationMinutes: 142, genres: ["Sci-Fi", "Drama"], description: "A stranded crew races to repair their station before its decaying orbit pulls them into the atmosphere." },
  { title: "Midnight Bakery", durationMinutes: 98, genres: ["Comedy", "Romance"], description: "Two rival bakers are forced to share a tiny kitchen during the city's busiest holiday season." },
  { title: "Iron Harbor", durationMinutes: 128, genres: ["Action", "Thriller"], description: "A retired dock inspector uncovers a smuggling ring hiding in plain sight at the port." },
  { title: "Paper Lanterns", durationMinutes: 104, genres: ["Animation", "Drama"], description: "A young girl follows a trail of floating lanterns to find her missing grandfather." },
  { title: "The Hollow House", durationMinutes: 111, genres: ["Horror", "Thriller"], description: "A family's dream renovation turns sinister when the walls start whispering back." },
];

/** Daily start times in the cinema's local time. 3.5h apart, enough for the longest movie plus buffer. */
const LOCAL_SLOTS = [11, 14.5, 18, 21.5];
const DAYS_AHEAD = 7;

async function main() {
  if (!ADMIN_EMAIL || ADMIN_PASSWORD.length < 8) {
    throw new Error("Set ADMIN_EMAIL and ADMIN_PASSWORD (min 8 chars) in .env before seeding");
  }

  // Users
  const admin = await prisma.user.upsert({
    where: { email: ADMIN_EMAIL },
    update: { role: "ADMIN" },
    create: { email: ADMIN_EMAIL, name: "Admin", role: "ADMIN", passwordHash: await hashPassword(ADMIN_PASSWORD) },
  });
  await prisma.user.upsert({
    where: { email: "user@cinema.local" },
    update: {},
    create: { email: "user@cinema.local", name: "Demo User", passwordHash: await hashPassword("User@12345") },
  });

  // Genres
  const genreIds = new Map<string, number>();
  for (const name of GENRES) {
    const genre = await prisma.genre.upsert({ where: { name }, update: {}, create: { name } });
    genreIds.set(name, genre.id);
  }

  // Cinemas + halls + seats
  const placeholder = await prisma.cinema.findUnique({ where: { name: PLACEHOLDER_CINEMA } });
  if (placeholder && !(await prisma.cinema.findUnique({ where: { name: CINEMAS[0]!.details.name } }))) {
    // Turn the migration's placeholder into the first demo cinema, keeping its halls and showtimes.
    await prisma.cinema.update({ where: { id: placeholder.id }, data: CINEMAS[0]!.details });
  }

  const halls: { id: number; cinema: Cinema }[] = [];
  for (const { details, seatPrices, halls: hallSpecs } of CINEMAS) {
    // Prices are (re)applied on every run; everything else is only created if missing.
    const cinema = await prisma.cinema.upsert({ where: { name: details.name }, update: details, create: details });
    for (const [seatType, surcharge] of Object.entries(seatPrices) as [SeatType, number][]) {
      await prisma.seatTypePrice.upsert({
        where: { cinemaId_seatType: { cinemaId: cinema.id, seatType } },
        update: { surcharge },
        create: { cinemaId: cinema.id, seatType, surcharge },
      });
    }

    for (const h of hallSpecs) {
      const seats = generateSeats(h.rows, h.seatsPerRow, h);
      let hall = await prisma.hall.findUnique({ where: { cinemaId_name: { cinemaId: cinema.id, name: h.name } } });
      if (!hall) {
        hall = await prisma.hall.create({ data: { cinemaId: cinema.id, name: h.name, seats: { create: seats } } });
      } else if (!(await prisma.seat.count({ where: { hallId: hall.id, type: { not: "STANDARD" } } }))) {
        // Hall from an older seed (all standard seats): give it this layout's seat types.
        for (const s of seats.filter((s) => s.type !== "STANDARD")) {
          await prisma.seat.updateMany({ where: { hallId: hall.id, row: s.row, number: s.number }, data: { type: s.type } });
        }
      }
      halls.push({ id: hall.id, cinema });
    }
  }

  // Movies
  const movies = [];
  for (const m of MOVIES) {
    const movie =
      (await prisma.movie.findFirst({ where: { title: m.title } })) ??
      (await prisma.movie.create({
        data: {
          title: m.title,
          description: m.description,
          durationMinutes: m.durationMinutes,
          posterUrl: poster(m.title),
          genres: { create: m.genres.map((g) => ({ genreId: genreIds.get(g)! })) },
        },
      }));
    movies.push(movie);
  }

  // Showtimes for the coming week, at local times, for every hall that has none scheduled yet
  const now = new Date();
  let created = 0;
  let rotation = 0;
  for (const hall of halls) {
    if (await prisma.showtime.count({ where: { hallId: hall.id, startsAt: { gt: now } } })) continue;
    const today = zonedDate(now, hall.cinema.timezone);
    for (let d = 0; d < DAYS_AHEAD; d++) {
      const [year, month, day] = addDays(today, d).split("-").map(Number) as [number, number, number];
      for (const slot of LOCAL_SLOTS) {
        const hour = Math.floor(slot);
        const startsAt = zonedTimeToUtc({ year, month, day, hour, minute: (slot - hour) * 60 }, hall.cinema.timezone);
        if (startsAt <= now) continue;
        const movie = movies[rotation++ % movies.length]!;
        await prisma.showtime.create({
          data: {
            movieId: movie.id,
            hallId: hall.id,
            startsAt,
            endsAt: computeEndsAt(startsAt, movie.durationMinutes),
            price: defaultShowtimePrice(hall.cinema, startsAt),
          },
        });
        created++;
      }
    }
  }

  console.log(`Seeded: admin=${admin.email}, demo user=user@cinema.local, ${GENRES.length} genres, ${CINEMAS.length} cinemas, ${halls.length} halls, ${movies.length} movies, ${created} new showtimes`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
