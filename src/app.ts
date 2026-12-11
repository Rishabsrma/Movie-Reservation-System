import { randomUUID } from "node:crypto";
import cookieParser from "cookie-parser";
import cors from "cors";
import express from "express";
import helmet from "helmet";
import { pinoHttp } from "pino-http";
import swaggerUi from "swagger-ui-express";
import { config } from "./config.js";
import { logger } from "./lib/logger.js";
import { openApiDocument } from "./lib/openapi.js";
import { errorHandler, notFoundHandler } from "./middleware/error.js";
import { apiLimiter } from "./middleware/rate-limit.js";
import { adminRouter } from "./routes/admin.js";
import { authRouter } from "./routes/auth.js";
import { cinemasRouter } from "./routes/cinemas.js";
import { genresRouter } from "./routes/genres.js";
import { hallsRouter } from "./routes/halls.js";
import { healthRouter } from "./routes/health.js";
import { moviesRouter } from "./routes/movies.js";
import { reservationsRouter } from "./routes/reservations.js";
import { showtimesRouter } from "./routes/showtimes.js";
import { usersRouter } from "./routes/users.js";

export function createApp() {
  const app = express();

  // Behind Docker/nginx/a load balancer, read the real client IP from X-Forwarded-For
  // (needed for rate limiting). Only trust as many hops as there really are proxies.
  app.set("trust proxy", config.TRUST_PROXY);
  app.disable("x-powered-by");

  // Structured request logs with a request id (also echoed back as X-Request-Id).
  app.use(
    pinoHttp({
      logger,
      genReqId: (req, res) => {
        const incoming = req.headers["x-request-id"];
        const id = typeof incoming === "string" && /^[\w-]{1,64}$/.test(incoming) ? incoming : randomUUID();
        res.setHeader("X-Request-Id", id);
        return id;
      },
      // Skip noise: health probes and the API docs page's static files.
      autoLogging: { ignore: (req) => /^\/(health|docs)(\/|$|\?)/.test(req.url ?? "") },
      // Keep request logs to the essentials (no headers, so no tokens or cookies).
      serializers: {
        req: (req: { id: unknown; method: string; url: string; remoteAddress?: string }) => ({
          id: req.id,
          method: req.method,
          url: req.url,
          ip: req.remoteAddress,
        }),
        res: (res: { statusCode: number }) => ({ statusCode: res.statusCode }),
      },
      customLogLevel: (_req, res, err) => (err || res.statusCode >= 500 ? "error" : res.statusCode >= 400 ? "warn" : "info"),
      customSuccessMessage: (req, res) => `${req.method} ${req.url} ${res.statusCode}`,
      customErrorMessage: (req, res) => `${req.method} ${req.url} ${res.statusCode}`,
    }),
  );

  // Security headers (no-sniff, frame-ancestors, HSTS, ...). This is a JSON API, so lock CSP down fully.
  app.use(
    helmet({
      contentSecurityPolicy: { useDefaults: false, directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } },
      crossOriginResourcePolicy: { policy: "same-site" },
    }),
  );

  // Only our own frontend(s) may call the API from a browser. Credentials are allowed so the
  // httpOnly refresh-token cookie can be sent to /api/auth/refresh.
  app.use(
    cors({
      origin: (origin, cb) => cb(null, !origin || config.CORS_ORIGINS.includes(origin)),
      credentials: true,
      methods: ["GET", "POST", "PATCH", "DELETE"],
      allowedHeaders: ["Content-Type", "Authorization", "X-Request-Id"],
      exposedHeaders: ["X-Request-Id", "RateLimit", "RateLimit-Policy"],
      maxAge: 600,
    }),
  );

  app.use(express.json({ limit: "100kb" }));
  app.use(cookieParser());

  app.use("/health", healthRouter);

  // API docs: the OpenAPI document (generated from the Zod schemas the routes validate with)
  // and Swagger UI to browse and try it. Swagger UI needs its own scripts, styles and images,
  // so it gets a looser CSP than the JSON API (still same-origin only).
  if (config.API_DOCS) {
    app.get("/openapi.json", (_req, res) => {
      res.json(openApiDocument());
    });
    app.use(
      "/docs",
      helmet.contentSecurityPolicy({
        useDefaults: false,
        directives: {
          defaultSrc: ["'self'"],
          styleSrc: ["'self'", "'unsafe-inline'"],
          imgSrc: ["'self'", "data:"],
          connectSrc: ["'self'"],
          objectSrc: ["'none'"],
          frameAncestors: ["'none'"],
        },
      }),
      swaggerUi.serve,
      swaggerUi.setup(openApiDocument(), {
        customSiteTitle: "Movie Reservation API",
        swaggerOptions: { persistAuthorization: true, tryItOutEnabled: true },
      }),
    );
  }

  app.use("/api", apiLimiter);
  app.use("/api/auth", authRouter);
  app.use("/api/users", usersRouter);
  app.use("/api/genres", genresRouter);
  app.use("/api/movies", moviesRouter);
  app.use("/api/cinemas", cinemasRouter);
  app.use("/api/halls", hallsRouter);
  app.use("/api/showtimes", showtimesRouter);
  app.use("/api/reservations", reservationsRouter);
  app.use("/api/admin", adminRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
