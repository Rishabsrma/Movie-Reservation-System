# Movie Reservation System

Backend for a movie reservation service. Users sign up, browse movies and showtimes, pick seats and manage their reservations. Admins manage the catalogue and schedule, and see reservations, capacity and revenue.

Built as a solution to the [roadmap.sh Movie Reservation System](https://roadmap.sh/projects/movie-reservation-system) project.

**Stack:** Node.js · TypeScript · Express 5 · PostgreSQL · Prisma 7 · JWT · Zod · Vitest

---

## Quick start

Requirements: **Node.js 20+** and a **PostgreSQL** database. If you don't have PostgreSQL, the project can run one for you (step 3).

```bash
# 1. Install dependencies
npm install

# 2. Create your .env (the defaults work with step 3)
cp .env.example .env          # then set JWT_SECRET to a long random string

# 3. Start a local PostgreSQL (no install needed; keep this terminal open)
npm run db:local              # skip this if you use your own Postgres / Neon / Supabase

# 4. In a second terminal: create the tables and load sample data
npm run db:migrate
npm run db:seed

# 5. Run the API
npm run dev                   # http://localhost:3000
```

Seeded accounts:

| Role  | Email                | Password      |
|-------|----------------------|---------------|
| Admin | `admin@cinema.local` | `Admin@12345` (from `.env`) |
| User  | `user@cinema.local`  | `User@12345`  |

The seed also creates 8 genres, 2 halls (96 and 60 seats), 5 movies and a week of showtimes.

Open [`api.http`](api.http) in VS Code (with the *REST Client* extension) to run every endpoint with one click.

### Scripts

| Script | What it does |
|---|---|
| `npm run dev` | Start the API with auto-reload |
| `npm run build` / `npm start` | Compile to `dist/` and run it |
| `npm test` | Run the integration tests (uses a temporary database; your data is untouched) |
| `npm run db:local` | Run a local PostgreSQL on port 5433 (data in `.pgdata/`) |
| `npm run db:migrate` | Apply migrations (and create new ones after schema changes) |
| `npm run db:seed` | Load seed data (safe to run repeatedly) |
| `npm run db:reset` | **Wipe** the dev database and re-apply migrations |

---

## Data model

```mermaid
erDiagram
    users ||--o{ reservations : makes
    movies ||--o{ movie_genres : has
    genres ||--o{ movie_genres : tags
    movies ||--o{ showtimes : "screened at"
    halls  ||--o{ seats : contains
    halls  ||--o{ showtimes : hosts
    showtimes ||--o{ reservations : "booked for"
    reservations ||--o{ reservation_seats : holds
    seats ||--o{ reservation_seats : "held by"

    users { int id PK; string email UK; string password_hash; string name; enum role }
    movies { int id PK; string title; string description; string poster_url; int duration_minutes }
    genres { int id PK; string name UK }
    halls { int id PK; string name UK }
    seats { int id PK; int hall_id FK; string row; int number }
    showtimes { int id PK; int movie_id FK; int hall_id FK; timestamptz starts_at; timestamptz ends_at; decimal price }
    reservations { int id PK; int user_id FK; int showtime_id FK; enum status; decimal total_price; text[] seat_labels }
    reservation_seats { int id PK; int reservation_id FK; int showtime_id FK; int seat_id FK; decimal price }
```

- A **hall** has a fixed set of **seats** (rows A, B, C… × seat numbers).
- A **showtime** is one screening of a movie in a hall, with its own ticket price.
- A **reservation** belongs to a user and a showtime. **reservation_seats** has one row for each seat it holds.

## Key design decisions

### 1. Preventing overbooking

`reservation_seats` has a **`UNIQUE (showtime_id, seat_id)`** constraint. A reservation is created inside a single transaction: validate the showtime and seats, insert the reservation, insert one row per seat.

If two people try to book the same seat at the same moment, PostgreSQL accepts the first insert and rejects the second with a unique-violation error. The second transaction rolls back completely (no partial bookings) and the API returns `409 Conflict`. The app also checks for taken seats up front so it can tell the user *which* seats are gone, but correctness never depends on that check. It's the database constraint that guarantees no seat is ever sold twice.

On **cancellation** the reservation is marked `CANCELLED` and its `reservation_seats` rows are deleted, which frees those seats. The reservation keeps `seat_labels` and `total_price`, so the user's history still shows what was booked.

The tests prove this: 20 users fire requests for the same seat at the same time, and exactly one succeeds ([tests/reservations.test.ts](tests/reservations.test.ts)).

### 2. Scheduling showtimes

`ends_at` is calculated by the server as *start + movie duration + cleaning buffer* (`SHOWTIME_BUFFER_MINUTES`, default 15). A PostgreSQL **exclusion constraint** makes it impossible for two showtimes in the same hall to overlap:

```sql
EXCLUDE USING gist (hall_id WITH =, tstzrange(starts_at, ends_at, '[)') WITH &&)
```

As with seats, the API first runs a readable overlap check (returning the clashing showtime in the error). The constraint covers the race where two admins schedule at the same time. Other rules:
- showtimes must start in the future;
- a showtime with active reservations can't be rescheduled or deleted;
- a movie's duration can't change while it has upcoming showtimes.

### 3. Authentication & authorization

- Passwords are hashed with **bcrypt** (cost 12) and must be 8+ characters with a letter and a number.
- Login returns a short-lived **access token** (JWT, 15 min, sent as `Authorization: Bearer <token>`) and a long-lived **refresh token** (7 days). See [Security](#security) for how sessions work.
- Two roles, `USER` and `ADMIN`. Everyone signs up as `USER`. The initial admin comes from the seed, and only admins can promote others (`PATCH /api/users/:id/role`). An admin can't demote themselves, so there is always at least one admin.
- The role is re-read from the database on each request, so a promotion or demotion takes effect immediately instead of when the token expires.
- Users can only see and cancel their own reservations. Other people's reservations return `404`, so users can't discover which ids exist.

### 4. Reporting

The reports ([src/services/reports.ts](src/services/reports.ts)) are hand-written SQL using `LATERAL` joins, a shared CTE, `FILTER` aggregates and `GROUP BY`:
- **per showtime**: capacity, tickets sold, seats available, occupancy %, revenue
- **summary**: totals for a date range, plus breakdowns by movie and by day, and active vs. cancelled reservation counts

Revenue only counts active reservations, because cancelled ones no longer have `reservation_seats` rows.

### 5. Data integrity

- Money is stored as `DECIMAL(10,2)` (never floating point). The price paid is copied onto each reservation seat, so later price changes don't rewrite history.
- Movies, halls and showtimes that have reservations can't be deleted (`ON DELETE RESTRICT` plus friendly checks), which keeps reports accurate.
- `CHECK` constraints guard against negative prices, zero-length movies, and showtimes that end before they start.
- All timestamps are `timestamptz` (UTC). The `date` query parameter means a UTC calendar day.

---

## Security

| Area | What's in place |
|---|---|
| **Sessions** | Access token (JWT) lives 15 minutes. The refresh token is a random 48-byte string; only its SHA-256 hash is stored ([src/services/sessions.ts](src/services/sessions.ts)). |
| **Refresh token rotation** | Every refresh revokes the used token and issues a new one. If an already-used token shows up again, it was stolen, so the whole session (token family) is revoked. Two simultaneous refreshes with one token: only one wins. |
| **Refresh token storage** | Browsers get it as an `httpOnly`, `SameSite=Strict`, `Secure` (in production) cookie scoped to `/api/auth`, so JavaScript can't read it and other sites can't send it. Non-browser clients can pass it in the body. |
| **Logout** | `logout` ends one session, `logout-all` ends all of them; changing the password ends all other sessions. Expired tokens are purged every 6 hours. |
| **JWT verification** | Algorithm pinned to HS256 (blocks `alg: none` / algorithm confusion), issuer and audience checked. The role is re-read from the DB on each request. |
| **Brute force** | Failed logins are limited per IP (10 per 15 min), as are signups. Plus a general limit of 300 requests/min per IP on the whole API. Responses include standard `RateLimit` headers. |
| **User enumeration** | Same error for unknown email and wrong password, and an unknown email still runs a bcrypt comparison so response time doesn't give it away. |
| **HTTP headers** | `helmet`: `nosniff`, HSTS, `default-src 'none'` CSP, no `X-Powered-By`, etc. |
| **CORS** | Only origins in `CORS_ORIGINS` may call the API from a browser (wildcard refused in production). |
| **Input** | Every body/query/param validated with Zod; JSON bodies capped at 100 KB; Prisma parameterises all SQL. |
| **Errors & logs** | Unexpected errors return a generic 500, with details only in server logs. Logs are structured JSON with a request id (`X-Request-Id`); passwords, tokens and cookies are redacted. |
| **Config** | The app refuses to start in production with a short or example `JWT_SECRET` or a wildcard CORS origin. |
| **Dependencies** | `npm audit` clean. A patched `effect` (used by Prisma's CLI) is pinned via `overrides`. |

---

## API reference

All routes are under `/api`. Errors look like `{ "error": "message", "details": ... }`.
🔓 = public, 👤 = logged in, 🛡️ = admin only.

### Auth
| Method | Path | | Body / notes |
|---|---|---|---|
| POST | `/auth/signup` | 🔓 | `{ email, password, name }` → `{ user, accessToken, refreshToken }` (+ cookie) |
| POST | `/auth/login` | 🔓 | `{ email, password }` → `{ user, accessToken, refreshToken }` (+ cookie) |
| POST | `/auth/refresh` | 🔓 | refresh token from cookie or `{ refreshToken }` → new token pair |
| POST | `/auth/logout` | 🔓 | ends the session of the given refresh token |
| POST | `/auth/logout-all` | 👤 | ends all of your sessions |
| POST | `/auth/change-password` | 👤 | `{ currentPassword, newPassword }` |
| GET | `/auth/me` | 👤 | current user |

### Users
| Method | Path | | |
|---|---|---|---|
| GET | `/users?search=&role=&page=&pageSize=` | 🛡️ | list users |
| PATCH | `/users/:id/role` | 🛡️ | `{ role: "ADMIN" \| "USER" }` |

### Movies & genres
| Method | Path | | |
|---|---|---|---|
| GET | `/movies?search=&genreId=&page=&pageSize=` | 🔓 | list / filter movies |
| GET | `/movies/:id` | 🔓 | movie + upcoming showtimes |
| POST | `/movies` | 🛡️ | `{ title, description, posterUrl, durationMinutes, genreIds[] }` |
| PATCH | `/movies/:id` | 🛡️ | any of the above (`genreIds` replaces the existing genres) |
| DELETE | `/movies/:id` | 🛡️ | only if it has no showtimes |
| GET | `/genres` | 🔓 | genres with movie counts |
| POST / PATCH / DELETE | `/genres[/:id]` | 🛡️ | `{ name }` |

### Halls
| Method | Path | | |
|---|---|---|---|
| GET | `/halls`, `/halls/:id` | 🔓 | halls with capacity / seat list |
| POST | `/halls` | 🛡️ | `{ name, rows, seatsPerRow }` (seats are generated) |
| DELETE | `/halls/:id` | 🛡️ | only if it has no showtimes |

### Showtimes
| Method | Path | | |
|---|---|---|---|
| GET | `/showtimes?date=YYYY-MM-DD&movieId=&genreId=` | 🔓 | movies showing that day, with showtimes and free seats |
| GET | `/showtimes/:id` | 🔓 | showtime details |
| GET | `/showtimes/:id/seats` | 🔓 | seat map: rows → seats with `available` |
| POST | `/showtimes` | 🛡️ | `{ movieId, hallId, startsAt, price }` |
| PATCH | `/showtimes/:id` | 🛡️ | `{ startsAt?, price? }` |
| DELETE | `/showtimes/:id` | 🛡️ | only if it has no reservations |

### Reservations
| Method | Path | | |
|---|---|---|---|
| POST | `/reservations` | 👤 | `{ showtimeId, seatIds[] }` (max 10 seats) |
| GET | `/reservations/me?scope=upcoming\|past\|all` | 👤 | your reservations |
| GET | `/reservations/:id` | 👤 | owner or admin |
| POST | `/reservations/:id/cancel` | 👤 | owner or admin; upcoming showtimes only |

### Admin
| Method | Path | | |
|---|---|---|---|
| GET | `/admin/reservations?status=&showtimeId=&movieId=&userId=&from=&to=&page=` | 🛡️ | all reservations |
| GET | `/admin/reports/showtimes?from=&to=&movieId=` | 🛡️ | per-showtime capacity / occupancy / revenue |
| GET | `/admin/reports/summary?from=&to=` | 🛡️ | totals + by movie + by day |

`from` / `to` are inclusive dates (`YYYY-MM-DD`). Reports default to the last 30 days through the next 30.

---

## Project structure

```
prisma/
  schema.prisma          data model
  migrations/            SQL migrations (incl. hand-written exclusion/check constraints)
  seed.ts                admin, demo user, genres, halls, movies, showtimes
src/
  app.ts / server.ts     Express app + entry point
  config.ts              validated environment variables
  db.ts                  Prisma client (pg driver adapter)
  middleware/            auth (JWT + roles), rate limiting, error handling
  routes/                one router per resource
  services/              business logic: reservations, showtimes, reports
  lib/                   auth helpers, validation, errors, seat generation
tests/                   integration tests (run against a temporary database)
scripts/local-db.ts      embedded PostgreSQL for local development
api.http                 runnable request examples
```

## Testing

```bash
npm test
```

Each run creates a fresh database next to your `DATABASE_URL` (e.g. `movie_reservation_test_<timestamp>`), applies the migrations, runs the tests and drops it. The tests cover auth and roles, movie/showtime management, overlap rejection, the 20-way seat race, cancellation rules and report numbers.

## Ideas for extending

- Temporary seat holds (e.g. 10 minutes) while the user pays
- Payments (Stripe test mode) and email confirmations
- Poster image upload (S3 / Cloudinary) instead of a URL
- Per-theatre time zones and seat categories (VIP, accessible) with different prices
- OpenAPI/Swagger docs, rate limiting, refresh tokens
