import Link from "next/link";
import { notFound } from "next/navigation";
import { AlertTriangle, ShieldCheck } from "lucide-react";
import { posInt } from "@/lib/api";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { prisma } from "@/lib/db";
import { Badge, PageHeader } from "@/components/ui";
import { AuditHistory } from "@/components/AuditHistory";
import { DetailGrid } from "@/components/DocDetail";
import { DocActions } from "@/components/DocActions";
import { StatusStepper } from "@/components/dc/StatusStepper";
import { WAREHOUSE_KIND_LABELS, type WarehouseKindKey } from "@/lib/warehouseKind";
import { fmtDate, fmtDateTime, fmtMoney, fmtQty } from "@/lib/format";
import { stockEntryView } from "@/server/api/stockEntryFlow";
import { ADJUST_REASON_LABELS, STOCK_ENTRY_STATUS_LABELS, STOCK_ENTRY_TYPE_LABELS, stockEntrySteps } from "../_meta";
import { StockEntryReasonActions } from "./ReasonActions";

export const dynamic = "force-dynamic";

const kindLabel = (kind: string) => WAREHOUSE_KIND_LABELS[kind as WarehouseKindKey] ?? kind;
const signed = (n: number) => `${n > 0 ? "+" : ""}${fmtQty(n)}`;

export default async function StockEntryDetail({
  params, searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const user = await requirePageAccess("stock-entries");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const se = await stockEntryView(recordId, user);
  if (!se) notFound();
  const sp = await searchParams;
  const notice = typeof sp.notice === "string" ? sp.notice.slice(0, 300) : "";

  const userIds = [se.createdById, se.approvedById].filter((x): x is number => typeof x === "number");
  const people = new Map(
    (userIds.length ? await prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } }) : [])
      .map((u) => [u.id, u.name]),
  );
  const itemIds = [...new Set(se.ledger.map((r) => r.itemId))];
  const ledgerItems = new Map(
    (itemIds.length ? await prisma.item.findMany({ where: { id: { in: itemIds } }, select: { id: true, code: true } }) : [])
      .map((i) => [i.id, i.code]),
  );
  const whIds = [...new Set(se.ledger.map((r) => r.warehouseId))];
  const ledgerWh = new Map(
    (whIds.length ? await prisma.warehouse.findMany({ where: { id: { in: whIds } }, select: { id: true, code: true } }) : [])
      .map((w) => [w.id, w.code]),
  );

  // Flags come from stockEntryActions (role + DB-fresh grant + flag); the role check is repeated here
  // so no button shows for a read-only role even if the flags change.
  const canWrite = can(user.role, "stock-entries", "write");
  const canRead = can(user.role, "stock-entries", "read");
  const f = {
    ...se.allowedActions,
    post: canWrite && se.allowedActions.post,
    submit: canWrite && se.allowedActions.submit,
    cancel: canWrite && se.allowedActions.cancel,
    approve: canRead && se.allowedActions.approve,
    reject: canRead && se.allowedActions.reject,
  };
  // `posted`: the entry wrote stock movements (a withdrawn draft never did); `open`: it may still post.
  const posted = se.posted;
  const open = se.status === "DRAFT" || se.status === "PENDING_APPROVAL";
  const atPostedRates = se.valueBasis === "POSTED";
  const valueLabel = posted ? (atPostedRates ? "Stock value" : "Stock value (estimate)") : open ? "Estimated value" : "Value (never posted)";
  const withApproval = f.needsApproval || se.submittedAt !== null || se.approvedById !== null;
  const terminal = se.status === "REJECTED"
    ? { label: "Rejected", note: se.rejectReason ?? undefined }
    : se.status === "CANCELLED"
      ? { label: "Cancelled", note: se.cancelReason ?? undefined }
      : null;
  const shortages = se.lines.filter((l) => l.onHand !== null && l.onHand + l.qty < 0);
  const reasonText = se.reasonCode ? ADJUST_REASON_LABELS[se.reasonCode] : se.type === "OPENING" ? "-" : "Not recorded";

  return (
    <div>
      <PageHeader title={`Stock Entry ${se.number}`}
        subtitle={`${STOCK_ENTRY_TYPE_LABELS[se.type]} · ${se.warehouse.name}${se.reasonCode ? ` · ${ADJUST_REASON_LABELS[se.reasonCode]}` : ""}`}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <StockEntryReasonActions id={se.id} number={se.number} canReject={f.reject} canCancel={f.cancel} posted={se.status === "POSTED"} />
            <DocActions backHref="/stock-entries" actions={[
              { label: "Post to ledger", endpoint: `/api/stock-entries/${se.id}/post`, variant: "primary", hidden: !f.post,
                confirm: `Post ${se.number}? Movements write to the stock ledger.` },
              { label: "Submit for approval", endpoint: `/api/stock-entries/${se.id}/submit`, variant: "primary", hidden: !f.submit,
                confirm: `Submit ${se.number} for approval? It posts when an approver approves it.` },
              { label: "Approve and post", endpoint: `/api/stock-entries/${se.id}/approve`, variant: "success", hidden: !f.approve,
                confirm: `Approve ${se.number}? Its movements write to the stock ledger and the adjustment journal is posted. This cannot be undone except by cancelling it.` },
            ]} />
          </div>
        } />

      {notice && (
        <p role="alert" className="mb-4 rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-900 ring-1 ring-amber-200">{notice}</p>
      )}
      {se.status === "DRAFT" && f.needsApproval && (
        <div className="mb-4 flex items-start gap-2 rounded-lg bg-amber-50 px-4 py-3 text-sm text-amber-900 ring-1 ring-amber-200">
          <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <p>Adjustments need approval. Submit this entry; an approver with the stock-entry approval right posts it.</p>
        </div>
      )}
      {se.status === "PENDING_APPROVAL" && (
        <div className="mb-4 flex items-start gap-2 rounded-lg bg-indigo-50 px-4 py-3 text-sm text-indigo-900 ring-1 ring-indigo-200">
          <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <p>
            Waiting for approval{se.submittedAt ? ` since ${fmtDateTime(se.submittedAt)}` : ""}.
            {f.ownEntry ? " You created this adjustment, so another approver must approve or reject it." : ""}
            {!f.approver ? " An approver with the stock-entry approval right posts or rejects it." : ""}
          </p>
        </div>
      )}
      {shortages.length > 0 && (
        <div className="mb-4 flex items-start gap-2 rounded-lg bg-rose-50 px-4 py-3 text-sm text-rose-800 ring-1 ring-rose-200">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <p>Not enough stock now for {shortages.map((l) => `${l.item.code} (${fmtQty(l.onHand ?? 0)} on hand, removes ${fmtQty(-l.qty)})`).join(", ")}. Posting will fail until the stock is there.</p>
        </div>
      )}

      <div className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
        <div className="mb-5">
          <StatusStepper steps={stockEntrySteps(withApproval)} current={se.status} terminal={terminal} />
        </div>
        <DetailGrid items={[
          { label: "Status", value: <Badge status={se.status} label={STOCK_ENTRY_STATUS_LABELS[se.status]} /> },
          { label: "Type", value: STOCK_ENTRY_TYPE_LABELS[se.type] },
          { label: "Reason", value: reasonText },
          { label: "Date", value: fmtDate(se.date) },
          { label: "Warehouse", value: <span>{se.warehouse.name} <span className="text-xs font-normal text-slate-400">{se.warehouse.code} · {kindLabel(se.warehouse.kind)}</span></span> },
          { label: "Created by", value: se.createdById ? people.get(se.createdById) ?? `User #${se.createdById}` : "-" },
          { label: valueLabel, value: <span className={se.value < 0 ? "text-rose-700" : se.value > 0 ? "text-emerald-700" : ""}>{fmtMoney(se.value)}</span> },
          ...(se.submittedAt ? [{ label: "Submitted", value: fmtDateTime(se.submittedAt) }] : []),
          ...(se.approvedById ? [{ label: "Approved by", value: `${people.get(se.approvedById) ?? `User #${se.approvedById}`}${se.approvedAt ? ` · ${fmtDateTime(se.approvedAt)}` : ""}` }] : []),
          ...(se.rejectReason ? [{ label: "Rejected because", value: se.rejectReason }] : []),
          ...(se.cancelledAt ? [{ label: "Cancelled", value: fmtDateTime(se.cancelledAt) }] : []),
          ...(se.cancelReason ? [{ label: "Cancel reason", value: se.cancelReason }] : []),
        ]} />

        <div className="mt-6 overflow-x-auto rounded-lg ring-1 ring-slate-200">
          <table className="w-full border-collapse text-sm">
            <thead>
              <tr className="bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
                <th className="px-3 py-2 text-left font-semibold">Item</th>
                <th className="px-3 py-2 text-right font-semibold">Change</th>
                {open && <th className="px-3 py-2 text-right font-semibold">On hand now</th>}
                <th className="px-3 py-2 text-right font-semibold">Rate entered</th>
                <th className="px-3 py-2 text-right font-semibold">{atPostedRates ? "Valued at" : "Est. rate"}</th>
                <th className="px-3 py-2 text-right font-semibold">Value</th>
                <th className="px-3 py-2 text-left font-semibold">Notes</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {se.lines.map((l) => {
                const rate = l.postedRate ?? (l.qty !== 0 ? Math.abs(l.value / l.qty) : 0);
                return (
                  <tr key={l.id}>
                    <td className="px-3 py-2">
                      <Link href={`/items/${l.item.id}`} className="font-medium text-indigo-700 hover:underline">{l.item.code}</Link>
                      <span className="ml-1.5 text-slate-500">{l.item.name}</span>
                    </td>
                    <td className={`px-3 py-2 text-right tabular-nums font-medium ${l.qty < 0 ? "text-rose-700" : "text-emerald-700"}`}>
                      {signed(l.qty)}{l.item.uom ? ` ${l.item.uom}` : ""}
                    </td>
                    {open && (
                      <td className={`px-3 py-2 text-right tabular-nums ${l.onHand !== null && l.onHand + l.qty < 0 ? "font-semibold text-rose-700" : "text-slate-600"}`}>
                        {l.onHand === null ? "-" : fmtQty(l.onHand)}
                      </td>
                    )}
                    <td className="px-3 py-2 text-right tabular-nums text-slate-600">{l.rate === null ? "-" : fmtMoney(l.rate)}</td>
                    <td className="px-3 py-2 text-right tabular-nums text-slate-600">{fmtMoney(rate)}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{fmtMoney(l.value)}</td>
                    <td className="px-3 py-2 text-xs text-slate-500">{l.notes ?? ""}</td>
                  </tr>
                );
              })}
            </tbody>
            <tfoot>
              <tr className="bg-slate-50 font-semibold">
                <td className="px-3 py-2" colSpan={open ? 5 : 4}>Net value{atPostedRates ? "" : " (estimate at today's rates)"}</td>
                <td className="px-3 py-2 text-right tabular-nums">{fmtMoney(se.value)}</td>
                <td />
              </tr>
            </tfoot>
          </table>
        </div>
        {se.notes && <p className="mt-3 whitespace-pre-line text-sm text-slate-500">{se.notes}</p>}
      </div>

      {(se.ledger.length > 0 || se.journals.length > 0) && (
        <div className="mt-5 grid grid-cols-1 gap-5 lg:grid-cols-3">
          <div className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200 lg:col-span-2">
            <h2 className="mb-3 text-sm font-semibold text-slate-800">Stock movements</h2>
            {se.ledger.length === 0 ? <p className="text-sm text-slate-500">No stock movements.</p> : (
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-[11px] uppercase tracking-wide text-slate-400">
                    <th className="py-1 text-left font-medium">Date</th>
                    <th className="py-1 text-left font-medium">Movement</th>
                    <th className="py-1 text-left font-medium">Item</th>
                    <th className="py-1 text-left font-medium">Warehouse</th>
                    <th className="py-1 text-right font-medium">In</th>
                    <th className="py-1 text-right font-medium">Out</th>
                    <th className="py-1 text-right font-medium">Balance</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {se.ledger.map((r) => (
                    <tr key={r.id}>
                      <td className="py-1.5">{fmtDate(r.date)}</td>
                      <td className="py-1.5">{r.refType === "STOCK_ENTRY_CANCEL" ? <span className="text-rose-700">Cancellation</span> : "Posting"}</td>
                      <td className="py-1.5">{ledgerItems.get(r.itemId) ?? `#${r.itemId}`}</td>
                      <td className="py-1.5">{ledgerWh.get(r.warehouseId) ?? `#${r.warehouseId}`}</td>
                      <td className="py-1.5 text-right tabular-nums">{r.qtyIn ? fmtQty(r.qtyIn) : ""}</td>
                      <td className="py-1.5 text-right tabular-nums">{r.qtyOut ? fmtQty(r.qtyOut) : ""}</td>
                      <td className="py-1.5 text-right tabular-nums">{fmtQty(r.balance)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
          <div className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
            <h2 className="mb-3 text-sm font-semibold text-slate-800">Journals</h2>
            {se.journals.length === 0 ? (
              <p className="text-sm text-slate-500">
                {!posted ? "Not posted: no journal." : atPostedRates ? "No journal: the movements had no value." : "No journal was posted for this entry."}
              </p>
            ) : (
              <ul className="space-y-2 text-sm">
                {se.journals.map((j) => (
                  <li key={j.id} className="flex items-center justify-between gap-2">
                    <span>
                      <Link href={`/journals/${j.id}`} className="font-medium text-indigo-700 hover:underline">{j.number}</Link>
                      <span className="ml-1.5 text-xs text-slate-500">{fmtDate(j.date)}{j.reversal ? " · reversal" : ""}</span>
                    </span>
                    <Badge status={j.status} />
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}

      <AuditHistory entity="StockEntry" id={se.id} className="mt-5" />
    </div>
  );
}
