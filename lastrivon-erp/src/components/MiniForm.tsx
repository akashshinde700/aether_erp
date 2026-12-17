"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button, Input, Select, Field } from "./ui";

export type MiniField = {
  key: string; label: string;
  type: "text" | "number" | "date" | "select";
  opts?: { value: string | number; label: string }[];
  defaultValue?: any; required?: boolean; hint?: string;
};

/** Button that opens a small dialog, collects fields, POSTs to endpoint, refreshes. */
export function MiniForm({
  label, endpoint, fields, title, submitLabel = "Save", variant = "primary", method = "POST",
}: {
  label: string; endpoint: string; fields: MiniField[]; title?: string;
  submitLabel?: string; variant?: "primary" | "secondary" | "success"; method?: "POST" | "PUT";
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [values, setValues] = useState<Record<string, any>>(() => {
    const v: Record<string, any> = {};
    for (const f of fields) v[f.key] = f.defaultValue ?? (f.type === "select" ? f.opts?.[0]?.value ?? "" : "");
    return v;
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submit() {
    setBusy(true); setError("");
    try {
      const res = await fetch(endpoint, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(values) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Action failed");
      setOpen(false);
      router.refresh();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Button variant={variant} onClick={() => setOpen(true)}>{label}</Button>
      {open && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4"
          onClick={(e) => e.target === e.currentTarget && setOpen(false)}>
          <div className="w-full max-w-md rounded-xl bg-white p-5 shadow-2xl">
            <h3 className="mb-4 text-base font-semibold text-slate-900">{title ?? label}</h3>
            {error && <p className="mb-3 rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-700 ring-1 ring-rose-200">{error}</p>}
            <div className="space-y-3">
              {fields.map((f) => (
                <Field key={f.key} label={f.label} hint={f.hint}>
                  {f.type === "select" ? (
                    <Select value={values[f.key]} required={f.required} onChange={(e) => setValues((s) => ({ ...s, [f.key]: e.target.value }))}>
                      {f.opts?.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                    </Select>
                  ) : (
                    <Input type={f.type} step={f.type === "number" ? "any" : undefined} value={values[f.key]} required={f.required}
                      onChange={(e) => setValues((s) => ({ ...s, [f.key]: e.target.value }))} />
                  )}
                </Field>
              ))}
            </div>
            <div className="mt-5 flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setOpen(false)}>Cancel</Button>
              <Button onClick={submit} disabled={busy}>{busy ? "Saving…" : submitLabel}</Button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
