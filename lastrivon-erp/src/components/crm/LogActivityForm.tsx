"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Mail, MapPin, MessageCircle, Phone, StickyNote, Users } from "lucide-react";
import { ACTIVITY_TYPES } from "@/lib/crm";
import { Button, cn } from "../ui";
import { crmRequest, errorText } from "./request";

const ICONS = { CALL: Phone, MEETING: Users, EMAIL: Mail, WHATSAPP: MessageCircle, VISIT: MapPin, NOTE: StickyNote } as const;
const SUBJECT_HINT: Record<string, string> = {
  CALL: "Call with", MEETING: "Meeting with", EMAIL: "Email to", WHATSAPP: "WhatsApp to", VISIT: "Visit to", NOTE: "Note about",
};

const inputCls = "w-full rounded-md border-0 bg-white px-3 py-2 text-sm text-slate-900 ring-1 ring-inset ring-slate-300 placeholder:text-slate-400 focus:ring-2 focus:ring-inset focus:ring-indigo-500";

/**
 * Log a touch-point against a lead / deal / contact / customer. A next follow-up date sets
 * the lead's follow-up (leads) or creates a follow-up task (everything else).
 */
export function LogActivityForm({ link, who, followUpHint }: {
  link: { leadId?: number; dealId?: number; contactId?: number; partyId?: number };
  /** name used in the suggested subject, e.g. "Call with Sanjay Mehta" */
  who?: string;
  followUpHint?: string;
}) {
  const router = useRouter();
  const [type, setType] = useState<string>("CALL");
  const [subject, setSubject] = useState("");
  const [notes, setNotes] = useState("");
  const [outcome, setOutcome] = useState("");
  const [at, setAt] = useState("");
  const [followUpAt, setFollowUpAt] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);

  const suggested = who ? `${SUBJECT_HINT[type] ?? ""} ${who}`.trim() : "";

  async function submit(e: FormEvent) {
    e.preventDefault();
    const finalSubject = subject.trim() || suggested;
    if (!finalSubject) { setError("Add a short subject"); return; }
    setBusy(true); setError(""); setSaved(false);
    try {
      await crmRequest("/api/crm-activities", "POST", {
        ...link, type, subject: finalSubject, notes, outcome,
        at: at ? new Date(at).toISOString() : undefined,
        followUpAt: followUpAt || undefined,
      });
      setSubject(""); setNotes(""); setOutcome(""); setAt(""); setFollowUpAt("");
      setSaved(true);
      router.refresh();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="space-y-3" aria-label="Log activity">
      <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="Activity type">
        {ACTIVITY_TYPES.map((t) => {
          const Icon = ICONS[t.value];
          const active = type === t.value;
          return (
            <button key={t.value} type="button" role="radio" aria-checked={active} onClick={() => setType(t.value)}
              className={cn("inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-semibold ring-1 transition",
                active ? "bg-indigo-600 text-white ring-indigo-600" : "bg-white text-slate-600 ring-slate-200 hover:bg-slate-50")}>
              <Icon className="h-3.5 w-3.5" aria-hidden="true" /> {t.label}
            </button>
          );
        })}
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block sm:col-span-2">
          <span className="mb-1 block text-xs font-medium text-slate-600">Subject</span>
          <input value={subject} onChange={(e) => setSubject(e.target.value)} placeholder={suggested || "e.g. Discussed drawing revision"} className={inputCls} maxLength={200} />
        </label>
        <label className="block sm:col-span-2">
          <span className="mb-1 block text-xs font-medium text-slate-600">What happened</span>
          <textarea rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Key points, requirements, objections…" className={inputCls} />
        </label>
        <label className="block">
          <span className="mb-1 block text-xs font-medium text-slate-600">Outcome</span>
          <input value={outcome} onChange={(e) => setOutcome(e.target.value)} placeholder="e.g. Sample requested" className={inputCls} maxLength={500} />
        </label>
        <label className="block">
          <span className="mb-1 block text-xs font-medium text-slate-600">When (blank = now)</span>
          <input type="datetime-local" value={at} onChange={(e) => setAt(e.target.value)} className={inputCls} />
        </label>
        <label className="block">
          <span className="mb-1 block text-xs font-medium text-slate-600">Next follow-up</span>
          <input type="date" value={followUpAt} onChange={(e) => setFollowUpAt(e.target.value)} className={inputCls} />
          {followUpHint && <span className="mt-1 block text-[11px] text-slate-400">{followUpHint}</span>}
        </label>
        <div className="flex items-end justify-end gap-2">
          {saved && !error && <span className="text-xs text-emerald-600">Logged ✓</span>}
          <Button type="submit" disabled={busy}>{busy ? "Saving…" : "Log activity"}</Button>
        </div>
      </div>
      {error && <p className="rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-700 ring-1 ring-rose-200">{error}</p>}
    </form>
  );
}
