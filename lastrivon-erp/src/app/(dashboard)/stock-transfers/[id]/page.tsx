import Link from "next/link";
import { notFound } from "next/navigation";
import { AlertTriangle, ArrowRight, Info, ShieldCheck } from "lucide-react";
import { posInt } from "@/lib/api";
import { canOpen } from "@/lib/actionCenter";
import { requirePageAccess } from "@/lib/scoping";
import { Badge, LinkButton, PageHeader } from "@/components/ui";
import { DetailGrid } from "@/components/DocDetail";
import { StatusStepper } from "@/components/dc/StatusStepper";
import { AuditHistory } from "@/components/AuditHistory";
import { fmtDate, fmtDateTime, fmtMoney, fmtQty } from "@/lib/format";
import { transferView, type TransferView } from "@/server/api/stockTransfers";
import { TRANSFER_STATUS_LABELS, TRANSFER_STEPS, isBlockedKind } from "../_meta";
import { TransferActions } from "../_components/TransferActions";

export const dynamic = "force-dynamic";

const MOVEMENT_LABELS: Record<string, { label: string; tone: string }> = {
  TRANSFER_OUT: { label: "Transfer out", tone: "text-slate-700" },
  TRANSFER_IN: { label: "Transfer in", tone: "text-slate-700" },
  TRANSFER_CANCEL_IN: { label: "Cancel: back in", tone: "text-rose-700" },
  TRANSFER_CANCEL_OUT: { label: "Cancel: taken out", tone: "text-rose-700" },
};

/** A store of the transfer; its code links to the warehouse master only for a role that may open it. */
function StoreCell({ w, role }: { w: TransferView["from"]; role: string }) {
  const href = `/warehouses/${w.id}`;
  return (
    <span>
      {canOpen(role, href) ? <Link href={href} className="text-indigo-700 hover:underline">{w.code}</Link> : w.code}
      <span className="ml-1 text-xs font-normal text-slate-500">{w.name}</span>
      <span className={`ml-1 text-xs font-normal ${isBlockedKind(w.kind) ? "text-amber-700" : "text-slate-400"}`}>· {w.kindLabel}</span>
      {!w.isActive && <span className="ml-1 text-xs font-normal text-rose-600">· inactive</span>}
    </span>
  );
}

export default async function StockTransferDetail({
  params, searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const user = await requirePageAccess("stock-transfers");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  let st: TransferView | null = null;
  try {
    st = await transferView(recordId, user);
  } catch (e) {
    // A work order outside a scoped role's reach reads as "not found", like the API's 403.
    if (e instanceof Response) notFound();
    throw e;
  }
  if (!st) notFound();
  const sp = await searchParams;
  const notice = typeof sp.notice === "string" ? sp.notice.slice(0, 400) : "";

  const draft = st.status === "DRAFT";
  const posted = st.status === "POSTED";
  const f = st.flags;
  const terminal = st.status === "CANCELLED" ? { label: "Cancelled", note: st.cancelReason ?? undefined } : null;
  const inactive = [st.from, st.to].filter((w) => !w.isActive);
  const showStock = draft;

  return (
    <div>
      <PageHeader title={`Stock Transfer ${st.number}`}
        subtitle={`${st.from.code} → ${st.to.code} · ${fmtDate(st.date)} · ${st.totals.lines} line${st.totals.lines === 1 ? "" : "s"}, ${fmtQty(st.totals.qty)} units`}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <TransferActions id={st.id} number={st.number} status={st.status} fromCode={st.from.code} toCode={st.to.code}
              totalQty={st.totals.qty} canEdit={f.canEdit} canPost={f.canPost} canCancel={f.canCancel} />
            <LinkButton href="/stock-transfers" label="All transfers" variant="secondary" />
          </div>
        } />

      {notice && (
        <p role="alert" className="mb-4 rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-900 ring-1 ring-amber-200">{notice}</p>
      )}
      {draft && f.needsSignoff && (
        <div className="mb-4 flex items-start gap-2 rounded-lg bg-amber-50 px-4 py-3 text-sm text-amber-900 ring-1 ring-amber-200">
          <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <p>
            Stock leaves the {st.from.kindLabel.toLowerCase()} ({st.from.code}): posting needs the QC sign-off right.
            {f.hasSignoff ? " You hold it — check the reason and post." : " Only a QC sign-off holder can edit or post it."}
          </p>
        </div>
      )}
      {posted && f.cancelNeedsSignoff && !f.hasSignoff && (
        <div className="mb-4 flex items-start gap-2 rounded-lg bg-slate-50 px-4 py-3 text-sm text-slate-700 ring-1 ring-slate-200">
          <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <p>Cancelling this transfer takes the stock back out of the {st.to.kindLabel.toLowerCase()} ({st.to.code}), so only a QC sign-off holder can cancel it.</p>
        </div>
      )}
      {(draft || posted) && inactive.length > 0 && (
        <div className="mb-4 flex items-start gap-2 rounded-lg bg-rose-50 px-4 py-3 text-sm text-rose-800 ring-1 ring-rose-200">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <p>
            {inactive.map((w) => w.code).join(" and ")} {inactive.length === 1 ? "is" : "are"} inactive:
            {draft ? " posting fails until it is reactivated (or cancel this draft)." : " cancelling fails until it is reactivated."}
          </p>
        </div>
      )}
      {st.shortages.length > 0 && (
        <div className="mb-4 flex items-start gap-2 rounded-lg bg-rose-50 px-4 py-3 text-sm text-rose-800 ring-1 ring-rose-200">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <p>Not enough stock now: {st.shortages.join("; ")}. Posting fails until the stock is there.</p>
        </div>
      )}

      <div className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
        <div className="mb-5">
          <StatusStepper steps={TRANSFER_STEPS} current={st.status} terminal={terminal} />
        </div>
        <DetailGrid items={[
          { label: "Status", value: <Badge status={st.status} label={TRANSFER_STATUS_LABELS[st.status]} /> },
          { label: "Date", value: fmtDate(st.date) },
          { label: "From", value: <StoreCell w={st.from} role={user.role} /> },
          { label: "To", value: <StoreCell w={st.to} role={user.role} /> },
          { label: "Reason", value: st.reason || "-" },
          { label: "Work order", value: st.jobcard ? <Link href={`/jobcards/${st.jobcard.id}`} className="text-indigo-700 hover:underline">{st.jobcard.number}</Link> : "-" },
          { label: "Project", value: st.project ? <span>{st.project.code} <span className="text-xs font-normal text-slate-500">{st.project.name}</span></span> : "-" },
          { label: "Stock value moved", value: <span title="At today's unit values; informational, no journal is posted">{fmtMoney(st.totals.value)}</span> },
          { label: "Created by", value: `${st.createdByName ?? "-"} · ${fmtDateTime(st.createdAt)}` },
          ...(st.postedAt ? [{ label: "Posted by", value: `${st.postedByName ?? "-"} · ${fmtDateTime(st.postedAt)}` }] : []),
          ...(st.cancelledAt ? [{ label: "Cancelled", value: fmtDateTime(st.cancelledAt) }] : []),
          ...(st.cancelReason ? [{ label: "Cancel reason", value: st.cancelReason }] : []),
        ]} />

        <div className="mt-6 overflow-x-auto rounded-lg ring-1 ring-slate-200">
          <table className="w-full border-collapse text-sm">
            <thead>
              <tr className="bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
                <th className="px-3 py-2 text-left font-semibold">Item</th>
                <th className="px-3 py-2 text-right font-semibold">Qty moved</th>
                {showStock && <th className="px-3 py-2 text-right font-semibold">In {st.from.code} now</th>}
                {showStock && <th className="px-3 py-2 text-right font-semibold">Reserved there</th>}
                {showStock && <th className="px-3 py-2 text-right font-semibold">In {st.to.code} now</th>}
                <th className="px-3 py-2 text-right font-semibold">Unit value</th>
                <th className="px-3 py-2 text-right font-semibold">Value</th>
                <th className="px-3 py-2 text-left font-semibold">Notes</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {st.lines.map((l) => {
                const short = showStock && l.onHandFrom + 0.0005 < l.qty;
                return (
                  <tr key={l.id}>
                    <td className="px-3 py-2">
                      <Link href={`/items/${l.itemId}`} className="font-medium text-indigo-700 hover:underline">{l.code}</Link>
                      <span className="ml-1.5 text-slate-500">{l.name}</span>
                    </td>
                    <td className="px-3 py-2 text-right font-medium tabular-nums">{fmtQty(l.qty)}{l.uom ? ` ${l.uom}` : ""}</td>
                    {showStock && <td className={`px-3 py-2 text-right tabular-nums ${short ? "font-semibold text-rose-700" : "text-slate-600"}`}>{fmtQty(l.onHandFrom)}</td>}
                    {showStock && <td className={`px-3 py-2 text-right tabular-nums ${l.reservedFrom > 0 ? "text-amber-700" : "text-slate-400"}`}>{fmtQty(l.reservedFrom)}</td>}
                    {showStock && <td className="px-3 py-2 text-right tabular-nums text-slate-600">{fmtQty(l.onHandTo)}</td>}
                    <td className="px-3 py-2 text-right tabular-nums text-slate-600">{fmtMoney(l.rate)}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{fmtMoney(l.value)}</td>
                    <td className="px-3 py-2 text-xs text-slate-500">{l.notes ?? ""}</td>
                  </tr>
                );
              })}
            </tbody>
            <tfoot>
              <tr className="bg-slate-50 font-semibold">
                <td className="px-3 py-2">Total</td>
                <td className="px-3 py-2 text-right tabular-nums">{fmtQty(st.totals.qty)}</td>
                {showStock && <td colSpan={3} />}
                <td />
                <td className="px-3 py-2 text-right tabular-nums">{fmtMoney(st.totals.value)}</td>
                <td />
              </tr>
            </tfoot>
          </table>
        </div>
      </div>

      <div className="mt-5 grid grid-cols-1 gap-5 lg:grid-cols-3">
        <div className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200 lg:col-span-2">
          <h2 className="mb-3 text-sm font-semibold text-slate-800">Stock movements</h2>
          {st.ledger.length === 0 ? (
            <p className="text-sm text-slate-500">{draft ? "Not posted yet: no stock has moved." : "No stock movements: the draft was cancelled before posting."}</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-[11px] uppercase tracking-wide text-slate-400">
                    <th className="py-1 text-left font-medium">Date</th>
                    <th className="py-1 text-left font-medium">Movement</th>
                    <th className="py-1 text-left font-medium">Item</th>
                    <th className="py-1 text-left font-medium">Store</th>
                    <th className="py-1 text-right font-medium">In</th>
                    <th className="py-1 text-right font-medium">Out</th>
                    <th className="py-1 text-right font-medium">Balance</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {st.ledger.map((r) => {
                    const m = MOVEMENT_LABELS[r.refType] ?? { label: r.refType, tone: "text-slate-700" };
                    return (
                      <tr key={r.id}>
                        <td className="py-1.5">{fmtDate(r.date)}</td>
                        <td className={`py-1.5 ${m.tone}`}>{m.label}</td>
                        <td className="py-1.5">{r.itemCode}</td>
                        <td className="py-1.5">{r.warehouseCode}</td>
                        <td className="py-1.5 text-right tabular-nums">{r.qtyIn ? fmtQty(r.qtyIn) : ""}</td>
                        <td className="py-1.5 text-right tabular-nums">{r.qtyOut ? fmtQty(r.qtyOut) : ""}</td>
                        <td className="py-1.5 text-right tabular-nums">{fmtQty(r.balance)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
        <div className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
          <h2 className="mb-3 text-sm font-semibold text-slate-800">Accounting</h2>
          <p className="flex items-start gap-1.5 text-sm text-slate-600">
            <Info className="mt-0.5 h-4 w-4 shrink-0 text-slate-400" aria-hidden="true" />
            <span>
              No journal. Both stores belong to the same GST registration, so the stock value stays in the Stock account;
              only the quantity per store changes <ArrowRight className="inline h-3 w-3" aria-hidden="true" /> see the movements.
            </span>
          </p>
        </div>
      </div>

      <AuditHistory entity="StockTransfer" id={st.id} className="mt-4" />
    </div>
  );
}
