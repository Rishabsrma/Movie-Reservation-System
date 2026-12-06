import type { SeatType } from "../generated/prisma/client.js";
import { badRequest } from "./http-error.js";

const ROW_LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
export const MAX_ROWS = ROW_LETTERS.length;

export interface SeatLayout {
  /** Whole rows of VIP seats, e.g. ["E", "F"] */
  vipRows?: string[];
  /** Whole rows of couple (double) seats, e.g. ["H"] */
  coupleRows?: string[];
  /** Individual wheelchair spaces, e.g. ["A1", "A2"] */
  accessibleSeats?: string[];
}

/** Generates seats A1..A{n}, B1..B{n}, ... for a rectangular hall, with seat types from the layout. */
export function generateSeats(rows: number, seatsPerRow: number, layout: SeatLayout = {}) {
  const rowNames = ROW_LETTERS.slice(0, rows);
  const checkRows = (list: string[] = []) => {
    const bad = list.filter((r) => !rowNames.includes(r));
    if (bad.length) throw badRequest(`Unknown rows: ${bad.join(", ")} (this hall has rows A-${rowNames.at(-1)})`);
  };
  checkRows(layout.vipRows);
  checkRows(layout.coupleRows);

  const seats: { row: string; number: number; type: SeatType }[] = [];
  for (const row of rowNames) {
    for (let number = 1; number <= seatsPerRow; number++) {
      const type: SeatType = layout.coupleRows?.includes(row) ? "COUPLE" : layout.vipRows?.includes(row) ? "VIP" : "STANDARD";
      seats.push({ row, number, type });
    }
  }

  const byLabel = new Map(seats.map((s) => [`${s.row}${s.number}`, s]));
  const missing = (layout.accessibleSeats ?? []).filter((label) => !byLabel.has(label));
  if (missing.length) throw badRequest(`Unknown seats: ${missing.join(", ")}`);
  for (const label of layout.accessibleSeats ?? []) byLabel.get(label)!.type = "ACCESSIBLE";

  return seats;
}

/** "B12" -> { row: "B", number: 12 } (null if it isn't a seat label) */
export function parseSeatLabel(label: string): { row: string; number: number } | null {
  const m = /^([A-Z])(\d{1,2})$/.exec(label);
  return m ? { row: m[1]!, number: Number(m[2]) } : null;
}
