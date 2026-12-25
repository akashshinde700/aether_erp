"use client";

import { useEffect, useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ClipboardCheck, Copy, Pencil, Power, RefreshCcw, Trash2, X } from "lucide-react";
import { Button, Field, Input, Select } from "@/components/ui";
import { QUALITY_STAGES, STAGE_LABELS } from "@/lib/qualityTemplates";

const linkCls = "inline-flex items-center gap-1.5 rounded-md px-3.5 py-2 text-sm font-medium";

/** Template detail actions: edit (new revision), copy, activate / deactivate, delete, start an inspection. */
export function TemplateActions({ id, code, name, stage, isActive, canWrite, canInspect, checkCount }: {
  id: number; code: string; name: string; stage: string; isActive: boolean; canWrite: boolean; canInspect: boolean; checkCount: number;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [warning, setWarning] = useState("");
  const [copyOpen, setCopyOpen] = useState(false);
  const [copyCode, setCopyCode] = useState("");
  const [copyName, setCopyName] = useState(`Copy of ${name}`.slice(0, 150));
  const [copyStage, setCopyStage] = useState(stage);
  const [copyActive, setCopyActive] = useState(false);

  useEffect(() => {
    if (!copyOpen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape" && !busy) setCopyOpen(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [copyOpen, busy]);

  async function post(path: string, body: Record<string, unknown> = {}, method = "POST") {
    const res = await fetch(`/api/quality-templates/${id}${path}`, { method, headers: { "content-type": "application/json" }, body: method === "DELETE" ? undefined : JSON.stringify(body) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Request failed");
    return data;
  }
  async function run(label: string, fn: () => Promise<void>) {
    setBusy(label); setError(""); setWarning("");
    try { await fn(); } catch (e) { setError(e instanceof Error ? e.message : "Request failed"); } finally { setBusy(""); }
  }

  const toggle = () => run("toggle", async () => {
    if (isActive && !window.confirm(`Deactivate ${code}? It will no longer be picked for new inspections; recorded inspections keep it.`)) return;
    const data = await post(isActive ? "/deactivate" : "/activate");
    if (data.warning) setWarning(data.warning);
    router.refresh();
  });
  const remove = () => run("delete", async () => {
    if (!window.confirm(`Delete template ${code}? This cannot be undone.`)) return;
    await post("", {}, "DELETE");
    router.push("/quality-templates");
    router.refresh();
  });
  const copy = (e: FormEvent) => {
    e.preventDefault();
    void run("copy", async () => {
      const data = await post("/copy", { code: copyCode.trim() || null, name: copyName.trim() || null, stage: copyStage, isActive: copyActive });
      setCopyOpen(false);
      router.push(`/quality-templates/${data.id}`);
      router.refresh();
    });
  };

  return (
    <div className="flex flex-wrap items-center gap-2">
      {canInspect && isActive && (
        <Link href={`/quality/new?templateId=${id}`} className={`${linkCls} bg-indigo-600 text-white hover:bg-indigo-700`}><ClipboardCheck className="h-4 w-4" />Start inspection</Link>
      )}
      {canWrite && (
        <>
          <Link href={`/quality-templates/${id}/edit`} className={`${linkCls} bg-white text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50`}><Pencil className="h-4 w-4" />Edit</Link>
          <Button variant="secondary" onClick={() => setCopyOpen(true)} disabled={!!busy}><Copy className="h-4 w-4" />Copy</Button>
          <Button variant="secondary" onClick={toggle} disabled={!!busy}>
            {busy === "toggle" ? <RefreshCcw className="h-4 w-4 animate-spin" /> : <Power className="h-4 w-4" />}{isActive ? "Deactivate" : "Activate"}
          </Button>
          <Button variant="ghost" onClick={remove} disabled={!!busy || checkCount > 0}
            title={checkCount > 0 ? `Used by ${checkCount} inspection${checkCount === 1 ? "" : "s"} — deactivate it instead` : "Delete this template"}>
            <Trash2 className="h-4 w-4" />Delete
          </Button>
        </>
      )}
      <Link href="/quality-templates" className={`${linkCls} text-slate-600 hover:bg-slate-100`}>← Back</Link>
      {error && <span className="basis-full text-xs text-rose-600" role="alert">{error}</span>}
      {warning && <span className="basis-full text-xs text-amber-700">{warning}</span>}

      {copyOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4" role="presentation"
          onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) setCopyOpen(false); }}>
          <form onSubmit={copy} role="dialog" aria-modal="true" aria-labelledby="copy-title" className="w-full max-w-md rounded-xl bg-white shadow-xl ring-1 ring-slate-200">
            <div className="flex items-start justify-between border-b border-slate-100 px-5 py-4">
              <div>
                <h2 id="copy-title" className="text-base font-semibold text-slate-900">Copy {code}</h2>
                <p className="text-xs text-slate-500">All parameters are copied. The copy starts at revision 1.</p>
              </div>
              <button type="button" onClick={() => setCopyOpen(false)} className="rounded p-1 text-slate-400 hover:bg-slate-100" aria-label="Close"><X className="h-4 w-4" /></button>
            </div>
            <div className="space-y-3 px-5 py-4">
              <Field label="New code" hint={`Blank = ${code}-COPY`}>
                <Input value={copyCode} maxLength={30} autoFocus onChange={(e) => setCopyCode(e.target.value.toUpperCase())} placeholder={`${code}-COPY`} />
              </Field>
              <Field label="Name"><Input value={copyName} maxLength={150} onChange={(e) => setCopyName(e.target.value)} /></Field>
              <Field label="Stage">
                <Select value={copyStage} onChange={(e) => setCopyStage(e.target.value)}>
                  {QUALITY_STAGES.map((s) => <option key={s} value={s}>{STAGE_LABELS[s]}</option>)}
                </Select>
              </Field>
              <label className="flex items-center gap-2 text-sm text-slate-700">
                <input type="checkbox" checked={copyActive} onChange={(e) => setCopyActive(e.target.checked)} className="h-4 w-4 rounded border-slate-300" />
                Activate the copy now
              </label>
            </div>
            <div className="flex justify-end gap-2 border-t border-slate-100 px-5 py-3">
              {error && <span className="mr-auto text-xs text-rose-600">{error}</span>}
              <Button variant="ghost" onClick={() => setCopyOpen(false)} disabled={!!busy}>Cancel</Button>
              <Button type="submit" disabled={!!busy}>{busy === "copy" ? <RefreshCcw className="h-4 w-4 animate-spin" /> : <Copy className="h-4 w-4" />}Copy template</Button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
