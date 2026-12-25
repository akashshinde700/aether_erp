"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Play } from "lucide-react";
import { Button, Field, Input, Textarea } from "@/components/ui";
import { fmtDuration, istDateTimeInput, parseIstDateTime } from "@/lib/oee";
import { errorText, send } from "./send";

/**
 * "Machine is running again": record the end time (default now) and the action taken (required for a
 * breakdown). `compact` renders a one-button disclosure for list rows.
 */
export function CloseDowntimeForm({
  id, category, startIso, nowInput, compact = false, existingAction = "",
}: {
  id: number;
  category: string;
  startIso: string;
  nowInput: string;
  compact?: boolean;
  existingAction?: string;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(!compact);
  const [endAt, setEndAt] = useState(nowInput);
  const [actionTaken, setActionTaken] = useState(existingAction);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const isBreakdown = category === "BREAKDOWN";
  const end = parseIstDateTime(endAt);
  const minutes = end ? Math.round((end.getTime() - Date.parse(startIso)) / 60_000) : null;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (isBreakdown && !actionTaken.trim()) return setError("Describe the action taken to fix the breakdown.");
    setBusy(true);
    setError("");
    try {
      await send(`/api/downtime/${id}/close`, "POST", { endAt, actionTaken: actionTaken.trim() });
      router.refresh();
      if (compact) setOpen(false);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  if (!open) {
    return (
      <Button size="sm" variant="success" onClick={() => { setEndAt(istDateTimeInput(Date.now())); setOpen(true); }}>
        <Play className="h-3.5 w-3.5" aria-hidden /> Running again
      </Button>
    );
  }

  return (
    <form onSubmit={submit} className={compact ? "mt-2 w-full max-w-md space-y-2 rounded-lg bg-emerald-50/60 p-3 text-left ring-1 ring-emerald-200" : "space-y-3"}>
      <Field label="Running again at">
        <div className="flex gap-2">
          <Input type="datetime-local" value={endAt} onChange={(e) => setEndAt(e.target.value)} required />
          {/* The default is when the page was opened; a page left open would otherwise close the stop too early. */}
          <Button size="sm" variant="secondary" onClick={() => setEndAt(istDateTimeInput(Date.now()))}>Now</Button>
        </div>
      </Field>
      <Field label={isBreakdown ? "Action taken (required)" : "Action taken"}>
        <Textarea value={actionTaken} onChange={(e) => setActionTaken(e.target.value)} rows={compact ? 2 : 3} maxLength={1000}
          placeholder={isBreakdown ? "e.g. Replaced the coolant pump seal and refilled the tank" : "Optional"} />
      </Field>
      <p className="text-xs text-slate-500">
        {minutes !== null ? (minutes > 0 ? <>Down for {fmtDuration(minutes)}.</> : <span className="text-rose-600">The end must be after the start.</span>) : null}
      </p>
      {error && <p className="text-sm text-rose-600">{error}</p>}
      <div className="flex gap-2">
        <Button type="submit" variant="success" disabled={busy}>{busy ? "Saving…" : "Close stoppage"}</Button>
        {compact && <Button variant="ghost" onClick={() => setOpen(false)}>Cancel</Button>}
      </div>
    </form>
  );
}
