"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button, Field, Input, Select, Textarea } from "./ui";

export type DelegationParent = {
  id: number;
  status: string;
  pageNumbers: string | null;
  attachment: { filename: string; refId: number } | null;
};
export type DepartmentMember = { id: number; name: string; role: string };

/** Department Head delegates disjoint drawing pages; parallel work uses separate requests. */
export function DepartmentDelegation({ parents, members }: { parents: DelegationParent[]; members: DepartmentMember[] }) {
  const router = useRouter();
  const [parentId, setParentId] = useState("");
  const [operatorId, setOperatorId] = useState("");
  const [pages, setPages] = useState("");
  const [instructions, setInstructions] = useState("");
  const [priority, setPriority] = useState("MEDIUM");
  const [dueDate, setDueDate] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const parent = parents.find((row) => row.id === Number(parentId));
  const allowedPages = parsePages(parent?.pageNumbers ?? null);
  const eligibleParents = parents.filter((row) => row.attachment && !["SUBMITTED", "COMPLETED", "CANCELLED"].includes(row.status));

  function chooseParent(value: string) {
    setParentId(value); setPages(""); setError(""); setSuccess("");
  }

  async function delegate() {
    setBusy(true); setError(""); setSuccess("");
    try {
      const pageNumbers = pages.trim() ? pages.split(/[\s,;]+/).map(Number) : null;
      if (pageNumbers?.some((page) => !Number.isSafeInteger(page) || page < 1)) throw new Error("Pages must be positive whole numbers, separated by commas");
      const res = await fetch("/api/assignments/delegate", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ parentAssignmentId: Number(parentId), operatorIds: [Number(operatorId)], pageNumbers, instructions, priority, dueDate: dueDate || null }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Delegation failed");
      setSuccess(`Operator task #${data.ids?.[0] ?? ""} created. The operator submits separately; you review it.`);
      setOperatorId(""); setPages(""); setInstructions(""); router.refresh();
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Request failed"); }
    finally { setBusy(false); }
  }

  return (
    <details className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
      <summary className="cursor-pointer px-4 py-3 text-sm font-semibold text-indigo-700">Delegate disjoint drawing pages to an operator</summary>
      <div className="grid gap-3 border-t border-slate-100 p-4 sm:grid-cols-2">
        <Field label="Incoming Project Engineer assignment" className="sm:col-span-2">
          <Select value={parentId} onChange={(event) => chooseParent(event.target.value)}>
            <option value="">Select drawing / source assignment</option>
            {eligibleParents.map((row) => <option key={row.id} value={row.id}>#{row.id} · {row.attachment?.filename} · {row.status}</option>)}
          </Select>
        </Field>
        {parent && <p className="text-xs text-slate-500 sm:col-span-2">Source pages: {allowedPages?.length ? allowedPages.join(", ") : "whole PDF"}. Leave child pages blank to delegate the whole allowed source.</p>}
        <Field label="Operator / staff" className="sm:col-span-2" hint="Parallel work is allowed on disjoint pages. The server blocks overlap with every other active assignment on this drawing.">
          <Select value={operatorId} onChange={(event) => setOperatorId(event.target.value)}>
            <option value="">Select one operator</option>
            {members.map((member) => <option key={member.id} value={member.id}>{member.name} · {member.role}</option>)}
          </Select>
        </Field>
        <Field label="Pages (optional)" hint={allowedPages ? `Only: ${allowedPages.join(", ")}` : "Blank = whole PDF"}><Input value={pages} onChange={(event) => setPages(event.target.value)} placeholder="e.g. 1, 2, 5, 8" /></Field>
        <Field label="Priority"><Select value={priority} onChange={(event) => setPriority(event.target.value)}><option>LOW</option><option>MEDIUM</option><option>HIGH</option><option>URGENT</option></Select></Field>
        <Field label="Due date"><Input type="date" value={dueDate} onChange={(event) => setDueDate(event.target.value)} /></Field>
        <Field label="Instructions" className="sm:col-span-2"><Textarea rows={2} value={instructions} onChange={(event) => setInstructions(event.target.value)} placeholder="What each operator must check or complete" /></Field>
      </div>
      <div className="flex flex-wrap items-center gap-3 border-t border-slate-100 px-4 py-3">
        <Button size="sm" disabled={busy || !parentId || !operatorId} onClick={delegate}>{busy ? "Delegating…" : "Create operator task"}</Button>
        {error && <span className="text-xs text-rose-600">{error}</span>}
        {success && <span className="text-xs text-emerald-700">{success}</span>}
      </div>
    </details>
  );
}

function parsePages(raw: string | null): number[] | null {
  if (!raw) return null;
  try { const value: unknown = JSON.parse(raw); return Array.isArray(value) ? value.map(Number) : null; }
  catch { return null; }
}
