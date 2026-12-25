"use client";

import { useEffect, useId, useRef, type ReactNode } from "react";
import { X } from "lucide-react";

/**
 * Accessible dialog shell for the project screens: Escape or the backdrop closes it (unless busy),
 * focus moves into the dialog on open, and the page cannot scroll behind it. Full-screen on phones.
 */
export function Modal({
  open, title, subtitle, onClose, children, footer, busy = false, wide = false,
}: {
  open: boolean;
  title: string;
  subtitle?: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  busy?: boolean;
  wide?: boolean;
}) {
  const titleId = useId();
  const panel = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  const busyRef = useRef(busy);
  useEffect(() => {
    closeRef.current = onClose;
    busyRef.current = busy;
  });

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busyRef.current) closeRef.current();
    };
    document.addEventListener("keydown", onKey);
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const focusTarget = panel.current?.querySelector<HTMLElement>("[data-autofocus], input:not([type=hidden]):not([disabled]), select, textarea");
    focusTarget?.focus();
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = previous;
    };
  }, [open]);

  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-slate-900/40 sm:items-center sm:p-4"
      onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <div ref={panel} role="dialog" aria-modal="true" aria-labelledby={titleId}
        className={`flex max-h-[95vh] w-full flex-col rounded-t-2xl bg-white shadow-xl ring-1 ring-slate-200 sm:rounded-2xl ${wide ? "sm:max-w-4xl" : "sm:max-w-lg"}`}>
        <div className="flex items-start justify-between gap-3 border-b border-slate-100 px-5 py-4">
          <div>
            <h2 id={titleId} className="text-base font-semibold text-slate-900">{title}</h2>
            {subtitle && <p className="mt-0.5 text-xs text-slate-500">{subtitle}</p>}
          </div>
          <button type="button" onClick={onClose} disabled={busy} aria-label="Close"
            className="rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600 focus:outline-none focus:ring-2 focus:ring-indigo-300 disabled:opacity-50">
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="flex-1 overflow-y-auto px-5 py-4">{children}</div>
        {footer && <div className="flex flex-wrap items-center justify-end gap-2 border-t border-slate-100 px-5 py-3">{footer}</div>}
      </div>
    </div>
  );
}

/** Small info / warning / error note. */
export function Note({ tone = "info", children }: { tone?: "info" | "warn" | "error"; children: ReactNode }) {
  const cls = tone === "error"
    ? "bg-rose-50 text-rose-800 ring-rose-200"
    : tone === "warn"
      ? "bg-amber-50 text-amber-800 ring-amber-200"
      : "bg-sky-50 text-sky-800 ring-sky-200";
  return <div role={tone === "error" ? "alert" : undefined} className={`rounded-lg px-3 py-2 text-xs ring-1 ring-inset ${cls}`}>{children}</div>;
}

/** Confirmation dialog, optionally asking for a reason. */
export function ConfirmDialog({
  open, title, message, confirmLabel, tone = "primary", reason, busy, error, onConfirm, onClose,
}: {
  open: boolean;
  title: string;
  message: ReactNode;
  confirmLabel: string;
  tone?: "primary" | "danger" | "success";
  /** Ask for a reason: label, whether required (min length) and the current value. */
  reason?: { label: string; required: boolean; minLength?: number; value: string; onChange: (v: string) => void; placeholder?: string };
  busy: boolean;
  error: string | null;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const reasonId = useId();
  const tooShort = reason ? reason.required && reason.value.trim().length < (reason.minLength ?? 3) : false;
  const btn = tone === "danger" ? "bg-rose-600 hover:bg-rose-700" : tone === "success" ? "bg-emerald-600 hover:bg-emerald-700" : "bg-indigo-600 hover:bg-indigo-700";
  return (
    <Modal open={open} title={title} onClose={onClose} busy={busy}
      footer={
        <>
          <button type="button" onClick={onClose} disabled={busy}
            className="rounded-md px-3.5 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50 disabled:opacity-50">Back</button>
          <button type="button" onClick={onConfirm} disabled={busy || tooShort} data-autofocus={reason ? undefined : true}
            className={`rounded-md px-3.5 py-2 text-sm font-medium text-white disabled:opacity-50 ${btn}`}>{busy ? "Working…" : confirmLabel}</button>
        </>
      }>
      <div className="space-y-3 text-sm text-slate-600">
        <div>{message}</div>
        {reason && (
          <div>
            <label htmlFor={reasonId} className="mb-1 block text-xs font-medium text-slate-600">
              {reason.label}{reason.required ? " *" : " (optional)"}
            </label>
            <textarea id={reasonId} rows={3} value={reason.value} placeholder={reason.placeholder} maxLength={500}
              onChange={(e) => reason.onChange(e.target.value)}
              className="w-full rounded-md border-0 px-3 py-2 text-sm text-slate-800 ring-1 ring-inset ring-slate-300 focus:ring-2 focus:ring-indigo-500" />
            {reason.required && tooShort && reason.value.length > 0 && (
              <p className="mt-1 text-xs text-rose-600">At least {reason.minLength ?? 3} characters</p>
            )}
          </div>
        )}
        {error && <Note tone="error">{error}</Note>}
      </div>
    </Modal>
  );
}
