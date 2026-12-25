"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { RefreshCcw, X } from "lucide-react";
import { Button, Textarea, cn } from "@/components/ui";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type ApiResult = { ok: boolean; status: number; data: any };

/** JSON call to the app API; never throws (network errors come back as ok: false). */
export async function callApi(url: string, method: "POST" | "PUT" | "DELETE", body?: unknown): Promise<ApiResult> {
  try {
    const res = await fetch(url, {
      method,
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  } catch {
    return { ok: false, status: 0, data: { error: "Network error — check the connection and try again" } };
  }
}

export function ErrorNote({ children }: { children: ReactNode }) {
  if (!children) return null;
  return <p role="alert" className="rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-700 ring-1 ring-rose-200">{children}</p>;
}

/** Accessible dialog: Escape or the backdrop closes it, focus moves into it and back. */
export function Modal({ open, title, onClose, children, footer, wide }: {
  open: boolean;
  title: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  wide?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  useEffect(() => { closeRef.current = onClose; }, [onClose]);
  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement as HTMLElement | null;
    const timer = window.setTimeout(() => {
      const el = ref.current?.querySelector<HTMLElement>("[data-autofocus], textarea, input:not([type=hidden]), select, button[data-primary]");
      el?.focus();
    }, 0);
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") closeRef.current(); };
    window.addEventListener("keydown", onKey);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("keydown", onKey);
      previous?.focus?.();
    };
  }, [open]);
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-slate-900/40 sm:items-center sm:p-4" role="presentation"
      onMouseDown={(e) => { if (e.target === e.currentTarget) closeRef.current(); }}>
      <div ref={ref} role="dialog" aria-modal="true" aria-label={title}
        className={cn("w-full rounded-t-xl bg-white shadow-xl ring-1 ring-slate-200 sm:rounded-xl", wide ? "sm:max-w-3xl" : "sm:max-w-md")}>
        <div className="flex items-center justify-between border-b border-slate-100 px-4 py-3">
          <h2 className="text-sm font-semibold text-slate-800">{title}</h2>
          <button type="button" onClick={() => closeRef.current()} aria-label="Close" className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600">
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="max-h-[70vh] overflow-y-auto px-4 py-3 text-sm text-slate-700">{children}</div>
        {footer && <div className="flex flex-wrap justify-end gap-2 border-t border-slate-100 px-4 py-3">{footer}</div>}
      </div>
    </div>
  );
}

type Variant = "primary" | "secondary" | "danger" | "ghost" | "success";

/** A button that asks for confirmation in a dialog, then calls the API and refreshes (or navigates). */
export function ConfirmButton({
  label, icon, title, message, confirmLabel = "Confirm", endpoint, method = "POST", body, variant = "secondary",
  danger, redirectTo, size = "md", onDone,
}: {
  label: string;
  icon?: ReactNode;
  title?: string;
  message: ReactNode;
  confirmLabel?: string;
  endpoint: string;
  method?: "POST" | "PUT" | "DELETE";
  body?: Record<string, unknown>;
  variant?: Variant;
  danger?: boolean;
  redirectTo?: string;
  size?: "sm" | "md";
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  onDone?: (data: any) => void;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function run() {
    setBusy(true);
    setError("");
    const res = await callApi(endpoint, method, body ?? {});
    setBusy(false);
    if (!res.ok) {
      setError(res.data?.error || "Action failed");
      return;
    }
    setOpen(false);
    onDone?.(res.data);
    if (redirectTo) router.push(redirectTo);
    router.refresh();
  }

  return (
    <>
      <Button variant={variant} size={size} onClick={() => { setError(""); setOpen(true); }}>{icon}{label}</Button>
      <Modal open={open} title={title ?? label} onClose={() => { if (!busy) setOpen(false); }}
        footer={(
          <>
            <Button variant="ghost" onClick={() => setOpen(false)} disabled={busy}>Back</Button>
            <button type="button" data-primary onClick={run} disabled={busy}
              className={cn("inline-flex items-center gap-1.5 rounded-md px-3.5 py-2 text-sm font-medium text-white focus:outline-none focus:ring-2 focus:ring-indigo-300 disabled:opacity-50",
                danger ? "bg-rose-600 hover:bg-rose-700" : "bg-indigo-600 hover:bg-indigo-700")}>
              {busy && <RefreshCcw className="h-3.5 w-3.5 animate-spin" />}{confirmLabel}
            </button>
          </>
        )}>
        <div className="space-y-3">
          <div>{message}</div>
          <ErrorNote>{error}</ErrorNote>
        </div>
      </Modal>
    </>
  );
}

/** A button that asks for a reason (validated inline), then posts it. */
export function ReasonButton({
  label, icon, title, message, placeholder, confirmLabel = "Save", endpoint, method = "POST", bodyKey = "reason", extraBody,
  minLength = 5, variant = "secondary", danger, size = "md", redirectTo,
}: {
  label: string;
  icon?: ReactNode;
  title?: string;
  message?: ReactNode;
  placeholder?: string;
  confirmLabel?: string;
  endpoint: string;
  method?: "POST" | "PUT";
  bodyKey?: string;
  extraBody?: Record<string, unknown>;
  minLength?: number;
  variant?: Variant;
  danger?: boolean;
  size?: "sm" | "md";
  redirectTo?: string;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const short = reason.trim().length < minLength;

  async function run() {
    setTouched(true);
    if (short) return;
    setBusy(true);
    setError("");
    const res = await callApi(endpoint, method, { ...(extraBody ?? {}), [bodyKey]: reason.trim() });
    setBusy(false);
    if (!res.ok) {
      setError(res.data?.error || "Action failed");
      return;
    }
    setOpen(false);
    setReason("");
    setTouched(false);
    if (redirectTo) router.push(redirectTo);
    router.refresh();
  }

  return (
    <>
      <Button variant={variant} size={size} onClick={() => { setError(""); setOpen(true); }}>{icon}{label}</Button>
      <Modal open={open} title={title ?? label} onClose={() => { if (!busy) setOpen(false); }}
        footer={(
          <>
            <Button variant="ghost" onClick={() => setOpen(false)} disabled={busy}>Back</Button>
            <button type="button" onClick={run} disabled={busy}
              className={cn("inline-flex items-center gap-1.5 rounded-md px-3.5 py-2 text-sm font-medium text-white focus:outline-none focus:ring-2 focus:ring-indigo-300 disabled:opacity-50",
                danger ? "bg-rose-600 hover:bg-rose-700" : "bg-indigo-600 hover:bg-indigo-700")}>
              {busy && <RefreshCcw className="h-3.5 w-3.5 animate-spin" />}{confirmLabel}
            </button>
          </>
        )}>
        <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); void run(); }}>
          {message && <div>{message}</div>}
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-slate-600">Reason <span className="text-rose-600">*</span></span>
            <Textarea value={reason} placeholder={placeholder} onChange={(e) => setReason(e.target.value)} onBlur={() => setTouched(true)}
              aria-invalid={touched && short} rows={3}
              onKeyDown={(e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void run(); } }} />
            {touched && short
              ? <span className="mt-1 block text-[11px] text-rose-600">At least {minLength} characters.</span>
              : <span className="mt-1 block text-[11px] text-slate-400">Ctrl+Enter to save.</span>}
          </label>
          <ErrorNote>{error}</ErrorNote>
        </form>
      </Modal>
    </>
  );
}
