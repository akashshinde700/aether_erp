"use client";

import { useTransition } from "react";
import { useRouter } from "next/navigation";
import { RefreshCw } from "lucide-react";

/** Re-runs the server component for the current dashboard (fresh numbers, no full reload). */
export function DashRefresh() {
  const router = useRouter();
  const [pending, start] = useTransition();
  return (
    <button type="button" onClick={() => start(() => router.refresh())} disabled={pending}
      className="inline-flex items-center gap-1.5 rounded-md bg-indigo-600 px-3.5 py-2 text-sm font-medium text-white hover:bg-indigo-700 disabled:opacity-60">
      <RefreshCw aria-hidden="true" className={pending ? "h-4 w-4 animate-spin" : "h-4 w-4"} /> {pending ? "Refreshing…" : "Refresh"}
    </button>
  );
}
