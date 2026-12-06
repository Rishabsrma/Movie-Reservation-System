-- Seat types (VIP, accessible, couple) with per-cinema surcharges, plus default ticket prices
-- per cinema (matinee / evening / weekend) and the cinema's currency.

-- CreateEnum
CREATE TYPE "SeatType" AS ENUM ('STANDARD', 'VIP', 'ACCESSIBLE', 'COUPLE');

-- AlterTable
ALTER TABLE "cinemas" ADD COLUMN     "currency" TEXT NOT NULL DEFAULT 'USD',
ADD COLUMN     "evening_price" DECIMAL(10,2) NOT NULL DEFAULT 12,
ADD COLUMN     "evening_starts_at" INTEGER NOT NULL DEFAULT 1020,
ADD COLUMN     "matinee_price" DECIMAL(10,2) NOT NULL DEFAULT 9,
ADD COLUMN     "weekend_surcharge" DECIMAL(10,2) NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "seats" ADD COLUMN     "type" "SeatType" NOT NULL DEFAULT 'STANDARD';

-- CreateTable
CREATE TABLE "seat_type_prices" (
    "cinema_id" INTEGER NOT NULL,
    "seat_type" "SeatType" NOT NULL,
    "surcharge" DECIMAL(10,2) NOT NULL,

    CONSTRAINT "seat_type_prices_pkey" PRIMARY KEY ("cinema_id","seat_type")
);

-- AddForeignKey
ALTER TABLE "seat_type_prices" ADD CONSTRAINT "seat_type_prices_cinema_id_fkey" FOREIGN KEY ("cinema_id") REFERENCES "cinemas"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Sanity checks
ALTER TABLE "cinemas" ADD CONSTRAINT "cinemas_currency_code" CHECK ("currency" ~ '^[A-Z]{3}$');
ALTER TABLE "cinemas" ADD CONSTRAINT "cinemas_prices_non_negative" CHECK ("matinee_price" >= 0 AND "evening_price" >= 0);
ALTER TABLE "cinemas" ADD CONSTRAINT "cinemas_evening_starts_in_day" CHECK ("evening_starts_at" BETWEEN 0 AND 1439);
