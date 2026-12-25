import Link from "next/link";
import { notFound } from "next/navigation";
import { BadgeCheck, Ban, CalendarX2, FileCheck2, HandCoins, Info, TriangleAlert } from "lucide-react";
import { requirePageAccess } from "@/lib/scoping";
import { posInt } from "@/lib/api";
import { can } from "@/lib/permissions";
import { fmtDate, fmtDateTime, fmtMoney, fmtQty, todayISO } from "@/lib/format";
import { rupeesInWords } from "@/lib/words";
import { stateLabel } from "@/lib/partyMaster";
import { Badge, Card, PageHeader } from "@/components/ui";
import { DetailGrid, LineTable } from "@/components/DocDetail";
import { StatusStepper } from "@/components/dc/StatusStepper";
import { ProformaActions } from "@/components/proforma/ProformaActions";
import { PROFORMA_STATUS_LABELS, PROFORMA_STEPS, daysBetweenISO, r2, taxByRate } from "@/components/proforma/meta";
import { canConvertProforma, loadProforma, proformaView } from "@/server/api/proforma";

export const dynamic = "force-dynamic";

export default async function ProformaInvoicePage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("proforma-invoices");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const pi = await loadProforma(recordId);
  if (!pi) notFound();
  const today = todayISO();
  const v = proformaView(pi, today);
  const canWrite = can(user.role, "proforma-invoices", "write");
  const canAdvance = can(user.role, "advances", "write");
  const canSeeAdvances = can(user.role, "advances", "read");
  const canSeeInvoice = can(user.role, "invoices", "read");

  const daysLeft = v.validUntil ? daysBetweenISO(today, v.validUntil) : null;
  const requested = v.advanceRequestedAmount;
  const received = v.advanceReceived.net;
  const toCollect = requested !== null ? r2(Math.max(0, requested - received)) : null;
  const rates = taxByRate(v.lines);
  const noHsn = v.lines.map((l, i) => (l.hsnCode ? null : i + 1)).filter((n): n is number => n !== null);
  const advanceHref = `/advances/new?direction=RECEIVED&partyId=${v.party.id}&proformaId=${v.id}`;
  const showReceiveAdvance = canAdvance && (v.status === "DRAFT" || v.status === "SENT" || v.status === "ACCEPTED");
  const docLink = (href: string, label: string) => <Link href={href} className="font-medium text-indigo-700 hover:underline">{label}</Link>;

  const history = [
    { at: pi.createdAt, label: "Created" },
    { at: v.sentAt, label: "Marked as sent" },
    { at: v.acceptedAt, label: "Accepted by the customer" },
    { at: v.convertedAt, label: v.invoice ? `Converted into ${v.invoice.number}` : "Converted" },
    { at: v.cancelledAt, label: `Cancelled${v.cancelReason ? `: ${v.cancelReason}` : ""}` },
  ].filter((h): h is { at: Date; label: string } => Boolean(h.at));

  return (
    <div className="space-y-4">
      <PageHeader
        title={`Proforma ${v.number}`}
        subtitle={`${v.party.name} · ${fmtMoney(v.total)} · ${fmtDate(v.date)}`}
        actions={<Badge status={v.displayStatus} label={PROFORMA_STATUS_LABELS[v.displayStatus]} />}
      />

      <div className="flex flex-wrap items-start justify-between gap-3">
        <StatusStepper
          steps={PROFORMA_STEPS.map((s) => ({ key: s.key, label: s.label }))}
          current={v.status}
          terminal={v.status === "CANCELLED" ? { label: "Cancelled", note: v.cancelReason ?? undefined } : null}
        />
        <ProformaActions
          id={v.id}
          number={v.number}
          allowed={v.actions}
          canWrite={canWrite}
          canConvert={canConvertProforma(user.role)}
          proformaDate={v.date}
          today={today}
          total={fmtMoney(v.total)}
          reconvert={v.invoiceLinkBroken}
        />
      </div>

      {v.displayStatus === "EXPIRED" && (
        <Banner tone="amber" icon={<CalendarX2 className="h-4 w-4" aria-hidden="true" />}>
          The validity ended on {fmtDate(v.validUntil)}. Edit the proforma and extend “Valid until” to send it or record the acceptance, or cancel it.
        </Banner>
      )}
      {v.status === "CANCELLED" && (
        <Banner tone="rose" icon={<Ban className="h-4 w-4" aria-hidden="true" />}>
          Cancelled on {fmtDate(v.cancelledAt)}{v.cancelReason ? <> — {v.cancelReason}</> : null}.
        </Banner>
      )}
      {v.status === "CONVERTED" && v.invoice && !v.invoiceLinkBroken && (
        <Banner tone="emerald" icon={<FileCheck2 className="h-4 w-4" aria-hidden="true" />}>
          Converted into tax invoice {canSeeInvoice ? docLink(`/invoices/${v.invoice.id}`, v.invoice.number) : <b>{v.invoice.number}</b>} ({v.invoice.status.toLowerCase().replace(/_/g, " ")}) on {fmtDate(v.convertedAt)}.
          {v.invoice.status === "DRAFT" ? " Review and issue the invoice to post it." : ""}
        </Banner>
      )}
      {v.invoiceLinkBroken && (
        <Banner tone="amber" icon={<TriangleAlert className="h-4 w-4" aria-hidden="true" />}>
          The tax invoice made from this proforma was {v.invoice ? "cancelled" : "deleted"}. Convert the proforma again, or cancel it.
        </Banner>
      )}
      {v.status === "ACCEPTED" && (
        <Banner tone="indigo" icon={<BadgeCheck className="h-4 w-4" aria-hidden="true" />}>
          Accepted on {fmtDate(v.acceptedAt)} — the price is firm. Convert it into a tax invoice when the goods or services are supplied.
        </Banner>
      )}
      {noHsn.length > 0 && v.status !== "CANCELLED" && v.status !== "CONVERTED" && (
        <Banner tone="amber" icon={<TriangleAlert className="h-4 w-4" aria-hidden="true" />}>
          {noHsn.length === 1 ? "Line" : "Lines"} {noHsn.join(", ")} {noHsn.length === 1 ? "has" : "have"} no HSN / SAC code. Set it on the item master (HSN approvals): the tax invoice prints the item&apos;s code
          {v.actions.includes("edit") ? ", and saving this proforma again picks it up here." : "."}
        </Banner>
      )}

      <Card>
        <DetailGrid items={[
          { label: "Customer", value: docLink(`/parties/${v.party.id}`, v.party.name) },
          { label: "Customer GSTIN", value: v.party.gstin ?? "Unregistered" },
          { label: "Customer state", value: stateLabel(v.party.stateCode) || "-" },
          { label: "Place of supply", value: `${stateLabel(v.placeOfSupplyStateCode) || "-"} · ${v.interState ? "IGST" : "CGST + SGST"}` },
          { label: "Proforma date", value: fmtDate(v.date) },
          {
            label: "Valid until",
            value: v.validUntil ? (
              <span>
                {fmtDate(v.validUntil)}
                {(v.status === "DRAFT" || v.status === "SENT") && daysLeft !== null && (
                  <span className={`ml-1.5 text-xs ${daysLeft < 0 ? "text-rose-600" : daysLeft <= 3 ? "text-amber-600" : "text-slate-500"}`}>
                    {daysLeft < 0 ? `expired ${-daysLeft} day${daysLeft === -1 ? "" : "s"} ago` : daysLeft === 0 ? "last day" : `${daysLeft} day${daysLeft === 1 ? "" : "s"} left`}
                  </span>
                )}
              </span>
            ) : "-",
          },
          { label: "Customer reference", value: v.customerRef ?? "-" },
          { label: "Quotation", value: v.quotation ? docLink(`/quotations/${v.quotation.id}`, v.quotation.number) : "-" },
          { label: "Sales order", value: v.salesOrder ? docLink(`/sales-orders/${v.salesOrder.id}`, v.salesOrder.number) : "-" },
          { label: "Deal", value: v.deal ? docLink(`/crm/deals/${v.deal.id}`, `${v.deal.number} · ${v.deal.name}`) : "-" },
          { label: "Tax invoice", value: v.invoice ? (canSeeInvoice ? docLink(`/invoices/${v.invoice.id}`, v.invoice.number) : v.invoice.number) : "-" },
          { label: "Advance requested", value: requested !== null ? `${fmtMoney(requested)}${v.advanceRequestedPct !== null ? ` (${v.advanceRequestedPct}%)` : ""}` : "None" },
        ]} />
      </Card>

      <Card title={`Lines (${v.lines.length})`}>
        <LineTable
          columns={[
            { label: "#" }, { label: "Item" }, { label: "HSN / SAC" }, { label: "Qty" }, { label: "Rate" }, { label: "Disc %" },
            { label: "Taxable" }, { label: "GST %" },
            ...(v.interState ? [{ label: "IGST" }] : [{ label: "CGST" }, { label: "SGST" }]),
            { label: "Total" },
          ]}
          rows={v.lines.map((l, i) => ({
            key: l.id,
            cells: [
              <span key="n" className="text-slate-400">{i + 1}</span>,
              <div key="i">
                <div className="font-medium text-slate-900">{l.description}</div>
                <div className="text-[11px] text-slate-400">{l.itemCode ?? "Item removed from the master"}</div>
              </div>,
              l.hsnCode ?? "-",
              <span key="q" className="tabular-nums">{fmtQty(l.qty)} {l.uom ?? ""}</span>,
              <span key="r" className="tabular-nums">{fmtMoney(l.rate)}</span>,
              <span key="d" className="tabular-nums">{l.discountPct ? `${l.discountPct}%` : "-"}</span>,
              <span key="t" className="tabular-nums">{fmtMoney(l.taxableValue)}</span>,
              <span key="g" className="tabular-nums">{l.gstRate}%</span>,
              ...(v.interState
                ? [<span key="ig" className="tabular-nums">{fmtMoney(l.igst)}</span>]
                : [<span key="cg" className="tabular-nums">{fmtMoney(l.cgst)}</span>, <span key="sg" className="tabular-nums">{fmtMoney(l.sgst)}</span>]),
              <span key="lt" className="font-medium tabular-nums text-slate-900">{fmtMoney(l.lineTotal)}</span>,
            ],
          }))}
        />
        <div className="mt-4 flex flex-wrap items-start justify-between gap-6">
          <div className="min-w-[260px] flex-1">
            <table className="w-full max-w-md text-xs">
              <thead>
                <tr className="text-left text-[10px] font-semibold uppercase tracking-wide text-slate-400">
                  <th className="py-1">GST rate</th><th className="py-1 text-right">Taxable</th>
                  {v.interState ? <th className="py-1 text-right">IGST</th> : <><th className="py-1 text-right">CGST</th><th className="py-1 text-right">SGST</th></>}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-slate-600">
                {rates.map((g) => (
                  <tr key={g.rate}>
                    <td className="py-1">{g.rate}%</td>
                    <td className="py-1 text-right tabular-nums">{fmtMoney(g.taxable)}</td>
                    {v.interState
                      ? <td className="py-1 text-right tabular-nums">{fmtMoney(g.igst)}</td>
                      : <><td className="py-1 text-right tabular-nums">{fmtMoney(g.cgst)}</td><td className="py-1 text-right tabular-nums">{fmtMoney(g.sgst)}</td></>}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="w-full max-w-xs space-y-1 text-sm">
            <TotalRow label="Subtotal" value={fmtMoney(v.subtotal)} />
            {v.discountTotal > 0 && <TotalRow label="Discount" value={`- ${fmtMoney(v.discountTotal)}`} />}
            <TotalRow label="Taxable value" value={fmtMoney(v.taxable)} strong />
            {v.interState
              ? <TotalRow label="IGST" value={fmtMoney(v.igstTotal)} />
              : <><TotalRow label="CGST" value={fmtMoney(v.cgstTotal)} /><TotalRow label="SGST" value={fmtMoney(v.sgstTotal)} /></>}
            {v.roundOff !== 0 && <TotalRow label="Round off" value={`${v.roundOff > 0 ? "+" : "-"} ${fmtMoney(Math.abs(v.roundOff))}`} />}
            <div className="flex justify-between border-t border-slate-200 pt-1.5 text-base font-bold text-slate-900">
              <span>Total</span><span className="tabular-nums">{fmtMoney(v.total)}</span>
            </div>
            <p className="text-right text-[11px] italic text-slate-500">{rupeesInWords(v.total)}</p>
          </div>
        </div>
      </Card>

      <Card
        title="Advances against this proforma"
        actions={showReceiveAdvance ? (
          <Link href={advanceHref} className="inline-flex items-center gap-1.5 rounded-md bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-700">
            <HandCoins className="h-3.5 w-3.5" aria-hidden="true" /> Receive advance
          </Link>
        ) : undefined}
      >
        <div className="mb-3 grid grid-cols-1 gap-3 sm:grid-cols-3">
          <Stat label="Requested" value={requested !== null ? fmtMoney(requested) : "None"} sub={v.advanceRequestedPct !== null ? `${v.advanceRequestedPct}% of ${fmtMoney(v.total)}` : requested !== null ? "fixed amount" : "no advance asked"} />
          <Stat label="Received (net of refunds)" value={fmtMoney(received)} sub={`${v.advanceReceived.count} receipt${v.advanceReceived.count === 1 ? "" : "s"}${v.advanceReceived.refunded > 0 ? ` · ${fmtMoney(v.advanceReceived.refunded)} refunded` : ""}`} tone={received > 0 ? "text-emerald-700" : undefined} />
          <Stat label="Still to collect" value={toCollect !== null ? fmtMoney(toCollect) : "-"} sub={toCollect === 0 && requested !== null ? "advance received in full" : requested !== null ? "against the advance requested" : ""} tone={toCollect ? "text-amber-700" : undefined} />
        </div>
        {v.advances.length === 0 ? (
          <p className="rounded-lg bg-slate-50 px-3 py-4 text-center text-sm text-slate-500">
            No advance received against this proforma yet.
            {showReceiveAdvance ? " Record the customer's payment with “Receive advance” — it is adjusted against the tax invoice later." : ""}
          </p>
        ) : (
          <LineTable
            columns={[{ label: "Advance" }, { label: "Date" }, { label: "Mode" }, { label: "Reference" }, { label: "Amount" }, { label: "Adjusted" }, { label: "Refunded" }, { label: "Status" }]}
            rows={v.advances.map((a) => ({
              key: a.id,
              cells: [
                canSeeAdvances ? docLink(`/advances/${a.id}`, a.number) : a.number,
                fmtDate(a.date),
                a.mode,
                a.reference ?? "-",
                <span key="a" className="tabular-nums">{fmtMoney(a.amount)}</span>,
                <span key="j" className="tabular-nums">{fmtMoney(a.adjustedAmount)}</span>,
                <span key="r" className="tabular-nums">{fmtMoney(a.refundedAmount)}</span>,
                <Badge key="s" status={a.status} />,
              ],
            }))}
          />
        )}
      </Card>

      <div className="grid gap-4 lg:grid-cols-3">
        <Card title="Payment instructions">
          <p className="whitespace-pre-line text-sm text-slate-700">{v.paymentInstructions || "Not given."}</p>
        </Card>
        <Card title="Terms and conditions">
          <p className="whitespace-pre-line text-sm text-slate-700">{v.terms || "None."}</p>
        </Card>
        <Card title="Notes and history">
          {v.notes && <p className="mb-3 whitespace-pre-line text-sm text-slate-700">{v.notes}</p>}
          <ol className="space-y-1.5 text-xs text-slate-600">
            {history.map((h) => (
              <li key={h.label} className="flex gap-2">
                <span className="w-32 shrink-0 tabular-nums text-slate-400">{fmtDateTime(h.at)}</span>
                <span>{h.label}</span>
              </li>
            ))}
          </ol>
          <p className="mt-3 flex items-start gap-1.5 text-[11px] text-slate-400">
            <Info className="mt-0.5 h-3 w-3 shrink-0" aria-hidden="true" />
            A proforma is not a tax invoice: no GST, stock or ledger entry is made until it is converted and the invoice is issued.
          </p>
        </Card>
      </div>
    </div>
  );
}

function Banner({ tone, icon, children }: { tone: "amber" | "rose" | "emerald" | "indigo"; icon: React.ReactNode; children: React.ReactNode }) {
  const cls = {
    amber: "bg-amber-50 text-amber-800 ring-amber-200",
    rose: "bg-rose-50 text-rose-800 ring-rose-200",
    emerald: "bg-emerald-50 text-emerald-800 ring-emerald-200",
    indigo: "bg-indigo-50 text-indigo-800 ring-indigo-200",
  }[tone];
  return <div className={`flex items-start gap-2 rounded-lg px-3 py-2 text-sm ring-1 ${cls}`}><span className="mt-0.5 shrink-0">{icon}</span><div>{children}</div></div>;
}

function TotalRow({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return <div className={`flex justify-between ${strong ? "font-medium text-slate-800" : "text-slate-600"}`}><span>{label}</span><span className="tabular-nums">{value}</span></div>;
}

function Stat({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone?: string }) {
  return (
    <div className="rounded-lg bg-slate-50 px-3 py-2">
      <div className="text-[11px] font-medium uppercase tracking-wide text-slate-400">{label}</div>
      <div className={`mt-0.5 text-lg font-bold tabular-nums ${tone ?? "text-slate-800"}`}>{value}</div>
      {sub && <div className="text-[11px] text-slate-500">{sub}</div>}
    </div>
  );
}
