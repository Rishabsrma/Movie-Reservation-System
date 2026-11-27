import "dotenv/config";
import { defineConfig } from "vitest/config";

/**
 * Every test run gets its own throwaway database on the same server as DATABASE_URL
 * (e.g. movie_reservation_test_1764000000000). tests/global-setup.ts creates + migrates it
 * and drops it again when the run finishes, so your dev data is never touched.
 */
function testDatabaseUrl(): string {
  const base = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!base) throw new Error("DATABASE_URL (or TEST_DATABASE_URL) must be set to run tests");
  const url = new URL(base);
  url.pathname = `${url.pathname.slice(1)}_test_${Date.now()}`;
  return url.toString();
}

const DATABASE_URL = (process.env.VITEST_RUN_DATABASE_URL ??= testDatabaseUrl());

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    globalSetup: ["./tests/global-setup.ts"],
    env: {
      NODE_ENV: "test",
      DATABASE_URL,
      JWT_SECRET: "test-secret-that-is-long-enough",
      SHOWTIME_BUFFER_MINUTES: "15",
    },
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 120_000,
  },
});
