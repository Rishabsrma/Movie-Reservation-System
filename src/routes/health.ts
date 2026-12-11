import { Router } from "express";
import { cacheDriver, config } from "../config.js";
import { prisma } from "../db.js";
import { apiDoc } from "../lib/openapi.js";
import { getRedis } from "../lib/redis.js";

/**
 * Health checks for Docker / Kubernetes / load balancers.
 *
 *   /health/live   the process is up and serving HTTP (never touches the database). A failing
 *                  liveness check means "restart me".
 *   /health/ready  the app can do its job: PostgreSQL answers (required, 503 if not) and Redis
 *                  answers (optional: if it's down we still serve, so the result is "degraded" with 200).
 *   /health        same as /health/ready.
 */
export const healthRouter = Router();

type CheckStatus = "ok" | "unreachable" | "timeout";
interface Check {
  status: CheckStatus | "disabled";
  latencyMs?: number;
}

const CHECK_TIMEOUT_MS = 2_000;

/** Runs one check with a timeout, so a hung connection can't hang the health endpoint too. */
async function timed(check: () => Promise<unknown>): Promise<Check> {
  const started = performance.now();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<CheckStatus>((resolve) => {
    timer = setTimeout(() => resolve("timeout"), CHECK_TIMEOUT_MS);
  });
  const result = check().then(
    (): CheckStatus => "ok",
    (): CheckStatus => "unreachable",
  );
  const status = await Promise.race([result, timeout]);
  clearTimeout(timer);
  return status === "ok" ? { status, latencyMs: Math.round(performance.now() - started) } : { status };
}

apiDoc({
  method: "get", path: "/health/live", tag: "System", access: "public",
  summary: "Liveness check",
  description: "200 whenever the process is serving HTTP. Doesn't check dependencies.",
  responses: { 200: "{ status: \"ok\", uptimeSeconds }" },
});
healthRouter.get("/live", (_req, res) => {
  res.json({ status: "ok", uptimeSeconds: Math.round(process.uptime()) });
});

apiDoc({
  method: "get", path: "/health/ready", tag: "System", access: "public",
  summary: "Readiness check",
  description:
    "Checks PostgreSQL (required) and Redis (optional), each with a 2 second timeout. status is ok, degraded (Redis is configured but down: still serving, with fallbacks) or error (database down, 503).",
  responses: { 200: "{ status, uptimeSeconds, database: { status, latencyMs }, redis: { status, latencyMs }, cache }" },
  errors: [503],
});
apiDoc({
  method: "get", path: "/health", tag: "System", access: "public",
  summary: "Readiness check (alias of /health/ready)",
  responses: { 200: "Same as /health/ready" },
  errors: [503],
});
healthRouter.get(["/", "/ready"], async (_req, res) => {
  const redis = getRedis();
  const [database, redisCheck] = await Promise.all([
    timed(() => prisma.$queryRaw`SELECT 1`),
    redis ? timed(() => redis.ping()) : Promise.resolve<Check>({ status: "disabled" }),
  ]);

  const status = database.status !== "ok" ? "error" : config.REDIS_URL && redisCheck.status !== "ok" ? "degraded" : "ok";
  res
    .status(status === "error" ? 503 : 200)
    .set("Cache-Control", "no-store")
    .json({ status, uptimeSeconds: Math.round(process.uptime()), database, redis: redisCheck, cache: cacheDriver });
});
