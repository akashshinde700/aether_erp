"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

type QualityLine = { id: number; parameter: string; expected?: string | null; actual?: string | null; result: string };
type LineValue = { actual: string; result: "PASS" | "FAIL" };

/** Record each inspection line explicitly; the server derives/checks the header. */
export function QualityResultForm({ qcId, lines }: { qcId: number; lines: QualityLine[] }) {
  const router = useRouter();
  const [values, setValues] = useState<Record<number, LineValue>>(() => Object.fromEntries(
    lines.map((line) => [line.id, { actual: line.actual ?? "", result: line.result === "FAIL" ? "FAIL" : "PASS" }]),
  ));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const overall = lines.some((line) => values[line.id]?.result === "FAIL") ? "FAIL" : "PASS";

  function update(id: number, patch: Partial<LineValue>) {
    setValues((current) => ({ ...current, [id]: { ...current[id], ...patch } }));
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    // A recorded result cannot be edited afterwards, so ask once before committing it.
    if (!window.confirm(`Record this check as ${overall}? The result cannot be changed afterwards.`)) return;
    setBusy(true); setError(""); setMessage("");
    try {
      const response = await fetch(`/api/quality/${qcId}/result`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          result: overall,
          lineResults: Object.fromEntries(lines.map((line) => [line.id, values[line.id]])),
        }),
      });
      const data = await response.json().catch(() => ({})) as { error?: string };
      if (!response.ok) throw new Error(data.error ?? "Could not record quality result");
      setMessage(`Quality result recorded as ${overall}.`);
      router.refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not record quality result");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="mt-5 rounded-lg border border-slate-200 p-4">
      <div className="mb-3 flex items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-slate-800">Record parameter results</h3>
          <p className="text-xs text-slate-500">Every line is submitted independently. Overall result: <strong>{overall}</strong></p>
        </div>
        <button type="submit" disabled={busy} className="rounded-md bg-indigo-600 px-3 py-2 text-xs font-medium text-white hover:bg-indigo-700 disabled:opacity-50">
          {busy ? "Saving…" : "Save Quality Result"}
        </button>
      </div>
      <div className="space-y-2">
        {lines.map((line) => (
          <div key={line.id} className="grid gap-2 rounded bg-slate-50 p-3 text-xs md:grid-cols-[1fr_1fr_1fr_110px] md:items-end">
            <div><div className="font-medium text-slate-700">{line.parameter}</div><div className="text-slate-400">Expected: {line.expected ?? "—"}</div></div>
            <label className="text-slate-500">Actual
              <input aria-label={`Actual for ${line.parameter}`} value={values[line.id]?.actual ?? ""} onChange={(event) => update(line.id, { actual: event.target.value })} className="mt-1 w-full rounded border border-slate-200 bg-white px-2 py-1.5 text-slate-800" />
            </label>
            <div className="text-slate-400">Line ID: {line.id}</div>
            <label className="text-slate-500">Result
              <select aria-label={`Result for ${line.parameter}`} value={values[line.id]?.result ?? "PASS"} onChange={(event) => update(line.id, { result: event.target.value === "FAIL" ? "FAIL" : "PASS" })} className="mt-1 w-full rounded border border-slate-200 bg-white px-2 py-1.5 text-slate-800">
                <option value="PASS">PASS</option><option value="FAIL">FAIL</option>
              </select>
            </label>
          </div>
        ))}
      </div>
      {error && <p className="mt-3 rounded bg-rose-50 px-3 py-2 text-xs text-rose-700">{error}</p>}
      {message && <p className="mt-3 rounded bg-emerald-50 px-3 py-2 text-xs text-emerald-700">{message}</p>}
    </form>
  );
}
