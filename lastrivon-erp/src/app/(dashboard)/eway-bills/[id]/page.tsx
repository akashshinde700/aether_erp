import Link from "next/link";
import { notFound } from "next/navigation";
import { CalendarClock, CircleAlert, CircleCheck, Printer } from "lucide-react";
import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { posInt } from "@/lib/api";
import { can } from "@/lib/permissions";
import { fmtDate, fmtDateTime, fmtMoney, fmtQty } from "@/lib/format";
import { Badge, Card, PageHeader } from "@/components/ui";
import { DetailGrid, LineTable } from "@/components/DocDetail";
import { EwbActions } from "@/components/eway/EwbActions";
import { EwbIssues } from "@/components/eway/EwbIssues";
import { EwbStepper } from "@/components/eway/EwbStepper";
import {
  EWB_CANCEL_REASONS, EWB_DISPLAY, EWB_DOC_TYPES, EWB_REF_TYPES, EWB_SUB_SUPPLY_TYPES, EWB_SUPPLY_TYPES, EWB_TRANSACTION_TYPES,
  EWB_TRANS_MODES, EWB_VEHICLE_REASONS, EWB_VEHICLE_TYPES, cancelDeadline, durationText, ewbDisplayStatus, extensionWindow,
  kmPerDay, optLabel, stateText, validityDays,
} from "@/lib/ewayBill";
import { EXTENSION_MARK, checkEwayBill, loadEwayBill, sourceHref } from "@/server/api/ewayBills";

export const dynamic = "force-dynamic";

const ACTION_LABEL: Record<string, string> = {
  CREATE: "Draft created", UPDATE: "Draft edited", GENERATE: "Generation recorded", CANCEL: "Cancelled", EXTEND: "Validity extended",
  UPDATE_VEHICLE: "Part-B updated", EXPORT: "Portal JSON downloaded", DELETE: "Deleted",
};

function Address({ title, gstin, name, a1, a2, place, pin, state, actual }: {
  title: string; gstin: string | null; name: string; a1: string | null; a2: string | null; place: string | null; pin: string | null; state: number | null; actual: number | null;
}) {
  return (
    <div className="rounded-lg p-3 ring-1 ring-slate-200">
      <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">{title}</div>
      <div className="mt-1 text-sm font-semibold text-slate-900">{name}</div>
      <div className="text-xs text-slate-600">GSTIN {gstin || "URP"}</div>
      <div className="mt-1 text-xs leading-5 text-slate-600">
        {[a1, a2].filter(Boolean).join(", ") || "-"}<br />
        {[place, pin].filter(Boolean).join(" ")} · {stateText(state)}
        {actual && actual !== state ? <><br />Actual: {stateText(actual)}</> : null}
      </div>
    </div>
  );
}

export default async function EwayBillDetail({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("eway-bills");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const row = await loadEwayBill(recordId);
  if (!row) notFound();
  const now = new Date();
  const check = await checkEwayBill(row, prisma, now);
  const display = ewbDisplayStatus(row, now);
  const canWrite = can(user.role, "eway-bills", "write");
  const href = sourceHref(row.refType, row.refId);
  const sourceVisible = row.refType === "OTHER" || can(user.role, EWB_REF_TYPES.find((r) => r.value === row.refType)?.module ?? "", "read");
  const [logs, people] = await Promise.all([
    prisma.auditLog.findMany({ where: { entity: "EwayBill", entityId: row.id }, orderBy: { id: "desc" }, take: 30 }),
    prisma.user.findMany({
      where: { id: { in: [row.createdById, ...row.vehicleUpdates.map((v) => v.createdById)].filter((x): x is number => Boolean(x)) } },
      select: { id: true, name: true },
    }),
  ]);
  const who = new Map(people.map((p) => [p.id, p.name]));

  const validUntil = row.validUntil;
  const left = validUntil ? validUntil.getTime() - now.getTime() : null;
  const win = validUntil ? extensionWindow(validUntil) : null;
  const cancelBy = row.ewbDate ? cancelDeadline(row.ewbDate) : null;
  const days = validityDays(row.distanceKm, kmPerDay(row));
  const tone = EWB_DISPLAY[display];

  return (
    <div className="space-y-5">
      <PageHeader
        title={`E-way bill ${row.number}`}
        subtitle={`${optLabel(EWB_DOC_TYPES, row.docType)} ${row.docNo} of ${fmtDate(row.docDate)} · ${row.toName} · ${fmtMoney(Number(row.totalValue))}`}
        actions={
          <div className="flex flex-wrap items-start gap-2">
            <Link href={`/eway-bills/${row.id}/print`} className="inline-flex items-center gap-1.5 rounded-md bg-white px-3.5 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50">
              <Printer className="h-4 w-4" aria-hidden="true" /> Print
            </Link>
            <EwbActions
              id={row.id} number={row.number} status={row.status} display={display} canWrite={canWrite} errorCount={check.errors.length}
              nowIso={now.toISOString()} ewbNo={row.ewbNo} ewbDate={row.ewbDate?.toISOString() ?? null} validUntil={validUntil?.toISOString() ?? null}
              distanceKm={row.distanceKm} vehicleType={row.vehicleType} transMode={row.transMode ?? ""} vehicleNo={row.vehicleNo ?? ""}
              transDocNo={row.transDocNo ?? ""} fromPlace={row.fromPlace ?? ""} fromStateCode={row.actFromStateCode ?? row.fromStateCode} fromPincode={row.fromPincode ?? ""}
            />
          </div>
        }
      />

      <div className="flex flex-wrap items-center justify-between gap-3">
        <EwbStepper display={display} partB={Boolean(validUntil) || row.vehicleUpdates.length > 0} extensions={row.extensionCount} />
        <div className="flex items-center gap-2">
          <Badge status={tone.tone} label={tone.label} />
          {row.ewbNo && <span className="font-mono text-lg font-bold tracking-wider text-slate-900">{row.ewbNo.replace(/(\d{4})(?=\d)/g, "$1 ")}</span>}
        </div>
      </div>

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-3">
        <div className="space-y-5 lg:col-span-2">
          <Card title="Part A">
            <DetailGrid items={[
              { label: "Document", value: `${optLabel(EWB_DOC_TYPES, row.docType)} ${row.docNo}` },
              { label: "Document date", value: fmtDate(row.docDate) },
              {
                label: "Source",
                value: href && sourceVisible ? <Link href={href} className="text-indigo-700 hover:underline">{optLabel(EWB_REF_TYPES, row.refType)} {row.refNo ?? ""}</Link>
                  : `${optLabel(EWB_REF_TYPES, row.refType)}${row.refNo ? ` ${row.refNo}` : ""}`,
              },
              { label: "Supply", value: optLabel(EWB_SUPPLY_TYPES, row.supplyType) },
              { label: "Reason", value: `${optLabel(EWB_SUB_SUPPLY_TYPES, row.subSupplyType)}${row.subSupplyDesc ? ` (${row.subSupplyDesc})` : ""}` },
              { label: "Transaction type", value: optLabel(EWB_TRANSACTION_TYPES, row.transactionType) },
              { label: "Main HSN", value: row.mainHsn ?? "-" },
              { label: "Consignment value", value: fmtMoney(Number(row.totalValue)) },
            ]} />
            <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Address title="From" gstin={row.fromGstin} name={row.fromName} a1={row.fromAddress1} a2={row.fromAddress2} place={row.fromPlace} pin={row.fromPincode} state={row.fromStateCode} actual={row.actFromStateCode} />
              <Address title="To" gstin={row.toGstin} name={row.toName} a1={row.toAddress1} a2={row.toAddress2} place={row.toPlace} pin={row.toPincode} state={row.toStateCode} actual={row.actToStateCode} />
            </div>
          </Card>

          <Card title={`Items (${row.items.length})`}>
            <LineTable
              columns={[{ label: "#" }, { label: "Product" }, { label: "HSN" }, { label: "Qty" }, { label: "Taxable" }, { label: "GST" }, { label: "Cess" }]}
              rows={row.items.map((it, i) => {
                const c = Number(it.cgstRate), s = Number(it.sgstRate), g = Number(it.igstRate);
                return {
                  key: it.id,
                  cells: [
                    i + 1,
                    <span key="p"><span className="font-medium text-slate-800">{it.productName}</span>{it.description ? <span className="block text-xs text-slate-500">{it.description}</span> : null}</span>,
                    it.hsnCode ?? <span className="text-rose-600">missing</span>,
                    `${fmtQty(Number(it.qty))} ${it.uom ?? ""}`,
                    <span key="t" className="tabular-nums">{fmtMoney(Number(it.taxableValue))}</span>,
                    g > 0 ? `IGST ${g}%` : c > 0 || s > 0 ? `CGST ${c}% + SGST ${s}%` : "nil",
                    `${Number(it.cessRate)}%`,
                  ],
                };
              })}
            />
            <dl className="ml-auto mt-4 w-full max-w-xs space-y-1 text-sm">
              {([["Taxable value", row.taxableValue], ["CGST", row.cgst], ["SGST", row.sgst], ["IGST", row.igst], ["Cess", row.cess], ["Other / round-off", row.otherValue]] as const)
                .filter(([l, v]) => l === "Taxable value" || Number(v) !== 0)
                .map(([l, v]) => <div key={l} className="flex justify-between text-slate-600"><dt>{l}</dt><dd className="tabular-nums">{fmtMoney(Number(v))}</dd></div>)}
              <div className="flex justify-between border-t border-slate-200 pt-1.5 text-base font-bold text-slate-900"><dt>Total</dt><dd className="tabular-nums">{fmtMoney(Number(row.totalValue))}</dd></div>
            </dl>
          </Card>

          <Card title="Part B · transport">
            <DetailGrid items={[
              { label: "Mode", value: row.transMode ? optLabel(EWB_TRANS_MODES, row.transMode) : "Not entered" },
              { label: "Vehicle", value: row.vehicleNo ? `${row.vehicleNo} (${optLabel(EWB_VEHICLE_TYPES, row.vehicleType)})` : "-" },
              { label: "Transport doc", value: row.transDocNo ? `${row.transDocNo}${row.transDocDate ? ` · ${fmtDate(row.transDocDate)}` : ""}` : "-" },
              { label: "Distance", value: row.distanceKm ? `${row.distanceKm} km (${days} day${days === 1 ? "" : "s"})` : "-" },
              { label: "Transporter", value: row.transporterName ?? "-" },
              { label: "Transporter ID", value: row.transporterId ?? "-" },
            ]} />
            <h4 className="mb-2 mt-5 text-xs font-semibold uppercase tracking-wide text-slate-500">Part-B history</h4>
            {row.vehicleUpdates.length ? (
              <LineTable
                columns={[{ label: "When" }, { label: "Update" }, { label: "Vehicle / doc" }, { label: "From" }, { label: "Remarks" }, { label: "By" }]}
                rows={[...row.vehicleUpdates].reverse().map((v) => {
                  const ext = (v.remarks ?? "").startsWith(EXTENSION_MARK);
                  return {
                    key: v.id,
                    cells: [
                      fmtDateTime(v.date),
                      ext ? <Badge key="b" status="PENDING" label="Extension" /> : optLabel(EWB_VEHICLE_REASONS, v.reason),
                      [v.vehicleNo, v.transDocNo].filter(Boolean).join(" · ") || "-",
                      [v.fromPlace, v.fromStateCode ? stateText(v.fromStateCode) : ""].filter(Boolean).join(", ") || "-",
                      <span key="r" className="text-xs">{v.remarks ?? "-"}</span>,
                      v.createdById ? who.get(v.createdById) ?? "-" : "-",
                    ],
                  };
                })}
              />
            ) : <p className="text-sm text-slate-400">{row.status === "DRAFT" ? "Recorded when the bill is generated with a vehicle, or when Part-B is entered later." : "No Part-B entered yet."}</p>}
          </Card>

          {row.notes && <Card title="Notes"><p className="whitespace-pre-line text-sm text-slate-700">{row.notes}</p></Card>}
        </div>

        <aside className="space-y-4">
          <Card title="Validity">
            {row.status === "DRAFT" ? (
              <p className="text-sm text-slate-600">
                Not generated. {row.distanceKm ? `${row.distanceKm} km gives ${days} day${days === 1 ? "" : "s"} of validity, ending at midnight.` : "Enter the distance to know the validity."}
              </p>
            ) : (
              <dl className="space-y-2 text-sm">
                <div><dt className="text-[11px] uppercase tracking-wide text-slate-400">Generated</dt><dd className="font-medium text-slate-800">{fmtDateTime(row.ewbDate)}</dd></div>
                <div>
                  <dt className="text-[11px] uppercase tracking-wide text-slate-400">Valid until</dt>
                  <dd className="font-medium text-slate-800">
                    {validUntil ? fmtDateTime(validUntil) : "Starts when Part-B is entered"}
                    {left !== null && row.status === "GENERATED" && (
                      <span className={`ml-2 text-xs ${left < 0 ? "text-rose-700" : left < 24 * 3_600_000 ? "text-amber-700" : "text-emerald-700"}`}>
                        {left < 0 ? `expired ${durationText(left)} ago` : `${durationText(left)} left`}
                      </span>
                    )}
                  </dd>
                </div>
                {row.extensionCount > 0 && <div><dt className="text-[11px] uppercase tracking-wide text-slate-400">Extensions</dt><dd>{row.extensionCount}</dd></div>}
                {row.status === "GENERATED" && win && (
                  <div className="flex gap-2 rounded-md bg-slate-50 px-2 py-1.5 text-xs text-slate-600">
                    <CalendarClock className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    Extension window: {fmtDateTime(win.opensAt)} to {fmtDateTime(win.closesAt)}
                  </div>
                )}
                {row.status === "GENERATED" && cancelBy && (
                  <p className="text-xs text-slate-500">{now <= cancelBy ? `Can be cancelled until ${fmtDateTime(cancelBy)}.` : "The 24-hour cancellation window has closed."}</p>
                )}
              </dl>
            )}
          </Card>

          {row.status === "CANCELLED" && (
            <Card title="Cancellation">
              <dl className="space-y-1 text-sm">
                <div className="flex justify-between"><dt className="text-slate-500">Reason</dt><dd className="font-medium">{optLabel(EWB_CANCEL_REASONS, row.cancelReason)}</dd></div>
                <div className="flex justify-between"><dt className="text-slate-500">On</dt><dd>{fmtDateTime(row.cancelledAt)}</dd></div>
                {row.cancelRemarks && <p className="pt-1 text-xs text-slate-600">{row.cancelRemarks}</p>}
              </dl>
            </Card>
          )}

          <Card title="Is an e-way bill needed?">
            <p className="flex gap-2 text-sm text-slate-700">
              {check.requirement.required
                ? <CircleAlert className="mt-0.5 h-4 w-4 shrink-0 text-indigo-600" aria-hidden="true" />
                : <CircleCheck className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" aria-hidden="true" />}
              <span>{check.requirement.message}</span>
            </p>
          </Card>

          <Card title="Portal checks">
            <EwbIssues errors={check.errors} warnings={check.warnings} okText={row.status === "DRAFT" ? "Ready for the portal: download the JSON or key it in, then record the number." : "All portal checks pass."} />
          </Card>

          <Card title="Activity">
            {logs.length ? (
              <ul className="space-y-1.5 text-xs">
                {logs.map((l) => (
                  <li key={l.id} className="flex justify-between gap-2">
                    <span className="text-slate-700">{ACTION_LABEL[l.action] ?? l.action}<span className="block text-slate-400">{l.userEmail ?? "-"}</span></span>
                    <span className="shrink-0 text-slate-400">{fmtDateTime(l.createdAt)}</span>
                  </li>
                ))}
              </ul>
            ) : <p className="text-sm text-slate-400">No activity yet.</p>}
            {row.createdById && <p className="mt-2 text-[11px] text-slate-400">Prepared by {who.get(row.createdById) ?? "-"} on {fmtDateTime(row.createdAt)}</p>}
          </Card>
        </aside>
      </div>
    </div>
  );
}
