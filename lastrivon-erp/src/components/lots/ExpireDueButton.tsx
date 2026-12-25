"use client";

import { useState } from "react";
import { CalendarX } from "lucide-react";
import { Button } from "@/components/ui";
import { useLotApi } from "./useLotApi";

/** Marks lots past their expiry date as Expired (with a status row each), after a confirmation. */
export function ExpireDueButton({ count }: { count: number }) {
  const { busy, error, send } = useLotApi();
  const [done, setDone] = useState<string>("");
  async function run() {
    if (!window.confirm(`Mark ${count} lot${count === 1 ? "" : "s"} past expiry as Expired? They can no longer be issued or dispatched until the expiry date is corrected.`)) return;
    const res = await send<{ expired?: number }>("/api/lots/expire-due", {});
    if (res) setDone(`${res.expired ?? 0} lot${res.expired === 1 ? "" : "s"} marked expired`);
  }
  return (
    <span className="inline-flex flex-col items-end gap-1">
      <Button size="sm" variant="danger" onClick={run} disabled={busy || count === 0}>
        <CalendarX className="h-3.5 w-3.5" aria-hidden /> {busy ? "Marking…" : `Mark ${count} expired`}
      </Button>
      {done && <span className="text-[11px] text-emerald-700" aria-live="polite">{done}</span>}
      {error && <span className="text-[11px] text-rose-700" role="alert">{error}</span>}
    </span>
  );
}
