"use client";

import { useEffect, useMemo, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { RefreshCcw } from "lucide-react";
import { Button, Field, Input, Select, Textarea } from "@/components/ui";
import { SearchSelect, type SearchSelectOption } from "@/components/SearchSelect";

export type ReservationFormData = {
  items: { id: number; code: string; name: string; uom: string | null }[];
  warehouses: { id: number; code: string; name: string }[];
  orders: { id: number; number: string; party: string; lines: { itemId: number; open: number }[] }[];
  projects: { id: number; code: string; name: string }[];
};

type RefType = "MANUAL" | "SALES_ORDER" | "PROJECT";

type Availability = {
  physical: number;
  held: number;
  reserved: number;
  atp: number;
  warehouses: { warehouseId: number; code: string; nettable: boolean; atp: number }[];
};

const fmt = (n: number) => n.toLocaleString("en-IN", { maximumFractionDigits: 3 });

/** Hold stock for a sales order, a project or a manual reason (POST /api/stock-reservations). */
export function ReservationForm({ data, initial }: { data: ReservationFormData; initial: { itemId: string; refType: RefType; refId: string } }) {
  const router = useRouter();
  const [itemId, setItemId] = useState(initial.itemId);
  const [warehouseId, setWarehouseId] = useState("");
  const [qty, setQty] = useState("");
  const [refType, setRefType] = useState<RefType>(initial.refType);
  const [refId, setRefId] = useState(initial.refId);
  const [notes, setNotes] = useState("");
  const [allowShort, setAllowShort] = useState(false);
  // The last availability answer and the item it is for; what is shown is derived from it below.
  const [availFor, setAvailFor] = useState<{ itemId: string; avail: Availability | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [touched, setTouched] = useState(false);

  const item = data.items.find((i) => String(i.id) === itemId) ?? null;
  const itemOptions: SearchSelectOption[] = useMemo(
    () => data.items.map((i) => ({ value: i.id, label: `${i.code} · ${i.name}`, sub: i.uom ?? undefined, keywords: `${i.code} ${i.name}` })),
    [data.items],
  );
  const ordersForItem = useMemo(
    () => data.orders.filter((o) => !itemId || o.lines.some((l) => String(l.itemId) === itemId)),
    [data.orders, itemId],
  );
  const order = refType === "SALES_ORDER" ? data.orders.find((o) => String(o.id) === refId) ?? null : null;
  const orderOpen = order && item ? order.lines.filter((l) => l.itemId === item.id).reduce((s, l) => s + l.open, 0) : null;

  // No item: nothing shown. An item whose answer has not arrived yet: loading.
  const avail = itemId && availFor?.itemId === itemId ? availFor.avail : null;
  const loadingAvail = Boolean(itemId) && availFor?.itemId !== itemId;

  useEffect(() => {
    if (!itemId) return;
    const ctl = new AbortController();
    fetch(`/api/stock/availability?itemId=${encodeURIComponent(itemId)}`, { signal: ctl.signal })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => setAvailFor({
        itemId,
        avail: d?.item
          ? {
            physical: d.item.physical, held: d.item.held, reserved: d.item.reserved, atp: d.item.atp,
            warehouses: (d.warehouses ?? []).filter((w: { nettable: boolean }) => w.nettable),
          }
          : null,
      }))
      .catch((e) => {
        if ((e as Error)?.name !== "AbortError") setAvailFor({ itemId, avail: null });
      });
    return () => ctl.abort();
  }, [itemId]);

  const free = avail
    ? Math.max(0, warehouseId ? avail.warehouses.find((w) => String(w.warehouseId) === warehouseId)?.atp ?? 0 : avail.atp)
    : null;
  const qtyNum = Number(qty);
  const errors: Record<string, string> = {};
  if (!itemId) errors.item = "Pick the item to hold";
  if (!qty.trim() || !Number.isFinite(qtyNum) || qtyNum <= 0) errors.qty = "Enter a quantity greater than zero";
  else if (free !== null && qtyNum > free + 0.0005 && !allowShort) errors.qty = `Only ${fmt(free)} is available to promise — lower the quantity or allow a partial hold`;
  else if (orderOpen !== null && qtyNum > orderOpen + 0.0005) errors.qty = `The order still needs only ${fmt(orderOpen)} (some may already be reserved)`;
  if (refType !== "MANUAL" && !refId) errors.ref = refType === "SALES_ORDER" ? "Pick the sales order" : "Pick the project";
  if (refType === "MANUAL" && notes.trim().length < 3) errors.notes = "Say why the stock is held (at least 3 characters)";
  const show = (k: string) => (touched ? errors[k] : "");

  async function submit(e: FormEvent) {
    e.preventDefault();
    setTouched(true);
    if (Object.keys(errors).length) return;
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/stock-reservations", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          itemId: Number(itemId),
          warehouseId: warehouseId ? Number(warehouseId) : null,
          qty: qtyNum,
          refType,
          refId: refType === "MANUAL" ? null : Number(refId),
          notes: notes.trim(),
          allowShort,
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || "Could not hold the stock");
      router.push(`/stock-reservations/${body.id}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not hold the stock");
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="space-y-5 rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200" noValidate>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Item" className="sm:col-span-2">
          <SearchSelect
            value={itemId}
            onChange={(v) => setItemId(v)}
            options={itemOptions}
            placeholder="Search item code or name"
            required
          />
          {show("item") && <p className="mt-1 text-xs text-rose-600">{show("item")}</p>}
        </Field>

        {item && (
          <div className="sm:col-span-2 rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-600 ring-1 ring-slate-200" aria-live="polite">
            {loadingAvail ? (
              <span className="inline-flex items-center gap-1"><RefreshCcw className="h-3 w-3 animate-spin" /> Checking availability…</span>
            ) : avail ? (
              <span>
                In stores <b>{fmt(avail.physical)}</b>
                {avail.held > 0 && <> · held lots <b>{fmt(avail.held)}</b></>}
                {" "}· reserved <b>{fmt(avail.reserved)}</b> · available to promise{" "}
                <b className={avail.atp > 0 ? "text-emerald-700" : "text-rose-700"}>{fmt(avail.atp)}</b> {item.uom ?? ""}
              </span>
            ) : (
              <span>No stock information for this item.</span>
            )}
          </div>
        )}

        <Field label="Store" hint="Leave as any store to hold stock from wherever it is">
          <Select value={warehouseId} onChange={(e) => setWarehouseId(e.target.value)}>
            <option value="">Any store</option>
            {data.warehouses.map((w) => {
              const a = avail?.warehouses.find((x) => x.warehouseId === w.id);
              return <option key={w.id} value={w.id}>{w.code} · {w.name}{a ? ` (available ${fmt(Math.max(0, a.atp))})` : ""}</option>;
            })}
          </Select>
        </Field>

        <Field label={`Quantity${item?.uom ? ` (${item.uom})` : ""}`}>
          <Input type="number" inputMode="decimal" min="0" step="any" value={qty} onChange={(e) => setQty(e.target.value)} aria-invalid={Boolean(show("qty"))} />
          {show("qty") && <p className="mt-1 text-xs text-rose-600">{show("qty")}</p>}
          {free !== null && free > 0 && !qty && (
            <button type="button" className="mt-1 text-xs text-indigo-700 hover:underline" onClick={() => setQty(String(free))}>Use all {fmt(free)} available</button>
          )}
        </Field>

        <Field label="Hold for">
          <Select value={refType} onChange={(e) => { setRefType(e.target.value as RefType); setRefId(""); }}>
            <option value="MANUAL">Manual hold (give a reason)</option>
            <option value="SALES_ORDER">A sales order</option>
            <option value="PROJECT">A project</option>
          </Select>
        </Field>

        {refType === "SALES_ORDER" && (
          <Field label="Sales order" hint={itemId ? "Confirmed orders with this item" : "Pick the item first to narrow the list"}>
            <Select value={refId} onChange={(e) => setRefId(e.target.value)} aria-invalid={Boolean(show("ref"))}>
              <option value="">Select…</option>
              {ordersForItem.map((o) => {
                const open = item ? o.lines.filter((l) => l.itemId === item.id).reduce((s, l) => s + l.open, 0) : null;
                return <option key={o.id} value={o.id}>{o.number} · {o.party}{open !== null ? ` (to dispatch ${fmt(open)})` : ""}</option>;
              })}
            </Select>
            {show("ref") && <p className="mt-1 text-xs text-rose-600">{show("ref")}</p>}
          </Field>
        )}
        {refType === "PROJECT" && (
          <Field label="Project">
            <Select value={refId} onChange={(e) => setRefId(e.target.value)} aria-invalid={Boolean(show("ref"))}>
              <option value="">Select…</option>
              {data.projects.map((p) => <option key={p.id} value={p.id}>{p.code} · {p.name}</option>)}
            </Select>
            {show("ref") && <p className="mt-1 text-xs text-rose-600">{show("ref")}</p>}
          </Field>
        )}

        <Field label={refType === "MANUAL" ? "Reason" : "Notes (optional)"} className="sm:col-span-2">
          <Textarea rows={2} maxLength={500} value={notes} onChange={(e) => setNotes(e.target.value)}
            placeholder={refType === "MANUAL" ? "e.g. Kept aside for the customer's trial batch" : ""} aria-invalid={Boolean(show("notes"))} />
          {show("notes") && <p className="mt-1 text-xs text-rose-600">{show("notes")}</p>}
        </Field>

        <label className="flex items-start gap-2 text-sm text-slate-700 sm:col-span-2">
          <input type="checkbox" className="mt-0.5" checked={allowShort} onChange={(e) => setAllowShort(e.target.checked)} />
          <span>Hold what is available if it is less than the quantity <span className="block text-xs text-slate-500">Otherwise nothing is held when stock is short.</span></span>
        </label>
      </div>

      {error && <p role="alert" className="rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-700 ring-1 ring-rose-200">{error}</p>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="ghost" onClick={() => router.push("/stock-reservations")}>Cancel</Button>
        <Button type="submit" disabled={busy}>{busy ? <RefreshCcw className="h-3.5 w-3.5 animate-spin" /> : null}Hold stock</Button>
      </div>
    </form>
  );
}
