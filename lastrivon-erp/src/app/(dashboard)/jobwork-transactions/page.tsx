import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { DataTable } from "@/components/DataTable";
import { Card, LinkButton, PageHeader } from "@/components/ui";
import { can } from "@/lib/permissions";
import { jobcardWhereForUser, requirePageAccess } from "@/lib/scoping";
import { JOBWORK_TRANSACTION_INCLUDE, withTransactionPending } from "@/server/api/jobworkTransactions";

export const dynamic = "force-dynamic";

export default async function JobworkTransactionsPage() {
  const user = await requirePageAccess("jobwork-transactions");
  const where: Prisma.JobworkTransactionWhereInput = ["PROJECT_ENGINEER", "DEPARTMENT_HEAD", "OPERATOR"].includes(user.role)
    ? { jobcards: { some: await jobcardWhereForUser(user) } }
    : {};
  const [transactions, parties] = await Promise.all([
    prisma.jobworkTransaction.findMany({ where, orderBy: { date: "desc" }, include: JOBWORK_TRANSACTION_INCLUDE }),
    prisma.party.findMany({ where: { type: { in: ["CUSTOMER", "BOTH"] } }, orderBy: { name: "asc" }, select: { id: true, name: true } }),
  ]);
  const rows = transactions.map((transaction) => {
    const view = withTransactionPending(transaction);
    const pending = view.pending;
    const jobcardStatus = pending.jobcards.length === 0 ? "NO_JOBCARD" : pending.jobcards.some((card) => card.pending) ? "PENDING" : "COMPLETED";
    return {
      id: transaction.id,
      date: transaction.date.toISOString(),
      number: transaction.number,
      inwardParty: transaction.inwardParty.name,
      outwardParty: transaction.outwardParty.name,
      billToParty: transaction.billToParty.name,
      originalParty: transaction.originalBillToParty.name,
      inwardPartyFilter: String(transaction.inwardPartyId),
      outwardPartyFilter: String(transaction.outwardPartyId),
      billToPartyFilter: String(transaction.billToPartyId),
      jobcardNumbers: transaction.jobcards.map((card) => card.number).join(", ") || "-",
      dispatchNumbers: transaction.dispatches.map((dispatch) => dispatch.number).join(", ") || "-",
      invoiceNumbers: transaction.invoices.map((invoice) => invoice.number).join(", ") || "-",
      jobcardStatus,
      inwardPendingStatus: pending.totals.inwardPendingQty > 0.001 ? "PENDING" : "COMPLETED",
      inwardPendingQty: pending.totals.inwardPendingQty,
      outwardPendingQty: pending.totals.outwardPendingQty,
      billingStatus: pending.billingStatus,
      transactionStatus: pending.transactionStatus,
    };
  });
  const partyOptions = parties.map((party) => ({ value: String(party.id), label: party.name }));
  return (
    <div>
      <PageHeader
        title="Inward / Outward Transactions"
        subtitle="One explicit transaction spine links Inward ID → Jobcard → Dispatch → Invoice. Pending is derived from actual quantities and work status, never party-name equality."
        actions={can(user.role, "jobwork-transactions", "write") ? <LinkButton href="/jobwork-transactions/new" label="New Transaction" /> : undefined}
      />
      <Card title="Transaction register">
        <DataTable
          rows={rows}
          rowHrefPattern="/jobwork-transactions/"
          searchKeys={["number", "inwardParty", "outwardParty", "billToParty", "jobcardNumbers", "dispatchNumbers", "invoiceNumbers"]}
          exportName="jobwork-transactions"
          dateRangeKey="date"
          filters={[
            { key: "inwardPartyFilter", label: "Inward Party", options: partyOptions },
            { key: "outwardPartyFilter", label: "Outward Party", options: partyOptions },
            { key: "billToPartyFilter", label: "Bill To Party", options: partyOptions },
            { key: "jobcardStatus", label: "Job Card Status", options: [{ value: "PENDING", label: "Pending" }, { value: "COMPLETED", label: "Completed" }, { value: "NO_JOBCARD", label: "No Jobcard" }] },
            { key: "inwardPendingStatus", label: "Inward Pending", options: [{ value: "PENDING", label: "Pending" }, { value: "COMPLETED", label: "Completed" }] },
            { key: "billingStatus", label: "Billing / Invoice", options: ["NOT_STARTED", "DRAFT", "UNBILLED", "PARTIALLY_BILLED", "BILLED"].map((value) => ({ value, label: value.replace(/_/g, " ") })) },
          ]}
          columns={[
            { key: "date", label: "Date", type: "date" },
            { key: "number", label: "Transaction", type: "docnum" },
            { key: "inwardParty", label: "Inward Party" },
            { key: "outwardParty", label: "Outward Party" },
            { key: "billToParty", label: "Bill To Party" },
            { key: "originalParty", label: "Original Party" },
            { key: "jobcardNumbers", label: "Job Card" },
            { key: "dispatchNumbers", label: "Outward / Dispatch" },
            { key: "invoiceNumbers", label: "Invoice" },
            { key: "inwardPendingQty", label: "Inward Pending", type: "qty" },
            { key: "outwardPendingQty", label: "Outward Pending", type: "qty" },
            { key: "jobcardStatus", label: "Job Card Status", type: "status" },
            { key: "inwardPendingStatus", label: "Inward Status", type: "status" },
            { key: "billingStatus", label: "Billing Status", type: "status" },
            { key: "transactionStatus", label: "Transaction Status", type: "status" },
          ]}
        />
      </Card>
    </div>
  );
}
