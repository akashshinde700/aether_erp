import { posInt } from "@/lib/api";
import { productionBatchAccessError, requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { isManager } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { notFound } from "next/navigation";
import Link from "next/link";
import { PageHeader, Badge, Card, LinkButton } from "@/components/ui";
import { DetailGrid, LineTable } from "@/components/DocDetail";
import { ProductionCompletionForm, ProductionReworkForm } from "@/components/ProductionCompletionForm";
import { DocLink } from "@/components/DocLink";
import { StatusStepper } from "@/components/dc/StatusStepper";
import { AuditHistory } from "@/components/AuditHistory";
import { fmtDate, fmtDateTime, fmtQty } from "@/lib/format";
import { hasGrant } from "@/lib/grants";
import { ProductionLotsSection } from "@/components/lots/ProductionLotsSection";
import { productionQcStatus } from "@/server/api/productionFlow";
import { productionCancelCheck } from "@/server/api/productionCancel";
import { ReasonPostButton } from "../../grn/[id]/ReasonPostButton";
import { DispositionForm, DispositionRetryButton } from "./ProductionQcActions";
import { canRaiseFinalQc as finalQcAllowed, needsDispositionInput, rejectedOf } from "./_qcView";

export const dynamic = "force-dynamic";

const linkCls = "text-indigo-700 hover:underline";
const BATCH_STEPS = [
  { key: "PLANNED", label: "Planned" },
  { key: "IN_PROGRESS", label: "In progress" },
  { key: "COMPLETED", label: "Completed" },
];

function Tile({ label, value, tone = "text-slate-900", hint }: { label: string; value: string; tone?: string; hint?: string }) {
  return (
    <div className="rounded-lg bg-slate-50 px-3 py-2 ring-1 ring-slate-200">
      <div className="text-[11px] font-medium uppercase tracking-wide text-slate-500">{label}</div>
      <div className={`text-lg font-semibold ${tone}`}>{value}</div>
      {hint && <div className="text-[11px] text-slate-500">{hint}</div>}
    </div>
  );
}

export default async function ProductionDetail({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("production");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const b = await prisma.productionBatch.findUnique({
    where: { id: recordId },
    include: {
      item: true, jobcard: true, bom: true,
      finishedWarehouse: true, reworkOfBatch: { select: { id: true, number: true } },
      reworkBatches: { select: { id: true, number: true, status: true, qtyPlanned: true }, orderBy: { id: "desc" } },
      materials: { include: { item: true, warehouse: true }, orderBy: { id: "asc" } },
      project: { select: { id: true, code: true, name: true } },
    },
  });
  if (!b) notFound();
  if (await productionBatchAccessError(user, b)) notFound();
  const canWrite = can(user.role, "production", "write");
  const canQualityWrite = can(user.role, "quality", "write");
  const [warehouses, qc, cancelCheck, canSignOff] = await Promise.all([
    canWrite ? prisma.warehouse.findMany({ where: { isActive: true }, select: { id: true, code: true, name: true }, orderBy: { code: "asc" } }) : Promise.resolve([]),
    // No settling while rendering: "Retry posting" (GET /production/:id/qc-status) posts pending dispositions.
    // Both views are informative; the page still renders (old figures) if one cannot be built.
    productionQcStatus(b.id, user, { settle: false }).catch(() => null),
    canWrite && b.status !== "CANCELLED" ? productionCancelCheck(b.id, user, prisma).catch(() => null) : Promise.resolve(null),
    canQualityWrite ? hasGrant(user, "QC_SIGNOFF", prisma) : Promise.resolve(false),
  ]);
  const reservedRework = b.reworkBatches.filter((row) => row.status !== "CANCELLED").reduce((sum, row) => sum + Number(row.qtyPlanned), 0);
  const reworkRemaining = qc ? qc.rework.remaining : Math.max(0, Math.round((Number(b.qtyRejected) - reservedRework) * 1000) / 1000);
  const pendingDispositions = qc ? qc.qualityChecks.filter((r) => r.status === "DISPOSITION_PENDING") : [];
  const finalQcs = qc?.qualityChecks ?? [];
  const qcGateOn = Boolean(qc?.gate.enforced && qc.gate.qcRequired);
  const canRaiseFinalQc = Boolean(qc) && finalQcAllowed({
    status: b.status,
    canQualityWrite,
    qtyQcPending: qc?.batch.qtyQcPending ?? 0,
    inspectionPending: Boolean(qc?.inspectionPending),
    dispositionPending: Boolean(qc?.dispositionPending),
    qcRequired: Boolean(qc?.gate.qcRequired),
    qcCount: finalQcs.length,
  });

  // Cancel: production write; a completed batch is reversed and needs an Admin / Manager.
  let cancelBlocked: string | null = null;
  if (cancelCheck) {
    if (cancelCheck.blockers.length) cancelBlocked = cancelCheck.blockers.join("; ");
    else if (cancelCheck.needsManager && !isManager(user)) cancelBlocked = "Only Admin or Manager can cancel a completed batch";
  }
  const reversalText = cancelCheck?.reversal.length
    ? ` The reversal posts: ${cancelCheck.reversal.map((r) => `${r.direction === "OUT" ? "out of" : "back into"} ${r.warehouseCode} ${fmtQty(r.qty)} ${r.itemCode}`).join("; ")}.`
    : "";
  const terminal = b.status === "CANCELLED"
    ? { label: "Cancelled", note: b.cancelledAt ? fmtDate(b.cancelledAt) : undefined }
    : null;

  return (
    <div className="space-y-5">
      <PageHeader title={`Production Batch ${b.number}`} subtitle={`${b.item.name} · actual consumption and good-only output post in one transaction`}
        actions={cancelCheck?.cancellable || cancelBlocked ? (
          <ReasonPostButton endpoint={`/api/production/${b.id}/cancel`} label="Cancel batch…" title={`Cancel ${b.number}`}
            message={b.status === "COMPLETED"
              ? `The completed batch is reversed: finished goods go back out and consumed material comes back in.${reversalText} This cannot be undone.`
              : "The batch is cancelled before completion. Material already issued stays where it is. This cannot be undone."}
            confirmLabel="Cancel batch" icon="ban" blockedReason={cancelBlocked} />
        ) : undefined} />
      <div className="overflow-x-auto">
        <StatusStepper steps={BATCH_STEPS} current={b.status} terminal={terminal} />
      </div>
      {pendingDispositions.length > 0 && (
        <div className="rounded-lg bg-amber-50 px-4 py-3 text-sm text-amber-900 ring-1 ring-amber-200" role="alert">
          <p className="font-medium">Final QC disposition not posted yet</p>
          <ul className="mt-1 list-disc pl-5">
            {pendingDispositions.map((r) => <li key={r.id}>{r.number}: {r.pendingReason ?? "Waiting to be posted"}</li>)}
          </ul>
          {canWrite && <div className="mt-2"><DispositionRetryButton batchId={b.id} /></div>}
        </div>
      )}
      <div className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
        <DetailGrid items={[
          { label: "Status", value: <Badge status={b.status} /> },
          { label: "Date", value: fmtDate(b.date) },
          { label: "Producing", value: b.item.name },
          { label: "BOM", value: <DocLink base="/boms" doc={b.bom} open={can(user.role, "boms", "read")} /> },
          { label: "Jobcard", value: <DocLink base="/jobcards" doc={b.jobcard} /> },
          { label: "Project", value: b.project
            ? (can(user.role, "pm") ? <Link href={`/pm/projects/${b.project.id}`} className={linkCls}>{b.project.code} · {b.project.name}</Link> : `${b.project.code} · ${b.project.name}`)
            : "-" },
          { label: "Rework of", value: <DocLink base="/production" doc={b.reworkOfBatch} /> },
          { label: "Finished warehouse", value: b.finishedWarehouse ? `${b.finishedWarehouse.code} · ${b.finishedWarehouse.name}` : "Default at completion" },
          { label: "Machine", value: b.machineName ?? "-" },
          { label: "Qty planned", value: fmtQty(Number(b.qtyPlanned)) },
          { label: "Good produced", value: <span className="font-bold text-indigo-700">{fmtQty(Number(b.qtyProduced))}</span> },
          { label: "Rejected (not stocked)", value: fmtQty(Number(b.qtyRejected)) },
          { label: "Rework reason", value: b.reworkReason ?? "-" },
          ...(b.status === "CANCELLED" ? [{ label: "Cancel reason", value: `${b.cancelReason ?? "No reason recorded"}${b.cancelledAt ? ` · ${fmtDateTime(b.cancelledAt)}` : ""}` }] : []),
        ]} />
        {!!b.reworkBatches.length && <p className="mt-3 text-xs text-slate-500">Linked rework: {b.reworkBatches.map((row) => <span key={row.id} className="mr-2"><DocLink base="/production" doc={row} /> ({row.status}, planned {fmtQty(Number(row.qtyPlanned))})</span>)}</p>}
        <div className="mt-5">
          <LineTable columns={[{ label: "Leaf material / BOM path" }, { label: "Planned" }, { label: "Actually consumed" }, { label: "Warehouse" }, { label: "Variance reason" }]}
            rows={b.materials.map((m) => ({ key: m.id, cells: [
              <span key="item"><span>{`${m.item.code} · ${m.item.name}`}</span>{m.bomPath && <span className="mt-1 block max-w-md text-[10px] text-slate-400">{m.bomPath}</span>}</span>,
              fmtQty(Number(m.qtyPlanned)), fmtQty(Number(m.qtyConsumed)), m.warehouse?.code ?? "-", m.consumptionReason ?? "-",
            ] }))} />
        </div>
        {b.notes && <p className="mt-3 whitespace-pre-wrap text-sm text-slate-500">{b.notes}</p>}
      </div>

      {b.status === "COMPLETED" && qc && (() => { const fg = qc.batch; return (
        <Card title="Finished goods split"
          actions={canRaiseFinalQc ? <LinkButton href={`/quality/new?productionBatchId=${b.id}`} label="Raise final QC" variant="secondary" /> : undefined}>
          <div className="grid grid-cols-2 gap-2 px-4 py-3 sm:grid-cols-3 lg:grid-cols-6">
            <Tile label="Good produced" value={fmtQty(fg.qtyProduced)} tone="text-indigo-700" />
            <Tile label="Accepted" value={fmtQty(fg.qtyAccepted)} tone="text-emerald-700" hint={qcGateOn ? "Released from QC" : undefined} />
            <Tile label="QC pending" value={fmtQty(fg.qtyQcPending)} tone={fg.qtyQcPending > 0 ? "text-amber-700" : undefined}
              hint={qc.outputWarehouse?.held ? `Held in ${qc.outputWarehouse.code}` : undefined} />
            <Tile label="Rework" value={fmtQty(fg.qtyRework)} hint={qc.rework.planned > 0 ? `${fmtQty(qc.rework.planned)} on rework batches` : undefined} />
            <Tile label="Scrap" value={fmtQty(fg.qtyScrap)} tone={fg.qtyScrap > 0 ? "text-rose-700" : undefined} hint={fg.scrapReason ?? undefined} />
            <Tile label="Rejected at completion" value={fmtQty(fg.qtyRejected)} hint="Not stocked" />
          </div>
          <p className="border-t border-slate-100 px-4 py-2 text-xs text-slate-500">
            {qcGateOn
              ? "QC gate on: output waits in QC hold until the final inspection releases it."
              : qc.gate.qcRequired ? "The item needs QC; the company QC gate is off, so output is available at completion." : "No final QC needed for this item."}
            {reworkRemaining > 0 ? ` ${fmtQty(reworkRemaining)} can still go to a rework batch.` : ""}
          </p>
        </Card>
      ); })()}

      {finalQcs.length > 0 && (
        <Card title="Quality checks on this batch">
          <LineTable columns={[{ label: "QC" }, { label: "Stage" }, { label: "Decision" }, { label: "Inspected" }, { label: "Accepted" }, { label: "Rejected" }, { label: "Rework / scrap" }, { label: "Decided" }]}
            rows={finalQcs.map((r) => ({ key: r.id, cells: [
              can(user.role, "quality") ? <Link key="n" href={`/quality/${r.id}`} className={linkCls}>{r.number}</Link> : r.number,
              r.stage ? r.stage.replace(/_/g, " ").toLowerCase() : "-",
              <Badge key="s" status={r.status} label={r.statusLabel} />,
              r.inspectedQty === null ? "-" : fmtQty(r.inspectedQty),
              r.acceptedQty === null ? "-" : fmtQty(r.acceptedQty),
              r.rejectedQty === null ? "-" : fmtQty(r.rejectedQty),
              r.reworkQty === null && r.scrapQty === null ? "-" : `${fmtQty(r.reworkQty ?? 0)} / ${fmtQty(r.scrapQty ?? 0)}`,
              r.decidedAt ? fmtDateTime(r.decidedAt) : "-",
            ] }))} />
          {canSignOff && pendingDispositions
            .filter(needsDispositionInput)
            .map((r) => (
              <div key={r.id} className="border-t border-slate-100 px-4 py-3">
                <p className="text-sm font-medium text-slate-800">Disposition of {r.number}: {fmtQty(rejectedOf(r))} rejected</p>
                <DispositionForm qcId={r.id} number={r.number} rejectedQty={rejectedOf(r)} />
              </div>
            ))}
        </Card>
      )}

      {canWrite && ["PLANNED", "IN_PROGRESS"].includes(b.status) && <ProductionCompletionForm batchId={b.id} number={b.number} qtyPlanned={Number(b.qtyPlanned)} materials={b.materials.map((material) => ({
        id: material.id,
        item: { code: material.item.code, name: material.item.name },
        qtyPlanned: Number(material.qtyPlanned),
        qtyConsumed: Number(material.qtyConsumed),
        bomPath: material.bomPath,
        warehouseId: material.warehouseId,
      }))} warehouses={warehouses} finishedWarehouseId={b.finishedWarehouseId} />}
      {canWrite && b.status === "COMPLETED" && reworkRemaining > 0 && <ProductionReworkForm batchId={b.id} remaining={reworkRemaining} defaultWarehouseId={b.finishedWarehouseId} />}
      <ProductionLotsSection batchId={b.id} user={user} />
      <AuditHistory entity="ProductionBatch" id={b.id} />
    </div>
  );
}
