import { MRP_RUN_STEPS, MRP_SOURCE_LABEL, type MrpPegSource } from "@/lib/mrp";

/** Labels shared by the MRP pages (client-safe). */
export const MRP_RUN_STATUS_LABEL: Record<string, string> = {
  DRAFT: "Draft",
  COMPLETED: "Completed",
  FIRMED: "Firmed",
  CANCELLED: "Cancelled",
};

export const MRP_LINE_STATUS_LABEL: Record<string, string> = {
  OPEN: "Open",
  CONVERTED: "Converted",
  IGNORED: "Ignored",
};

export const MRP_STEPS = MRP_RUN_STEPS;

export function sourceLabel(source: string): string {
  return MRP_SOURCE_LABEL[source as MrpPegSource] ?? source;
}

export const MRP_DEMAND_SOURCES = [
  { key: "includeSalesOrders", label: "Open sales orders", hint: "Confirmed / processing orders: ordered − dispatched (incl. approval challans)" },
  { key: "includeMinStock", label: "Min stock", hint: "Replenish items whose projected stock falls below the minimum (to max stock when set)" },
  { key: "includeForecast", label: "Saved forecasts", hint: "Forecast lines dated inside the horizon; consumed by sales orders of the same item" },
] as const;

export const MRP_SUPPLY_SOURCES = [
  { key: "includeOpenPOs", label: "Open purchase orders", hint: "Draft, pending, approved and partly received POs: ordered − received" },
  { key: "includeRequisitions", label: "Unordered requisitions", hint: "Pending-approval and approved requisitions not yet on a PO" },
  { key: "includeWip", label: "Work in progress", hint: "Open jobcards and production batches: ordered − produced, and the material they still need" },
] as const;
