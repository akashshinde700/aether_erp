import { prisma } from "@/lib/db";
import { PageHeader, Card } from "@/components/ui";
import { requirePageAccess } from "@/lib/scoping";
import { formatSeriesNumber, parseSeriesKey } from "@/lib/numberingMeta";
import { numberSeriesView } from "@/server/api/ext/numberSeries";
import { NumberSeriesEditor } from "./NumberSeriesEditor";
import { SeriesFormatEditor } from "./SeriesFormatEditor";

export const dynamic = "force-dynamic";

export default async function NumberSeriesPage() {
  const user = await requirePageAccess("numbering");
  const canEdit = user.role === "ADMIN";
  const [rows, configs, view] = await Promise.all([
    prisma.numberSequence.findMany({ orderBy: { key: "asc" } }),
    prisma.numberSeries.findMany(),
    numberSeriesView(),
  ]);
  const cfgByType = new Map(configs.map((c) => [c.docType, c]));
  const data = rows.map((r) => {
    const parsed = parseSeriesKey(r.key);
    const cfg = parsed ? cfgByType.get(parsed.docType) : undefined;
    // A calendar key keeps its default look unless its series is configured in the calendar format.
    const format = parsed && cfg && cfg.fyBased === parsed.fyBased
      ? { prefix: cfg.prefix, fyBased: cfg.fyBased, padding: cfg.padding }
      : { prefix: parsed?.docType ?? r.key, fyBased: parsed?.fyBased ?? false, padding: 5 };
    return {
      key: r.key, current: r.current,
      sample: parsed ? formatSeriesNumber(format, parsed.period, r.current + 1) : `${r.key}-${String(r.current + 1).padStart(5, "0")}`,
    };
  });
  return (
    <div>
      <PageHeader title="Number Series" subtitle="Format and counter of every document series (INV-26-00013, or INV/26-27/00013 per financial year)" />
      <Card title="Series format">
        <SeriesFormatEditor initial={view} canEdit={canEdit} />
      </Card>
      <div className="h-4" />
      <Card title="Counters in use">
        <NumberSeriesEditor rows={data} canEdit={canEdit} />
      </Card>
      <div className="mt-4 rounded-lg bg-amber-50 p-4 text-xs text-amber-800 ring-1 ring-amber-200">
        <b>How it works:</b> each document draw is transactional (race-free). The financial-year format starts a new counter
        at 1 in every financial year (Settings → Controls sets the start month) and keeps numbers within GST&apos;s
        16-character limit. Typed numbers (quotation, sales order, invoice, purchase order, receipt / payment) are for
        Admins and Managers only, must be unique, and are skipped by the series so they never block it. A counter can be
        moved forward but never rewound.
      </div>
    </div>
  );
}
