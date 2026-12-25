"use client";

import { useEffect, useMemo, useState } from "react";
import { CheckCircle2, Loader2, Plus, Trash2, XCircle, Info } from "lucide-react";
import { Button } from "../ui";
import { PdfPagePicker, type PageLock } from "./PdfPagePicker";
import { allPages, formatPageRanges, pageChip, parsePageSpec } from "./pageRanges";

type Hold = {
  assignmentId: number;
  departmentId: number | null;
  pages: number[] | null;
  holder: string;
  holderRole: string;
  status: string;
  parentAssignmentId: number | null;
};
type Source = { id: number; pages: number[] | null; status: string; from: string; departmentId: number | null; chain: number[] };
type EligibleUser = { id: number; name: string; role: string; departmentId: number | null; isHead: boolean };
type Department = { id: number; name: string; code: string; headUserId: number | null };
type Context = {
  attachment: { id: number; filename: string; mimeType: string; pageCount: number | null; jobcardId: number };
  viewerPages: number[] | null;
  mode: "assign" | "delegate" | "none";
  reason: string;
  sources: Source[];
  users: EligibleUser[];
  departments: Department[];
  holds: Hold[];
};

type Row = {
  key: number;
  assigneeId: string;
  priority: string;
  dueDate: string;
  instructions: string;
  result?: { ok: boolean; message: string };
};

type PageMode = "all" | "single" | "selected";

const PRIORITIES = [
  { value: "LOW", label: "Low" },
  { value: "MEDIUM", label: "Medium" },
  { value: "HIGH", label: "High" },
  { value: "URGENT", label: "Urgent" },
];

const ROLE_LABEL: Record<string, string> = {
  DEPARTMENT_HEAD: "department head",
  OPERATOR: "operator",
  STAFF: "staff",
  PROJECT_ENGINEER: "project engineer",
};

const inputCls = "w-full rounded-md border-0 px-3 py-2 text-sm ring-1 ring-slate-200 focus:ring-2 focus:ring-indigo-400";
const asciiRanges = (pages: number[]) => formatPageRanges(pages).replace(/–/g, "-");

let rowSeq = 1;

/**
 * Assign a drawing (all pages, one page or selected pages) to one or more
 * departments in one go, or — for a Department Head — delegate pages of an
 * incoming assignment to an operator. One POST /api/assignments per row; each
 * row reports its own success or error so a partial failure can be retried.
 */
export function AssignDrawingDialog({ attachmentId, filename, initialSourceId, onClose, onDone }: {
  attachmentId: number;
  filename: string;
  initialSourceId?: number | null;
  onClose: () => void;
  onDone: () => void;
}) {
  const [ctx, setCtx] = useState<Context | null>(null);
  const [loadError, setLoadError] = useState("");
  const [rows, setRows] = useState<Row[]>([]);
  const [sourceId, setSourceId] = useState("");
  const [pageMode, setPageMode] = useState<PageMode>("all");
  const [selection, setSelection] = useState<number[]>([]);
  const [pagesText, setPagesText] = useState("");
  const [docPages, setDocPages] = useState<number[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;
    fetch(`/api/assignments/context?attachmentId=${attachmentId}`, { cache: "no-store" })
      .then(async (res) => {
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error((data as { error?: string }).error || "Could not load the drawing");
        return data as Context;
      })
      .then((data) => {
        if (cancelled) return;
        setCtx(data);
        const source = data.sources.find((s) => s.id === initialSourceId) ?? (data.sources.length === 1 ? data.sources[0] : undefined);
        if (source) {
          setSourceId(String(source.id));
          if (source.pages) {
            setPageMode("selected");
            setSelection(source.pages);
            setPagesText(asciiRanges(source.pages));
          }
        }
        setRows([{ key: rowSeq++, assigneeId: "", priority: "MEDIUM", dueDate: "", instructions: "" }]);
      })
      .catch((cause: unknown) => {
        if (!cancelled) setLoadError(cause instanceof Error ? cause.message : "Could not load the drawing");
      });
    return () => {
      cancelled = true;
    };
  }, [attachmentId, initialSourceId]);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape" && !busy) onClose();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);

  const delegating = ctx?.mode === "delegate";
  const source = ctx?.sources.find((s) => String(s.id) === sourceId) ?? null;
  const usersById = useMemo(() => new Map((ctx?.users ?? []).map((u) => [u.id, u])), [ctx]);
  const deptById = useMemo(() => new Map((ctx?.departments ?? []).map((d) => [d.id, d])), [ctx]);
  const knownPages = docPages ?? ctx?.viewerPages ?? (ctx?.attachment.pageCount ? allPages(ctx.attachment.pageCount) : null);
  const allowedPages = delegating ? source?.pages ?? null : null;

  /** Department a row's assignment lands in (the assignee's department). */
  function rowDepartment(row: Row): number | null {
    const user = usersById.get(Number(row.assigneeId));
    if (user) return user.departmentId;
    return delegating ? source?.departmentId ?? null : null;
  }

  /** Pages the server will refuse for this row (same overlap rule as createAssignment). */
  function locksFor(row: Row): { pages: Set<number>; whole: Hold | null; holds: Hold[] } {
    const user = usersById.get(Number(row.assigneeId));
    const departmentId = rowDepartment(row);
    const relevant = (ctx?.holds ?? []).filter((hold) => {
      if (hold.departmentId !== departmentId) return false;
      if (delegating) return hold.holderRole !== "DEPARTMENT_HEAD" && !(source?.chain ?? []).includes(hold.assignmentId);
      if (user?.role === "DEPARTMENT_HEAD") return hold.parentAssignmentId === null;
      return true;
    });
    const pages = new Set<number>();
    let whole: Hold | null = null;
    for (const hold of relevant) {
      if (!hold.pages) whole = whole ?? hold;
      else hold.pages.forEach((page) => pages.add(page));
    }
    return { pages, whole, holds: relevant };
  }

  const targets = rows.filter((row) => row.assigneeId && !row.result?.ok);

  // Thumbnail locks: holders for the chosen targets (or everyone, before a target is chosen).
  const { lockMap, blocked } = useMemo(() => {
    const map = new Map<number, PageLock[]>();
    const universe = knownPages ?? [];
    const add = (page: number, label: string) => {
      const list = map.get(page) ?? [];
      if (!list.some((lock) => lock.label === label)) list.push({ label });
      map.set(page, list);
    };
    const scopes = targets.length ? targets.map((row) => locksFor(row)) : [];
    const holdsToShow = targets.length ? scopes.flatMap((scope) => scope.holds) : (ctx?.holds ?? []);
    for (const hold of holdsToShow) {
      const dept = hold.departmentId ? deptById.get(hold.departmentId)?.name : null;
      const label = delegating || !dept ? hold.holder : `${dept} · ${hold.holder}`;
      for (const page of hold.pages ?? universe) add(page, label);
    }
    const blockedPages = new Set<number>();
    if (scopes.length) {
      for (const page of universe) {
        if (scopes.every((scope) => scope.whole || scope.pages.has(page))) blockedPages.add(page);
      }
    }
    return { lockMap: map, blocked: blockedPages };
    // locksFor depends on ctx/source/users, all covered here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ctx, rows, source, knownPages, deptById, delegating]);

  const freePages = (knownPages ?? []).filter((page) => !blocked.has(page) && (!allowedPages || allowedPages.includes(page)));
  const anyLocked = (knownPages ?? []).some((page) => blocked.has(page)) || targets.some((row) => locksFor(row).pages.size > 0 || locksFor(row).whole);
  const canWhole = !delegating || !source?.pages;

  function setRow(key: number, patch: Partial<Row>) {
    setRows((current) => current.map((row) => (row.key === key ? { ...row, ...patch, result: patch.result ?? (patch.assigneeId !== undefined ? undefined : row.result) } : row)));
  }

  function chooseMode(next: PageMode) {
    setPageMode(next);
    setError("");
    if (next === "single" && selection.length > 1) {
      setSelection(selection.slice(0, 1));
      setPagesText(asciiRanges(selection.slice(0, 1)));
    }
  }

  function onPickerChange(pages: number[], mode: "single" | "selected") {
    setPageMode(mode);
    setSelection(pages);
    setPagesText(asciiRanges(pages));
    setError("");
  }

  function onPagesTyped(text: string) {
    setPagesText(text);
    if (!text.trim()) {
      setSelection([]);
      return;
    }
    try {
      const parsed = parsePageSpec(text, knownPages ? Math.max(...knownPages) : null);
      setSelection(pageMode === "single" ? parsed.slice(0, 1) : parsed);
      setError("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Invalid page list");
    }
  }

  function selectRemaining() {
    setPageMode("selected");
    setSelection(freePages);
    setPagesText(asciiRanges(freePages));
  }

  /** The exact pageNumbers this row will send, or an error to show on the row. */
  function pagesForRow(row: Row): { pages: number[] | null; error?: string } {
    const locks = locksFor(row);
    if (pageMode === "all") {
      const base = allowedPages ?? null;
      if (!locks.whole && !locks.pages.size) return { pages: base };
      if (locks.whole) return { pages: null, error: `${locks.whole.holder} already holds the whole PDF for this department` };
      const universe = base ?? knownPages;
      if (!universe) return { pages: null, error: "Page count unknown — choose the pages to assign" };
      const remaining = universe.filter((page) => !locks.pages.has(page));
      return remaining.length ? { pages: remaining } : { pages: null, error: "This department already holds every page" };
    }
    let pages: number[];
    try {
      pages = selection.length ? selection : parsePageSpec(pagesText, knownPages ? Math.max(...knownPages) : null);
    } catch (cause) {
      return { pages: null, error: cause instanceof Error ? cause.message : "Invalid page list" };
    }
    if (!pages.length) return { pages: null, error: "Select at least one page" };
    if (pageMode === "single" && pages.length !== 1) return { pages: null, error: "Single page mode: choose exactly one page" };
    if (allowedPages) {
      const outside = pages.filter((page) => !allowedPages.includes(page));
      if (outside.length) return { pages: null, error: `Pages ${formatPageRanges(outside)} are not in your assignment (${pageChip(allowedPages)})` };
    }
    if (locks.whole) return { pages: null, error: `${locks.whole.holder} already holds the whole PDF for this department` };
    const free = pages.filter((page) => !locks.pages.has(page));
    if (!free.length) return { pages: null, error: "Every selected page is already held in this department" };
    return { pages: free };
  }

  function rowPreview(row: Row): string {
    const plan = pagesForRow(row);
    if (plan.error) return plan.error;
    const skipped = pageMode !== "all" ? selection.filter((page) => locksFor(row).pages.has(page)) : [];
    return `Will receive: ${pageChip(plan.pages)}${skipped.length ? ` (skips ${formatPageRanges(skipped)}, already held)` : ""}`;
  }

  async function submit() {
    if (!ctx) return;
    setBusy(true);
    setError("");
    let failures = 0;
    const pending = rows.filter((row) => !row.result?.ok);
    if (!pending.length || pending.every((row) => !row.assigneeId)) {
      setError(delegating ? "Choose the operator to delegate to" : "Choose who gets this drawing");
      setBusy(false);
      return;
    }
    if (delegating && !source) {
      setError("Choose the incoming assignment you are delegating from");
      setBusy(false);
      return;
    }
    for (const row of pending) {
      if (!row.assigneeId) continue;
      const plan = pagesForRow(row);
      if (plan.error) {
        failures++;
        setRow(row.key, { result: { ok: false, message: plan.error } });
        continue;
      }
      try {
        const res = await fetch("/api/assignments", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            attachmentId: ctx.attachment.id,
            assignedToId: Number(row.assigneeId),
            departmentId: rowDepartment(row),
            parentAssignmentId: delegating ? source?.id ?? null : null,
            pageNumbers: plan.pages,
            priority: row.priority,
            dueDate: row.dueDate || null,
            instructions: row.instructions,
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error((data as { error?: string }).error || "Assignment failed");
        setRow(row.key, { result: { ok: true, message: `Assigned ${pageChip(plan.pages)} (#${(data as { id?: number }).id ?? ""})` } });
      } catch (cause) {
        failures++;
        setRow(row.key, { result: { ok: false, message: cause instanceof Error ? cause.message : "Request failed" } });
      }
    }
    setBusy(false);
    if (!failures) onDone();
    else setError(failures === pending.length ? "Nothing was assigned — fix the rows marked in red." : "Some rows were assigned; fix the rows marked in red and press Assign again.");
  }

  // Departments with someone eligible, for the quick "add department" checkboxes.
  const departmentChoices = (ctx?.departments ?? []).filter((dept) => (ctx?.users ?? []).some((user) => user.departmentId === dept.id));
  const rowDepartments = new Set(rows.map((row) => rowDepartment(row)).filter((id): id is number => id !== null));

  function toggleDepartment(dept: Department, checked: boolean) {
    if (!ctx) return;
    if (checked) {
      const pick = ctx.users.find((user) => user.departmentId === dept.id && (user.id === dept.headUserId || user.isHead))
        ?? ctx.users.find((user) => user.departmentId === dept.id);
      if (!pick) return;
      setRows((current) => {
        const empty = current.find((row) => !row.assigneeId);
        if (empty) return current.map((row) => (row.key === empty.key ? { ...row, assigneeId: String(pick.id), result: undefined } : row));
        const template = current[0];
        return [...current, { key: rowSeq++, assigneeId: String(pick.id), priority: template?.priority ?? "MEDIUM", dueDate: template?.dueDate ?? "", instructions: template?.instructions ?? "" }];
      });
    } else {
      setRows((current) => {
        const remaining = current.filter((row) => rowDepartment(row) !== dept.id);
        return remaining.length ? remaining : [{ key: rowSeq++, assigneeId: "", priority: "MEDIUM", dueDate: "", instructions: "" }];
      });
    }
  }

  function userOptions() {
    const users = ctx?.users ?? [];
    const groups = new Map<string, EligibleUser[]>();
    for (const user of users) {
      const name = user.departmentId ? deptById.get(user.departmentId)?.name ?? "Other department" : "No department";
      groups.set(name, [...(groups.get(name) ?? []), user]);
    }
    return [...groups.entries()].map(([name, list]) => (
      <optgroup key={name} label={name}>
        {list.map((user) => (
          <option key={user.id} value={user.id}>
            {user.name} · {ROLE_LABEL[user.role] ?? user.role.toLowerCase()}{user.departmentId ? ` (${deptById.get(user.departmentId)?.name ?? ""})` : ""}
          </option>
        ))}
      </optgroup>
    ));
  }

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-slate-900/50 p-3 sm:p-6"
      onClick={(event) => event.target === event.currentTarget && !busy && onClose()}>
      <div role="dialog" aria-modal="true" aria-labelledby="assign-drawing-title" className="w-full max-w-5xl rounded-xl bg-white p-4 shadow-2xl sm:p-5">
        <div className="flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <h3 id="assign-drawing-title" className="text-base font-semibold text-slate-900">{delegating ? "Delegate drawing pages" : "Assign drawing"}</h3>
            <p className="mt-0.5 truncate text-xs text-slate-500">{filename}{ctx?.attachment.pageCount ? ` · ${ctx.attachment.pageCount} page${ctx.attachment.pageCount === 1 ? "" : "s"}` : ""}</p>
          </div>
          <button type="button" aria-label="Close" className="rounded-md p-1 text-slate-400 hover:bg-slate-100" onClick={onClose} disabled={busy}>✕</button>
        </div>

        {!ctx && !loadError && (
          <div className="flex items-center justify-center gap-2 py-16 text-sm text-slate-500"><Loader2 className="h-4 w-4 animate-spin" /> Loading drawing and team…</div>
        )}
        {loadError && <p className="mt-4 rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-700 ring-1 ring-rose-200">{loadError}</p>}
        {ctx && ctx.mode === "none" && (
          <p className="mt-4 rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-800 ring-1 ring-amber-200">{ctx.reason || "You cannot assign this drawing."}</p>
        )}

        {ctx && ctx.mode !== "none" && (
          <div className="mt-4 grid gap-4 lg:grid-cols-[minmax(0,1fr)_22rem]">
            <div className="space-y-3">
              <div className="rounded-md bg-slate-50 p-3 ring-1 ring-slate-200">
                <div className="text-xs font-medium text-slate-700">What part of the PDF?</div>
                <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1.5">
                  <label className="flex items-center gap-2 text-xs text-slate-700">
                    <input type="radio" name="assign-scope" checked={pageMode === "all"} disabled={!canWhole} onChange={() => chooseMode("all")} />
                    Assign the whole PDF
                  </label>
                  <label className="flex items-center gap-2 text-xs text-slate-700">
                    <input type="radio" name="assign-scope" checked={pageMode === "single"} onChange={() => chooseMode("single")} />
                    Single page
                  </label>
                  <label className="flex items-center gap-2 text-xs text-slate-700">
                    <input type="radio" name="assign-scope" checked={pageMode === "selected"} onChange={() => chooseMode("selected")} />
                    Assign selected pages only
                  </label>
                </div>
                {pageMode !== "all" && (
                  <div className="mt-2">
                    <input type="text" aria-label="Pages to assign" placeholder={pageMode === "single" ? "e.g. 3" : "e.g. 1, 3-5, 8"} className={inputCls}
                      value={pagesText} onChange={(event) => onPagesTyped(event.target.value)} />
                    <p className="mt-1 text-[11px] text-slate-500">
                      Click thumbnails (Shift-click for a range, again to unselect) or type pages and ranges. Page numbers start at 1.
                      {allowedPages ? ` Your assignment covers ${pageChip(allowedPages)}.` : ""}
                    </p>
                  </div>
                )}
                {anyLocked && freePages.length > 0 && (
                  <button type="button" onClick={selectRemaining}
                    className="mt-2 inline-flex items-center gap-1 rounded-md bg-white px-2 py-1 text-[11px] font-medium text-indigo-700 ring-1 ring-indigo-200 hover:bg-indigo-50">
                    Assign the remaining {freePages.length} page{freePages.length === 1 ? "" : "s"}
                  </button>
                )}
              </div>
              <PdfPagePicker
                fileUrl={`/api/attachments/file/${ctx.attachment.id}`}
                mimeType={ctx.attachment.mimeType}
                pageCount={ctx.attachment.pageCount}
                viewerPages={ctx.viewerPages}
                allowedPages={allowedPages}
                locks={lockMap}
                blocked={blocked}
                selected={selection}
                mode={pageMode}
                onChange={onPickerChange}
                onPagesKnown={setDocPages}
              />
            </div>

            <div className="space-y-3">
              {delegating && (
                <div>
                  <label htmlFor="assign-parent" className="mb-1 block text-xs font-medium text-slate-600">Delegate from incoming assignment</label>
                  <select id="assign-parent" className={inputCls} value={sourceId}
                    onChange={(event) => {
                      const next = ctx.sources.find((s) => String(s.id) === event.target.value);
                      setSourceId(event.target.value);
                      if (next?.pages) {
                        setPageMode("selected");
                        setSelection(next.pages);
                        setPagesText(asciiRanges(next.pages));
                      } else {
                        setPageMode("all");
                        setSelection([]);
                        setPagesText("");
                      }
                    }}>
                    <option value="">Select source assignment…</option>
                    {ctx.sources.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.pages ? `pages ${formatPageRanges(s.pages)}` : "whole PDF"} · from {s.from} · {s.status.replaceAll("_", " ").toLowerCase()}
                      </option>
                    ))}
                  </select>
                  <p className="mt-1 text-[11px] text-slate-400">You can only delegate pages included in the selected assignment.</p>
                </div>
              )}

              {!delegating && departmentChoices.length > 1 && (
                <fieldset className="rounded-md p-2 ring-1 ring-slate-200">
                  <legend className="px-1 text-xs font-medium text-slate-600">Departments</legend>
                  <div className="flex flex-wrap gap-x-3 gap-y-1">
                    {departmentChoices.map((dept) => (
                      <label key={dept.id} className="flex items-center gap-1.5 text-xs text-slate-700">
                        <input type="checkbox" checked={rowDepartments.has(dept.id)} onChange={(event) => toggleDepartment(dept, event.target.checked)} />
                        {dept.name}
                      </label>
                    ))}
                  </div>
                  <p className="mt-1 text-[11px] text-slate-400">Tick several departments to hand the same pages to each of them at once.</p>
                </fieldset>
              )}

              {rows.map((row, index) => {
                const dept = rowDepartment(row);
                const suffix = index === 0 ? "" : ` · ${dept ? deptById.get(dept)?.name ?? "department" : `row ${index + 1}`}`;
                const id = `assign-${row.key}`;
                return (
                  <div key={row.key} className={`space-y-2 rounded-md p-2.5 ring-1 ${row.result?.ok ? "bg-emerald-50/60 ring-emerald-200" : row.result ? "bg-rose-50/50 ring-rose-200" : "ring-slate-200"}`}>
                    <div className="flex items-start gap-2">
                      <div className="flex-1">
                        <label htmlFor={`${id}-to`} className="mb-1 block text-xs font-medium text-slate-600">{`Assign to${suffix}`}</label>
                        <select id={`${id}-to`} className={inputCls} value={row.assigneeId} disabled={busy || row.result?.ok}
                          onChange={(event) => setRow(row.key, { assigneeId: event.target.value })}>
                          <option value="">Select user…</option>
                          {userOptions()}
                        </select>
                      </div>
                      {index > 0 && !row.result?.ok && (
                        <button type="button" aria-label={`Remove row ${index + 1}`} className="mt-6 rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-rose-600"
                          onClick={() => setRows((current) => current.filter((r) => r.key !== row.key))}><Trash2 className="h-4 w-4" /></button>
                      )}
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <div>
                        <label htmlFor={`${id}-due`} className="mb-1 block text-xs font-medium text-slate-600">{`Due date${suffix}`}</label>
                        <input id={`${id}-due`} type="date" className={inputCls} value={row.dueDate} disabled={busy || row.result?.ok}
                          onChange={(event) => setRow(row.key, { dueDate: event.target.value })} />
                      </div>
                      <div>
                        <label htmlFor={`${id}-priority`} className="mb-1 block text-xs font-medium text-slate-600">{`Priority${suffix}`}</label>
                        <select id={`${id}-priority`} className={inputCls} value={row.priority} disabled={busy || row.result?.ok}
                          onChange={(event) => setRow(row.key, { priority: event.target.value })}>
                          {PRIORITIES.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}
                        </select>
                      </div>
                    </div>
                    <div>
                      <label htmlFor={`${id}-notes`} className="mb-1 block text-xs font-medium text-slate-600">{`Instructions${suffix}`}</label>
                      <textarea id={`${id}-notes`} rows={2} className={inputCls} value={row.instructions} disabled={busy || row.result?.ok}
                        onChange={(event) => setRow(row.key, { instructions: event.target.value })} />
                    </div>
                    {row.assigneeId && !row.result && <p className="text-[11px] text-slate-500"><Info className="mr-1 inline h-3 w-3" />{rowPreview(row)}</p>}
                    {row.result && (
                      <p className={`flex items-start gap-1 text-[11px] ${row.result.ok ? "text-emerald-700" : "text-rose-700"}`}>
                        {row.result.ok ? <CheckCircle2 className="mt-0.5 h-3 w-3 shrink-0" /> : <XCircle className="mt-0.5 h-3 w-3 shrink-0" />}{row.result.message}
                      </p>
                    )}
                  </div>
                );
              })}

              {!delegating && (
                <button type="button" disabled={busy}
                  onClick={() => setRows((current) => [...current, { key: rowSeq++, assigneeId: "", priority: current[0]?.priority ?? "MEDIUM", dueDate: current[0]?.dueDate ?? "", instructions: current[0]?.instructions ?? "" }])}
                  className="inline-flex items-center gap-1 text-xs font-medium text-indigo-700 hover:underline">
                  <Plus className="h-3.5 w-3.5" /> Add another department
                </button>
              )}
              {ctx.mode === "assign" && ctx.users.every((user) => user.role === "DEPARTMENT_HEAD") && (
                <p className="text-[11px] text-slate-400">Project Engineers hand drawings to a Department Head, who then delegates the pages to operators.</p>
              )}
            </div>
          </div>
        )}

        {error && <p className="mt-3 rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-700 ring-1 ring-rose-200">{error}</p>}
        <div className="mt-4 flex items-center justify-end gap-2">
          <Button variant="secondary" onClick={onClose} disabled={busy}>Cancel</Button>
          {ctx && ctx.mode !== "none" && (
            <Button onClick={submit} disabled={busy || !targets.length || (delegating && !source)}>{busy ? "Assigning…" : "Assign"}</Button>
          )}
        </div>
      </div>
    </div>
  );
}
