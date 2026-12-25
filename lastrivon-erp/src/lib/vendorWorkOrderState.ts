/**
 * Vendor work order quantities the screens decide on (pure and client-safe: no Prisma, no server imports).
 *
 * A line can still be issued to the supplier while ordered − sent is above the 3-decimal tolerance.
 * A REWORK order created from a vendor rejection is born fully sent (qtySent = qtyOrdered, no stock
 * issued) and comes back through the supplier's delivery and a GRN, so it has nothing left to issue —
 * the server answers 422 "Issue exceeds remaining quantity 0" to any issue on it.
 */

/** Quantities below this are rounding noise (quantities are kept to 3 decimals). */
export const VWO_QTY_EPS = 0.0005;

export type IssuableLine = { qtyOrdered: number; qtySent: number };

/** Some line still has quantity to issue to the supplier (ordered − sent above VWO_QTY_EPS). */
export function hasQtyLeftToIssue(lines: readonly IssuableLine[]): boolean {
  return lines.some((line) => Number(line.qtyOrdered) - Number(line.qtySent) > VWO_QTY_EPS);
}
