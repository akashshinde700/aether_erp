"use client";

import { useEffect, useId, useRef, useState } from "react";

const TONES = {
  primary: "bg-indigo-600 hover:bg-indigo-700",
  success: "bg-emerald-600 hover:bg-emerald-700",
  danger: "bg-rose-600 hover:bg-rose-700",
  secondary: "bg-slate-700 hover:bg-slate-800",
} as const;

export type ConfirmTone = keyof typeof TONES;

/**
 * Yes / no question before an irreversible inbox action (approve, release, pass, post, close).
 * `onConfirm` may be async: the dialog shows "Working…", keeps open with the error message if it
 * throws, and closes (onClose) once it resolves. Escape / the backdrop / Back close it (not while
 * busy); the confirm button has the focus, so Enter confirms.
 * Test ids: approval-confirm (panel), approval-confirm-ok (confirm button).
 */
export function ConfirmDialog(props: {
  open: boolean;
  title: string;
  message: string;
  confirmLabel: string;
  tone?: ConfirmTone;
  onConfirm: () => void | Promise<void>;
  onClose: () => void;
}) {
  if (!props.open) return null;
  return <ConfirmPanel {...props} />;
}

function ConfirmPanel({
  title, message, confirmLabel, tone = "primary", onConfirm, onClose,
}: {
  title: string;
  message: string;
  confirmLabel: string;
  tone?: ConfirmTone;
  onConfirm: () => void | Promise<void>;
  onClose: () => void;
}) {
  const titleId = useId();
  const messageId = useId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const okRef = useRef<HTMLButtonElement>(null);
  const closeRef = useRef(onClose);
  const busyRef = useRef(busy);
  useEffect(() => {
    closeRef.current = onClose;
    busyRef.current = busy;
  });

  useEffect(() => {
    okRef.current?.focus();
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

  async function confirm() {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await onConfirm();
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
      <div data-testid="approval-confirm" role="alertdialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={messageId}
        className="w-full max-w-md rounded-xl bg-white p-5 shadow-2xl ring-1 ring-slate-200">
        <h3 id={titleId} className="text-base font-semibold text-slate-900">{title}</h3>
        <p id={messageId} className="mt-2 text-sm text-slate-600">{message}</p>
        {error && <p role="alert" className="mt-3 rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-700 ring-1 ring-rose-200">{error}</p>}
        <div className="mt-5 flex justify-end gap-2">
          <button type="button" onClick={onClose} disabled={busy}
            className="inline-flex items-center rounded-md bg-white px-3.5 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 transition-colors hover:bg-slate-50 focus:outline-none focus:ring-2 focus:ring-indigo-300 disabled:pointer-events-none disabled:opacity-50">
            Back
          </button>
          <button ref={okRef} type="button" data-testid="approval-confirm-ok" onClick={() => void confirm()} disabled={busy}
            className={`inline-flex items-center rounded-md px-3.5 py-2 text-sm font-medium text-white transition-colors focus:outline-none focus:ring-2 focus:ring-indigo-300 disabled:pointer-events-none disabled:opacity-50 ${TONES[tone]}`}>
            {busy ? "Working…" : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
