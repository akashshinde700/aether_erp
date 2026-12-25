import Link from "next/link";
import { CircleAlert, CircleCheck, CircleDashed } from "lucide-react";
import type { ClosureEligibility } from "@/lib/projectClosure";

/**
 * The closure checklist of a project (what `complete` and `close` check): every row is a check with
 * its result and links to the documents that block it. Advisory rows (round-3 checks on a project
 * that was neither approved nor needs approval) show but do not block. Server-safe.
 *
 * `openHrefs` (openableProjectHrefs): when given, only the refs in it are links and the others show
 * as plain text, so the viewer is not sent to a page outside their module or row scope.
 */
export function ClosureChecklist({ closure, completed = false, openHrefs }: {
  closure: ClosureEligibility; completed?: boolean; openHrefs?: ReadonlySet<string>;
}) {
  const advisoryFails = closure.checks.filter((c) => !c.enforced && !c.ok).length;
  const linkable = (href: string | null): href is string => href !== null && (!openHrefs || openHrefs.has(href));
  return (
    <div className="space-y-3 text-sm">
      <p className={`rounded-lg px-3 py-2 ring-1 ring-inset ${closure.eligible ? "bg-emerald-50 text-emerald-800 ring-emerald-200" : "bg-amber-50 text-amber-800 ring-amber-200"}`} role="status">
        {closure.eligible
          ? completed ? "Every required check passes — the project can be closed." : "Every required check passes — the project can be completed."
          : `${closure.blockers.length} required check${closure.blockers.length === 1 ? " is" : "s are"} not met yet — ${completed ? "closing" : "completing"} the project is refused until ${closure.blockers.length === 1 ? "it passes" : "they pass"}.`}
        {advisoryFails > 0 && ` ${advisoryFails} advisory item${advisoryFails === 1 ? "" : "s"} shown for information.`}
      </p>
      <ul className="divide-y divide-slate-100" aria-label="Closure checklist">
        {closure.checks.map((c) => (
          <li key={c.key} className="flex items-start gap-2 py-2">
            {c.ok ? <CircleCheck className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" aria-label="Passed" />
              : c.enforced ? <CircleAlert className="mt-0.5 h-4 w-4 shrink-0 text-rose-600" aria-label="Blocking" />
                : <CircleDashed className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" aria-label="Advisory" />}
            <div className="min-w-0 flex-1">
              <p className="font-medium text-slate-800">
                {c.label}
                {!c.enforced && <span className="ml-2 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-slate-500">advisory</span>}
              </p>
              {(!c.ok || c.message) && <p className={`text-xs ${c.ok ? "text-slate-500" : c.enforced ? "text-rose-700" : "text-amber-700"}`}>{c.message}</p>}
              {!c.ok && c.refs.length > 0 && (
                <p className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs">
                  {c.refs.slice(0, 12).map((r, i) => linkable(r.href)
                    ? <Link key={`${r.label}-${i}`} href={r.href} className="font-medium text-indigo-700 hover:underline">{r.label}</Link>
                    : <span key={`${r.label}-${i}`} className="text-slate-600">{r.label}</span>)}
                  {c.refs.length > 12 && <span className="text-slate-400">+{c.refs.length - 12} more</span>}
                </p>
              )}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}
