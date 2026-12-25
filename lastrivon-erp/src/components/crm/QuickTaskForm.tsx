"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Plus } from "lucide-react";
import { PRIORITIES } from "@/lib/crm";
import { Button } from "../ui";
import { crmRequest, errorText, isoDatePlus } from "./request";

const inputCls = "w-full rounded-md border-0 bg-white px-2.5 py-1.5 text-sm text-slate-900 ring-1 ring-inset ring-slate-300 placeholder:text-slate-400 focus:ring-2 focus:ring-inset focus:ring-indigo-500";

/** One-line "add a task" for a lead / deal / contact / customer. */
export function QuickTaskForm({ link, users, defaultAssigneeId }: {
  link: { leadId?: number; dealId?: number; contactId?: number; partyId?: number };
  users: { value: string; label: string }[];
  defaultAssigneeId?: number;
}) {
  const router = useRouter();
  const [subject, setSubject] = useState("");
  const [dueDate, setDueDate] = useState(() => isoDatePlus(1));
  const [priority, setPriority] = useState("MEDIUM");
  const [assignedToId, setAssignedToId] = useState(defaultAssigneeId ? String(defaultAssigneeId) : "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!subject.trim()) { setError("What needs to be done?"); return; }
    setBusy(true); setError("");
    try {
      await crmRequest("/api/crm-tasks", "POST", { ...link, subject, dueDate, priority, assignedToId: assignedToId || undefined });
      setSubject("");
      router.refresh();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="@container mt-2 rounded-lg bg-slate-50 p-2.5 ring-1 ring-slate-200" aria-label="Add task">
      {/* container query: stacks in a narrow side column, one row in a wide one */}
      <div className="grid grid-cols-1 gap-2 @xs:grid-cols-2 @2xl:grid-cols-[1fr_9rem_7rem_10rem_auto]">
        <input aria-label="Task" value={subject} onChange={(e) => setSubject(e.target.value)} placeholder="New task, e.g. Send revised quote" className={`${inputCls} @xs:col-span-2 @2xl:col-span-1`} maxLength={200} />
        <input aria-label="Due date" type="date" value={dueDate} onChange={(e) => setDueDate(e.target.value)} className={inputCls} />
        <select aria-label="Priority" value={priority} onChange={(e) => setPriority(e.target.value)} className={inputCls}>
          {PRIORITIES.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}
        </select>
        <select aria-label="Assign to" value={assignedToId} onChange={(e) => setAssignedToId(e.target.value)} className={inputCls}>
          <option value="">Me</option>
          {users.map((u) => <option key={u.value} value={u.value}>{u.label}</option>)}
        </select>
        <Button type="submit" size="sm" disabled={busy} className="justify-center"><Plus className="h-3.5 w-3.5" /> {busy ? "Adding…" : "Add"}</Button>
      </div>
      {error && <p className="mt-1.5 text-xs text-rose-600">{error}</p>}
    </form>
  );
}
