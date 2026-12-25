/**
 * View rules of the production batch page (module C5), shared by the page and its client forms and
 * kept free of server imports so they can be unit-tested.
 *
 * Disposition of a decided final QC (POST /api/quality/:id/disposition, see
 * src/lib/qcGate/production.ts resolveProductionSplit):
 * - with a rework / scrap split, any rest of the rejected quantity must be accepted "as is";
 * - without a split, one disposition (rework, scrap or use as is) covers all of the rejected quantity;
 * - a reason of at least 3 characters is required.
 */

const EPS = 0.0005;
const r3 = (n: number) => Math.round(n * 1000) / 1000;

export type FinalQcRow = {
  result: string;
  status: string;
  inspectedQty: number | null;
  rejectedQty: number | null;
  reworkQty: number | null;
  scrapQty: number | null;
  rejectDisposition: string | null;
};

/** Rejected quantity of a decided QC (legacy rows without quantities: FAIL = all inspected rejected). */
export function rejectedOf(r: Pick<FinalQcRow, "result" | "inspectedQty" | "rejectedQty">): number {
  if (r.rejectedQty !== null) return r3(Math.max(0, r.rejectedQty));
  return r.result === "FAIL" ? r3(Math.max(0, r.inspectedQty ?? 0)) : 0;
}

/** A decided gate QC whose rejected quantity has no disposition yet: the page offers the form. */
export function needsDispositionInput(r: FinalQcRow): boolean {
  return r.status === "DISPOSITION_PENDING" && rejectedOf(r) > EPS
    && r.reworkQty === null && r.scrapQty === null && !r.rejectDisposition;
}

/**
 * "Raise final QC" on a completed batch: only while nothing is waiting in quality already (no open
 * inspection and no decided QC waiting for its disposition), and either output is held for QC or the
 * item needs QC and the batch has no quality check yet (gate off: a manual final inspection).
 */
export function canRaiseFinalQc(input: {
  status: string;
  canQualityWrite: boolean;
  qtyQcPending: number;
  inspectionPending: boolean;
  dispositionPending: boolean;
  qcRequired: boolean;
  qcCount: number;
}): boolean {
  if (input.status !== "COMPLETED" || !input.canQualityWrite) return false;
  if (input.inspectionPending || input.dispositionPending) return false;
  return input.qtyQcPending > EPS || (input.qcRequired && input.qcCount === 0);
}

export const DISPOSITION_CHOICES = ["USE_AS_IS", "REWORK", "SCRAP"] as const;
export type DispositionChoice = (typeof DISPOSITION_CHOICES)[number];

export type DispositionCheck =
  | { ok: true; remainder: number; body: { reworkQty: number; scrapQty: number; rejectDisposition: DispositionChoice | null; reason: string } }
  | { ok: false; remainder: number; error: string };

/** Client-side check of the disposition form; the server re-checks all of it. */
export function checkDisposition(input: {
  rejectedQty: number;
  rework: string;
  scrap: string;
  disposition: string;
  reason: string;
}): DispositionCheck {
  const rejected = r3(input.rejectedQty);
  const rework = input.rework.trim() === "" ? 0 : Number(input.rework);
  const scrap = input.scrap.trim() === "" ? 0 : Number(input.scrap);
  if (!Number.isFinite(rework) || !Number.isFinite(scrap) || rework < 0 || scrap < 0) {
    return { ok: false, remainder: 0, error: "Rework and scrap must be 0 or more" };
  }
  const split = r3(rework + scrap);
  if (split > rejected + EPS) {
    return { ok: false, remainder: 0, error: `Rework + scrap (${split}) cannot exceed the ${rejected} rejected` };
  }
  const remainder = Math.max(0, r3(rejected - split));
  const disposition = (DISPOSITION_CHOICES as readonly string[]).includes(input.disposition) ? (input.disposition as DispositionChoice) : null;
  if (split > EPS) {
    if (remainder > EPS && disposition !== "USE_AS_IS") {
      return { ok: false, remainder, error: `${remainder} is neither reworked nor scrapped: accept it "as is", or change the split` };
    }
  } else if (!disposition) {
    return { ok: false, remainder, error: `Enter the rework / scrap quantities, or choose one disposition for all ${rejected} rejected` };
  }
  const reason = input.reason.trim();
  if (reason.length < 3) return { ok: false, remainder, error: "Give the reason for the disposition (at least 3 characters)" };
  return { ok: true, remainder, body: { reworkQty: r3(rework), scrapQty: r3(scrap), rejectDisposition: disposition, reason } };
}
