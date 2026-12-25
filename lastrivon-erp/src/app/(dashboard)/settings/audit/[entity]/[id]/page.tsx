import Link from "next/link";
import { notFound } from "next/navigation";
import { History } from "lucide-react";
import { requirePageAccess } from "@/lib/scoping";
import { HttpError, posInt } from "@/lib/api";
import { PageHeader } from "@/components/ui";
import { fmtDateTime } from "@/lib/format";
import { AuditActionChip, AuditChanges } from "@/components/AuditHistory";
import { auditActor } from "@/lib/auditView";
import { entityHistory, pageParam, type EntityHistory } from "@/server/api/auditLog";

export const dynamic = "force-dynamic";

/** Full history of one record (Admin, Manager), linked from the audit log and the History panels. */
export default async function RecordHistoryPage({ params, searchParams }: {
  params: Promise<{ entity: string; id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const user = await requirePageAccess("audit-log");
  const { entity, id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const sp = await searchParams;
  const page = pageParam(typeof sp.page === "string" ? sp.page : null);
  let data: EntityHistory;
  try {
    data = await entityHistory(entity, recordId, user, { page });
  } catch (e) {
    if (e instanceof HttpError && (e.status === 404 || e.status === 400)) notFound();
    if (e instanceof HttpError) {
      return (
        <div>
          <PageHeader title="Record history" />
          <p className="rounded-md bg-rose-50 px-4 py-3 text-sm text-rose-700" role="alert">{e.message}</p>
        </div>
      );
    }
    throw e;
  }
  const base = `/settings/audit/${encodeURIComponent(data.entity)}/${data.entityId}`;

  return (
    <div>
      <PageHeader
        title={`${data.entityLabel} #${data.entityId}: history`}
        subtitle={`${data.total.toLocaleString("en-IN")} recorded action${data.total === 1 ? "" : "s"}, newest first. Times are IST.`}
        actions={
          <div className="flex items-center gap-2">
            {data.href && (
              <Link href={data.href} className="inline-flex items-center gap-1.5 rounded-md bg-white px-3.5 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50">
                Open the record
              </Link>
            )}
            <Link href={`/settings/audit?entity=${encodeURIComponent(data.entity)}&entityId=${data.entityId}`}
              className="inline-flex items-center gap-1.5 rounded-md bg-white px-3.5 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50">
              Back to the audit log
            </Link>
          </div>
        }
      />
      <section className="rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
        {data.rows.length === 0 ? (
          <div className="py-8 text-center">
            <History className="mx-auto mb-2 h-6 w-6 text-slate-300" />
            <p className="text-sm text-slate-500">No history recorded for this record{page > 1 ? " on this page" : ""}.</p>
            {page > 1 && <Link href={base} className="mt-2 inline-block text-sm font-medium text-indigo-600 hover:underline">Go to the newest entries</Link>}
          </div>
        ) : (
          <ol className="space-y-4">
            {data.rows.map((r) => (
              <li key={r.id} className="border-l-2 border-slate-200 pl-3" data-testid="audit-history-row">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                  <AuditActionChip action={r.action} />
                  {r.entity !== data.entity && <span className="text-slate-500">{r.entityLabel}</span>}
                  <span className="font-medium text-slate-700" title={r.user.email ?? undefined}>{auditActor(r)}</span>
                  {r.user.name && r.user.email && <span className="text-slate-400">{r.user.email}</span>}
                  <time className="text-slate-400" dateTime={r.at}>{fmtDateTime(r.at)}</time>
                  {r.ip && <span className="text-slate-300" title="Client address">{r.ip}</span>}
                </div>
                {(r.diff || (r.details !== null && r.details !== undefined)) && (
                  <div className="mt-1.5">
                    <AuditChanges diff={r.diff} details={r.details} truncated={r.truncated} refs={data.refs} />
                  </div>
                )}
              </li>
            ))}
          </ol>
        )}
        {data.pages > 1 && (
          <nav className="mt-4 flex items-center justify-end gap-1.5 text-xs" aria-label="Pages">
            {page > 1 ? <Link href={`${base}?page=${page - 1}`} className="rounded-md px-2.5 py-1 text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50">‹ Newer</Link> : null}
            <span className="px-1 text-slate-500">Page {page} of {data.pages}</span>
            {page < data.pages ? <Link href={`${base}?page=${page + 1}`} className="rounded-md px-2.5 py-1 text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50">Older ›</Link> : null}
          </nav>
        )}
      </section>
    </div>
  );
}
