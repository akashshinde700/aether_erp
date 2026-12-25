"use client";

import { useState } from "react";
import Link from "next/link";
import { FileJson } from "lucide-react";
import { Button } from "@/components/ui";
import { fmtMoney } from "@/lib/format";
import { downloadFile } from "./download";

export type BulkDraft = { id: number; number: string; docLabel: string; toName: string; value: number; errors: number; firstError: string };

/** Pick ready drafts and download one bulk-generation JSON for the portal. */
export function EwbBulkExport({ drafts, note }: { drafts: BulkDraft[]; note: string }) {
  const ready = drafts.filter((d) => d.errors === 0);
  const [picked, setPicked] = useState<Set<number>>(() => new Set(ready.map((d) => d.id)));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  function toggle(id: number) {
    setPicked((s) => {
      const next = new Set(s);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }

  async function exportPicked() {
    setBusy(true);
    setError("");
    try {
      await downloadFile(`/api/eway-bills/export?ids=${[...picked].join(",")}`, "ewaybills.json");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Export failed");
    } finally {
      setBusy(false);
    }
  }

  if (!drafts.length) return <p className="px-1 py-4 text-sm text-slate-400">No drafts waiting for the portal.</p>;
  return (
    <div>
      <ul className="divide-y divide-slate-100">
        {drafts.map((d) => (
          <li key={d.id} className="flex items-start gap-3 py-2">
            <input
              type="checkbox" className="mt-1" checked={picked.has(d.id)} disabled={d.errors > 0} onChange={() => toggle(d.id)}
              aria-label={`Include ${d.number} in the export`}
            />
            <div className="min-w-0 flex-1">
              <Link href={`/eway-bills/${d.id}`} className="text-sm font-semibold text-indigo-700 hover:underline">{d.number}</Link>
              <span className="ml-2 text-xs text-slate-500">{d.docLabel} · {d.toName}</span>
              {d.errors > 0 && <p className="truncate text-xs text-rose-600">{d.errors} to fix: {d.firstError}</p>}
            </div>
            <span className="text-sm tabular-nums text-slate-700">{fmtMoney(d.value)}</span>
          </li>
        ))}
      </ul>
      {error && <p role="alert" className="mt-2 rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-700 ring-1 ring-rose-200">{error}</p>}
      <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
        <p className="max-w-md text-[11px] text-slate-500">{note}</p>
        <Button onClick={exportPicked} disabled={busy || picked.size === 0}>
          <FileJson className="h-4 w-4" aria-hidden="true" /> {busy ? "Preparing…" : `Download JSON (${picked.size})`}
        </Button>
      </div>
    </div>
  );
}
