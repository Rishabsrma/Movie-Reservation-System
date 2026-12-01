-- Multiple cinemas: every hall now belongs to a cinema, and hall names only have to be
-- unique within their cinema.

-- CreateTable
CREATE TABLE "cinemas" (
    "id" SERIAL NOT NULL,
    "name" TEXT NOT NULL,
    "city" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "timezone" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cinemas_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "cinemas_name_key" ON "cinemas"("name");
CREATE INDEX "cinemas_city_idx" ON "cinemas"("city");

-- Existing halls need a cinema: put them in a default one (only created if there are halls).
-- Rename / edit it afterwards with PATCH /api/cinemas/:id.
ALTER TABLE "halls" ADD COLUMN "cinema_id" INTEGER;

INSERT INTO "cinemas" ("name", "city", "address", "timezone")
SELECT 'Main Cinema', 'Unknown', 'Unknown', 'UTC'
WHERE EXISTS (SELECT 1 FROM "halls");

UPDATE "halls" SET "cinema_id" = (SELECT "id" FROM "cinemas" WHERE "name" = 'Main Cinema');

ALTER TABLE "halls" ALTER COLUMN "cinema_id" SET NOT NULL;

-- Hall names: unique per cinema instead of globally
DROP INDEX "halls_name_key";
CREATE UNIQUE INDEX "halls_cinema_id_name_key" ON "halls"("cinema_id", "name");

-- AddForeignKey
ALTER TABLE "halls" ADD CONSTRAINT "halls_cinema_id_fkey" FOREIGN KEY ("cinema_id") REFERENCES "cinemas"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
