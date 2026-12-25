import Link from "next/link";
import { Undo2 } from "lucide-react";
import { Badge, Card, td, th } from "@/components/ui";
import { can } from "@/lib/permissions";
import { fmtDate, fmtMoney } from "@/lib/format";
import { vendorBillDeductions, vendorBillTdsQuote } from "@/server/api/tds";
import { TdsActionButton } from "./TdsActionButton";
import { VendorBillTdsForm } from "./VendorBillTdsForm";

const OPEN = new Set(["POSTED", "PARTIALLY_PAID", "PARTIALLY_RETURNED"]);

/**
 * TDS card of a vendor bill: deductions made on it (with reversal while not deposited) and,
 * while the bill is open and has no active deduction, the live calculation and "Deduct TDS".
 * Nothing renders for roles without TDS access.
 */
export async function VendorBillTdsPanel({ billId, role }: { billId: number; role: string }) {
  if (!can(role, "tds", "read")) return null;
  const canWrite = can(role, "tds", "write");
  const [quote, deductions] = await Promise.all([vendorBillTdsQuote(billId), vendorBillDeductions(billId)]);
  const active = deductions.find((d) => d.status !== "CANCELLED");
  const open = OPEN.has(quote.bill.status);
  // Paid in full although TDS was due on it: say so instead of hiding the card.
  const paidWithoutTds = !active && quote.bill.status === "PAID" && quote.party.tdsApplicable && !!quote.section && quote.amount > 0;
  if (!deductions.length && !open && !paidWithoutTds && !(quote.bill.status === "DRAFT" && quote.party.tdsApplicable)) return null;

  return (
    <Card
      title="TDS"
      className="mt-6"
      actions={<Link href="/tds" className="text-xs font-medium text-indigo-600 hover:text-indigo-800">TDS register</Link>}
    >
      {deductions.length > 0 && (
        <div className="mb-4 overflow-x-auto">
          <table className="w-full border-collapse">
            <thead>
              <tr>
                <th className={th}>TDS no.</th><th className={th}>Date</th><th className={th}>Section</th>
                <th className={`${th} text-right`}>Base</th><th className={`${th} text-right`}>Rate</th><th className={`${th} text-right`}>TDS</th>
                <th className={th}>Status</th><th className={th}>Deposit</th><th className={th} />
              </tr>
            </thead>
            <tbody>
              {deductions.map((d) => (
                <tr key={d.id} className="border-t border-slate-100">
                  <td className={td}><Link href={`/tds?q=${encodeURIComponent(d.number)}&fy=${d.financialYear}&status=ALL`} className="font-medium text-indigo-700 hover:underline">{d.number}</Link></td>
                  <td className={td}>{fmtDate(d.date)}</td>
                  <td className={td}>{d.sectionCode}</td>
                  <td className={`${td} text-right tabular-nums`}>{fmtMoney(d.baseAmount)}</td>
                  <td className={`${td} text-right tabular-nums`}>{d.rate}%</td>
                  <td className={`${td} text-right font-medium tabular-nums`}>{fmtMoney(d.amount)}</td>
                  <td className={td}>
                    <Badge status={d.overdue ? "OVERDUE" : d.status} label={d.overdue ? "Deposit overdue" : undefined} />
                  </td>
                  <td className={td}>
                    {d.challanNo
                      ? <Link href={`/tds/challans?q=${encodeURIComponent(d.challanNo)}`} className="text-indigo-700 hover:underline">{d.challanNo} · {fmtDate(d.challanDate)}</Link>
                      : d.status === "PENDING_DEPOSIT" ? `Due ${fmtDate(d.dueDate)}` : "-"}
                  </td>
                  <td className={`${td} text-right`}>
                    {canWrite && d.status === "PENDING_DEPOSIT" && d.refType === "VENDOR_BILL" && (
                      <TdsActionButton
                        label="Reverse TDS"
                        title={`Reverse TDS ${d.number}?`}
                        endpoint={`/api/tds/deductions/${d.id}/cancel`}
                        variant="danger"
                        icon={<Undo2 className="h-3.5 w-3.5" aria-hidden="true" />}
                        reasonLabel="Reason for the reversal"
                        confirmLabel="Reverse TDS"
                        message={<>A reversal journal (Dr TDS Payable / Cr Sundry Creditors {fmtMoney(d.amount)}) is posted today and the TDS settlement is removed from this bill, so its outstanding goes up by {fmtMoney(d.amount)}.</>}
                      />
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {!active && open && <VendorBillTdsForm billId={billId} initial={quote} canWrite={canWrite} />}
      {!active && quote.bill.status === "DRAFT" && (
        <p className="text-sm text-slate-600">
          Post the bill to the ledger to deduct TDS.
          {quote.section && quote.amount > 0 ? ` Expected: ${fmtMoney(quote.amount)} u/s ${quote.section.code} at ${quote.rate}%.` : ""}
        </p>
      )}
      {paidWithoutTds && (
        <p className="rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-800 ring-1 ring-amber-200">
          TDS of {fmtMoney(quote.amount)} u/s {quote.section?.code} was due on this bill, but it is paid in full without it.
          Reverse a payment to deduct the TDS here, or deduct it as catch-up on the next bill of this supplier once the year total is above the annual limit.
          Late deduction attracts interest (s.201(1A)).
        </p>
      )}
      {!active && !open && !paidWithoutTds && quote.bill.status !== "DRAFT" && deductions.length > 0 && (
        <p className="text-sm text-slate-500">No active TDS on this bill.</p>
      )}
    </Card>
  );
}
