const ROW_LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
export const MAX_ROWS = ROW_LETTERS.length;

/** Generates seats A1..A{n}, B1..B{n}, ... for a rectangular hall layout. */
export function generateSeats(rows: number, seatsPerRow: number) {
  const seats: { row: string; number: number }[] = [];
  for (let r = 0; r < rows; r++) {
    for (let n = 1; n <= seatsPerRow; n++) seats.push({ row: ROW_LETTERS[r]!, number: n });
  }
  return seats;
}
