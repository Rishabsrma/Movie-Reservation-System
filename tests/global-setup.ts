import { execSync } from "node:child_process";
import pg from "pg";

/**
 * Creates a brand-new database for this test run, applies migrations to it, and drops it
 * afterwards. Only the database created here is ever dropped.
 */
export default async function setup() {
  const url = new URL(process.env.VITEST_RUN_DATABASE_URL!);
  const dbName = url.pathname.slice(1);
  if (!/^[A-Za-z0-9_]+_test_\d+$/.test(dbName)) throw new Error(`Refusing to use unexpected test database name: ${dbName}`);

  const adminUrl = new URL(url);
  adminUrl.pathname = "/postgres";
  const admin = async (sql: string) => {
    const client = new pg.Client({ connectionString: adminUrl.toString() });
    await client.connect();
    try {
      await client.query(sql);
    } finally {
      await client.end();
    }
  };

  await admin(`CREATE DATABASE "${dbName}"`);
  execSync("npx prisma migrate deploy", { stdio: "ignore", env: { ...process.env, DATABASE_URL: url.toString() } });

  return async () => {
    await admin(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
  };
}
