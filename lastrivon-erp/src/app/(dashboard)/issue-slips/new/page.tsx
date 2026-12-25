import { jobcardWhereForUser, requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { DocForm } from "@/components/DocForm";
import { posInt } from "@/lib/api";
import { getControls } from "@/lib/controls";
import { availableToPromise } from "@/lib/reservations";
import { isWorkOrderReleased, tolerancePct } from "@/server/api/issueGates";
import { issueRequirementFor } from "@/server/api/issueSlipFlow";
import { bomSelectOptions } from "../../production/new/bomOptions";
import { RequirementPanel, type RequirementRow } from "./RequirementPanel";

export const dynamic = "force-dynamic";

const BAYS = ["BAY-01", "BAY-02", "BAY-03", "BAY-04", "BAY-05", "BAY-06", "BAY-07", "BAY-08"];

export default async function NewIssueSlipPage({ searchParams }: { searchParams: Promise<{ jobcardId?: string }> }) {
  const user = await requirePageAccess("issue-slips", "write");
  const params = await searchParams;
  const jobcardScope = await jobcardWhereForUser(user);
  const [items, warehouses, openJobcards, bomRows, controls] = await Promise.all([
    prisma.item.findMany({ where: { type: { in: ["RAW_MATERIAL", "SEMI_FINISHED", "CONSUMABLE"] }, isActive: true }, orderBy: { code: "asc" } }),
    prisma.warehouse.findMany({ where: { isActive: true, code: { not: "WH-BAY" } }, orderBy: { code: "asc" } }),
    prisma.jobcard.findMany({ where: { AND: [jobcardScope, { status: { in: ["DRAFT", "IN_PROGRESS", "ON_HOLD"] } }] }, orderBy: { id: "desc" } }),
    prisma.bom.findMany({
      select: { id: true, code: true, isActive: true, status: true, projectId: true, finishedItem: { select: { name: true } }, project: { select: { code: true } } },
    }),
    getControls(),
  ]);
  // Round 3 · B8a: with requireWorkOrderRelease on, material goes only to released work orders
  // (a work order already IN_PROGRESS is grandfathered).
  const jobcards = controls.requireWorkOrderRelease ? openJobcards.filter((j) => isWorkOrderReleased(j)) : openJobcards;
  const jobcardLabel = (j: (typeof jobcards)[number]) => `${j.number} · ${j.itemDescription}${j.projectNumber ? ` · ${j.projectNumber}` : ""}`;

  // ?jobcardId= prefills the slip with the work order's remaining requirement.
  const picked = jobcards.find((j) => j.id === posInt(params.jobcardId)) ?? null;
  const requirement = picked ? await issueRequirementFor(prisma, picked, null) : null;
  const reqLines = requirement ? [...requirement.lines.values()] : [];
  const rows: RequirementRow[] = await Promise.all(
    reqLines.map(async (l) => ({
      itemId: l.itemId, itemCode: l.itemCode, itemName: l.itemName, uom: l.uom,
      requiredQty: l.requiredQty, issuedQty: l.issuedQty, reservedQty: l.reservedQty, remainingQty: l.remainingQty,
      atp: await availableToPromise(l.itemId, null),
    })),
  );
  const issuable = new Set(items.map((i) => i.id));
  const defaultLines = reqLines
    .filter((l) => l.remainingQty > 0 && issuable.has(l.itemId))
    .map((l) => ({ itemId: l.itemId, qty: l.remainingQty, remarks: "" }));
  const storeIds = new Set(warehouses.map((w) => w.id));
  const plannedStore = reqLines.find((l) => l.warehouseId !== null && storeIds.has(l.warehouseId))?.warehouseId ?? null;
  const defaults: Record<string, string | number> = picked
    ? { jobcardId: picked.id, ...(picked.bomId ? { bomId: picked.bomId } : {}), ...(plannedStore ? { warehouseId: plannedStore } : {}) }
    : {};

  // A work order's BOMs: standard ones plus its project's; its own BOM stays pickable even when it
  // has been superseded since (in-flight work keeps its revision).
  const boms = bomRows
    .filter((b) => !picked || b.projectId === null || b.projectId === picked.projectId)
    .map((b) => (picked && b.id === picked.bomId ? { ...b, status: null } : b));

  return (
    <>
      <DocForm key={picked?.id ?? "blank"} title="New Issue Slip" subtitle="Issue material from the Main Store to a bay for a project's BOM — stock transfers to the Bay location"
        endpoint="/api/issue-slips" successBase="/issue-slips" back="/issue-slips" taxMode="plain"
        items={items.map((i) => ({ id: i.id, code: i.code, name: i.name, saleRate: Number(i.saleRate ?? 0), purchaseRate: Number(i.purchaseRate ?? 0), gstRate: Number(i.gstRate) }))}
        defaults={defaults}
        defaultLines={defaultLines.length ? defaultLines : undefined}
        headers={[
          { key: "date", label: "Date", type: "date", required: true },
          { key: "warehouseId", label: "Issue from", type: "select", required: true, opts: warehouses.map((w) => ({ value: w.id, label: w.name })) },
          { key: "bay", label: "Bay", type: "select", required: true, defaultValue: "BAY-01", opts: BAYS.map((b) => ({ value: b, label: b })) },
          { key: "equipment", label: "Equipment at bay", type: "text", placeholder: "2500T press / LATHE-01" },
          { key: "jobcardId", label: "Jobcard (project)", type: "select", required: controls.requireWorkOrderRelease,
            opts: jobcards.map((j) => ({ value: j.id, label: jobcardLabel(j) })),
            hint: controls.requireWorkOrderRelease ? "Material is issued only against released work orders." : undefined },
          { key: "bomId", label: "BOM", type: "select", opts: bomSelectOptions(boms), hint: "Active BOMs first; inactive ones are alternates." },
          { key: "alternateBomReason", label: "Alternate BOM reason", type: "text", placeholder: "Needed for an inactive alternate BOM (Admin / Manager may skip)" },
          { key: "issuedTo", label: "Issued to", type: "text", placeholder: "Operator name" },
          { key: "notes", label: "Notes", type: "textarea", wide: true },
        ]}
        lineCols={[
          { key: "itemId", label: "Material item", kind: "item" },
          { key: "qty", label: "Qty issued", kind: "number" },
          { key: "remarks", label: "Remarks", kind: "text", width: "w-40" },
          { key: "overIssueReason", label: "Over-issue reason", kind: "text", width: "w-48", placeholder: "Only above the requirement" },
        ]}
        lineInit={{ itemId: "", qty: "", remarks: "", overIssueReason: "" }}
      />
      <RequirementPanel
        jobcards={jobcards.map((j) => ({ id: j.id, label: jobcardLabel(j) }))}
        selectedId={picked?.id ?? null}
        source={requirement?.label ?? null}
        rows={rows}
        tolerancePct={tolerancePct(controls)}
        releaseRequired={controls.requireWorkOrderRelease}
      />
    </>
  );
}
