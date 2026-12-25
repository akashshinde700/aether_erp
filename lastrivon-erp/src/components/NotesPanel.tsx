"use client";

import { fmtDateTime } from "@/lib/format";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "./ui";
import { Layers, MessageSquare, RotateCcw, Wrench } from "lucide-react";

export type NoteT = {
  id: number;
  kind: string;
  body: string;
  createdAt: string | Date;
  author: { id: number; name: string } | null;
};

/** Jobcard comment / work-update thread (UTech JobcardNote). */
export function NotesPanel({ jobcardId, notes }: { jobcardId: number; notes: NoteT[] }) {
  const router = useRouter();
  const [body, setBody] = useState("");
  const [kind, setKind] = useState("COMMENT");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function add() {
    if (!body.trim()) return;
    setBusy(true); setError("");
    try {
      const res = await fetch(`/api/jobcards/${jobcardId}/notes`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind, body }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not add note");
      setBody("");
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Request failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
      <div className="border-b border-slate-100 px-4 py-3 text-sm font-semibold text-slate-800">Notes &amp; work updates</div>
      <div className="divide-y divide-slate-50">
        {notes.length === 0 && <p className="px-4 py-5 text-sm text-slate-400">No notes yet.</p>}
        {notes.map((n) => (
          <div key={n.id} className="px-4 py-2.5">
            <div className="flex items-center gap-2 text-xs text-slate-400">
              {n.kind === "WORK_UPDATE" ? <Wrench className="h-3 w-3 text-indigo-400" />
                : n.kind === "REVERT" ? <RotateCcw className="h-3 w-3 text-rose-500" />
                : n.kind === "BOM" ? <Layers className="h-3 w-3 text-indigo-500" />
                : <MessageSquare className="h-3 w-3 text-slate-400" />}
              <span className="font-medium text-slate-600">{n.author?.name ?? "system"}</span>
              <span>· {fmtDateTime(n.createdAt)}</span>
              {n.kind === "WORK_UPDATE" && <span className="rounded bg-indigo-50 px-1.5 py-0.5 text-[10px] font-medium text-indigo-600">work update</span>}
              {n.kind === "REVERT" && <span className="rounded bg-rose-50 px-1.5 py-0.5 text-[10px] font-medium text-rose-700">reverted</span>}
              {n.kind === "BOM" && <span className="rounded bg-indigo-50 px-1.5 py-0.5 text-[10px] font-medium text-indigo-700">BOM</span>}
            </div>
            <p className="mt-1 text-sm text-slate-700">{n.body}</p>
          </div>
        ))}
      </div>
      <div className="flex items-end gap-2 border-t border-slate-100 p-4">
        <div className="flex-1">
          <textarea rows={2} value={body} disabled={busy} placeholder="Add a note or work update…"
            onChange={(e) => setBody(e.target.value)}
            className="w-full rounded-md border-0 text-sm ring-1 ring-slate-200 px-3 py-2 focus:ring-2 focus:ring-indigo-300" />
          {error && <p className="mt-1 text-xs text-rose-600">{error}</p>}
        </div>
        <div className="flex flex-col gap-2">
          <select value={kind} onChange={(e) => setKind(e.target.value)} disabled={busy}
            className="rounded-md border-0 text-xs ring-1 ring-slate-200 px-2 py-1.5">
            <option value="COMMENT">Comment</option>
            <option value="WORK_UPDATE">Work update</option>
          </select>
          <Button onClick={add} disabled={busy || !body.trim()}>{busy ? "…" : "Post"}</Button>
        </div>
      </div>
    </div>
  );
}
