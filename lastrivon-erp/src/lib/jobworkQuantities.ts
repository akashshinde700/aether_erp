/** Shared jobwork quantity semantics (client + server safe).
 *
 * qtyRejected is the total rejected quantity discovered. qtyReturned is the
 * subset of that rejected quantity physically returned to internal quarantine;
 * it is never available stock and must not be subtracted a second time.
 */
type QuantityValue = number | string | { toString: () => string };
export type JobworkQuantity = {
  qtySent: QuantityValue;
  qtyUsed: QuantityValue;
  qtyReceived: QuantityValue;
  qtyRejected: QuantityValue;
  qtyReturned?: QuantityValue | null;
};

const num = (value: QuantityValue | null | undefined) => {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
};
const round3 = (value: number) => Math.round((value + Number.EPSILON) * 1000) / 1000;

export function jobworkAccountedQty(line: JobworkQuantity): number {
  return round3(num(line.qtyReceived) + num(line.qtyUsed) + num(line.qtyRejected));
}

export function jobworkPendingQty(line: JobworkQuantity): number {
  return Math.max(0, round3(num(line.qtySent) - jobworkAccountedQty(line)));
}

export function isJobworkLineComplete(line: JobworkQuantity): boolean {
  return num(line.qtySent) > 0 && jobworkAccountedQty(line) >= num(line.qtySent) - 0.001;
}

export function jobworkReturnedRemaining(line: JobworkQuantity): number {
  return Math.max(0, round3(num(line.qtyRejected) - num(line.qtyReturned)));
}
