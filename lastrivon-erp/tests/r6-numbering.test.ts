import assert from "node:assert/strict";
import { it } from "node:test";
import { NextRequest } from "next/server";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb } from "./helpers/prismaTestDb";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

const admin: SessionUser = { id: 1, email: "series-admin@test", name: "Series Admin", role: "ADMIN" };
const req = (path: string) => new NextRequest(`http://localhost/api/${path}`);

async function status(p: Promise<unknown>): Promise<number> {
  try {
    await p;
    return 200;
  } catch (error) {
    return (error as { status?: number }).status ?? 500;
  }
}

it("number series: default format, FY format, prefix/padding, manual numbers and GST length", async () => {
  const db = await setupPrismaTestDb();
  const { prisma } = db;
  try {
    const { nextNumber, allocateDocNumber } = await import("../src/lib/numbering");
    const meta = await import("../src/lib/numberingMeta");
    const { numberSeriesExt } = await import("../src/server/api/ext/numberSeries");
    await prisma.company.create({ data: { name: "Series Co", gstin: "27AAAAA0000A1Z5", stateCode: 27 } });
    await prisma.user.create({ data: { id: 1, email: admin.email, name: admin.name, role: "ADMIN", passwordHash: "x" } });

    const dec = new Date("2026-12-26T06:00:00.000Z");
    const mar = new Date("2027-03-31T12:00:00.000Z"); // 17:30 IST, still FY 2026-27
    const apr = new Date("2027-03-31T19:00:00.000Z"); // 00:30 IST on 1 April 2027 → FY 2027-28

    // 1. Without a series row the original format and key are untouched.
    assert.equal(await nextNumber("INV", prisma, dec), "INV-26-00001");
    assert.equal(await nextNumber("INV", prisma, dec), "INV-26-00002");
    assert.ok(await prisma.numberSequence.findUnique({ where: { key: "INV-26" } }));

    // 2. Admin switches invoices to the FY format through the API.
    const put = async (docType: string, body: Json) =>
      numberSeriesExt.put!(req(`number-series/${docType}`), ["number-series", docType], body, admin);
    let res = await put("INV", { prefix: "inv", fyBased: true, padding: 5, allowManual: true });
    assert.equal(res!.status, 200);
    const view: Json = await res!.json();
    const inv = view.series.find((s: Json) => s.docType === "INV");
    assert.equal(inv.prefix, "INV");
    assert.equal(inv.fyBased, true);
    assert.match(inv.nextSample, /^INV\/\d{2}-\d{2}\/00001$/);

    assert.equal(await nextNumber("INV", prisma, dec), "INV/26-27/00001");
    assert.equal(await nextNumber("INV", prisma, mar), "INV/26-27/00002", "31 March IST is still FY 2026-27");
    assert.equal(await nextNumber("INV", prisma, apr), "INV/27-28/00001", "1 April IST starts a new FY counter");

    // 3. The FY start month comes from the company (January start → calendar-year label).
    await prisma.company.updateMany({ data: { fyStartMonth: 1 } });
    assert.equal(await nextNumber("INV", prisma, dec), "INV/26/00001");
    await prisma.company.updateMany({ data: { fyStartMonth: 4 } });

    // 4. Calendar format with an edited prefix keeps counting on the original key.
    res = await put("SO", { prefix: "ORD", fyBased: false, padding: 4 });
    assert.equal(res!.status, 200);
    assert.equal(await nextNumber("SO", prisma, dec), "ORD-26-0001");
    await numberSeriesExt.del!(req("number-series/SO"), ["number-series", "SO"], admin);
    assert.equal(await nextNumber("SO", prisma, dec), "SO-26-00002", "back to the default: same counter");

    // 5. Validation: GST 16-character limit, prefix characters, digits, manual on a non-manual type, unknown type.
    assert.equal((await put("INV", { prefix: "LONGPREFIX", fyBased: true, padding: 5 }))!.status, 422);
    assert.equal((await put("INV", { prefix: "IN V", fyBased: true, padding: 5 }))!.status, 422);
    assert.equal((await put("INV", { prefix: "INV", fyBased: true, padding: 9 }))!.status, 422);
    assert.equal((await put("GRN", { prefix: "GRN", fyBased: true, padding: 5, allowManual: true }))!.status, 422);
    assert.equal((await put("NOPE", { prefix: "X", fyBased: true, padding: 5 }))!.status, 404);
    // A prefix another type already numbers with is refused (credit and debit notes share one table).
    assert.equal((await put("QTN", { prefix: "INV", fyBased: true, padding: 5 }))!.status, 409);
    assert.equal((await put("CN", { prefix: "DN", fyBased: true, padding: 5 }))!.status, 409);
    assert.equal(numberSeriesExt.permission!("PUT", ["number-series", "INV"])?.kind, "roles");
    assert.equal(numberSeriesExt.permission!("GET", ["number-series"])?.kind, "module");

    // 6. Manual numbers: allowed type + role, unique, normalised; the series skips taken numbers.
    const taken = new Set<string>(["INV/26-27/00003"]);
    const exists = async (n: string) => taken.has(n);
    assert.equal(
      await allocateDocNumber("INV", prisma, { manual: " inv/26-27/00900 ", role: "MANAGER", exists, now: dec }),
      "INV/26-27/00900",
    );
    assert.equal(await status(allocateDocNumber("INV", prisma, { manual: "INV/26-27/00003", role: "ADMIN", exists })), 409);
    assert.equal(await status(allocateDocNumber("INV", prisma, { manual: "X1", role: "STAFF", exists })), 403);
    assert.equal(await status(allocateDocNumber("INV", prisma, { manual: "BAD NUMBER", role: "ADMIN", exists })), 422);
    assert.equal(await status(allocateDocNumber("INV", prisma, { manual: "ABCDEFGHIJKLMNOPQ", role: "ADMIN", exists })), 422);
    assert.equal(await status(allocateDocNumber("PO", prisma, { manual: "PO1", role: "ADMIN", exists })), 422, "PO series not configured for manual");
    // Counter is at 2 for FY 26-27: the next draw (3) is taken, so the series skips to 4.
    assert.equal(await allocateDocNumber("INV", prisma, { exists, now: dec }), "INV/26-27/00004");

    // 7. Concurrent draws on an FY series never collide.
    const many = await Promise.all(Array.from({ length: 8 }, () => nextNumber("INV", prisma, dec)));
    assert.equal(new Set(many).size, 8);

    // 8. Helpers.
    assert.equal(meta.fyShort("2026-27"), "26-27");
    assert.deepEqual(meta.parseSeriesKey("INV.FY26-27"), { docType: "INV", fyBased: true, period: "26-27" });
    assert.deepEqual(meta.parseSeriesKey("INV-26"), { docType: "INV", fyBased: false, period: "26" });
    assert.equal(meta.normaliseManualNumber("ab/1"), "AB/1");
    assert.equal(meta.normaliseManualNumber("/bad"), null);

    // 9. Purchase orders: a typed number (Admin/Manager, when allowed), else the series; duplicates refused.
    const { createDoc } = await import("../src/server/api/documents");
    const { manualNumberAllowed } = await import("../src/lib/numbering");
    const supplier = await prisma.party.create({ data: { code: "S-NUM", name: "Number Supplier", type: "SUPPLIER", stateCode: 27 } });
    const item = await prisma.item.create({ data: { code: "RM-NUM", name: "Numbered bar", gstRate: 18, purchaseRate: 10 } });
    const poBody = (extra: Json = {}) => ({ partyId: supplier.id, date: "2026-12-26", lines: [{ itemId: item.id, qty: 1, rate: 10 }], ...extra });
    const create = async (body: Json, user: SessionUser = admin) => {
      try {
        const r = await createDoc("purchase-orders", body, user);
        return { status: r.status, body: await r.json() };
      } catch (e) {
        return { status: (e as { status?: number }).status ?? 500, body: {} };
      }
    };
    assert.equal(await manualNumberAllowed("PO", "ADMIN", prisma), false);
    assert.equal((await create(poBody({ number: "PO-HAND-1" }))).status, 422, "typed numbers off for PO");
    assert.equal((await put("PO", { prefix: "PO", fyBased: true, padding: 5, allowManual: true }))!.status, 200);
    assert.equal(await manualNumberAllowed("PO", "ADMIN", prisma), true);
    assert.equal(await manualNumberAllowed("PO", "STAFF", prisma), false);
    const typed = await create(poBody({ number: "po-hand-1" }));
    assert.equal(typed.status, 200, JSON.stringify(typed.body));
    assert.equal(typed.body.number, "PO-HAND-1");
    assert.equal((await create(poBody({ number: "PO-HAND-1" }))).status, 409);
    const staffUser: SessionUser = { id: 1, email: admin.email, name: "Staff", role: "STAFF" };
    assert.equal((await create(poBody({ number: "PO-HAND-2" }), staffUser)).status, 403);
    const auto = await create(poBody());
    assert.match(auto.body.number, /^PO\/\d{2}-\d{2}\/\d{5}$/);

    // 10. Quotation, sales order and invoice create paths take a typed number the same way.
    const customer = await prisma.party.create({ data: { code: "C-NUM", name: "Number Customer", type: "CUSTOMER", stateCode: 27 } });
    const sale = await prisma.item.create({ data: { code: "FG-NUM", name: "Numbered good", type: "FINISHED", gstRate: 18, saleRate: 100 } });
    const saleBody = (extra: Json = {}) => ({
      partyId: customer.id, date: "2026-12-26", dueDate: "2026-12-26",
      lines: [{ itemId: sale.id, description: "Good", qty: 1, rate: 100, gstRate: 18 }], ...extra,
    });
    const createSale = async (resource: string, body: Json) => {
      try {
        const r = await createDoc(resource, body, admin);
        return { status: r.status, body: await r.json() };
      } catch (e) {
        return { status: (e as { status?: number }).status ?? 500, body: {} };
      }
    };
    for (const [resource, docType, typedNo, model] of [
      ["quotations", "QTN", "QT/HAND/7", "quotation"],
      ["sales-orders", "SO", "SO/HAND/7", "salesOrder"],
      ["invoices", "INV", "GST/26-27/777", "salesInvoice"],
    ] as const) {
      assert.equal((await createSale(resource, saleBody({ number: typedNo }))).status, docType === "INV" ? 200 : 422,
        `${docType}: typed numbers follow the series setting`);
      if (docType !== "INV") {
        assert.equal((await put(docType, { prefix: docType, fyBased: false, padding: 5, allowManual: true }))!.status, 200);
        const r = await createSale(resource, saleBody({ number: typedNo }));
        assert.equal(r.status, 200, JSON.stringify(r.body));
      }
      const found = await (prisma[model] as unknown as { findUnique: (a: Json) => Promise<{ id: number } | null> })
        .findUnique({ where: { number: typedNo } });
      assert.ok(found, `${docType} saved with the typed number ${typedNo}`);
      assert.equal((await createSale(resource, saleBody({ number: typedNo }))).status, 409, `${docType}: duplicate refused`);
    }

    // 11. Every change is audited.
    assert.ok((await prisma.auditLog.count({ where: { entity: "NumberSeries" } })) >= 3);
  } finally {
    await db.cleanup();
  }
});
