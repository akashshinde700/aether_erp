import Link from "next/link";
import { notFound } from "next/navigation";
import { AlertTriangle, Clock, FileText, Pencil, Printer } from "lucide-react";
import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { posInt } from "@/lib/api";
import { can } from "@/lib/permissions";
import { openableHrefs } from "@/lib/openableLinks";
import { fmtDate, fmtDateInput, fmtDateTime, fmtMoney, fmtQty, todayISO } from "@/lib/format";
import { itemValuationRate } from "@/lib/journal";
import { stateLabel } from "@/lib/partyMaster";
import { PageHeader, Badge } from "@/components/ui";
import { AuditHistory } from "@/components/AuditHistory";
import { DetailGrid, LineTable } from "@/components/DocDetail";
import { DocActions } from "@/components/DocActions";
import { StatusStepper } from "@/components/dc/StatusStepper";
import { ReturnDialog } from "@/components/dc/ReturnDialog";
import { EwbPanel } from "@/components/eway/EwbPanel";
import { DocLotsSection } from "@/components/lots/DocLotsSection";
import {
  OPEN_RETURNABLE_STATUSES, RETURN_CONDITIONS, challanSteps, daysBetween, dcStatusLabel,
  invoiceEligibility, isChallanOverdue, lineOutstanding, purposeLabel, typeLabel,
} from "@/components/dc/meta";
import { ewbPanelData } from "@/server/api/ewayBills";

export const dynamic = "force-dynamic";

const linkCls = "text-indigo-700 hover:underline";
const REF_LABELS: Record<string, string> = { DLC: "Issued", DLR: "Returned", DLC_CANCEL: "Cancelled — stock back" };

export default async function DeliveryChallanDetail({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("delivery-challans");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const dc = await prisma.deliveryChallan.findUnique({
    where: { id: recordId },
    include: {
      party: true,
      warehouse: { select: { id: true, code: true, name: true } },
      lines: { orderBy: { id: "asc" }, include: { item: { select: { id: true, code: true, name: true } } } },
      returns: { orderBy: { id: "asc" }, include: { lines: { include: { line: { select: { description: true, uom: true } } } } } },
      salesOrder: { select: { id: true, number: true } },
      jobcard: { select: { id: true, number: true } },
      invoice: { select: { id: true, number: true, status: true } },
    },
  });
  if (!dc) notFound();

  const today = todayISO();
  const canWrite = can(user.role, "delivery-challans", "write");
  const canBill = canWrite && can(user.role, "invoices", "write");
  const returnable = dc.challanType === "RETURNABLE";
  const open = (OPEN_RETURNABLE_STATUSES as readonly string[]).includes(dc.status);
  const overdue = isChallanOverdue(dc, today);
  const outstanding = dc.lines.map((l) => lineOutstanding(l));
  const totalOut = Math.round(outstanding.reduce((s, x) => s + x, 0) * 1000) / 1000;
  const billedHere = Boolean(dc.invoice) && (dc.status === "INVOICED" || dc.purpose === "APPROVAL" || !returnable);
  const eligible = invoiceEligibility(dc);

  const [movements, warehouses, users, linkable] = await Promise.all([
    prisma.stockLedger.findMany({
      where: { refId: dc.id, refType: { in: ["DLC", "DLR", "DLC_CANCEL"] } },
      orderBy: [{ date: "asc" }, { id: "asc" }],
      include: { item: { select: { code: true, name: true } }, warehouse: { select: { code: true } } },
    }),
    open && returnable && canWrite
      ? prisma.warehouse.findMany({ where: { isActive: true, code: { not: "WH-BAY" } }, orderBy: { code: "asc" }, select: { id: true, code: true, name: true } })
      : Promise.resolve([]),
    prisma.user.findMany({
      where: { id: { in: [dc.createdById, ...dc.returns.map((r) => r.receivedById)].filter((x): x is number => Boolean(x)) } },
      select: { id: true, name: true },
    }),
    // Linked documents the viewer can open: the jobcard inside their row scope, the order and invoice by module.
    openableHrefs(user, [
      dc.salesOrder ? `/sales-orders/${dc.salesOrder.id}` : null,
      dc.jobcard ? `/jobcards/${dc.jobcard.id}` : null,
      dc.invoice ? `/invoices/${dc.invoice.id}` : null,
    ]),
  ]);
  const userName = new Map(users.map((u) => [u.id, u.name]));

  // Approximate value that a close would write off (goods still with the party on a returnable challan).
  let writeOff = 0;
  if (returnable && open && canWrite) {
    for (const [i, l] of dc.lines.entries()) {
      if (l.itemId && outstanding[i] > 0) writeOff += outstanding[i] * (await itemValuationRate(l.itemId));
    }
  }

  const steps = returnable && dc.status === "INVOICED"
    ? [{ key: "DRAFT", label: "Draft" }, { key: "ISSUED", label: "Issued" }, { key: "INVOICED", label: "Billed" }]
    : challanSteps(dc.challanType);
  const terminal = dc.status === "CANCELLED" ? { label: "Cancelled", note: dc.cancelledAt ? fmtDate(dc.cancelledAt) : undefined } : null;
  const wh = dc.warehouse ? `${dc.warehouse.code} · ${dc.warehouse.name}` : "WH-MAIN";
  // The e-way bill module's rule (Rule 138: value incl. GST against the inter- / intra-state limit,
  // and job work to another state whatever the value), so this page and the e-way panel agree.
  const ewb = await ewbPanelData("DLC", dc.id);
  const ewbReq = ewb.requirement;
  // A bill the module generated for this challan covers it even when its number is not written back on
  // the challan (one recorded against the challan number only), as on the e-way bill dashboard.
  const ewbGenerated = ewb.bills.find((b) => b.display !== "DRAFT" && b.display !== "CANCELLED") ?? null;
  const ewbDraft = can(user.role, "eway-bills", "read") ? ewb.bills.find((b) => b.display === "DRAFT") ?? null : null;
  const ewayMissing = !!ewbReq?.required && !dc.ewayBillNo && dc.status !== "CANCELLED" && !ewbGenerated;
  const condLabel = (c: string | null) => RETURN_CONDITIONS.find((x) => x.value === c)?.label.split(" —")[0] ?? (c ?? "OK");

  return (
    <div className="space-y-5">
      <PageHeader
        title={`Delivery Challan ${dc.number}`}
        subtitle={`${typeLabel(dc.challanType)} · ${purposeLabel(dc.purpose)} · ${dc.party.name}`}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {dc.status === "DRAFT" && canWrite && (
              <Link href={`/delivery-challans/${dc.id}/edit`} className="inline-flex items-center gap-1.5 rounded-md bg-white px-3.5 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50">
                <Pencil className="h-3.5 w-3.5" /> Edit
              </Link>
            )}
            {dc.status !== "DRAFT" && (
              <Link href={`/delivery-challans/${dc.id}/print`} target="_blank" className="inline-flex items-center gap-1.5 rounded-md bg-white px-3.5 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50">
                <Printer className="h-3.5 w-3.5" /> Print
              </Link>
            )}
            {returnable && open && canWrite && (
              <ReturnDialog
                challanId={dc.id}
                challanNumber={dc.number}
                lines={dc.lines.map((l, i) => ({ id: l.id, description: l.description, code: l.item?.code ?? null, uom: l.uom, outstanding: outstanding[i] }))}
                warehouses={warehouses}
                defaultWarehouseId={dc.warehouseId}
                minDate={fmtDateInput(dc.date)}
                today={today}
              />
            )}
            <DocActions backHref="/delivery-challans" actions={[
              {
                label: "Issue (stock OUT)", endpoint: `/api/delivery-challans/${dc.id}/issue`, variant: "primary",
                hidden: !canWrite || dc.status !== "DRAFT",
                confirm: `Issue ${dc.number}? Stock goes OUT from ${wh}${returnable ? " and is tracked until it comes back" : ""}. The challan can no longer be edited.`,
              },
              {
                label: dc.purpose === "APPROVAL" ? "Bill goods kept" : "Convert to invoice", endpoint: `/api/delivery-challans/${dc.id}/invoice`, variant: "success",
                hidden: !canBill || !eligible.ok,
                confirm: dc.purpose === "APPROVAL"
                  ? `Create a draft sales invoice for the ${fmtQty(totalOut)} unit(s) still with ${dc.party.name}? The challan is marked as billed; check and issue the invoice next.`
                  : `Create a draft sales invoice from ${dc.number}? The goods have already left with this challan — do not dispatch them again.`,
              },
              {
                label: "Close", endpoint: `/api/delivery-challans/${dc.id}/close`,
                hidden: !canWrite || !(returnable ? ["ISSUED", "PARTIALLY_RETURNED", "RETURNED"].includes(dc.status) : dc.status === "ISSUED"),
                ...(returnable && totalOut > 0
                  ? { prompt: { key: "reason", required: true, message: `Close ${dc.number} with ${fmtQty(totalOut)} unit(s) still with the party?\nThey will be written off${writeOff > 0 ? ` (about ${fmtMoney(writeOff)} at cost)` : ""}.\n\nReason (required):` } }
                  : { confirm: `Close ${dc.number}? It can no longer be changed.`, prompt: { key: "reason", message: "Optional closing note:" } }),
              },
              {
                label: "Cancel challan", endpoint: `/api/delivery-challans/${dc.id}/cancel`, variant: "danger",
                hidden: !canWrite || !["DRAFT", "ISSUED"].includes(dc.status) || dc.returns.length > 0,
                ...(dc.status === "ISSUED"
                  ? { prompt: { key: "reason", required: true, message: `Cancel ${dc.number}? Stock comes back IN to ${wh}${dc.challanType === "NON_RETURNABLE" && dc.purpose !== "BRANCH_TRANSFER" ? " and the cost entry is reversed" : ""}.\n\nReason (required):` } }
                  : { confirm: `Cancel draft ${dc.number}?`, prompt: { key: "reason", message: "Optional reason:" } }),
              },
            ]} />
          </div>
        }
      />

      <div className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
        <StatusStepper steps={steps} current={dc.status} terminal={terminal} />
        {overdue && dc.expectedReturnDate && (
          <p className="mt-4 flex items-start gap-2 rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-800 ring-1 ring-rose-200">
            <Clock className="mt-0.5 h-4 w-4 shrink-0" />
            Overdue by {daysBetween(fmtDateInput(dc.expectedReturnDate), today)} day(s) — goods were due back on {fmtDate(dc.expectedReturnDate)}. {fmtQty(totalOut)} unit(s) still with {dc.party.name}.
          </p>
        )}
        {ewayMissing && ewbReq && (
          <p className="mt-3 flex items-start gap-2 rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-800 ring-1 ring-amber-200" role="status">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <span>
              E-way bill {ewbReq.message.charAt(0).toLowerCase()}{ewbReq.message.slice(1)}{" "}
              {dc.status === "DRAFT"
                ? "Issue the challan, then generate the e-way bill before the goods leave."
                : ewbDraft
                  ? `Draft e-way bill ${ewbDraft.number} is prepared — generate it before the goods move.`
                  : "No e-way bill number is recorded yet — prepare it before the goods move."}
            </span>
          </p>
        )}
        {canBill && eligible.ok && (
          <p className="mt-3 flex items-start gap-2 rounded-md bg-emerald-50 px-3 py-2 text-sm text-emerald-800 ring-1 ring-emerald-200">
            <FileText className="mt-0.5 h-4 w-4 shrink-0" />
            {dc.purpose === "APPROVAL"
              ? "Goods the customer keeps can be billed from this challan — record what came back first."
              : "Ready to bill: convert this challan to a sales invoice when the customer is to be charged."}
          </p>
        )}
      </div>

      {/* Whether an e-way bill is needed, the bills covering this challan and a link to prepare one (e-way bill roles only). */}
      <EwbPanel refType="DLC" refId={dc.id} user={user} />

      <div className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
        <div className="mb-4 flex flex-wrap items-center gap-2">
          <Badge status={dc.status} label={dcStatusLabel(dc.status)} />
          <Badge status="PLAIN" label={typeLabel(dc.challanType)} />
          {overdue && <Badge status="OVERDUE" label="Overdue" />}
          {dc.issuedAt && <span className="text-xs text-slate-400">issued {fmtDateTime(dc.issuedAt)}</span>}
          {dc.closedAt && <span className="text-xs text-slate-400">· closed {fmtDateTime(dc.closedAt)}</span>}
        </div>
        <DetailGrid items={[
          { label: "Challan date", value: fmtDate(dc.date) },
          { label: "Purpose", value: purposeLabel(dc.purpose) },
          { label: "Return by", value: returnable ? fmtDate(dc.expectedReturnDate) : "Not returnable" },
          { label: "Warehouse", value: wh },
          { label: "Party", value: <Link href={`/parties/${dc.party.id}`} className={linkCls}>{dc.party.name}</Link> },
          { label: "Party GSTIN", value: dc.party.gstin ?? "Unregistered" },
          { label: "Ship to", value: <span className="whitespace-pre-line">{[dc.shipToName, dc.shipToAddress].filter(Boolean).join("\n") || "-"}</span> },
          { label: "Place of supply", value: stateLabel(dc.shipToStateCode ?? dc.party.stateCode) || "-" },
          { label: "Their reference", value: dc.referenceNo ? `${dc.referenceNo}${dc.referenceDate ? ` · ${fmtDate(dc.referenceDate)}` : ""}` : "-" },
          { label: "Sales order", value: dc.salesOrder
            ? (linkable.has(`/sales-orders/${dc.salesOrder.id}`) ? <Link href={`/sales-orders/${dc.salesOrder.id}`} className={linkCls}>{dc.salesOrder.number}</Link> : dc.salesOrder.number)
            : "-" },
          { label: "Jobcard", value: dc.jobcard
            ? (linkable.has(`/jobcards/${dc.jobcard.id}`) ? <Link href={`/jobcards/${dc.jobcard.id}`} className={linkCls}>{dc.jobcard.number}</Link> : dc.jobcard.number)
            : "-" },
          { label: billedHere ? "Billed in invoice" : "Against invoice", value: dc.invoice
            ? (linkable.has(`/invoices/${dc.invoice.id}`) ? <Link href={`/invoices/${dc.invoice.id}`} className={linkCls}>{dc.invoice.number}</Link> : dc.invoice.number)
            : "-" },
          { label: "Transport", value: [dc.transportMode?.replace(/_/g, " ").toLowerCase(), dc.transporterName].filter(Boolean).join(" · ") || "-" },
          { label: "Vehicle / LR", value: [dc.vehicleNo, dc.lrNo ? `LR ${dc.lrNo}` : null].filter(Boolean).join(" · ") || "-" },
          { label: "E-way bill", value: dc.ewayBillNo || ewbGenerated?.ewbNo || "-" },
          { label: "Driver", value: dc.driverName ? `${dc.driverName}${dc.driverPhone ? ` · ${dc.driverPhone}` : ""}` : "-" },
          { label: "Created by", value: dc.createdById ? userName.get(dc.createdById) ?? "-" : "-" },
        ]} />

        <div className="mt-5">
          <LineTable
            columns={[
              { label: "#" }, { label: "Goods" }, { label: "HSN" }, { label: "Qty" }, { label: "Rate" }, { label: "Value" }, { label: "GST %" },
              ...(returnable ? [{ label: "Returned" }, { label: "Still out" }] : []),
              { label: "Remarks" },
            ]}
            rows={dc.lines.map((l, i) => ({
              key: l.id,
              cells: [
                i + 1,
                <div key="d">
                  <div className="font-medium text-slate-800">{l.description}</div>
                  {l.item && <Link href={`/items/${l.item.id}`} className="text-[11px] text-indigo-600 hover:underline">{l.item.code}</Link>}
                  {!l.item && <span className="text-[11px] text-slate-400">free text — no stock movement</span>}
                </div>,
                l.hsnCode ?? "-",
                `${fmtQty(Number(l.qty))} ${l.uom ?? ""}`,
                fmtMoney(Number(l.rate)),
                fmtMoney(Number(l.value)),
                `${Number(l.gstRate)}%`,
                ...(returnable ? [
                  fmtQty(Number(l.returnedQty)),
                  <span key="o" className={outstanding[i] > 0 && dc.status !== "CANCELLED" ? "font-semibold text-amber-700" : "text-slate-400"}>{fmtQty(outstanding[i])}</span>,
                ] : []),
                l.remarks ?? "",
              ],
            }))}
          />
          <div className="mt-3 flex flex-wrap justify-end gap-6 text-sm">
            <span className="text-slate-500">Total qty <b className="tabular-nums text-slate-800">{fmtQty(Number(dc.totalQty))}</b></span>
            {returnable && <span className="text-slate-500">Still out <b className="tabular-nums text-amber-700">{fmtQty(totalOut)}</b></span>}
            <span className="text-slate-500">Value <b className="tabular-nums text-slate-800">{fmtMoney(Number(dc.totalValue))}</b></span>
          </div>
        </div>
        {dc.notes && <p className="mt-4 whitespace-pre-line rounded-lg bg-slate-50 px-3 py-2 text-sm text-slate-600">{dc.notes}</p>}
        {dc.terms && <p className="mt-2 whitespace-pre-line text-xs text-slate-400">Terms: {dc.terms}</p>}
      </div>

      {/* Lots / serials the tracked lines left in (renders nothing without lot- or serial-tracked lines). */}
      <DocLotsSection refType="DLC" refId={dc.id} user={user} />

      {returnable && (
        <div className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
          <h2 className="mb-3 text-sm font-semibold text-slate-800">Returns</h2>
          {dc.returns.length === 0 ? (
            <p className="text-sm text-slate-400">
              {open ? "Nothing has come back yet. Use “Record return” when the goods arrive." : "No returns recorded."}
            </p>
          ) : (
            <LineTable
              columns={[{ label: "Return no." }, { label: "Date" }, { label: "Goods back" }, { label: "Received by" }, { label: "Notes" }]}
              rows={dc.returns.map((r) => ({
                key: r.id,
                cells: [
                  <span key="n" className="font-medium text-indigo-700">{r.number}</span>,
                  fmtDate(r.date),
                  <ul key="l" className="space-y-0.5">
                    {r.lines.map((rl) => (
                      <li key={rl.id}>
                        {fmtQty(Number(rl.qty))} {rl.line.uom ?? ""} · {rl.line.description}
                        {rl.condition && rl.condition !== "OK" && <span className="ml-1 rounded bg-amber-50 px-1 text-[11px] text-amber-700 ring-1 ring-amber-200">{condLabel(rl.condition)}</span>}
                        {rl.remarks && <span className="text-xs text-slate-400"> — {rl.remarks}</span>}
                      </li>
                    ))}
                  </ul>,
                  r.receivedById ? userName.get(r.receivedById) ?? "-" : "-",
                  r.notes ?? "",
                ],
              }))}
            />
          )}
        </div>
      )}

      <div className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
        <h2 className="mb-3 text-sm font-semibold text-slate-800">Stock movements</h2>
        {movements.length === 0 ? (
          <p className="text-sm text-slate-400">
            {dc.status === "DRAFT" ? "No stock has moved yet — issuing the challan takes the goods out of stock." : "No stock movements (free-text lines only)."}
          </p>
        ) : (
          <LineTable
            columns={[{ label: "Date" }, { label: "Movement" }, { label: "Reference" }, { label: "Item" }, { label: "Store" }, { label: "In" }, { label: "Out" }, { label: "Balance after" }]}
            rows={movements.map((m) => ({
              key: m.id,
              cells: [
                fmtDate(m.date),
                REF_LABELS[m.refType] ?? m.refType,
                m.refNo ?? "-",
                `${m.item.code} · ${m.item.name}`,
                m.warehouse.code,
                Number(m.qtyIn) > 0 ? <span key="i" className="text-emerald-700">+{fmtQty(Number(m.qtyIn))}</span> : "",
                Number(m.qtyOut) > 0 ? <span key="o" className="text-rose-700">−{fmtQty(Number(m.qtyOut))}</span> : "",
                fmtQty(Number(m.balance)),
              ],
            }))}
          />
        )}
      </div>

      <div className="rounded-xl bg-white p-5 text-xs shadow-sm ring-1 ring-slate-200">
        <span className="font-semibold text-slate-700">Lifecycle:</span>
        <span className="text-slate-500">
          {returnable
            ? " DRAFT (editable) → ISSUED (stock OUT) → returns bring stock back IN (PARTLY RETURNED → RETURNED) → CLOSED. Closing with goods still out writes them off. Cancel is possible until something is returned."
            : " DRAFT (editable) → ISSUED (stock OUT) → INVOICED (supply / sample billed) or CLOSED. Cancel brings the stock back while nothing is billed."}
        </span>
      </div>

      <AuditHistory entity="DeliveryChallan" id={dc.id} />
    </div>
  );
}
