"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { CheckCheck } from "lucide-react";
import { Button, Input } from "@/components/ui";
import { parseConsumeLines, type ConsumeLine } from "./_consume";

type Line = ConsumeLine;

/**
 * "Mark consumed at bay" with the quantity actually used per line (POST /api/issue-slips/:id/consume
 * {qty: {lineId: qty}}). Each box starts at everything still open on the line; whatever is not
 * consumed goes back to the issuing store. The server re-checks the open quantity and the slip status.
 */
export function IssueSlipConsumeForm({ slipId, number, bay, store, lines, consumption = false }: {
  slipId: number; number: string; bay: string; store: string; lines: Line[];
  /** Round 6: a consumption issue (to a department) — closing it returns the unused stock and reverses its expense. */
  consumption?: boolean;
}) {
  const router = useRouter();
  const [qty, setQty] = useState<Record<number, string>>(() => Object.fromEntries(lines.map((l) => [l.id, String(l.open)])));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  // Every box needs a number: an emptied box is not read as "all of it" (the API's default when a line
  // is left out), since consuming writes the bay stock off and cannot be undone.
  const parsed = useMemo(() => parseConsumeLines(lines, qty), [lines, qty]);
  const invalid = parsed.find((p) => p.bad);
  const goingBack = parsed.filter((p) => p.back > 0);

  async function submit() {
    if (invalid) {
      setError(`${invalid.label}: enter 0 to ${invalid.open}`);
      return;
    }
    const back = goingBack.length ? ` Unused quantity goes back to ${store}: ${goingBack.map((p) => `${p.back} ${p.label}`).join(", ")}.` : "";
    const question = consumption
      ? `Close ${number} with these consumed quantities? It is already expensed to Stores & Consumables.${back}${goingBack.length ? " Their value is taken back out of the expense." : ""}`
      : `Mark ${number} consumed at ${bay}? The consumed bay stock is written off (BAY_CONSUME ledger entries).${back}`;
    if (!window.confirm(question)) return;
    setBusy(true);
    setError("");
    try {
      const res = await fetch(`/api/issue-slips/${slipId}/consume`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ qty: Object.fromEntries(parsed.map((p) => [String(p.id), p.n])) }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data.error || "The slip could not be marked consumed");
        return;
      }
      router.refresh();
    } catch {
      setError("Network error: nothing was posted");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="mt-4 rounded-lg bg-slate-50 p-3 ring-1 ring-slate-200" aria-label={consumption ? "Close the consumption issue" : "Consumption at the bay"}>
      <h4 className="mb-2 text-sm font-semibold text-slate-800">{consumption ? "Consumed by the department" : "Consumed at the bay"}</h4>
      <ul className="grid gap-2 sm:grid-cols-2">
        {parsed.map((p) => (
          <li key={p.id} className="flex items-center gap-2">
            <label className="min-w-0 flex-1 text-sm text-slate-700" htmlFor={`consume-${p.id}`}>
              {p.label}
              <span className="block text-[11px] text-slate-500">Open {p.open}{p.uom ? ` ${p.uom}` : ""}{p.back > 0 ? ` · ${p.back} back to store` : ""}</span>
            </label>
            <Input id={`consume-${p.id}`} type="number" min={0} max={p.open} step="0.001" inputMode="decimal" className="w-28"
              value={qty[p.id] ?? ""} aria-invalid={p.bad} aria-label={`Consumed qty for ${p.label}`}
              onChange={(e) => { setQty((cur) => ({ ...cur, [p.id]: e.target.value })); setError(""); }} />
          </li>
        ))}
      </ul>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button variant="success" size="sm" onClick={submit} disabled={busy || Boolean(invalid)}>
          <CheckCheck className="h-3.5 w-3.5" aria-hidden="true" /> {consumption ? "Close issue" : "Mark consumed at bay"}
        </Button>
        {(error || invalid) && (
          <span role="alert" className="text-xs text-rose-700">{error || (invalid ? `${invalid.label}: enter 0 to ${invalid.open}` : "")}</span>
        )}
      </div>
    </section>
  );
}
