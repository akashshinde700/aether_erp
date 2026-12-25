"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Save, Trash2 } from "lucide-react";
import { Button, Select } from "@/components/ui";
import { errorText, send } from "./send";

/** Delete a record after a confirmation, then go back to its list. */
export function DeleteRecordButton({ endpoint, confirm, redirectTo, label = "Delete" }: {
  endpoint: string; confirm: string; redirectTo: string; label?: string;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function run() {
    if (!window.confirm(confirm)) return;
    setBusy(true);
    setError("");
    try {
      await send(endpoint, "DELETE");
      router.push(redirectTo);
      router.refresh();
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  }
  return (
    <span className="inline-flex items-center gap-2">
      <Button variant="secondary" onClick={run} disabled={busy}><Trash2 className="h-3.5 w-3.5 text-rose-600" aria-hidden /> {label}</Button>
      {error && <span className="text-xs text-rose-600">{error}</span>}
    </span>
  );
}

/** Assign the machine to a work centre (or none). */
export function MachineWorkCenterForm({ machineId, current, workCenters }: {
  machineId: number; current: number | null; workCenters: { id: number; label: string; isActive: boolean }[];
}) {
  const router = useRouter();
  const [value, setValue] = useState(current ? String(current) : "");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  async function save() {
    setBusy(true);
    setMsg(null);
    try {
      await send(`/api/machines/${machineId}/work-center`, "POST", { workCenterId: value ? Number(value) : null });
      setMsg({ ok: true, text: "Saved." });
      router.refresh();
    } catch (e) {
      setMsg({ ok: false, text: errorText(e) });
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Select value={value} onChange={(e) => setValue(e.target.value)} className="w-auto min-w-56" aria-label="Work centre">
        <option value="">No work centre</option>
        {workCenters.map((w) => (
          <option key={w.id} value={w.id} disabled={!w.isActive && String(w.id) !== value}>{w.label}{w.isActive ? "" : " (inactive)"}</option>
        ))}
      </Select>
      <Button size="sm" onClick={save} disabled={busy || value === (current ? String(current) : "")}><Save className="h-3.5 w-3.5" aria-hidden /> Save</Button>
      {msg && <span className={`text-xs ${msg.ok ? "text-emerald-700" : "text-rose-600"}`}>{msg.text}</span>}
    </div>
  );
}
