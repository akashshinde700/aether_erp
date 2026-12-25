import Link from "next/link";
import { FileStack } from "lucide-react";
import { fmtDate, fmtMoney } from "@/lib/format";
import { Badge } from "@/components/ui";
import type { LinkedDocSection } from "@/lib/projectClosure";

/**
 * Every document linked to a project (sales order, work orders, BOMs, material requirements,
 * reservations, purchase, GRNs, bills, issue slips, transfers, production, quality, dispatch,
 * invoices, MRP runs, expenses), grouped by kind. Only kinds the viewer can read are passed in.
 * `openHrefs` (openableProjectHrefs): when given, a number links only when its href is in it — a
 * record outside the viewer's row scope shows as plain text. Server-safe.
 */
export function LinkedDocuments({ sections, openHrefs }: { sections: LinkedDocSection[]; openHrefs?: ReadonlySet<string> }) {
  if (!sections.length) {
    return (
      <div className="flex flex-col items-center gap-2 py-10 text-center text-sm text-slate-500">
        <FileStack className="h-8 w-8 text-slate-300" aria-hidden="true" />
        <p>No documents are linked to this project yet.</p>
        <p className="text-xs">Link the sales order on the edit page and the work orders on the Jobcards tab — purchase, stores, quality, dispatch and billing documents raised for them show here.</p>
      </div>
    );
  }
  return (
    <div className="space-y-5">
      <nav aria-label="Document kinds" className="flex flex-wrap gap-2 text-xs">
        {sections.map((s) => (
          <a key={s.key} href={`#docs-${s.key}`} className="rounded-full bg-slate-100 px-2.5 py-1 font-medium text-slate-700 hover:bg-slate-200">
            {s.label} <span className="tabular-nums text-slate-500">{s.count}</span>
          </a>
        ))}
      </nav>
      {sections.map((s) => (
        <section key={s.key} id={`docs-${s.key}`} aria-label={s.label}>
          <h3 className="mb-1.5 text-sm font-semibold text-slate-800">
            {s.label} <span className="font-normal text-slate-500">({s.count}{s.count > s.rows.length ? `, latest ${s.rows.length} shown` : ""})</span>
          </h3>
          <div className="overflow-x-auto rounded-lg ring-1 ring-slate-200">
            <table className="w-full min-w-[34rem] text-left text-xs">
              <thead className="bg-slate-50 text-slate-500">
                <tr>
                  <th className="px-3 py-2 font-medium">Number</th>
                  <th className="px-3 py-2 font-medium">Date</th>
                  <th className="px-3 py-2 font-medium">Status</th>
                  <th className="px-3 py-2 font-medium">Details</th>
                  <th className="px-3 py-2 text-right font-medium">Amount</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {s.rows.map((r) => (
                  <tr key={`${s.key}-${r.id}`}>
                    <td className="whitespace-nowrap px-3 py-2 font-medium">
                      {r.href && (!openHrefs || openHrefs.has(r.href))
                        ? <Link href={r.href} className="text-indigo-700 hover:underline">{r.number}</Link>
                        : <span className="text-slate-800">{r.number}</span>}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 tabular-nums text-slate-600">{r.date ? fmtDate(r.date) : "—"}</td>
                    <td className="px-3 py-2">{r.status ? <Badge status={r.status} /> : <span className="text-slate-400">—</span>}</td>
                    <td className="px-3 py-2 text-slate-600">{r.note ?? ""}</td>
                    <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums">{r.amount === null ? "—" : fmtMoney(r.amount)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ))}
    </div>
  );
}
