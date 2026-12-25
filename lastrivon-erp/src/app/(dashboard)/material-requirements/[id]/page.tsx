import Link from "next/link";
import { notFound } from "next/navigation";
import { AlertTriangle, Info } from "lucide-react";
import { requirePageAccess } from "@/lib/scoping";
import { HttpError, posInt } from "@/lib/api";
import { can } from "@/lib/permissions";
import { fmtDate, fmtDateTime, fmtQty } from "@/lib/format";
import { PageHeader, Badge, LinkButton } from "@/components/ui";
import { AuditHistory } from "@/components/AuditHistory";
import { DetailGrid, LineTable } from "@/components/DocDetail";
import { StatusStepper } from "@/components/dc/StatusStepper";
import { PLANNING_RELEASED_REASON } from "@/lib/materialRequirements";
import { getRequirementData, type RequirementDetail } from "@/server/api/materialRequirements";
import { PostActionButton } from "../../stock-reservations/_components/PostActionButton";

export const dynamic = "force-dynamic";

const STEPS = [
  { key: "OPEN", label: "Open" },
  { key: "PARTIALLY_ISSUED", label: "Partly issued" },
  { key: "ISSUED", label: "Issued" },
];
const linkCls = "text-indigo-700 hover:underline";

export default async function MaterialRequirementDetail({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("material-requirements");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  let mr: RequirementDetail;
  try {
    mr = await getRequirementData(recordId, user);
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) notFound();
    if (e instanceof Response && e.status === 403) {
      return (
        <div className="rounded-xl bg-white p-10 text-center shadow-sm ring-1 ring-slate-200">
          <p className="text-sm font-medium text-slate-700">This requirement belongs to a work order that is not assigned to you</p>
          <div className="mt-4 flex justify-center"><LinkButton href="/material-requirements" label="Back to requirements" variant="secondary" /></div>
        </div>
      );
    }
    throw e;
  }

  const terminal = mr.status === "CANCELLED"
    ? { label: "Cancelled", note: mr.cancelReason ?? undefined }
    : mr.status === "CLOSED"
      ? { label: "Closed", note: mr.cancelReason ?? undefined }
      : null;
  const shortLines = mr.lines.filter((l) => l.shortQty > 0.0005);
  const seeJobcard = can(user.role, "jobcards", "read");
  const seeIndents = can(user.role, "requisitions", "read");
  const a = mr.actions;
  const forLabel = mr.jobcard
    ? <>{seeJobcard ? <Link href={`/jobcards/${mr.jobcard.id}`} className={linkCls}>{mr.jobcard.number}</Link> : mr.jobcard.number} <span className="text-xs text-slate-500">({mr.jobcard.status.toLowerCase().replace(/_/g, " ")})</span></>
    : mr.project ? <>Project <Link href={`/pm/projects/${mr.project.id}`} className={linkCls}>{mr.project.code}</Link></> : "Stores (no work order)";

  return (
    <div className="space-y-5">
      <PageHeader
        title={`Material Requirement ${mr.number}`}
        subtitle={`${mr.sourceLabel} · ${mr.bom ? `${mr.bom.itemCode} · ${mr.bom.itemName} × ${fmtQty(mr.qty)}${mr.bom.uom ? ` ${mr.bom.uom}` : ""}` : `× ${fmtQty(mr.qty)}`}`}
        actions={
          <div className="flex flex-wrap items-start gap-2">
            {a.reserve && (
              <PostActionButton
                label="Reserve stock"
                endpoint={`/api/material-requirements/${mr.id}/reserve`}
                variant="primary"
                testId="mr-reserve"
                confirm={`Reserve the available stock for ${mr.number}? Other documents can no longer use it.`}
                summary="reserve"
              />
            )}
            {a.raiseIndent && (
              <PostActionButton
                label="Raise shortage indent"
                endpoint={`/api/material-requirements/${mr.id}/raise-indent`}
                variant="secondary"
                testId="mr-raise-indent"
                confirm={`Raise a purchase requisition for what ${mr.number} is short of? It goes to the indent approvers.`}
                summary="indent"
              />
            )}
            {a.cancel && (
              <PostActionButton
                label={a.cancelLabel === "Close" ? "Close requirement" : "Cancel requirement"}
                endpoint={`/api/material-requirements/${mr.id}/cancel`}
                variant="danger"
                testId="mr-cancel"
                reason={{
                  title: `${a.cancelLabel} ${mr.number}?`,
                  message: a.cancelLabel === "Close"
                    ? "What was issued stays issued. Its reservations are released and its open shortage indent is withdrawn."
                    : "Its reservations are released and its open shortage indent is withdrawn. This cannot be undone.",
                  confirmLabel: a.cancelLabel === "Close" ? "Close it" : "Cancel it",
                  placeholder: "e.g. Work order postponed to next month",
                }}
              />
            )}
            <LinkButton href="/material-requirements" label="All requirements" variant="secondary" />
          </div>
        }
      />

      <div className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
        <StatusStepper steps={STEPS} current={mr.status} terminal={terminal} />
        {mr.planning && (mr.status === "OPEN" || (mr.status === "CLOSED" && mr.cancelReason === PLANNING_RELEASED_REASON)) && (
          <p className="mt-4 flex items-start gap-2 rounded-md bg-sky-50 px-3 py-2 text-sm text-sky-800 ring-1 ring-sky-200">
            <Info className="mt-0.5 h-4 w-4 shrink-0" />
            <span>
              Planning requirement from the approval of BOM {mr.bom?.code}. Nothing is reserved against it: each work order of the project
              raises its own requirement when it is released, and the short column here shows the part not yet released.
            </span>
          </p>
        )}
        {a.workOrderClosed && (
          <p className="mt-4 flex items-start gap-2 rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-800 ring-1 ring-amber-200">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{a.workOrderClosed}.</span>
          </p>
        )}
        {!mr.planning && !a.workOrderClosed && (mr.status === "OPEN" || mr.status === "PARTIALLY_ISSUED") && shortLines.length > 0 && (
          <p className="mt-4 flex items-start gap-2 rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-800 ring-1 ring-amber-200">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>
              {shortLines.length} item{shortLines.length === 1 ? " is" : "s are"} short.{" "}
              {a.liveIndent
                ? <>Shortage indent {seeIndents ? <Link href={`/requisitions/${a.liveIndent.id}`} className="font-medium underline">{a.liveIndent.number}</Link> : a.liveIndent.number} is open.</>
                : a.raiseIndent ? "Reserve again when stock arrives, or raise a shortage indent." : "Stock is reserved as it arrives when the requirement is reserved again."}
            </span>
          </p>
        )}
        {a.writeBlockedReason && (mr.status === "OPEN" || mr.status === "PARTIALLY_ISSUED") && (
          <p className="mt-3 text-xs text-slate-500">{a.writeBlockedReason}.</p>
        )}
      </div>

      <div className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
        <div className="mb-4 flex items-center gap-2">
          <Badge status={mr.status} label={mr.statusLabel} />
          <Badge status="PLAIN" label={mr.sourceLabel} />
        </div>
        <DetailGrid items={[
          { label: "Date", value: fmtDate(mr.date) },
          { label: "For", value: forLabel },
          { label: "Project", value: mr.project ? <Link href={`/pm/projects/${mr.project.id}`} className={linkCls}>{mr.project.code} · {mr.project.name}</Link> : "-" },
          { label: "BOM", value: mr.bom ? <Link href={`/boms/${mr.bom.id}`} className={linkCls}>{mr.bom.code}</Link> : "-" },
          { label: "Planned quantity", value: `${fmtQty(mr.qty)}${mr.bom?.uom ? ` ${mr.bom.uom}` : ""}` },
          { label: "Raised by", value: `${mr.createdBy ?? "-"} · ${fmtDateTime(mr.createdAt)}` },
          ...(mr.jobcard?.startDate ? [{ label: "Work order start", value: fmtDate(mr.jobcard.startDate) }] : []),
          ...(mr.cancelledAt ? [{ label: mr.status === "CLOSED" ? "Closed" : "Cancelled", value: `${fmtDateTime(mr.cancelledAt)}${mr.cancelReason ? ` — ${mr.cancelReason}` : ""}` }] : []),
        ]} />
        {mr.notes && <p className="mt-4 whitespace-pre-line rounded-lg bg-slate-50 px-3 py-2 text-sm text-slate-600"><b className="text-slate-700">Notes:</b> {mr.notes}</p>}

        <div className="mt-5">
          <LineTable
            columns={[
              { label: "#" }, { label: "Item" }, { label: "Store" }, { label: "Required" }, { label: "Reserved" }, { label: "Issued" },
              { label: "Short" }, ...(mr.canSeeStock ? [{ label: "Free now" }, { label: "To buy" }] : []), { label: "Indent" },
            ]}
            rows={mr.lines.map((l, i) => ({
              key: l.id,
              cells: [
                i + 1,
                <div key="i">
                  <div className="font-medium text-slate-800">{l.itemName}</div>
                  <Link href={`/items/${l.itemId}`} className="text-[11px] text-indigo-600 hover:underline">{l.itemCode}</Link>
                  {!l.itemActive && <span className="ml-1 text-[11px] text-rose-600">inactive</span>}
                </div>,
                l.warehouseCode ?? "Any",
                `${fmtQty(l.requiredQty)} ${l.uom ?? ""}`,
                <span key="r" className={l.reservedQty > 0 ? "text-emerald-700" : "text-slate-400"}>{fmtQty(l.reservedQty)}</span>,
                <span key="s" className={l.issuedQty >= l.requiredQty - 0.0005 ? "text-emerald-700" : l.issuedQty > 0 ? "text-sky-700" : "text-slate-400"}>{fmtQty(l.issuedQty)}</span>,
                <span key="sh" className={l.shortQty > 0.0005 ? "font-semibold text-rose-700" : "text-slate-400"}>{fmtQty(l.shortQty)}</span>,
                ...(mr.canSeeStock
                  ? [
                      <div key="f" className="text-slate-600">
                        {l.freeQty === null ? "-" : fmtQty(l.freeQty)}
                        {(l.freeElsewhereQty ?? 0) > 0.0005 && (
                          <div className="text-[11px] text-sky-700" title="Free in other stores: transfer it instead of buying">+{fmtQty(l.freeElsewhereQty ?? 0)} in other stores</div>
                        )}
                      </div>,
                      <span key="b" className={(l.toBuyQty ?? 0) > 0.0005 ? "font-medium text-amber-700" : "text-slate-400"}>{l.toBuyQty === null ? "-" : fmtQty(l.toBuyQty)}</span>,
                    ]
                  : []),
                l.requisition
                  ? (seeIndents ? <Link key="q" href={`/requisitions/${l.requisition.id}`} className={linkCls}>{l.requisition.number}</Link> : l.requisition.number)
                  : "-",
              ],
            }))}
          />
        </div>
      </div>

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
        <div className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
          <h2 className="mb-3 text-sm font-semibold text-slate-800">Reservations</h2>
          {mr.reservations.length === 0 ? (
            <p className="text-sm text-slate-500">{mr.planning ? "Planning requirements hold no stock." : "Nothing reserved yet."}</p>
          ) : (
            <LineTable
              columns={[{ label: "#" }, { label: "Item" }, { label: "Store" }, { label: "Reserved" }, { label: "Used" }, { label: "Status" }]}
              rows={mr.reservations.map((r) => ({
                key: r.id,
                cells: [
                  <Link key="id" href={`/stock-reservations/${r.id}`} className={linkCls}>#{r.id}</Link>,
                  r.itemCode,
                  r.warehouseCode ?? "Any",
                  fmtQty(r.qty),
                  fmtQty(r.consumedQty),
                  <span key="st" title={r.releaseReason ?? undefined}><Badge status={r.status} /></span>,
                ],
              }))}
            />
          )}
        </div>
        <div className="space-y-5">
          <div className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
            <h2 className="mb-3 text-sm font-semibold text-slate-800">Shortage indents</h2>
            {mr.indents.length === 0 ? <p className="text-sm text-slate-500">No indent raised.</p> : (
              <ul className="space-y-1 text-sm">
                {mr.indents.map((r) => (
                  <li key={r.id} className="flex items-center gap-2">
                    {seeIndents ? <Link href={`/requisitions/${r.id}`} className={linkCls}>{r.number}</Link> : r.number}
                    <Badge status={r.status} />
                    <span className="text-xs text-slate-500">{fmtDate(r.date)} · {r.lines} line{r.lines === 1 ? "" : "s"}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
            <h2 className="mb-3 text-sm font-semibold text-slate-800">Issue slips</h2>
            {mr.issueSlips.length === 0 ? <p className="text-sm text-slate-500">Nothing issued against this requirement yet.</p> : (
              <ul className="space-y-1 text-sm">
                {mr.issueSlips.map((s) => (
                  <li key={s.id} className="flex items-center gap-2">
                    <Link href={`/issue-slips/${s.id}`} className={linkCls}>{s.number}</Link>
                    <Badge status={s.status} />
                    <span className="text-xs text-slate-500">{fmtDate(s.date)}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </div>

      <AuditHistory entity="MaterialRequirement" id={mr.id} />
    </div>
  );
}
