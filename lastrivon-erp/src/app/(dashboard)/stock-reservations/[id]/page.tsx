import Link from "next/link";
import { notFound } from "next/navigation";
import { Info } from "lucide-react";
import { requirePageAccess } from "@/lib/scoping";
import { HttpError, posInt } from "@/lib/api";
import { canOpen } from "@/lib/actionCenter";
import { fmtDateTime, fmtQty } from "@/lib/format";
import { PageHeader, Badge, LinkButton } from "@/components/ui";
import { AuditHistory } from "@/components/AuditHistory";
import { DetailGrid, LineTable } from "@/components/DocDetail";
import { StatusStepper } from "@/components/dc/StatusStepper";
import { getReservationData } from "@/server/api/reservations";
import { PostActionButton } from "../_components/PostActionButton";

export const dynamic = "force-dynamic";

const STEPS = [
  { key: "ACTIVE", label: "Active" },
  { key: "CONSUMED", label: "Consumed" },
];
const linkCls = "text-indigo-700 hover:underline";

export default async function StockReservationDetail({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("stock-reservations");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  let r: Awaited<ReturnType<typeof getReservationData>>;
  try {
    r = await getReservationData(recordId, user);
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) notFound();
    if (e instanceof Response && e.status === 403) {
      return (
        <div className="rounded-xl bg-white p-10 text-center shadow-sm ring-1 ring-slate-200">
          <p className="text-sm font-medium text-slate-700">This reservation belongs to a work order that is not assigned to you</p>
          <div className="mt-4 flex justify-center"><LinkButton href="/stock-reservations" label="Back to reservations" variant="secondary" /></div>
        </div>
      );
    }
    throw e;
  }
  const uom = r.uom ? ` ${r.uom}` : "";
  const terminal = r.status === "RELEASED" ? { label: "Released", note: r.releaseReason ?? undefined } : null;
  // Links to other modules only for a viewer who may open them (a Department Head reads reservations,
  // but not the stock availability view or sales orders).
  const atpHref = `/stock/availability?itemId=${r.itemId}`;
  const refOpen = canOpen(user.role, r.refHref);

  return (
    <div className="space-y-5">
      <PageHeader
        title={`Reservation #${r.id}`}
        subtitle={`${r.itemCode} · ${r.itemName} — ${r.refTypeLabel.toLowerCase()} ${r.refLabel}`}
        actions={
          <div className="flex flex-wrap items-start gap-2">
            {r.canRelease && (
              <PostActionButton
                label="Release"
                endpoint={`/api/stock-reservations/${r.id}/release`}
                variant="danger"
                testId="reservation-release"
                reason={{
                  title: `Release reservation #${r.id}?`,
                  message: `${fmtQty(r.openQty)}${uom} of ${r.itemCode} becomes available to other documents again. This cannot be undone — hold it again if needed.`,
                  confirmLabel: "Release stock",
                  placeholder: "e.g. Sample order cancelled by the customer",
                }}
              />
            )}
            <LinkButton href="/stock-reservations" label="All reservations" variant="secondary" />
          </div>
        }
      />

      <div className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
        <StatusStepper steps={STEPS} current={r.status} terminal={terminal} />
        {r.releaseBlockedReason && (
          <p className="mt-4 flex items-start gap-2 rounded-md bg-sky-50 px-3 py-2 text-sm text-sky-800 ring-1 ring-sky-200">
            <Info className="mt-0.5 h-4 w-4 shrink-0" /> {r.releaseBlockedReason}.
          </p>
        )}
        {r.status === "CONSUMED" && (
          <p className="mt-4 rounded-md bg-emerald-50 px-3 py-2 text-sm text-emerald-800 ring-1 ring-emerald-200">
            Fully used — the reserved material was issued against {r.refLabel}.
          </p>
        )}
      </div>

      <div className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
        <div className="mb-4 flex items-center gap-2">
          <Badge status={r.status} />
          <Badge status="PLAIN" label={r.refTypeLabel} />
        </div>
        <DetailGrid items={[
          { label: "Item", value: <Link href={`/items/${r.itemId}`} className={linkCls}>{r.itemCode} · {r.itemName}</Link> },
          { label: "Store", value: r.warehouseCode ?? "Any store (met from any available store)" },
          { label: "Reserved", value: `${fmtQty(r.qty)}${uom}` },
          { label: "Used", value: `${fmtQty(r.consumedQty)}${uom}` },
          { label: "Open", value: `${fmtQty(r.openQty)}${uom}` },
          { label: "Held for", value: r.refHref && refOpen ? <Link href={r.refHref} className={linkCls}>{r.refLabel}</Link> : r.refLabel },
          { label: "Project", value: r.projectId ? <Link href={`/pm/projects/${r.projectId}`} className={linkCls}>{r.projectCode ?? `#${r.projectId}`}</Link> : "-" },
          { label: "Reserved by", value: `${r.createdBy ?? "-"} · ${fmtDateTime(r.createdAt)}` },
          ...(r.releasedAt ? [{ label: "Released", value: `${fmtDateTime(r.releasedAt)}${r.releaseReason ? ` — ${r.releaseReason}` : ""}` }] : []),
        ]} />
        {r.notes && <p className="mt-4 whitespace-pre-line rounded-lg bg-slate-50 px-3 py-2 text-sm text-slate-600"><b className="text-slate-700">Notes:</b> {r.notes}</p>}
      </div>

      <div className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
        <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-sm font-semibold text-slate-800">{r.itemCode} availability now</h2>
          {canOpen(user.role, atpHref) && <Link href={atpHref} className="text-xs text-indigo-700 hover:underline">Full availability view</Link>}
        </div>
        <div className="mb-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
          {[
            { label: "Physical (stores)", value: r.atp.physical },
            { label: "Held lots", value: r.atp.held },
            { label: "Reserved (all)", value: r.atp.reserved },
            { label: "Available to promise", value: r.atp.atp },
          ].map((k) => (
            <div key={k.label} className="rounded-lg bg-slate-50 p-3 ring-1 ring-slate-200">
              <div className="text-[11px] font-medium uppercase tracking-wide text-slate-400">{k.label}</div>
              <div className={`mt-1 text-lg font-semibold tabular-nums ${k.label.startsWith("Available") && k.value < 0 ? "text-rose-700" : "text-slate-800"}`}>{fmtQty(k.value)}{uom}</div>
            </div>
          ))}
        </div>
        {r.atp.warehouses.length > 0 && (
          <LineTable
            columns={[{ label: "Store" }, { label: "Physical" }, { label: "Reserved" }, { label: "Available" }]}
            rows={r.atp.warehouses.map((w) => ({
              key: w.code,
              cells: [
                <span key="w">{w.code} · {w.name}{!w.nettable && <span className="ml-1 text-[11px] text-slate-400">(not available stock)</span>}</span>,
                fmtQty(w.physical),
                fmtQty(w.reserved),
                <span key="a" className={w.atp < 0 ? "text-rose-700" : ""}>{fmtQty(w.atp)}</span>,
              ],
            }))}
          />
        )}
      </div>

      <AuditHistory entity="StockReservation" id={r.id} />
    </div>
  );
}
