"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { AlertTriangle, ExternalLink } from "lucide-react";
import { Button, cn } from "../ui";
import { EMAIL_REGEX, isPhone } from "@/lib/partyMaster";
import { leadStatusLabel } from "@/lib/crm";
import { Combo, type ComboOption } from "./Combo";
import { CrmRequestError, crmRequest } from "./request";

export type CrmFieldType = "text" | "email" | "tel" | "number" | "date" | "select" | "textarea" | "combo" | "checkbox";

export type CrmField = {
  key: string;
  label: string;
  type: CrmFieldType;
  /** select / combo choices; a select gets a leading "—" choice unless required. */
  options?: ComboOption[];
  required?: boolean;
  placeholder?: string;
  hint?: string;
  /** grid columns to span (of 3 on wide screens) */
  span?: 1 | 2 | 3;
  rows?: number;
  min?: number;
  max?: number;
  step?: string;
  maxLength?: number;
  autoFocus?: boolean;
  /** select / combo: only show options whose `group` equals this other field's value (e.g. contacts of the chosen customer). */
  filterBy?: string;
  /** checkbox: text next to the box */
  checkboxLabel?: string;
};

export type CrmSection = { title: string; description?: string; fields: CrmField[] };

type Values = Record<string, string | boolean>;

type Matches = {
  leads: { id: number; name: string; company: string | null; status: string; ownerName: string | null; matchedOn: string }[];
  parties: { id: number; name: string; sub: string | null; matchedOn: string }[];
  contacts: { id: number; name: string; sub: string | null; matchedOn: string }[];
};

const inputCls = "w-full rounded-md border-0 bg-white px-3 py-2 text-sm text-slate-900 ring-1 ring-inset placeholder:text-slate-400 focus:ring-2 focus:ring-inset focus:ring-indigo-500";

/**
 * CRM create / edit form: sectioned layout, searchable pickers, inline validation, and
 * (for leads) a live "already in CRM?" check on phone / email. POSTs or PUTs JSON to
 * `endpoint`, then opens `successHref` (`{id}` is replaced by the saved record id).
 */
export function CrmForm({
  title, subtitle, endpoint, method = "POST", sections, initial, successHref, cancelHref, submitLabel = "Save",
  extraBody, derive, duplicateCheck, aside,
}: {
  title: string; subtitle?: string; endpoint: string; method?: "POST" | "PUT"; sections: CrmSection[];
  initial?: Record<string, string | number | boolean | null | undefined>; successHref: string; cancelHref: string; submitLabel?: string;
  extraBody?: Record<string, unknown>;
  /** e.g. { from: "stage", to: "probability", map: { NEW_LEAD: "10", … } } — fills `to` until the user edits it */
  derive?: { from: string; to: string; map: Record<string, string> };
  /** live duplicate check against open leads, customers and contacts (lead forms) */
  duplicateCheck?: { excludeId?: number };
  aside?: ReactNode;
}) {
  const router = useRouter();
  const fields = useMemo(() => sections.flatMap((s) => s.fields), [sections]);
  const [values, setValues] = useState<Values>(() => {
    const v: Values = {};
    for (const f of fields) {
      const raw = initial?.[f.key];
      v[f.key] = f.type === "checkbox" ? raw === true || raw === "true" : raw === null || raw === undefined ? "" : String(raw);
    }
    return v;
  });
  const [touched, setTouched] = useState<Record<string, boolean>>({});
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [duplicate, setDuplicate] = useState<{ id: number; name: string } | null>(null);
  const [saved, setSaved] = useState(false);
  const [lastMatches, setMatches] = useState<Matches | null>(null);
  const checkSeq = useRef(0);

  function set(key: string, value: string | boolean) {
    setValues((s) => {
      const next: Values = { ...s, [key]: value };
      if (derive && key === derive.from && !touched[derive.to] && typeof value === "string" && derive.map[value] !== undefined) {
        next[derive.to] = derive.map[value];
      }
      // Clear dependent pickers whose option no longer fits the new parent value.
      for (const f of fields) {
        if (f.filterBy === key && next[f.key]) {
          const opt = f.options?.find((o) => o.value === next[f.key]);
          if (opt && opt.group && opt.group !== value) next[f.key] = "";
        }
      }
      return next;
    });
    setTouched((t) => ({ ...t, [key]: true }));
    if (fieldErrors[key]) setFieldErrors((e) => { const n = { ...e }; delete n[key]; return n; });
  }

  // Live duplicate check (debounced) on phone / alternate phone / email.
  const phone = String(values.phone ?? "");
  const altPhone = String(values.altPhone ?? "");
  const email = String(values.email ?? "");
  const checkable = !!duplicateCheck && ((phone + altPhone).replace(/\D/g, "").length >= 6 || EMAIL_REGEX.test(email));
  // Hide results from an earlier check once the identifying fields are cleared.
  const matches = checkable ? lastMatches : null;
  useEffect(() => {
    if (!duplicateCheck || !checkable) return;
    const seq = ++checkSeq.current;
    const t = window.setTimeout(async () => {
      const qs = new URLSearchParams();
      if (phone) qs.set("phone", phone);
      if (altPhone) qs.set("altPhone", altPhone);
      if (EMAIL_REGEX.test(email)) qs.set("email", email);
      if (duplicateCheck.excludeId) qs.set("excludeId", String(duplicateCheck.excludeId));
      try {
        const res = await crmRequest<Matches>(`/api/crm-duplicates?${qs}`, "GET");
        if (seq === checkSeq.current) setMatches(res);
      } catch {
        if (seq === checkSeq.current) setMatches(null);
      }
    }, 500);
    return () => window.clearTimeout(t);
  }, [duplicateCheck, checkable, phone, altPhone, email]);

  function validate(): boolean {
    const errs: Record<string, string> = {};
    for (const f of fields) {
      const v = values[f.key];
      const s = typeof v === "string" ? v.trim() : "";
      if (f.required && f.type !== "checkbox" && !s) errs[f.key] = `${f.label} is required`;
      else if (s && f.type === "email" && !EMAIL_REGEX.test(s)) errs[f.key] = "Enter a valid email address";
      else if (s && f.type === "tel" && !isPhone(s)) errs[f.key] = "10-digit mobile or landline with STD code";
      else if (s && f.type === "number" && (!Number.isFinite(Number(s)) || (f.min !== undefined && Number(s) < f.min) || (f.max !== undefined && Number(s) > f.max))) {
        errs[f.key] = f.min !== undefined && f.max !== undefined ? `Enter a number from ${f.min} to ${f.max}` : "Enter a valid number";
      }
    }
    setFieldErrors(errs);
    const first = Object.keys(errs)[0];
    if (first) document.getElementById(`crm-f-${first}`)?.focus();
    return !first;
  }

  async function save(allowDuplicate = false) {
    if (!validate()) return;
    setBusy(true); setError(""); setDuplicate(null);
    try {
      const payload: Record<string, unknown> = { ...values, ...(extraBody ?? {}) };
      if (allowDuplicate) payload.allowDuplicate = true;
      const data = await crmRequest<{ id?: number }>(endpoint, method, payload);
      const id = data.id ?? "";
      const target = successHref.replace("{id}", String(id));
      router.push(target);
      router.refresh();
      // Saving in place (same URL) keeps this form mounted: re-enable it and confirm. Elsewhere it
      // stays disabled until the next page replaces it, so a double click can't save twice.
      if (target === window.location.pathname) {
        setBusy(false);
        setSaved(true);
        window.setTimeout(() => setSaved(false), 3000);
      }
    } catch (e) {
      if (e instanceof CrmRequestError && e.status === 409 && e.data.duplicate) {
        const d = e.data.duplicate as { id: number; name: string };
        setDuplicate({ id: d.id, name: d.name });
      }
      setError(e instanceof Error ? e.message : "Save failed");
      setBusy(false);
    }
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    void save(false);
  }

  const optionsFor = (f: CrmField): ComboOption[] => {
    const opts = f.options ?? [];
    if (!f.filterBy) return opts;
    const parent = values[f.filterBy];
    return parent ? opts.filter((o) => !o.group || o.group === parent) : opts;
  };

  const hasMatches = matches && (matches.leads.length || matches.parties.length || matches.contacts.length);

  return (
    <form onSubmit={submit} noValidate>
      <div className="mb-5 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900">{title}</h1>
          {subtitle && <p className="mt-0.5 text-sm text-slate-500">{subtitle}</p>}
        </div>
        <div className="flex items-center gap-2">
          <Button variant="secondary" onClick={() => router.push(cancelHref)}>Cancel</Button>
          <Button type="submit" disabled={busy}>{busy ? "Saving…" : submitLabel}</Button>
        </div>
      </div>

      {error && (
        <div className="mb-4 rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-700 ring-1 ring-rose-200" role="alert">
          <p>{error}</p>
          {duplicate && (
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <Link href={`/crm/leads/${duplicate.id}`} className="inline-flex items-center gap-1 rounded-md bg-white px-2.5 py-1 text-xs font-semibold text-indigo-700 ring-1 ring-indigo-200 hover:bg-indigo-50">
                Open existing lead <ExternalLink className="h-3 w-3" />
              </Link>
              <button type="button" onClick={() => void save(true)} disabled={busy}
                className="rounded-md bg-white px-2.5 py-1 text-xs font-semibold text-rose-700 ring-1 ring-rose-200 hover:bg-rose-100">
                Create anyway
              </button>
            </div>
          )}
        </div>
      )}

      <div className={cn("grid gap-5", aside ? "lg:grid-cols-[1fr_18rem]" : "")}>
        <div className="space-y-5">
          {sections.map((sec) => (
            <section key={sec.title} className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200" aria-label={sec.title}>
              <div className="border-b border-slate-100 px-5 py-3">
                <h2 className="text-sm font-semibold text-slate-800">{sec.title}</h2>
                {sec.description && <p className="mt-0.5 text-xs text-slate-500">{sec.description}</p>}
              </div>
              <div className="grid grid-cols-1 gap-x-5 gap-y-4 p-5 sm:grid-cols-2 lg:grid-cols-3">
                {sec.fields.map((f) => {
                  const err = fieldErrors[f.key];
                  const span = f.span === 3 ? "sm:col-span-2 lg:col-span-3" : f.span === 2 ? "sm:col-span-2" : "";
                  const ring = err ? "ring-rose-400" : "ring-slate-300";
                  const id = `crm-f-${f.key}`;
                  if (f.type === "checkbox") {
                    return (
                      <label key={f.key} className={cn("flex items-start gap-2 pt-5", span)}>
                        <input id={id} type="checkbox" checked={values[f.key] === true} onChange={(e) => set(f.key, e.target.checked)}
                          className="mt-0.5 h-4 w-4 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500" />
                        <span>
                          <span className="block text-sm font-medium text-slate-700">{f.label}</span>
                          {f.checkboxLabel && <span className="block text-xs text-slate-500">{f.checkboxLabel}</span>}
                        </span>
                      </label>
                    );
                  }
                  const value = String(values[f.key] ?? "");
                  return (
                    <label key={f.key} className={cn("block", span)} htmlFor={f.type === "combo" ? id : undefined}>
                      <span className="mb-1 block text-xs font-medium text-slate-600">{f.label}{f.required ? " *" : ""}</span>
                      {f.type === "combo" ? (
                        <Combo id={id} value={value} onChange={(v) => set(f.key, v)} options={optionsFor(f)} invalid={!!err}
                          placeholder={f.placeholder ?? "Type to search…"} autoFocus={f.autoFocus} ariaLabel={f.label} />
                      ) : f.type === "select" ? (
                        <select id={id} value={value} onChange={(e) => set(f.key, e.target.value)} className={cn(inputCls, ring)} autoFocus={f.autoFocus}>
                          {!f.required && <option value="">—</option>}
                          {f.required && !value && <option value="" disabled>Select…</option>}
                          {optionsFor(f).map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                        </select>
                      ) : f.type === "textarea" ? (
                        <textarea id={id} rows={f.rows ?? 3} value={value} placeholder={f.placeholder} maxLength={f.maxLength} autoFocus={f.autoFocus}
                          onChange={(e) => set(f.key, e.target.value)} className={cn(inputCls, ring)} />
                      ) : (
                        <input id={id} type={f.type} value={value} placeholder={f.placeholder} maxLength={f.maxLength} autoFocus={f.autoFocus}
                          min={f.min} max={f.max} step={f.type === "number" ? (f.step ?? "any") : undefined}
                          inputMode={f.type === "tel" ? "tel" : f.type === "number" ? "decimal" : undefined}
                          onChange={(e) => set(f.key, e.target.value)} className={cn(inputCls, ring)} />
                      )}
                      {err ? <span className="mt-1 block text-[11px] text-rose-600">{err}</span>
                        : f.hint ? <span className="mt-1 block text-[11px] text-slate-400">{f.hint}</span> : null}
                    </label>
                  );
                })}
              </div>
              {duplicateCheck && hasMatches && sec.fields.some((f) => ["phone", "email", "altPhone"].includes(f.key)) ? (
                <MatchesPanel matches={matches!} />
              ) : null}
            </section>
          ))}
          <div className="flex items-center justify-end gap-2">
            {saved && <span className="text-xs font-medium text-emerald-600" role="status">Saved ✓</span>}
            <Button variant="secondary" onClick={() => router.push(cancelHref)}>Cancel</Button>
            <Button type="submit" disabled={busy}>{busy ? "Saving…" : submitLabel}</Button>
          </div>
        </div>
        {aside && <aside className="space-y-4">{aside}</aside>}
      </div>
    </form>
  );
}

function MatchesPanel({ matches }: { matches: Matches }) {
  return (
    <div className="mx-5 mb-5 rounded-lg bg-amber-50 px-3 py-2.5 text-xs text-amber-900 ring-1 ring-amber-200" role="status">
      <p className="flex items-center gap-1.5 font-semibold"><AlertTriangle className="h-3.5 w-3.5" /> Already in the system with this phone / email</p>
      <ul className="mt-1.5 space-y-1">
        {matches.leads.map((l) => (
          <li key={`l${l.id}`}>
            Open lead <Link className="font-semibold text-indigo-700 hover:underline" href={`/crm/leads/${l.id}`}>{l.name}{l.company ? ` (${l.company})` : ""}</Link>
            {" "}— {leadStatusLabel(l.status)}{l.ownerName ? `, owner ${l.ownerName}` : ""} · same {l.matchedOn}
          </li>
        ))}
        {matches.parties.map((p) => (
          <li key={`p${p.id}`}>
            Customer / supplier <Link className="font-semibold text-indigo-700 hover:underline" href={`/parties/${p.id}`}>{p.name}</Link>
            {p.sub ? ` — ${p.sub}` : ""} · same {p.matchedOn}
          </li>
        ))}
        {matches.contacts.map((c) => (
          <li key={`c${c.id}`}>
            Contact <Link className="font-semibold text-indigo-700 hover:underline" href={`/crm/contacts/${c.id}`}>{c.name}</Link>
            {c.sub ? ` at ${c.sub}` : ""} · same {c.matchedOn}
          </li>
        ))}
      </ul>
    </div>
  );
}
