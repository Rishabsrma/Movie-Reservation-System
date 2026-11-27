import express from "express";
import { errorHandler, notFoundHandler } from "./middleware/error.js";
import { adminRouter } from "./routes/admin.js";
import { authRouter } from "./routes/auth.js";
import { genresRouter } from "./routes/genres.js";
import { hallsRouter } from "./routes/halls.js";
import { moviesRouter } from "./routes/movies.js";
import { reservationsRouter } from "./routes/reservations.js";
import { showtimesRouter } from "./routes/showtimes.js";
import { usersRouter } from "./routes/users.js";

export function createApp() {
  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "100kb" }));

  app.get("/health", (_req, res) => {
    res.json({ status: "ok" });
  });

  app.use("/api/auth", authRouter);
  app.use("/api/users", usersRouter);
  app.use("/api/genres", genresRouter);
  app.use("/api/movies", moviesRouter);
  app.use("/api/halls", hallsRouter);
  app.use("/api/showtimes", showtimesRouter);
  app.use("/api/reservations", reservationsRouter);
  app.use("/api/admin", adminRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
