import Link from "next/link";

export type ProjectTab = { key: string; label: string; count?: number | string | null; alert?: boolean };

/** Tab strip of the project page (?tab=…). Server-safe. */
export function ProjectTabs({ base, tabs, active }: { base: string; tabs: ProjectTab[]; active: string }) {
  return (
    <nav className="-mx-1 mb-4 overflow-x-auto" aria-label="Project sections">
      <ul className="flex min-w-max gap-1 border-b border-slate-200 px-1">
        {tabs.map((t) => {
          const on = t.key === active;
          return (
            <li key={t.key}>
              <Link href={t.key === "overview" ? base : `${base}?tab=${t.key}`} aria-current={on ? "page" : undefined} scroll={false}
                className={`inline-flex items-center gap-1.5 border-b-2 px-3 py-2 text-sm font-medium ${on ? "border-indigo-600 text-indigo-700" : "border-transparent text-slate-500 hover:border-slate-300 hover:text-slate-700"}`}>
                {t.label}
                {t.count !== undefined && t.count !== null && t.count !== 0 && (
                  <span className={`rounded-full px-1.5 py-0.5 text-[10px] font-semibold ${t.alert ? "bg-rose-100 text-rose-700" : "bg-slate-100 text-slate-600"}`}>{t.count}</span>
                )}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
