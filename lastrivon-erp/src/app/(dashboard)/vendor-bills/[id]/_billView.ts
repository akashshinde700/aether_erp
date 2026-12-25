/**
 * Source documents of a vendor bill for its detail page (module C5): the goods receipts it bills and
 * their purchase orders, from the header link (VendorBill.grnId) and from line matching
 * (VendorBillLine.grnLineId), each listed once in first-seen order. A line-matched bill has no header
 * GRN, so its purchase orders come only from its lines.
 */
type DocRef = { id: number; number: string };
type GrnRef = DocRef & { po?: DocRef | null };

export function billSourceDocs(vb: {
  grn: GrnRef | null;
  lines: { grnLine: { grn: GrnRef } | null }[];
}): { grns: DocRef[]; purchaseOrders: DocRef[] } {
  const grns = new Map<number, DocRef>();
  const pos = new Map<number, DocRef>();
  const add = (g: GrnRef | null | undefined) => {
    if (!g) return;
    if (!grns.has(g.id)) grns.set(g.id, { id: g.id, number: g.number });
    if (g.po && !pos.has(g.po.id)) pos.set(g.po.id, { id: g.po.id, number: g.po.number });
  };
  add(vb.grn);
  for (const l of vb.lines) add(l.grnLine?.grn);
  return { grns: [...grns.values()], purchaseOrders: [...pos.values()] };
}
