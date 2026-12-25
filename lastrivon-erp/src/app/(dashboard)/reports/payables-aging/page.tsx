import { prisma } from "@/lib/db";
import { requirePageAccess } from "@/lib/scoping";
import { PageHeader } from "@/components/ui";
import { todayISO } from "@/lib/format";
import { isIsoDateOnly } from "@/lib/gst-tally";
import { payablesAgingData } from "@/server/api/reports";
import { AgingView } from "./AgingView";
import { ReportError } from "../trial-balance/PeriodFilter";

export const dynamic = "force-dynamic";

/**
 * Open payables by days past due: posted, partly paid and partly returned vendor bills net of
 * payments (TDS included), billed returns and the bill's supplier notes, due on the due date or
 * bill date + credit days; supplier opening balances and advances paid (negative).
 */
export default async function PayablesAgingPage({ searchParams }: { searchParams: Promise<{ asOf?: string }> }) {
  const user = await requirePageAccess("reports");
  const sp = await searchParams;
  const badDate = !!sp.asOf && !isIsoDateOnly(sp.asOf);
  const asOf = sp.asOf && !badDate ? sp.asOf : todayISO();
  const aging = await payablesAgingData(prisma, asOf);
  return (
    <div className="space-y-5">
      <PageHeader
        title="Payables Aging"
        subtitle="Outstanding = bill total − payments and TDS − billed returns ± the bill's supplier notes, plus supplier openings and advances paid (negative)"
      />
      {badDate && <ReportError message={`"${sp.asOf}" is not a valid date — showing today.`} />}
      <AgingView aging={aging} apiPath="/api/reports/payables-aging" pagePath="/reports/payables-aging" role={user.role} />
    </div>
  );
}
