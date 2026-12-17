import { prisma } from "@/lib/db";
import { DataTable } from "@/components/DataTable";
import { PageHeader } from "@/components/ui";
import { MiniForm } from "@/components/MiniForm";
import { getSessionUser } from "@/lib/auth";
import { can } from "@/lib/permissions";

export const dynamic = "force-dynamic";

export default async function CreditNotesPage() {
  const [rows, parties, user] = await Promise.all([
    prisma.creditDebitNote.findMany({ orderBy: { id: "desc" }, include: { party: true } }),
    prisma.party.findMany({ where: { isActive: true }, orderBy: { name: "asc" } }),
    getSessionUser(),
  ]);
  const role = (user?.role ?? "STAFF") as any;
  const canManage = can(role, "credit-notes", "write");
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
              { key: "partyId", label: "Party", type: "select", required: true, opts: parties.map((p) => ({ value: p.id, label: p.name })) },
              { key: "qty", label: "Qty involved", type: "number", defaultValue: 0 },
              { key: "amount", label: "Amount (₹)", type: "number", required: true },
              { key: "refNo", label: "Reference no.", type: "text" },
              { key: "reason", label: "Reason", type: "text" },
            ]}
            submitLabel="Post note + journal" />
        ) : undefined} />
      <DataTable rows={data} searchKeys={["number", "party", "refNo", "reason"]} exportName="credit-debit-notes"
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
      {data.length === 0 && (
        <div className="mt-4 rounded-lg bg-white p-8 text-center text-sm text-slate-400 ring-1 ring-slate-200">
          No notes yet — record a jobwork return with rejections and one is raised automatically.
        </div>
      )}
    </div>
  );
}
