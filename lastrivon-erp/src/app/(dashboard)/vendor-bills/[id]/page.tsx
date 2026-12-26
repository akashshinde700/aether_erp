import { posInt } from "@/lib/api";
import { notFound } from "next/navigation";
import Link from "next/link";
import { prisma } from "@/lib/db";
import { PageHeader, Card, Badge, LinkButton } from "@/components/ui";
import { DetailGrid, LineTable, TotalsBox } from "@/components/DocDetail";
import { DocActions } from "@/components/DocActions";
import { SimpleAttachmentPanel } from "@/components/SimpleAttachmentPanel";
import { AuditHistory } from "@/components/AuditHistory";
import { StatusStepper } from "@/components/dc/StatusStepper";
import { can } from "@/lib/permissions";
import { requirePageAccess } from "@/lib/scoping";
import { fmtMoney, fmtDate, fmtQty } from "@/lib/format";
import { OPEN_VENDOR_BILL_STATUSES, vendorBillOutstanding, type BillMatch } from "@/lib/vendorBill";
import { ACTIONABLE_ADVANCE_STATUSES } from "@/lib/advances";
import { billMatch } from "@/server/api/apMatch";
import { VendorBillTdsPanel } from "@/components/tds/VendorBillTdsPanel";
import { ReasonPostButton } from "../../grn/[id]/ReasonPostButton";
import { VendorBillPostPanel } from "./VendorBillPostPanel";
import { billSourceDocs } from "./_billView";
import { VendorBillPayForm } from "./VendorBillPayForm";
import { listLedgers } from "@/server/api/ledgers";
import { paymentModeLabel } from "@/lib/banking";

export const dynamic = "force-dynamic";

const linkCls = "text-indigo-700 hover:underline";
const pct = (n: number | null) => (n === null ? "-" : `${n > 0 ? "+" : ""}${n.toFixed(2).replace(/\.00$/, "")}%`);
const VB_STEPS = [
  { key: "DRAFT", label: "Draft" },
  { key: "POSTED", label: "Posted" },
  { key: "PARTIALLY_PAID", label: "Part paid" },
  { key: "PAID", label: "Paid" },
];

/** Line flag of the three-way match, in words. */
function lineFlag(l: BillMatch["lines"][number], tolerancePct: number): { text: string; cls: string } {
  if (l.over) return { text: `Above the ${l.refSource === "GRN" ? "GRN" : "PO"} rate by more than ${tolerancePct}%`, cls: "text-rose-700 font-medium" };
  if (l.gstMismatch) return { text: "GST rate differs from the GRN", cls: "text-amber-700" };
  if (l.under) return { text: "Below the reference rate", cls: "text-amber-700" };
  if (l.refRate === null) return { text: "No rate to compare", cls: "text-slate-500" };
  return { text: "Matches", cls: "text-emerald-700" };
}

export default async function VendorBillDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("vendor-bills");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const vb = await prisma.vendorBill.findUnique({
    where: { id: recordId },
    include: {
      party: true,
      grn: { include: { po: { select: { id: true, number: true } } } },
      project: { select: { id: true, code: true, name: true } },
      lines: { orderBy: { id: "asc" }, include: { grnLine: { select: { grn: { select: { id: true, number: true, po: { select: { id: true, number: true } } } } } } } },
      purchaseReturns: { select: { id: true, status: true } },
      payments: { orderBy: { date: "asc" } },
      // Round 6: payments that settle several bills at once (advance adjustments have their own card)
      paymentAllocations: { where: { advanceAdjustment: null }, orderBy: { id: "asc" }, include: { payment: true } },
    },
  });
  if (!vb) notFound();
  const canWrite = can(user.role, "vendor-bills", "write");
  const canPay = can(user.role, "payments", "write");
  const canAdvances = can(user.role, "advances");
  const outstanding = vendorBillOutstanding(vb);
  const isOpen = OPEN_VENDOR_BILL_STATUSES.includes(vb.status) && outstanding > 0;

  const ledgers = canPay && isOpen ? await listLedgers() : [];
  const [attachments, grnReturns, matchView, adjustments, openAdvance] = await Promise.all([
    prisma.attachment.findMany({
      where: { refType: "VENDOR_BILL", refId: vb.id },
      orderBy: { createdAt: "desc" },
      select: { id: true, filename: true, mimeType: true, size: true, category: true, refType: true, refId: true, uploadedById: true, createdAt: true },
    }),
    vb.grnId ? prisma.purchaseReturn.count({ where: { grnId: vb.grnId, status: { not: "CANCELLED" } } }) : Promise.resolve(0),
    // The match view is informative: a legacy bill it cannot evaluate still renders (the post re-checks).
    billMatch(vb.id, user, prisma).catch(() => null),
    // Advance adjustments raise amountPaid without a payment row: list them so the paid amount reads.
    canAdvances
      ? prisma.advanceAdjustment.findMany({
        where: { vendorBillId: vb.id, reversedAt: null },
        orderBy: [{ date: "asc" }, { id: "asc" }],
        include: { advance: { select: { id: true, number: true } } },
      })
      : Promise.resolve([]),
    canAdvances && isOpen && can(user.role, "advances", "write")
      ? prisma.partyAdvance.findFirst({
        where: { partyId: vb.partyId, direction: "PAID", status: { in: [...ACTIONABLE_ADVANCE_STATUSES] } },
        select: { id: true },
      })
      : Promise.resolve(null),
  ]);
  const hasLinkedReturns = grnReturns > 0 || vb.purchaseReturns.some((ret) => ret.status !== "CANCELLED");
  const match = matchView?.match ?? null;
  const override = matchView?.override ?? null;
  const sources = billSourceDocs(vb);
  const canGrn = can(user.role, "grn");
  const canPo = can(user.role, "purchase-orders");
  const isMatched = match ? match.kind === "LINES" : vb.lines.some((l) => l.grnLineId);
  const blocked = vb.status === "DRAFT" && !!match && match.enforced && match.over && !override;
  const adjustedTotal = adjustments.reduce((s, a) => s + Number(a.amount), 0);
  const canCancel = canWrite && vb.status !== "CANCELLED" && Number(vb.amountPaid) <= 0 && !hasLinkedReturns;
  const terminal = vb.status === "CANCELLED" ? { label: "Cancelled" }
    : vb.status === "RETURNED" ? { label: "Returned" }
      : null;
  const stepKey = vb.status === "PARTIALLY_RETURNED" ? "POSTED" : vb.status;

  return (
    <div>
      <PageHeader title={`Vendor Bill ${vb.number}`} subtitle={`${vb.party.name} — payments, advance adjustments and processed purchase returns reduce the payable`}
        actions={<div className="flex flex-wrap items-center justify-end gap-2">
          {openAdvance && <LinkButton href={`/advances?tab=supplier&partyId=${vb.partyId}`} label="Apply advance" variant="secondary" />}
          {canCancel && (
            <ReasonPostButton endpoint={`/api/vendor-bills/${vb.id}/cancel`} label="Cancel bill…" title={`Cancel bill ${vb.number}`}
              message={vb.status === "DRAFT"
                ? "The draft is cancelled and its GRN lines become billable again."
                : "The bill journal is reversed and its GRN lines become billable again. This cannot be undone."}
              confirmLabel="Cancel bill" icon="ban" />
          )}
          {canPay && isOpen && (
            <>
              <LinkButton href={`/payments/new?direction=PAYMENT&partyId=${vb.partyId}`} label="Pay several bills" variant="secondary" />
              <VendorBillPayForm billId={vb.id} billNumber={vb.number} partyName={vb.party.name} outstanding={Math.round(outstanding * 100) / 100} ledgers={ledgers} />
            </>
          )}
          <DocActions backHref="/vendor-bills" actions={[]} />
        </div>} />

      <div className="mb-3 overflow-x-auto">
        <StatusStepper steps={VB_STEPS} current={stepKey} terminal={terminal} />
      </div>

      {canWrite && vb.status === "DRAFT" && (
        <VendorBillPostPanel
          billId={vb.id}
          number={vb.number}
          confirmText={`Post ${vb.number} to the general ledger? A balanced journal clears any linked GRN accrual and posts Input GST & Creditors.`}
          hasInvoiceNo={Boolean(vb.supplierInvoiceNo)}
          invoiceRequired={Boolean(match?.enforced) && isMatched}
          canOverride={matchView?.canOverride ?? false}
          blockedMessages={blocked && match ? match.messages : []}
          billDate={vb.date.toISOString().slice(0, 10)}
        />
      )}

      <div className="rounded-lg bg-white p-5 ring-1 ring-slate-200">
        <DetailGrid items={[
          { label: "Bill No.", value: vb.number },
          { label: "Supplier", value: vb.party.name },
          { label: "Date", value: fmtDate(vb.date) },
          { label: "Due date", value: fmtDate(vb.dueDate) },
          { label: "Status", value: <Badge status={vb.status} /> },
          { label: "Supplier invoice", value: vb.supplierInvoiceNo ? `${vb.supplierInvoiceNo}${vb.supplierInvoiceDate ? ` · ${fmtDate(vb.supplierInvoiceDate)}` : ""}` : "-" },
          { label: "Linked GRN", value: sources.grns.length
            ? <span className="flex flex-wrap gap-x-2">{sources.grns.map((d) => canGrn ? <Link key={d.id} href={`/grn/${d.id}`} className={linkCls}>{d.number}</Link> : <span key={d.id}>{d.number}</span>)}</span>
            : "-" },
          { label: "Purchase order", value: sources.purchaseOrders.length
            ? <span className="flex flex-wrap gap-x-2">{sources.purchaseOrders.map((d) => canPo ? <Link key={d.id} href={`/purchase-orders/${d.id}`} className={linkCls}>{d.number}</Link> : <span key={d.id}>{d.number}</span>)}</span>
            : "-" },
          { label: "Reverse charge", value: vb.isReverseCharge ? "Yes (GST payable by us)" : "No" },
          { label: "Project", value: vb.project
            ? (can(user.role, "pm") ? <Link href={`/pm/projects/${vb.project.id}`} className={linkCls}>{vb.project.code} · {vb.project.name}</Link> : `${vb.project.code} · ${vb.project.name}`)
            : "-" },
          { label: "Paid so far", value: fmtMoney(Number(vb.amountPaid)) },
          { label: "Processed returns", value: fmtMoney(Number(vb.amountReturned)) },
          { label: "Net outstanding", value: fmtMoney(outstanding) },
        ]} />
        {vb.notes && <p className="mt-4 text-sm text-slate-600">{vb.notes}</p>}
      </div>

      <Card title="Bill lines" className="mt-6">
        <LineTable
          columns={[{ label: "Description" }, { label: "GRN" }, { label: "Qty" }, { label: "Rate" }, { label: "PO rate" }, { label: "GST %" }, { label: "Amount" }]}
          rows={vb.lines.map((l) => ({
            key: l.id,
            cells: [
              l.description,
              l.grnLine?.grn ? (canGrn ? <Link key="g" href={`/grn/${l.grnLine.grn.id}`} className={linkCls}>{l.grnLine.grn.number}</Link> : l.grnLine.grn.number) : "-",
              Number(l.qty).toLocaleString("en-IN"),
              fmtMoney(Number(l.rate)),
              l.poRate == null ? "-" : fmtMoney(Number(l.poRate)),
              l.gstRate == null ? "-" : `${Number(l.gstRate)}%`,
              fmtMoney(Number(l.amount)),
            ],
          }))} />
        <TotalsBox subtotal={Number(vb.subtotal)} total={Number(vb.total)} extra={[
          { label: "GST", value: fmtMoney(Number(vb.gstTotal)) },
          { label: "Paid", value: fmtMoney(Number(vb.amountPaid)) },
          { label: "Processed returns", value: fmtMoney(Number(vb.amountReturned)) },
          { label: "Net outstanding", value: fmtMoney(outstanding) },
        ]} />
      </Card>

      {match && <Card title="Three-way match (PO · GRN · bill)" className="mt-6">
        <div className="space-y-3 px-4 py-3 text-sm">
          <p className="text-slate-600">
            {match.kind === "LINES" ? "Matched line by line to goods receipt lines."
              : match.kind === "HEADER" ? "Linked to a goods receipt as a whole: the bill value is compared with the GRN value."
                : "Not linked to a goods receipt (services, expenses): there is nothing to match."}
            {match.kind !== "DIRECT" && ` Rate tolerance ${match.tolerancePct}% · ${match.enforced ? "enforced: a variance beyond it blocks posting" : "advisory (company policy off)"}.`}
          </p>
          {match.kind === "LINES" && match.lines.length > 0 && (
            <LineTable
              columns={[{ label: "Line" }, { label: "GRN" }, { label: "Item" }, { label: "Qty" }, { label: "Bill rate" }, { label: "PO / GRN rate" }, { label: "Variance" }, { label: "Check" }]}
              rows={match.lines.map((l) => {
                const f = lineFlag(l, match.tolerancePct);
                return {
                  key: `${l.index}-${l.grnLineId}`,
                  cells: [
                    String(l.index + 1), l.grnNumber, l.itemCode, fmtQty(l.qty), fmtMoney(l.billRate),
                    l.refRate === null ? "-" : `${fmtMoney(l.refRate)} (${l.refSource === "GRN" ? "GRN" : "PO"})`,
                    pct(l.variancePct),
                    <span key="f" className={f.cls}>{f.text}</span>,
                  ],
                };
              })} />
          )}
          {match.kind === "HEADER" && match.header && (
            <DetailGrid items={[
              { label: "Bill value", value: fmtMoney(match.header.billValue) },
              { label: `GRN value (${match.header.basis === "GROSS" ? "received" : "accepted"})`, value: fmtMoney(match.header.base) },
              { label: "Variance", value: match.header.noValue ? "GRN has no value to compare" : `${fmtMoney(match.header.variance)} (${pct(match.header.variancePct)})` },
              { label: "Check", value: match.header.over
                ? <span className="font-medium text-rose-700">Above the GRN value by more than {match.tolerancePct}%</span>
                : match.header.under ? <span className="text-amber-700">Below the GRN value</span>
                  : <span className="text-emerald-700">Matches</span> },
            ]} />
          )}
          {match.messages.length > 0 && (
            <ul className="list-disc space-y-0.5 pl-5 text-rose-700">{match.messages.map((m, i) => <li key={`m${i}`}>{m}</li>)}</ul>
          )}
          {match.warnings.length > 0 && (
            <ul className="list-disc space-y-0.5 pl-5 text-amber-700">{match.warnings.map((m, i) => <li key={`w${i}`}>{m}</li>)}</ul>
          )}
          {override && (
            <p className="rounded-md bg-amber-50 px-3 py-2 text-amber-800 ring-1 ring-amber-200">
              Match override on record{override.byName ? ` by ${override.byName}` : ""}: {override.reason}
            </p>
          )}
        </div>
      </Card>}

      {(vb.payments.length > 0 || vb.paymentAllocations.length > 0) && (
        <Card title="Payments" className="mt-6">
          <LineTable
            columns={[{ label: "Voucher" }, { label: "Date" }, { label: "Mode" }, { label: "Reference" }, { label: "Amount" }]}
            rows={[
              ...vb.payments.map((p) => ({ p, amount: Number(p.amount), shared: false })),
              ...vb.paymentAllocations.map((a) => ({ p: a.payment, amount: Number(a.amount), shared: true })),
            ].sort((x, y) => x.p.date.getTime() - y.p.date.getTime() || x.p.id - y.p.id).map(({ p, amount, shared }) => ({
              key: `${shared ? "a" : "p"}${p.id}`,
              cells: [
                <Link key="v" href={`/payments/${p.id}`} className={linkCls}>{p.number}</Link>,
                fmtDate(p.date),
                paymentModeLabel(p.mode),
                p.chequeNo ? `Chq ${p.chequeNo}` : p.reference ?? "-",
                shared ? <span key="m">{fmtMoney(amount)} <span className="text-xs text-slate-500">of {fmtMoney(Number(p.amount))} (several bills)</span></span> : fmtMoney(amount),
              ],
            }))} />
        </Card>
      )}

      {adjustments.length > 0 && (
        <Card title="Advances adjusted" className="mt-6"
          actions={<span className="text-xs text-slate-500">{fmtMoney(adjustedTotal)} of the paid amount comes from advances</span>}>
          <LineTable
            columns={[{ label: "Advance" }, { label: "Adjusted on" }, { label: "Amount" }]}
            rows={adjustments.map((a) => ({
              key: a.id,
              cells: [
                <Link key="a" href={`/advances/${a.advanceId}`} className={linkCls}>{a.advance.number}</Link>,
                fmtDate(a.date),
                fmtMoney(Number(a.amount)),
              ],
            }))} />
        </Card>
      )}

      <VendorBillTdsPanel billId={vb.id} role={user.role} />

      <div className="mt-6">
        <SimpleAttachmentPanel
          refType="VENDOR_BILL" refId={vb.id} attachments={attachments}
          heading="Vendor's bill copy (PDF/photo)"
          uploadLabel="Upload bill"
          emptyText="No scanned bill from the vendor yet — upload the bill copy the vendor shared."
          canUpload={canWrite} />
      </div>
      <AuditHistory entity="VendorBill" id={vb.id} className="mt-6" />
    </div>
  );
}
