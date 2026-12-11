import { Router } from "express";
import { z } from "zod";
import { apiDoc } from "../lib/openapi.js";
import { IdParam, parse } from "../lib/validate.js";
import { currentUserId, requireAuth } from "../middleware/auth.js";
import {
  MAX_SEATS_PER_RESERVATION,
  cancelReservation,
  confirmReservation,
  createHold,
  getReservation,
  listUserReservations,
} from "../services/reservations.js";

export const reservationsRouter = Router();
reservationsRouter.use(requireAuth);

const ReservationBody = z.object({
  showtimeId: z.number().int().positive(),
  seatIds: z.array(z.number().int().positive()).min(1).max(MAX_SEATS_PER_RESERVATION),
});

const MyReservationsQuery = z.object({ scope: z.enum(["upcoming", "past", "all"]).default("all") });

apiDoc({
  method: "post", path: "/api/reservations", tag: "Reservations", access: "user",
  summary: "Hold seats",
  description: "Step 1 of booking. Holds the seats (status PENDING) until expiresAt; confirm them before then. Holding again for the same showtime replaces your previous hold there.",
  body: ReservationBody,
  responses: { 201: "The hold (status PENDING, with expiresAt and totalPrice)" },
  errors: [404, 409],
});
/**
 * POST /api/reservations { showtimeId, seatIds: [..] }
 * Holds the seats (status PENDING) until expiresAt. Confirm them with POST /:id/confirm.
 */
reservationsRouter.post("/", async (req, res) => {
  const body = parse(ReservationBody, req.body);
  const hold = await createHold(currentUserId(req), body.showtimeId, body.seatIds);
  res.status(201).json(hold);
});

apiDoc({
  method: "post", path: "/api/reservations/:id/confirm", tag: "Reservations", access: "user",
  summary: "Confirm a hold (check out)",
  description: "Step 2 of booking: turns your hold into an ACTIVE booking. 409 if the hold expired or was released.",
  responses: { 200: "The booking (status ACTIVE)" },
  errors: [409],
});
/** POST /api/reservations/:id/confirm (the holder only): checkout, turns the hold into a booking */
reservationsRouter.post("/:id/confirm", async (req, res) => {
  const { id } = parse(IdParam, req.params);
  res.json(await confirmReservation(id, req.user!));
});

apiDoc({
  method: "get", path: "/api/reservations/me", tag: "Reservations", access: "user",
  summary: "My bookings and current holds",
  query: MyReservationsQuery,
  responses: { 200: "Reservations, by showtime" },
});
/** GET /api/reservations/me?scope=upcoming|past|all: the logged-in user's reservations */
reservationsRouter.get("/me", async (req, res) => {
  const { scope } = parse(MyReservationsQuery, req.query);
  res.json(await listUserReservations(currentUserId(req), scope));
});

apiDoc({
  method: "get", path: "/api/reservations/:id", tag: "Reservations", access: "user",
  summary: "One reservation",
  description: "Your own, or anyone's for admins.",
  responses: { 200: "The reservation with its seats and showtime" },
});
/** GET /api/reservations/:id (owner or admin) */
reservationsRouter.get("/:id", async (req, res) => {
  const { id } = parse(IdParam, req.params);
  res.json(await getReservation(id, req.user!));
});

apiDoc({
  method: "post", path: "/api/reservations/:id/cancel", tag: "Reservations", access: "user",
  summary: "Cancel a booking or release a hold",
  description: "Upcoming showtimes only. Your own, or anyone's for admins.",
  responses: { 200: "The cancelled reservation" },
  errors: [409],
});
/** POST /api/reservations/:id/cancel (owner or admin; upcoming showtimes only). Also releases a hold. */
reservationsRouter.post("/:id/cancel", async (req, res) => {
  const { id } = parse(IdParam, req.params);
  res.json(await cancelReservation(id, req.user!));
});
