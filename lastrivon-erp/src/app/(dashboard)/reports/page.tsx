import Link from "next/link";
import { requirePageAccess } from "@/lib/scoping";
import { PageHeader } from "@/components/ui";
import { reportCentreFor } from "@/lib/reportCentre";

export const dynamic = "force-dynamic";

/** Report Centre: every report this role may open, grouped as in the sidebar. */
export default async function ReportCentrePage() {
  const user = await requirePageAccess("reports");
  const groups = reportCentreFor(user.role);
  const count = groups.reduce((s, g) => s + g.links.length, 0);
  return (
    <div className="space-y-5">
      <PageHeader title="Report Centre" subtitle={`${count} report${count === 1 ? "" : "s"} you can open, grouped by area`} />
      {groups.length === 0 ? (
        <p className="rounded-xl bg-white p-6 text-sm text-slate-600 shadow-sm ring-1 ring-slate-200">Your role has no reports.</p>
      ) : (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          {groups.map((g) => (
            <section key={g.id} aria-labelledby={`rc-${g.id}`} className="rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
              <h2 id={`rc-${g.id}`} className="text-sm font-semibold text-slate-900">{g.label}</h2>
              <ul className="mt-3 space-y-1">
                {g.links.map((l) => {
                  const Icon = l.icon;
                  return (
                    <li key={l.href}>
                      <Link href={l.href} className="flex items-start gap-2 rounded-md px-2 py-1.5 text-sm text-slate-700 hover:bg-indigo-50 hover:text-indigo-800">
                        <Icon aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-slate-400" />
                        <span className="min-w-0">
                          <span className="font-medium">{l.label}</span>
                          {l.keywords?.length ? <span className="block truncate text-xs text-slate-500">{l.keywords.slice(0, 4).join(" · ")}</span> : null}
                        </span>
                      </Link>
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
