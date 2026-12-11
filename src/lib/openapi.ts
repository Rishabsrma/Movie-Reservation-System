import { z } from "zod";
import {
  createDocument,
  type ZodOpenApiOperationObject,
  type ZodOpenApiPathsObject,
  type ZodOpenApiResponseObject,
} from "zod-openapi";

/**
 * OpenAPI docs built from the same Zod schemas the routes validate with, so the docs can't
 * drift from the validation rules. Each route calls apiDoc() right next to its handler;
 * tests/openapi.test.ts fails if a route is added without docs (or docs without a route).
 */

type Method = "get" | "post" | "patch" | "delete";
/** public: no login. user: any logged-in user. admin: admins only. */
type Access = "public" | "user" | "admin";

export interface ApiOperation {
  method: Method;
  /** Full Express-style path, e.g. "/api/showtimes/:id/seats". */
  path: string;
  tag: string;
  summary: string;
  description?: string;
  access: Access;
  query?: z.ZodObject;
  body?: z.ZodType;
  /** Success responses: status → description. */
  responses: Record<number, string>;
  /** Error statuses this route can return, beyond the ones added automatically. */
  errors?: number[];
  /** Responds with a Server-Sent Events stream instead of JSON. */
  eventStream?: boolean;
}

const operations: ApiOperation[] = [];

export function apiDoc(op: ApiOperation): void {
  operations.push(op);
}

/** "GET /api/showtimes/:id" for every documented route (used by the drift test). */
export const documentedRoutes = () => operations.map((op) => `${op.method.toUpperCase()} ${op.path}`);

const ErrorBody = z
  .object({
    error: z.string(),
    details: z.unknown().optional().meta({ description: "Field errors for 400 responses, conflicting seats for 409s, ..." }),
  })
  .meta({ id: "Error" });

const ERROR_DESCRIPTIONS: Record<number, string> = {
  400: "Invalid input (see `details`)",
  401: "Missing, invalid or expired access token",
  403: "Admins only",
  404: "Not found",
  409: "Conflicts with the current state",
  429: "Too many requests; retry after the time in the `RateLimit` header",
  503: "Not ready",
};

function toOperation(op: ApiOperation): ZodOpenApiOperationObject {
  const pathParams = [...op.path.matchAll(/:(\w+)/g)].map((m) => m[1]!);
  const errors = new Set(op.errors);
  if (op.query || op.body || pathParams.length) errors.add(400);
  if (op.access !== "public") errors.add(401);
  if (op.access === "admin") errors.add(403);
  if (pathParams.length) errors.add(404);
  if (op.path.startsWith("/api/")) errors.add(429);

  const responses: Record<string, ZodOpenApiResponseObject> = {};
  for (const [status, description] of Object.entries(op.responses)) {
    responses[status] = op.eventStream ? { description, content: { "text/event-stream": { schema: z.string() } } } : { description };
  }
  for (const status of [...errors].sort()) {
    responses[status] = { description: ERROR_DESCRIPTIONS[status] ?? "Error", content: { "application/json": { schema: ErrorBody } } };
  }

  return {
    tags: [op.tag],
    summary: op.summary,
    description: [op.access === "admin" ? "**Admin only.**" : undefined, op.description].filter(Boolean).join(" ") || undefined,
    security: op.access === "public" ? [] : [{ bearerAuth: [] }],
    requestParams: {
      ...(pathParams.length && {
        path: z.object(Object.fromEntries(pathParams.map((p) => [p, z.coerce.number().int().positive()]))),
      }),
      ...(op.query && { query: op.query }),
    },
    requestBody: op.body
      ? { required: !op.body.safeParse(undefined).success, content: { "application/json": { schema: op.body } } }
      : undefined,
    responses,
  };
}

let cached: ReturnType<typeof createDocument> | undefined;

/** The OpenAPI 3.1 document (built once, after every route module has registered its docs). */
export function openApiDocument() {
  if (cached) return cached;
  const paths: ZodOpenApiPathsObject = {};
  for (const op of operations) {
    const path = op.path.replace(/:(\w+)/g, "{$1}");
    paths[path] = { ...paths[path], [op.method]: toOperation(op) };
  }
  cached = createDocument({
    openapi: "3.1.0",
    info: {
      title: "Movie Reservation API",
      version: "1.0.0",
      description: [
        "Browse movies and showtimes at several cinemas, hold seats and check out, and run admin reports.",
        "",
        "**Authentication:** log in with `POST /api/auth/login`, then click **Authorize** and paste the `accessToken`.",
        "Access tokens last 15 minutes; get a new one with `POST /api/auth/refresh`.",
      ].join("\n"),
    },
    tags: [
      { name: "Auth" },
      { name: "Cinemas" },
      { name: "Movies" },
      { name: "Genres" },
      { name: "Halls" },
      { name: "Showtimes" },
      { name: "Reservations", description: "Booking is two steps: hold seats, then confirm (check out)." },
      { name: "Users" },
      { name: "Admin", description: "Reservations overview and reports." },
      { name: "System" },
    ],
    components: { securitySchemes: { bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT" } } },
    security: [{ bearerAuth: [] }],
    paths,
  });
  return cached;
}
