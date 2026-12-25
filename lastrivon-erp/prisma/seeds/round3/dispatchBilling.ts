import type { SessionUser } from "../../../src/lib/auth";
import { dispatchChallan } from "../../../src/server/api/fulfilment";
import { createDoc } from "../../../src/server/api/documents";
import { dispatchInvoiceDraft, issueInvoice } from "../../../src/server/api/dispatchBilling";
import { allocateLotsTx, allocationView } from "../../../src/server/api/lots";
import type { SeedCtx } from "../types";

/**
 * Round 3 · B9b invoiceFromDispatch demo rows, created through the real logic so numbers, GST,
 * journals, claims and audit rows match what the app writes:
 *  - the B9a seeded draft dispatch challan (5 cleared to ship after its pre-dispatch inspection) is
 *    dispatched, and its lot-tracked lines get their lots (FEFO), as stores would allocate them at
 *    /lots/allocate, so the demo starts with the lots and the stock ledger in line;
 *  - an invoice is raised from it for 3 of the 5 (lines tied to the challan line) and issued, so the
 *    challan shows 3 invoiced and "Dispatched, not billed" lists the other 2.
 * Fictional data only. Idempotent: keyed on the invoice note (billing) and on what is still
 * unallocated (lots).
 */
const DISPATCH_MARKER = "Demo: inspected before dispatch (round 3)";
const INVOICE_NOTE = "Demo: billed from dispatch challan (round 3)";

async function sessionUser(ctx: SeedCtx, email: string): Promise<SessionUser> {
  const u = await ctx.prisma.user.findUniqueOrThrow({ where: { email } });
  return { id: u.id, email: u.email, name: u.name, role: u.role, departmentId: u.departmentId ?? null };
}

async function bodyOf(res: Response | null, what: string): Promise<Record<string, unknown>> {
  if (!res) throw new Error(`${what}: no response`);
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error(`${what}: ${res.status} ${String(body.error ?? "")}`);
  return body;
}

/**
 * Allocates the lots a dispatched challan still needs, FEFO, through the real allocation logic
 * (POST /lots/allocate): only each line's remaining quantity, so a second run changes nothing.
 */
async function allocateDispatchLots(ctx: SeedCtx, dcId: number, user: SessionUser): Promise<void> {
  await ctx.prisma.$transaction(async (tx) => {
    const view = await allocationView("DISPATCH", dcId, user, tx);
    if (!view.doc.allocatable) return;
    const lines: { itemId: number; warehouseId: number; lotId: number; qty: number; serialIds: number[] }[] = [];
    for (const line of view.lines) {
      if (line.remaining <= 0) continue;
      for (const c of line.candidates) {
        if (!c.pickable || c.suggested <= 0) continue;
        const serialIds = line.serialTracked ? c.serials.slice(0, Math.round(c.suggested)).map((x) => x.id) : [];
        lines.push({ itemId: line.itemId, warehouseId: line.warehouseId, lotId: c.lotId, qty: c.suggested, serialIds });
      }
    }
    if (lines.length) await allocateLotsTx(tx, { refType: "DISPATCH", refId: dcId, lines, warrantyMonths: null, remarks: "Allocated FEFO after dispatch" }, user);
  }, { timeout: 120_000, maxWait: 20_000 });
}

export async function seedR3DispatchBilling(ctx: SeedCtx): Promise<void> {
  const { prisma } = ctx;
  const dc = await prisma.dispatchChallan.findFirst({
    where: { notes: DISPATCH_MARKER },
    include: { lines: { orderBy: { id: "asc" }, include: { item: { select: { saleRate: true, gstRate: true } } } } },
  });
  if (!dc || !dc.lines.length) return;
  const billed = await prisma.salesInvoice.findFirst({ where: { notes: { startsWith: INVOICE_NOTE } }, select: { id: true } });
  try {
    const staff = await sessionUser(ctx, "staff@shreeforge.example.com");
    if (dc.status === "DRAFT") await bodyOf(await dispatchChallan(dc.id, staff), `dispatch ${dc.number}`);
    try {
      await allocateDispatchLots(ctx, dc.id, staff);
    } catch (err) {
      console.warn(`  dispatch-billing seed: lots for ${dc.number} not allocated — ${err instanceof Error ? err.message : String(err)}`);
    }
    if (billed) return;
    // The challan's own billing draft: the order line's rate and GST when it ships an order, else the item's.
    const billingDraft = await dispatchInvoiceDraft(dc.id, prisma);
    const first = billingDraft?.lines[0];
    if (!first) return;
    const qty = Math.min(3, first.qty);
    const rate = first.rate > 0 ? first.rate : Number(dc.lines.find((l) => l.id === first.dispatchLineId)?.item.saleRate ?? 0) || 1000;
    const created = await bodyOf(await createDoc("invoices", {
      partyId: dc.partyId,
      date: dc.date.toISOString().slice(0, 10),
      dispatchId: dc.id,
      ...(billingDraft.preview.salesOrderId ? { salesOrderId: billingDraft.preview.salesOrderId } : {}),
      notes: `${INVOICE_NOTE} — ${dc.number}; the rest is still to bill`,
      lines: [{ itemId: first.itemId, description: first.description, qty, rate, gstRate: first.gstRate, dispatchLineId: first.dispatchLineId }],
    }, staff), `invoice from ${dc.number}`);
    await bodyOf(await issueInvoice(Number(created.id), staff), `issue the invoice from ${dc.number}`);
  } catch (err) {
    console.warn(`  dispatch-billing seed: skipped — ${err instanceof Error ? err.message : String(err)}`);
  }
}
