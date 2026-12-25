import Link from "next/link";
import { prisma } from "@/lib/db";
import { Badge, PageHeader } from "@/components/ui";
import { fmtDate, fmtMoney, fmtQty } from "@/lib/format";
import { requirePageAccess } from "@/lib/scoping";
import { isIsoDateOnly } from "@/lib/gst-tally";
import { VENDOR_SCORE_MIN_RECEIPTS } from "@/lib/vendorScore";
import { istDayEnd, supplierPerformanceData } from "@/server/api/reports";
import { ReportError, ReportFilter, qs } from "../trial-balance/PeriodFilter";

export const dynamic = "force-dynamic";

const pct = (v: number | null) => (v === null ? "—" : `${Math.round(v * 1000) / 10}%`);

/** Active suppliers ranked by their vendor scorecard (quality, on-time delivery, returns) over a window. */
export default async function SupplierPerformancePage({ searchParams }: { searchParams: Promise<{ asOf?: string; days?: string }> }) {
  await requirePageAccess("reports");
  const sp = await searchParams;
  const errors: string[] = [];
  const asOfDay = sp.asOf?.trim() || "";
  if (asOfDay && !isIsoDateOnly(asOfDay)) errors.push(`"${asOfDay}" is not a valid date — showing today.`);
  const daysRaw = sp.days?.trim() ? Number(sp.days) : 365;
  const days = Number.isInteger(daysRaw) && daysRaw >= 30 && daysRaw <= 1095 ? daysRaw : 365;
  if (sp.days?.trim() && days !== daysRaw) errors.push("The window must be 30 to 1095 days — showing 365.");
  const asOf = asOfDay && isIsoDateOnly(asOfDay) ? new Date(istDayEnd(asOfDay).getTime() - 1) : undefined;
  const perf = await supplierPerformanceData(prisma, { asOf, windowDays: days });
  const scored = perf.rows.filter((r) => r.score !== null).length;

  return (
    <div className="space-y-5">
      <PageHeader
        title="Supplier Performance"
        subtitle={`Vendor scorecards over ${perf.windowDays} days (${fmtDate(perf.since)} – ${fmtDate(perf.asOf)}) · ${scored} of ${perf.rows.length} active suppliers scored`}
      />
      <ReportFilter
        fields={[
          { name: "asOf", label: "As of", type: "date", value: asOfDay && isIsoDateOnly(asOfDay) ? asOfDay : perf.asOf },
          { name: "days", label: "Window (days)", type: "number", value: String(perf.windowDays), min: 30, max: 1095 },
        ]}
        csvHref={`/api/reports/supplier-performance${qs({ asOf: asOfDay && isIsoDateOnly(asOfDay) ? asOfDay : undefined, days: perf.windowDays, format: "csv" })}`}
        print
        resetHref="/reports/supplier-performance"
      />
      {errors.map((e) => <ReportError key={e} message={e} />)}
      <div className="overflow-x-auto rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
        <table className="w-full border-collapse">
          <thead>
            <tr className="bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
              <th className="px-3 py-2 text-right">Rank</th>
              <th className="px-3 py-2 text-left">Supplier</th>
              <th className="px-3 py-2 text-right">Receipts</th>
              <th className="px-3 py-2 text-right">Quality</th>
              <th className="px-3 py-2 text-right">On time</th>
              <th className="px-3 py-2 text-right">Returns</th>
              <th className="px-3 py-2 text-right">Score</th>
              <th className="px-3 py-2 text-left">Risk</th>
              <th className="px-3 py-2 text-right">Accepted / rejected</th>
              <th className="px-3 py-2 text-right">Avg days late</th>
              <th className="px-3 py-2 text-right">Received value</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {perf.rows.map((r) => (
              <tr key={r.partyId} className="hover:bg-slate-50/60">
                <td className="px-3 py-2 text-right text-sm font-semibold tabular-nums text-slate-700">{r.rank ?? "—"}</td>
                <td className="px-3 py-2 text-sm">
                  <Link href={`/parties/${r.partyId}`} className="font-medium text-indigo-700 hover:underline">{r.name}</Link>
                  <span className="ml-1 font-mono text-xs text-slate-400">{r.code}</span>
                </td>
                <td className="px-3 py-2 text-right text-sm tabular-nums">{r.receipts}</td>
                <td className="px-3 py-2 text-right text-sm tabular-nums">{pct(r.quality)}</td>
                <td className="px-3 py-2 text-right text-sm tabular-nums">{pct(r.delivery)}</td>
                <td className="px-3 py-2 text-right text-sm tabular-nums">{pct(r.returns)}</td>
                <td className="px-3 py-2 text-right text-sm font-semibold tabular-nums">{r.score === null ? "—" : pct(r.score)}</td>
                <td className="px-3 py-2 text-sm">
                  {r.risk ? <Badge status={r.risk === "LOW" ? "APPROVED" : r.risk === "MEDIUM" ? "PENDING" : "REJECTED"} label={`${r.risk} risk`} /> : <span className="text-xs text-slate-400">Fewer than {VENDOR_SCORE_MIN_RECEIPTS} receipts</span>}
                </td>
                <td className="px-3 py-2 text-right text-sm tabular-nums">{fmtQty(r.acceptedQty)} / {fmtQty(r.rejectedQty)}</td>
                <td className="px-3 py-2 text-right text-sm tabular-nums">{r.avgDaysLate === null ? "—" : r.avgDaysLate}</td>
                <td className="px-3 py-2 text-right text-sm tabular-nums">{fmtMoney(r.receivedValue)}</td>
              </tr>
            ))}
            {perf.rows.length === 0 && (
              <tr><td colSpan={11} className="px-3 py-8 text-center text-sm text-slate-400">No active suppliers yet.</td></tr>
            )}
          </tbody>
        </table>
      </div>
      <p className="text-xs text-slate-400">
        Quality = accepted share of received quantity (and passed QC checks), on time = receipts by the PO&apos;s expected date, returns = returned value against received value. A score needs at least {VENDOR_SCORE_MIN_RECEIPTS} receipts in the window.
      </p>
    </div>
  );
}
