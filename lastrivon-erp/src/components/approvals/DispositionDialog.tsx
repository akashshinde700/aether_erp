"use client";

import { useEffect, useId, useRef, useState, type FormEvent } from "react";

/**
 * Disposition of the rejected quantity of a decided gate QC: one choice (rework, scrap, use as is,
 * return to vendor where it applies) plus the reason, posted as { rejectDisposition, reason }.
 * A rework / scrap split stays on the quality check page. `onConfirm` may be async: the dialog keeps
 * open with the error if it throws and closes once it resolves. Escape / the backdrop close it (not
 * while busy); Ctrl/Cmd+Enter confirms.
 * Test ids: disposition-dialog, disposition-select, disposition-reason, disposition-confirm.
 */
export function DispositionDialog(props: {
  open: boolean;
  title: string;
  message?: string;
  options: { value: string; label: string }[];
  minLength?: number;
  confirmLabel?: string;
  onConfirm: (choice: { rejectDisposition: string; reason: string }) => void | Promise<void>;
  onClose: () => void;
}) {
  if (!props.open) return null;
  return <DispositionPanel {...props} />;
}

function DispositionPanel({
  title, message, options, minLength = 3, confirmLabel = "Post disposition", onConfirm, onClose,
}: {
  title: string;
  message?: string;
  options: { value: string; label: string }[];
  minLength?: number;
  confirmLabel?: string;
  onConfirm: (choice: { rejectDisposition: string; reason: string }) => void | Promise<void>;
  onClose: () => void;
}) {
  const titleId = useId();
  const selectId = useId();
  const reasonId = useId();
  const [choice, setChoice] = useState(options[0]?.value ?? "");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const selectRef = useRef<HTMLSelectElement>(null);
  const closeRef = useRef(onClose);
  const busyRef = useRef(busy);
  useEffect(() => {
    closeRef.current = onClose;
    busyRef.current = busy;
  });

  useEffect(() => {
    selectRef.current?.focus();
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
  const tooShort = trimmed.length < minLength;

  async function submit(e?: FormEvent) {
    e?.preventDefault();
    if (busy) return;
    if (!choice) {
      setError("Choose a disposition");
      return;
    }
    if (tooShort) {
      setError(`Reason must be at least ${minLength} characters`);
      return;
    }
    setBusy(true);
    setError("");
    try {
      await onConfirm({ rejectDisposition: choice, reason: trimmed });
      setBusy(false);
      closeRef.current();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Action failed");
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-slate-900/50 p-4"
      onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <form onSubmit={submit} data-testid="disposition-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId}
        className="w-full max-w-md rounded-xl bg-white p-5 shadow-2xl ring-1 ring-slate-200">
        <h3 id={titleId} className="text-base font-semibold text-slate-900">{title}</h3>
        {message && <p className="mt-1 text-sm text-slate-500">{message}</p>}
        {error && <p role="alert" className="mt-3 rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-700 ring-1 ring-rose-200">{error}</p>}
        <label htmlFor={selectId} className="mt-4 mb-1 block text-xs font-medium text-slate-600">Disposition *</label>
        <select id={selectId} ref={selectRef} data-testid="disposition-select" value={choice} disabled={busy}
          onChange={(e) => { setChoice(e.target.value); if (error) setError(""); }}
          className="w-full rounded-md border-0 bg-white px-3 py-2 text-sm text-slate-900 ring-1 ring-inset ring-slate-300 focus:ring-2 focus:ring-inset focus:ring-indigo-500 disabled:opacity-60">
          {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
        </select>
        <label htmlFor={reasonId} className="mt-4 mb-1 block text-xs font-medium text-slate-600">Reason *</label>
        <textarea id={reasonId} data-testid="disposition-reason" rows={3} value={reason} maxLength={500} disabled={busy}
          aria-invalid={error ? true : undefined}
          onChange={(e) => { setReason(e.target.value); if (error) setError(""); }}
          onKeyDown={(e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void submit(); } }}
          className="w-full rounded-md border-0 bg-white px-3 py-2 text-sm text-slate-900 ring-1 ring-inset ring-slate-300 placeholder:text-slate-400 focus:ring-2 focus:ring-inset focus:ring-indigo-500 disabled:opacity-60" />
        <p className="mt-1 text-[11px] text-slate-400">At least {minLength} characters{trimmed.length > 0 ? ` · ${trimmed.length}/500` : ""}</p>
        <div className="mt-5 flex justify-end gap-2">
          <button type="button" onClick={onClose} disabled={busy}
            className="inline-flex items-center rounded-md bg-white px-3.5 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 transition-colors hover:bg-slate-50 focus:outline-none focus:ring-2 focus:ring-indigo-300 disabled:pointer-events-none disabled:opacity-50">
            Cancel
          </button>
          <button type="submit" data-testid="disposition-confirm" disabled={busy || tooShort || !choice}
            className="inline-flex items-center rounded-md bg-indigo-600 px-3.5 py-2 text-sm font-medium text-white transition-colors hover:bg-indigo-700 focus:outline-none focus:ring-2 focus:ring-indigo-300 disabled:pointer-events-none disabled:opacity-50">
            {busy ? "Working…" : confirmLabel}
          </button>
        </div>
      </form>
    </div>
  );
}
