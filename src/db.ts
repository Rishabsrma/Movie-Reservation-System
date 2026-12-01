import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "./generated/prisma/client.js";
import { config } from "./config.js";

export const prisma = new PrismaClient({
  adapter: new PrismaPg({
    connectionString: config.DATABASE_URL,
    // The Prisma pg adapter sends timestamps as UTC wall-clock values without an offset, so the
    // session must be in UTC. Otherwise a server whose timezone isn't UTC (e.g. a local Postgres
    // that picked up the machine's timezone) silently shifts every stored time.
    options: "-c TimeZone=UTC",
  }),
});

export { Prisma } from "./generated/prisma/client.js";
export type { Role, ReservationStatus } from "./generated/prisma/client.js";
