"use client";

import { useMemo, useState } from "react";
import { todayISO } from "@/lib/format";
import { useRouter } from "next/navigation";
import { Button, Input, Select, Textarea, Field, PageHeader } from "./ui";
import { SearchSelect, toSearchOptions, type SearchSelectOption } from "./SearchSelect";

/** Selects with more options than this get type-ahead search. */
const SEARCH_MIN_OPTIONS = 8;

export type FormField = {
  key: string;
  label: string;
  type: "text" | "email" | "password" | "number" | "date" | "select" | "textarea";
  opts?: { value: string | number; label: string }[];
  required?: boolean;
  defaultValue?: string | number;
  placeholder?: string;
  hint?: string;
  col?: 1 | 2;
};

/**
 * Generic master-entity create/edit form (parties, items, leads…).
 * POSTs JSON to `endpoint` and redirects to `successHref`.
 */
export function EntityForm({
  title, subtitle, endpoint, fields, successHref, initial, method = "POST", back,
}: {
  title: string; subtitle?: string; endpoint: string; fields: FormField[];
  successHref: string; initial?: Record<string, string | number | null | undefined>; method?: "POST" | "PUT"; back?: string;
}) {
  const router = useRouter();
  const [values, setValues] = useState<Record<string, string | number>>(() => {
    const v: Record<string, string | number> = {};
    for (const f of fields) {
      // A required date with no value defaults to today (IST), matching DocForm.
      const dateDefault = f.type === "date" && f.required ? todayISO() : undefined;
      v[f.key] = initial?.[f.key] ?? f.defaultValue ?? dateDefault ?? (f.type === "select" ? (f.required ? f.opts?.[0]?.value ?? "" : f.opts?.[0]?.value ?? "") : "");
    }
    return v;
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  function set(k: string, val: string | number) { setValues((s) => ({ ...s, [k]: val })); }

  const searchOptions = useMemo(() => {
    const m: Record<string, SearchSelectOption[]> = {};
    for (const f of fields) if (f.type === "select" && (f.opts?.length ?? 0) > SEARCH_MIN_OPTIONS) m[f.key] = toSearchOptions(f.opts);
    return m;
  }, [fields]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true); setError("");
    try {
      const res = await fetch(endpoint, {
        method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(values),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Save failed");
      router.push(successHref);
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Save failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit}>
      <PageHeader title={title} subtitle={subtitle} actions={
        <>
          {back && <Button variant="secondary" onClick={() => router.push(back)}>Cancel</Button>}
          <Button type="submit" disabled={busy}>{busy ? "Saving…" : "Save"}</Button>
        </>
      } />
      {error && <p className="mb-4 rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-700 ring-1 ring-rose-200">{error}</p>}
      <div className="grid grid-cols-1 gap-x-5 gap-y-4 rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200 sm:grid-cols-2 lg:grid-cols-3">
        {fields.map((f) => (
          <Field key={f.key} label={f.label} hint={f.hint} className={f.col === 2 ? "sm:col-span-2" : ""}>
            {f.type === "select" && searchOptions[f.key] ? (
              // Same value semantics as the plain <select>: no blank is added; a caller's own ""
              // option stays a normal choice (and enables the × clear button).
              <SearchSelect value={values[f.key]} required={f.required} label={f.label}
                options={searchOptions[f.key]} allowEmpty={false}
                clearable={searchOptions[f.key].some((o) => String(o.value) === "")}
                onChange={(v) => set(f.key, v)} />
            ) : f.type === "select" ? (
              <Select value={values[f.key]} required={f.required} onChange={(e) => set(f.key, e.target.value)}>
                {f.opts?.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </Select>
            ) : f.type === "textarea" ? (
              <Textarea value={values[f.key]} required={f.required} placeholder={f.placeholder}
                onChange={(e) => set(f.key, e.target.value)} />
            ) : (
              <Input type={f.type} value={values[f.key]} required={f.required} placeholder={f.placeholder}
                step={f.type === "number" ? "any" : undefined}
                onChange={(e) => set(f.key, f.type === "number" ? e.target.value : e.target.value)} />
            )}
          </Field>
        ))}
      </div>
    </form>
  );
}
