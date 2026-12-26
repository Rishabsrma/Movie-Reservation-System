# Movie Reservation System

[![CI](https://github.com/Rishabsrma/Movie-Reservation-System/actions/workflows/ci.yml/badge.svg)](https://github.com/Rishabsrma/Movie-Reservation-System/actions/workflows/ci.yml)

A backend for booking cinema seats, built with Node.js, TypeScript, Express and PostgreSQL. It started as my solution to the [roadmap.sh Movie Reservation System](https://roadmap.sh/projects/movie-reservation-system) project and grew from there: multiple cinemas in different timezones, seat holds with checkout, a live seat map, seat types with their own prices, and Redis caching.

## What it does

People can sign up, pick a cinema and a day, see what's on, choose seats on a live seat map, hold them for 10 minutes and check out. They can see and cancel their bookings.

Admins manage cinemas, halls, seat layouts, movies and the schedule, and get reports on tickets sold, occupancy and revenue.

## Highlights

- **No double booking.** A unique constraint on (showtime, seat) inside a transaction means two people can never get the same seat. A test fires 20 requests for one seat at once and checks that exactly one wins.
- **Seat holds that expire.** Seats are held while you check out and free up the moment the hold runs out, even before the cleanup job runs.
- **Live seat map.** Seat changes stream to the browser over Server-Sent Events and go through Redis pub/sub, so they work across several API instances.
- **No overlapping showtimes.** A PostgreSQL exclusion constraint blocks two showtimes in the same hall from overlapping, including the cleaning time between them.
- **Timezones done properly.** Each cinema has its own timezone, "today" means today at that cinema, and daylight saving changes are handled.
- **Caching that can't sell a taken seat.** Catalogue and schedule data is cached in Redis, but seat availability is always read live. The app keeps working if Redis goes down.
- **Safe sessions.** Short-lived JWTs plus rotating refresh tokens in an httpOnly cookie. If a stolen refresh token is reused, the whole session is ended.
- **Docs that stay correct.** The OpenAPI spec is generated from the same Zod schemas that validate requests, and a test fails if any route is left out.

The reasoning behind each of these is in [docs/design.md](docs/design.md).

## Tech stack

Node.js 22, TypeScript, Express 5, PostgreSQL, Prisma 7, Redis (optional), Zod, JWT, Vitest, GitHub Actions.

## Running it locally

You need Node.js 20+ and PostgreSQL. If you don't have PostgreSQL installed, step 3 runs one for you. Redis is optional.

```bash
# 1. Install dependencies
npm install

# 2. Create your .env (the defaults work with step 3)
cp .env.example .env          # then set JWT_SECRET to a long random string

# 3. Start a local PostgreSQL (no install needed, keep this terminal open)
npm run db:local              # skip if you have your own Postgres / Neon / Supabase

# 4. In a second terminal: create the tables and load sample data
npm run db:migrate
npm run db:seed

# 5. Start the API
npm run dev                   # http://localhost:3000
```

Then open http://localhost:3000/docs to browse and try the API. Log in with one of the seeded accounts, click Authorize and paste the `accessToken`. If you use VS Code, [api.http](api.http) has ready-made requests for the REST Client extension.

| Role | Email | Password |
|---|---|---|
| Admin | `admin@cinema.local` | `Admin@12345` (set in `.env`) |
| User | `user@cinema.local` | `User@12345` |

The seed adds 3 cinemas (two in London, one in New York) with their own prices, 5 halls with VIP, couple and wheelchair seats, 5 movies and a week of showtimes.

### Scripts

| Script | What it does |
|---|---|
| `npm run dev` | start the API with auto-reload |
| `npm run build`, `npm start` | compile to `dist/` and run it |
| `npm test` | run the tests against a temporary database |
| `npm run db:local` | run a local PostgreSQL on port 5433 |
| `npm run db:migrate` | apply migrations (and create new ones after schema changes) |
| `npm run db:seed` | load the sample data (safe to run again) |
| `npm run db:reset` | wipe the dev database and re-apply migrations |

## API

The full list of endpoints is in [docs/api.md](docs/api.md), and the interactive version is at `/docs` when the API is running. In short:

- `/api/auth`: sign up, log in, refresh, log out
- `/api/cinemas`, `/api/halls`, `/api/movies`, `/api/genres`: browsing, and management for admins
- `/api/showtimes`: what's on, seat maps and the live seat stream
- `/api/reservations`: hold seats, check out, list and cancel bookings
- `/api/admin`: all reservations and reports

## Tests

```bash
npm test
```

Each run creates its own database, applies the migrations, runs the tests and drops it, so your dev data isn't touched. The tests cover auth and roles, the seat race, holds and expiry, the live seat stream, timezones, pricing, caching and Redis outages, reports and health checks.

The tests that need a real Redis run when `TEST_REDIS_URL` is set (`TEST_REDIS_URL=redis://localhost:6379/15 npm test`). CI runs everything against real PostgreSQL and Redis on every push.

## Project layout

```
prisma/              schema, migrations and seed data
src/
  routes/            one router per resource
  services/          booking, scheduling and reporting logic
  lib/               auth, caching, pricing, timezones, live updates, OpenAPI
  middleware/        auth, rate limiting, errors
tests/               integration tests
docs/                design notes and API reference
```

## What's next

- Tickets with QR codes, confirmation emails and check-in at the door
- A waitlist for sold-out showtimes
- A React frontend
- Docker Compose setup
- Payments with Stripe (test mode) at checkout
