import type { ReactNode } from "react";
import Link from "next/link";
import { redirect } from "next/navigation";
import { prisma } from "@/lib/db";
import { can } from "@/lib/permissions";
import { jobcardWhereForUser, requirePageAccess } from "@/lib/scoping";
import { stockByItem } from "@/lib/stock";
import { invoiceAgeDays, invoiceOutstanding, POSTED_INVOICE_STATUSES } from "@/lib/invoice";
import { monthlyNetRevenue } from "@/lib/salesAnalytics";
import { fmtMoney, fmtDate } from "@/lib/format";
import { Badge } from "@/components/ui";
import {
  ReceiptText, Users, Truck, Wrench, HardHat, AlertTriangle, ClipboardCheck, Zap, Activity,
  ArrowRight, Package, ShoppingCart,
} from "lucide-react";

export const dynamic = "force-dynamic";

type Tone = "indigo" | "emerald" | "amber" | "rose";

function Kpi({ label, value, icon, tone = "indigo" }: { label: string; value: string | number; icon: ReactNode; tone?: Tone }) {
  const tones: Record<Tone, string> = {
    indigo: "bg-indigo-50 text-indigo-600",
    emerald: "bg-emerald-50 text-emerald-600",
    amber: "bg-amber-50 text-amber-600",
    rose: "bg-rose-50 text-rose-600",
  };
  return (
    <div className="flex items-center justify-between rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
      <div>
        <div className="text-xs font-medium text-slate-500">{label}</div>
        <div className="mt-1 text-2xl font-bold text-slate-900">{value}</div>
      </div>
      <div className={`flex h-11 w-11 items-center justify-center rounded-lg ${tones[tone]}`}>{icon}</div>
    </div>
  );
}

export default async function DashboardPage() {
  const user = await requirePageAccess("dashboard");
  if (user.role === "VENDOR") redirect("/vendor-portal");
  const role = user.role;
  const showFinance = can(role, "analytics-sales", "read");
  const showParties = can(role, "parties", "read");
  const showApprovals = can(role, "approvals", "read");
  const showItems = can(role, "items", "read");
  const showSalesOrders = can(role, "sales-orders", "read");
  const showAllAudit = role === "ADMIN" || role === "MANAGER";
  const today = new Date();

  const jcScope = await jobcardWhereForUser(user);

  const [company, invoices, parties, items, pos, salesOrders, jobcards, auditLogs, stockMap, myOpenCards, myDrawings] =
    await Promise.all([
      prisma.company.findFirst({ select: { name: true } }),
      // finance data only for roles allowed to see it (exclude DRAFT and CANCELLED)
      showFinance ? prisma.salesInvoice.findMany({
        where: { status: { in: POSTED_INVOICE_STATUSES } },
        include: { party: { select: { name: true } }, salesReturns: { select: { date: true, total: true, status: true } } },
        orderBy: { date: "desc" },
      }) : Promise.resolve([]),
      showParties ? prisma.party.findMany({ select: { type: true } }) : Promise.resolve([]),
      showItems ? prisma.item.findMany({ select: { id: true, code: true, name: true, minStock: true } }) : Promise.resolve([]),
      showApprovals ? prisma.purchaseOrder.findMany({ where: { status: "PENDING_APPROVAL" }, include: { party: true }, orderBy: { date: "desc" } }) : Promise.resolve([]),
      showSalesOrders ? prisma.salesOrder.findMany({ where: { status: "DRAFT" } }) : Promise.resolve([]),
      prisma.jobcard.findMany({ where: { AND: [jcScope, { status: "IN_PROGRESS" }] }, orderBy: { date: "desc" } }),
      // Scope recent activity to caller unless Admin/Manager
      prisma.auditLog.findMany({
        where: showAllAudit ? undefined : { userEmail: user.email },
        orderBy: { createdAt: "desc" },
        take: 8,
      }),
      showItems ? stockByItem() : Promise.resolve({} as Record<number, number>),
      // operator/PE floor KPIs
      prisma.jobcard.count({
        where: { AND: [jcScope, { status: { in: ["DRAFT", "IN_PROGRESS", "ON_HOLD"] } }] },
      }),
      prisma.assignment.count({ where: { assignedToId: user.id, status: { notIn: ["COMPLETED", "CANCELLED"] } } }),
    ]);

  const salesThisMonth = monthlyNetRevenue(invoices, 1, today)[0].value;
  const openInvoices = invoices.filter((invoice) => invoiceOutstanding(invoice) > 0.01);
  const openValue = openInvoices.reduce((sum, invoice) => sum + invoiceOutstanding(invoice), 0);
  const customers = parties.filter((p) => p.type === "CUSTOMER" || p.type === "BOTH").length;
  const suppliers = parties.filter((p) => p.type === "SUPPLIER" || p.type === "BOTH").length;

  const overdue = openInvoices
    .filter((invoice) => invoiceAgeDays(invoice, today) > 0)
    .map((invoice) => ({ ...invoice, days: invoiceAgeDays(invoice, today) }));

  const lowStock = items
    .map((it) => ({ ...it, stock: stockMap[it.id] ?? 0 }))
    .filter((it) => Number(it.minStock) > 0 && it.stock <= Number(it.minStock));

  // Labels promise the action they perform: "Create/New" links open the create
  // form (write permission), view links open the list/report (read permission).
  const QUICK = [
    { href: "/invoices/new", label: "Create Invoice", icon: ReceiptText, area: "invoices", need: "write" as const },
    { href: "/parties/new", label: "New Customer", icon: Users, area: "parties", need: "write" as const },
    { href: "/purchase-orders/new", label: "New Purchase Order", icon: ShoppingCart, area: "purchase-orders", need: "write" as const },
    { href: "/sales-orders/new", label: "Create Sales Order", icon: ClipboardCheck, area: "sales-orders", need: "write" as const },
    { href: "/jobcards/new", label: "New Jobcard", icon: Wrench, area: "jobcards", need: "write" as const },
    { href: "/tools/metal-calculator", label: "Metal Calculator", icon: Zap, area: "tools", need: "read" as const },
    { href: "/reports/general-ledger", label: "View Reports", icon: Activity, area: "reports", need: "read" as const },
  ];

  return (
    <div>
      <div className="mb-5 flex items-end justify-between">
        <div>
          <h1 className="text-xl font-bold text-slate-900">{company?.name ?? "Lastrivon ERP"}</h1>
          <p className="mt-0.5 text-sm text-slate-500">ERP control centre · {fmtDate(today)}</p>
        </div>
        <span className="rounded-full bg-emerald-50 px-3 py-1 text-xs font-medium text-emerald-700 ring-1 ring-emerald-200">
          All systems operational
        </span>
      </div>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {showFinance ? (
          <>
            <Kpi label="Sales this month" value={fmtMoney(salesThisMonth)} icon={<ReceiptText className="h-5 w-5" />} />
            <Kpi label="Open invoice value" value={fmtMoney(openValue)} tone="amber" icon={<Truck className="h-5 w-5" />} />
          </>
        ) : (
          <>
            <Kpi label="My open jobcards" value={myOpenCards} icon={<Wrench className="h-5 w-5" />} />
            <Kpi label="Drawings waiting on me" value={myDrawings} tone="amber" icon={<HardHat className="h-5 w-5" />} />
          </>
        )}
        {showParties ? <Kpi label="Customers" value={customers} tone="emerald" icon={<Users className="h-5 w-5" />} /> : null}
        {showParties ? <Kpi label="Suppliers" value={suppliers} tone="rose" icon={<Package className="h-5 w-5" />} /> : null}
        {!showParties && showFinance ? <Kpi label="Open jobcards on floor" value={jobcards.length} tone="indigo" icon={<Wrench className="h-5 w-5" />} /> : null}
      </div>

      <div className="mt-5 grid grid-cols-1 gap-4 lg:grid-cols-3">
        {/* Attention required */}
        <div className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
          <div className="flex items-center gap-2 border-b border-slate-100 px-4 py-3">
            <AlertTriangle className="h-4 w-4 text-amber-500" />
            <h3 className="text-sm font-semibold text-slate-800">Attention Required</h3>
          </div>
          <div className="divide-y divide-slate-50">
            {overdue.length === 0 && lowStock.length === 0 && (
              <p className="px-4 py-6 text-sm text-slate-400">Nothing needs attention.</p>
            )}
            {showFinance && overdue.slice(0, 5).map((i) => (
              <Link key={i.id} href={`/invoices/${i.id}`} className="flex items-center justify-between px-4 py-2.5 hover:bg-rose-50/40">
                <div>
                  <div className="text-sm font-medium text-slate-800">{i.number} · {i.party.name}</div>
                  <div className="text-xs text-slate-500">{i.days} days overdue · {fmtMoney(invoiceOutstanding(i))} due</div>
                </div>
                <Badge status="OVERDUE" />
              </Link>
            ))}
            {lowStock.slice(0, 5).map((it) => (
              <Link key={it.id} href={`/items/${it.id}`} className="flex items-center justify-between px-4 py-2.5 hover:bg-amber-50/40">
                <div>
                  <div className="text-sm font-medium text-slate-800">{it.code} · {it.name}</div>
                  <div className="text-xs text-slate-500">Stock {it.stock} ≤ min {Number(it.minStock)}</div>
                </div>
                <Badge status="PENDING" label="LOW STOCK" />
              </Link>
            ))}
          </div>
        </div>

        {/* Pending actions */}
        <div className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
          <div className="flex items-center gap-2 border-b border-slate-100 px-4 py-3">
            <ClipboardCheck className="h-4 w-4 text-indigo-500" />
            <h3 className="text-sm font-semibold text-slate-800">Pending Actions</h3>
          </div>
          <div className="divide-y divide-slate-50">
            {showApprovals && (
            <Link href="/purchase-orders" className="flex items-center justify-between px-4 py-2.5 hover:bg-indigo-50/40">
              <div className="text-sm text-slate-700">Purchase orders awaiting approval</div>
              <div className="text-sm font-bold text-indigo-600">{pos.length}</div>
            </Link>
            )}
            {showApprovals && pos.slice(0, 3).map((p) => (
              <Link key={p.id} href={`/purchase-orders/${p.id}`} className="px-4 py-1.5 text-xs text-slate-500 hover:text-indigo-600 truncate">
                {p.number} · {p.party.name} · {fmtMoney(Number(p.total))}
              </Link>
            ))}
            {showSalesOrders && (
              <Link href="/sales-orders" className="flex items-center justify-between px-4 py-2.5 hover:bg-indigo-50/40">
                <div className="text-sm text-slate-700">Sales orders in draft</div>
                <div className="text-sm font-bold text-indigo-600">{salesOrders.length}</div>
              </Link>
            )}
            <Link href="/jobcards" className="flex items-center justify-between px-4 py-2.5 hover:bg-indigo-50/40">
              <div className="text-sm text-slate-700">Jobcards in progress</div>
              <div className="text-sm font-bold text-indigo-600">{jobcards.length}</div>
            </Link>
            {jobcards.slice(0, 3).map((j) => (
              <Link key={j.id} href={`/jobcards/${j.id}`} className="px-4 py-1.5 text-xs text-slate-500 hover:text-indigo-600 truncate">
                {j.number} · {j.itemDescription} · {Number(j.qtyOrdered)} pcs
              </Link>
            ))}
          </div>
        </div>

        {/* Quick links + recent activity */}
        <div className="flex flex-col gap-4">
          <div className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
            <div className="flex items-center gap-2 border-b border-slate-100 px-4 py-3">
              <Zap className="h-4 w-4 text-amber-500" />
              <h3 className="text-sm font-semibold text-slate-800">Quick Links</h3>
            </div>
            <div className="grid grid-cols-2 gap-2 p-3">
              {QUICK.filter((q) => can(role, q.area, q.need)).map((q) => (
                <Link key={q.href + q.label} href={q.href}
                  className="flex items-center gap-2 rounded-lg bg-slate-50 px-3 py-2 text-[13px] font-medium text-slate-700 ring-1 ring-slate-200 transition hover:bg-indigo-50 hover:text-indigo-700">
                  <q.icon className="h-4 w-4" /> {q.label}
                </Link>
              ))}
            </div>
          </div>
          <div className="flex-1 rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
            <div className="flex items-center gap-2 border-b border-slate-100 px-4 py-3">
              <Activity className="h-4 w-4 text-emerald-500" />
              <h3 className="text-sm font-semibold text-slate-800">Recent Activity</h3>
            </div>
            <div className="divide-y divide-slate-50">
              {auditLogs.length === 0 && <p className="px-4 py-4 text-sm text-slate-400">No activity recorded yet.</p>}
              {auditLogs.map((a) => (
                <div key={a.id} className="px-4 py-2">
                  <div className="text-xs text-slate-700">{a.action} · {a.entity} {a.entityId ? `#${a.entityId}` : ""}</div>
                  <div className="text-[11px] text-slate-400">{a.userEmail} · {fmtDate(a.createdAt)}</div>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>

      {showFinance ? (
      <Link href="/invoices" className="mt-6 flex items-center gap-1 text-sm font-medium text-indigo-600 hover:text-indigo-800">
        Go to invoicing <ArrowRight className="h-4 w-4" />
      </Link>
      ) : (
      <Link href="/my-work" className="mt-6 flex items-center gap-1 text-sm font-medium text-indigo-600 hover:text-indigo-800">
        Go to my work <ArrowRight className="h-4 w-4" />
      </Link>
      )}
    </div>
  );
}
