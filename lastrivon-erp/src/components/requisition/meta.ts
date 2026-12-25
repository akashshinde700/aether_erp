/**
 * Purchase requisition (indent) vocabulary and pure helpers — importable from server code,
 * server components and client components.
 */

export const REQ_STATUS_LABELS: Record<string, string> = {
  DRAFT: "Draft",
  PENDING_APPROVAL: "Pending approval",
  APPROVED: "Approved",
  REJECTED: "Rejected",
  ORDERED: "Ordered",
  CANCELLED: "Cancelled",
};
export const REQ_STATUS_KEYS = Object.keys(REQ_STATUS_LABELS);

export const REQ_PRIORITIES = [
  { value: "LOW", label: "Low" },
  { value: "MEDIUM", label: "Medium" },
  { value: "HIGH", label: "High" },
  { value: "URGENT", label: "Urgent" },
] as const;
export type ReqPriority = (typeof REQ_PRIORITIES)[number]["value"];
export const REQ_PRIORITY_KEYS = REQ_PRIORITIES.map((p) => p.value) as [ReqPriority, ...ReqPriority[]];

export const REQ_STEPS = [
  { key: "DRAFT", label: "Draft" },
  { key: "PENDING_APPROVAL", label: "Pending approval" },
  { key: "APPROVED", label: "Approved" },
  { key: "ORDERED", label: "PO raised" },
];

/** Statuses in which the requester may still change the requisition. */
export const REQ_EDITABLE_STATUSES = ["DRAFT", "REJECTED"];
/** Statuses from which a requisition can still be cancelled. */
export const REQ_CANCELLABLE_STATUSES = ["DRAFT", "PENDING_APPROVAL", "APPROVED", "REJECTED"];

export function reqStatusLabel(s: string): string {
  return REQ_STATUS_LABELS[s] ?? s.replace(/_/g, " ").toLowerCase();
}

/**
 * `?lines=12:5,30:2.5` → [{ itemId: 12, qty: 5 }, { itemId: 30, qty: 2.5 }] — the prefill used by
 * BOM shortages and purchase suggestions. Invalid pairs are skipped; at most 100 lines.
 */
export function parsePrefillLines(raw: string | string[] | undefined | null): { itemId: number; qty: number }[] {
  const value = Array.isArray(raw) ? raw.join(",") : raw ?? "";
  const out: { itemId: number; qty: number }[] = [];
  for (const pair of value.split(",")) {
    const [idPart, qtyPart] = pair.split(":");
    const itemId = Number(idPart);
    const qty = Number(qtyPart ?? 1);
    if (!Number.isSafeInteger(itemId) || itemId <= 0) continue;
    if (!Number.isFinite(qty) || qty <= 0) continue;
    out.push({ itemId, qty: Math.round(qty * 1000) / 1000 });
    if (out.length >= 100) break;
  }
  return out;
}

/** Audit action → readable label for the approval history. */
export const REQ_AUDIT_LABELS: Record<string, string> = {
  CREATE: "Created",
  UPDATE: "Edited",
  SUBMIT: "Submitted for approval",
  APPROVE: "Approved",
  REJECT: "Rejected",
  CONVERT: "Converted to purchase order",
  CANCEL: "Cancelled",
};
