"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { clsx } from "../lib/cn";
import {
  LayoutDashboard, Users, FileText, ClipboardList, ReceiptText, Truck, Undo2,
  ShoppingCart, PackageCheck, RotateCcw, Boxes, Warehouse, Layers, ArrowLeftRight,
  BookOpen, NotebookPen, CreditCard, BarChart3, GitBranch, Wrench, Factory,
  ShieldCheck, Hammer, UserCog, CalendarDays, Target, Calculator, Settings,
  HardHat, Building2, Send, CalendarClock, Wallet, Scale, ClipboardCheck,
  Cog, Workflow, FileMinus, ListRestart, PackageOpen, FolderKanban, Bell,
  TrendingUp, Hash, BarChart2, FileDiff, ListChecks, Lightbulb, Hourglass, Landmark,
} from "lucide-react";
import { can } from "../lib/permissions";

type NavItem = { href: string; label: string; icon: any; area: string; managerOnly?: boolean };
type Role = "ADMIN" | "MANAGER" | "STAFF" | "PROJECT_ENGINEER" | "DEPARTMENT_HEAD" | "OPERATOR";

const NAV: { group: string; items: NavItem[] }[] = [
  { group: "", items: [
    { href: "/home", label: "Dashboard", icon: LayoutDashboard, area: "dashboard" },
    { href: "/my-work", label: "My Work", icon: HardHat, area: "my-work" },
    { href: "/my-projects", label: "My Projects", icon: Send, area: "my-projects" },
    { href: "/department", label: "Department", icon: Building2, area: "department" },
    { href: "/approvals", label: "Approvals", icon: ClipboardCheck, area: "approvals" },
    { href: "/notifications", label: "Notifications", icon: Bell, area: "notifications" },
  ] },
  {
    group: "Selling",
    items: [
      { href: "/parties", label: "Customers & Suppliers", icon: Users, area: "parties" },
      { href: "/quotations", label: "Quotations", icon: FileText, area: "quotations" },
      { href: "/sales-orders", label: "Sales Orders", icon: ClipboardList, area: "sales-orders" },
      { href: "/invoices", label: "Invoices", icon: ReceiptText, area: "invoices" },
      { href: "/dispatch", label: "Dispatch Challans", icon: Truck, area: "dispatch" },
      { href: "/sales-returns", label: "Sales Returns", icon: Undo2, area: "sales-returns" },
      { href: "/back-orders", label: "Back Orders", icon: ListRestart, area: "back-orders" },
    ],
  },
  {
    group: "Purchasing",
    items: [
      { href: "/purchase-orders", label: "Purchase Orders", icon: ShoppingCart, area: "purchase-orders" },
      { href: "/purchase-suggestions", label: "Purchase Suggestions", icon: Lightbulb, area: "purchase-orders" },
      { href: "/grn", label: "Goods Receipts", icon: PackageCheck, area: "grn" },
      { href: "/vendor-bills", label: "Vendor Bills", icon: FileMinus, area: "vendor-bills" },
      { href: "/purchase-returns", label: "Purchase Returns", icon: RotateCcw, area: "purchase-returns" },
    ],
  },
  {
    group: "Inventory",
    items: [
      { href: "/items", label: "Items", icon: Boxes, area: "items" },
      { href: "/hsn-approvals", label: "HSN Approvals", icon: ListChecks, area: "approvals" },
      { href: "/warehouses", label: "Warehouses", icon: Warehouse, area: "warehouses" },
      { href: "/stock", label: "Stock Ledger", icon: Layers, area: "stock" },
      { href: "/stock-entries", label: "Stock Entries", icon: ArrowLeftRight, area: "stock-entries" },
      { href: "/issue-slips", label: "Issue Slips (Bays)", icon: PackageOpen, area: "issue-slips" },
    ],
  },
  {
    group: "Accounting",
    items: [
      { href: "/accounts", label: "Chart of Accounts", icon: BookOpen, area: "accounts" },
      { href: "/journals", label: "Journal Entries", icon: NotebookPen, area: "journals" },
      { href: "/payments", label: "Payments", icon: CreditCard, area: "payments" },
      { href: "/credit-notes", label: "Credit & Debit Notes", icon: FileDiff, area: "credit-notes" },
      { href: "/expenses", label: "Expenses", icon: Wallet, area: "expenses" },
      { href: "/reports/general-ledger", label: "General Ledger", icon: BarChart3, area: "reports" },
      { href: "/reports/trial-balance", label: "Trial Balance", icon: Scale, area: "reports" },
      { href: "/reports/pnl", label: "P&L Statement", icon: BarChart3, area: "reports" },
      { href: "/reports/party-ledger", label: "Party Ledger", icon: Users, area: "reports" },
      { href: "/reports/receivables-aging", label: "Receivables Aging", icon: Hourglass, area: "reports" },
      { href: "/gst-returns", label: "GST Returns & Exports", icon: Landmark, area: "reports" },
    ],
  },
  {
    group: "Manufacturing",
    items: [
      { href: "/boms", label: "BOMs", icon: GitBranch, area: "boms" },
      { href: "/machines", label: "Machines", icon: Cog, area: "machines" },
      { href: "/processes", label: "Processes", icon: Workflow, area: "processes" },
      { href: "/jobcards", label: "Jobcards", icon: Wrench, area: "jobcards" },
      { href: "/production", label: "Production Batches", icon: Factory, area: "production" },
      { href: "/projects", label: "Projects", icon: FolderKanban, area: "projects" },
      { href: "/scheduling", label: "Scheduling", icon: CalendarClock, area: "scheduling" },
      { href: "/quality", label: "Quality Checks", icon: ShieldCheck, area: "quality" },
      { href: "/jobwork", label: "Jobwork", icon: Hammer, area: "jobwork" },
      { href: "/customer-material", label: "Customer Material", icon: PackageOpen, area: "customer-material" },
    ],
  },
  {
    group: "Analytics",
    items: [
      { href: "/analytics/sales", label: "Sales Analytics", icon: TrendingUp, area: "analytics" },
      { href: "/analytics/inventory", label: "Inventory Analytics", icon: BarChart2, area: "analytics" },
      { href: "/analytics/production", label: "Production Analytics", icon: BarChart3, area: "analytics" },
    ],
  },
  {
    group: "HR & CRM",
    items: [
      { href: "/employees", label: "Employees", icon: UserCog, area: "employees" },
      { href: "/departments", label: "Departments", icon: Building2, area: "departments" },
      { href: "/leaves", label: "Leave Requests", icon: CalendarDays, area: "leaves" },
      { href: "/leads", label: "Leads", icon: Target, area: "leads" },
      { href: "/users", label: "Users & Roles", icon: Users, area: "users" },
    ],
  },
  {
    group: "Tools & Setup",
    items: [
      { href: "/tools/metal-calculator", label: "Metal Calculator", icon: Calculator, area: "tools" },
      { href: "/settings/numbering", label: "Number Series", icon: Hash, area: "numbering" },
      { href: "/settings", label: "Settings", icon: Settings, area: "settings" },
    ],
  },
];

export function Sidebar({ user }: { user: { name: string; email: string; role: string } }) {
  const pathname = usePathname();
  const role = user.role as Role;
  return (
    <aside className="flex h-full w-60 flex-col bg-slate-900 text-slate-300">
      <div className="flex items-center gap-2 px-5 py-5">
        <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-indigo-500 font-bold text-white">L</div>
        <div>
          <div className="text-sm font-bold text-white">Lastrivon ERP</div>
          <div className="text-[10px] text-slate-400">{user.role.replace("_", " ").toLowerCase()}</div>
        </div>
      </div>
      <nav className="flex-1 overflow-y-auto px-3 pb-4">
        {NAV.map((g) => {
          const items = g.items.filter((it) => can(role, it.area, "read"));
          if (!items.length) return null;
          return (
            <div key={g.group} className="mb-1">
              {g.group && <div className="mt-3 px-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500">{g.group}</div>}
              {items.map((it) => {
                const active = pathname === it.href || (it.href !== "/" && pathname.startsWith(it.href));
                const Icon = it.icon;
                return (
                  <Link key={it.href} href={it.href}
                    className={clsx(
                      "flex items-center gap-2.5 rounded-md px-2 py-1.5 text-[13px] transition-colors",
                      active ? "bg-indigo-600/90 font-medium text-white" : "hover:bg-slate-800 hover:text-white"
                    )}>
                    <Icon className="h-4 w-4 shrink-0" />
                    <span className="truncate">{it.label}</span>
                  </Link>
                );
              })}
            </div>
          );
        })}
      </nav>
      <div className="border-t border-slate-800 px-4 py-3 text-[11px] leading-4">
        <div className="font-medium text-slate-200">{user.name}</div>
        <div className="text-slate-500">{user.email}</div>
        <form action="/api/auth/logout" method="post">
          <button className="mt-2 text-[11px] text-indigo-400 hover:text-indigo-300" type="submit">Sign out</button>
        </form>
      </div>
    </aside>
  );
}
