import Link from "next/link";
import { notFound } from "next/navigation";
import { AlertTriangle, ArrowLeft, Printer } from "lucide-react";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { posInt } from "@/lib/api";
import { fmtDate } from "@/lib/format";
import { Badge } from "@/components/ui";
import { rfqStatusLabel } from "@/lib/rfq";
import { comparisonOf, loadRfq, supplierRatings } from "@/server/api/rfqs";
import { CompareMatrix } from "@/components/rfq/CompareMatrix";

export const dynamic = "force-dynamic";

export default async function RfqComparePage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("rfqs");
  const { id: raw } = await params;
  const id = posInt(raw);
  if (!id) notFound();
  const rfq = await loadRfq(id);
  if (!rfq) notFound();

  const cmp = comparisonOf(rfq);
  const ratings = await supplierRatings(rfq.quotes.map((q) => q.partyId));
  const canAward = can(user.role, "rfqs", "write") && can(user.role, "purchase-orders", "write");
  const poByParty: Record<number, { id: number; number: string }> = {};
  for (const s of rfq.suppliers) if (s.purchaseOrder) poByParty[s.partyId] = { id: s.purchaseOrder.id, number: s.purchaseOrder.number };
  const expired = cmp.quotes.filter((q) => q.expired).length;
  const unlinked = rfq.lines.filter((l) => !l.itemId).length;
  const pending = rfq.suppliers.filter((s) => s.status === "INVITED").length;

  return (
    <div className="space-y-4">
      <div>
        <Link href={`/rfqs/${rfq.id}`} className="inline-flex items-center gap-1 text-xs font-medium text-slate-500 hover:text-slate-700"><ArrowLeft className="h-3.5 w-3.5" />RFQ {rfq.number}</Link>
        <div className="mt-1 flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-xl font-bold text-slate-900">Quote comparison — {rfq.number}</h1>
              <Badge status={rfq.status} label={rfqStatusLabel(rfq.status)} />
            </div>
            <p className="mt-0.5 text-sm text-slate-500">
              {rfq.quotes.length} quote{rfq.quotes.length === 1 ? "" : "s"} from {rfq.suppliers.length} invited supplier{rfq.suppliers.length === 1 ? "" : "s"}
              {rfq.dueDate ? ` · due ${fmtDate(rfq.dueDate)}` : ""}
            </p>
          </div>
          {rfq.quotes.length > 0 && (
            <a href={`/rfqs/${rfq.id}/print?view=comparison`} target="_blank" rel="noreferrer"
              className="inline-flex items-center gap-1.5 rounded-md bg-white px-3.5 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50">
              <Printer className="h-4 w-4" />Comparative statement
            </a>
          )}
        </div>
      </div>

      {rfq.status === "SENT" && rfq.quotes.length === 0 && (
        <p className="rounded-lg bg-slate-50 px-3 py-2 text-sm text-slate-600 ring-1 ring-slate-200">Waiting for the first quote.</p>
      )}
      {rfq.status === "QUOTED" && (expired > 0 || unlinked > 0 || pending > 0) && (
        <div className="flex items-start gap-2 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800 ring-1 ring-amber-200">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>
            {[
              expired ? `${expired} quote${expired === 1 ? " has" : "s have"} expired and ${expired === 1 ? "is" : "are"} not ranked — ask for revalidation and revise ${expired === 1 ? "it" : "them"}` : null,
              unlinked ? `${unlinked} line${unlinked === 1 ? " is" : "s are"} not linked to an item — link ${unlinked === 1 ? "it" : "them"} on the RFQ page before awarding` : null,
              pending ? `${pending} supplier${pending === 1 ? " has" : "s have"} not answered yet` : null,
            ].filter(Boolean).join(". ")}.
          </span>
        </div>
      )}
      {rfq.status === "QUOTED" && !canAward && (
        <p className="text-xs text-slate-500">Read-only: awarding needs permission to raise purchase orders.</p>
      )}

      <CompareMatrix
        rfqId={rfq.id}
        version={rfq.updatedAt.toISOString()}
        status={rfq.status}
        canAward={canAward}
        cmp={cmp}
        ratings={ratings}
        poByParty={poByParty}
      />
    </div>
  );
}
