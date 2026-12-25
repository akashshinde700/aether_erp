import { CircleAlert, IndianRupee, ListOrdered, Route } from "lucide-react";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { loadRoutingSummaries } from "@/server/api/routing";
import { DataTable } from "@/components/DataTable";
import { Badge, LinkButton, PageHeader } from "@/components/ui";
import { Stat } from "@/components/routing/Stat";

export const dynamic = "force-dynamic";

export default async function RoutingsPage() {
  const user = await requirePageAccess("routing");
  const canWrite = can(user.role, "routing", "write");
  const items = await loadRoutingSummaries();

  const rows = items.map((it) => {
    const flags = [
      it.unpricedSteps ? `${it.unpricedSteps} unpriced` : null,
      it.outsourcedSteps ? `${it.outsourcedSteps} outsourced` : null,
      it.inspectionSteps ? `${it.inspectionSteps} inspection` : null,
      it.bomRoutes ? `${it.bomRoutes} BOM route(s)` : null,
    ].filter(Boolean).join(" · ");
    return {
      id: it.itemId,
      code: it.code,
      name: it.name,
      type: it.typeLabel,
      typeKey: it.type,
      ops: it.ops,
      workCenters: it.workCenters || "-",
      setup: it.setupMinutes,
      run: it.runMinutesPerUnit,
      batch: it.batchQty,
      minutes: it.minutesPerUnit,
      cost: it.costPerUnit,
      flags: flags || "-",
      routing: it.hasRouting ? "ROUTED" : it.bomRoutes ? "BOM_ONLY" : "NONE",
      routingChip: it.hasRouting
        ? <Badge status="ACTIVE" label="Routed" />
        : it.bomRoutes
          ? <Badge status="PLANNED" label="BOM routes only" />
          : <Badge status="PENDING" label={canWrite ? "No routing — define" : "No routing"} />,
      itemStatus: it.isActive ? "ACTIVE" : "INACTIVE",
      updated: it.updatedAt,
    };
  });

  const routed = items.filter((i) => i.hasRouting);
  const missing = items.filter((i) => !i.hasRouting && i.isActive);
  const unpriced = routed.filter((i) => i.unpricedSteps > 0).length;
  const avgCost = routed.length ? routed.reduce((s, i) => s + i.costPerUnit, 0) / routed.length : 0;
  const coverage = items.length ? Math.round((routed.length / items.length) * 100) : 0;

  return (
    <div>
      <PageHeader
        title="Routings"
        subtitle="The ordered operations that make each finished good and sub-assembly — work center, setup and run time, standard time and cost per unit"
        actions={
          <>
            <LinkButton href="/work-centers" label="Work centers" variant="secondary" />
            {canWrite && <LinkButton href="/routings/apply" label="Apply to a jobcard" variant="secondary" />}
          </>
        }
      />
      <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Items routed" value={`${routed.length} / ${items.length}`} sub={`${coverage}% of routable items`} icon={<Route className="h-4 w-4" />} />
        <Stat label="Without routing" value={missing.length} tone={missing.length ? "amber" : "emerald"} sub="active items with no default route" icon={<ListOrdered className="h-4 w-4" />} />
        <Stat label="Unpriced routings" value={unpriced} tone={unpriced ? "amber" : "emerald"} sub="steps on a work center without cost per hour" icon={<CircleAlert className="h-4 w-4" />} />
        <Stat label="Avg standard cost / unit" value={`₹${avgCost.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`} sub="conversion cost, routed items" icon={<IndianRupee className="h-4 w-4" />} />
      </div>
      <DataTable
        rows={rows}
        searchKeys={["code", "name", "workCenters", "type"]}
        searchPlaceholder="Search item code, name or work center…"
        rowHrefPattern="/routings/"
        exportName="routings"
        pageSize={25}
        emptyText="No finished goods or sub-assemblies yet — create items of type Finished or Semi-finished first."
        emptyAction={can(user.role, "items", "write") ? { href: "/items/new", label: "New item" } : undefined}
        filters={[
          { key: "routing", label: "Routing", options: [{ value: "ROUTED", label: "Routed" }, { value: "NONE", label: "No routing" }, { value: "BOM_ONLY", label: "BOM routes only" }] },
          { key: "typeKey", label: "Item type", options: [{ value: "FINISHED", label: "Finished good" }, { value: "SEMI_FINISHED", label: "Sub-assembly" }] },
          { key: "itemStatus", label: "Item status", options: [{ value: "ACTIVE", label: "Active" }, { value: "INACTIVE", label: "Inactive" }] },
        ]}
        columns={[
          { key: "code", label: "Item", type: "docnum" },
          { key: "name", label: "Name", type: "strong" },
          { key: "type", label: "Type" },
          { key: "ops", label: "Steps", type: "num" },
          { key: "workCenters", label: "Work centers" },
          { key: "setup", label: "Setup min", type: "num" },
          { key: "run", label: "Run min / unit", type: "num" },
          { key: "batch", label: "Std batch", type: "qty" },
          { key: "minutes", label: "Std min / unit", type: "num" },
          { key: "cost", label: "Std cost / unit", type: "money" },
          { key: "flags", label: "Notes" },
          { key: "routingChip", label: "Routing", exportKey: "routing" },
          { key: "updated", label: "Updated", type: "date" },
        ]}
      />
    </div>
  );
}
