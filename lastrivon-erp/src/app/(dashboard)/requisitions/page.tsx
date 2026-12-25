import Link from "next/link";
import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { can } from "@/lib/permissions";
import { fmtDateInput, fmtMoney, todayISO } from "@/lib/format";
import { DataTable } from "@/components/DataTable";
import { PageHeader, LinkButton } from "@/components/ui";
import { REQ_PRIORITIES, REQ_STATUS_LABELS } from "@/components/requisition/meta";
import { hasGrant } from "@/lib/grants";
import { awaitsIndentReview, requisitionScope } from "@/server/api/requisitions";

export const dynamic = "force-dynamic";

type Tab = "all" | "pending" | "mine" | "approved";

export default async function RequisitionsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requirePageAccess("requisitions");
  const sp = await searchParams;
  // Indent approvers: ADMIN, MANAGER and holders of the APPROVE_INDENT grant (DB-fresh).
  const isApprover = await hasGrant(user, "APPROVE_INDENT");
  const canOrder = can(user.role, "purchase-orders", "write");
  const canWrite = can(user.role, "requisitions", "write");
  const tabs: { key: Tab; label: string }[] = [
    { key: "all", label: "All" },
    ...(isApprover ? [{ key: "pending" as Tab, label: "Pending my approval" }] : []),
    { key: "mine", label: "Raised by me" },
    ...(canOrder ? [{ key: "approved" as Tab, label: "Approved — to order" }] : []),
  ];
  const rawTab = Array.isArray(sp.tab) ? sp.tab[0] : sp.tab;
  const tab: Tab = tabs.find((t) => t.key === rawTab)?.key ?? "all";
  const today = todayISO();

  const reqs = await prisma.purchaseRequisition.findMany({
    where: requisitionScope(user),
    orderBy: { id: "desc" },
    take: 1000,
    include: {
      department: { select: { name: true } },
      requestedBy: { select: { id: true, name: true } },
      purchaseOrder: { select: { number: true } },
      lines: { select: { qty: true, estRate: true, orderedQty: true, item: { select: { code: true, name: true } } } },
    },
  });

  // Same rule as pendingIndentWhere() (purchase / home dashboard counts).
  const awaitingMe = (r: (typeof reqs)[number]) => isApprover && awaitsIndentReview(user, r);
  const partlyOrdered = (r: (typeof reqs)[number]) => r.status === "APPROVED" && r.lines.some((l) => Number(l.orderedQty) > 0.0005);
  const counts: Record<Tab, number> = {
    all: reqs.length,
    pending: reqs.filter(awaitingMe).length,
    mine: reqs.filter((r) => r.requestedById === user.id).length,
    approved: reqs.filter((r) => r.status === "APPROVED").length,
  };
  const shown = reqs.filter((r) =>
    tab === "pending" ? awaitingMe(r)
      : tab === "mine" ? r.requestedById === user.id
        : tab === "approved" ? r.status === "APPROVED"
          : true);

  const rows = shown.map((r) => {
    const estimated = r.lines.reduce((s, l) => s + Number(l.qty) * Number(l.estRate ?? 0), 0);
    const late = r.requiredBy && ["PENDING_APPROVAL", "APPROVED"].includes(r.status) && fmtDateInput(r.requiredBy) < today;
    const first = r.lines[0]?.item;
    return {
      id: r.id,
      number: r.number,
      date: r.date,
      requiredBy: r.requiredBy,
      late: late ? <span className="text-xs font-semibold text-rose-700">late</span> : "",
      department: r.department?.name ?? "-",
      requestedBy: r.requestedBy?.name ?? "-",
      items: first ? `${first.code} · ${first.name}${r.lines.length > 1 ? ` +${r.lines.length - 1} more` : ""}` : "-",
      estimated: Math.round(estimated * 100) / 100,
      priority: r.priority,
      priorityLabel: REQ_PRIORITIES.find((p) => p.value === r.priority)?.label ?? r.priority,
      po: r.purchaseOrder?.number ? `${r.purchaseOrder.number}${partlyOrdered(r) ? " (part)" : ""}` : "-",
      status: r.status,
      search: [r.number, r.purpose, r.requestedBy?.name, r.department?.name, r.purchaseOrder?.number, ...r.lines.map((l) => `${l.item.code} ${l.item.name}`)].filter(Boolean).join(" "),
    };
  });
  const departments = [...new Set(reqs.map((r) => r.department?.name).filter((x): x is string => Boolean(x)))].sort();
  const pendingValue = reqs.filter((r) => r.status === "PENDING_APPROVAL").reduce((s, r) => s + r.lines.reduce((a, l) => a + Number(l.qty) * Number(l.estRate ?? 0), 0), 0);

  const kpis = [
    { label: isApprover ? "Waiting for your approval" : "Pending approval", value: isApprover ? counts.pending : reqs.filter((r) => r.status === "PENDING_APPROVAL").length, sub: `${fmtMoney(pendingValue)} estimated`, href: isApprover ? "/requisitions?tab=pending" : "/requisitions", tone: "text-amber-700" },
    {
      label: "Approved, to order", value: counts.approved,
      sub: `${reqs.filter(partlyOrdered).length} partly ordered · ${canOrder ? "raise the purchase orders" : "with purchasing"}`,
      href: canOrder ? "/requisitions?tab=approved" : "/requisitions", tone: "text-emerald-700",
    },
    { label: "Rejected", value: reqs.filter((r) => r.status === "REJECTED").length, sub: "correct and resubmit", href: "/requisitions", tone: "text-rose-700" },
    { label: "Raised by me", value: counts.mine, sub: "all statuses", href: "/requisitions?tab=mine", tone: "text-indigo-700" },
  ];

  return (
    <div>
      <PageHeader
        title="Purchase Requisitions"
        subtitle="Indents from departments — approved by a manager, then converted into purchase orders"
        actions={canWrite ? <LinkButton href="/requisitions/new" label="New Requisition" /> : undefined}
      />

      <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
        {kpis.map((k) => (
          <Link key={k.label} href={k.href} className="rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200 transition hover:ring-indigo-300">
            <div className="text-[11px] font-medium uppercase tracking-wide text-slate-400">{k.label}</div>
            <div className={`mt-1 text-2xl font-bold tabular-nums ${k.tone}`}>{k.value}</div>
            <div className="mt-0.5 text-xs text-slate-500">{k.sub}</div>
          </Link>
        ))}
      </div>

      <nav className="mb-3 flex flex-wrap gap-1 border-b border-slate-200" aria-label="Requisition views">
        {tabs.map((t) => (
          <Link key={t.key} href={t.key === "all" ? "/requisitions" : `/requisitions?tab=${t.key}`}
            aria-current={tab === t.key ? "page" : undefined}
            className={`-mb-px border-b-2 px-3 py-2 text-sm font-medium ${tab === t.key ? "border-indigo-600 text-indigo-700" : "border-transparent text-slate-500 hover:text-slate-700"}`}>
            {t.label} <span className="ml-1 rounded-full bg-slate-100 px-1.5 text-[11px] text-slate-500">{counts[t.key]}</span>
          </Link>
        ))}
      </nav>

      {reqs.length === 0 ? (
        <div className="rounded-xl bg-white p-10 text-center shadow-sm ring-1 ring-slate-200">
          <p className="text-sm font-medium text-slate-700">No requisitions yet</p>
          <p className="mt-1 text-sm text-slate-500">Raise a requisition when your department needs material — a manager approves it and purchasing orders it.</p>
          {canWrite && <div className="mt-4 flex justify-center"><LinkButton href="/requisitions/new" label="New Requisition" /></div>}
        </div>
      ) : (
        <DataTable
          rows={rows}
          rowHrefPattern="/requisitions/"
          searchKeys={["search"]}
          dateRangeKey="date"
          exportName="requisitions"
          pageSize={15}
          emptyText={tab === "pending" ? "Nothing is waiting for your approval." : tab === "approved" ? "No approved requisitions waiting for a purchase order." : "No requisitions in this view."}
          filters={[
            { key: "status", label: "Status", options: Object.entries(REQ_STATUS_LABELS).map(([value, label]) => ({ value, label })) },
            { key: "department", label: "Department", options: departments.map((d) => ({ value: d, label: d })) },
            { key: "priority", label: "Priority", options: REQ_PRIORITIES.map((p) => ({ value: p.value, label: p.label })) },
          ]}
          columns={[
            { key: "number", label: "Requisition", type: "docnum" },
            { key: "date", label: "Date", type: "date" },
            { key: "requiredBy", label: "Required by", type: "date" },
            { key: "late", label: "" },
            { key: "department", label: "Department" },
            { key: "requestedBy", label: "Requested by" },
            { key: "items", label: "Items" },
            { key: "estimated", label: "Estimated", type: "money" },
            { key: "priorityLabel", label: "Priority", type: "badge" },
            { key: "po", label: "PO" },
            { key: "status", label: "Status", type: "status" },
          ]}
        />
      )}
    </div>
  );
}
