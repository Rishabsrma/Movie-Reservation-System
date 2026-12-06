-- Seat holds, part 1: new reservation statuses.
-- (Kept in its own migration: Postgres can't use a new enum value in the transaction that adds it.)
ALTER TYPE "ReservationStatus" ADD VALUE 'PENDING' BEFORE 'ACTIVE';
ALTER TYPE "ReservationStatus" ADD VALUE 'EXPIRED';
