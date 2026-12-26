import Link from "next/link";
import { Handshake } from "lucide-react";
import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { can } from "@/lib/permissions";
import { dealStageLabel } from "@/lib/crm";
import { getControls } from "@/lib/controls";
import { todayISO } from "@/lib/format";
import { DocForm } from "@/components/DocForm";
import { DISCOUNT_COL, chargeFields, discountField, pricingParties, termsField, typedNumberField } from "@/components/salesDocFields";
import { manualNumberAllowed } from "@/lib/numbering";
import { loadPrefillDeal, pickPrefillParty, planDealQuotation, prefillItemLine } from "@/components/party/prefill";

export const dynamic = "force-dynamic";

/** Default validity of a new offer: 30 days from today (the field stays editable / clearable). */
const DEFAULT_VALIDITY_DAYS = 30;
const plusDaysISO = (days: number) => new Date(Date.parse(`${todayISO()}T00:00:00.000Z`) + days * 86_400_000).toISOString().slice(0, 10);

/**
 * New quotation. `?partyId=` preselects an active customer (Party 360). `?dealId=` quotes a CRM deal:
 * its customer is preselected and, once saved, the quotation is linked to the deal (an earlier-stage
 * deal moves to Proposal) on /quotations/new/deal/<dealId>/<quotationId>, which then opens the deal.
 * `?itemId=` starts with a line for that item ("Quote this item" on the item page).
 */
export default async function NewQuotationPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requirePageAccess("quotations", "write");
  const allowTypedNumber = await manualNumberAllowed("QTN", user.role);
  const sp = await searchParams;
  const [parties, items, deal, salespeople, controls, company] = await Promise.all([
    prisma.party.findMany({ where: { OR: [{ type: "CUSTOMER" }, { type: "BOTH" }] }, orderBy: { name: "asc" } }),
    prisma.item.findMany({ orderBy: { code: "asc" } }),
    // Deals are CRM records: without CRM access the parameter is ignored.
    can(user.role, "crm", "read") ? loadPrefillDeal(prisma, sp.dealId) : Promise.resolve(null),
    prisma.user.findMany({ where: { isActive: true, role: { not: "VENDOR" } }, orderBy: { name: "asc" }, select: { id: true, name: true } }),
    getControls(),
    // Round 6: the company's default offer terms prefill the form; the GST state decides CGST+SGST vs IGST.
    prisma.company.findFirst({ select: { stateCode: true, quotationTerms: true } }),
  ]);
  const itemOpts = items.map((i) => ({
    id: i.id, code: i.code, name: i.name,
    saleRate: Number(i.saleRate ?? 0), purchaseRate: Number(i.purchaseRate ?? 0),
    gstRate: Number(i.gstRate), weightKg: i.weightKg ? Number(i.weightKg) : null,
  }));

  const party = pickPrefillParty(sp.partyId, parties, "customer");
  const plan = deal ? planDealQuotation(deal, user, { canWriteCrm: can(user.role, "crm", "write"), fallbackPartyId: party?.id ?? null }) : null;
  const partyId = plan ? plan.partyId : party?.id ?? null;
  const itemLine = prefillItemLine(sp.itemId, items.map((i) => ({ id: i.id, name: i.name, isActive: i.isActive, saleRate: i.saleRate === null ? null : Number(i.saleRate) })));
  const back = deal ? `/crm/deals/${deal.id}` : party && can(user.role, "parties", "read") ? `/parties/${party.id}` : "/quotations";
  // Quoting a deal: its owner is the salesperson unless changed; otherwise the customer master's applies.
  const dealOwner = deal?.ownerId && salespeople.some((u) => u.id === deal.ownerId) ? deal.ownerId : null;
  const defaults: Record<string, string | number> = { validTill: plusDaysISO(DEFAULT_VALIDITY_DAYS) };
  if (partyId) defaults.partyId = partyId;
  if (dealOwner) defaults.salespersonId = dealOwner;

  return (
    <>
      {controls.requireQuotationApproval && (
        <p className="mb-3 rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-800 ring-1 ring-inset ring-amber-200">
          Company policy: a new quotation is saved as a draft. Send it to the customer, then record the customer&apos;s approval before converting it into a sales order.
        </p>
      )}
      {deal && plan && (
        <div className="mb-3 space-y-1">
          <p className="inline-flex flex-wrap items-center gap-1.5 rounded-full bg-indigo-50 px-3 py-1 text-sm font-medium text-indigo-800 ring-1 ring-inset ring-indigo-200">
            <Handshake className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>For deal <Link href={`/crm/deals/${deal.id}`} className="underline-offset-2 hover:underline">{deal.number} — {deal.name}</Link></span>
          </p>
          {plan.link && (
            <p className="text-xs text-slate-500">
              Saving links the quotation to this deal{plan.movesToProposal ? ` and moves the deal to ${dealStageLabel("PROPOSAL")}` : ""}, then opens the deal.
            </p>
          )}
          {plan.notes.map((n) => <p key={n} className="text-xs text-amber-700">{n}</p>)}
        </div>
      )}
      <DocForm
        // A different prefill on the same route must start a fresh form (DocForm reads defaults once).
        key={`${partyId ?? ""}:${deal?.id ?? ""}:${itemLine?.itemId ?? ""}`}
        title="New Quotation" subtitle="Quote to a customer — GST split computed from the party's state"
        endpoint="/api/quotations" successBase={deal && plan?.link ? `/quotations/new/deal/${deal.id}` : "/quotations"} back={back}
        parties={pricingParties(parties)}
        companyState={company?.stateCode ?? 27}
        pricing={{}}
        items={itemOpts} taxMode="gst"
        defaults={defaults}
        defaultLines={itemLine ? [itemLine] : undefined}
        headers={[
          ...(allowTypedNumber ? [typedNumberField("Quotation number")] : []),
          { key: "partyId", label: "Customer", type: "select", required: true, opts: parties.map((p) => ({ value: p.id, label: p.name })) },
          { key: "date", label: "Date", type: "date", required: true },
          { key: "validTill", label: "Valid till", type: "date", hint: `Defaults to ${DEFAULT_VALIDITY_DAYS} days; after this date the offer can't be converted` },
          {
            key: "salespersonId", label: "Salesperson", type: "select",
            hint: "Blank = the customer's salesperson",
            opts: [{ value: "", label: "— From customer master —" }, ...salespeople.map((u) => ({ value: u.id, label: u.name }))],
          },
          discountField(),
          ...chargeFields(),
          { key: "notes", label: "Notes", type: "textarea", wide: true },
          termsField(company?.quotationTerms),
        ]}
        lineCols={[
          { key: "itemId", label: "Item", kind: "item" },
          { key: "description", label: "Description", kind: "text", placeholder: "Auto from item" },
          { key: "qty", label: "Qty", kind: "number" },
          { key: "rate", label: "Rate", kind: "number" },
          DISCOUNT_COL,
        ]}
        lineInit={{ itemId: "", description: "", qty: "", rate: "", discountPct: "" }}
      />
    </>
  );
}
