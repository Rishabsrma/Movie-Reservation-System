import type { Redis } from "ioredis";
import { logger } from "./logger.js";
import { getRedis } from "./redis.js";

/**
 * Live seat updates, fanned out to every open seat map.
 *
 * Changes are published to Redis (channel "seat-changes") when it's available, so a seat taken
 * through one API instance shows up for viewers connected to any instance. Without Redis, or
 * while it's down, changes are delivered to viewers on this instance only, and clients catch up
 * when they reconnect (they get a fresh snapshot).
 */

export interface SeatChange {
  showtimeId: number;
  seatIds: number[];
  /** true = seats were freed (released, cancelled, expired), false = seats were taken */
  available: boolean;
}

type Listener = (change: SeatChange) => void;

const CHANNEL = "seat-changes";
const listeners = new Map<number, Set<Listener>>();
let subscriber: Redis | undefined;

function deliver(change: SeatChange) {
  for (const listener of listeners.get(change.showtimeId) ?? []) {
    try {
      listener(change);
    } catch (err) {
      logger.warn({ err }, "Live seat listener failed");
    }
  }
}

/** A second Redis connection in subscribe mode (a subscribed connection can't run other commands). */
function ensureSubscriber(): Redis | undefined {
  const redis = getRedis();
  if (!redis) return undefined;
  if (!subscriber) {
    // Unlike the main client, this one queues commands while offline so SUBSCRIBE is sent as soon
    // as it connects; ioredis re-subscribes automatically after reconnecting.
    subscriber = redis.duplicate({ enableOfflineQueue: true, commandTimeout: undefined });
    subscriber.on("error", () => {}); // connection problems are already logged by the main client
    subscriber.on("message", (_channel: string, raw: string) => {
      try {
        deliver(JSON.parse(raw) as SeatChange);
      } catch {
        // ignore malformed messages
      }
    });
    subscriber.subscribe(CHANNEL).catch(() => {});
  }
  return subscriber;
}

/** Announce seat changes (call after the database transaction has committed). */
export async function publishSeatChanges(changes: SeatChange[]): Promise<void> {
  const redis = getRedis();
  const sub = ensureSubscriber();
  for (const change of changes) {
    if (change.seatIds.length === 0) continue;
    // Through Redis only when our own subscriber is connected, so we receive our own message too.
    if (redis && sub?.status === "ready") {
      try {
        await redis.publish(CHANNEL, JSON.stringify(change));
        continue;
      } catch {
        // fall through to local delivery
      }
    }
    deliver(change);
  }
}

/** Listen for changes to one showtime. Returns an unsubscribe function. */
export function onSeatChange(showtimeId: number, listener: Listener): () => void {
  ensureSubscriber();
  const set = listeners.get(showtimeId) ?? new Set<Listener>();
  set.add(listener);
  listeners.set(showtimeId, set);
  return () => {
    set.delete(listener);
    if (set.size === 0) listeners.delete(showtimeId);
  };
}

// Open event streams, so shutdown can close them (otherwise server.close() waits for them forever).
const streams = new Set<{ end: () => void }>();
export function trackStream(stream: { end: () => void }): () => void {
  streams.add(stream);
  return () => streams.delete(stream);
}

export async function closeLive(): Promise<void> {
  for (const stream of streams) stream.end();
  streams.clear();
  if (subscriber) {
    const s = subscriber;
    subscriber = undefined;
    await s.quit().catch(() => s.disconnect());
  }
}
