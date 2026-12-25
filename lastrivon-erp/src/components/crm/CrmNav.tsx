"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { CheckSquare, Contact, Handshake, LayoutDashboard, Target } from "lucide-react";
import { cn } from "../ui";

const TABS = [
  { href: "/crm", label: "Dashboard", icon: LayoutDashboard, exact: true },
  { href: "/crm/leads", label: "Leads", icon: Target },
  { href: "/crm/deals", label: "Deals", icon: Handshake },
  { href: "/crm/contacts", label: "Contacts", icon: Contact },
  { href: "/crm/tasks", label: "Tasks", icon: CheckSquare },
];

/** CRM section tabs shown above every CRM page. */
export function CrmNav() {
  const pathname = usePathname() ?? "";
  return (
    <nav aria-label="CRM" className="-mx-1 mb-4 flex items-center gap-1 overflow-x-auto border-b border-slate-200 px-1">
      {TABS.map((t) => {
        const active = t.exact ? pathname === t.href : pathname === t.href || pathname.startsWith(`${t.href}/`);
        const Icon = t.icon;
        return (
          <Link key={t.href} href={t.href} aria-current={active ? "page" : undefined}
            className={cn("-mb-px inline-flex shrink-0 items-center gap-1.5 border-b-2 px-3 py-2 text-sm font-medium transition",
              active ? "border-indigo-600 text-indigo-700" : "border-transparent text-slate-500 hover:border-slate-300 hover:text-slate-800")}>
            <Icon className="h-4 w-4" aria-hidden="true" /> {t.label}
          </Link>
        );
      })}
    </nav>
  );
}
