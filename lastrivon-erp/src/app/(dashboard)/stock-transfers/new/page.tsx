import { requirePageAccess } from "@/lib/scoping";
import { posInt } from "@/lib/api";
import { todayISO } from "@/lib/format";
import { TransferForm } from "../_components/TransferForm";
import { loadTransferFormData } from "../_components/loadFormData";
import { TRANSFER_REASON_MAX } from "../_meta";

export const dynamic = "force-dynamic";

/**
 * New stock transfer. Prefill from the query string (links from a store, an item, a work order or a
 * shortage): `from` / `to` (store id or code), `itemId` (id or code) with `qty`, `jobcardId`,
 * `projectId`, `reason`.
 */
export default async function NewStockTransferPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requirePageAccess("stock-transfers", "write");
  const sp = await searchParams;
  const one = (k: string) => String((Array.isArray(sp[k]) ? sp[k]?.[0] : sp[k]) ?? "").trim();
  const data = await loadTransferFormData(user);

  const whId = (raw: string) => {
    if (!raw) return "";
    const byId = posInt(raw);
    const w = data.warehouses.find((x) => (byId ? x.id === byId : x.code.toUpperCase() === raw.toUpperCase()));
    return w && w.kind !== "WIP" ? String(w.id) : "";
  };
  const itemRaw = one("itemId") || one("item");
  const itemById = posInt(itemRaw);
  const item = itemRaw
    ? data.items.find((i) => (itemById ? i.id === itemById : i.code.toUpperCase() === itemRaw.toUpperCase())) ?? null
    : null;
  const qtyNum = Number(one("qty"));
  const qty = Number.isFinite(qtyNum) && qtyNum > 0 ? String(Math.round(qtyNum * 1000) / 1000) : "";
  const jobcardId = posInt(one("jobcardId"));
  const jobcard = jobcardId ? data.jobcards.find((j) => j.id === jobcardId) ?? null : null;
  const projectId = posInt(one("projectId")) ?? jobcard?.projectId ?? null;
  const project = projectId ? data.projects.find((p) => p.id === projectId) ?? null : null;

  return (
    <TransferForm
      mode="create"
      initial={{
        fromWarehouseId: whId(one("from") || one("fromWarehouseId")),
        toWarehouseId: whId(one("to") || one("toWarehouseId")),
        date: todayISO(),
        reason: one("reason").slice(0, TRANSFER_REASON_MAX),
        projectId: project ? String(project.id) : "",
        jobcardId: jobcard ? String(jobcard.id) : "",
        lines: item && !item.tracked ? [{ itemId: String(item.id), qty, notes: "" }] : [],
      }}
      {...data}
    />
  );
}
