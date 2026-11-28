import { pino } from "pino";
import { config } from "../config.js";

/**
 * Structured JSON logs (one line per event), pretty-printed in development.
 * Secrets are redacted so tokens and passwords never end up in log files.
 */
export const logger = pino({
  level: config.LOG_LEVEL ?? (config.NODE_ENV === "test" ? "silent" : "info"),
  redact: {
    paths: [
      "req.headers.authorization",
      "req.headers.cookie",
      'res.headers["set-cookie"]',
      "*.password",
      "*.currentPassword",
      "*.newPassword",
      "*.refreshToken",
      "*.passwordHash",
    ],
    censor: "[redacted]",
  },
  transport:
    config.NODE_ENV === "development"
      ? { target: "pino-pretty", options: { colorize: true, translateTime: "HH:MM:ss", ignore: "pid,hostname" } }
      : undefined,
});
