import Link from "next/link";
import { requirePageAccess } from "@/lib/scoping";
import { posInt } from "@/lib/api";
import { todayISO } from "@/lib/format";
import { PageHeader } from "@/components/ui";
import { DEFAULT_RFQ_TERMS, addDays } from "@/lib/rfq";
import { requisitionPrefill, rfqFormOptions, suggestSuppliers, type RequisitionPrefill } from "@/server/api/rfqs";
import { RfqForm, type RfqFormLine, type RfqFormValues } from "@/components/rfq/RfqForm";

export const dynamic = "force-dynamic";

const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

const blank = (key: string): RfqFormLine => ({ key, itemId: null, description: "", qty: "", uom: "", requiredBy: "", specs: "", requisitionLineId: null, maxQty: null });

export default async function NewRfqPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await requirePageAccess("rfqs", "write");
  const sp = await searchParams;
  const today = todayISO();
  const requisitionId = posInt(first(sp.requisitionId));
  const itemId = posInt(first(sp.itemId));
  const supplierId = posInt(first(sp.supplierId));
  const options = await rfqFormOptions();

  let prefill: RequisitionPrefill | null = null;
  if (requisitionId) prefill = await requisitionPrefill(requisitionId);
  const fromReq = prefill && !prefill.error && prefill.requisition ? prefill : null;

  let lines: RfqFormLine[] = [blank("r0")];
  let suggestions = fromReq?.suggestions ?? [];
  if (fromReq) {
    lines = fromReq.lines.map((l, i) => ({
      key: `r${i}`,
      itemId: l.itemId,
      description: l.description,
      qty: String(l.qty),
      uom: l.uom ?? "",
      requiredBy: l.requiredBy && l.requiredBy >= today ? l.requiredBy : "",
      specs: l.specs,
      requisitionLineId: l.requisitionLineId,
      maxQty: l.qty,
    }));
  } else if (itemId) {
    const item = options.items.find((i) => i.id === itemId);
    if (item) {
      const qty = Number(first(sp.qty));
      lines = [{ ...blank("r0"), itemId: item.id, description: item.name, uom: item.uom ?? "", specs: item.spec, qty: Number.isFinite(qty) && qty > 0 ? String(qty) : "" }];
      suggestions = await suggestSuppliers([item.id]);
    }
  }
  const preset = supplierId ? options.suppliers.find((s) => s.id === supplierId) : undefined;

  const initial: RfqFormValues = {
    date: today,
    dueDate: addDays(today, 7),
    terms: DEFAULT_RFQ_TERMS,
    notes: fromReq?.requisition ? `Against requisition ${fromReq.requisition.number}${fromReq.requisition.purpose ? ` — ${fromReq.requisition.purpose}` : ""}` : "",
    requisitionId: fromReq?.requisition?.id ?? null,
    lines,
    suppliers: preset ? [{ partyId: preset.id, contactEmail: preset.email ?? "" }] : [],
  };

  return (
    <div className="mx-auto max-w-5xl">
      <PageHeader title="New RFQ" subtitle="Saved as a draft — print or email it to the suppliers, then mark it as sent" />
      {prefill?.error && (
        <div className="mb-4 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800 ring-1 ring-amber-200">
          {prefill.error}{" "}
          {prefill.requisition && <Link href={`/requisitions/${prefill.requisition.id}`} className="font-medium underline">Open the requisition</Link>}
          {" "}You can still raise an RFQ without it.
        </div>
      )}
      <RfqForm
        mode="create"
        initial={initial}
        items={options.items}
        suppliers={options.suppliers}
        suggestions={suggestions}
        today={today}
        cancelHref={fromReq?.requisition ? `/requisitions/${fromReq.requisition.id}` : "/rfqs"}
        requisitionLabel={fromReq?.requisition
          ? `From requisition ${fromReq.requisition.number}${fromReq.requisition.department ? ` (${fromReq.requisition.department})` : ""}. Quantities cannot exceed the requisition; when the RFQ is awarded the requisition is marked as ordered.`
          : null}
      />
    </div>
  );
}
