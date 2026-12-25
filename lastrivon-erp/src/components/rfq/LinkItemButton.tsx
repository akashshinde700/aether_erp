"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Link2, RefreshCcw } from "lucide-react";
import { Button } from "@/components/ui";
import { SearchSelect } from "@/components/SearchSelect";
import { callApi, ErrorNote, Modal } from "./dialogs";

/** Link a free-text RFQ line to the item master (needed before the line can be awarded). */
export function LinkItemButton({ rfqId, lineId, description, items }: {
  rfqId: number;
  lineId: number;
  description: string;
  items: { id: number; code: string; name: string; uom: string | null }[];
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [itemId, setItemId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function save() {
    if (!itemId) { setError("Choose the item"); return; }
    setBusy(true);
    setError("");
    const res = await callApi(`/api/rfqs/${rfqId}/lines/${lineId}/link-item`, "POST", { itemId: Number(itemId) });
    setBusy(false);
    if (!res.ok) { setError(res.data?.error || "Could not link the item"); return; }
    setOpen(false);
    router.refresh();
  }

  return (
    <>
      <Button size="sm" variant="ghost" onClick={() => { setError(""); setOpen(true); }}><Link2 className="h-3.5 w-3.5" />Link item</Button>
      <Modal open={open} title="Link line to an item" onClose={() => { if (!busy) setOpen(false); }}
        footer={(
          <>
            <Button variant="ghost" onClick={() => setOpen(false)} disabled={busy}>Back</Button>
            <Button onClick={save} disabled={busy}>{busy && <RefreshCcw className="h-3.5 w-3.5 animate-spin" />}Link item</Button>
          </>
        )}>
        <div className="space-y-3">
          <p>“{description}” has no item yet. Purchase orders need an item, so link it before awarding this line.</p>
          <SearchSelect value={itemId} onChange={(v) => setItemId(v)} label="Item" placeholder="Search items…"
            options={items.map((i) => ({ value: i.id, label: `${i.code} · ${i.name}`, sub: i.uom ?? undefined }))} />
          <ErrorNote>{error}</ErrorNote>
        </div>
      </Modal>
    </>
  );
}
