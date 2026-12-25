import { prisma } from "@/lib/db";
import { DataTable } from "@/components/DataTable";
import { PageHeader, LinkButton, Card } from "@/components/ui";
import { customerMaterialWhereForUser, jobworkTransactionWhereForUser, requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { JOBWORK_TRANSACTION_INCLUDE, withTransactionPending } from "@/server/api/jobworkTransactions";

export const dynamic = "force-dynamic";

/** Customer-supplied material kept on its own ledger — never mixes with owned stock. */
export default async function CustomerMaterialPage() {
  const user = await requirePageAccess("customer-material");
  const canWrite = can(user.role, "customer-material", "write");
  // PE / DH rows are limited to the jobcards they can access (same as the API list).
  const [moveWhere, transactionWhere] = await Promise.all([customerMaterialWhereForUser(user), jobworkTransactionWhereForUser(user)]);
  const [moves, parties, transactions] = await Promise.all([
    prisma.customerMaterialMovement.findMany({
      where: moveWhere,
      orderBy: { date: "desc" },
      include: {
        party: true, jobcard: true, inwardMovement: true, item: true,
        transaction: { include: { inwardParty: true, outwardParty: true, billToParty: true, originalBillToParty: true } },
      },
    }),
    prisma.party.findMany({ where: { type: { in: ["CUSTOMER", "BOTH"] } }, orderBy: { name: "asc" } }),
    prisma.jobworkTransaction.findMany({ where: transactionWhere, orderBy: { date: "desc" }, include: JOBWORK_TRANSACTION_INCLUDE }),
  ]);

  // Legacy balances remain backwards compatible. Linked rows are shown in the
  // explicit Inward-ID pending register below instead of being merged by name.
  const balances = new Map<string, { party: string; material: string; in: number; out: number; balance: number; uom: string }>();
  for (const m of moves) {
    if (m.transactionId) continue;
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

  const linkedRows = transactions.flatMap((transaction) => {
    const view = withTransactionPending(transaction);
    return view.pending.rows.map((row) => ({
      id: `${transaction.id}-${row.inwardMovementId}`,
      date: transaction.date.toISOString(),
      transaction: transaction.number,
      inwardParty: transaction.inwardParty.name,
      outwardParty: transaction.outwardParty.name,
      billToParty: transaction.billToParty.name,
      originalParty: transaction.originalBillToParty.name,
      inwardPartyFilter: String(transaction.inwardPartyId),
      inwardId: `#${row.inwardMovementId}`,
      material: row.itemDescription || `Item #${row.itemId ?? "-"}`,
      materialId: row.itemId ? `#${row.itemId}` : "-",
      lotBatchNo: row.lotBatchNo ?? "-",
      uom: row.uom,
      received: row.receivedQty,
      processed: row.processedQty,
      dispatched: row.dispatchedQty,
      invoiced: row.invoicedQty,
      inwardPending: row.inwardPendingQty,
      outwardPending: row.outwardPendingQty,
      inwardPendingStatus: row.status,
      billingStatus: view.pending.billingStatus,
      transactionStatus: view.pending.transactionStatus,
    }));
  });

  const moveRows = moves.map((m) => ({
    id: m.id, date: m.date, party: m.party.name, kind: m.kind,
    itemDescription: m.itemDescription, qty: Number(m.qty), uom: m.uom,
    jobcard: m.jobcard ? m.jobcard.number : "-", refNo: m.refNo ?? "",
    transaction: m.transaction?.number ?? "-",
    inwardId: m.kind === "IN" ? `#${m.id}` : m.inwardMovementId ? `#${m.inwardMovementId}` : "-",
    lotBatchNo: m.lotBatchNo ?? m.inwardMovement?.lotBatchNo ?? "-",
    outwardParty: m.transaction?.outwardParty.name ?? "-",
    billToParty: m.transaction?.billToParty.name ?? "-",
    remarks: m.remarks ?? "",
  }));

  const trackedParties = new Set(moves.map((m) => m.partyId));
  const untracked = parties.filter((p) => !trackedParties.has(p.id));
  const partyOptions = parties.map((party) => ({ value: String(party.id), label: party.name }));

  return (
    <div>
      <PageHeader
        title="Customer Material"
        subtitle="Legacy balances remain available; transaction-linked material is tracked by exact Inward ID, Jobcard, Material ID and Lot/Batch — never party-name equality"
        actions={canWrite ? <LinkButton href="/customer-material/new" label="Record Movement" /> : undefined}
      />

      <Card title="Linked Pending Inward / Outward / Billing">
        <DataTable
          rows={linkedRows}
          searchKeys={["transaction", "inwardParty", "outwardParty", "billToParty", "material", "inwardId", "lotBatchNo"]}
          exportName="linked-inward-pending"
          dateRangeKey="date"
          filters={[
            { key: "inwardPartyFilter", label: "Inward Party", options: partyOptions },
            { key: "inwardPendingStatus", label: "Inward Pending Status", options: [{ value: "PENDING", label: "Pending" }, { value: "COMPLETED", label: "Completed" }] },
            { key: "billingStatus", label: "Billing / Invoice Status", options: ["NOT_STARTED", "DRAFT", "UNBILLED", "PARTIALLY_BILLED", "BILLED"].map((value) => ({ value, label: value.replace(/_/g, " ") })) },
          ]}
          columns={[
            { key: "date", label: "Date", type: "date" }, { key: "transaction", label: "Transaction", type: "docnum" },
            { key: "inwardParty", label: "Inward Party" }, { key: "outwardParty", label: "Outward Party" }, { key: "billToParty", label: "Bill To Party" }, { key: "originalParty", label: "Original Party" },
            { key: "inwardId", label: "Inward ID" }, { key: "material", label: "Material" }, { key: "materialId", label: "Material ID" }, { key: "lotBatchNo", label: "Lot/Batch" }, { key: "uom", label: "UoM" },
            { key: "received", label: "Received", type: "qty" }, { key: "processed", label: "Processed", type: "qty" }, { key: "dispatched", label: "Outward", type: "qty" }, { key: "invoiced", label: "Invoiced", type: "qty" },
            { key: "inwardPending", label: "Inward Pending", type: "qty" }, { key: "outwardPending", label: "Outward Pending", type: "qty" },
            { key: "inwardPendingStatus", label: "Inward Status", type: "status" }, { key: "billingStatus", label: "Billing Status", type: "status" }, { key: "transactionStatus", label: "Transaction Status", type: "status" },
          ]}
        />
      </Card>

      <div className="mt-6">
        <Card title="Legacy balances by customer & material (unlinked rows)">
          <DataTable
            rows={balRows}
            exportName="customer-material-balances"
            columns={[
              { key: "party", label: "Customer", type: "strong" }, { key: "material", label: "Material" },
              { key: "received", label: "Received", type: "qty" }, { key: "issued", label: "Issued to work", type: "qty" },
              { key: "balance", label: "On hand", type: "qty" }, { key: "uom", label: "UoM" },
            ]}
          />
          {balRows.length === 0 && (
            <div className="px-4 pb-4 text-xs text-slate-400">
              No unlinked customer material recorded yet.{" "}
              {untracked.length > 0 && <>Customers with no material tracked: {untracked.slice(0, 4).map((u) => u.name).join(", ")}{untracked.length > 4 ? "…" : ""}.</>}
            </div>
          )}
        </Card>
      </div>

      <div className="mt-6">
        <Card title="Movement register">
          <DataTable
            rows={moveRows}
            searchKeys={["party", "itemDescription", "refNo", "remarks", "transaction", "inwardId", "lotBatchNo", "outwardParty", "billToParty"]}
            exportName="customer-material-movements"
            columns={[
              { key: "date", label: "Date", type: "date" }, { key: "party", label: "Inward / Owner Party" }, { key: "kind", label: "Movement", type: "status" },
              { key: "transaction", label: "Transaction" }, { key: "inwardId", label: "Inward ID" }, { key: "itemDescription", label: "Material", type: "strong" }, { key: "lotBatchNo", label: "Lot/Batch" },
              { key: "qty", label: "Qty", type: "qty" }, { key: "uom", label: "UoM" }, { key: "jobcard", label: "Jobcard", type: "docnum" },
              { key: "outwardParty", label: "Outward Party" }, { key: "billToParty", label: "Bill To Party" }, { key: "refNo", label: "Challan/Ref" },
            ]}
          />
        </Card>
      </div>
    </div>
  );
}
