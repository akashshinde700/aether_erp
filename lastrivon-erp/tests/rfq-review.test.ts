import assert from "node:assert/strict";
import { it } from "node:test";
import type { SessionUser } from "../src/lib/auth";
import {
  allocate,
  awardPremium,
  checkAwardPicks,
  compareQuotes,
  isPreferredVendor,
  priceQuote,
  unawardedRequisitionLines,
  type CompareLine,
  type CompareQuote,
} from "../src/lib/rfq";
import { setupPrismaTestDb } from "./helpers/prismaTestDb";

/** Regression tests for the issues found in the RFQ module review. */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
type CallResult = { status: number; body: Json };
async function call(promise: Promise<Response | null>): Promise<CallResult> {
  try {
    const response = await promise;
    if (!response) return { status: 500, body: { error: "No response" } };
    return { status: response.status, body: await response.json() };
  } catch (error) {
    const domain = error as { status?: number; message?: string };
    return { status: domain.status ?? 500, body: { error: domain.message ?? String(error) } };
  }
}
function ok(result: CallResult): Json {
  assert.ok(result.status >= 200 && result.status < 300, `Expected success, got ${result.status}: ${JSON.stringify(result.body)}`);
  return result.body;
}
function rejected(result: CallResult, status: number, pattern?: RegExp): void {
  assert.equal(result.status, status, JSON.stringify(result.body));
  if (pattern) assert.match(String(result.body.error), pattern);
}

const line = (id: number, qty: number, extra: Partial<CompareLine> = {}): CompareLine => ({
  id, sequence: id, itemId: 100 + id, itemCode: `IT-${id}`, description: `Item ${id}`, qty, uom: "NOS", requiredBy: null, ...extra,
});
const quote = (id: number, lines: { rfqLineId: number; rate: number; qty?: number | null; moq?: number | null }[]): CompareQuote => ({
  id,
  number: `SQ-${id}`,
  partyId: id,
  partyName: `Supplier ${id}`,
  status: "RECEIVED",
  rejectionReason: null,
  quoteDate: "2026-12-01",
  validUntil: null,
  deliveryDays: null,
  freight: 0,
  otherCharges: 0,
  lines: lines.map((l) => ({
    rfqLineId: l.rfqLineId, qty: l.qty ?? null, rate: l.rate, discountPct: 0, gstRate: 18, leadTimeDays: null,
    moq: l.moq ?? null, make: null, remarks: null, awarded: false, awardedQty: null, awardReason: null,
  })),
});

it("charge allocation never goes negative when many small shares round up", () => {
  const shares = allocate(0.15, Array(9).fill(1));
  assert.ok(shares.every((s) => s >= 0), `no negative share: ${shares.join(", ")}`);
  assert.equal(Math.round(shares.reduce((s, x) => s + x, 0) * 100) / 100, 0.15, "the whole charge is allocated");
  assert.deepEqual(shares, [0.02, 0.02, 0.02, 0.02, 0.02, 0.02, 0.02, 0.01, 0]);
  // The ordinary cases are unchanged.
  assert.deepEqual(allocate(100, [1, 1, 1]), [33.33, 33.33, 33.34]);
  assert.deepEqual(allocate(0.05, [1, 1, 1]), [0.02, 0.02, 0.01]);

  const priced = priceQuote(Array.from({ length: 9 }, (_, i) => ({ key: i + 1, qty: 1, rate: 10, discountPct: 0, gstRate: 18 })), 0.15, 0);
  assert.ok(priced.lines.every((l) => l.allocated >= 0 && l.landedUnit >= 10), "freight never lowers a landed unit below the net rate");
  assert.equal(priced.landedTotal, 90.15);
});

it("award quantity is capped at the larger of the RFQ qty, the quoted qty and the MOQ; premium uses the order qty", () => {
  const lines = [line(1, 10), line(2, 4)];
  // Supplier 1: L1 on line 1 at 100 with MOQ 12; supplier 2: 110 on line 1 quoting 15, and line 2.
  const cmp = compareQuotes(lines, [
    quote(1, [{ rfqLineId: 1, rate: 100, moq: 12 }]),
    quote(2, [{ rfqLineId: 1, rate: 110, qty: 15 }, { rfqLineId: 2, rate: 50 }]),
  ], "2026-12-24");

  assert.equal(checkAwardPicks(cmp, [{ rfqLineId: 1, quoteId: 1, qty: 12 }]).ok, true, "up to the supplier's MOQ");
  const overMoq = checkAwardPicks(cmp, [{ rfqLineId: 1, quoteId: 1, qty: 13 }]);
  assert.equal(overMoq.ok, false);
  if (!overMoq.ok) {
    assert.equal(overMoq.status, 422);
    assert.match(overMoq.error, /Line 1 .*13 is more than can be ordered against this RFQ \(at most 12/);
  }
  assert.equal(checkAwardPicks(cmp, [{ rfqLineId: 1, quoteId: 2, qty: 15, reason: "Faster delivery" }]).ok, true, "up to the quoted qty");
  const huge = checkAwardPicks(cmp, [{ rfqLineId: 1, quoteId: 2, qty: 1000, reason: "Faster delivery" }]);
  assert.equal(huge.ok, false, "1000 against an RFQ for 10 needs a fresh RFQ");
  if (!huge.ok) assert.match(huge.error, /at most 15/);
  assert.equal(checkAwardPicks(cmp, [{ rfqLineId: 2, quoteId: 2, qty: 4 }]).ok, true);
  assert.equal(checkAwardPicks(cmp, [{ rfqLineId: 2, quoteId: 2, qty: 4.001 }]).ok, false);

  // Premium: valued at the quantity ordered, for the chosen supplier and for L1 alike.
  assert.deepEqual(awardPremium(cmp, [{ rfqLineId: 1, quoteId: 2, qty: 12 }]), { chosen: 1320, l1: 1200, premium: 120 });
  // No qty typed: the quoted qty (15) is what the PO is raised for.
  assert.deepEqual(awardPremium(cmp, [{ rfqLineId: 1, quoteId: 2 }]), { chosen: 1650, l1: 1500, premium: 150 });
  assert.deepEqual(awardPremium(cmp, [{ rfqLineId: 1, quoteId: 1 }]), { chosen: 1000, l1: 1000, premium: 0 });
});

it("preferred vendor follows the item master; requisition lines left out of an award are reported", () => {
  assert.equal(isPreferredVendor({ partyId: 1, isPreferred: true }, 2), false, "a stale row flag does not beat the item master");
  assert.equal(isPreferredVendor({ partyId: 2, isPreferred: false }, 2), true);
  assert.equal(isPreferredVendor({ partyId: 1, isPreferred: true }, null), true, "the row flag counts while the master names nobody");
  assert.equal(isPreferredVendor({ partyId: 1, isPreferred: false }, undefined), false);

  const cmp = compareQuotes(
    [line(1, 5, { fromRequisition: true }), line(2, 3, { fromRequisition: true }), line(3, 1)],
    [quote(1, [{ rfqLineId: 1, rate: 10 }, { rfqLineId: 2, rate: 20 }, { rfqLineId: 3, rate: 30 }])],
    "2026-12-24",
  );
  assert.deepEqual(unawardedRequisitionLines(cmp, [{ rfqLineId: 1 }]).map((r) => r.lineNo), [2], "free-text line 3 is not requisition demand");
  assert.deepEqual(unawardedRequisitionLines(cmp, [{ rfqLineId: 1 }, { rfqLineId: 2 }]), []);
});

it("RFQ review fixes: preferred vendor, price list GET, list lowest, version claims, orphan POs, requisition rules", async () => {
  const db = await setupPrismaTestDb();
  const { prisma } = db;
  try {
    const api = await import("../src/server/api/rfqs");
    const { rfqsExt } = await import("../src/server/api/ext/rfqs");
    const { todayISO } = await import("../src/lib/format");
    const { addDays } = await import("../src/lib/rfq");

    const mkUser = async (email: string, role: SessionUser["role"]): Promise<SessionUser> => {
      const u = await prisma.user.create({ data: { email, name: email.split("@")[0], passwordHash: "x", role } });
      return { id: u.id, email: u.email, name: u.name, role, departmentId: null };
    };
    const staff = await mkUser("staff@rfq-review.test", "STAFF");
    const pe = await mkUser("pe@rfq-review.test", "PROJECT_ENGINEER");
    const party = (code: string, name: string) => prisma.party.create({ data: { code, name, type: "SUPPLIER" } });
    const alpha = await party("S-1", "Alpha Steels");
    const beta = await party("S-2", "Beta Metals");
    const gamma = await party("S-3", "Gamma Traders");
    const item = (code: string, name: string) => prisma.item.create({ data: { code, name, gstRate: 18 } });
    const i1 = await item("I-1", "Round bar");
    const i2 = await item("I-2", "Plate");
    const i3 = await item("I-3", "Gasket");
    const today = todayISO();
    const day = (n: number) => addDays(today, n);
    const at = (n: number) => new Date(`${day(n)}T00:00:00.000Z`);
    const load = async (id: number) => (await api.loadRfq(id))!;
    const fakeReq = (path: string) => ({ nextUrl: new URL(`http://localhost/api/${path}`) }) as never;

    /* ── 1. preferred vendor: the item master is the source of truth ── */
    const ivA = await prisma.itemVendor.create({ data: { itemId: i1.id, partyId: alpha.id, isPreferred: true, lastRate: 90 } });
    const ivB = await prisma.itemVendor.create({ data: { itemId: i1.id, partyId: beta.id, lastRate: 95 } });
    // The item form changed the preferred vendor to Beta without touching the price list flags.
    await prisma.item.update({ where: { id: i1.id }, data: { preferredVendorId: beta.id } });
    ok(await call(api.updateItemVendor(ivA.id, { notes: "Price confirmed by phone" }, staff)));
    assert.equal((await prisma.item.findUniqueOrThrow({ where: { id: i1.id } })).preferredVendorId, beta.id, "editing a note must not hijack the preferred vendor");
    assert.equal((await prisma.itemVendor.findUniqueOrThrow({ where: { id: ivA.id } })).isPreferred, false, "the stale flag is normalised");
    const i1Rows = await api.listItemVendors(new URLSearchParams({ itemId: String(i1.id) }));
    assert.deepEqual(i1Rows.map((r) => [r.partyId, r.preferred]), [[beta.id, true], [alpha.id, false]], "the preferred vendor is listed first even when dearer");
    await prisma.itemVendor.update({ where: { id: ivA.id }, data: { isPreferred: true } }); // stale again
    assert.deepEqual((await api.listItemVendors(new URLSearchParams({ preferred: "1" }))).map((r) => [r.item.code, r.partyId]), [["I-1", beta.id]]);
    ok(await call(api.deleteItemVendor(ivA.id, staff))); // not the preferred vendor, whatever its flag says
    rejected(await call(api.deleteItemVendor(ivB.id, staff)), 409, /preferred vendor for I-1/);

    // GET /item-vendors/:id is declared READ and now served.
    assert.deepEqual(rfqsExt.permission!("GET", ["item-vendors", String(ivB.id)]), { kind: "module", module: "rfqs", action: "read" });
    const got = ok(await call(rfqsExt.get!(fakeReq(`item-vendors/${ivB.id}`), ["item-vendors", String(ivB.id)], staff)));
    assert.deepEqual([got.id, got.partyId, got.preferred, got.item.code], [ivB.id, beta.id, true, "I-1"]);
    rejected(await call(rfqsExt.get!(fakeReq("item-vendors/999999"), ["item-vendors", "999999"], staff)), 404, /Price list row not found/);

    // A new row for the master's preferred vendor (box left unticked) keeps it preferred.
    await prisma.item.update({ where: { id: i2.id }, data: { preferredVendorId: gamma.id } });
    const ivG = ok(await call(api.createItemVendor({ itemId: i2.id, partyId: gamma.id, lastRate: 40, isPreferred: false }, staff)));
    assert.equal((await prisma.item.findUniqueOrThrow({ where: { id: i2.id } })).preferredVendorId, gamma.id);
    assert.equal((await prisma.itemVendor.findUniqueOrThrow({ where: { id: ivG.id } })).isPreferred, true);

    // Unticking the preferred vendor leaves none — a stale flag elsewhere is not promoted silently.
    const ivA3 = ok(await call(api.createItemVendor({ itemId: i3.id, partyId: alpha.id, lastRate: 12, isPreferred: true }, staff)));
    const ivB3 = await prisma.itemVendor.create({ data: { itemId: i3.id, partyId: beta.id, lastRate: 11, isPreferred: true } });
    assert.equal((await prisma.item.findUniqueOrThrow({ where: { id: i3.id } })).preferredVendorId, alpha.id);
    ok(await call(api.updateItemVendor(ivA3.id, { isPreferred: false }, staff)));
    assert.equal((await prisma.item.findUniqueOrThrow({ where: { id: i3.id } })).preferredVendorId, null);
    assert.deepEqual((await api.listItemVendors(new URLSearchParams({ itemId: String(i3.id) }))).map((r) => r.preferred), [false, false]);
    assert.equal((await prisma.itemVendor.findUniqueOrThrow({ where: { id: ivB3.id } })).isPreferred, false);

    /* ── 2. list "lowest landed" only counts quotes that price every line ── */
    const created = ok(await call(api.createRfq({ dueDate: day(5), lines: [{ itemId: i1.id, qty: 10 }, { itemId: i2.id, qty: 10 }], supplierIds: [alpha.id, beta.id] }, staff)));
    const rfqId: number = created.id;
    ok(await call(api.sendRfq(rfqId, {}, staff)));
    let rfq = await load(rfqId);
    const [l1, l2] = rfq.lines.map((l) => l.id);
    const qa = ok(await call(api.createSupplierQuote({ rfqId, partyId: alpha.id, validUntil: day(30), lines: [{ rfqLineId: l1, rate: 100 }, { rfqLineId: l2, rate: 100 }] }, staff)));
    ok(await call(api.createSupplierQuote({ rfqId, partyId: beta.id, validUntil: day(30), lines: [{ rfqLineId: l1, rate: 120 }] }, staff)));
    const listed = (await api.listRfqs(new URLSearchParams())).find((r) => r.id === rfqId)!;
    assert.deepEqual([listed.lowestLanded, listed.lowestSupplier], [2000, "Alpha Steels"], "Beta's one-line quote (1200) is not the lowest");

    /* ── 3. edits and awards claim the version they were built from ── */
    const realFind = prisma.rfq.findUnique.bind(prisma.rfq);
    const raceOnce = () => {
      const delegate = prisma.rfq as unknown as Record<string, unknown>;
      delegate.findUnique = (async (args: { where: { id?: number } }) => {
        const res = await (realFind as (a: unknown) => Promise<unknown>)(args);
        if (args?.where?.id === rfqId) {
          delegate.findUnique = realFind;
          // Someone else saves the RFQ right after this request read it.
          await prisma.rfq.update({ where: { id: rfqId }, data: { notes: "Saved by someone else", updatedAt: new Date(Date.now() + 5000) } });
        }
        return res;
      }) as never;
    };
    raceOnce();
    rejected(await call(api.updateRfq(rfqId, { notes: "My stale edit" }, staff)), 409, /changed while saving/);
    assert.equal((await load(rfqId)).notes, "Saved by someone else", "the concurrent save is not overwritten");
    raceOnce();
    rejected(await call(api.awardRfq(rfqId, { mode: "L1" }, staff)), 409, /changed by someone else/);
    rfq = await load(rfqId);
    assert.equal(rfq.status, "QUOTED");
    assert.equal(await prisma.purchaseOrder.count(), 0);

    // Server-side quantity cap.
    rejected(await call(api.awardRfq(rfqId, { picks: [{ rfqLineId: l1, quoteId: qa.id, qty: 1000 }, { rfqLineId: l2, quoteId: qa.id }] }, staff)), 422, /more than can be ordered/);

    /* ── 4. a PO raised but never linked is found and linked, not raised twice ── */
    const awarded = ok(await call(api.awardRfq(rfqId, { mode: "L1" }, staff)));
    assert.equal(awarded.purchaseOrders.length, 1);
    const po1: number = awarded.purchaseOrders[0].id;
    const supA = (await load(rfqId)).suppliers.find((s) => s.partyId === alpha.id)!;
    assert.deepEqual([supA.status, supA.purchaseOrderId], ["AWARDED", po1]);
    // The link step failed after createDoc: the supplier is claimed, the PO exists, nothing links them.
    await prisma.rfqSupplier.update({ where: { id: supA.id }, data: { purchaseOrderId: null } });
    rejected(await call(api.closeRfq(rfqId, staff)), 409, /no purchase order yet/);
    const relinked = ok(await call(api.createRfqPurchaseOrders(rfqId, staff)));
    assert.deepEqual(relinked.purchaseOrders.map((p: { id: number }) => p.id), [po1], "the existing PO is linked");
    assert.equal(await prisma.purchaseOrder.count({ where: { partyId: alpha.id } }), 1, "no second PO");
    assert.equal((await prisma.rfqSupplier.findUniqueOrThrow({ where: { id: supA.id } })).purchaseOrderId, po1);

    // A claim whose request died before createDoc: reported while fresh, released once stale.
    await prisma.rfqSupplier.update({ where: { id: supA.id }, data: { purchaseOrderId: null } });
    await prisma.purchaseOrder.update({ where: { id: po1 }, data: { status: "CANCELLED" } });
    await prisma.auditLog.create({ data: { userEmail: staff.email, action: "PO_CLAIM", entity: "RfqSupplier", entityId: supA.id } });
    const busy = ok(await call(api.createRfqPurchaseOrders(rfqId, staff)));
    assert.equal(busy.purchaseOrders.length, 0);
    assert.match(busy.failed[0].error, /being raised by another request/);
    rejected(await call(api.cancelRfq(rfqId, { reason: "Requirement dropped" }, staff)), 409, /being raised from this RFQ right now/);
    await prisma.auditLog.updateMany({ where: { action: "PO_CLAIM", entityId: supA.id }, data: { createdAt: new Date(Date.now() - 10 * 60 * 1000) } });
    const raisedAgain = ok(await call(api.createRfqPurchaseOrders(rfqId, staff)));
    assert.equal(raisedAgain.purchaseOrders.length, 1);
    const po2: number = raisedAgain.purchaseOrders[0].id;
    assert.notEqual(po2, po1);
    assert.equal(await prisma.purchaseOrder.count({ where: { partyId: alpha.id, status: { not: "CANCELLED" } } }), 1);

    // Cancelling the RFQ is blocked by a live PO even when it is not linked.
    await prisma.rfqSupplier.update({ where: { id: supA.id }, data: { purchaseOrderId: null } });
    const po2Number = (await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: po2 } })).number;
    rejected(await call(api.cancelRfq(rfqId, { reason: "Requirement dropped" }, staff)), 409, new RegExp(`${po2Number} were raised from this RFQ`));
    await prisma.purchaseOrder.update({ where: { id: po2 }, data: { status: "CANCELLED" } });
    await prisma.auditLog.updateMany({ where: { action: "PO_CLAIM", entityId: supA.id }, data: { createdAt: new Date(Date.now() - 10 * 60 * 1000) } });
    ok(await call(api.cancelRfq(rfqId, { reason: "Requirement dropped" }, staff)));
    const history = await api.rfqHistory(await load(rfqId));
    assert.ok(!history.some((h) => h.action === "PO_CLAIM"), "the internal claim marker is not shown in the history");
    assert.ok(history.some((h) => h.action === "CREATE_PO"));

    /* ── 5. a requisition-based award that leaves requisition lines out needs a note ── */
    const req = await prisma.purchaseRequisition.create({
      data: {
        number: "REQ-26-00091", date: at(-5), requiredBy: at(20), status: "APPROVED", purpose: "Maintenance",
        requestedById: pe.id, approvedById: staff.id, approvedAt: at(-4),
        lines: { create: [{ itemId: i1.id, qty: 5 }, { itemId: i3.id, qty: 3 }] },
      },
      include: { lines: { orderBy: { id: "asc" } } },
    });
    const r2 = ok(await call(api.createRfq({
      dueDate: day(5), requisitionId: req.id, supplierIds: [alpha.id],
      lines: req.lines.map((l) => ({ requisitionLineId: l.id, qty: Number(l.qty) })),
    }, staff)));
    ok(await call(api.sendRfq(r2.id, {}, staff)));
    const r2Lines = (await load(r2.id)).lines.map((l) => l.id);
    const q2 = ok(await call(api.createSupplierQuote({ rfqId: r2.id, partyId: alpha.id, validUntil: day(30), lines: r2Lines.map((id) => ({ rfqLineId: id, rate: 10 })) }, staff)));
    const onlyFirst = [{ rfqLineId: r2Lines[0], quoteId: q2.id }];
    rejected(await call(api.awardRfq(r2.id, { picks: onlyFirst }, staff)), 422, /Line 2 of requisition REQ-26-00091 is not awarded .* award note/);
    rejected(await call(api.awardRfq(r2.id, { picks: onlyFirst, reason: "no" }, staff)), 422, /award note/);
    const partial = ok(await call(api.awardRfq(r2.id, { picks: onlyFirst, reason: "Gaskets will be bought locally" }, staff)));
    assert.equal(partial.requisitionOrdered, true);
    const note = await prisma.notification.findFirstOrThrow({ where: { userId: pe.id }, orderBy: { id: "desc" } });
    assert.match(note.body ?? "", /Not ordered: I-3 \(Gaskets will be bought locally\)/, "the requester is told which lines were left out");

    // Awarding only an extra (non-requisition) line does not order the requisition, and needs no note.
    const req4 = await prisma.purchaseRequisition.create({
      data: { number: "REQ-26-00093", date: at(-2), status: "APPROVED", requestedById: pe.id, lines: { create: [{ itemId: i2.id, qty: 1 }] } },
      include: { lines: true },
    });
    const r4 = ok(await call(api.createRfq({
      dueDate: day(5), requisitionId: req4.id, supplierIds: [beta.id],
      lines: [{ requisitionLineId: req4.lines[0].id, qty: 1 }, { itemId: i3.id, qty: 4 }],
    }, staff)));
    ok(await call(api.sendRfq(r4.id, {}, staff)));
    const r4Lines = (await load(r4.id)).lines.map((l) => l.id);
    const q4 = ok(await call(api.createSupplierQuote({ rfqId: r4.id, partyId: beta.id, validUntil: day(30), lines: r4Lines.map((id) => ({ rfqLineId: id, rate: 5 })) }, staff)));
    const extraOnly = ok(await call(api.awardRfq(r4.id, { picks: [{ rfqLineId: r4Lines[1], quoteId: q4.id }] }, staff)));
    assert.equal(extraOnly.purchaseOrders.length, 1);
    assert.equal(extraOnly.requisitionOrdered, false, "a PO without requisition lines does not order the requisition");
    assert.equal((await prisma.purchaseRequisition.findUniqueOrThrow({ where: { id: req4.id } })).status, "APPROVED");

    /* ── 6. sending needs a live requisition and a live due date ── */
    const req3 = await prisma.purchaseRequisition.create({
      data: { number: "REQ-26-00092", date: at(-2), status: "APPROVED", requestedById: pe.id, lines: { create: [{ itemId: i2.id, qty: 2 }] } },
      include: { lines: true },
    });
    const r3 = ok(await call(api.createRfq({ dueDate: day(5), requisitionId: req3.id, supplierIds: [alpha.id, beta.id], lines: [{ requisitionLineId: req3.lines[0].id, qty: 2 }] }, staff)));
    await prisma.purchaseRequisition.update({ where: { id: req3.id }, data: { status: "CANCELLED" } });
    rejected(await call(api.sendRfq(r3.id, {}, staff)), 409, /REQ-26-00092 was cancelled — cancel this RFQ/);
    await prisma.purchaseRequisition.update({ where: { id: req3.id }, data: { status: "APPROVED" } });
    ok(await call(api.sendRfq(r3.id, {}, staff)));
    await prisma.rfq.update({ where: { id: r3.id }, data: { dueDate: at(-1) } });
    rejected(await call(api.addRfqSuppliers(r3.id, { supplierIds: [gamma.id], send: true }, staff)), 422, /due date .*has passed/);

    /* ── 7. a sent RFQ keeps a supplier who can still quote ── */
    ok(await call(api.declineRfqSupplier(r3.id, { partyId: beta.id, reason: "No stock of this grade" }, staff)));
    rejected(await call(api.removeRfqSupplier(r3.id, alpha.id, staff)), 409, /at least one supplier who has not declined/);
    ok(await call(api.addRfqSuppliers(r3.id, { supplierIds: [gamma.id] }, staff)));
    ok(await call(api.removeRfqSupplier(r3.id, alpha.id, staff)));

    /* ── 8. a withdrawn quote shows in the RFQ history ── */
    await prisma.rfq.update({ where: { id: r3.id }, data: { dueDate: at(3) } });
    const r3Line = (await load(r3.id)).lines[0].id;
    const qg = ok(await call(api.createSupplierQuote({ rfqId: r3.id, partyId: gamma.id, lines: [{ rfqLineId: r3Line, rate: 7 }] }, staff)));
    ok(await call(api.deleteSupplierQuote(qg.id, staff)));
    const h3 = await api.rfqHistory(await load(r3.id));
    assert.ok(h3.some((h) => h.action === "WITHDRAW" && h.entity === "RfqSupplier" && h.subject === "Gamma Traders"), JSON.stringify(h3));
    assert.equal((await load(r3.id)).status, "SENT");
  } finally {
    await db.cleanup();
  }
});
