"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { clsx } from "../lib/cn";
import {
  LayoutDashboard, Users, FileText, ClipboardList, ReceiptText, Truck, Undo2,
  ShoppingCart, PackageCheck, RotateCcw, Boxes, Warehouse, Layers, ArrowLeftRight,
  BookOpen, NotebookPen, CreditCard, BarChart3, GitBranch, Wrench, Factory,
  ShieldCheck, Hammer, Target, Calculator, Settings,
  HardHat, Building2, Send, CalendarClock, Wallet, Scale, ClipboardCheck,
  Cog, Workflow, FileMinus, ListRestart, PackageOpen, FolderKanban, Bell,
  TrendingUp, Hash, BarChart2, FileDiff, ListChecks, Lightbulb, Hourglass, Landmark, Menu, X, ChevronDown,
} from "lucide-react";
import { can } from "../lib/permissions";
import type { LucideIcon } from "lucide-react";

type NavItem = { href: string; label: string; icon: LucideIcon; area: string; managerOnly?: boolean };
type Role = "ADMIN" | "MANAGER" | "STAFF" | "PROJECT_ENGINEER" | "DEPARTMENT_HEAD" | "OPERATOR" | "VENDOR";

const NAV: { group: string; items: NavItem[] }[] = [
  { group: "", items: [
    { href: "/home", label: "Dashboard", icon: LayoutDashboard, area: "dashboard" },
    { href: "/vendor-portal", label: "Vendor Portal", icon: PackageCheck, area: "vendor-portal" },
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
      { href: "/hsn-approvals", label: "HSN Approvals", icon: ListChecks, area: "hsn-approvals" },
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
      { href: "/jobwork-transactions", label: "Inward / Outward", icon: ArrowLeftRight, area: "jobwork-transactions" },
      { href: "/production", label: "Production Batches", icon: Factory, area: "production" },
      { href: "/projects", label: "Projects", icon: FolderKanban, area: "projects" },
      { href: "/scheduling", label: "Scheduling", icon: CalendarClock, area: "scheduling" },
      { href: "/quality", label: "Quality Checks", icon: ShieldCheck, area: "quality" },
      { href: "/jobwork", label: "Jobwork", icon: Hammer, area: "jobwork" },
      { href: "/vendor-work-orders", label: "Vendor Work Orders", icon: ClipboardList, area: "vendor-work-orders" },
      { href: "/vendor-rejections", label: "Vendor Rejections", icon: RotateCcw, area: "vendor-rejections" },
      { href: "/customer-material", label: "Customer Material", icon: PackageOpen, area: "customer-material" },
    ],
  },
  {
    group: "Analytics",
    items: [
      { href: "/analytics/sales", label: "Sales Analytics", icon: TrendingUp, area: "analytics-sales" },
      { href: "/analytics/inventory", label: "Inventory Analytics", icon: BarChart2, area: "analytics-inventory" },
      { href: "/analytics/production", label: "Production Analytics", icon: BarChart3, area: "analytics-production" },
    ],
  },
  {
    group: "CRM & Admin",
    items: [
      { href: "/departments", label: "Departments", icon: Building2, area: "departments" },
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

function SidebarContent({ user, onNavigate }: { user: { name: string; email: string; role: string }; onNavigate?: () => void }) {
  const pathname = usePathname();
  const role = user.role as Role;
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const activeHref = NAV.flatMap((g) => g.items)
    .filter((it) => pathname === it.href || (it.href !== "/" && pathname.startsWith(`${it.href}/`)))
    .sort((a, b) => b.href.length - a.href.length)[0]?.href;
  return (
    <div className="flex h-full min-h-0 flex-col bg-slate-900 text-slate-300">
      <div className="flex shrink-0 items-center gap-2 px-5 py-5">
        <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-indigo-500 font-bold text-white">L</div>
        <div>
          <div className="text-sm font-bold text-white">Lastrivon ERP</div>
          <div className="text-[10px] text-slate-400">{user.role.replace("_", " ").toLowerCase()}</div>
        </div>
      </div>
      <nav aria-label="Main navigation" className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pb-4">
        {NAV.map((g) => {
          const items = g.items.filter((it) => can(role, it.area, "read"));
          if (!items.length) return null;
          const expanded = expandedGroups[g.group] ?? items.some((it) => it.href === activeHref);
          return (
            <div key={g.group || "shortcuts"} className="mb-1">
              {g.group && <button type="button" aria-expanded={expanded} onClick={() => setExpandedGroups((state) => ({ ...state, [g.group]: !expanded }))} className="mt-3 flex min-h-10 w-full items-center justify-between rounded px-2 pb-1 text-left text-[10px] font-semibold uppercase tracking-wider text-slate-400 hover:bg-slate-800 hover:text-white">
                <span>{g.group}</span><ChevronDown aria-hidden="true" className={clsx("h-3.5 w-3.5 transition-transform", expanded && "rotate-180")} />
              </button>}
              {(!g.group || expanded) && items.map((it) => {
                const active = it.href === activeHref;
                const Icon = it.icon;
                return (
                  <Link key={it.href} href={it.href} onClick={onNavigate} aria-current={active ? "page" : undefined}
                    className={clsx(
                      "flex min-h-11 items-center gap-2.5 rounded-md px-3 py-2 text-sm transition-colors",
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
      <div className="shrink-0 border-t border-slate-800 px-4 py-3 text-[11px] leading-4">
        <div className="font-medium text-slate-200">{user.name}</div>
        <div className="truncate text-slate-500">{user.email}</div>
        <form action="/api/auth/logout" method="post">
          <button className="mt-2 min-h-11 text-sm text-indigo-300 hover:text-indigo-200" type="submit">Sign out</button>
        </form>
      </div>
    </div>
  );
}

export function Sidebar({ user }: { user: { name: string; email: string; role: string } }) {
  const [open, setOpen] = useState(false);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const pathname = usePathname();
  const role = user.role as Role;
  const quickLinks = [
    { href: "/home", label: "Home", icon: LayoutDashboard, area: "dashboard" },
    { href: "/my-work", label: "My Work", icon: HardHat, area: "my-work" },
    { href: "/jobcards", label: "Jobs", icon: Wrench, area: "jobcards" },
    { href: "/notifications", label: "Alerts", icon: Bell, area: "notifications" },
  ].filter((item) => can(role, item.area, "read"));

  useEffect(() => {
    if (!open) return;
    const menuButton = menuButtonRef.current;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    closeButtonRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
        menuButtonRef.current?.focus();
        return;
      }
      if (event.key !== "Tab") return;
      const controls = dialogRef.current?.querySelectorAll<HTMLElement>("a[href], button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex='-1'])");
      if (!controls?.length) return;
      const first = controls[0];
      const last = controls[controls.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.body.style.overflow = previousOverflow;
      menuButton?.focus();
    };
  }, [open]);

  return (
    <>
      <header className="fixed inset-x-0 top-0 z-40 flex h-[calc(3.5rem+env(safe-area-inset-top))] items-center justify-between border-b border-slate-800 bg-slate-950 px-3 pt-[env(safe-area-inset-top)] text-white md:hidden">
        <div className="flex items-center gap-2">
          <div className="grid h-8 w-8 place-items-center rounded-lg bg-indigo-500 text-sm font-bold">L</div>
          <div className="text-sm font-bold">Lastrivon ERP</div>
        </div>
        <button ref={menuButtonRef} type="button" onClick={() => setOpen(true)} aria-label="Open navigation" aria-expanded={open} aria-controls="mobile-navigation" className="grid h-11 w-11 place-items-center rounded-lg hover:bg-white/10 focus-visible:outline-2 focus-visible:outline-indigo-300">
          <Menu className="h-5 w-5" />
        </button>
      </header>

      {open && (
        <div ref={dialogRef} id="mobile-navigation" role="dialog" aria-modal="true" aria-label="Mobile navigation" className="fixed inset-0 z-[70] md:hidden">
          <button type="button" tabIndex={-1} aria-label="Close navigation" onClick={() => setOpen(false)} className="absolute inset-0 bg-slate-950/60" />
          <aside className="absolute inset-y-0 left-0 w-[min(86vw,20rem)] pt-[env(safe-area-inset-top)] shadow-2xl">
            <div className="absolute right-2 top-2 z-10">
              <button ref={closeButtonRef} type="button" onClick={() => setOpen(false)} aria-label="Close navigation" className="grid h-11 w-11 place-items-center rounded-lg text-slate-300 hover:bg-slate-800"><X className="h-5 w-5" /></button>
            </div>
            <SidebarContent user={user} onNavigate={() => setOpen(false)} />
          </aside>
        </div>
      )}

      <aside className="hidden h-dvh w-60 shrink-0 md:flex">
        <SidebarContent user={user} />
      </aside>

      <nav
        aria-label="Quick navigation"
        style={{ gridTemplateColumns: `repeat(${Math.max(1, quickLinks.length)}, minmax(0, 1fr))` }}
        className="mobile-bottom-nav fixed inset-x-0 bottom-0 z-40 grid border-t border-slate-200 bg-white/95 px-1 pb-[env(safe-area-inset-bottom)] pt-1 shadow-[0_-6px_20px_rgba(15,23,42,.08)] backdrop-blur md:hidden"
      >
        {quickLinks.map(({ href, label, icon: Icon }) => {
          const active = pathname === href || pathname.startsWith(`${href}/`);
          return <Link key={href} href={href} aria-current={active ? "page" : undefined} className={clsx("flex min-h-14 flex-col items-center justify-center gap-1 rounded-lg px-1 text-[10px] font-medium", active ? "text-indigo-700" : "text-slate-500 hover:text-slate-800")}>
            <Icon className="h-5 w-5" aria-hidden="true" /><span>{label}</span>
          </Link>;
        })}
      </nav>
    </>
  );
}
