"use client";

import { useEffect, useId, useRef, useState, type FormEvent } from "react";

export type ReasonDialogProps = {
  open: boolean;
  title: string;
  /** Label of the reason box (default "Reason"). */
  label?: string;
  /** Text of the confirm button (default "Confirm"). */
  confirmLabel?: string;
  /** Confirm button colour (default "danger": reasons usually go with a reject / cancel). */
  tone?: "primary" | "danger" | "success";
  /** Minimum trimmed length of the reason (default 3). */
  minLength?: number;
  /** Maximum length of the reason (default 500, the usual API cap). */
  maxLength?: number;
  /** Optional explanation shown under the title. */
  message?: string;
  placeholder?: string;
  /** Called with the trimmed reason. May be async: the dialog shows "Working…", stays open and shows
   *  the error message if it throws, and closes itself (onClose) once it resolves. */
  onConfirm: (reason: string) => void | Promise<void>;
  onClose: () => void;
};

const TONES: Record<NonNullable<ReasonDialogProps["tone"]>, string> = {
  primary: "bg-indigo-600 hover:bg-indigo-700",
  danger: "bg-rose-600 hover:bg-rose-700",
  success: "bg-emerald-600 hover:bg-emerald-700",
};

/**
 * Modal that asks for a reason before a reject / cancel / override / close action.
 * Test ids: `reason-dialog` (panel), `reason-input` (textarea), `reason-confirm` (submit button).
 * Escape or the backdrop closes it (not while busy); Ctrl/Cmd+Enter confirms.
 */
export function ReasonDialog(props: ReasonDialogProps) {
  if (!props.open) return null;
  return <ReasonDialogPanel {...props} />;
}

function ReasonDialogPanel({
  title, label = "Reason", confirmLabel = "Confirm", tone = "danger", minLength = 3, maxLength = 500, message, placeholder,
  onConfirm, onClose,
}: ReasonDialogProps) {
  const titleId = useId();
  const inputId = useId();
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const closeRef = useRef(onClose);
  const busyRef = useRef(busy);
  useEffect(() => {
    closeRef.current = onClose;
    busyRef.current = busy;
  });

  useEffect(() => {
    inputRef.current?.focus();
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
  const min = Math.max(0, minLength);
  const tooShort = trimmed.length < min;

  async function submit(e?: FormEvent) {
    e?.preventDefault();
    if (busy) return;
    if (tooShort) {
      setError(`${label} must be at least ${min} characters`);
      return;
    }
    setBusy(true);
    setError("");
    try {
      await onConfirm(trimmed);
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
      <form onSubmit={submit} data-testid="reason-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId}
        className="w-full max-w-md rounded-xl bg-white p-5 shadow-2xl ring-1 ring-slate-200">
        <h3 id={titleId} className="text-base font-semibold text-slate-900">{title}</h3>
        {message && <p className="mt-1 text-sm text-slate-500">{message}</p>}
        {error && <p role="alert" className="mt-3 rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-700 ring-1 ring-rose-200">{error}</p>}
        <label htmlFor={inputId} className="mt-4 mb-1 block text-xs font-medium text-slate-600">{label}{min > 0 ? " *" : ""}</label>
        <textarea id={inputId} ref={inputRef} data-testid="reason-input" rows={3} value={reason} placeholder={placeholder}
          maxLength={maxLength} disabled={busy} aria-invalid={error ? true : undefined}
          onChange={(e) => { setReason(e.target.value); if (error) setError(""); }}
          onKeyDown={(e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void submit(); } }}
          className="w-full rounded-md border-0 bg-white px-3 py-2 text-sm text-slate-900 ring-1 ring-inset ring-slate-300 placeholder:text-slate-400 focus:ring-2 focus:ring-inset focus:ring-indigo-500 disabled:opacity-60" />
        <p className="mt-1 text-[11px] text-slate-400">
          {min > 0 ? `At least ${min} characters` : "Optional"}{trimmed.length > 0 ? ` · ${trimmed.length}/${maxLength}` : ""}
        </p>
        <div className="mt-5 flex justify-end gap-2">
          <button type="button" onClick={onClose} disabled={busy}
            className="inline-flex items-center gap-1.5 rounded-md bg-white px-3.5 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 transition-colors hover:bg-slate-50 focus:outline-none focus:ring-2 focus:ring-indigo-300 disabled:pointer-events-none disabled:opacity-50">
            Cancel
          </button>
          <button type="submit" data-testid="reason-confirm" disabled={busy || tooShort}
            className={`inline-flex items-center gap-1.5 rounded-md px-3.5 py-2 text-sm font-medium text-white transition-colors focus:outline-none focus:ring-2 focus:ring-indigo-300 disabled:pointer-events-none disabled:opacity-50 ${TONES[tone]}`}>
            {busy ? "Working…" : confirmLabel}
          </button>
        </div>
      </form>
    </div>
  );
}
