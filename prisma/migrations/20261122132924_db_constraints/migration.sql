-- Constraints Prisma's schema language can't express, so they live in raw SQL.

-- 1) No two showtimes may overlap in the same hall.
--    btree_gist lets a GiST index combine "=" on hall_id with "&&" (overlaps) on a time range.
CREATE EXTENSION IF NOT EXISTS btree_gist;

ALTER TABLE "showtimes"
  ADD CONSTRAINT "showtimes_no_overlap_per_hall"
  EXCLUDE USING gist ("hall_id" WITH =, tstzrange("starts_at", "ends_at", '[)') WITH &&);

-- 2) Basic sanity checks.
ALTER TABLE "showtimes"   ADD CONSTRAINT "showtimes_ends_after_start" CHECK ("ends_at" > "starts_at");
ALTER TABLE "showtimes"   ADD CONSTRAINT "showtimes_price_non_negative" CHECK ("price" >= 0);
ALTER TABLE "movies"      ADD CONSTRAINT "movies_duration_positive" CHECK ("duration_minutes" > 0);
ALTER TABLE "seats"       ADD CONSTRAINT "seats_number_positive" CHECK ("number" > 0);
ALTER TABLE "reservations" ADD CONSTRAINT "reservations_total_non_negative" CHECK ("total_price" >= 0);
