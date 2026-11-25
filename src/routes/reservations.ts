import { Router } from "express";
import { z } from "zod";
import { IdParam, parse } from "../lib/validate.js";
import { currentUserId, requireAuth } from "../middleware/auth.js";
import {
  MAX_SEATS_PER_RESERVATION,
  cancelReservation,
  createReservation,
  getReservation,
  listUserReservations,
} from "../services/reservations.js";

export const reservationsRouter = Router();
reservationsRouter.use(requireAuth);

const ReservationBody = z.object({
  showtimeId: z.number().int().positive(),
  seatIds: z.array(z.number().int().positive()).min(1).max(MAX_SEATS_PER_RESERVATION),
});

/** POST /api/reservations { showtimeId, seatIds: [..] } */
reservationsRouter.post("/", async (req, res) => {
  const body = parse(ReservationBody, req.body);
  const reservation = await createReservation(currentUserId(req), body.showtimeId, body.seatIds);
  res.status(201).json(reservation);
});

/** GET /api/reservations/me?scope=upcoming|past|all: the logged-in user's reservations */
reservationsRouter.get("/me", async (req, res) => {
  const { scope } = parse(z.object({ scope: z.enum(["upcoming", "past", "all"]).default("all") }), req.query);
  res.json(await listUserReservations(currentUserId(req), scope));
});

/** GET /api/reservations/:id (owner or admin) */
reservationsRouter.get("/:id", async (req, res) => {
  const { id } = parse(IdParam, req.params);
  res.json(await getReservation(id, req.user!));
});

/** POST /api/reservations/:id/cancel (owner or admin; upcoming showtimes only) */
reservationsRouter.post("/:id/cancel", async (req, res) => {
  const { id } = parse(IdParam, req.params);
  res.json(await cancelReservation(id, req.user!));
});
