import { prisma } from "@/lib/db";
import { DataTable } from "@/components/DataTable";
import { PageHeader } from "@/components/ui";
import { MiniForm } from "@/components/MiniForm";
import { can } from "@/lib/permissions";
import { requirePageAccess } from "@/lib/scoping";

export const dynamic = "force-dynamic";

export default async function CreditNotesPage() {
  const user = await requirePageAccess("credit-notes");
  const [rows, parties] = await Promise.all([
    prisma.creditDebitNote.findMany({ orderBy: { id: "desc" }, include: { party: true } }),
    prisma.party.findMany({ where: { isActive: true }, orderBy: { name: "asc" } }),
  ]);
  const canManage = can(user.role, "credit-notes", "write");
  const data = rows.map((n) => ({
    id: n.id, number: n.number, kind: n.kind, date: n.date, party: n.party.name,
    refType: n.refType, refNo: n.refNo ?? "-", qty: Number(n.qty), amount: Number(n.amount),
    reason: n.reason ?? "-", status: n.status,
  }));
  return (
    <div>
      <PageHeader title="Credit & Debit Notes" subtitle="Rejections and adjustments — jobwork rejections raise these automatically (vendor credit note); manual notes post a balanced journal instantly"
        actions={canManage ? (
          <MiniForm
            label="New Note" title="Raise credit / debit note"
            endpoint="/api/credit-notes"
            fields={[
              { key: "kind", label: "Kind", type: "select", opts: [{ value: "CREDIT", label: "Credit note" }, { value: "DEBIT", label: "Debit note" }] },
              { key: "partyId", label: "Party", type: "select", required: true, opts: parties.map((p) => ({ value: p.id, label: `${p.name}${p.type === "BOTH" ? " (customer & supplier)" : ""}` })) },
              {
                key: "side", label: "Ledger side", type: "select", hint: "Required when the party is both customer and supplier",
                opts: [{ value: "", label: "By party type" }, { value: "CUSTOMER", label: "Customer (receivable)" }, { value: "SUPPLIER", label: "Supplier (payable)" }],
              },
              { key: "date", label: "Note date", type: "date", required: true },
              { key: "qty", label: "Qty involved", type: "number", defaultValue: 0 },
              { key: "amount", label: "Amount (₹)", type: "number", required: true },
              {
                key: "refType", label: "Against (reference type)", type: "select", defaultValue: "OTHER",
                hint: "What this note adjusts — stored with the note and shown in the Against column",
                opts: [
                  { value: "INVOICE", label: "Sales invoice" },
                  { value: "SALES_RETURN", label: "Sales return" },
                  { value: "VENDOR_BILL", label: "Vendor bill" },
                  { value: "PURCHASE_RETURN", label: "Purchase return" },
                  { value: "GRN", label: "Goods receipt (GRN)" },
                  { value: "JOBWORK", label: "Jobwork" },
                  { value: "OTHER", label: "Other / manual adjustment" },
                ],
              },
              { key: "refNo", label: "Reference no.", type: "text", hint: "Document number, e.g. INV-0012" },
              { key: "refId", label: "Reference record ID (optional)", type: "number", hint: "Internal ID of the referenced document, if known" },
              { key: "reason", label: "Reason", type: "text" },
            ]}
            submitLabel="Post note + journal" />
        ) : undefined} />
      <DataTable rows={data} searchKeys={["number", "party", "refNo", "reason"]} exportName="credit-debit-notes"
        emptyText="No notes yet — record a jobwork return with rejections and one is raised automatically."
        columns={[
          { key: "number", label: "Note", type: "docnum" },
          { key: "kind", label: "Kind", type: "badge" },
          { key: "date", label: "Date", type: "date" },
          { key: "party", label: "Party", type: "strong" },
          { key: "refType", label: "Against" },
          { key: "refNo", label: "Ref no." },
          { key: "qty", label: "Qty", type: "qty" },
          { key: "amount", label: "Amount", type: "money" },
          { key: "reason", label: "Reason" },
          { key: "status", label: "Status", type: "status" },
        ]} />
    </div>
  );
}
