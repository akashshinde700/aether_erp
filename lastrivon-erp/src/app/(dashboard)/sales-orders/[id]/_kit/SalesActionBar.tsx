"use client";

import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { RefreshCcw, X } from "lucide-react";
import { Button, Field, Input, Select, Textarea } from "@/components/ui";
import { ReasonDialog } from "@/components/ReasonDialog";

/**
 * Round 3 · C4 salesDocsUi: the status-action bar of the sales detail pages.
 *
 * Every action POSTs (or PUTs) JSON to an /api endpoint, then refreshes the page (or opens the
 * created record). Kinds:
 *  - plain: optional native confirm, then the request (the e2e flow clicks these by their label);
 *  - `form`: a small dialog collects fields first (inline validation, Esc closes, Enter submits);
 *  - `reason`: the shared ReasonDialog asks for the reason (reject, cancel, close …);
 *  - `credit`: a 409 { code: "CREDIT_LIMIT" } answer opens a second ReasonDialog for the credit
 *    override reason when the user holds the Credit override right, then retries with
 *    `creditOverrideReason`; without the right the refusal message is shown.
 * Success messages and server warnings (`warnings: string[]`) stay visible after the refresh: the
 * bar keeps its place in the page even when the action that produced them is gone.
 */

export type BarField = {
  key: string;
  label: string;
  type: "text" | "date" | "number" | "select" | "textarea";
  required?: boolean;
  defaultValue?: string | number;
  opts?: { value: string | number; label: string }[];
  hint?: string;
  min?: string;
  max?: string;
  maxLength?: number;
  placeholder?: string;
};

export type BarAfter = { kind: "refresh" } | { kind: "push"; href: string } | { kind: "pushId"; base: string; key?: string };

export type BarAction = {
  /** Stable key; the button gets data-testid="action-<id>". */
  id: string;
  label: string;
  endpoint: string;
  method?: "POST" | "PUT";
  variant?: "primary" | "secondary" | "danger" | "success";
  body?: Record<string, unknown>;
  /** Native confirmation before a plain action. */
  confirm?: string;
  form?: { title: string; description?: string; submitLabel?: string; fields: BarField[] };
  reason?: {
    key: string;
    title: string;
    label?: string;
    confirmLabel?: string;
    message?: string;
    placeholder?: string;
    minLength?: number;
    tone?: "primary" | "danger" | "success";
  };
  /** Handle the credit-limit refusal (409 CREDIT_LIMIT) with an override reason. */
  credit?: boolean;
  after?: BarAfter;
  /** Notice shown after success ({number} is replaced by the response's number). */
  success?: string;
  hidden?: boolean;
  /** Shown as a disabled button with this explanation (title + text under the bar). */
  disabledReason?: string;
};

type Json = Record<string, unknown>;
type Notice = { tone: "ok" | "warn" | "error"; text: string };

type CreditInfo = { error: string; canOverride: boolean; excess?: number; limit?: number; partyName?: string };

class ActionError extends Error {
  constructor(message: string, readonly data: Json, readonly status: number) {
    super(message);
  }
}

async function send(a: BarAction, payload: Json): Promise<Json> {
  const res = await fetch(a.endpoint, {
    method: a.method ?? "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = (await res.json().catch(() => ({}))) as Json;
  if (!res.ok) throw new ActionError(typeof data.error === "string" && data.error ? data.error : `Request failed (${res.status})`, data, res.status);
  return data;
}

function initialValues(fields: BarField[]): Record<string, string> {
  const v: Record<string, string> = {};
  for (const f of fields) v[f.key] = f.defaultValue === undefined || f.defaultValue === null ? "" : String(f.defaultValue);
  return v;
}

export function SalesActionBar({ actions, backHref, align = "end" }: { actions: BarAction[]; backHref?: string; align?: "start" | "end" }) {
  const router = useRouter();
  const [busy, setBusy] = useState("");
  const [notices, setNotices] = useState<Notice[]>([]);
  const [formFor, setFormFor] = useState<BarAction | null>(null);
  const [reasonFor, setReasonFor] = useState<BarAction | null>(null);
  const [credit, setCredit] = useState<{ action: BarAction; payload: Json; info: CreditInfo } | null>(null);

  function finish(a: BarAction, data: Json) {
    const next: Notice[] = [];
    if (a.success) next.push({ tone: "ok", text: a.success.replace("{number}", String(data.number ?? "")) });
    const warnings = Array.isArray(data.warnings) ? data.warnings.filter((w): w is string => typeof w === "string" && w.length > 0) : [];
    for (const w of warnings) next.push({ tone: "warn", text: w });
    setNotices(next);
    const after = a.after ?? { kind: "refresh" };
    if (after.kind === "push") router.push(after.href);
    else if (after.kind === "pushId") {
      const id = data[after.key ?? "id"];
      if (typeof id === "number" || (typeof id === "string" && id)) router.push(`${after.base}${id}`);
      else router.refresh();
    } else router.refresh();
  }

  /** Runs the request; a credit refusal opens the override flow instead of failing. Throws other errors. */
  async function execute(a: BarAction, payload: Json): Promise<void> {
    try {
      const data = await send(a, payload);
      finish(a, data);
    } catch (e) {
      if (a.credit && e instanceof ActionError && e.status === 409 && e.data.code === "CREDIT_LIMIT") {
        const info: CreditInfo = {
          error: String(e.data.error ?? e.message),
          canOverride: e.data.canOverride === true,
          excess: typeof e.data.excess === "number" ? e.data.excess : undefined,
          limit: typeof e.data.limit === "number" ? e.data.limit : undefined,
          partyName: typeof e.data.partyName === "string" ? e.data.partyName : undefined,
        };
        if (info.canOverride) {
          setCredit({ action: a, payload, info });
          return;
        }
        throw new Error(info.error);
      }
      throw e;
    }
  }

  async function run(a: BarAction) {
    if (a.disabledReason) return;
    if (a.form) { setFormFor(a); return; }
    if (a.reason) { setReasonFor(a); return; }
    if (a.confirm && !window.confirm(a.confirm)) return;
    setBusy(a.id);
    setNotices([]);
    try {
      await execute(a, { ...(a.body ?? {}) });
    } catch (e) {
      setNotices([{ tone: "error", text: e instanceof Error ? e.message : "Action failed" }]);
    } finally {
      setBusy("");
    }
  }

  const visible = actions.filter((a) => !a.hidden);
  const disabledNotes = visible.filter((a) => a.disabledReason).map((a) => a.disabledReason as string);
  if (!visible.length && !backHref && !notices.length) return null;

  return (
    <div className={`flex max-w-full flex-col gap-1.5 ${align === "end" ? "items-end" : "items-start"}`} data-testid="sales-action-bar">
      <div className={`flex flex-wrap items-center gap-2 ${align === "end" ? "justify-end" : ""}`}>
        {visible.map((a) => (
          <Button key={a.id} variant={a.variant ?? "secondary"} disabled={Boolean(busy) || Boolean(a.disabledReason)}
            title={a.disabledReason} onClick={() => void run(a)}>
            {busy === a.id ? <RefreshCcw className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : null}
            <span data-testid={`action-${a.id}`}>{a.label}</span>
          </Button>
        ))}
        {backHref && <Button variant="ghost" onClick={() => router.push(backHref)}>← Back</Button>}
      </div>
      {disabledNotes.length > 0 && (
        <div className="max-w-md text-right text-[11px] text-slate-500">{disabledNotes.join(" · ")}</div>
      )}
      {notices.length > 0 && (
        <div className="w-full max-w-md space-y-1" role="status" aria-live="polite">
          {notices.map((n, i) => (
            <div key={i} className={`flex items-start gap-2 rounded-md px-3 py-2 text-xs ring-1 ${
              n.tone === "error" ? "bg-rose-50 text-rose-700 ring-rose-200" : n.tone === "warn" ? "bg-amber-50 text-amber-800 ring-amber-200" : "bg-emerald-50 text-emerald-800 ring-emerald-200"}`}>
              <span className="flex-1 text-left">{n.text}</span>
              <button type="button" onClick={() => setNotices((all) => all.filter((_, j) => j !== i))} className="text-current opacity-60 hover:opacity-100" aria-label="Dismiss">
                <X className="h-3 w-3" />
              </button>
            </div>
          ))}
        </div>
      )}

      {formFor?.form && (
        <ActionFormDialog
          action={formFor}
          onClose={() => setFormFor(null)}
          onSubmit={async (values) => {
            setNotices([]);
            await execute(formFor, { ...(formFor.body ?? {}), ...values });
          }}
        />
      )}

      <ReasonDialog
        open={Boolean(reasonFor)}
        title={reasonFor?.reason?.title ?? ""}
        label={reasonFor?.reason?.label}
        confirmLabel={reasonFor?.reason?.confirmLabel}
        message={reasonFor?.reason?.message}
        placeholder={reasonFor?.reason?.placeholder}
        minLength={reasonFor?.reason?.minLength ?? 3}
        tone={reasonFor?.reason?.tone ?? "danger"}
        onClose={() => setReasonFor(null)}
        onConfirm={async (reason) => {
          const a = reasonFor;
          if (!a?.reason) return;
          setNotices([]);
          await execute(a, { ...(a.body ?? {}), [a.reason.key]: reason });
        }}
      />

      <ReasonDialog
        open={Boolean(credit)}
        title="Credit limit exceeded"
        label="Credit override reason"
        confirmLabel="Override and continue"
        tone="primary"
        minLength={3}
        message={credit ? `${credit.info.error}` : undefined}
        placeholder="e.g. Payment of the open invoices promised by Friday; approved by the sales head"
        onClose={() => setCredit(null)}
        onConfirm={async (reason) => {
          const c = credit;
          if (!c) return;
          const data = await send(c.action, { ...c.payload, creditOverrideReason: reason });
          setCredit(null);
          finish(c.action, data);
        }}
      />
    </div>
  );
}

function ActionFormDialog({ action, onClose, onSubmit }: {
  action: BarAction;
  onClose: () => void;
  onSubmit: (values: Record<string, string>) => Promise<void>;
}) {
  const form = action.form!;
  const titleId = useId();
  const [values, setValues] = useState<Record<string, string>>(() => initialValues(form.fields));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const firstRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  const busyRef = useRef(busy);
  useEffect(() => {
    closeRef.current = onClose;
    busyRef.current = busy;
  });
  useEffect(() => {
    firstRef.current?.querySelector<HTMLElement>("input, select, textarea")?.focus();
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape" && !busyRef.current) closeRef.current(); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    const missing = form.fields.find((f) => f.required && !String(values[f.key] ?? "").trim());
    if (missing) { setError(`${missing.label} is required`); return; }
    setBusy(true);
    setError("");
    try {
      await onSubmit(values);
      setBusy(false);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Action failed");
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4"
      onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <form onSubmit={submit} role="dialog" aria-modal="true" aria-labelledby={titleId} data-testid={`form-${action.id}`}
        className="max-h-[90vh] w-full max-w-md overflow-y-auto rounded-xl bg-white p-5 text-left shadow-2xl ring-1 ring-slate-200">
        <h3 id={titleId} className="text-base font-semibold text-slate-900">{form.title}</h3>
        {form.description && <p className="mt-1 text-sm text-slate-500">{form.description}</p>}
        {error && <p role="alert" className="mt-3 rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-700 ring-1 ring-rose-200">{error}</p>}
        <div ref={firstRef} className="mt-4 space-y-3">
          {form.fields.map((f) => (
            <Field key={f.key} label={f.required ? `${f.label} *` : f.label} hint={f.hint}>
              {f.type === "select" ? (
                <Select value={values[f.key]} required={f.required} disabled={busy}
                  onChange={(e) => { setValues((s) => ({ ...s, [f.key]: e.target.value })); setError(""); }}>
                  {f.opts?.map((o) => <option key={String(o.value)} value={o.value}>{o.label}</option>)}
                </Select>
              ) : f.type === "textarea" ? (
                <Textarea value={values[f.key]} required={f.required} maxLength={f.maxLength} placeholder={f.placeholder} disabled={busy}
                  onChange={(e) => { setValues((s) => ({ ...s, [f.key]: e.target.value })); setError(""); }} />
              ) : (
                <Input type={f.type} value={values[f.key]} required={f.required} min={f.min} max={f.max} maxLength={f.maxLength}
                  step={f.type === "number" ? "any" : undefined} placeholder={f.placeholder} disabled={busy}
                  onChange={(e) => { setValues((s) => ({ ...s, [f.key]: e.target.value })); setError(""); }} />
              )}
            </Field>
          ))}
        </div>
        <div className="mt-5 flex justify-end gap-2">
          <Button type="button" variant="secondary" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button type="submit" variant={action.variant === "danger" ? "danger" : "primary"} disabled={busy}>
            {busy ? "Working…" : form.submitLabel ?? action.label}
          </Button>
        </div>
      </form>
    </div>
  );
}
