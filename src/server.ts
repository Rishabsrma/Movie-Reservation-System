import { createApp } from "./app.js";
import { cacheDriver, config } from "./config.js";
import { prisma } from "./db.js";
import { logger } from "./lib/logger.js";
import { closeRedis } from "./lib/redis.js";
import { purgeExpiredTokens } from "./services/sessions.js";

const app = createApp();

const server = app.listen(config.PORT, () => {
  logger.info(`Movie Reservation API listening on http://localhost:${config.PORT} (${config.NODE_ENV}, cache: ${cacheDriver})`);
});

// Slow clients can't hold connections open forever.
server.headersTimeout = 20_000;
server.requestTimeout = 30_000;

// Housekeeping: remove long-expired refresh tokens every 6 hours.
const purgeTimer = setInterval(
  () => {
    purgeExpiredTokens()
      .then((n) => n && logger.info(`Purged ${n} expired refresh tokens`))
      .catch((err) => logger.error({ err }, "Failed to purge refresh tokens"));
  },
  6 * 60 * 60 * 1000,
);
purgeTimer.unref();

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info(`${signal} received, shutting down...`);
  // Stop accepting new connections, let in-flight requests finish, then close the DB pool and Redis.
  const forceExit = setTimeout(() => process.exit(1), 10_000);
  forceExit.unref();
  server.close(async () => {
    await Promise.all([prisma.$disconnect(), closeRedis()]);
    process.exit(0);
  });
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("unhandledRejection", (reason) => logger.error({ err: reason }, "Unhandled promise rejection"));
