import Link from "next/link";
import { Barcode, Boxes, ListChecks, Scale, SlidersHorizontal, Waypoints } from "lucide-react";
import { cn } from "@/components/ui";

export type LotsTab = "lots" | "serials" | "trace" | "allocate" | "reconciliation" | "settings";

const TABS: { key: LotsTab; href: string; label: string; Icon: typeof Boxes }[] = [
  { key: "lots", href: "/lots", label: "Lots", Icon: Boxes },
  { key: "serials", href: "/lots/serials", label: "Serial numbers", Icon: Barcode },
  { key: "trace", href: "/lots/trace", label: "Trace", Icon: Waypoints },
  { key: "allocate", href: "/lots/allocate", label: "Allocate", Icon: ListChecks },
  { key: "reconciliation", href: "/lots/reconciliation", label: "Reconciliation", Icon: Scale },
  { key: "settings", href: "/lots/settings", label: "Item tracking", Icon: SlidersHorizontal },
];

/** Section tabs shared by every lot page (scrolls sideways on phones). */
export function LotsTabs({ active }: { active: LotsTab }) {
  return (
    <nav aria-label="Lots and serials" className="-mx-1 mb-5 overflow-x-auto">
      <ul className="flex min-w-max gap-1 border-b border-slate-200 px-1">
        {TABS.map(({ key, href, label, Icon }) => {
          const on = key === active;
          return (
            <li key={key}>
              <Link href={href} aria-current={on ? "page" : undefined}
                className={cn(
                  "-mb-px inline-flex items-center gap-1.5 border-b-2 px-3 py-2 text-sm font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-300",
                  on ? "border-indigo-600 text-indigo-700" : "border-transparent text-slate-500 hover:border-slate-300 hover:text-slate-700",
                )}>
                <Icon className="h-4 w-4" aria-hidden />{label}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
