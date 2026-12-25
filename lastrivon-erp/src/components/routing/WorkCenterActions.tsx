"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Power, RefreshCcw, Trash2 } from "lucide-react";
import { Button } from "@/components/ui";
import { sendJson, warningsOf } from "./http";

/** Activate / deactivate / delete buttons of the work-center detail page (writers only). */
export function WorkCenterActions({ id, code, isActive, deletable, usageNote }: {
  id: number;
  code: string;
  isActive: boolean;
  /** False when routings, jobcard operations, logs or shifts reference it (the API refuses with 409). */
  deletable: boolean;
  usageNote?: string;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [warnings, setWarnings] = useState<string[]>([]);

  async function toggle() {
    const msg = isActive
      ? `Deactivate ${code}? It can no longer be chosen in routings; open work already planned here stays on the capacity plan.`
      : `Activate ${code} again?`;
    if (!window.confirm(msg)) return;
    setBusy("toggle"); setError(""); setWarnings([]);
    try {
      const res = await sendJson(`/api/work-centers/${id}`, "PUT", { isActive: !isActive });
      setWarnings(warningsOf(res));
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Action failed");
    } finally {
      setBusy("");
    }
  }

  async function remove() {
    if (!window.confirm(`Delete work center ${code} permanently? This cannot be undone.`)) return;
    setBusy("delete"); setError("");
    try {
      await sendJson(`/api/work-centers/${id}`, "DELETE");
      router.push("/work-centers");
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Delete failed");
      setBusy("");
    }
  }

  return (
    <div className="flex flex-col items-end gap-1">
      <div className="flex flex-wrap items-center gap-2">
        <Button variant={isActive ? "secondary" : "success"} onClick={toggle} disabled={busy !== ""}>
          {busy === "toggle" ? <RefreshCcw className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Power className="h-4 w-4" aria-hidden="true" />}
          {isActive ? "Deactivate" : "Activate"}
        </Button>
        {deletable ? (
          <Button variant="danger" onClick={remove} disabled={busy !== ""}>
            {busy === "delete" ? <RefreshCcw className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Trash2 className="h-4 w-4" aria-hidden="true" />}
            Delete
          </Button>
        ) : null}
      </div>
      {!deletable && usageNote && <span className="text-[11px] text-slate-400">{usageNote}</span>}
      {error && <span role="alert" className="text-xs text-rose-600">{error}</span>}
      {warnings.map((w) => <span key={w} className="max-w-md text-right text-xs text-amber-700">{w}</span>)}
    </div>
  );
}
