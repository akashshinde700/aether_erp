import Link from "next/link";
import { FileSpreadsheet, HandCoins, Info, ListChecks, Percent, Receipt } from "lucide-react";
import { TDS_DISCLAIMER } from "@/lib/tds";
import { cn } from "@/components/ui";

const TABS = [
  { key: "register", href: "/tds", label: "Register", icon: Percent },
  { key: "challans", href: "/tds/challans", label: "Challans", icon: Receipt },
  { key: "returns", href: "/tds/returns", label: "Returns (26Q)", icon: FileSpreadsheet },
  { key: "receivable", href: "/tds/receivable", label: "TDS receivable", icon: HandCoins },
  { key: "sections", href: "/tds/sections", label: "Sections", icon: ListChecks },
] as const;

export type TdsTabKey = (typeof TABS)[number]["key"];

/** Sub-navigation shared by the TDS pages. */
export function TdsTabs({ active }: { active: TdsTabKey }) {
  return (
    <nav aria-label="TDS" className="mb-5 flex flex-wrap gap-1 rounded-xl bg-white p-1 shadow-sm ring-1 ring-slate-200">
      {TABS.map((t) => {
        const Icon = t.icon;
        const on = t.key === active;
        return (
          <Link
            key={t.key}
            href={t.href}
            aria-current={on ? "page" : undefined}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-medium transition-colors",
              on ? "bg-indigo-600 text-white" : "text-slate-600 hover:bg-slate-100",
            )}
          >
            <Icon className="h-4 w-4" aria-hidden="true" />
            {t.label}
          </Link>
        );
      })}
    </nav>
  );
}

/** "Verify with your tax advisor" note shown on the TDS pages. */
export function TdsDisclaimer({ className }: { className?: string }) {
  return (
    <p className={cn("flex items-start gap-2 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800 ring-1 ring-amber-200", className)}>
      <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span>{TDS_DISCLAIMER}</span>
    </p>
  );
}

/** Error / warning / info lines. */
export function TdsNotes({ items }: { items: { level: "error" | "warning" | "info"; message: string }[] }) {
  if (!items.length) return null;
  const tone = {
    error: "bg-rose-50 text-rose-700 ring-rose-200",
    warning: "bg-amber-50 text-amber-800 ring-amber-200",
    info: "bg-sky-50 text-sky-800 ring-sky-200",
  } as const;
  return (
    <ul className="space-y-1.5">
      {items.map((it, i) => (
        <li key={i} className={cn("rounded-md px-3 py-1.5 text-xs ring-1", tone[it.level])}>{it.message}</li>
      ))}
    </ul>
  );
}
