-- Seat holds, part 2: a reservation starts as a PENDING hold that expires unless confirmed.

ALTER TABLE "reservations" ADD COLUMN     "confirmed_at" TIMESTAMPTZ,
ADD COLUMN     "expires_at" TIMESTAMPTZ,
ALTER COLUMN "status" SET DEFAULT 'PENDING';

-- Existing bookings were confirmed when they were made.
UPDATE "reservations" SET "confirmed_at" = "created_at" WHERE "status" IN ('ACTIVE', 'CANCELLED');

-- Every hold must have an expiry.
ALTER TABLE "reservations" ADD CONSTRAINT "reservations_pending_has_expiry"
  CHECK ("status" <> 'PENDING' OR "expires_at" IS NOT NULL);

-- Lets the expiry sweeper find due holds quickly.
CREATE INDEX "reservations_status_expires_at_idx" ON "reservations"("status", "expires_at");
