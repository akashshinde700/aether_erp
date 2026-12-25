/**
 * Consumption entry of the issue-slip page (module C5), kept free of React so it can be unit-tested.
 *
 * Every box needs a number from 0 to the line's open quantity. An emptied box is invalid, never "all
 * of it" (the API's default for a line left out of {qty}), since consuming writes the bay stock off
 * and cannot be undone. What is not consumed goes back to the issuing store.
 */
export type ConsumeLine = { id: number; label: string; open: number; uom?: string | null };
export type ParsedConsumeLine = ConsumeLine & {
  /** The quantity sent for the line (0 while the box is invalid). */
  n: number;
  bad: boolean;
  /** Open quantity that goes back to the store. */
  back: number;
};

const EPS = 0.0005;
const r3 = (n: number) => Math.round(n * 1000) / 1000;

export function parseConsumeLines(lines: ConsumeLine[], qty: Record<number, string | undefined>): ParsedConsumeLine[] {
  return lines.map((l) => {
    const raw = (qty[l.id] ?? "").trim();
    const n = raw === "" ? Number.NaN : Number(raw);
    const bad = !Number.isFinite(n) || n < 0 || n > l.open + EPS;
    return { ...l, n: !bad ? r3(n) : 0, bad, back: bad ? 0 : Math.max(0, r3(l.open - n)) };
  });
}
