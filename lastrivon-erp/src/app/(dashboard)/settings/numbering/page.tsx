import { prisma } from "@/lib/db";
import { PageHeader, Card } from "@/components/ui";
import { requirePageAccess } from "@/lib/scoping";
import { NumberSeriesEditor } from "./NumberSeriesEditor";

export const dynamic = "force-dynamic";

export default async function NumberSeriesPage() {
  const user = await requirePageAccess("numbering");
  const canEdit = user.role === "ADMIN";
  const rows = await prisma.numberSequence.findMany({ orderBy: { key: "asc" } });
  const data = rows.map((r) => ({
    key: r.key, current: r.current,
    sample: `${r.key}-${String(r.current + 1).padStart(5, "0")}`,
  }));
  return (
    <div>
      <PageHeader title="Number Series" subtitle="Transaction series for every document type — the next number a document draws (INV-26-00013 → INV-26-00014)" />
      <Card title="Sequences in use">
        <NumberSeriesEditor rows={data} canEdit={canEdit} />
      </Card>
      <div className="mt-4 rounded-lg bg-amber-50 p-4 text-xs text-amber-800 ring-1 ring-amber-200">
        <b>How it works:</b> each document draw is transactional (race-free). Setting the next number forward lets you align
        with a financial-year restart; it cannot rewind below the current position.
      </div>
    </div>
  );
}
