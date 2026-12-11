import { readFileSync, readdirSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { prisma } from "../src/db.js";
import { documentedRoutes } from "../src/lib/openapi.js";
import { api } from "./helpers.js";

afterAll(() => prisma.$disconnect());

/**
 * Every route defined in src/routes, as "METHOD /full/path", read from the source:
 * app.use("/api/x", xRouter) gives each router's prefix, xRouter.get("/path", ...) its routes.
 */
function definedRoutes(): string[] {
  const app = readFileSync("src/app.ts", "utf8");
  const prefixes = new Map([...app.matchAll(/app\.use\("([^"]+)", (\w+Router)\)/g)].map((m) => [m[2]!, m[1]!]));

  const routes: string[] = [];
  for (const file of readdirSync("src/routes")) {
    const src = readFileSync(`src/routes/${file}`, "utf8");
    for (const [, router, method, paths] of src.matchAll(/(\w+Router)\.(get|post|patch|delete)\((\[[^\]]*\]|"[^"]*")/g)) {
      const prefix = prefixes.get(router!);
      if (!prefix) throw new Error(`${router} in ${file} is not mounted in app.ts`);
      for (const [, path] of paths!.matchAll(/"([^"]*)"/g)) {
        routes.push(`${method!.toUpperCase()} ${prefix}${path === "/" ? "" : path}`);
      }
    }
  }
  return routes;
}

describe("OpenAPI docs", () => {
  it("documents every route, and only routes that exist", () => {
    const defined = definedRoutes();
    expect(defined.length).toBeGreaterThan(40);
    expect([...documentedRoutes()].sort()).toEqual([...defined].sort());
  });

  it("serves the OpenAPI document", async () => {
    const res = await api().get("/openapi.json").expect(200);
    expect(res.body.openapi).toBe("3.1.0");
    expect(Object.keys(res.body.paths)).toContain("/api/showtimes/{id}/seats");

    // Request schemas come straight from the Zod validators.
    const hold = res.body.paths["/api/reservations"].post;
    expect(hold.requestBody.content["application/json"].schema).toMatchObject({
      required: ["showtimeId", "seatIds"],
      properties: { seatIds: { type: "array", minItems: 1, maxItems: 10 } },
    });
    expect(hold.security).toEqual([{ bearerAuth: [] }]);
    expect(Object.keys(hold.responses)).toEqual(expect.arrayContaining(["201", "400", "401", "409", "429"]));

    // Public routes need no token; admin routes say so.
    expect(res.body.paths["/api/movies"].get.security).toEqual([]);
    const createMovie = res.body.paths["/api/movies"].post;
    expect(createMovie.description).toMatch(/Admin only/);
    expect(createMovie.responses["403"]).toBeDefined();

    // Login comes with the seeded demo user filled in, ready for "Try it out".
    expect(res.body.paths["/api/auth/login"].post.requestBody.content["application/json"].schema.example).toEqual({
      email: "user@cinema.local",
      password: "User@12345",
    });
  });

  it("serves Swagger UI with a CSP that only allows same-origin resources", async () => {
    const res = await api().get("/docs/").expect(200);
    expect(res.headers["content-type"]).toMatch(/text\/html/);
    expect(res.text).toContain("swagger-ui");
    const csp = res.headers["content-security-policy"];
    expect(csp).toContain("default-src 'self'");
    expect(csp).not.toMatch(/script-src[^;]*unsafe-inline/);

    // The JSON API keeps its strict policy.
    expect((await api().get("/api/genres")).headers["content-security-policy"]).toContain("default-src 'none'");
  });
});
