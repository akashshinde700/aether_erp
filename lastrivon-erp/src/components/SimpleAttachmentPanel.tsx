"use client";

import { fmtDate } from "@/lib/format";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { Paperclip, Eye, Download, Trash2, FileText } from "lucide-react";

export type SimpleAtt = {
  id: number;
  filename: string;
  category: string;
  size: number;
  createdAt: string | Date;
};

function fmtSize(n: number) {
  if (n > 1048576) return `${(n / 1048576).toFixed(1)} MB`;
  if (n > 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

/**
 * Lightweight attachment gallery for non-jobcard documents (vendor bill
 * copies, customer payment proofs, jobwork calculation sheets): upload →
 * POST /api/attachments/:refType/:refId, then refresh. No assignment flow.
 */
export function SimpleAttachmentPanel({
  refType, refId, attachments, canUpload = true, heading = "Attachments",
  uploadLabel = "Upload file", emptyText = "No files uploaded yet.",
}: {
  refType: string; refId: number; attachments: SimpleAtt[];
  canUpload?: boolean; heading?: string; uploadLabel?: string; emptyText?: string;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [viewing, setViewing] = useState<SimpleAtt | null>(null);

  async function upload(files: FileList | null) {
    if (!files || !files.length) return;
    setBusy(true); setError("");
    try {
      const fd = new FormData();
      fd.set("category", "GENERAL");
      for (const f of Array.from(files)) fd.append("files", f);
      const res = await fetch(`/api/attachments/${refType}/${refId}`, { method: "POST", body: fd });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Upload failed");
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Request failed");
    } finally {
      setBusy(false);
    }
  }

  async function remove(a: SimpleAtt) {
    if (!window.confirm(`Delete "${a.filename}"?`)) return;
    setBusy(true); setError("");
    try {
      const res = await fetch(`/api/attachments/file/${a.id}`, { method: "DELETE" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Delete failed");
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Request failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
      {error && <p className="m-3 rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-700 ring-1 ring-rose-200">{error}</p>}
      <div className="flex items-center gap-2 border-b border-slate-100 px-4 py-3">
        <Paperclip className="h-4 w-4 text-indigo-500" />
        <span className="text-sm font-semibold text-slate-800">{heading}</span>
        <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-medium text-slate-500">{attachments.length}</span>
        <div className="ml-auto">
          {canUpload && (
            <label className={`inline-flex cursor-pointer items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium ${busy ? "opacity-50" : "bg-indigo-600 text-white hover:bg-indigo-500"}`}>
              <Paperclip className="h-3.5 w-3.5" /> {uploadLabel}
              <input type="file" multiple accept="application/pdf,image/png,image/jpeg,image/webp" className="hidden"
                disabled={busy}
                onChange={(e) => { upload(e.target.files); e.currentTarget.value = ""; }} />
            </label>
          )}
        </div>
      </div>
      {attachments.length === 0 ? (
        <p className="px-4 py-4 text-xs text-slate-400">{emptyText}</p>
      ) : (
        <div className="grid gap-2 p-3 sm:grid-cols-2">
          {attachments.map((a) => (
            <div key={a.id} className="rounded-lg border border-slate-100 bg-slate-50/60 p-3">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5 truncate text-sm font-medium text-slate-800">
                    <FileText className="h-3.5 w-3.5 shrink-0 text-rose-500" />
                    {a.filename}
                  </div>
                  <div className="mt-0.5 text-[11px] text-slate-400">{fmtSize(a.size)} · {fmtDate(a.createdAt)}</div>
                </div>
              </div>
              <div className="mt-2 flex flex-wrap gap-1.5">
                <button className="inline-flex items-center gap-1 rounded-md bg-white px-2 py-1 text-[11px] font-medium text-slate-700 ring-1 ring-slate-200 hover:bg-slate-100"
                  onClick={() => setViewing(a)}>
                  <Eye className="h-3 w-3" /> View
                </button>
                <a className="inline-flex items-center gap-1 rounded-md bg-white px-2 py-1 text-[11px] font-medium text-slate-700 ring-1 ring-slate-200 hover:bg-slate-100"
                  href={`/api/attachments/file/${a.id}?dl=1`} download>
                  <Download className="h-3 w-3" /> Download
                </a>
                {canUpload && (
                  <button className="inline-flex items-center gap-1 rounded-md bg-white px-2 py-1 text-[11px] font-medium text-rose-600 ring-1 ring-rose-100 hover:bg-rose-50"
                    onClick={() => remove(a)}>
                    <Trash2 className="h-3 w-3" /> Delete
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {viewing && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 p-4"
          onClick={(e) => e.target === e.currentTarget && setViewing(null)}>
          <div className="flex h-full max-h-[90vh] w-full max-w-4xl flex-col rounded-xl bg-white shadow-2xl">
            <div className="flex items-center justify-between border-b border-slate-100 px-4 py-3">
              <div className="truncate text-sm font-semibold text-slate-800">{viewing.filename}</div>
              <div className="flex items-center gap-2">
                <a className="text-xs font-medium text-indigo-600 hover:underline" href={`/api/attachments/file/${viewing.id}?dl=1`} download>Download</a>
                <button className="rounded-md p-1 text-slate-400 hover:bg-slate-100" onClick={() => setViewing(null)}>✕</button>
              </div>
            </div>
            <iframe className="flex-1 rounded-b-xl" src={`/api/attachments/file/${viewing.id}`} title={viewing.filename} />
          </div>
        </div>
      )}
    </div>
  );
}
