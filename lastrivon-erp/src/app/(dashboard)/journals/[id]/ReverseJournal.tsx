"use client";

import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Undo2 } from "lucide-react";
import { Button } from "@/components/ui";
import { fmtDate, fmtMoney } from "@/lib/format";

/** YYYY-MM-DD shifted by whole days. */
function shiftDay(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00:00.000Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

/**
 * "Reverse…" action of a posted manual journal: asks for the reversal date (default today; not
 * before the journal, not in the locked period) and a reason, then POSTs /api/journals/:id/reverse
 * and opens the mirror entry. Test ids follow ReasonDialog: reason-dialog, reason-input, reason-confirm.
 */
export function ReverseJournal({ id, number, journalDay, today, lockedUntil, amount }: {
  id: number;
  number: string;
  /** IST day of the journal (YYYY-MM-DD). */
  journalDay: string;
  today: string;
  lockedUntil: string | null;
  amount: number;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="danger" onClick={() => setOpen(true)} title={`Post a mirror entry that cancels ${number}`}>
        <Undo2 className="h-4 w-4" aria-hidden="true" /> Reverse…
      </Button>
      {open && (
        <ReversePanel id={id} number={number} journalDay={journalDay} today={today} lockedUntil={lockedUntil} amount={amount} onClose={() => setOpen(false)} />
      )}
    </>
  );
}

function ReversePanel({ id, number, journalDay, today, lockedUntil, amount, onClose }: {
  id: number; number: string; journalDay: string; today: string; lockedUntil: string | null; amount: number; onClose: () => void;
}) {
  const router = useRouter();
  const titleId = useId();
  const dateId = useId();
  const reasonId = useId();
  const firstOpen = lockedUntil && lockedUntil >= journalDay ? shiftDay(lockedUntil, 1) : journalDay;
  const [date, setDate] = useState(today >= firstOpen ? today : firstOpen);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const reasonRef = useRef<HTMLTextAreaElement>(null);
  const closeRef = useRef(onClose);
  const busyRef = useRef(busy);
  useEffect(() => {
    closeRef.current = onClose;
    busyRef.current = busy;
  });
  useEffect(() => {
    reasonRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busyRef.current) closeRef.current();
    };
    document.addEventListener("keydown", onKey);
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = previous;
    };
  }, []);

  const trimmed = reason.trim();
  const dateError = !date ? "Choose the reversal date"
    : date < journalDay ? `The reversal cannot be dated before the journal (${fmtDate(journalDay)})`
      : lockedUntil && date <= lockedUntil ? `Books are locked up to ${fmtDate(lockedUntil)}` : "";
  const invalid = !!dateError || trimmed.length < 3;

  async function submit(e?: FormEvent) {
    e?.preventDefault();
    if (busy) return;
    if (dateError) { setError(dateError); return; }
    if (trimmed.length < 3) { setError("Reason must be at least 3 characters"); return; }
    setBusy(true);
    setError("");
    try {
      const res = await fetch(`/api/journals/${id}/reverse`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ date, reason: trimmed }),
      });
      const data = (await res.json().catch(() => ({}))) as { id?: number; error?: string };
      if (!res.ok || !data.id) throw new Error(data.error ?? "Could not reverse the journal");
      router.push(`/journals/${data.id}`);
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not reverse the journal");
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-slate-900/50 p-4"
      onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <form onSubmit={submit} data-testid="reason-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId}
        className="w-full max-w-md rounded-xl bg-white p-5 shadow-2xl ring-1 ring-slate-200">
        <h3 id={titleId} className="text-base font-semibold text-slate-900">Reverse {number}</h3>
        <p className="mt-1 text-sm text-slate-500">
          Posts a new journal with every debit and credit swapped ({fmtMoney(amount)} each side). {number} stays posted and is
          marked as reversed. This cannot be undone.
        </p>
        {error && <p role="alert" className="mt-3 rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-700 ring-1 ring-rose-200">{error}</p>}
        <label htmlFor={dateId} className="mt-4 mb-1 block text-xs font-medium text-slate-600">Reversal date *</label>
        <input id={dateId} type="date" value={date} min={firstOpen} disabled={busy} required data-testid="reverse-date"
          onChange={(e) => { setDate(e.target.value); if (error) setError(""); }}
          aria-invalid={dateError ? true : undefined}
          className="w-full rounded-md border-0 bg-white px-3 py-2 text-sm text-slate-900 ring-1 ring-inset ring-slate-300 focus:ring-2 focus:ring-inset focus:ring-indigo-500 disabled:opacity-60" />
        {dateError && date && <p className="mt-1 text-[11px] text-amber-700">{dateError}</p>}
        <label htmlFor={reasonId} className="mt-4 mb-1 block text-xs font-medium text-slate-600">Reason *</label>
        <textarea id={reasonId} ref={reasonRef} data-testid="reason-input" rows={3} value={reason} maxLength={500} disabled={busy}
          placeholder="e.g. Posted to the wrong expense account"
          onChange={(e) => { setReason(e.target.value); if (error) setError(""); }}
          onKeyDown={(e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void submit(); } }}
          className="w-full rounded-md border-0 bg-white px-3 py-2 text-sm text-slate-900 ring-1 ring-inset ring-slate-300 placeholder:text-slate-400 focus:ring-2 focus:ring-inset focus:ring-indigo-500 disabled:opacity-60" />
        <p className="mt-1 text-[11px] text-slate-400">At least 3 characters{trimmed.length > 0 ? ` · ${trimmed.length}/500` : ""}</p>
        <div className="mt-5 flex justify-end gap-2">
          <button type="button" onClick={onClose} disabled={busy}
            className="inline-flex items-center gap-1.5 rounded-md bg-white px-3.5 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 transition-colors hover:bg-slate-50 focus:outline-none focus:ring-2 focus:ring-indigo-300 disabled:pointer-events-none disabled:opacity-50">
            Cancel
          </button>
          <button type="submit" data-testid="reason-confirm" disabled={busy || invalid}
            className="inline-flex items-center gap-1.5 rounded-md bg-rose-600 px-3.5 py-2 text-sm font-medium text-white transition-colors hover:bg-rose-700 focus:outline-none focus:ring-2 focus:ring-indigo-300 disabled:pointer-events-none disabled:opacity-50">
            {busy ? "Working…" : "Post reversal"}
          </button>
        </div>
      </form>
    </div>
  );
}
