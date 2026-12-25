import type { SeedCtx } from "../types";
import { setSequence } from "../types";
import { fmtMoney, todayISO } from "../../../src/lib/format";
import { grantHolders } from "../../../src/lib/grants";
import { itemValuationRate } from "../../../src/lib/journal";
import { currentBalance } from "../../../src/lib/stock";

/**
 * Round 3 · B4 stockEntryControls: one DAMAGE adjustment waiting for approval, so the approvals
 * inbox, the stock-entries list (Pending approval tile) and the maker-checker flow have a row.
 *
 * Raised yesterday by the store clerk (staff@…) in the raw-material store against opening stock; it
 * does not touch the ledger or the books until a manager / stock-entry approver approves it. Like a
 * document created in the app, its date is the IST business day (UTC midnight), so the movements it
 * posts on approval sort with that day's other documents. Every approver is notified (ADMIN, MANAGER
 * and the Store Manager persona's APPROVE_STOCK_ENTRY grant, seeded by controls.ts), never the maker.
 * The seed's flowControls step leaves Company.requireStockEntryApproval on. Fictional data only.
 */
export async function seedR3StockEntries(ctx: SeedCtx): Promise<void> {
  const { prisma, YY, users, itemIds, whIds, daysAgo } = ctx;
  const creatorId = users["staff@shreeforge.example.com"];
  const warehouseId = whIds["WH-RM"];
  const gloves = itemIds["CON-GLOVES"];
  const plate = itemIds["PL-12-SS304"];
  if (!creatorId || !warehouseId || !gloves || !plate) return;

  const lines = [
    { itemId: gloves, qty: -12, notes: "Carton soaked; gloves unusable" },
    { itemId: plate, qty: -1, notes: "Surface pitting; not fit for flange blanks" },
  ];
  // Approval must be able to post it: skip the demo row rather than seed one that can never post.
  for (const l of lines) {
    if ((await currentBalance(l.itemId, warehouseId, prisma)) < -l.qty) return;
  }

  const key = `SE-${YY}`;
  const seq = (await prisma.numberSequence.findUnique({ where: { key } }))?.current ?? 0;
  const next = seq + 1;
  const number = `SE-${YY}-${String(next).padStart(5, "0")}`;
  const day = todayISO(daysAgo(1));
  const date = new Date(`${day}T00:00:00.000Z`);
  const createdAt = new Date(`${day}T17:25:00+05:30`);
  const submittedAt = new Date(`${day}T17:40:00+05:30`);

  const se = await prisma.stockEntry.create({
    data: {
      number,
      date,
      warehouseId,
      type: "ADJUSTMENT",
      status: "PENDING_APPROVAL",
      reasonCode: "DAMAGE",
      notes: "Roof leak in rack B4 after the night rain: one glove carton soaked, one plate offcut pitted by standing water. Photos with the store in-charge.",
      createdById: creatorId,
      submittedAt,
      lines: { create: lines },
    },
  });
  await setSequence(ctx, "SE", next);

  // The same estimate the app's submit notification carries (decreases at the item's valuation rate).
  let estimate = 0;
  for (const l of lines) estimate += l.qty * (await itemValuationRate(l.itemId, prisma));
  estimate = Math.round(estimate * 100) / 100;

  const approverIds = (await grantHolders("APPROVE_STOCK_ENTRY", prisma)).filter((id) => id !== creatorId);
  if (approverIds.length) {
    const creator = await prisma.user.findUnique({ where: { id: creatorId }, select: { name: true } });
    await prisma.notification.createMany({
      data: approverIds.map((userId) => ({
        userId,
        type: "APPROVAL",
        title: `Stock adjustment ${number} awaits approval`,
        body: `${creator?.name ?? "Store clerk"} · Damage · ${lines.length} line(s) · write-off ${fmtMoney(Math.abs(estimate))}`,
        link: `/stock-entries/${se.id}`,
        createdAt: submittedAt,
      })),
    });
  }
  const actor = { userEmail: "staff@shreeforge.example.com", userId: creatorId, entity: "StockEntry", entityId: se.id };
  await prisma.auditLog.createMany({
    data: [
      {
        ...actor, action: "CREATE", createdAt,
        details: JSON.stringify({ number, type: "ADJUSTMENT", reasonCode: "DAMAGE", reasonDefaulted: false, warehouse: "WH-RM", lines: lines.length, seeded: true }),
      },
      {
        ...actor, action: "SUBMIT", createdAt: submittedAt,
        details: JSON.stringify({ number, reasonCode: "DAMAGE", estimatedValue: estimate, notified: approverIds.length, seeded: true }),
      },
    ],
  });
}
