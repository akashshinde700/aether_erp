import { PageHeader, Card } from "@/components/ui";
import { can } from "@/lib/permissions";
import { requirePageAccess } from "@/lib/scoping";
import { listUoms } from "@/server/api/itemMasters";
import { UomEditor } from "./UomEditor";

export const dynamic = "force-dynamic";

/** Round 6 · masters: the units of measure items are stocked in. */
export default async function UomsPage() {
  const user = await requirePageAccess("items");
  const rows = await listUoms();
  return (
    <div>
      <PageHeader title="Units of Measure" subtitle="The units items are stocked and sold in (PCS, KG, MTR …). Codes are unique and upper-case." />
      <Card title={`${rows.length} unit${rows.length === 1 ? "" : "s"}`}>
        <UomEditor rows={rows} canEdit={can(user.role, "items", "write")} />
      </Card>
      <p className="mt-4 rounded-lg bg-slate-50 p-4 text-xs text-slate-600 ring-1 ring-slate-200">
        A unit that items or BOM lines already use cannot be deleted — deactivate it instead. A deactivated unit stays on the
        items that have it, but is no longer offered for new items.
      </p>
    </div>
  );
}
