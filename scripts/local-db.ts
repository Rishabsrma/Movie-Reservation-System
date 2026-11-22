/**
 * Starts a local PostgreSQL server for development, with no install needed.
 * Data is kept in ./.pgdata between runs. Press Ctrl+C to stop.
 *
 * Settings come from DATABASE_URL in .env (user, password, port, database name).
 * If you already have PostgreSQL installed (or use Neon/Supabase), you don't need this.
 */
import "dotenv/config";
import { existsSync } from "node:fs";
import path from "node:path";
import EmbeddedPostgres from "embedded-postgres";

const url = new URL(process.env.DATABASE_URL ?? "postgresql://postgres:postgres@localhost:5433/movie_reservation");
const dataDir = path.resolve(process.env.PGDATA_DIR ?? ".pgdata");
const database = url.pathname.slice(1);

const pg = new EmbeddedPostgres({
  databaseDir: dataDir,
  user: decodeURIComponent(url.username),
  password: decodeURIComponent(url.password),
  port: Number(url.port || 5432),
  persistent: true,
  onLog: () => {},
});

if (!existsSync(path.join(dataDir, "PG_VERSION"))) {
  console.log(`Initialising new database cluster in ${dataDir} ...`);
  await pg.initialise();
}
await pg.start();
try {
  await pg.createDatabase(database);
  console.log(`Created database "${database}"`);
} catch {
  // already exists
}
console.log(`PostgreSQL running on port ${url.port} (database "${database}"). Ctrl+C to stop.`);

let stopping = false;
const shutdown = async () => {
  if (stopping) return;
  stopping = true;
  console.log("\nStopping PostgreSQL...");
  await pg.stop();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
setInterval(() => {}, 1 << 30);
