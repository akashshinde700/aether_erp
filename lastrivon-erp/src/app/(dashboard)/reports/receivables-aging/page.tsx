import { prisma } from "@/lib/db";
import { requirePageAccess } from "@/lib/scoping";
import { PageHeader } from "@/components/ui";
import { todayISO } from "@/lib/format";
import { isIsoDateOnly } from "@/lib/gst-tally";
import { receivablesAgingData } from "@/server/api/reports";
import { AgingView } from "../payables-aging/AgingView";
import { ReportError } from "../trial-balance/PeriodFilter";

export const dynamic = "force-dynamic";

/**
 * Open receivables by days past due (invoice-date fallback): posted invoices net of receipts,
 * returns and invoice notes, customer opening balances, unapplied advances and on-account receipts.
 */
export default async function ReceivablesAgingPage({ searchParams }: { searchParams: Promise<{ asOf?: string }> }) {
  const user = await requirePageAccess("reports");
  const sp = await searchParams;
  const badDate = !!sp.asOf && !isIsoDateOnly(sp.asOf);
  const asOf = sp.asOf && !badDate ? sp.asOf : todayISO();
  const aging = await receivablesAgingData(prisma, asOf);
  return (
    <div className="space-y-5">
      <PageHeader
        title="Receivables Aging"
        subtitle="Outstanding = invoice total − receipts − processed returns − invoice notes, plus customer openings and unapplied advances (negative)"
      />
      {badDate && <ReportError message={`"${sp.asOf}" is not a valid date — showing today.`} />}
      <AgingView aging={aging} apiPath="/api/reports/receivables-aging" pagePath="/reports/receivables-aging" role={user.role} />
    </div>
  );
}
