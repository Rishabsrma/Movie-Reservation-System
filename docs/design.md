# Design notes

How the backend is put together, and why. The [README](../README.md) covers what it does and how to run it.

- [Data model](#data-model)
- [Preventing overbooking](#preventing-overbooking)
- [Seat holds and checkout](#seat-holds-and-checkout)
- [Scheduling showtimes](#scheduling-showtimes)
- [Cinemas and timezones](#cinemas-and-timezones)
- [Seat types and pricing](#seat-types-and-pricing)
- [Live seat map](#live-seat-map)
- [Caching with Redis](#caching-with-redis)
- [Reports](#reports)
- [Data integrity](#data-integrity)
- [Authentication and sessions](#authentication-and-sessions)
- [Security checklist](#security-checklist)
- [API docs](#api-docs)
- [Health checks](#health-checks)
- [CI](#ci)

## Data model

```mermaid
erDiagram
    users ||--o{ reservations : makes
    users ||--o{ refresh_tokens : "logs in with"
    movies ||--o{ movie_genres : has
    genres ||--o{ movie_genres : tags
    movies ||--o{ showtimes : "screened at"
    cinemas ||--o{ halls : has
    cinemas ||--o{ seat_type_prices : charges
    halls ||--o{ seats : contains
    halls ||--o{ showtimes : hosts
    showtimes ||--o{ reservations : "booked for"
    reservations ||--o{ reservation_seats : holds
    seats ||--o{ reservation_seats : "held by"

    users {
        int id PK
        string email UK
        string password_hash
        string name
        enum role
    }
    refresh_tokens {
        int id PK
        int user_id FK
        string token_hash UK
        uuid family_id
        timestamptz expires_at
        timestamptz revoked_at
    }
    movies {
        int id PK
        string title
        string description
        string poster_url
        int duration_minutes
    }
    genres {
        int id PK
        string name UK
    }
    movie_genres {
        int movie_id PK, FK
        int genre_id PK, FK
    }
    cinemas {
        int id PK
        string name UK
        string city
        string timezone
        string currency
        decimal matinee_price
        decimal evening_price
        int evening_starts_at
        decimal weekend_surcharge
    }
    seat_type_prices {
        int cinema_id PK, FK
        enum seat_type PK
        decimal surcharge
    }
    halls {
        int id PK
        int cinema_id FK
        string name
    }
    seats {
        int id PK
        int hall_id FK
        string row
        int number
        enum type
    }
    showtimes {
        int id PK
        int movie_id FK
        int hall_id FK
        timestamptz starts_at
        timestamptz ends_at
        decimal price
    }
    reservations {
        int id PK
        int user_id FK
        int showtime_id FK
        enum status
        decimal total_price
        string_array seat_labels
        timestamptz expires_at
        timestamptz confirmed_at
    }
    reservation_seats {
        int id PK
        int reservation_id FK
        int showtime_id FK
        int seat_id FK
        decimal price
    }
```

- A cinema is a venue in a city with its own timezone. It has halls, and hall names are unique within a cinema.
- A hall has a fixed set of seats (rows A, B, C... times seat numbers). Each seat is `STANDARD`, `VIP`, `ACCESSIBLE` (wheelchair space) or `COUPLE` (one double seat).
- A showtime is one screening of a movie in a hall, with its own ticket price.
- A reservation belongs to a user and a showtime, and has one `reservation_seats` row per seat.

## Preventing overbooking

`reservation_seats` has a `UNIQUE (showtime_id, seat_id)` constraint, and a reservation is created in one transaction: check the showtime and seats, insert the reservation, insert one row per seat.

If two people go for the same seat at the same moment, PostgreSQL accepts the first insert and rejects the second with a unique violation. That transaction rolls back completely (no half-made bookings) and the API returns `409 Conflict`. The app also checks for taken seats first so it can say *which* seats are gone, but nothing depends on that check being right. The constraint is what guarantees a seat is never sold twice.

Cancelling marks the reservation `CANCELLED` and deletes its `reservation_seats` rows, which frees the seats. The reservation keeps `seat_labels` and `total_price`, so the history still shows what was booked.

There's a test for it: 20 users request the same seat at once and exactly one gets it ([tests/reservations.test.ts](../tests/reservations.test.ts)).

## Seat holds and checkout

Booking is two steps, like most cinema sites:

1. Hold: `POST /api/reservations` creates a `PENDING` reservation that holds the seats for `HOLD_MINUTES` (default 10). The seats go into `reservation_seats` right away, so the same unique constraint means two people can't hold the same seat either.
2. Confirm: `POST /api/reservations/:id/confirm` turns the hold into an `ACTIVE` booking. This is where payment will go.

Details:

- An expired hold stops blocking its seats immediately, because availability only counts bookings and unexpired holds. A sweeper marks old holds `EXPIRED` and deletes their seat rows every 30 seconds, and the same cleanup runs before each new hold on that showtime.
- Confirming is a conditional update (`status = PENDING AND expires_at > now()`), so a hold can't be confirmed after it runs out, even by a request that arrives at the same instant.
- Holding again for the same showtime replaces your previous hold (you changed your seats). A user can have holds on at most `MAX_HOLDS_PER_USER` (default 3) showtimes at once, so nobody can sit on seats.
- Reports and revenue only count confirmed bookings.

## Scheduling showtimes

The server works out `ends_at` as start + movie length + a cleaning buffer (`SHOWTIME_BUFFER_MINUTES`, default 15). An exclusion constraint stops two showtimes in the same hall from overlapping:

```sql
EXCLUDE USING gist (hall_id WITH =, tstzrange(starts_at, ends_at, '[)') WITH &&)
```

As with seats, the API first does its own overlap check so the error can name the clashing showtime, and the constraint covers two admins scheduling at the same moment. Also:

- showtimes must start in the future
- a showtime with bookings can't be moved or deleted
- a movie's length can't change while it has upcoming showtimes

## Cinemas and timezones

Each cinema has an IANA timezone (`Europe/London`, `America/New_York`, ...). Showtimes are stored as UTC instants, and the cinema's timezone decides which local day they fall on:

- `GET /api/showtimes?cinemaId=3&date=2026-12-24` is what's on that day in New York. Without `date` it's today there.
- Searching a city (`?city=London`) or all cinemas works the same way, each cinema using its own local day.
- Daylight saving is handled: a day is 23 or 25 hours long when the clocks change ([src/lib/time.ts](../src/lib/time.ts), no date library).
- Reports can be filtered by cinema (then `from`/`to` are read in its timezone) and group days by local date.

Databases created before cinemas existed get their halls moved into a placeholder cinema called "Main Cinema" by the migration. Rename it with `PATCH /api/cinemas/:id`.

## Seat types and pricing

Prices have two layers ([src/lib/pricing.ts](../src/lib/pricing.ts)):

1. Showtime price: set by the admin, or left out and worked out from the cinema's rules. That's the matinee price before `eveningStartsAt` (local time), the evening price after, plus `weekendSurcharge` on Saturdays and Sundays.
2. Seat price: the showtime price plus the cinema's surcharge for that seat type (say VIP +4, couple +10). A surcharge can be negative, but a seat never costs less than 0.

The seat map shows each seat's type and price. The price paid for each seat is saved on the booking, so changing prices later doesn't touch existing bookings or past revenue. Each cinema has its own currency.

## Live seat map

`GET /api/showtimes/:id/live` is a [Server-Sent Events](https://developer.mozilla.org/en-US/docs/Web/API/Server-sent_events) stream, so the seat map updates while people pick seats. In a browser it's just `new EventSource("/api/showtimes/42/live")`.

```
event: snapshot
data: {"takenSeatIds":[12,13]}

event: seats
data: {"seatIds":[14,15],"available":false}
```

- On connect (and every automatic reconnect) the client gets a snapshot of the taken seats, then a `seats` event whenever seats are held, booked, released, cancelled or expire.
- The server subscribes before reading the snapshot and sends anything that came in meanwhile right after it, so no change gets lost in between.
- Changes are published after the transaction commits, through Redis pub/sub, so viewers on any API instance see them. Without Redis they reach viewers on the same instance, and the rest catch up on their next snapshot.
- I went with SSE over WebSockets because updates only go one way, it's plain HTTP, and browsers reconnect on their own. A ping every 25 seconds keeps idle connections open through proxies.

## Caching with Redis

Public read-heavy data is cached ([src/lib/cache.ts](../src/lib/cache.ts)): genres, movies, cinemas, halls, seat layouts and each day's schedule.

- Seat availability is never cached. The schedule can come from the cache, but free-seat counts and taken seats are read live on every request, so a cached page can't show a sold seat as free.
- Writes take effect straight away. Each cached entry depends on one or more namespaces (`catalog`, `venues`, `schedule`) whose version numbers are part of the key. An admin write bumps the version with one `INCR`, so everything that depends on it becomes unreachable at once, without scanning keys.
- Entries also expire after `CACHE_TTL_SECONDS` (default 60). Responses have an `X-Cache: HIT` or `MISS` header.
- Reservations, users and reports are never cached.

Redis is optional. With `REDIS_URL` set, the cache and rate-limit counters are shared by all instances. Without it, both live in memory, which is fine for one instance. If Redis goes down, commands fail fast: the cache reads straight from PostgreSQL, rate limits switch to local memory (they still apply), and the health check says `degraded`. It all reconnects when Redis comes back.

## Reports

The reports ([src/services/reports.ts](../src/services/reports.ts)) are hand-written SQL with `LATERAL` joins, a CTE and `FILTER` aggregates:

- per showtime: capacity, tickets sold, seats left, occupancy and revenue
- summary: totals for a date range, broken down by movie, cinema and day, plus booked vs. cancelled counts

## Data integrity

- Money is `DECIMAL(10,2)`, never floating point.
- Movies, halls and showtimes with bookings can't be deleted (`ON DELETE RESTRICT`, plus friendly checks), which keeps reports correct.
- `CHECK` constraints catch negative prices, zero-length movies, showtimes that end before they start, and holds without an expiry.
- Timestamps are `timestamptz` in UTC. The app forces every database session to UTC, because Prisma's pg adapter sends times without an offset, and a database server set to a local timezone would otherwise shift every stored time.

## Authentication and sessions

- Passwords are hashed with bcrypt (cost 12) and need 8+ characters with a letter and a number.
- Login returns a short-lived access token (JWT, 15 minutes, sent as `Authorization: Bearer <token>`) and a refresh token (7 days).
- Two roles, `USER` and `ADMIN`. Everyone signs up as a user; the first admin comes from the seed, and admins can promote others. An admin can't demote themselves, so there's always one left.
- The role is read from the database on every request, so a promotion or demotion applies immediately rather than when the token expires.
- Users only see their own reservations. Someone else's returns 404, so ids can't be probed.

## Security checklist

| Area | What's in place |
|---|---|
| Refresh tokens | Random 48 bytes, stored only as a SHA-256 hash ([src/services/sessions.ts](../src/services/sessions.ts)). Each refresh revokes the old token and issues a new one. If a used token shows up again it was stolen, so that whole session is ended. |
| Cookie | Browsers get the refresh token as an `httpOnly`, `SameSite=Strict` cookie (`Secure` in production) scoped to `/api/auth`. Other clients can send it in the body. |
| Logout | `logout` ends one session, `logout-all` ends all of them, and changing the password ends all the others. Expired tokens are deleted every 6 hours. |
| JWT | Algorithm pinned to HS256, issuer and audience checked. |
| Brute force | Failed logins and signups are limited per IP (10 per 15 minutes), plus 300 requests a minute on the whole API, with standard `RateLimit` headers. |
| User enumeration | Same error for an unknown email and a wrong password. An unknown email still runs a bcrypt comparison so the timing doesn't give it away. |
| Headers | `helmet`: `nosniff`, HSTS, `default-src 'none'` CSP, no `X-Powered-By`. |
| CORS | Only origins in `CORS_ORIGINS` (no wildcard in production). |
| Input | Every body, query and param is validated with Zod. JSON bodies are capped at 100 KB. |
| Errors and logs | Unexpected errors return a plain 500 and the details only go to the logs. Logs are JSON with a request id; passwords, tokens and cookies are redacted. |
| Config | The app won't start in production with a short or example `JWT_SECRET`, or a wildcard CORS origin. |
| Dependencies | `npm audit` runs in CI. Patched versions of `effect`, `cross-spawn` and `mysql2` (pulled in by Prisma's CLI) are pinned with `overrides`, and install scripts only run for packages listed in `allowScripts`. |

## API docs

The OpenAPI document (`/openapi.json`, shown with Swagger UI at `/docs`) is generated from the same Zod schemas the routes validate with ([zod-openapi](https://github.com/samchungy/zod-openapi)), so the docs can't drift from what the API accepts.

Each route calls `apiDoc({...})` next to its handler ([src/lib/openapi.ts](../src/lib/openapi.ts)), and the usual error responses (400, 401, 403, 404, 429) are filled in automatically. A test reads every route in `src/routes` and fails if one isn't documented. Swagger UI gets its own CSP; the JSON API keeps `default-src 'none'`. `API_DOCS=false` turns both off.

## Health checks

| Endpoint | Checks | For |
|---|---|---|
| `GET /health/live` | nothing, just that the process answers | liveness probe (restart if it fails) |
| `GET /health/ready` (or `/health`) | PostgreSQL and Redis, 2 second timeout each, with latency | readiness probe / load balancer |

Readiness is `ok`, `degraded` (Redis configured but down; still 200 because the app falls back) or `error` (PostgreSQL down or not answering in 2 seconds; 503). Liveness ignores the database on purpose: a database blip should take instances out of the load balancer, not restart all of them.

## CI

[GitHub Actions](../.github/workflows/ci.yml) runs on every push and pull request with real PostgreSQL 18 and Redis 8:

1. typecheck the app and the seed script
2. apply the migrations to an empty database and check `schema.prisma` matches them
3. seed it
4. run every test, including the ones that need a real Redis
5. build

A second job fails on any high or critical `npm audit` advisory.
