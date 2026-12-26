"use client";

import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import { ChevronRight, FolderTree, Loader2, Pencil, Plus, Trash2 } from "lucide-react";
import { cn } from "@/components/ui";
import { CATEGORY_LEVEL_LABELS, CATEGORY_MAX_DEPTH, placementProblem } from "@/lib/categoryTree";
import type { CategoryListRow } from "@/server/api/itemMasters";

const inputCls = "w-full rounded-md border-0 bg-white px-2 py-1.5 text-sm ring-1 ring-slate-300 focus:ring-2 focus:ring-indigo-500";

async function send(url: string, method: string, body?: unknown): Promise<string | null> {
  try {
    const res = await fetch(url, {
      method,
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (res.ok) return null;
    const data = await res.json().catch(() => ({}));
    return typeof data.error === "string" && data.error ? data.error : `Request failed (HTTP ${res.status})`;
  } catch {
    return "Could not reach the server — check your connection and try again";
  }
}

/** Parents a category may move under (or a new one be added under): active, and the result fits the depth limit. */
function parentChoices(rows: CategoryListRow[], id: number | null) {
  return rows.filter((r) => r.selectable && placementProblem(rows, id, r.id) === null);
}

function EditRow({ row, rows, onDone, onCancel }: {
  row: CategoryListRow; rows: CategoryListRow[]; onDone: (msg: string, error?: boolean) => void; onCancel: () => void;
}) {
  const [name, setName] = useState(row.name);
  const [parentId, setParentId] = useState(row.parentId ? String(row.parentId) : "");
  const [busy, setBusy] = useState(false);
  const choices = useMemo(() => parentChoices(rows, row.id), [rows, row.id]);
  const current = rows.find((r) => r.id === row.parentId);

  async function save() {
    setBusy(true);
    const err = await send(`/api/item-categories/${row.id}`, "PUT", { name, parentId: parentId ? Number(parentId) : null });
    setBusy(false);
    onDone(err ?? `${name.trim()} saved`, Boolean(err));
  }

  return (
    <div className="flex flex-wrap items-end gap-2 rounded-md bg-indigo-50/50 p-2 ring-1 ring-indigo-100">
      <div className="min-w-[180px] flex-1">
        <label htmlFor={`cat-name-${row.id}`} className="mb-1 block text-[11px] font-medium text-slate-600">Name</label>
        <input id={`cat-name-${row.id}`} value={name} onChange={(e) => setName(e.target.value)} maxLength={80} className={inputCls} />
      </div>
      <div className="min-w-[200px] flex-1">
        <label htmlFor={`cat-parent-${row.id}`} className="mb-1 block text-[11px] font-medium text-slate-600">Under</label>
        <select id={`cat-parent-${row.id}`} value={parentId} onChange={(e) => setParentId(e.target.value)} className={inputCls}>
          <option value="">— Top level (group) —</option>
          {current && !choices.some((c) => c.id === current.id) && <option value={current.id}>{current.path}</option>}
          {choices.map((c) => <option key={c.id} value={c.id}>{c.path}</option>)}
        </select>
      </div>
      <button type="button" disabled={busy} onClick={() => void save()} className="inline-flex items-center gap-1 rounded-md bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700 disabled:opacity-50">
        {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}Save
      </button>
      <button type="button" disabled={busy} onClick={onCancel} className="rounded-md bg-white px-3 py-1.5 text-xs font-medium text-slate-600 ring-1 ring-slate-200 hover:bg-slate-50">Cancel</button>
    </div>
  );
}

export function CategoryTreeEditor({ rows, canEdit }: { rows: CategoryListRow[]; canEdit: boolean }) {
  const router = useRouter();
  const [name, setName] = useState("");
  const [parentId, setParentId] = useState("");
  const [busy, setBusy] = useState<number | "add" | null>(null);
  const [editing, setEditing] = useState<number | null>(null);
  const [msg, setMsg] = useState<{ text: string; error: boolean } | null>(null);
  const addChoices = useMemo(() => parentChoices(rows, null), [rows]);

  function done(text: string, error = false) {
    setMsg({ text, error });
    if (!error) {
      setEditing(null);
      router.refresh();
    }
  }

  async function add(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim()) { setMsg({ text: "Enter the category name", error: true }); return; }
    setBusy("add");
    const err = await send("/api/item-categories", "POST", { name, parentId: parentId ? Number(parentId) : null });
    setBusy(null);
    if (!err) setName("");
    done(err ?? `${name.trim()} added`, Boolean(err));
  }

  async function run(row: CategoryListRow, method: string, body: unknown, text: string) {
    setBusy(row.id);
    const err = await send(`/api/item-categories/${row.id}`, method, body);
    setBusy(null);
    done(err ?? text, Boolean(err));
  }

  return (
    <div>
      {msg && <div role={msg.error ? "alert" : "status"} className={cn("mb-3 rounded-md px-3 py-2 text-sm ring-1", msg.error ? "bg-rose-50 text-rose-700 ring-rose-200" : "bg-emerald-50 text-emerald-800 ring-emerald-200")}>{msg.text}</div>}
      {canEdit && (
        <form onSubmit={(e) => void add(e)} className="mb-4 flex flex-wrap items-end gap-2">
          <div className="min-w-[200px] flex-1">
            <label htmlFor="cat-new-name" className="mb-1 block text-xs font-medium text-slate-600">New category</label>
            <input id="cat-new-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={80} placeholder="e.g. Round bars" className={inputCls} />
          </div>
          <div className="min-w-[220px] flex-1">
            <label htmlFor="cat-new-parent" className="mb-1 block text-xs font-medium text-slate-600">Under</label>
            <select id="cat-new-parent" value={parentId} onChange={(e) => setParentId(e.target.value)} className={inputCls}>
              <option value="">— Top level (group) —</option>
              {addChoices.map((c) => <option key={c.id} value={c.id}>{c.path}</option>)}
            </select>
          </div>
          <button type="submit" disabled={busy !== null} className="inline-flex items-center gap-1.5 rounded-md bg-indigo-600 px-3 py-2 text-sm font-medium text-white hover:bg-indigo-700 disabled:opacity-50">
            {busy === "add" ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Plus className="h-4 w-4" aria-hidden="true" />}Add category
          </button>
        </form>
      )}

      {rows.length === 0 ? (
        <p className="py-6 text-center text-sm text-slate-400">No categories yet — start with a group such as “Raw material”.</p>
      ) : (
        <ul className="divide-y divide-slate-100 rounded-lg ring-1 ring-slate-200" aria-label="Category tree">
          {rows.map((r) => {
            const used = r.items + r.children + r.qualityTemplates;
            return (
              <li key={r.id} className={cn("px-3 py-2", !r.selectable && "bg-slate-50/70")}>
                {editing === r.id ? (
                  <EditRow row={r} rows={rows} onDone={done} onCancel={() => setEditing(null)} />
                ) : (
                  <div className="flex flex-wrap items-center gap-2" style={{ paddingLeft: `${(r.depth - 1) * 1.5}rem` }}>
                    {r.depth > 1 ? <ChevronRight className="h-3.5 w-3.5 text-slate-300" aria-hidden="true" /> : <FolderTree className="h-4 w-4 text-indigo-400" aria-hidden="true" />}
                    <span className={cn("text-sm", r.depth === 1 ? "font-semibold text-slate-900" : "text-slate-800", !r.isActive && "text-slate-400 line-through")}>{r.name}</span>
                    <span className="rounded-full bg-slate-100 px-1.5 text-[10px] font-medium text-slate-500">{CATEGORY_LEVEL_LABELS[Math.min(r.depth, CATEGORY_MAX_DEPTH) - 1]}</span>
                    <span className="text-[11px] text-slate-400">{r.items} item{r.items === 1 ? "" : "s"}{r.qualityTemplates ? ` · ${r.qualityTemplates} QC template${r.qualityTemplates === 1 ? "" : "s"}` : ""}</span>
                    {!r.isActive && <span className="rounded-full bg-slate-200 px-1.5 text-[10px] font-semibold text-slate-600">inactive</span>}
                    {r.isActive && !r.selectable && <span className="rounded-full bg-amber-50 px-1.5 text-[10px] font-semibold text-amber-700 ring-1 ring-amber-200">group inactive</span>}
                    {canEdit && (
                      <div className="ml-auto flex items-center gap-1.5">
                        {busy === r.id && <Loader2 className="h-4 w-4 animate-spin text-slate-400" aria-hidden="true" />}
                        <button type="button" aria-label={`Edit ${r.name}`} onClick={() => setEditing(r.id)} disabled={busy !== null}
                          className="rounded p-1 text-slate-400 hover:text-indigo-600 disabled:opacity-30"><Pencil className="h-3.5 w-3.5" aria-hidden="true" /></button>
                        <button type="button" disabled={busy !== null} onClick={() => void run(r, "PUT", { isActive: !r.isActive }, `${r.name} ${r.isActive ? "deactivated" : "reactivated"}`)}
                          className="rounded bg-white px-2 py-0.5 text-[11px] font-medium text-slate-700 ring-1 ring-slate-200 hover:bg-slate-50 disabled:opacity-40">
                          {r.isActive ? "Deactivate" : "Activate"}
                        </button>
                        <button type="button" disabled={busy !== null || used > 0} title={used > 0 ? "In use — deactivate it instead" : `Delete ${r.name}`} aria-label={`Delete ${r.name}`}
                          onClick={() => { if (window.confirm(`Delete category ${r.name}?`)) void run(r, "DELETE", undefined, `${r.name} deleted`); }}
                          className="rounded p-1 text-slate-400 hover:text-rose-600 disabled:opacity-30"><Trash2 className="h-3.5 w-3.5" aria-hidden="true" /></button>
                      </div>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
