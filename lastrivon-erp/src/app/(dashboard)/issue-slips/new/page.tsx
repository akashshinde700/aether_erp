import { jobcardWhereForUser, requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { DocForm } from "@/components/DocForm";

export const dynamic = "force-dynamic";

const BAYS = ["BAY-01", "BAY-02", "BAY-03", "BAY-04", "BAY-05", "BAY-06", "BAY-07", "BAY-08"];

export default async function NewIssueSlipPage() {
  const user = await requirePageAccess("issue-slips", "write");
  const jobcardScope = await jobcardWhereForUser(user);
  const [items, warehouses, jobcards, boms] = await Promise.all([
    prisma.item.findMany({ where: { type: { in: ["RAW_MATERIAL", "SEMI_FINISHED", "CONSUMABLE"] }, isActive: true }, orderBy: { code: "asc" } }),
    prisma.warehouse.findMany({ where: { isActive: true, code: { not: "WH-BAY" } }, orderBy: { code: "asc" } }),
    prisma.jobcard.findMany({ where: { AND: [jobcardScope, { status: { in: ["DRAFT", "IN_PROGRESS", "ON_HOLD"] } }] }, orderBy: { id: "desc" } }),
    prisma.bom.findMany({ include: { finishedItem: true } }),
  ]);
  return (
    <DocForm title="New Issue Slip" subtitle="Issue material from the Main Store to a bay for a project's BOM — stock transfers to the Bay location"
      endpoint="/api/issue-slips" successBase="/issue-slips" back="/issue-slips" taxMode="plain"
      items={items.map((i) => ({ id: i.id, code: i.code, name: i.name, saleRate: Number(i.saleRate ?? 0), purchaseRate: Number(i.purchaseRate ?? 0), gstRate: Number(i.gstRate) }))}
      headers={[
        { key: "date", label: "Date", type: "date", required: true },
        { key: "warehouseId", label: "Issue from", type: "select", required: true, opts: warehouses.map((w) => ({ value: w.id, label: w.name })) },
        { key: "bay", label: "Bay", type: "select", required: true, defaultValue: "BAY-01", opts: BAYS.map((b) => ({ value: b, label: b })) },
        { key: "equipment", label: "Equipment at bay", type: "text", placeholder: "2500T press / LATHE-01" },
        { key: "jobcardId", label: "Jobcard (project)", type: "select",
          opts: jobcards.map((j) => ({ value: j.id, label: `${j.number} · ${j.itemDescription}${j.projectNumber ? ` · ${j.projectNumber}` : ""}` })) },
        { key: "bomId", label: "BOM", type: "select", opts: boms.map((b) => ({ value: b.id, label: `${b.code} → ${b.finishedItem.name}` })) },
        { key: "issuedTo", label: "Issued to", type: "text", placeholder: "Operator name" },
        { key: "notes", label: "Notes", type: "textarea", wide: true },
      ]}
      lineCols={[
        { key: "itemId", label: "Material item", kind: "item" },
        { key: "qty", label: "Qty issued", kind: "number" },
        { key: "remarks", label: "Remarks", kind: "text", width: "w-40" },
      ]}
      lineInit={{ itemId: "", qty: "", remarks: "" }}
    />
  );
}
