"use client";

import { useState } from "react";
import { todayISO } from "@/lib/format";
import { useRouter } from "next/navigation";
import { Button, Input, Select, Field } from "./ui";

export type MiniField = {
  key: string;
  label: string;
  type: "text" | "email" | "password" | "number" | "date" | "select";
  opts?: { value: string | number; label: string }[];
  defaultValue?: string | number;
  required?: boolean;
  minLength?: number;
  hint?: string;
};

function initialValues(fields: MiniField[]): Record<string, string | number> {
  const v: Record<string, string | number> = {};
  for (const f of fields) {
    const dateDefault = f.type === "date" && f.required ? todayISO() : undefined;
    v[f.key] = f.defaultValue ?? dateDefault ?? (f.type === "select" ? (f.required ? f.opts?.[0]?.value ?? "" : f.opts?.[0]?.value === "" ? "" : f.opts?.[0]?.value ?? "") : "");
  }
  return v;
}

/** Button that opens a small dialog, collects fields, submits via native form validation, and refreshes. */
export function MiniForm({
  label, endpoint, fields, title, submitLabel = "Save", variant = "primary", method = "POST", size = "md",
}: {
  label: string; endpoint: string; fields: MiniField[]; title?: string;
  submitLabel?: string; variant?: "primary" | "secondary" | "success"; method?: "POST" | "PUT"; size?: "sm" | "md";
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [values, setValues] = useState<Record<string, string | number>>(() => initialValues(fields));
  // Untouched forms re-seed from the latest `fields` when opened (edit dialogs get fresh defaults after refresh).
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  function change(key: string, value: string) {
    setDirty(true);
    setValues((s) => ({ ...s, [key]: value }));
  }

  function openForm() {
    if (!dirty) setValues(initialValues(fields));
    setError("");
    setOpen(true);
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const res = await fetch(endpoint, {
        method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(values),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Action failed");
      // Reset so the next "New …" starts blank instead of re-posting the previous values.
      setValues(initialValues(fields));
      setDirty(false);
      setOpen(false);
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Action failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Button variant={variant} size={size} onClick={openForm}>{label}</Button>
      {open && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4"
          onClick={(e) => e.target === e.currentTarget && setOpen(false)}
        >
          <form onSubmit={submit} className="w-full max-w-md rounded-xl bg-white p-5 shadow-2xl">
            <h3 className="mb-4 text-base font-semibold text-slate-900">{title ?? label}</h3>
            {error && <p className="mb-3 rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-700 ring-1 ring-rose-200">{error}</p>}
            <div className="space-y-3">
              {fields.map((f) => (
                <Field key={f.key} label={f.label} hint={f.hint}>
                  {f.type === "select" ? (
                    <Select
                      value={values[f.key]}
                      required={f.required}
                      onChange={(e) => change(f.key, e.target.value)}
                    >
                      {f.opts?.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                    </Select>
                  ) : (
                    <Input
                      type={f.type}
                      step={f.type === "number" ? "any" : undefined}
                      minLength={f.minLength}
                      autoComplete={f.type === "password" ? "new-password" : undefined}
                      value={values[f.key]}
                      required={f.required}
                      onChange={(e) => change(f.key, e.target.value)}
                    />
                  )}
                </Field>
              ))}
            </div>
            <div className="mt-5 flex justify-end gap-2">
              <Button type="button" variant="secondary" onClick={() => setOpen(false)}>Cancel</Button>
              <Button type="submit" disabled={busy}>{busy ? "Saving…" : submitLabel}</Button>
            </div>
          </form>
        </div>
      )}
    </>
  );
}
