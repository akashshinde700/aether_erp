"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui";

/**
 * Deactivate / reactivate a warehouse (PUT /api/warehouses/:id {isActive}). Deactivation is offered
 * only when nothing blocks it; the server re-checks (409) in case stock moved meanwhile.
 */
export function WarehouseStatusAction({
  id, code, isActive, blockers, systemReason,
}: { id: number; code: string; isActive: boolean; blockers: string[]; systemReason: string | null }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const blocked = isActive && (!!systemReason || blockers.length > 0);

  async function run() {
    const question = isActive
      ? `Deactivate ${code}? It disappears from warehouse pickers on new documents; its history stays. You can reactivate it later.`
      : `Reactivate ${code}? It becomes available on new documents again.`;
    if (!window.confirm(question)) return;
    setBusy(true);
    setError("");
    try {
      const res = await fetch(`/api/warehouses/${id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ isActive: !isActive }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Request failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-2">
      {error && <p className="rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-700 ring-1 ring-rose-200" role="alert">{error}</p>}
      {blocked ? (
        <div className="rounded-md bg-amber-50 px-3 py-2 text-xs leading-5 text-amber-800 ring-1 ring-amber-200">
          <div className="font-semibold">This warehouse cannot be deactivated yet</div>
          {systemReason ? <div>{systemReason}</div> : (
            <ul className="list-disc pl-4">{blockers.map((b) => <li key={b}>{b}</li>)}</ul>
          )}
        </div>
      ) : null}
      <Button variant={isActive ? "danger" : "success"} size="sm" disabled={busy || blocked} onClick={run}>
        {busy ? "Saving…" : isActive ? "Deactivate warehouse" : "Reactivate warehouse"}
      </Button>
    </div>
  );
}
