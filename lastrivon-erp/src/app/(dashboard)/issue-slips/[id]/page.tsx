import { posInt } from "@/lib/api";
import { prisma } from "@/lib/db";
import { notFound } from "next/navigation";
import Link from "next/link";
import { PageHeader, Badge } from "@/components/ui";
import { DetailGrid, LineTable } from "@/components/DocDetail";
import { DocActions } from "@/components/DocActions";
import { StatusStepper } from "@/components/dc/StatusStepper";
import { AuditHistory } from "@/components/AuditHistory";
import { can } from "@/lib/permissions";
import { issueSlipWhereForUser, requirePageAccess } from "@/lib/scoping";
import { DocLink } from "@/components/DocLink";
import { fmtDate, fmtQty } from "@/lib/format";
import { DocLotsSection } from "@/components/lots/DocLotsSection";
import { ISSUE_SLIP_GATE_INCLUDE } from "@/server/api/issueSlipFlow";
import { IssueSlipConsumeForm } from "./IssueSlipConsumeForm";

export const dynamic = "force-dynamic";

const linkCls = "text-indigo-700 hover:underline";
const r3 = (n: number) => Math.round(n * 1000) / 1000;
const SLIP_STEPS = [{ key: "ISSUED", label: "Issued to bay" }, { key: "CONSUMED", label: "Consumed" }];
const CONSUMPTION_STEPS = [{ key: "ISSUED", label: "Issued to department" }, { key: "CONSUMED", label: "Closed" }];

export default async function IssueSlipDetail({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("issue-slips");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const scope = await issueSlipWhereForUser(user);
  const s = await prisma.issueSlip.findFirst({
    where: { AND: [{ id: recordId }, scope] },
    include: {
      warehouse: true, jobcard: true, bom: true, department: { select: { id: true, code: true, name: true } },
      ...ISSUE_SLIP_GATE_INCLUDE,
      lines: { include: { item: { include: { uom: { select: { code: true } } } } }, orderBy: { id: "asc" } },
    },
  });
  if (!s) notFound();
  const canManage = can(user.role, "issue-slips", "write");

  const rows = s.lines.map((l) => {
    const issued = r3(Number(l.qty));
    const consumed = r3(Number(l.qtyConsumed));
    const returned = r3(Number(l.qtyReturned));
    const required = l.requiredQty === null ? null : r3(Number(l.requiredQty));
    const open = s.status === "ISSUED" ? Math.max(0, r3(issued - consumed - returned)) : 0;
    return { l, issued, consumed, returned, required, open, over: required !== null && issued > required + 0.0005 };
  });
  const totals = rows.reduce((t, r) => ({
    issued: t.issued + r.issued, consumed: t.consumed + r.consumed, returned: t.returned + r.returned, open: t.open + r.open,
  }), { issued: 0, consumed: 0, returned: 0, open: 0 });
  const openLines = rows.filter((r) => r.open > 0);
  const terminal = s.status === "CANCELLED" ? { label: "Cancelled" } : null;
  // Round 6: a consumption issue goes to a department (no bay transfer, expensed on issue).
  const consumption = s.purpose === "CONSUMPTION";
  const dept = s.department ? `${s.department.code} · ${s.department.name}` : "-";

  return (
    <div>
      <PageHeader title={`Issue Slip ${s.number}`}
        subtitle={consumption ? `Consumption issue · ${s.warehouse.name} → ${s.department?.name ?? "department"}${s.equipment ? ` · ${s.equipment}` : ""}` : `Store → ${s.bay ?? "-"}${s.equipment ? ` · ${s.equipment}` : ""}`}
        actions={
          <DocActions backHref="/issue-slips" actions={[
            // Slips with nothing left open (legacy rows) keep the one-click consume.
            { label: "Mark consumed at bay", endpoint: `/api/issue-slips/${s.id}/consume`, variant: "success", hidden: !canManage || consumption || s.status !== "ISSUED" || openLines.length > 0,
              confirm: `Mark ${s.number} consumed at ${s.bay}? The bay stock is written off (BAY_CONSUME ledger entries).` },
          ]} />
        } />
      <div className="mb-3 overflow-x-auto">
        <StatusStepper steps={consumption ? CONSUMPTION_STEPS : SLIP_STEPS} current={s.status} terminal={terminal} />
      </div>
      <div className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
        <DetailGrid items={[
          { label: "Status", value: <Badge status={s.status} /> },
          { label: "Date", value: fmtDate(s.date) },
          { label: "Purpose", value: consumption ? "Consumption (department)" : "Production (bay)" },
          ...(consumption ? [{ label: "Department", value: dept }] : []),
          { label: "Issued from", value: s.warehouse.name },
          { label: consumption ? "Bay / location" : "Bay", value: s.bay ?? "-" },
          { label: "Equipment", value: s.equipment ?? "-" },
          { label: "Jobcard", value: <DocLink base="/jobcards" doc={s.jobcard} /> },
          { label: "Project", value: s.project
            ? (can(user.role, "pm") ? <Link href={`/pm/projects/${s.project.id}`} className={linkCls}>{s.project.code} · {s.project.name}</Link> : `${s.project.code} · ${s.project.name}`)
            : (s.jobcard?.projectNumber ?? "-") },
          { label: "Material requirement", value: s.materialRequirement
            ? (can(user.role, "material-requirements")
              ? <Link href={`/material-requirements/${s.materialRequirement.id}`} className={linkCls}>{s.materialRequirement.number}</Link>
              : s.materialRequirement.number)
            : "-" },
          { label: "BOM", value: <DocLink base="/boms" doc={s.bom} open={can(user.role, "boms", "read")} /> },
          { label: "Issued to", value: s.issuedTo ?? "-" },
        ]} />
        {s.notes && <p className="mt-3 text-sm text-slate-500">{s.notes}</p>}
      </div>

      <div className="mt-5 rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
        <div className="mb-3 text-sm font-semibold text-slate-800">Issued material</div>
        <LineTable
          columns={[{ label: "Item" }, { label: "Required" }, { label: "Issued" }, { label: "Consumed" }, { label: "Returned" }, { label: consumption ? "Open" : "Open at bay" }, { label: "Remarks" }]}
          rows={rows.map((r) => ({
            key: r.l.id,
            cells: [
              `${r.l.item.code} · ${r.l.item.name}`,
              r.required === null ? "-" : fmtQty(r.required),
              <span key="i" className={r.over ? "font-medium text-amber-700" : undefined}>
                {fmtQty(r.issued)}
                {r.over && <span className="block text-[11px]">Over-issued by {fmtQty(r3(r.issued - (r.required ?? 0)))}</span>}
              </span>,
              fmtQty(r.consumed),
              fmtQty(r.returned),
              fmtQty(r.open),
              <span key="m">
                {r.l.remarks ?? (r.l.overIssueReason ? "" : "-")}
                {r.l.overIssueReason && <span className="block text-[11px] text-amber-700">Over-issue: {r.l.overIssueReason}</span>}
              </span>,
            ],
          }))} />
        <p className="mt-2 text-xs text-slate-500">
          Issued {fmtQty(r3(totals.issued))} · consumed {fmtQty(r3(totals.consumed))} · returned {fmtQty(r3(totals.returned))}
          {s.status === "ISSUED" ? ` · open${consumption ? "" : " at the bay"} ${fmtQty(r3(totals.open))}` : ""}
        </p>
        {canManage && s.status === "ISSUED" && openLines.length > 0 && (
          <IssueSlipConsumeForm slipId={s.id} number={s.number} bay={s.bay ?? "store"} store={s.warehouse.name} consumption={consumption}
            lines={openLines.map((r) => ({ id: r.l.id, label: r.l.item.code, open: r.open, uom: r.l.item.uom?.code ?? null }))} />
        )}
        <p className="mt-3 text-[11px] text-slate-500">
          {consumption ? (
            <>Stock left {s.warehouse.name} on issue (ISSUE_SLIP_OUT) at its valuation rate and was booked Dr Stores &amp; Consumables / Cr Stock;
              closing the issue returns anything unused to the store and reverses its value. </>
          ) : <>
          Stock was transferred to the Bay location on issue (ISSUE_SLIP_OUT from {s.warehouse.name} → ISSUE_SLIP_IN to Bay);
          consuming writes it off from the bay and returns anything unused to the store. </>}
          {canManage ? "Admins can also edit back orders from the Back Orders screen." : ""}
        </p>
      </div>
      <div className="mt-5">
        <DocLotsSection refType="ISSUE_SLIP" refId={s.id} user={user} />
      </div>
      <AuditHistory entity="IssueSlip" id={s.id} className="mt-5" />
    </div>
  );
}
