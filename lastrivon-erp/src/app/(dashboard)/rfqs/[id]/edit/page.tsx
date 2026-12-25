import { notFound, redirect } from "next/navigation";
import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { posInt } from "@/lib/api";
import { todayISO } from "@/lib/format";
import { PageHeader } from "@/components/ui";
import { dayKey, rfqAllows } from "@/lib/rfq";
import { loadRfq, rfqFormOptions, suggestSuppliers } from "@/server/api/rfqs";
import { RfqForm, type RfqFormValues } from "@/components/rfq/RfqForm";

export const dynamic = "force-dynamic";

export default async function EditRfqPage({ params }: { params: Promise<{ id: string }> }) {
  await requirePageAccess("rfqs", "write");
  const { id: raw } = await params;
  const id = posInt(raw);
  if (!id) notFound();
  const rfq = await loadRfq(id);
  if (!rfq) notFound();
  if (!rfqAllows(rfq.status, "edit")) redirect(`/rfqs/${id}`);
  const headerOnly = rfq.status !== "DRAFT";
  const today = todayISO();
  const options = await rfqFormOptions();
  const reqLineIds = rfq.lines.map((l) => l.requisitionLineId).filter((x): x is number => Boolean(x));
  const reqLines = reqLineIds.length
    ? await prisma.purchaseRequisitionLine.findMany({ where: { id: { in: reqLineIds } }, select: { id: true, qty: true } })
    : [];
  const suggestions = headerOnly ? [] : await suggestSuppliers(rfq.lines.map((l) => l.itemId).filter((x): x is number => Boolean(x)));

  const initial: RfqFormValues = {
    date: dayKey(rfq.date) ?? today,
    dueDate: dayKey(rfq.dueDate) ?? "",
    terms: rfq.terms ?? "",
    notes: rfq.notes ?? "",
    requisitionId: rfq.requisitionId,
    lines: rfq.lines.map((l) => ({
      key: `l${l.id}`,
      itemId: l.itemId,
      description: l.description,
      qty: String(Number(l.qty)),
      uom: l.uom ?? "",
      requiredBy: dayKey(l.requiredBy) ?? "",
      specs: l.specs ?? "",
      requisitionLineId: l.requisitionLineId,
      maxQty: l.requisitionLineId ? Number(reqLines.find((r) => r.id === l.requisitionLineId)?.qty ?? l.qty) : null,
    })),
    suppliers: rfq.suppliers.map((s) => ({ partyId: s.partyId, contactEmail: s.contactEmail ?? "" })),
  };

  // Suppliers already on the RFQ stay selectable even if they were deactivated since.
  const supplierOptions = [...options.suppliers];
  for (const s of rfq.suppliers) {
    if (!supplierOptions.some((o) => o.id === s.partyId)) {
      supplierOptions.push({ id: s.partyId, code: s.party.code, name: s.party.name, email: s.party.email, city: s.party.city, stateCode: s.party.stateCode });
    }
  }

  return (
    <div className="mx-auto max-w-5xl">
      <PageHeader
        title={`Edit RFQ ${rfq.number}`}
        subtitle={headerOnly ? "The RFQ has been sent — only the due date, terms and notes can change. Invite more suppliers from the RFQ page." : "Draft — everything can change until it is sent"}
      />
      <RfqForm
        mode="edit"
        rfqId={rfq.id}
        version={rfq.updatedAt.toISOString()}
        headerOnly={headerOnly}
        initial={initial}
        items={options.items}
        suppliers={supplierOptions}
        suggestions={suggestions}
        today={today}
        cancelHref={`/rfqs/${rfq.id}`}
        requisitionLabel={rfq.requisition ? `Raised from requisition ${rfq.requisition.number}. Quantities cannot exceed the requisition.` : null}
      />
    </div>
  );
}
