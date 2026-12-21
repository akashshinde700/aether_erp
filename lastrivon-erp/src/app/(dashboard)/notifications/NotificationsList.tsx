"use client";

import { useState } from "react";
import { Bell, CheckCheck, TriangleAlert } from "lucide-react";

type Row = { id: number; type: string; title: string; body: string; link: string; isRead: boolean; createdAt: string };

export function NotificationsList({ rows }: { rows: Row[] }) {
  const [items, setItems] = useState(rows);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  // Only flip the local copy once the server has confirmed the write, so an
  // offline/rejected request can never claim "read" while the server
  // disagrees (fixes the optimistic UI/server mismatch).
  async function markAll() {
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/notifications/read-all", { method: "POST" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setItems((xs) => xs.map((x) => ({ ...x, isRead: true })));
    } catch {
      setError(
        typeof navigator !== "undefined" && !navigator.onLine
          ? "You appear to be offline — notifications were NOT marked read."
          : "The server rejected the update — notifications were NOT marked read. Try again.",
      );
    } finally {
      setBusy(false);
    }
  }

  async function markOne(id: number) {
    setError("");
    try {
      const res = await fetch(`/api/notifications/${id}/read`, { method: "POST" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setItems((xs) => xs.map((x) => (x.id === id ? { ...x, isRead: true } : x)));
    } catch {
      setError(
        typeof navigator !== "undefined" && !navigator.onLine
          ? "You appear to be offline — notification was NOT marked read."
          : "The server rejected the update — notification was NOT marked read. Try again.",
      );
    }
  }

  if (!items.length) {
    return (
      <div className="rounded-lg bg-white p-10 text-center ring-1 ring-slate-200">
        <Bell className="mx-auto h-8 w-8 text-slate-300" />
        <div className="mt-2 text-sm font-medium text-slate-500">No notifications yet</div>
        <div className="text-xs text-slate-400">Assignments, purchase approvals and quality checks land here.</div>
      </div>
    );
  }

  return (
    <div>
      {error && (
        <div className="mb-3 flex items-center gap-2 rounded-md bg-amber-50 px-3 py-2 text-xs font-medium text-amber-800 ring-1 ring-amber-200" role="alert">
          <TriangleAlert className="h-3.5 w-3.5 shrink-0" /> {error}
        </div>
      )}
      <div className="mb-3 flex justify-end">
        <button onClick={markAll} disabled={busy || items.every((i) => i.isRead)}
          className="flex items-center gap-1.5 rounded-md bg-white px-2.5 py-1.5 text-xs font-medium text-slate-600 ring-1 ring-slate-200 hover:bg-slate-50 disabled:opacity-50">
          <CheckCheck className="h-3.5 w-3.5" /> Mark all read
        </button>
      </div>
      <div className="divide-y divide-slate-100 overflow-hidden rounded-lg bg-white ring-1 ring-slate-200">
        {items.map((n) => (
          <div key={n.id} className={`flex items-start gap-3 px-4 py-3 ${n.isRead ? "opacity-60" : ""}`}>
            <div className="mt-1 shrink-0">
              <Bell className={`h-4 w-4 ${n.isRead ? "text-slate-300" : "text-indigo-500"}`} />
            </div>
            <div className="min-w-0 flex-1">
              <a href={n.link} className="text-sm font-medium text-slate-800 hover:text-indigo-700 hover:underline">{n.title}</a>
              {n.body && <div className="mt-0.5 text-xs text-slate-500">{n.body}</div>}
              <div className="mt-1 flex items-center gap-2 text-[10px] text-slate-400">
                <span>{n.type}</span> · <span>{n.createdAt}</span>
                {!n.isRead && <button onClick={() => markOne(n.id)} className="text-indigo-500 hover:underline">Mark read</button>}
              </div>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
