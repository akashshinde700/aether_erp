import Link from "next/link";
import { notFound } from "next/navigation";
import { AlertTriangle, ArrowLeft, Trophy } from "lucide-react";
import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { can } from "@/lib/permissions";
import { posInt } from "@/lib/api";
import { openableHrefs } from "@/lib/openableLinks";
import { fmtDate, fmtDateTime, todayISO } from "@/lib/format";
import { Badge, Card } from "@/components/ui";
import { AuditHistory } from "@/components/AuditHistory";
import { DetailGrid } from "@/components/DocDetail";
import {
  QUOTE_STATUS_LABELS, dayKey, inr, isManuallyRejected, rfqAllows, rfqHistoryLabel, rfqStatusLabel,
} from "@/lib/rfq";
import { comparisonOf, loadRfq, rfqFormOptions, rfqHistory, supplierRatings } from "@/server/api/rfqs";
import { RfqSteps } from "@/components/rfq/RfqSteps";
import { RfqActions } from "@/components/rfq/RfqActions";
import { SupplierPanel, type SupplierRow } from "@/components/rfq/SupplierPanel";
import { LinkItemButton } from "@/components/rfq/LinkItemButton";

export const dynamic = "force-dynamic";

export default async function RfqDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("rfqs");
  const { id: raw } = await params;
  const id = posInt(raw);
  if (!id) notFound();
  const rfq = await loadRfq(id);
  if (!rfq) notFound();

  const canWrite = can(user.role, "rfqs", "write");
  const canPurchase = canWrite && can(user.role, "purchase-orders", "write");
  const today = todayISO();
  const cmp = comparisonOf(rfq);
  const needsOptions = canWrite && rfqAllows(rfq.status, "suppliers");
  const needsItems = canWrite && rfqAllows(rfq.status, "linkItem") && rfq.lines.some((l) => !l.itemId);
  const [history, people, ratings, options, linkable] = await Promise.all([
    rfqHistory(rfq),
    prisma.user.findMany({ where: { id: { in: [rfq.createdById, rfq.awardedById].filter((x): x is number => Boolean(x)) } }, select: { id: true, name: true } }),
    supplierRatings(rfq.suppliers.map((s) => s.partyId)),
    needsOptions || needsItems ? rfqFormOptions() : Promise.resolve(null),
    // The indent links only inside the viewer's requisition row scope (a project engineer opens their own).
    openableHrefs(user, [rfq.requisition ? `/requisitions/${rfq.requisition.id}` : null]),
  ]);
  const nameOf = (uid: number | null) => people.find((p) => p.id === uid)?.name ?? "-";

  const open = rfq.status === "SENT" || rfq.status === "QUOTED";
  const duePassed = Boolean(rfq.dueDate && (dayKey(rfq.dueDate) as string) < today);
  const declined = rfq.suppliers.filter((s) => s.status === "DECLINED").length;
  const pendingPos = rfq.suppliers.filter((s) => !s.purchaseOrderId && rfq.quotes.some((q) => q.partyId === s.partyId && q.lines.some((l) => l.awarded)));
  const livePos = rfq.suppliers.filter((s) => s.purchaseOrder && s.purchaseOrder.status !== "CANCELLED").map((s) => s.purchaseOrder!.number);
  const lowest = cmp.quotes.find((q) => q.quoteId === cmp.lowestQuoteId);

  const supplierRows: SupplierRow[] = rfq.suppliers.map((s) => {
    const q = rfq.quotes.find((x) => x.partyId === s.partyId);
    const summary = q ? cmp.quotes.find((x) => x.quoteId === q.id) : undefined;
    return {
      id: s.id,
      partyId: s.partyId,
      name: s.party.name,
      code: s.party.code,
      email: s.contactEmail ?? s.party.email,
      status: s.status,
      sentAt: s.sentAt?.toISOString() ?? null,
      respondedAt: s.respondedAt?.toISOString() ?? null,
      declineReason: s.declineReason,
      quote: q ? { id: q.id, number: q.number, landedTotal: summary?.landedTotal ?? Number(q.landedTotal), status: q.status } : null,
      po: s.purchaseOrder ? { id: s.purchaseOrder.id, number: s.purchaseOrder.number, status: s.purchaseOrder.status } : null,
      rating: ratings[s.partyId] ? `${ratings[s.partyId].label} · ${ratings[s.partyId].detail}` : null,
    };
  });

  return (
    <div className="space-y-4">
      <div>
        <Link href="/rfqs" className="inline-flex items-center gap-1 text-xs font-medium text-slate-500 hover:text-slate-700"><ArrowLeft className="h-3.5 w-3.5" />All RFQs</Link>
        <div className="mt-1 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-xl font-bold text-slate-900">RFQ {rfq.number}</h1>
            <Badge status={rfq.status} label={rfqStatusLabel(rfq.status)} />
          </div>
          <RfqActions canWrite={canWrite} canPurchase={canPurchase} rfq={{
            id: rfq.id,
            number: rfq.number,
            status: rfq.status,
            lines: rfq.lines.length,
            activeSuppliers: rfq.suppliers.filter((s) => s.status !== "DECLINED").length,
            unsentSuppliers: rfq.suppliers.filter((s) => !s.sentAt && s.status !== "DECLINED").length,
            invitedSuppliers: rfq.suppliers.filter((s) => s.status === "INVITED").length,
            quotes: rfq.quotes.length,
            pendingPos: pendingPos.length,
            livePos,
            dueDate: dayKey(rfq.dueDate),
            duePassed,
          }} />
        </div>
      </div>

      <RfqSteps status={rfq.status} cancelReason={rfq.cancelReason} />

      {open && duePassed && (
        <div className="flex items-start gap-2 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800 ring-1 ring-amber-200">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          The quotation due date ({fmtDate(rfq.dueDate)}) has passed — compare the quotes received{canWrite ? " or extend the due date" : ""}.
        </div>
      )}
      {rfq.status === "AWARDED" && pendingPos.length > 0 && (
        <div className="flex items-start gap-2 rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-800 ring-1 ring-rose-200">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          {pendingPos.map((s) => s.party.name).join(", ")} won lines but {pendingPos.length === 1 ? "has" : "have"} no purchase order yet{canPurchase ? " — use “Create purchase orders”." : "."}
        </div>
      )}

      <Card>
        <DetailGrid items={[
          { label: "RFQ date", value: fmtDate(rfq.date) },
          { label: "Quotes due by", value: rfq.dueDate ? <span className={open && duePassed ? "text-rose-700" : ""}>{fmtDate(rfq.dueDate)}</span> : "Not set" },
          { label: "Requisition", value: rfq.requisition
            ? (linkable.has(`/requisitions/${rfq.requisition.id}`)
              ? <Link href={`/requisitions/${rfq.requisition.id}`} className="text-indigo-700 hover:underline">{rfq.requisition.number}</Link>
              : rfq.requisition.number)
            : "—" },
          { label: "Department", value: rfq.requisition?.department?.name ?? "—" },
          { label: "Created by", value: nameOf(rfq.createdById) },
          { label: "Sent on", value: rfq.sentAt ? fmtDateTime(rfq.sentAt) : "Not sent" },
          { label: "Responses", value: `${rfq.quotes.length} of ${rfq.suppliers.length} quoted${declined ? ` · ${declined} declined` : ""}` },
          { label: "Lowest landed (all lines)", value: lowest ? `${inr(lowest.landedTotal)} · ${lowest.partyName}` : "—" },
          ...(rfq.awardedAt ? [
            { label: "Awarded", value: `${fmtDateTime(rfq.awardedAt)} by ${nameOf(rfq.awardedById)}` },
            { label: "Award note", value: rfq.awardReason ?? "—" },
          ] : []),
          ...(rfq.closedAt ? [{ label: "Closed", value: fmtDateTime(rfq.closedAt) }] : []),
          ...(rfq.status === "CANCELLED" ? [{ label: "Cancel reason", value: rfq.cancelReason ?? "—" }] : []),
          ...(rfq.notes ? [{ label: "Internal notes", value: rfq.notes }] : []),
        ]} />
      </Card>

      <Card title={`Items (${rfq.lines.length})`}>
        <div className="overflow-x-auto rounded-lg ring-1 ring-slate-200">
          <table className="w-full border-collapse text-sm">
            <thead>
              <tr className="bg-slate-50 text-left text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                <th className="px-3 py-2">#</th>
                <th className="px-3 py-2">Item</th>
                <th className="px-3 py-2 text-right">Qty</th>
                <th className="px-3 py-2">Required by</th>
                <th className="px-3 py-2">Best offer (L1)</th>
                <th className="px-3 py-2">Awarded to</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 bg-white">
              {cmp.rows.map((row) => {
                const line = rfq.lines.find((l) => l.id === row.line.id)!;
                const best = row.offers.find((o) => o && o.quoteId === row.suggestedQuoteId);
                const bestQuote = best ? cmp.quotes.find((q) => q.quoteId === best.quoteId) : undefined;
                const won = row.offers.find((o) => o?.awarded);
                const wonQuote = won ? cmp.quotes.find((q) => q.quoteId === won.quoteId) : undefined;
                return (
                  <tr key={line.id} className="align-top">
                    <td className="px-3 py-2 text-xs text-slate-400">{row.lineNo}</td>
                    <td className="px-3 py-2">
                      {line.item ? <Link href={`/items/${line.item.id}`} className="font-medium text-slate-800 hover:text-indigo-700">{line.item.code}</Link> : <span className="text-xs font-semibold uppercase text-amber-700">free text</span>}
                      <div className="text-slate-700">{line.description}</div>
                      {line.specs && <div className="text-xs text-slate-500">{line.specs}</div>}
                      {!line.itemId && options && canWrite && rfqAllows(rfq.status, "linkItem") && (
                        <LinkItemButton rfqId={rfq.id} lineId={line.id} description={line.description} items={options.items} />
                      )}
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums">{Number(line.qty)} {line.uom ?? ""}</td>
                    <td className="px-3 py-2 text-xs text-slate-600">{line.requiredBy ? fmtDate(line.requiredBy) : "—"}</td>
                    <td className="px-3 py-2 text-xs">
                      {best && bestQuote ? <><b className="text-emerald-700">{inr(best.landedUnit)}</b>/unit · {bestQuote.partyName}{best.leadTimeDays !== null ? ` · ${best.leadTimeDays} d` : ""}</> : <span className="text-slate-400">no valid quote</span>}
                    </td>
                    <td className="px-3 py-2 text-xs">
                      {won && wonQuote ? (
                        <span className="inline-flex flex-wrap items-center gap-1"><Trophy className="h-3.5 w-3.5 text-amber-500" /><b>{wonQuote.partyName}</b> · {won.awardedQty ?? won.qty} @ {inr(won.netRate)}{won.rank !== 1 && won.awardReason ? <span className="italic text-slate-500"> — {won.awardReason}</span> : null}</span>
                      ) : <span className="text-slate-400">—</span>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </Card>

      <Card title={`Suppliers (${rfq.suppliers.length})`}>
        <SupplierPanel rfqId={rfq.id} status={rfq.status} rows={supplierRows} canWrite={canWrite}
          options={(options?.suppliers ?? []).map((s) => ({ id: s.id, code: s.code, name: s.name, city: s.city }))} />
      </Card>

      <Card title={`Quotes received (${rfq.quotes.length})`}
        actions={rfq.quotes.length > 0 ? <Link href={`/rfqs/${rfq.id}/compare`} className="text-xs font-medium text-indigo-700 hover:underline">Open comparison →</Link> : undefined}>
        {rfq.quotes.length === 0 ? (
          <div className="rounded-lg bg-slate-50 px-3 py-6 text-center text-sm text-slate-500">
            No quotes recorded yet.
            {canWrite && open && <> <Link href={`/rfqs/${rfq.id}/quotes/new`} className="font-medium text-indigo-700 hover:underline">Record the first quote</Link></>}
            {rfq.status === "DRAFT" && " Send the RFQ to the suppliers first."}
          </div>
        ) : (
          <div className="overflow-x-auto rounded-lg ring-1 ring-slate-200">
            <table className="w-full border-collapse text-sm">
              <thead>
                <tr className="bg-slate-50 text-left text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                  <th className="px-3 py-2">Quote</th>
                  <th className="px-3 py-2">Supplier</th>
                  <th className="px-3 py-2">Date</th>
                  <th className="px-3 py-2">Valid until</th>
                  <th className="px-3 py-2 text-right">Delivery</th>
                  <th className="px-3 py-2 text-right">Lines</th>
                  <th className="px-3 py-2 text-right">Landed (excl. GST)</th>
                  <th className="px-3 py-2 text-right">GST</th>
                  <th className="px-3 py-2 text-right">Total incl. GST</th>
                  <th className="px-3 py-2">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 bg-white">
                {rfq.quotes.map((q) => {
                  const s = cmp.quotes.find((x) => x.quoteId === q.id)!;
                  return (
                    <tr key={q.id} className="align-top hover:bg-slate-50/60">
                      <td className="px-3 py-2"><Link href={`/rfqs/${rfq.id}/quotes/${q.id}`} className="font-medium text-indigo-700 hover:underline">{q.number}</Link>{q.quoteRef && <div className="text-[11px] text-slate-500">ref {q.quoteRef}</div>}</td>
                      <td className="px-3 py-2">{q.party.name}{s.quoteId === cmp.lowestQuoteId && <span className="ml-1 rounded-full bg-emerald-600 px-1.5 py-0.5 text-[10px] font-semibold text-white">lowest</span>}</td>
                      <td className="px-3 py-2 text-xs">{fmtDate(q.quoteDate)}</td>
                      <td className="px-3 py-2 text-xs">{q.validUntil ? <span className={s.expired ? "font-semibold text-rose-700" : ""}>{fmtDate(q.validUntil)}{s.expired ? " · expired" : ""}</span> : "—"}</td>
                      <td className="px-3 py-2 text-right text-xs">{s.leadDays !== null ? `${s.leadDays} d` : "—"}</td>
                      <td className="px-3 py-2 text-right text-xs">{s.quotedLines} / {rfq.lines.length}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{inr(s.landedTotal)}</td>
                      <td className="px-3 py-2 text-right tabular-nums text-slate-500">{inr(s.taxAmount)}</td>
                      <td className="px-3 py-2 text-right font-medium tabular-nums">{inr(s.totalInclGst)}</td>
                      <td className="px-3 py-2">
                        <Badge status={q.status === "PARTIALLY_AWARDED" ? "PARTIAL_RECEIVED" : q.status === "AWARDED" ? "ACCEPTED" : q.status} label={QUOTE_STATUS_LABELS[q.status]} />
                        {q.rejectionReason && <div className="mt-1 max-w-[16rem] text-[11px] italic text-slate-500">{isManuallyRejected(q) ? q.rejectionReason : "not selected"}</div>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Terms sent to suppliers">
          {rfq.terms ? <p className="whitespace-pre-wrap text-sm text-slate-700">{rfq.terms}</p> : <p className="text-sm text-slate-400">No terms.</p>}
        </Card>
        <Card title="History">
          {history.length === 0 ? <p className="text-sm text-slate-400">No history yet.</p> : (
            <ol className="max-h-80 space-y-2 overflow-y-auto pr-1">
              {history.map((h) => (
                <li key={h.id} className="text-sm">
                  <span className="font-medium text-slate-800">{rfqHistoryLabel(h.action, h.entity)}</span>
                  {h.subject && <span className="text-slate-600"> — {h.subject}</span>}
                  <div className="text-[11px] text-slate-400">{fmtDateTime(h.at)} · {h.user}</div>
                </li>
              ))}
            </ol>
          )}
        </Card>
      </div>

      {/* The RFQ's own audit rows with their field changes; History above also merges supplier and quote events. */}
      <AuditHistory entity="Rfq" id={rfq.id} title="Audit trail" defaultOpen={false} />
    </div>
  );
}
