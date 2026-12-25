import { Info, TriangleAlert } from "lucide-react";
import { requirePageAccess } from "@/lib/scoping";
import { posInt } from "@/lib/api";
import { todayISO } from "@/lib/format";
import { PageHeader } from "@/components/ui";
import { ProformaForm } from "@/components/proforma/ProformaForm";
import { DEFAULT_VALIDITY_DAYS, addDaysISO } from "@/components/proforma/meta";
import { advanceModeOf, blankProformaLine, toLineValues, type ProformaFormValues } from "@/components/proforma/formTypes";
import { buildProformaPrefill } from "@/server/api/proforma";
import { loadProformaFormData } from "../_data";

export const dynamic = "force-dynamic";

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
const s = (v: unknown) => (v === null || v === undefined ? "" : String(v));

export default async function NewProformaInvoicePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await requirePageAccess("proforma-invoices", "write");
  const sp = await searchParams;
  const prefill = await buildProformaPrefill({
    quotationId: posInt(one(sp.quotationId) ?? ""),
    salesOrderId: posInt(one(sp.salesOrderId) ?? ""),
    dealId: posInt(one(sp.dealId) ?? ""),
    copyFromId: posInt(one(sp.copyFrom) ?? ""),
    partyId: posInt(one(sp.partyId) ?? ""),
  });
  const data = await loadProformaFormData({
    keepPartyId: prefill.partyId,
    keepItemIds: prefill.lines.map((l) => l.itemId).filter((x): x is number => Boolean(x)),
  });
  const today = todayISO();
  const values: ProformaFormValues = {
    partyId: s(prefill.partyId),
    date: today,
    validUntil: addDaysISO(today, DEFAULT_VALIDITY_DAYS),
    customerRef: prefill.customerRef ?? "",
    placeOfSupplyStateCode: s(prefill.placeOfSupplyStateCode),
    advanceMode: advanceModeOf(prefill.advanceRequestedPct, prefill.advanceRequestedAmount),
    advanceRequestedPct: s(prefill.advanceRequestedPct),
    advanceRequestedAmount: s(prefill.advanceRequestedAmount),
    roundToRupee: prefill.roundToRupee,
    paymentInstructions: prefill.paymentInstructions ?? "",
    terms: prefill.terms ?? "",
    notes: prefill.notes ?? "",
    quotationId: s(prefill.quotationId),
    salesOrderId: s(prefill.salesOrderId),
    dealId: s(prefill.dealId),
    lines: prefill.lines.length ? prefill.lines.map((l, i) => toLineValues(l, i)) : [blankProformaLine()],
  };
  const from = prefill.sources.copyFrom?.number ?? prefill.sources.salesOrder?.number ?? prefill.sources.quotation?.number ?? prefill.sources.deal?.number;

  return (
    <div>
      <PageHeader
        title="New proforma invoice"
        subtitle={from
          ? `From ${from} — a priced offer with GST for the customer's approval or advance payment; nothing is posted to accounts or stock.`
          : "A priced offer with GST for the customer's approval or advance payment; nothing is posted to accounts or stock."}
      />
      {prefill.blocked && (
        <div role="alert" className="mb-4 flex items-start gap-2 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800 ring-1 ring-amber-200">
          <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{prefill.blocked}. The form opens blank instead.</span>
        </div>
      )}
      {prefill.notices.length > 0 && (
        <div className="mb-4 space-y-1 rounded-lg bg-indigo-50 px-3 py-2 text-sm text-indigo-800 ring-1 ring-indigo-200">
          {prefill.notices.map((n) => (
            <p key={n} className="flex items-start gap-2"><Info className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" /> {n}</p>
          ))}
        </div>
      )}
      <ProformaForm
        mode="create"
        initial={values}
        parties={data.parties}
        items={data.items}
        companyState={data.companyState}
        sources={{ quotation: prefill.sources.quotation, salesOrder: prefill.sources.salesOrder, deal: prefill.sources.deal }}
      />
    </div>
  );
}
