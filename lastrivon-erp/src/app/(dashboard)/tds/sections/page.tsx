import { Trash2 } from "lucide-react";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { fmtMoney } from "@/lib/format";
import { listSections } from "@/server/api/tds";
import { DataTable } from "@/components/DataTable";
import { PageHeader } from "@/components/ui";
import { TdsDisclaimer, TdsTabs } from "@/components/tds/TdsTabs";
import { SectionForm } from "@/components/tds/SectionForm";
import { TdsActionButton } from "@/components/tds/TdsActionButton";

export const dynamic = "force-dynamic";

const num = (v: number | null) => (v == null ? "" : String(v));

export default async function TdsSectionsPage() {
  const user = await requirePageAccess("tds");
  const canWrite = can(user.role, "tds", "write");
  const sections = await listSections();
  const rows = sections.map((s) => {
    const used = s.deductionCount + s.challanCount + s.receivableCount;
    return {
      id: s.id,
      code: s.code,
      name: s.name,
      nature: s.natureOfPayment ?? "-",
      rates: `${s.rateIndividual}% / ${s.rateOthers}%`,
      rateNoPan: s.rateNoPan,
      single: s.thresholdSingle != null ? fmtMoney(s.thresholdSingle) : "-",
      annual: s.thresholdAnnual != null ? fmtMoney(s.thresholdAnnual) : "-",
      method: s.method === "EXCESS" ? "Only the excess over the annual limit" : "Whole amount once a limit is crossed",
      status: s.isActive ? "ACTIVE" : "INACTIVE",
      used: used ? `${s.deductionCount} deduction(s)${s.challanCount ? `, ${s.challanCount} challan(s)` : ""}${s.receivableCount ? `, ${s.receivableCount} receivable(s)` : ""}` : "Unused",
      actions: canWrite ? (
        <span className="flex justify-end gap-1">
          <SectionForm initial={{
            id: s.id, code: s.code, name: s.name, natureOfPayment: s.natureOfPayment ?? "",
            rateIndividual: String(s.rateIndividual), rateOthers: String(s.rateOthers), rateNoPan: String(s.rateNoPan),
            thresholdSingle: num(s.thresholdSingle), thresholdAnnual: num(s.thresholdAnnual), isActive: s.isActive, notes: s.notes ?? "",
            codeLocked: used > 0,
          }} />
          {used === 0 && (
            <TdsActionButton
              label="Delete"
              title={`Delete section ${s.code}?`}
              endpoint={`/api/tds/sections/${s.id}`}
              method="DELETE"
              variant="danger"
              confirmLabel="Delete section"
              icon={<Trash2 className="h-3.5 w-3.5" aria-hidden="true" />}
              message="The section is not used by any deduction, challan or TDS receivable entry. It is removed from the master; this cannot be undone."
            />
          )}
        </span>
      ) : null,
    };
  });

  return (
    <div>
      <PageHeader
        title="TDS sections"
        subtitle="Rates by deductee type, the rate without PAN and the thresholds used when TDS is deducted on a bill"
        actions={canWrite ? <SectionForm /> : undefined}
      />
      <TdsTabs active="sections" />
      <TdsDisclaimer className="mb-4" />
      <DataTable
        rows={rows}
        searchKeys={["code", "name", "nature"]}
        exportName="tds-sections"
        pageSize={25}
        emptyText="No TDS sections yet."
        columns={[
          { key: "code", label: "Section", type: "docnum" },
          { key: "name", label: "Name", type: "strong" },
          { key: "nature", label: "Nature of payment" },
          { key: "rates", label: "Individual·HUF / others" },
          { key: "rateNoPan", label: "No PAN", type: "pct" },
          { key: "single", label: "Single bill" },
          { key: "annual", label: "Per year" },
          { key: "method", label: "Threshold rule" },
          { key: "status", label: "Status", type: "status" },
          { key: "used", label: "Used by" },
          ...(canWrite ? [{ key: "actions", label: "" }] : []),
        ]}
      />
      <div className="mt-4 rounded-lg bg-white p-4 text-xs text-slate-600 ring-1 ring-slate-200">
        <p className="mb-1 font-semibold text-slate-700">How the rules are applied</p>
        <ul className="list-disc space-y-1 pl-5">
          <li>The deductee type comes from the 4th character of the PAN: C company, P individual, H HUF, F firm, A AOP / BOI, T trust, anything else other. Individuals and HUFs get the first rate, everyone else the second.</li>
          <li>Without a valid PAN (or with an inoperative PAN) the rate is the no-PAN rate or twice the normal rate, whichever is higher.</li>
          <li>The base is the bill&apos;s taxable value, excluding GST. TDS is deducted when one bill is above the single-bill limit, or when the party&apos;s total for the financial year (this bill included) is above the annual limit; once the annual limit is crossed, earlier bills of the year that were not taxed are added (catch-up).</li>
          <li>For purchase of goods (194Q) only the part of the year total above the annual limit is taxed.</li>
          <li>The amount is rounded to the rupee. Tax deducted in a month is due by the 7th of the next month (30 April for March).</li>
        </ul>
      </div>
    </div>
  );
}
