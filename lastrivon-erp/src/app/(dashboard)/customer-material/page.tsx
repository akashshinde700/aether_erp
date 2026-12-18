import { prisma } from "@/lib/db";
import { DataTable } from "@/components/DataTable";
import { PageHeader, LinkButton, Card } from "@/components/ui";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";

export const dynamic = "force-dynamic";

/** Customer-supplied material kept on its own ledger — never mixes with owned stock. */
export default async function CustomerMaterialPage() {
  const user = await requirePageAccess("customer-material");
  const canWrite = can(user.role, "customer-material", "write");
  const [moves, parties] = await Promise.all([
    prisma.customerMaterialMovement.findMany({ orderBy: { date: "desc" }, include: { party: true, jobcard: true } }),
    prisma.party.findMany({ where: { type: { in: ["CUSTOMER", "BOTH"] } }, orderBy: { name: "asc" } }),
  ]);

  const balances = new Map<string, { party: string; material: string; in: number; out: number; balance: number; uom: string }>();
  for (const m of moves) {
    const desc = m.itemDescription.trim();
    const uom = m.uom.trim().toUpperCase();
    const key = `${m.partyId}::${desc.toLowerCase()}::${uom}`;
    const b = balances.get(key) ?? { party: m.party.name, material: desc, in: 0, out: 0, balance: 0, uom };
    if (m.kind === "IN") b.in += Number(m.qty);
    else b.out += Number(m.qty);
    b.balance = Math.round((b.in - b.out) * 1000) / 1000;
    balances.set(key, b);
  }
  const balRows = [...balances.entries()].map(([id, b]) => ({
    id, party: b.party, material: b.material, received: b.in, issued: b.out, balance: b.balance, uom: b.uom,
  }));

  const moveRows = moves.map((m) => ({
    id: m.id, date: m.date, party: m.party.name, kind: m.kind,
    itemDescription: m.itemDescription, qty: Number(m.qty), uom: m.uom,
    jobcard: m.jobcard ? m.jobcard.number : "-", refNo: m.refNo ?? "",
    remarks: m.remarks ?? "",
  }));

  const trackedParties = new Set(moves.map((m) => m.partyId));
  const untracked = parties.filter((p) => !trackedParties.has(p.id));

  return (
    <div>
      <PageHeader
        title="Customer Material"
        subtitle="Customer-supplied material kept on its own ledger per customer, material and UoM — never touches the item stock ledger"
        actions={canWrite ? <LinkButton href="/customer-material/new" label="Record Movement" /> : undefined}
      />

      <Card title="Balances by customer & material">
        <DataTable
          rows={balRows}
          exportName="customer-material-balances"
          columns={[
            { key: "party", label: "Customer", type: "strong" },
            { key: "material", label: "Material" },
            { key: "received", label: "Received", type: "qty" },
            { key: "issued", label: "Issued to work", type: "qty" },
            { key: "balance", label: "On hand", type: "qty" },
            { key: "uom", label: "UoM" },
          ]}
        />
        {balRows.length === 0 && (
          <div className="px-4 pb-4 text-xs text-slate-400">
            No customer material recorded yet.{" "}
            {untracked.length > 0 && <>Customers with no material tracked: {untracked.slice(0, 4).map((u) => u.name).join(", ")}{untracked.length > 4 ? "…" : ""}.</>}
          </div>
        )}
      </Card>

      <div className="mt-6">
        <Card title="Movement register">
          <DataTable
            rows={moveRows}
            searchKeys={["party", "itemDescription", "refNo", "remarks"]}
            exportName="customer-material-movements"
            columns={[
              { key: "date", label: "Date", type: "date" },
              { key: "party", label: "Customer" },
              { key: "kind", label: "Movement", type: "status" },
              { key: "itemDescription", label: "Material", type: "strong" },
              { key: "qty", label: "Qty", type: "qty" },
              { key: "uom", label: "UoM" },
              { key: "jobcard", label: "Jobcard", type: "docnum" },
              { key: "refNo", label: "Challan/Ref" },
            ]}
          />
        </Card>
      </div>
    </div>
  );
}
