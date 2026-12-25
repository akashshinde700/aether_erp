/**
 * Registry of StockLedger refType values and the stock-statement column each one belongs to.
 * Pure and client-safe. Owned by A5 (stockReports) after S0: a new refType must be registered here
 * (a test checks every `refType:` literal used for stock movements), or it reports as OTHER.
 *
 * Direction comes from the row (qtyIn / qtyOut), not from the category: e.g. ISSUE_SLIP_OUT (store)
 * and ISSUE_SLIP_IN (bay) are both ISSUE, TRANSFER_OUT and TRANSFER_IN are both TRANSFER.
 */

export const STOCK_REF_CATEGORIES = [
  "OPENING",
  "RECEIPT",
  "ISSUE",
  "PRODUCTION",
  "OUTWARD",
  "RETURN",
  "TRANSFER",
  "ADJUSTMENT",
  "OTHER",
] as const;

export type StockRefCategory = (typeof STOCK_REF_CATEGORIES)[number];

export const STOCK_REF_CATEGORY_LABELS: Record<StockRefCategory, string> = {
  OPENING: "Opening",
  RECEIPT: "Receipts",
  ISSUE: "Issues",
  PRODUCTION: "Production",
  OUTWARD: "Outward",
  RETURN: "Returns",
  TRANSFER: "Transfers",
  ADJUSTMENT: "Adjustments",
  OTHER: "Other",
};

export const STOCK_REF_TYPES: Readonly<Record<string, StockRefCategory>> = Object.freeze({
  // ── existing (rounds 1-2) ──
  OPENING: "OPENING", // stock entry OPENING
  ADJUSTMENT: "ADJUSTMENT", // stock entry ADJUSTMENT; lot adjustments
  GRN: "RECEIPT",
  JOBWORK_IN: "RECEIPT", // job-work material received back
  GRN_RETURN: "RETURN", // stock out to the supplier on a purchase return against a GRN
  PURCHASE_RETURN: "RETURN",
  SALES_RETURN: "RETURN",
  DLR: "RETURN", // returnable delivery challan coming back
  DISPATCH: "OUTWARD",
  DISPATCH_CANCEL: "OUTWARD", // reversal of a dispatch (stock back in)
  DLC: "OUTWARD", // delivery challan out
  DLC_CANCEL: "OUTWARD",
  JOBWORK_OUT: "OUTWARD", // material sent to a job worker
  ISSUE_SLIP_OUT: "ISSUE", // store → bay (store side)
  ISSUE_SLIP_IN: "ISSUE", // store → bay (bay side)
  ISSUE_SLIP_RETURN: "ISSUE", // bay → store (store side)
  ISSUE_SLIP_RETURN_OUT: "ISSUE", // bay → store (bay side)
  BAY_CONSUME: "PRODUCTION",
  PRODUCTION_IN: "PRODUCTION",
  PRODUCTION_CONSUME: "PRODUCTION",
  PRODUCTION_REWORK_IN: "PRODUCTION",
  PRODUCTION_REWORK_CONSUME: "PRODUCTION",
  TRANSFER: "TRANSFER", // lot transfer between warehouses
  STATUS: "OTHER", // lot status change (no quantity effect)
  // Service-call spares: the values actually written are "SVC" (out) and "SVC_RETURN" (in)
  // (SVC_STOCK_OUT / SVC_STOCK_IN in components/service/meta.ts); the constant names are
  // registered too so either spelling resolves.
  SVC: "OUTWARD",
  SVC_RETURN: "RETURN",
  SVC_STOCK_OUT: "OUTWARD",
  SVC_STOCK_IN: "RETURN",
  // Lot-ledger only (LotMovement.refType), registered so lot views share the categories.
  PRODUCTION_OUTPUT: "PRODUCTION",
  ISSUE_SLIP: "ISSUE",
  SERVICE: "OUTWARD",

  // ── round 3 ──
  TRANSFER_OUT: "TRANSFER", // stock transfer posted (source side)
  TRANSFER_IN: "TRANSFER", // stock transfer posted (destination side)
  TRANSFER_CANCEL_OUT: "TRANSFER", // stock transfer cancelled (destination side reversed)
  TRANSFER_CANCEL_IN: "TRANSFER", // stock transfer cancelled (source side restored)
  GRN_CANCEL: "RECEIPT", // GRN cancelled (receipt reversed)
  STOCK_ENTRY_CANCEL: "ADJUSTMENT", // stock entry cancelled (mirror movement)
  QC_RELEASE_OUT: "TRANSFER", // accepted stock leaves QC hold
  QC_RELEASE_IN: "TRANSFER", // accepted stock enters its store
  QC_REWORK_OUT: "PRODUCTION", // QC-held stock sent back for rework
  QC_SCRAP_OUT: "ADJUSTMENT", // QC-held stock scrapped
  PRODUCTION_CANCEL_OUT: "PRODUCTION", // completed batch cancelled (FG reversed)
  PRODUCTION_CANCEL_IN: "PRODUCTION", // completed batch cancelled (materials restored)
});

/** Category of a refType; OTHER for anything unregistered. */
export function refCategory(refType: string | null | undefined): StockRefCategory {
  if (!refType) return "OTHER";
  return Object.prototype.hasOwnProperty.call(STOCK_REF_TYPES, refType) ? STOCK_REF_TYPES[refType] : "OTHER";
}

/** True when the refType is registered. */
export function isRegisteredRefType(refType: string): boolean {
  return Object.prototype.hasOwnProperty.call(STOCK_REF_TYPES, refType);
}
