"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { CircleCheck, Wrench } from "lucide-react";
import { Button } from "@/components/ui";
import { ReasonDialog } from "@/components/ReasonDialog";

/*
 * Round 3 · C7: maintenance is a round-2 stoppage, not a machine status.
 *   Start maintenance → POST /api/downtime { machineId, category: "PLANNED_MAINTENANCE", isPlanned: true, reason }
 *   Maintenance done  → POST /api/downtime/:id/close { actionTaken }
 * The machine then reads "Planned stop" (oee.ts) and the planner refuses it until the stop is closed.
 */

async function postJson(endpoint: string, body: Record<string, unknown>): Promise<void> {
  const res = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const data = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
}

export function MaintenanceActions({ machineId, machineCode, openMaintenanceId, canStart, openOperations }: {
  machineId: number;
  machineCode: string;
  /** The machine's own open PLANNED_MAINTENANCE stoppage. */
  openMaintenanceId: number | null;
  /** No open stoppage on the machine and it is active. */
  canStart: boolean;
  /** Open (not started / in progress) operations planned on this machine. */
  openOperations: number;
}) {
  const router = useRouter();
  const [dialog, setDialog] = useState<"start" | "done" | null>(null);
  const opsNote = openOperations > 0
    ? ` ${openOperations} open operation${openOperations === 1 ? " is" : "s are"} planned on ${machineCode}: move ${openOperations === 1 ? "it" : "them"} to another machine or re-plan after the maintenance.`
    : "";

  return (
    <>
      {openMaintenanceId ? (
        <Button variant="success" onClick={() => setDialog("done")}>
          <CircleCheck className="h-4 w-4" aria-hidden /> <span data-testid="machine-maintenance-done">Maintenance done</span>
        </Button>
      ) : canStart ? (
        <Button variant="secondary" onClick={() => setDialog("start")}>
          <Wrench className="h-4 w-4 text-sky-600" aria-hidden /> <span data-testid="machine-start-maintenance">Start maintenance</span>
        </Button>
      ) : null}

      <ReasonDialog open={dialog === "start"} title={`Start maintenance on ${machineCode}`} label="Maintenance work"
        placeholder="e.g. Annual overhaul, spindle bearing replacement" confirmLabel="Start maintenance" tone="primary" maxLength={300}
        message={`${machineCode} will show as a planned stop and the planner will not schedule work on it until you mark the maintenance done.${opsNote}`}
        onClose={() => setDialog(null)}
        onConfirm={async (reason) => {
          await postJson("/api/downtime", { machineId, category: "PLANNED_MAINTENANCE", isPlanned: true, reason });
          router.refresh();
        }} />

      {openMaintenanceId && (
        <ReasonDialog open={dialog === "done"} title={`Maintenance done on ${machineCode}`} label="Work done" minLength={0} maxLength={1000}
          placeholder="Optional, e.g. Bearings replaced, ways re-scraped, test cut OK" confirmLabel="Mark maintenance done" tone="success"
          message={`${machineCode} will show as running again and the planner can use it from now.`}
          onClose={() => setDialog(null)}
          onConfirm={async (work) => {
            await postJson(`/api/downtime/${openMaintenanceId}/close`, work ? { actionTaken: work } : {});
            router.refresh();
          }} />
      )}
    </>
  );
}
