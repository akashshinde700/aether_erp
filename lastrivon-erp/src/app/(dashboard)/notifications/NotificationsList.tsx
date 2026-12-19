"use client";

import { useState } from "react";
import { Bell, CheckCheck } from "lucide-react";

type Row = { id: number; type: string; title: string; body: string; link: string; isRead: boolean; createdAt: string };

export function NotificationsList({ rows }: { rows: Row[] }) {
  const [items, setItems] = useState(rows);
  const [busy, setBusy] = useState(false);

  async function markAll() {
    setBusy(true);
    try {
      await fetch("/api/notifications/read-all", { method: "POST" }).catch(() => {});
      setItems((xs) => xs.map((x) => ({ ...x, isRead: true })));
    } finally {
      setBusy(false);
    }
  }

  async function markOne(id: number) {
    await fetch(`/api/notifications/${id}/read`, { method: "POST" }).catch(() => {});
    setItems((xs) => xs.map((x) => (x.id === id ? { ...x, isRead: true } : x)));
  }

  if (!items.length) {
    return (
      <div className="rounded-lg bg-white p-10 text-center ring-1 ring-slate-200">
        <Bell className="mx-auto h-8 w-8 text-slate-300" />
        <div className="mt-2 text-sm font-medium text-slate-500">No notifications yet</div>
        <div className="text-xs text-slate-400">Assignments, leave requests and purchase approvals land here.</div>
      </div>
    );
  }

  return (
    <div>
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
