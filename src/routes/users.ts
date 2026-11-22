import { Router } from "express";
import { z } from "zod";
import { prisma, Prisma } from "../db.js";
import { badRequest, notFound } from "../lib/http-error.js";
import { IdParam, Pagination, parse } from "../lib/validate.js";
import { currentUserId, requireAdmin, requireAuth } from "../middleware/auth.js";

/** User management, admin only. */
export const usersRouter = Router();
usersRouter.use(requireAuth, requireAdmin);

const userSelect = { id: true, email: true, name: true, role: true, createdAt: true } satisfies Prisma.UserSelect;

/** GET /api/users?search=&role=&page=&pageSize= */
usersRouter.get("/", async (req, res) => {
  const q = parse(
    Pagination.extend({
      search: z.string().trim().optional(),
      role: z.enum(["USER", "ADMIN"]).optional(),
    }),
    req.query,
  );

  const where: Prisma.UserWhereInput = {
    role: q.role,
    OR: q.search
      ? [
          { email: { contains: q.search, mode: "insensitive" } },
          { name: { contains: q.search, mode: "insensitive" } },
        ]
      : undefined,
  };

  const [items, total] = await Promise.all([
    prisma.user.findMany({
      where,
      select: userSelect,
      orderBy: { id: "asc" },
      skip: (q.page - 1) * q.pageSize,
      take: q.pageSize,
    }),
    prisma.user.count({ where }),
  ]);
  res.json({ items, total, page: q.page, pageSize: q.pageSize });
});

/** PATCH /api/users/:id/role { role: "ADMIN" | "USER" }: promote or demote a user. */
usersRouter.patch("/:id/role", async (req, res) => {
  const { id } = parse(IdParam, req.params);
  const { role } = parse(z.object({ role: z.enum(["USER", "ADMIN"]) }), req.body);

  // An admin can't demote themselves, so there is always at least one admin left.
  if (id === currentUserId(req) && role !== "ADMIN") throw badRequest("You cannot remove your own admin role");

  const user = await prisma.user.findUnique({ where: { id } });
  if (!user) throw notFound("User");

  const updated = await prisma.user.update({ where: { id }, data: { role }, select: userSelect });
  res.json(updated);
});
