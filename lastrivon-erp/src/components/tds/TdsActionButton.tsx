"use client";

import { useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { LoaderCircle } from "lucide-react";
import { Button, Field, Textarea } from "@/components/ui";

/**
 * Button that asks for confirmation (and optionally a reason) in a dialog, then calls a TDS API
 * route and refreshes the page. Used for reversals, deletes and other irreversible actions.
 */
export function TdsActionButton({
  label, endpoint, method = "POST", body, title, message, reasonLabel, confirmLabel = "Confirm",
  variant = "secondary", size = "sm", icon,
}: {
  label: string;
  endpoint: string;
  method?: "POST" | "PUT" | "DELETE";
  body?: Record<string, unknown>;
  title?: string;
  message: ReactNode;
  /** Ask for a reason (sent as body.reason, required). */
  reasonLabel?: string;
  confirmLabel?: string;
  variant?: "primary" | "secondary" | "danger" | "ghost" | "success";
  size?: "sm" | "md";
  icon?: ReactNode;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function run() {
    if (reasonLabel && !reason.trim()) {
      setError(`${reasonLabel} is required`);
      return;
    }
    setBusy(true);
    setError("");
    try {
      const payload = { ...(body ?? {}), ...(reasonLabel ? { reason: reason.trim() } : {}) };
      const res = await fetch(endpoint, {
        method,
        headers: { "content-type": "application/json" },
        body: method === "DELETE" ? undefined : JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Action failed");
      setOpen(false);
      setReason("");
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Action failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Button variant={variant} size={size} onClick={() => { setError(""); setOpen(true); }}>
        {icon}
        {label}
      </Button>
      {open && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4"
          onClick={(e) => e.target === e.currentTarget && !busy && setOpen(false)}
        >
          <div role="dialog" aria-modal="true" aria-label={title ?? label} className="w-full max-w-md rounded-xl bg-white p-5 shadow-2xl">
            <h3 className="mb-3 text-base font-semibold text-slate-900">{title ?? label}</h3>
            <div className="text-sm text-slate-600">{message}</div>
            {reasonLabel && (
              <Field label={reasonLabel} className="mt-4">
                <Textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={2} maxLength={500} autoFocus />
              </Field>
            )}
            {error && <p className="mt-3 rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-700 ring-1 ring-rose-200">{error}</p>}
            <div className="mt-5 flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setOpen(false)} disabled={busy}>Cancel</Button>
              <Button variant={variant === "secondary" || variant === "ghost" ? "primary" : variant} onClick={run} disabled={busy}>
                {busy && <LoaderCircle className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
                {confirmLabel}
              </Button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
