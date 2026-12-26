import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { DocForm } from "@/components/DocForm";
import { getControls } from "@/lib/controls";
import { effectiveKind } from "@/lib/warehouseKindMeta";
import { poLineNetRate } from "@/lib/purchaseOrder";

export const dynamic = "force-dynamic";

type Search = Record<string, string | string[] | undefined>;
const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
const r3 = (v: number) => Math.round(v * 1000) / 1000;

/** Stores goods may be received into: active, and not the shop floor, QC hold or rejection store. */
const NON_RECEIVING = new Set(["WIP", "QC_HOLD", "REJECTED"]);

export default async function NewGrnPage({ searchParams }: { searchParams: Promise<Search> }) {
  await requirePageAccess("grn", "write");
  const sp = await searchParams;
  const poParam = Number(first(sp.poId) ?? "");
  const [parties, items, openPos, warehouses, controls] = await Promise.all([
    prisma.party.findMany({ where: { OR: [{ type: "SUPPLIER" }, { type: "BOTH" }] }, orderBy: { name: "asc" } }),
    prisma.item.findMany({ where: { isActive: true, type: { in: ["RAW_MATERIAL", "CONSUMABLE", "SEMI_FINISHED", "FINISHED"] } }, orderBy: { code: "asc" } }),
    // A fully received PO still takes receipts inside its over-receipt tolerance (as the API allows).
    prisma.purchaseOrder.findMany({
      where: { OR: [{ status: { in: ["APPROVED", "PARTIALLY_RECEIVED"] } }, { status: "RECEIVED", receiptTolerancePct: { gt: 0 } }] },
      include: { party: true, lines: true }, orderBy: { id: "desc" },
    }),
    prisma.warehouse.findMany({ where: { isActive: true }, orderBy: { code: "asc" }, select: { id: true, code: true, name: true, kind: true } }),
    getControls(),
  ]);
  const pos = openPos.filter((p) => p.status !== "RECEIVED"
    || p.lines.some((l) => Number(l.qtyReceived) < r3(Number(l.qty) * (1 + Number(p.receiptTolerancePct) / 100)) - 0.0005));

  // ?poId= prefills the supplier, the PO and one line per PO line still open (ordered − received),
  // at the PO line's net rate (after its discount and its share of the header discount).
  const po = Number.isInteger(poParam) && poParam > 0 ? pos.find((p) => p.id === poParam) : undefined;
  // The supplier document date starts blank (DocForm would default every date to today).
  const defaults: Record<string, string | number> = { supplierDocDate: "", ...(po ? { partyId: po.partyId, poId: po.id } : {}) };
  const defaultLines = po
    ? po.lines
      .map((l) => ({ itemId: l.itemId, qty: r3(Math.max(0, Number(l.qty) - Number(l.qtyReceived))), rate: poLineNetRate(l) }))
      .filter((l) => l.itemId && l.qty > 0)
      .map((l) => ({ itemId: l.itemId as number, qty: l.qty, rate: l.rate }))
    : undefined;
  const qcItems = items.filter((i) => i.qcRequired).length;
  const stores = warehouses.filter((w) => !NON_RECEIVING.has(effectiveKind(w)));
  const tolerance = po && Number(po.receiptTolerancePct ?? 0) > 0 ? ` · ${po.number} allows ${Number(po.receiptTolerancePct)}% over-receipt` : "";

  return (
    <DocForm title="New Goods Receipt"
      subtitle={`Accept posts stock IN (line store, else RM / FG store by item type) and a Dr Stock / Cr GRN Clearing (2110) journal.${controls.enforceQcGate && qcItems ? " Items that need inward QC get a QC raised on save; the GRN can be accepted once it is decided." : ""}${tolerance}`}
      endpoint="/api/grn" successBase="/grn" back="/grn" taxMode="plain" usePurchaseRate
      defaults={defaults} defaultLines={defaultLines}
      parties={parties.map((p) => ({ id: p.id, name: p.name, stateCode: p.stateCode }))}
      items={items.map((i) => ({ id: i.id, code: i.code, name: i.name, saleRate: Number(i.saleRate ?? 0), purchaseRate: Number(i.purchaseRate ?? 0), gstRate: Number(i.gstRate) }))}
      headers={[
        { key: "partyId", label: "Supplier", type: "select", required: true, opts: parties.map((p) => ({ value: p.id, label: p.name })) },
        { key: "date", label: "Receipt date", type: "date", required: true },
        { key: "poId", label: "Against PO (optional)", type: "select", opts: pos.map((p) => ({ value: p.id, label: `${p.number} · ${p.party.name}${p.status === "RECEIVED" ? " · received, tolerance left" : ""}` })), hint: "Bought-out finished goods need a PO. Open /grn/new?poId=… from a PO to prefill its open lines." },
        { key: "supplierDocNo", label: "Supplier invoice / DC no", type: "text", placeholder: "As printed on the supplier's document", hint: "One GRN per supplier document — a duplicate is refused." },
        { key: "supplierDocDate", label: "Supplier document date", type: "date", hint: "Cannot be after the receipt date." },
        { key: "vehicleNo", label: "Vehicle no", type: "text" },
        { key: "notes", label: "Notes", type: "textarea", wide: true },
      ]}
      lineCols={[
        { key: "itemId", label: "Item", kind: "item" },
        { key: "qty", label: "Qty received", kind: "number" },
        { key: "rate", label: "Rate", kind: "number" },
        { key: "warehouseId", label: "Store (optional)", kind: "select", opts: stores.map((w) => ({ value: w.id, label: `${w.code} · ${w.name}` })) },
        { key: "batchNo", label: "Batch / heat no", kind: "text", placeholder: "Optional" },
      ]}
      lineInit={{ itemId: "", qty: "", rate: "", warehouseId: "", batchNo: "" }}
    />
  );
}
