# API reference

With the API running, the interactive version is at http://localhost:3000/docs (Swagger UI). Log in with `POST /api/auth/login`, click Authorize and paste the `accessToken`.

All routes are under `/api` unless noted. Errors look like `{ "error": "message", "details": ... }`.

Access: **public** needs no login, **user** needs any logged-in user, **admin** is admins only.

## System

| Method | Path | Access | Notes |
|---|---|---|---|
| GET | `/health/live` | public | the process is up |
| GET | `/health/ready` (or `/health`) | public | database and Redis status; 503 if the database is down |
| GET | `/openapi.json` | public | OpenAPI 3.1 document |
| GET | `/docs` | public | Swagger UI |

These four are not under `/api`.

## Auth

| Method | Path | Access | Body / notes |
|---|---|---|---|
| POST | `/auth/signup` | public | `{ email, password, name }` → `{ user, accessToken, refreshToken }` + cookie |
| POST | `/auth/login` | public | `{ email, password }` → same as signup |
| POST | `/auth/refresh` | public | refresh token from the cookie or `{ refreshToken }` → new tokens |
| POST | `/auth/logout` | public | ends the session of that refresh token |
| POST | `/auth/logout-all` | user | ends all your sessions |
| POST | `/auth/change-password` | user | `{ currentPassword, newPassword }` |
| GET | `/auth/me` | user | the logged-in user |

## Cinemas

| Method | Path | Access | Body / notes |
|---|---|---|---|
| GET | `/cinemas?city=` | public | cinemas with pricing and hall counts |
| GET | `/cinemas/:id` | public | a cinema with its halls |
| POST | `/cinemas` | admin | `{ name, city, address, timezone, currency?, matineePrice?, eveningPrice?, eveningStartsAt?, weekendSurcharge?, seatPrices? }` |
| PATCH | `/cinemas/:id` | admin | any of the above; `seatPrices` only changes the types given |
| DELETE | `/cinemas/:id` | admin | only once it has no halls |

## Movies and genres

| Method | Path | Access | Body / notes |
|---|---|---|---|
| GET | `/movies?search=&genreId=&cinemaId=&page=&pageSize=` | public | with `cinemaId`, only movies showing there |
| GET | `/movies/:id?cinemaId=` | public | a movie with its upcoming showtimes |
| POST | `/movies` | admin | `{ title, description, posterUrl, durationMinutes, genreIds }` |
| PATCH | `/movies/:id` | admin | any of the above; `genreIds` replaces the genres |
| DELETE | `/movies/:id` | admin | only if it has no showtimes |
| GET | `/genres` | public | genres with movie counts |
| POST | `/genres` | admin | `{ name }` |
| PATCH | `/genres/:id` | admin | `{ name }` |
| DELETE | `/genres/:id` | admin | |

## Halls

| Method | Path | Access | Body / notes |
|---|---|---|---|
| GET | `/halls?cinemaId=` | public | halls with capacity |
| GET | `/halls/:id` | public | a hall with every seat |
| POST | `/halls` | admin | `{ cinemaId, name, rows, seatsPerRow, vipRows?, coupleRows?, accessibleSeats? }`; seats are generated |
| PATCH | `/halls/:id/seats` | admin | `{ seats: ["A1", "A2"], type: "ACCESSIBLE" }` |
| DELETE | `/halls/:id` | admin | only if it has no showtimes |

## Showtimes

| Method | Path | Access | Body / notes |
|---|---|---|---|
| GET | `/showtimes?cinemaId=&city=&date=&movieId=&genreId=` | public | what's on that local day, with free seats |
| GET | `/showtimes/:id` | public | showtime details |
| GET | `/showtimes/:id/seats` | public | seat map with each seat's type, price and availability |
| GET | `/showtimes/:id/live` | public | live seat changes (Server-Sent Events) |
| POST | `/showtimes` | admin | `{ movieId, hallId, startsAt, price? }`; price defaults to the cinema's rules |
| PATCH | `/showtimes/:id` | admin | `{ startsAt?, price? }` |
| DELETE | `/showtimes/:id` | admin | only if it has no reservations |

## Reservations

| Method | Path | Access | Body / notes |
|---|---|---|---|
| POST | `/reservations` | user | `{ showtimeId, seatIds }` (up to 10 seats) → a `PENDING` hold with `expiresAt` |
| POST | `/reservations/:id/confirm` | user | check out: the hold becomes an `ACTIVE` booking |
| GET | `/reservations/me?scope=upcoming\|past\|all` | user | your bookings and current holds |
| GET | `/reservations/:id` | user | yours, or anyone's for admins |
| POST | `/reservations/:id/cancel` | user | cancel a booking or release a hold (upcoming showtimes only) |

## Admin

| Method | Path | Access | Notes |
|---|---|---|---|
| GET | `/users?search=&role=&page=&pageSize=` | admin | list users |
| PATCH | `/users/:id/role` | admin | `{ role: "ADMIN" }` or `"USER"` |
| GET | `/admin/reservations?status=&showtimeId=&movieId=&cinemaId=&userId=&from=&to=&page=` | admin | all reservations |
| GET | `/admin/reports/showtimes?from=&to=&movieId=&cinemaId=` | admin | capacity, occupancy and revenue per showtime |
| GET | `/admin/reports/summary?from=&to=&cinemaId=` | admin | totals, by movie, by cinema and by day |

`from` and `to` are inclusive dates (`YYYY-MM-DD`), read in the cinema's timezone when `cinemaId` is given and in UTC otherwise. Reports default to the last 30 days through the next 30.
