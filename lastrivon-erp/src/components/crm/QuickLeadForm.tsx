"use client";

import Link from "next/link";
import { useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { ExternalLink, Plus, Zap } from "lucide-react";
import { LEAD_SOURCES } from "@/lib/crm";
import { EMAIL_REGEX, isPhone } from "@/lib/partyMaster";
import { Button } from "../ui";
import { CrmRequestError, crmRequest, errorText } from "./request";

const inputCls = "w-full rounded-md border-0 bg-white px-2.5 py-1.5 text-sm text-slate-900 ring-1 ring-inset ring-slate-300 placeholder:text-slate-400 focus:ring-2 focus:ring-inset focus:ring-indigo-500";

/**
 * One-line lead capture for phone enquiries: name, company, phone / email, source. Warns
 * about an open lead with the same phone or email (with "add anyway"). The full form has
 * every other field.
 */
export function QuickLeadForm() {
  const router = useRouter();
  const nameRef = useRef<HTMLInputElement>(null);
  const [v, setV] = useState({ name: "", company: "", phone: "", email: "", source: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [duplicate, setDuplicate] = useState<{ id: number; name: string } | null>(null);
  const [added, setAdded] = useState<{ id: number; name: string } | null>(null);
  const set = (k: keyof typeof v) => (e: { target: { value: string } }) => setV((s) => ({ ...s, [k]: e.target.value }));

  async function save(allowDuplicate = false) {
    const name = v.name.trim();
    if (!name) { setError("Enter the contact name"); nameRef.current?.focus(); return; }
    if (!v.phone.trim() && !v.email.trim()) { setError("Give a phone number or an email"); return; }
    if (v.phone.trim() && !isPhone(v.phone.trim())) { setError("Phone: 10-digit mobile or landline with STD code"); return; }
    if (v.email.trim() && !EMAIL_REGEX.test(v.email.trim())) { setError("Enter a valid email address"); return; }
    setBusy(true); setError(""); setDuplicate(null);
    try {
      const res = await crmRequest<{ id: number }>("/api/leads", "POST", {
        name, company: v.company, phone: v.phone, email: v.email, source: v.source || undefined,
        ...(allowDuplicate ? { allowDuplicate: true } : {}),
      });
      setAdded({ id: res.id, name });
      setV({ name: "", company: "", phone: "", email: "", source: v.source });
      router.refresh();
      nameRef.current?.focus();
    } catch (e) {
      if (e instanceof CrmRequestError && e.status === 409 && e.data.duplicate) {
        const d = e.data.duplicate as { id: number; name: string };
        setDuplicate({ id: d.id, name: d.name });
      }
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    void save(false);
  }

  return (
    <form onSubmit={submit} className="mb-4 rounded-xl bg-white p-3 shadow-sm ring-1 ring-slate-200" aria-label="Quick add lead" noValidate>
      <div className="mb-2 flex items-center justify-between gap-2">
        <h2 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-slate-500">
          <Zap className="h-3.5 w-3.5 text-amber-500" aria-hidden="true" /> Quick add
        </h2>
        <Link href="/crm/leads/new" className="text-xs font-medium text-indigo-600 hover:underline">Full form →</Link>
      </div>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-[1.2fr_1.2fr_1fr_1.2fr_1fr_auto]">
        <input ref={nameRef} aria-label="Contact name" placeholder="Contact name *" value={v.name} onChange={set("name")} className={inputCls} maxLength={120} />
        <input aria-label="Company" placeholder="Company" value={v.company} onChange={set("company")} className={inputCls} maxLength={160} />
        <input aria-label="Phone" placeholder="Phone" inputMode="tel" value={v.phone} onChange={set("phone")} className={inputCls} maxLength={20} />
        <input aria-label="Email" placeholder="Email" type="email" value={v.email} onChange={set("email")} className={inputCls} maxLength={160} />
        <select aria-label="Source" value={v.source} onChange={set("source")} className={inputCls}>
          <option value="">Source…</option>
          {LEAD_SOURCES.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
        </select>
        <Button type="submit" disabled={busy} className="justify-center">
          <Plus className="h-4 w-4" aria-hidden="true" /> {busy ? "Adding…" : "Add lead"}
        </Button>
      </div>
      {error && (
        <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-rose-700" role="alert">
          <span>{error}</span>
          {duplicate && (
            <>
              <Link href={`/crm/leads/${duplicate.id}`} className="inline-flex items-center gap-1 font-semibold text-indigo-700 hover:underline">
                Open {duplicate.name} <ExternalLink className="h-3 w-3" />
              </Link>
              <button type="button" onClick={() => void save(true)} disabled={busy} className="font-semibold text-rose-700 underline">Add anyway</button>
            </>
          )}
        </div>
      )}
      {added && !error && (
        <p className="mt-2 text-xs text-emerald-700" role="status">
          Added <Link href={`/crm/leads/${added.id}`} className="font-semibold underline">{added.name}</Link> — log the first call from the lead page.
        </p>
      )}
    </form>
  );
}
