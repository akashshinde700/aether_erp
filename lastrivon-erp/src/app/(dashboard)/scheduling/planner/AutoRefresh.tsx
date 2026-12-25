"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { RefreshCcw } from "lucide-react";

/** Live board: re-reads the load view every `seconds` while switched on and the tab is visible. */
export function AutoRefresh({ seconds = 60 }: { seconds?: number }) {
  const router = useRouter();
  const [on, setOn] = useState(false);
  const [last, setLast] = useState<string | null>(null);

  useEffect(() => {
    if (!on) return;
    const tick = () => {
      if (document.visibilityState !== "visible") return;
      router.refresh();
      setLast(new Date().toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false, timeZone: "Asia/Kolkata" }));
    };
    const id = window.setInterval(tick, seconds * 1000);
    return () => window.clearInterval(id);
  }, [on, seconds, router]);

  return (
    <label className="inline-flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs text-slate-600 ring-1 ring-slate-300">
      <input type="checkbox" checked={on} onChange={(e) => setOn(e.target.checked)} className="h-3.5 w-3.5 rounded border-slate-300" />
      <RefreshCcw className={on ? "h-3.5 w-3.5 text-indigo-600" : "h-3.5 w-3.5 text-slate-400"} aria-hidden="true" />
      Live ({seconds} s){last && <span className="text-slate-400"> · {last}</span>}
    </label>
  );
}
