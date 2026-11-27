/**
 * Seed data: initial admin, a demo user, genres, halls (with seats), movies and a week of showtimes.
 * Safe to run more than once: existing records are reused rather than duplicated.
 */
import "dotenv/config";
import { prisma } from "../src/db.js";
import { hashPassword } from "../src/lib/auth.js";
import { generateSeats } from "../src/lib/seats.js";
import { computeEndsAt } from "../src/services/showtimes.js";

const ADMIN_EMAIL = (process.env.ADMIN_EMAIL ?? "").toLowerCase();
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD ?? "";

const GENRES = ["Action", "Comedy", "Drama", "Sci-Fi", "Horror", "Animation", "Thriller", "Romance"];

const HALLS = [
  { name: "Hall 1", rows: 8, seatsPerRow: 12 },
  { name: "Hall 2", rows: 6, seatsPerRow: 10 },
];

const poster = (title: string) => `https://placehold.co/400x600?text=${encodeURIComponent(title)}`;

const MOVIES = [
  { title: "The Last Orbit", durationMinutes: 142, genres: ["Sci-Fi", "Drama"], description: "A stranded crew races to repair their station before its decaying orbit pulls them into the atmosphere." },
  { title: "Midnight Bakery", durationMinutes: 98, genres: ["Comedy", "Romance"], description: "Two rival bakers are forced to share a tiny kitchen during the city's busiest holiday season." },
  { title: "Iron Harbor", durationMinutes: 128, genres: ["Action", "Thriller"], description: "A retired dock inspector uncovers a smuggling ring hiding in plain sight at the port." },
  { title: "Paper Lanterns", durationMinutes: 104, genres: ["Animation", "Drama"], description: "A young girl follows a trail of floating lanterns to find her missing grandfather." },
  { title: "The Hollow House", durationMinutes: 111, genres: ["Horror", "Thriller"], description: "A family's dream renovation turns sinister when the walls start whispering back." },
];

/** Daily start times (UTC hours) per hall. 3.5h apart, enough for the longest movie plus buffer. */
const SLOTS_UTC = [11, 14.5, 18, 21.5];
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

  // Halls + seats
  const halls = [];
  for (const h of HALLS) {
    const hall =
      (await prisma.hall.findUnique({ where: { name: h.name } })) ??
      (await prisma.hall.create({ data: { name: h.name, seats: { create: generateSeats(h.rows, h.seatsPerRow) } } }));
    halls.push(hall);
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

  // Showtimes for the coming week (only if none are scheduled yet)
  const upcoming = await prisma.showtime.count({ where: { startsAt: { gt: new Date() } } });
  let created = 0;
  if (upcoming === 0) {
    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);
    let rotation = 0;
    for (let d = 0; d < DAYS_AHEAD; d++) {
      for (const hall of halls) {
        for (const hour of SLOTS_UTC) {
          const startsAt = new Date(today.getTime() + d * 86_400_000 + hour * 3_600_000);
          if (startsAt <= new Date()) continue;
          const movie = movies[rotation++ % movies.length]!;
          const evening = hour >= 18;
          await prisma.showtime.create({
            data: {
              movieId: movie.id,
              hallId: hall.id,
              startsAt,
              endsAt: computeEndsAt(startsAt, movie.durationMinutes),
              price: evening ? 14.5 : 10,
            },
          });
          created++;
        }
      }
    }
  }

  console.log(`Seeded: admin=${admin.email}, demo user=user@cinema.local, ${GENRES.length} genres, ${halls.length} halls, ${movies.length} movies, ${created} new showtimes`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
