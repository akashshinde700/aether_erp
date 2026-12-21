import { requirePageAccess, jobcardWhereForUser } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { DocForm } from "@/components/DocForm";

export const dynamic = "force-dynamic";

export default async function NewVendorWorkOrderPage() {
  const user = await requirePageAccess("vendor-work-orders", "write");
  const jobcardScope = await jobcardWhereForUser(user);
  const assignmentScope = user.role === "PROJECT_ENGINEER"
    ? { OR: [{ assignedById: user.id }, { assignedToId: user.id }] }
    : user.role === "DEPARTMENT_HEAD" ? { departmentId: user.departmentId ?? -1 } : {};
  const [suppliers, items, jobcards, assignments, departments, purchaseOrders] = await Promise.all([
    prisma.party.findMany({ where: { isActive: true, type: { in: ["SUPPLIER", "BOTH"] } }, orderBy: { name: "asc" } }),
    prisma.item.findMany({ where: { isActive: true }, orderBy: { code: "asc" } }),
    prisma.jobcard.findMany({ where: { AND: [jobcardScope, { status: { notIn: ["COMPLETED", "CANCELLED"] } }] }, orderBy: { id: "desc" } }),
    prisma.assignment.findMany({ where: { ...assignmentScope, attachment: { refType: "JOBCARD" } }, include: { attachment: { select: { filename: true, refId: true } } }, orderBy: { id: "desc" }, take: 200 }),
    prisma.department.findMany({ where: { isActive: true, ...(user.role === "DEPARTMENT_HEAD" ? { id: user.departmentId ?? -1 } : {}) }, orderBy: { name: "asc" } }),
    prisma.purchaseOrder.findMany({ where: { status: { notIn: ["DRAFT", "REJECTED", "CANCELLED"] } }, include: { party: { select: { name: true } } }, orderBy: { id: "desc" }, take: 200 }),
  ]);
  return <DocForm title="New Vendor Work Order" subtitle="Link supplier, jobcard/drawing and responsible department. Issue partial quantities later; every return delivery creates a pending GRN."
    endpoint="/api/vendor-work-orders" successBase="/vendor-work-orders" back="/vendor-work-orders" taxMode="gst" usePurchaseRate
    parties={suppliers.map((party) => ({ id: party.id, name: party.name, stateCode: party.stateCode }))}
    items={items.map((item) => ({ id: item.id, code: item.code, name: item.name, purchaseRate: Number(item.purchaseRate ?? 0), saleRate: Number(item.saleRate ?? 0), gstRate: Number(item.gstRate) }))}
    headers={[
      { key: "date", label: "Date", type: "date", required: true },
      { key: "partyId", label: "Supplier", type: "select", required: true, opts: suppliers.map((party) => ({ value: party.id, label: `${party.code} · ${party.name}` })), fromParty: "stateCode" },
      { key: "jobcardId", label: "Jobcard", type: "select", opts: jobcards.map((jobcard) => ({ value: jobcard.id, label: `${jobcard.number} · ${jobcard.itemDescription}` })) },
      { key: "assignmentId", label: "Drawing assignment", type: "select", opts: assignments.map((assignment) => ({ value: assignment.id, label: `#${assignment.id} · ${assignment.attachment.filename} · JC ${assignment.attachment.refId}` })) },
      { key: "departmentId", label: "Responsible department", type: "select", required: true, opts: departments.map((department) => ({ value: department.id, label: `${department.code} · ${department.name}` })) },
      { key: "poId", label: "Purchase order (optional)", type: "select", opts: purchaseOrders.map((po) => ({ value: po.id, label: `${po.number} · ${po.party.name}` })) },
      { key: "expectedReturnDate", label: "Expected return", type: "date" },
      { key: "drawingRef", label: "Drawing reference", type: "text" },
      { key: "instructions", label: "Work instructions", type: "textarea", wide: true },
      { key: "notes", label: "Notes", type: "textarea", wide: true },
    ]}
    lineCols={[
      { key: "itemId", label: "Item", kind: "item" }, { key: "description", label: "Description", kind: "text" },
      { key: "drawingNumber", label: "Drawing no.", kind: "text" }, { key: "partNumber", label: "Part no.", kind: "text" },
      { key: "uom", label: "UOM", kind: "text" }, { key: "qtyOrdered", label: "Qty ordered", kind: "number" },
      { key: "rate", label: "Rate", kind: "number" }, { key: "gstRate", label: "GST %", kind: "number" },
      { key: "notes", label: "Line notes", kind: "text" },
    ]}
    lineInit={{ itemId: "", description: "", drawingNumber: "", partNumber: "", uom: "NOS", qtyOrdered: "", rate: 0, gstRate: 0, notes: "" }}
  />;
}
