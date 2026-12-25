import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { can } from "@/lib/permissions";
import { PageHeader } from "@/components/ui";
import { purchaseSuggestionRows } from "@/server/api/reports";
import { SuggestionsTable } from "./SuggestionsTable";

export const dynamic = "force-dynamic";

/** UTech PurchaseSuggestionsPage parity: every stocked item whose projected stock (available to
 *  promise less open material-requirement shortages) is at or below its min-stock level, with the
 *  last purchase rate and vendor, ready to raise one draft PO per vendor. The rows come from
 *  purchaseSuggestionRows, the same source as GET /purchase-suggestions. */
export default async function PurchaseSuggestionsPage() {
  const me = await requirePageAccess("purchase-orders");
  if (!can(me.role, "purchase-orders", "read")) {
    return (
      <div>
        <PageHeader title="Purchase Suggestions" />
        <p className="rounded-xl bg-white p-6 text-sm text-slate-500 ring-1 ring-slate-200">Your role ({me.role}) cannot read purchasing.</p>
      </div>
    );
  }
  const rows = await purchaseSuggestionRows(prisma);
  const canWrite = can(me.role, "purchase-orders", "write");

  return (
    <div>
      <PageHeader title="Purchase Suggestions" subtitle="Items whose projected stock is at or below their minimum, with the last purchase rate and vendor — tick and raise one draft PO per vendor" />
      <SuggestionsTable rows={rows} canWrite={canWrite} />
      <p className="mt-3 text-xs text-slate-500">
        Available = nettable stock less held and reserved quantities. Projected = available less the unreserved shortage of open material requirements that have no indent yet.
        Suggested qty = 2 × minimum − projected (at least 1). An item with no minimum is listed only when its projected stock falls below zero.
      </p>
    </div>
  );
}
