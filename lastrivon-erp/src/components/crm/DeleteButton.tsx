"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Loader2, Trash2 } from "lucide-react";
import { crmRequest, errorText } from "./request";

/** Confirm + DELETE, then refresh (or go to `redirectTo`). */
export function DeleteButton({ endpoint, confirm, redirectTo, label, title = "Delete" }: {
  endpoint: string; confirm: string; redirectTo?: string; label?: string; title?: string;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function run() {
    if (!window.confirm(confirm)) return;
    setBusy(true); setError("");
    try {
      await crmRequest(endpoint, "DELETE");
      if (redirectTo) router.push(redirectTo);
      router.refresh();
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  }

  return (
    <span className="inline-flex items-center gap-1">
      <button type="button" onClick={run} disabled={busy} title={title} aria-label={title}
        className={label
          ? "inline-flex items-center gap-1.5 rounded-md bg-white px-3 py-1.5 text-xs font-medium text-rose-700 ring-1 ring-rose-200 hover:bg-rose-50 disabled:opacity-50"
          : "rounded p-1 text-slate-300 hover:bg-rose-50 hover:text-rose-600 disabled:opacity-50"}>
        {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
        {label}
      </button>
      {error && <span className="text-[11px] text-rose-600">{error}</span>}
    </span>
  );
}
