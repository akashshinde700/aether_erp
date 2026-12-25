import { prisma } from "@/lib/db";
import { posInt } from "@/lib/api";
import { requirePageAccess } from "@/lib/scoping";
import { todayISO } from "@/lib/format";
import { money2, parseDirection } from "@/lib/advances";
import { LinkButton, PageHeader } from "@/components/ui";
import { AdvanceForm, type AdvanceFormInitial } from "@/components/advances/AdvanceForm";
import type { PartyOption } from "@/components/advances/PartyPicker";

export const dynamic = "force-dynamic";

/**
 * New party advance. Prefill from the query string:
 *   ?direction=RECEIVED|PAID  &partyId=  &salesOrderId=  &purchaseOrderId=  &proformaId=
 * A proforma prefills the customer, its sales order and the advance it asked for (less what was received).
 */
export default async function NewAdvancePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await requirePageAccess("advances", "write");
  const sp = await searchParams;
  const one = (k: string) => {
    const v = sp[k];
    return Array.isArray(v) ? v[0] : v;
  };

  const initial: AdvanceFormInitial = {
    direction: parseDirection(one("direction")) ?? "RECEIVED",
    partyId: posInt(one("partyId")),
    link: "",
    amount: "",
  };
  const proformaId = posInt(one("proformaId") ?? one("proformaInvoiceId"));
  const salesOrderId = posInt(one("salesOrderId"));
  const purchaseOrderId = posInt(one("purchaseOrderId"));
  if (proformaId) {
    const pi = await prisma.proformaInvoice.findUnique({
      where: { id: proformaId },
      select: {
        id: true, partyId: true, status: true, total: true, advanceRequestedAmount: true,
        advances: { where: { status: { not: "CANCELLED" } }, select: { amount: true, refundedAmount: true } },
      },
    });
    if (pi && pi.status !== "CANCELLED") {
      initial.direction = "RECEIVED";
      initial.partyId = pi.partyId;
      initial.link = `PI:${pi.id}`;
      const advanced = pi.advances.reduce((s, a) => s + Number(a.amount) - Number(a.refundedAmount), 0);
      const requested = pi.advanceRequestedAmount === null ? 0 : Number(pi.advanceRequestedAmount);
      const room = money2(Math.min(requested, Number(pi.total) || requested) - advanced);
      if (requested > 0 && room > 0) initial.amount = String(room);
    }
  } else if (salesOrderId) {
    const so = await prisma.salesOrder.findUnique({ where: { id: salesOrderId }, select: { id: true, partyId: true, status: true } });
    if (so && so.status !== "CANCELLED") {
      initial.direction = "RECEIVED";
      initial.partyId = so.partyId;
      initial.link = `SO:${so.id}`;
    }
  } else if (purchaseOrderId) {
    const po = await prisma.purchaseOrder.findUnique({ where: { id: purchaseOrderId }, select: { id: true, partyId: true } });
    if (po) {
      initial.direction = "PAID";
      initial.partyId = po.partyId;
      initial.link = `PO:${po.id}`;
    }
  }

  const parties = await prisma.party.findMany({
    where: { isActive: true },
    orderBy: { name: "asc" },
    select: { id: true, name: true, code: true, city: true, gstin: true, type: true },
  });
  const option = (p: (typeof parties)[number]): PartyOption => ({ id: p.id, name: p.name, code: p.code, city: p.city, gstin: p.gstin });
  const customers = parties.filter((p) => p.type === "CUSTOMER" || p.type === "BOTH").map(option);
  const suppliers = parties.filter((p) => p.type === "SUPPLIER" || p.type === "BOTH").map(option);
  const valid = initial.direction === "RECEIVED" ? customers : suppliers;
  if (initial.partyId && !valid.some((p) => p.id === initial.partyId)) {
    initial.partyId = null;
    initial.link = "";
  }

  return (
    <div>
      <PageHeader
        title="New Party Advance"
        subtitle="Record money received from a customer or paid to a supplier before the invoice or bill"
        actions={<LinkButton href="/advances" label="All advances" variant="secondary" />}
      />
      <AdvanceForm
        key={JSON.stringify(initial)}
        today={todayISO()}
        customers={customers}
        suppliers={suppliers}
        initial={initial}
      />
    </div>
  );
}
