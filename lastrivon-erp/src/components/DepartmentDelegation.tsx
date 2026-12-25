"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { GitBranch, FileText } from "lucide-react";
import { Badge } from "./ui";
import { AssignDrawingDialog } from "./pdf/AssignDrawingDialog";
import { formatPageRanges, pageChip, pagesFromJson } from "./pdf/pageRanges";

export type DelegationParent = {
  id: number;
  status: string;
  pageNumbers: string | null;
  attachment: { id: number; filename: string; refId: number; pageCount?: number | null } | null;
  from?: string | null;
  dueDate?: string | Date | null;
  /** Pages already handed to operators from this assignment (null = the whole source). */
  delegatedPages?: number[] | null;
  /** Non-cancelled operator tasks under this assignment. */
  children?: number;
};
export type DepartmentMember = { id: number; name: string; role: string };

/**
 * Department Head inbox: every incoming Project Engineer assignment with what is
 * still undelegated, and a "Delegate pages" action that opens the visual page
 * picker restricted to that assignment's pages.
 */
export function DepartmentDelegation({ parents }: { parents: DelegationParent[]; members?: DepartmentMember[] }) {
  const router = useRouter();
  const [open, setOpen] = useState<DelegationParent | null>(null);
  const rows = parents.filter((row) => row.attachment && row.status !== "CANCELLED");

  return (
    <div className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
      <div className="flex items-center gap-2 border-b border-slate-100 px-4 py-3">
        <GitBranch className="h-4 w-4 text-indigo-500" />
        <span className="text-sm font-semibold text-slate-800">Incoming work — delegate pages to operators</span>
        <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-medium text-slate-500">{rows.length}</span>
      </div>
      {rows.length === 0 ? (
        <p className="px-4 py-6 text-sm text-slate-400">No drawings have been handed to your department yet.</p>
      ) : (
        <ul className="divide-y divide-slate-50">
          {rows.map((row) => {
            const source = pagesFromJson(row.pageNumbers);
            const scope = source ?? (row.attachment?.pageCount ? Array.from({ length: row.attachment.pageCount }, (_, i) => i + 1) : null);
            const delegated = row.delegatedPages === null ? scope : row.delegatedPages ?? [];
            const remaining = scope ? scope.filter((page) => !(delegated ?? []).includes(page)) : null;
            const closed = ["SUBMITTED", "COMPLETED"].includes(row.status);
            return (
              <li key={row.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
                <FileText className="h-4 w-4 shrink-0 text-rose-500" />
                <div className="min-w-52 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <Link href={`/jobcards/${row.attachment!.refId}`} className="text-sm font-medium text-indigo-700 hover:underline">{row.attachment!.filename}</Link>
                    <span className="rounded bg-indigo-50 px-1.5 py-0.5 text-[10px] font-semibold text-indigo-700">{pageChip(source)}</span>
                    <Badge status={row.status} />
                  </div>
                  <div className="mt-0.5 text-[11px] text-slate-500">
                    {row.from ? `From ${row.from}` : ""}{row.children ? ` · ${row.children} operator task(s)` : " · not delegated yet"}
                    {remaining && remaining.length > 0 && !closed ? ` · still to delegate: p. ${formatPageRanges(remaining)}` : ""}
                    {remaining && remaining.length === 0 ? " · every page delegated" : ""}
                  </div>
                </div>
                {!closed && (
                  <button type="button" onClick={() => setOpen(row)}
                    className="rounded-md bg-indigo-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-indigo-500">
                    Delegate pages
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {open && open.attachment && (
        <AssignDrawingDialog attachmentId={open.attachment.id} filename={open.attachment.filename} initialSourceId={open.id}
          onClose={() => setOpen(null)} onDone={() => { setOpen(null); router.refresh(); }} />
      )}
    </div>
  );
}
