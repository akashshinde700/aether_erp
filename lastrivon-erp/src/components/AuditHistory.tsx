"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { ArrowRight, ChevronDown, ChevronRight, History, RefreshCw } from "lucide-react";
import { fmtDateTime } from "@/lib/format";
import {
  actionLabel, actionTone, auditActor, fieldLabel, formatAuditValue,
  type AuditFieldChange, type AuditHistoryRow, type AuditRefs,
} from "@/lib/auditView";

/**
 * Round 3 · A2 auditTrail: the "History" panel of a record (time, user, action, field diff).
 *
 *   <AuditHistory entity="Party" id={party.id} />
 *
 * It loads GET /api/audit-log/:entity/:id (50 rows per page, newest first; "Load older entries"
 * pages back). The server checks the viewer's access to the record, so the panel can sit on any
 * detail page: a viewer without access sees the server's message instead of rows.
 * AuditChanges and AuditActionChip are reused by the /settings/audit viewer; the text helpers
 * live in @/lib/auditView (server-safe).
 */

export type { AuditFieldChange, AuditHistoryRow, AuditRefs } from "@/lib/auditView";

type HistoryPage = {
  rows: AuditHistoryRow[];
  refs: AuditRefs;
  page: number;
  pages: number;
  total: number;
  canOpenLog?: boolean;
};

export function AuditActionChip({ action }: { action: string }) {
  return (
    <span className={`inline-flex items-center whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 ring-inset ${actionTone(action)}`}>
      {actionLabel(action)}
    </span>
  );
}

function Value({ v, field, refs, tone }: { v: unknown; field: string; refs: AuditRefs; tone: "from" | "to" }) {
  const text = formatAuditValue(v, field, refs);
  if (text === "—") return <span className="italic text-slate-400">blank</span>;
  return (
    <span className={`whitespace-pre-wrap break-words ${tone === "from" ? "text-slate-500 line-through decoration-rose-300" : "font-medium text-slate-800"}`}>
      {text}
    </span>
  );
}

function KeyValues({ entries, refs }: { entries: [string, unknown][]; refs: AuditRefs }) {
  return (
    <dl className="grid grid-cols-1 gap-x-3 gap-y-0.5 text-xs sm:grid-cols-[11rem_1fr]">
      {entries.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="font-medium text-slate-600">{fieldLabel(k)}</dt>
          <dd className="whitespace-pre-wrap break-words text-slate-700">{formatAuditValue(v, k, refs)}</dd>
        </div>
      ))}
    </dl>
  );
}

/** The changes of one audit row: Field / before → after for diffs, else the details as key-value pairs. */
export function AuditChanges({ diff, details, truncated, refs = {} }: {
  diff: Record<string, AuditFieldChange> | null;
  details: unknown;
  truncated?: boolean;
  refs?: AuditRefs;
}) {
  if (diff && Object.keys(diff).length) {
    // details like { changes: {...}, reason: "..." } keep their other members under the diff
    const extra = details && typeof details === "object" && !Array.isArray(details) && !Object.values(details).every((v) => v && typeof v === "object" && "from" in (v as object))
      ? Object.entries(details as Record<string, unknown>).filter(([k]) => k !== "changes" && k !== "diff")
      : [];
    return (
      <div className="space-y-1.5">
        <dl className="divide-y divide-slate-100 rounded-md ring-1 ring-slate-200" data-testid="audit-diff">
          {Object.entries(diff).map(([field, c]) => (
            <div key={field} className="grid grid-cols-1 gap-x-3 gap-y-0.5 px-2.5 py-1.5 text-xs sm:grid-cols-[11rem_1fr]">
              <dt className="font-medium text-slate-600">{fieldLabel(field)}</dt>
              <dd className="flex flex-wrap items-start gap-x-2 gap-y-0.5">
                <Value v={c.from} field={field} refs={refs} tone="from" />
                <ArrowRight className="mt-0.5 h-3 w-3 shrink-0 text-slate-400" aria-label="changed to" />
                <Value v={c.to} field={field} refs={refs} tone="to" />
              </dd>
            </div>
          ))}
        </dl>
        {extra.length > 0 && <KeyValues entries={extra} refs={refs} />}
      </div>
    );
  }
  if (details === null || details === undefined || details === "") {
    return <p className="text-xs italic text-slate-400">No field changes recorded.</p>;
  }
  if (truncated && typeof details === "object") {
    const t = details as { length?: number; preview?: string };
    return (
      <div className="space-y-1">
        <p className="text-[11px] font-medium text-amber-700">
          The details were too long to keep in full ({(t.length ?? 0).toLocaleString("en-IN")} characters); the start is shown.
        </p>
        <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all rounded bg-slate-50 p-2 text-[11px] text-slate-600">{t.preview}</pre>
      </div>
    );
  }
  if (typeof details === "object" && !Array.isArray(details)) {
    return <KeyValues entries={Object.entries(details as Record<string, unknown>)} refs={refs} />;
  }
  return <p className="whitespace-pre-wrap break-words text-xs text-slate-600">{formatAuditValue(details)}</p>;
}

export function AuditHistory({ entity, id, title = "History", defaultOpen = true, className = "" }: {
  /** Audit entity name, e.g. "Party", "Item", "SalesOrder", "Company". */
  entity: string;
  id: number;
  title?: string;
  /** Start expanded (default) or collapsed; a collapsed panel loads on first open. */
  defaultOpen?: boolean;
  className?: string;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const [rows, setRows] = useState<AuditHistoryRow[]>([]);
  const [refs, setRefs] = useState<AuditRefs>({});
  const [page, setPage] = useState(0);
  const [pages, setPages] = useState(1);
  const [total, setTotal] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [canOpenLog, setCanOpenLog] = useState(false);
  const loadedFor = useRef<string>("");
  // Only the latest request may update the panel (a slow answer for the previous record, or an
  // older page, must not overwrite a newer one).
  const requestSeq = useRef(0);

  const load = useCallback(async (nextPage: number, replace: boolean) => {
    const seq = ++requestSeq.current;
    setBusy(true);
    setError("");
    try {
      const res = await fetch(`/api/audit-log/${encodeURIComponent(entity)}/${id}?page=${nextPage}`, { cache: "no-store" });
      const data = (await res.json().catch(() => ({}))) as Partial<HistoryPage> & { error?: string };
      if (seq !== requestSeq.current) return;
      if (!res.ok) throw new Error(data.error || "Could not load the history");
      setRows((prev) => (replace ? data.rows ?? [] : [...prev, ...(data.rows ?? [])]));
      setRefs((prev) => {
        if (replace) return data.refs ?? {};
        const merged: AuditRefs = { ...prev };
        for (const [k, m] of Object.entries(data.refs ?? {})) merged[k] = { ...(merged[k] ?? {}), ...m };
        return merged;
      });
      setPage(data.page ?? nextPage);
      setPages(data.pages ?? 1);
      setTotal(data.total ?? 0);
      setCanOpenLog(data.canOpenLog === true);
    } catch (e) {
      if (seq !== requestSeq.current) return;
      setError(e instanceof Error ? e.message : "Could not load the history");
      // A failed first page (another record, or access withdrawn) must not leave the old rows on screen.
      if (replace) {
        setRows([]);
        setRefs({});
        setTotal(null);
        setPage(0);
        setPages(1);
      }
    } finally {
      if (seq === requestSeq.current) setBusy(false);
    }
  }, [entity, id]);

  useEffect(() => {
    const key = `${entity}/${id}`;
    if (!open || loadedFor.current === key) return;
    loadedFor.current = key;
    void load(1, true);
  }, [open, entity, id, load]);

  return (
    <section className={`rounded-xl bg-white shadow-sm ring-1 ring-slate-200 ${className}`} data-testid="audit-history" aria-label={title}>
      <div className="flex items-center justify-between gap-2 border-b border-slate-100 px-4 py-3">
        <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open}
          className="flex items-center gap-1.5 rounded text-sm font-semibold text-slate-800 focus:outline-none focus:ring-2 focus:ring-indigo-300">
          {open ? <ChevronDown className="h-4 w-4 text-slate-400" /> : <ChevronRight className="h-4 w-4 text-slate-400" />}
          <History className="h-4 w-4 text-indigo-500" />
          {title}
          {total !== null && <span className="rounded-full bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-600">{total}</span>}
        </button>
        {open && (
          <button type="button" onClick={() => void load(1, true)} disabled={busy} title="Refresh"
            className="relative rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600 focus:outline-none focus:ring-2 focus:ring-indigo-300 disabled:opacity-50">
            <RefreshCw className={`h-3.5 w-3.5 ${busy ? "animate-spin" : ""}`} />
            <span className="sr-only">Refresh history</span>
          </button>
        )}
      </div>
      {open && (
        <div className="px-4 py-3">
          {error && <p className="mb-2 rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-700" role="alert">{error}</p>}
          {!error && total === 0 && !busy && <p className="py-3 text-sm text-slate-400">No history recorded for this record yet.</p>}
          {total === null && busy && <p className="py-3 text-sm text-slate-400">Loading history…</p>}
          <ol className="space-y-3">
            {rows.map((r) => (
              <li key={r.id} className="border-l-2 border-slate-200 pl-3" data-testid="audit-history-row">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                  <AuditActionChip action={r.action} />
                  {r.entity !== entity && <span className="text-slate-500">{r.entityLabel}</span>}
                  <span className="font-medium text-slate-700" title={r.user.email ?? undefined}>{auditActor(r)}</span>
                  <time className="text-slate-400" dateTime={r.at}>{fmtDateTime(r.at)}</time>
                  {r.ip && <span className="text-slate-300" title="Client address">{r.ip}</span>}
                </div>
                {(r.diff || (r.details !== null && r.details !== undefined)) && (
                  <div className="mt-1.5">
                    <AuditChanges diff={r.diff} details={r.details} truncated={r.truncated} refs={refs} />
                  </div>
                )}
              </li>
            ))}
          </ol>
          {page < pages && (
            <div className="mt-3">
              <button type="button" onClick={() => void load(page + 1, false)} disabled={busy}
                className="rounded-md px-2.5 py-1 text-xs font-medium text-indigo-700 ring-1 ring-indigo-200 hover:bg-indigo-50 focus:outline-none focus:ring-2 focus:ring-indigo-300 disabled:opacity-50">
                {busy ? "Loading…" : "Load older entries"}
              </button>
            </div>
          )}
          <p className="mt-3 text-[11px] text-slate-400">
            Times are IST.
            {canOpenLog && (
              <> <Link href={`/settings/audit/${encodeURIComponent(entity)}/${id}`} className="text-indigo-600 hover:underline">Open in the audit log</Link></>
            )}
          </p>
        </div>
      )}
    </section>
  );
}
