"use client";

import { useEffect, useId, useRef, type FormEvent, type ReactNode } from "react";
import { X } from "lucide-react";
import { Button } from "@/components/ui";

/**
 * Form dialog for lot actions: Enter submits, Escape or the backdrop closes it (unless busy), focus
 * moves to the first field, the page behind cannot scroll, and it is a bottom sheet on phones.
 */
export function LotDialog({
  open, title, subtitle, onClose, onSubmit, children, busy = false, error, submitLabel = "Save",
  submitVariant = "primary", submitDisabled = false, wide = false, footerNote,
}: {
  open: boolean;
  title: string;
  subtitle?: string;
  onClose: () => void;
  onSubmit: () => void | Promise<void>;
  children: ReactNode;
  busy?: boolean;
  error?: string;
  submitLabel?: string;
  submitVariant?: "primary" | "danger" | "success";
  submitDisabled?: boolean;
  wide?: boolean;
  footerNote?: ReactNode;
}) {
  const titleId = useId();
  const panel = useRef<HTMLFormElement>(null);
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
    const first = panel.current?.querySelector<HTMLElement>("[data-autofocus], input:not([type=hidden]):not([disabled]):not([type=checkbox]):not([type=radio]), select, textarea");
    first?.focus();
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = previous;
    };
  }, [open]);

  if (!open) return null;

  function submit(e: FormEvent) {
    e.preventDefault();
    if (busy || submitDisabled) return;
    void onSubmit();
  }

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-slate-900/40 sm:items-center sm:p-4"
      onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <form ref={panel} onSubmit={submit} role="dialog" aria-modal="true" aria-labelledby={titleId} noValidate
        className={`flex max-h-[95vh] w-full flex-col rounded-t-2xl bg-white shadow-xl ring-1 ring-slate-200 sm:rounded-2xl ${wide ? "sm:max-w-5xl" : "sm:max-w-lg"}`}>
        <div className="flex items-start justify-between gap-3 border-b border-slate-100 px-5 py-4">
          <div className="min-w-0">
            <h2 id={titleId} className="text-base font-semibold text-slate-900">{title}</h2>
            {subtitle && <p className="mt-0.5 text-xs text-slate-500">{subtitle}</p>}
          </div>
          <button type="button" onClick={onClose} disabled={busy} aria-label="Close"
            className="rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600 focus:outline-none focus:ring-2 focus:ring-indigo-300 disabled:opacity-50">
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="flex-1 space-y-3 overflow-y-auto px-5 py-4">
          {children}
          {error && <div role="alert" className="rounded-lg bg-rose-50 px-3 py-2 text-xs text-rose-800 ring-1 ring-inset ring-rose-200">{error}</div>}
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-slate-100 px-5 py-3">
          {footerNote && <div className="mr-auto text-xs text-slate-500">{footerNote}</div>}
          <Button variant="secondary" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button type="submit" variant={submitVariant} disabled={busy || submitDisabled}>{busy ? "Saving…" : submitLabel}</Button>
        </div>
      </form>
    </div>
  );
}
