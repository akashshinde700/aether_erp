import { DataTable } from "@/components/DataTable";
import { fmtDuration, fmtPct, longDayLabel } from "@/lib/oee";
import { NumCell, OeeChip, PctCell } from "./bits";

export type LogListRow = {
  id: number;
  date: string;
  shift: { code: string } | null;
  machine: { code: string; name: string } | null;
  workCenter: { code: string } | null;
  jobcard: { number: string } | null;
  operation: { sequence: number; processName: string } | null;
  operator: { name: string } | null;
  plannedMinutes: number;
  runMinutes: number;
  idealCycleSeconds: number;
  totalQty: number;
  goodQty: number;
  rejectQty: number;
  availability: number | null;
  performance: number | null;
  quality: number | null;
  oee: number | null;
};

/** Production logs as a searchable, exportable table (shared by /downtime/logs, /oee/logs and machine pages). */
export function ProductionLogList({ rows, emptyAction, pageSize = 25, compact = false }: {
  rows: LogListRow[]; emptyAction?: { href: string; label: string }; pageSize?: number; compact?: boolean;
}) {
  const machineLabel = (r: LogListRow) => (r.machine ? `${r.machine.code} · ${r.machine.name}` : r.workCenter ? `${r.workCenter.code} (whole centre)` : "-");
  const data = rows.map((r) => ({
    id: r.id,
    date: longDayLabel(r.date),
    day: r.date,
    shift: r.shift?.code ?? "-",
    machine: machineLabel(r),
    job: r.jobcard ? `${r.jobcard.number}${r.operation ? ` / ${r.operation.sequence} ${r.operation.processName}` : ""}` : "-",
    operator: r.operator?.name ?? "-",
    planned: <NumCell>{fmtDuration(r.plannedMinutes)}</NumCell>,
    run: <NumCell>{fmtDuration(r.runMinutes)}</NumCell>,
    cycle: <NumCell muted={!r.idealCycleSeconds}>{r.idealCycleSeconds ? `${r.idealCycleSeconds} s` : "—"}</NumCell>,
    total: <NumCell>{r.totalQty.toLocaleString("en-IN")}</NumCell>,
    reject: <NumCell muted={!r.rejectQty}>{r.rejectQty.toLocaleString("en-IN")}</NumCell>,
    availability: <PctCell value={r.availability} />,
    performance: <PctCell value={r.performance} />,
    quality: <PctCell value={r.quality} />,
    oee: <span className="block text-right"><OeeChip value={r.oee} showBand={false} /></span>,
    oeePct: fmtPct(r.oee),
  }));
  const columns = [
    { key: "date", label: "Date" },
    { key: "shift", label: "Shift" },
    ...(compact ? [] : [{ key: "machine", label: "Machine", type: "strong" as const }]),
    { key: "job", label: "Jobcard / operation" },
    ...(compact ? [] : [{ key: "operator", label: "Operator" }]),
    { key: "planned", label: "Planned" },
    { key: "run", label: "Run" },
    ...(compact ? [] : [{ key: "cycle", label: "Ideal cycle" }]),
    { key: "total", label: "Total" },
    { key: "reject", label: "Rejects" },
    { key: "availability", label: "Avail." },
    { key: "performance", label: "Perf." },
    { key: "quality", label: "Quality" },
    { key: "oee", label: "OEE", exportKey: "oeePct" },
  ];
  return (
    <DataTable rows={data} columns={columns} searchKeys={["date", "shift", "machine", "job", "operator"]} pageSize={pageSize}
      rowHrefPattern="/downtime/logs/" exportName="production-logs" dateRangeKey={compact ? undefined : "day"}
      emptyText="No production logged in this period." emptyAction={emptyAction} />
  );
}
