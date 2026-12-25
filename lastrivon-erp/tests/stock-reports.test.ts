/**
 * Round 3, module A5 stockReports: stock statement (opening + movements = closing, checked against the
 * ledger), stock buckets (available / reserved / WIP / blocked), BOM variance without double counting
 * issue slips, slow / dead stock and reorder suggestions, the inventory dashboard trend valued at the
 * historical month-end GRN rate, and the refType registry covering every movement type written in src.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { it } from "node:test";
import { NextRequest } from "next/server";
import type { Prisma } from "@prisma/client";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb } from "./helpers/prismaTestDb";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
type CallResult = { status: number; body: Json; text: string; type: string };
async function call(promise: Promise<Response | null>): Promise<CallResult> {
  try {
    const response = await promise;
    if (!response) return { status: 500, body: { error: "No response" }, text: "", type: "" };
    const type = response.headers.get("content-type") ?? "";
    // Keep a leading byte-order mark (Response.text() would strip it).
    const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(await response.arrayBuffer());
    let body: Json = null;
    if (type.includes("json")) body = JSON.parse(text);
    return { status: response.status, body, text, type };
  } catch (error) {
    const domain = error as { status?: number; message?: string };
    return { status: domain.status ?? 500, body: { error: domain.message ?? String(error) }, text: "", type: "" };
  }
}
function ok(result: CallResult): Json {
  assert.ok(result.status >= 200 && result.status < 300, `Expected success, got ${result.status}: ${JSON.stringify(result.body)}`);
  return result.body;
}
function rejected(result: CallResult, status: number): void {
  assert.equal(result.status, status, JSON.stringify(result.body));
  assert.ok(result.body?.error);
}

const admin: SessionUser = { id: 1, email: "stock-reports-admin@test", name: "Stock Reports Admin", role: "ADMIN" };
const staff: SessionUser = { id: 2, email: "stock-reports-staff@test", name: "Stock Reports Staff", role: "STAFF" };
const engineer: SessionUser = { id: 3, email: "stock-reports-pe@test", name: "Stock Reports Engineer", role: "PROJECT_ENGINEER" };
const operator: SessionUser = { id: 4, email: "stock-reports-op@test", name: "Stock Reports Operator", role: "OPERATOR" };

const near = (actual: number, expected: number, label: string) =>
  assert.ok(Math.abs(actual - expected) < 0.001, `${label}: expected ${expected}, got ${actual}`);

/* ───────────────────────── refType registry coverage (static scan) ───────────────────────── */

function sourceFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name === "node_modules" || e.name === "migrations" || e.name.startsWith(".")) continue;
        walk(p);
      } else if (/\.(ts|tsx|mts|mjs)$/.test(e.name) && !e.name.endsWith(".d.ts")) {
        out.push(p);
      }
    }
  };
  for (const d of ["src", "prisma"]) if (fs.existsSync(path.join(root, d))) walk(path.join(root, d));
  return out;
}

/** Blanks out comments; strings and offsets are kept. */
function stripComments(src: string): string {
  let out = "";
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    const c2 = src[i + 1];
    if (c === "/" && c2 === "/") {
      while (i < n && src[i] !== "\n") { out += " "; i++; }
      continue;
    }
    if (c === "/" && c2 === "*") {
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) { out += src[i] === "\n" ? "\n" : " "; i++; }
      out += "  ";
      i += 2;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      out += c;
      i++;
      while (i < n && src[i] !== c) {
        if (src[i] === "\\") { out += src[i] + (src[i + 1] ?? ""); i += 2; continue; }
        out += src[i];
        i++;
      }
      out += c;
      i++;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

const QUOTES = new Set(['"', "'", "`"]);

/** Offset of the unmatched `{` that encloses `pos` (-1 when it is not inside an object literal). */
function enclosingObject(src: string, pos: number): number {
  let depth = 0;
  for (let i = pos - 1; i >= 0; i--) {
    const c = src[i];
    if (QUOTES.has(c)) {
      i--;
      while (i >= 0 && !(src[i] === c && src[i - 1] !== "\\")) i--;
      continue;
    }
    if (c === "}" || c === ")" || c === "]") depth++;
    else if (c === "{" || c === "(" || c === "[") {
      if (depth === 0) return c === "{" ? i : -1;
      depth--;
    }
  }
  return -1;
}

function matchingClose(src: string, open: number): number {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (QUOTES.has(c)) {
      i++;
      while (i < src.length && !(src[i] === c && src[i - 1] !== "\\")) i++;
      continue;
    }
    if (c === "{" || c === "(" || c === "[") depth++;
    else if (c === "}" || c === ")" || c === "]") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return src.length;
}

/** The value expression after `key:`, up to the next top-level `,` `;`, newline or closing bracket. */
function valueExpression(src: string, start: number): string {
  let depth = 0;
  let i = start;
  for (; i < src.length; i++) {
    const c = src[i];
    if (QUOTES.has(c)) {
      i++;
      while (i < src.length && !(src[i] === c && src[i - 1] !== "\\")) i++;
      continue;
    }
    if (c === "{" || c === "(" || c === "[") depth++;
    else if (c === "}" || c === ")" || c === "]") {
      if (depth === 0) break;
      depth--;
    } else if ((c === "," || c === ";" || c === "\n") && depth === 0) break;
  }
  return src.slice(start, i);
}

type Site = { file: string; line: number; values: string[] };

/**
 * Every stock-movement refType written in src/ and prisma/: the `refType:` (or `moveRefType:`) of an
 * object literal that also carries `qtyIn` / `qtyOut` (a StockLedger / LotMovement row or a
 * postMovement argument), as string literals or `const NAME = "LITERAL"` constants (ternaries give
 * both branches), plus the seed's positional `move(item, warehouse, date, "TYPE", …)` helper.
 */
function scanMovementRefTypes(root: string): Site[] {
  const texts = new Map<string, string>();
  const consts = new Map<string, string>();
  for (const f of sourceFiles(root)) {
    const t = stripComments(fs.readFileSync(f, "utf8"));
    texts.set(f, t);
    for (const m of t.matchAll(/\bconst\s+([A-Z][A-Z0-9_]*)\s*=\s*["']([A-Z][A-Z0-9_]*)["']/g)) consts.set(m[1], m[2]);
  }
  const sites: Site[] = [];
  for (const [f, t] of texts) {
    const file = path.relative(root, f).replace(/\\/g, "/");
    for (const m of t.matchAll(/\b(refType|moveRefType)\s*:/g)) {
      const at = m.index ?? 0;
      const open = enclosingObject(t, at);
      if (open < 0) continue;
      const body = t.slice(open, matchingClose(t, open) + 1);
      if (m[1] !== "moveRefType" && !/\bqty(In|Out)\b/.test(body)) continue;
      const expr = valueExpression(t, at + m[0].length);
      const literals = [...expr.matchAll(/["'`]([A-Z][A-Z0-9_]*)["'`]/g)].map((x) => x[1]);
      const named = [...expr.matchAll(/(?<![."'`\w])([A-Z][A-Z0-9_]{2,})(?![\w"'`])/g)]
        .map((x) => consts.get(x[1]))
        .filter((x): x is string => Boolean(x));
      const values = [...new Set([...literals, ...named])];
      if (values.length) sites.push({ file, line: t.slice(0, at).split("\n").length, values });
    }
    for (const m of t.matchAll(/\bmove\(\s*[^,()]+,\s*[^,()]+,\s*[^,()]+,\s*["']([A-Z][A-Z0-9_]*)["']/g)) {
      sites.push({ file, line: t.slice(0, m.index ?? 0).split("\n").length, values: [m[1]] });
    }
  }
  return sites;
}

it("every stock movement refType written in src/ and prisma/ is registered with a category", async () => {
  const { isRegisteredRefType, refCategory, STOCK_REF_TYPES } = await import("../src/lib/stockRefTypes");
  const { StockEntryType } = await import("@prisma/client");
  const sites = scanMovementRefTypes(process.cwd());
  const found = new Set(sites.flatMap((s) => s.values));

  // The scan must still see the long-standing movement types (guards against a silently broken scanner).
  for (const t of ["GRN", "DISPATCH", "PRODUCTION_IN", "PRODUCTION_CONSUME", "BAY_CONSUME", "ISSUE_SLIP_OUT", "ISSUE_SLIP_IN", "SALES_RETURN", "JOBWORK_OUT", "DLC"]) {
    assert.ok(found.has(t), `the refType scan no longer finds ${t}; check scanMovementRefTypes`);
  }
  const missing = sites.flatMap((s) => s.values.filter((v) => !isRegisteredRefType(v)).map((v) => `${v} (${s.file}:${s.line})`));
  assert.deepEqual(missing, [], `register these stock refTypes in src/lib/stockRefTypes.ts: ${missing.join(", ")}`);

  // Stock entries post their type as the refType.
  for (const t of Object.values(StockEntryType)) assert.ok(isRegisteredRefType(t), `StockEntryType ${t} is not registered`);
  // Every registered type has a real category; unknown types fall into OTHER.
  for (const [t, cat] of Object.entries(STOCK_REF_TYPES)) assert.equal(refCategory(t), cat);
  assert.equal(refCategory("NOT_A_REAL_TYPE"), "OTHER");
  assert.equal(refCategory(null), "OTHER");
});

/* ───────────────────────── reports against a real migrated database ───────────────────────── */

it("stock statement, buckets, BOM variance, inventory planning, month-end trend rates and route rules", async () => {
  const db = await setupPrismaTestDb();
  const { prisma } = db;
  try {
    const { postMovement, currentBalance } = await import("../src/lib/stock");
    const sr = await import("../src/lib/stockReports");
    const api = await import("../src/server/api/stockReports");
    const { stockReportsExt } = await import("../src/server/api/ext/stockReports");
    const { authorizeRoute } = await import("../src/server/api/rbac");
    const { loadInventoryDashboard } = await import("../src/lib/dashboards/inventory");
    const { todayISO } = await import("../src/lib/format");

    await prisma.company.create({ data: { name: "Stock Reports Test Co", gstin: "27AAAAA0000A1Z5", stateCode: 27 } });
    const vendor = await prisma.party.create({ data: { code: "T-VEN-1", name: "Test Supplier One", type: "SUPPLIER" } });
    const wh = (code: string, name: string, kind: "STORE" | "RAW_MATERIAL" | "FINISHED_GOODS" | "WIP" | "QC_HOLD" | "REJECTED") =>
      prisma.warehouse.create({ data: { code, name, kind } });
    const RM = await wh("T-RM", "Test raw store", "RAW_MATERIAL");
    const FGW = await wh("T-FG", "Test finished store", "FINISHED_GOODS");
    const BAY = await wh("T-BAY", "Test shop floor", "WIP");
    const QC = await wh("T-QC", "Test QC hold", "QC_HOLD");
    const REJ = await wh("T-REJ", "Test rejection store", "REJECTED");
    const OLD = await wh("T-OLD", "Test old store", "STORE");
    const item = (code: string, data: Partial<Prisma.ItemUncheckedCreateInput> = {}) =>
      prisma.item.create({ data: { code, name: `Test item ${code}`, type: "RAW_MATERIAL", ...data } });
    const day = (s: string) => new Date(`${s}T00:00:00.000Z`); // date-only value (UTC midnight of the IST day)
    const move = (itemId: number, warehouseId: number, date: Date, refType: string, qty: number, refId?: number) =>
      postMovement({ itemId, warehouseId, date, refType, refId: refId ?? null, refNo: `${refType}-T`, ...(qty >= 0 ? { qtyIn: qty } : { qtyOut: -qty }) });
    const now = new Date("2026-12-25T06:00:00.000Z");

    /* ── 1. Inventory dashboard trend at the historical month-end GRN rate ── */
    const tr1 = await item("T-TR1", { purchaseRate: 90 });
    const tr2 = await item("T-TR2", { purchaseRate: 40 });
    await prisma.gRN.create({
      data: { number: "GRN-T-1", date: day("2026-09-10"), partyId: vendor.id, status: "ACCEPTED", lines: { create: [{ itemId: tr1.id, qty: 10, qtyAccepted: 10, rate: 100, warehouseId: RM.id }] } },
    });
    await prisma.gRN.create({
      data: { number: "GRN-T-2", date: day("2026-11-05"), partyId: vendor.id, status: "ACCEPTED", lines: { create: [{ itemId: tr1.id, qty: 10, qtyAccepted: 10, rate: 200, warehouseId: RM.id }] } },
    });
    // A GRN that is still pending never sets a rate.
    await prisma.gRN.create({
      data: { number: "GRN-T-3", date: day("2026-10-20"), partyId: vendor.id, status: "PENDING", lines: { create: [{ itemId: tr1.id, qty: 3, qtyAccepted: 3, rate: 999, warehouseId: RM.id }] } },
    });
    await move(tr1.id, RM.id, day("2026-09-10"), "GRN", 10);
    await move(tr2.id, RM.id, day("2026-10-01"), "OPENING", 3);
    await move(tr1.id, RM.id, day("2026-10-15"), "DISPATCH", -5);
    await move(tr1.id, RM.id, day("2026-11-05"), "GRN", 10);
    await move(tr1.id, RM.id, day("2026-12-10"), "DISPATCH", -4);

    const rateAt = await sr.monthEndRates([tr1.id, tr2.id], [day("2026-10-01"), day("2026-12-01"), day("2026-09-01")]);
    assert.equal(rateAt(tr1.id, 0), 100, "end of September: only the first GRN");
    assert.equal(rateAt(tr1.id, 1), 150, "end of November: weighted average of both GRNs");
    assert.equal(rateAt(tr1.id, 2), 90, "before any GRN: the purchase rate");
    assert.equal(rateAt(tr2.id, 0), 40, "an item without GRNs: its current non-GRN unit value");

    const dash = await loadInventoryDashboard(admin, now);
    assert.equal(dash.trend.length, 12);
    const month = (label: string) => {
      const index = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"].indexOf(label);
      return dash.trend[index].values;
    };
    // Today's weighted average is 150; September keeps the rate it had then (100), not today's.
    near(month("Sep")[0], 1000, "September in (10 × 100)");
    near(month("Oct")[0], 120, "October in (3 × purchase rate 40)");
    near(month("Oct")[1], 500, "October out (5 × 100)");
    near(month("Nov")[0], 1500, "November in (10 × 150)");
    near(month("Dec")[1], 600, "December out (4 × 150)");

    /* ── 2. Stock statement: opening + movements by category = closing = ledger balance ── */
    const stm = await item("T-STM", { purchaseRate: 10 });
    const ist = (s: string) => new Date(`${s}+05:30`);
    await move(stm.id, RM.id, day("2026-10-15"), "OPENING", 100);
    await move(stm.id, RM.id, day("2026-11-03"), "GRN", 50);
    await move(stm.id, RM.id, ist("2026-11-10T10:00:00"), "ISSUE_SLIP_OUT", -30);
    await move(stm.id, BAY.id, ist("2026-11-10T10:00:00"), "ISSUE_SLIP_IN", 30);
    await move(stm.id, BAY.id, ist("2026-11-12T10:00:00"), "BAY_CONSUME", -21);
    await move(stm.id, BAY.id, ist("2026-11-12T11:00:00"), "ISSUE_SLIP_RETURN_OUT", -4);
    await move(stm.id, RM.id, ist("2026-11-12T11:00:00"), "ISSUE_SLIP_RETURN", 4);
    await move(stm.id, RM.id, day("2026-11-15"), "TRANSFER_OUT", -6);
    await move(stm.id, FGW.id, day("2026-11-15"), "TRANSFER_IN", 6);
    await move(stm.id, FGW.id, day("2026-11-18"), "DISPATCH", -5);
    await move(stm.id, FGW.id, day("2026-11-19"), "SALES_RETURN", 1);
    await move(stm.id, RM.id, day("2026-11-20"), "ADJUSTMENT", -2);
    await move(stm.id, RM.id, day("2026-11-21"), "LEGACY_FIX", 2); // unregistered: lands in "other"
    await move(stm.id, RM.id, ist("2026-11-30T20:00:00"), "GRN", 10); // 30 Nov evening IST: in November
    await move(stm.id, RM.id, ist("2026-12-01T01:00:00"), "GRN", 7); // 1 Dec IST (still 30 Nov in UTC): not in November
    await prisma.stockReservation.create({ data: { itemId: stm.id, warehouseId: RM.id, qty: 20, refType: "MANUAL", refId: 1 } });

    const nov = await sr.stockStatement({ from: "2026-11-01", to: "2026-11-30", itemId: stm.id });
    const row = (code: string) => {
      const r = nov.rows.find((x) => x.warehouseCode === code);
      assert.ok(r, `statement row for ${code}`);
      return r;
    };
    const rmRow = row("T-RM");
    assert.equal(rmRow.opening, 100);
    assert.equal(rmRow.receipts, 60, "GRN 50 + the 30 Nov evening GRN 10; the 1 Dec (IST) GRN is excluded");
    assert.equal(rmRow.issues, -26);
    assert.equal(rmRow.transfersNet, -6);
    assert.equal(rmRow.adjustments, -2);
    assert.equal(rmRow.other, 2);
    assert.equal(rmRow.closing, 128);
    assert.equal(rmRow.reserved, 20);
    const bayRow = row("T-BAY");
    assert.deepEqual([bayRow.opening, bayRow.issues, bayRow.production, bayRow.closing, bayRow.atp], [0, 26, -21, 5, 0]);
    const fgRow = row("T-FG");
    assert.deepEqual([fgRow.transfersNet, fgRow.outward, fgRow.returns, fgRow.closing], [6, -5, 1, 2]);
    for (const r of nov.rows) {
      const sum = sr.STATEMENT_MOVEMENT_FIELDS.reduce((s, f) => s + r[f], r.opening);
      near(r.closing, sum, `${r.warehouseCode}: closing = opening + movements`);
      const ledger = await prisma.stockLedger.findMany({
        where: { itemId: stm.id, warehouseId: r.warehouseId!, date: { lt: new Date("2026-11-30T18:30:00.000Z") } },
        select: { qtyIn: true, qtyOut: true },
      });
      near(r.closing, ledger.reduce((s, l) => s + Number(l.qtyIn) - Number(l.qtyOut), 0), `${r.warehouseCode}: closing = ledger at the end of 30 Nov IST`);
    }
    assert.ok(nov.usedFields.includes("other") && !nov.usedFields.includes("openingEntries"), "only non-empty columns are used");

    // Up to today, the closing equals the running balance the ledger keeps.
    const toDate = await sr.stockStatement({ from: "2026-11-01", to: todayISO(), itemId: stm.id });
    for (const r of toDate.rows) assert.equal(r.closing, await currentBalance(stm.id, r.warehouseId!), `${r.warehouseCode}: closing = current balance`);

    // Per item: every warehouse summed; reserved / available are the item-level figures.
    const perItem = await sr.stockStatement({ from: "2026-11-01", to: "2026-11-30", itemId: stm.id, group: "item" });
    assert.equal(perItem.rows.length, 1);
    const pi = perItem.rows[0];
    assert.equal(pi.warehouseId, null);
    assert.deepEqual([pi.opening, pi.receipts, pi.issues, pi.production, pi.closing], [100, 60, 0, -21, 135]);
    assert.equal(pi.reserved, 20);
    assert.equal(pi.atp, 117, "nettable 135 + 2 (finished store) − 20 reserved");
    assert.equal(pi.closingValue, 1350);

    // An opening entry inside the period has its own column, so the identity still holds.
    const oct = await sr.stockStatement({ from: "2026-10-01", to: "2026-10-31", itemId: stm.id });
    assert.equal(oct.rows[0].opening, 0);
    assert.equal(oct.rows[0].openingEntries, 100);
    assert.equal(oct.rows[0].closing, 100);

    // Through the route: JSON, CSV, validation and RBAC.
    const qs = (s: string) => new URLSearchParams(s);
    const json = ok(await call(api.statementReport(qs(`from=2026-11-01&to=2026-11-30&itemId=${stm.id}&warehouseId=${RM.id}`), staff)));
    assert.equal(json.rows.length, 1);
    assert.equal(json.rows[0].closing, 128);
    const csv = await call(api.statementReport(qs(`from=2026-11-01&to=2026-11-30&itemId=${stm.id}&format=csv`), admin));
    assert.equal(csv.status, 200);
    assert.match(csv.type, /text\/csv/);
    assert.ok(csv.text.startsWith("\uFEFF"), "CSV starts with a BOM for Excel");
    assert.match(csv.text, /Item code/);
    assert.match(csv.text, /T-STM/);
    rejected(await call(api.statementReport(qs("from=2026-11-30&to=2026-11-01"), admin)), 422);
    rejected(await call(api.statementReport(qs("from=2026-13-01&to=2026-11-30"), admin)), 422);
    rejected(await call(api.statementReport(qs("from=2026-11-01&to=2026-11-30&warehouseId=abc"), admin)), 422);
    rejected(await call(api.statementReport(qs("from=2026-11-01&to=2026-11-30&warehouseId=999999"), admin)), 404);
    rejected(await call(api.statementReport(qs("from=2026-11-01&to=2026-11-30"), operator)), 403);
    rejected(await call(api.statementReport(qs("from=2026-11-01&to=2026-11-30"), engineer)), 403);

    /* ── 3. Buckets: on hand = available + reserved + held + WIP + QC hold + rejected + inactive ── */
    const bkt = await item("T-BKT", { purchaseRate: 20, lotTracked: true });
    await move(bkt.id, RM.id, day("2026-12-01"), "GRN", 100);
    await move(bkt.id, RM.id, day("2026-12-02"), "ISSUE_SLIP_OUT", -15);
    await move(bkt.id, BAY.id, day("2026-12-02"), "ISSUE_SLIP_IN", 15);
    await move(bkt.id, QC.id, day("2026-12-03"), "GRN", 8);
    await move(bkt.id, REJ.id, day("2026-12-03"), "GRN", 3);
    await move(bkt.id, OLD.id, day("2026-12-04"), "OPENING", 6);
    await prisma.warehouse.update({ where: { id: OLD.id }, data: { isActive: false } });
    await prisma.stockReservation.create({ data: { itemId: bkt.id, qty: 20, consumedQty: 5, refType: "MANUAL", refId: 2 } });
    await prisma.stockReservation.create({ data: { itemId: bkt.id, qty: 50, refType: "MANUAL", refId: 3, status: "RELEASED" } });
    const lot = await prisma.inventoryLot.create({
      data: { lotNo: "LOT-T-1", itemId: bkt.id, warehouseId: RM.id, status: "QUARANTINE", qtyReceived: 10, qtyAvailable: 10, sourceType: "GRN" },
    });
    await prisma.lotMovement.create({ data: { itemId: bkt.id, lotId: lot.id, warehouseId: RM.id, date: day("2026-12-01"), refType: "GRN", qtyIn: 10 } });
    await prisma.gRN.create({
      data: {
        number: "GRN-T-P1", date: day("2026-12-05"), partyId: vendor.id, status: "PENDING",
        lines: { create: [{ itemId: bkt.id, qty: 12, warehouseId: RM.id }, { itemId: bkt.id, qty: 4, warehouseId: QC.id }] },
      },
    });
    const svc = await item("T-SVC", { type: "SERVICE" });
    await move(svc.id, RM.id, day("2026-12-01"), "OPENING", 1);

    const buckets = await sr.stockBuckets({});
    assert.ok(!buckets.rows.some((r) => r.itemId === svc.id), "service items have no stock buckets");
    const b = buckets.rows.find((r) => r.itemId === bkt.id);
    assert.ok(b);
    assert.deepEqual(
      { onHand: b.onHand, nettable: b.nettable, held: b.held, reserved: b.reserved, available: b.available, wip: b.wip, qcHold: b.qcHold, rejected: b.rejected, inactive: b.inactive, pendingGrn: b.pendingGrn, blocked: b.blocked, blockedOnHand: b.blockedOnHand },
      { onHand: 117, nettable: 85, held: 10, reserved: 15, available: 60, wip: 15, qcHold: 8, rejected: 3, inactive: 6, pendingGrn: 16, blocked: 37, blockedOnHand: 21 },
    );
    for (const r of buckets.rows) {
      near(r.onHand, r.available + r.reserved + r.held + r.wip + r.qcHold + r.rejected + r.inactive, `${r.code}: bucket identity`);
    }
    assert.deepEqual([b.byKind.RAW_MATERIAL, b.byKind.WIP, b.byKind.QC_HOLD, b.byKind.REJECTED, b.byKind.STORE], [85, 15, 8, 3, 0]);
    assert.deepEqual([b.onHandValue, b.availableValue, b.reservedValue, b.wipValue, b.blockedValue], [2340, 1200, 300, 300, 420]);

    const inRm = (await sr.stockBuckets({ warehouseId: RM.id, itemId: bkt.id })).rows[0];
    assert.deepEqual([inRm.onHand, inRm.held, inRm.reserved, inRm.available, inRm.pendingGrn, inRm.blocked], [85, 10, 15, 60, 12, 22]);
    const inBay = (await sr.stockBuckets({ warehouseId: BAY.id, itemId: bkt.id })).rows[0];
    assert.deepEqual([inBay.onHand, inBay.wip, inBay.available, inBay.reserved, inBay.pendingGrn], [15, 15, 0, 0, 0]);
    rejected(await call(sr.stockBuckets({ warehouseId: 999999 }).then(() => null)), 404);

    // The bucket route is open to the stock readers (project engineers too), not to operators.
    const firstOnly = ok(await call(api.bucketsReport(qs("take=1"), engineer)));
    assert.equal(firstOnly.rows.length, 1);
    assert.equal(firstOnly.truncated, true);
    rejected(await call(api.bucketsReport(qs(""), operator)), 403);
    const bucketCsv = await call(api.bucketsReport(qs(`itemId=${bkt.id}&format=csv`), admin));
    assert.equal(bucketCsv.status, 200);
    assert.match(bucketCsv.text, /T-BKT/);

    /* ── 4. BOM variance: standard vs PRODUCTION_CONSUME + BAY_CONSUME; issue slips never counted ── */
    const va = await item("T-VA", { purchaseRate: 10 });
    const vb = await item("T-VB", { purchaseRate: 20 });
    const fg = await item("T-FGX", { type: "FINISHED", standardCost: 500 });
    const bom = await prisma.bom.create({
      data: { code: "BOM-T-1", name: "Test assembly", finishedItemId: fg.id, items: { create: [{ itemId: va.id, qty: 2, scrapPct: 5 }, { itemId: vb.id, qty: 1, sequence: 1 }] } },
    });
    const project = await prisma.project.create({ data: { code: "PRJ-T-00001", name: "Test project one" } });
    const jc = await prisma.jobcard.create({
      data: { number: "JC-T-1", date: day("2026-11-01"), itemId: fg.id, itemDescription: "Test assembly build", qtyOrdered: 10, status: "IN_PROGRESS", bomId: bom.id, projectId: project.id },
    });
    await move(va.id, RM.id, day("2026-10-01"), "OPENING", 100);
    await move(vb.id, RM.id, day("2026-10-01"), "OPENING", 100);
    const pb4 = await prisma.productionBatch.create({
      data: { number: "PB-T-4", date: day("2026-10-05"), itemId: fg.id, bomId: bom.id, status: "COMPLETED", qtyPlanned: 1, qtyProduced: 1, completedAt: day("2026-10-05") },
    });
    await move(vb.id, RM.id, day("2026-10-05"), "PRODUCTION_CONSUME", -2, pb4.id);
    await move(fg.id, FGW.id, day("2026-10-05"), "PRODUCTION_IN", 1, pb4.id);
    const slip = await prisma.issueSlip.create({
      data: {
        number: "IS-T-1", date: day("2026-11-10"), warehouseId: RM.id, bay: "BAY-01", jobcardId: jc.id, bomId: bom.id, status: "CONSUMED",
        lines: { create: [{ itemId: va.id, qty: 25, qtyConsumed: 21, qtyReturned: 4 }] },
      },
    });
    await move(va.id, RM.id, day("2026-11-10"), "ISSUE_SLIP_OUT", -25, slip.id);
    await move(va.id, BAY.id, day("2026-11-10"), "ISSUE_SLIP_IN", 25, slip.id);
    await move(va.id, BAY.id, day("2026-11-12"), "BAY_CONSUME", -21, slip.id);
    await move(va.id, BAY.id, day("2026-11-12"), "ISSUE_SLIP_RETURN_OUT", -4, slip.id);
    await move(va.id, RM.id, day("2026-11-12"), "ISSUE_SLIP_RETURN", 4, slip.id);
    const pb1 = await prisma.productionBatch.create({
      data: { number: "PB-T-1", date: day("2026-11-20"), jobcardId: jc.id, itemId: fg.id, bomId: bom.id, status: "COMPLETED", qtyPlanned: 10, qtyProduced: 10, completedAt: day("2026-11-20") },
    });
    await move(vb.id, RM.id, day("2026-11-20"), "PRODUCTION_CONSUME", -11, pb1.id);
    await move(fg.id, FGW.id, day("2026-11-20"), "PRODUCTION_IN", 10, pb1.id);
    // A batch without a jobcard or BOM link: the item's active BOM is the standard.
    const pb2 = await prisma.productionBatch.create({
      data: { number: "PB-T-2", date: day("2026-11-25"), itemId: fg.id, status: "COMPLETED", qtyPlanned: 5, qtyProduced: 5, completedAt: day("2026-11-25") },
    });
    await move(va.id, RM.id, day("2026-11-25"), "PRODUCTION_CONSUME", -12, pb2.id);
    await move(vb.id, RM.id, day("2026-11-25"), "PRODUCTION_CONSUME", -5, pb2.id);
    await move(fg.id, FGW.id, day("2026-11-25"), "PRODUCTION_IN", 5, pb2.id);
    // A cancelled batch: its consumption was reversed and never counts.
    const pb3 = await prisma.productionBatch.create({
      data: { number: "PB-T-3", date: day("2026-11-26"), itemId: fg.id, bomId: bom.id, status: "CANCELLED", qtyPlanned: 3, cancelledAt: day("2026-11-27") },
    });
    await move(va.id, RM.id, day("2026-11-26"), "PRODUCTION_CONSUME", -3, pb3.id);
    await move(va.id, RM.id, day("2026-11-27"), "PRODUCTION_CANCEL_IN", 3, pb3.id);

    const variance = await sr.bomVariance({ from: "2026-11-01", to: "2026-11-30" });
    assert.deepEqual(variance.jobs.map((j) => j.jobNo), ["JC-T-1", "PB-T-2"]);
    const line = (jobNo: string, itemId: number) => {
      const l = variance.lines.find((x) => x.jobNo === jobNo && x.componentId === itemId);
      assert.ok(l, `variance line ${jobNo} / ${itemId}`);
      return l;
    };
    const jcA = line("JC-T-1", va.id);
    assert.deepEqual(
      [jcA.standardQty, jcA.allowedQty, jcA.productionQty, jcA.bayQty, jcA.actualQty, jcA.status],
      [20, 21, 0, 21, 21, "WITHIN"],
      "issue slip moves (25 out, 4 back) are not consumption: only the 21 consumed on the shop floor count",
    );
    assert.equal(jcA.scrapPct, 5);
    assert.equal(jcA.wastagePct, 5);
    const jcB = line("JC-T-1", vb.id);
    assert.deepEqual([jcB.standardQty, jcB.allowedQty, jcB.actualQty, jcB.varianceQty, jcB.wastagePct, jcB.status], [10, 10, 11, 1, 10, "OVER"]);
    const pbA = line("PB-T-2", va.id);
    assert.deepEqual([pbA.standardQty, pbA.allowedQty, pbA.actualQty, pbA.varianceQty, pbA.wastagePct, pbA.status], [10, 10.5, 12, 1.5, 20, "OVER"]);
    const pbB = line("PB-T-2", vb.id);
    assert.deepEqual([pbB.standardQty, pbB.actualQty, pbB.status], [5, 5, "WITHIN"]);
    assert.ok(!variance.lines.some((l) => l.jobNo === "PB-T-3" || l.jobNo === "PB-T-4"), "cancelled and out-of-period batches are left out");

    const jcJob = variance.jobs.find((j) => j.jobNo === "JC-T-1")!;
    assert.deepEqual(
      [jcJob.jobType, jcJob.output, jcJob.batches, jcJob.standardValue, jcJob.actualValue, jcJob.varianceValue, jcJob.wastagePct, jcJob.overLines, jcJob.projectCode],
      ["JOBCARD", 10, 1, 400, 430, 20, 7.5, 1, "PRJ-T-00001"],
    );
    assert.deepEqual(jcJob.bomCodes, ["BOM-T-1"]);
    assert.equal(variance.totals.lines, 4);
    assert.equal(variance.totals.overLines, 2);
    assert.equal(variance.byFinishedItem.length, 1);
    assert.equal(variance.byFinishedItem[0].output, 15);
    assert.deepEqual(variance.byProject.map((g) => [g.label, g.jobs]), [["PRJ-T-00001", 1]]);

    const onlyJc = await sr.bomVariance({ from: "2026-11-01", to: "2026-11-30", jobcardId: jc.id });
    assert.deepEqual(onlyJc.jobs.map((j) => j.jobNo), ["JC-T-1"]);
    assert.equal(onlyJc.lines.length, 2);
    const onlyProject = await sr.bomVariance({ from: "2026-11-01", to: "2026-11-30", projectId: project.id });
    assert.deepEqual(onlyProject.jobs.map((j) => j.jobNo), ["JC-T-1"]);
    const onlyVb = await sr.bomVariance({ from: "2026-11-01", to: "2026-11-30", componentId: vb.id });
    assert.deepEqual(onlyVb.lines.map((l) => [l.jobNo, l.componentId]), [["JC-T-1", vb.id], ["PB-T-2", vb.id]]);
    const allTime = await sr.bomVariance({});
    const old = allTime.lines.find((l) => l.jobNo === "PB-T-4" && l.componentId === vb.id);
    assert.ok(old, "without dates every completed batch counts");
    assert.deepEqual([old.standardQty, old.actualQty, old.wastagePct, old.status], [1, 2, 100, "OVER"]);
    rejected(await call(sr.bomVariance({ from: "2026-11-30", to: "2026-11-01" }).then(() => null)), 422);
    rejected(await call(sr.bomVariance({ projectId: 999999 }).then(() => null)), 404);

    // Review fixes (August data, so the November figures above are untouched):
    // (a) a COMPLETED batch without completedAt (completed before round 2 recorded it; every seeded
    //     batch) has its batch date as the output day, so its standard is worked out and the period
    //     filter still applies;
    // (b) consumption by a job with no good output in the period is NO_OUTPUT, not "not in BOM": no
    //     variance, not over, kept out of the totals and the roll-ups;
    // (c) with a component filter only the jobs that have a line for that component are listed.
    const la = await item("T-LA", { purchaseRate: 10 });
    const lb = await item("T-LB", { purchaseRate: 5 });
    const fgl = await item("T-FGL", { type: "FINISHED", standardCost: 100 });
    const bomL = await prisma.bom.create({
      data: { code: "BOM-T-L", name: "Test legacy assembly", finishedItemId: fgl.id, items: { create: [{ itemId: la.id, qty: 2 }, { itemId: lb.id, qty: 1, sequence: 1 }] } },
    });
    await move(la.id, RM.id, day("2026-07-01"), "OPENING", 100);
    await move(lb.id, RM.id, day("2026-07-01"), "OPENING", 100);
    const legacy = await prisma.productionBatch.create({
      data: { number: "PB-T-L1", date: day("2026-08-10"), itemId: fgl.id, bomId: bomL.id, status: "COMPLETED", qtyPlanned: 4, qtyProduced: 4 },
    });
    assert.equal(legacy.completedAt, null);
    await move(la.id, RM.id, day("2026-08-10"), "PRODUCTION_CONSUME", -9, legacy.id);
    await move(lb.id, RM.id, day("2026-08-10"), "PRODUCTION_CONSUME", -4, legacy.id);
    await move(fgl.id, FGW.id, day("2026-08-10"), "PRODUCTION_IN", 4, legacy.id);
    const wip = await prisma.jobcard.create({
      data: { number: "JC-T-W", date: day("2026-08-01"), itemId: fgl.id, itemDescription: "Test legacy assembly build", qtyOrdered: 5, status: "IN_PROGRESS", bomId: bomL.id },
    });
    const wipSlip = await prisma.issueSlip.create({
      data: {
        number: "IS-T-W", date: day("2026-08-18"), warehouseId: RM.id, bay: "BAY-02", jobcardId: wip.id, bomId: bomL.id, status: "CONSUMED",
        lines: { create: [{ itemId: la.id, qty: 6, qtyConsumed: 6 }] },
      },
    });
    await move(la.id, RM.id, day("2026-08-18"), "ISSUE_SLIP_OUT", -6, wipSlip.id);
    await move(la.id, BAY.id, day("2026-08-18"), "ISSUE_SLIP_IN", 6, wipSlip.id);
    await move(la.id, BAY.id, day("2026-08-20"), "BAY_CONSUME", -6, wipSlip.id);

    const aug = await sr.bomVariance({ from: "2026-08-01", to: "2026-08-31" });
    assert.deepEqual(aug.jobs.map((j) => j.jobNo), ["JC-T-W", "PB-T-L1"]);
    const lg = (jobNo: string, itemId: number) => {
      const l = aug.lines.find((x) => x.jobNo === jobNo && x.componentId === itemId);
      assert.ok(l, `August variance line ${jobNo} / ${itemId}`);
      return l;
    };
    assert.deepEqual([lg("PB-T-L1", la.id).standardQty, lg("PB-T-L1", la.id).actualQty, lg("PB-T-L1", la.id).varianceQty, lg("PB-T-L1", la.id).status], [8, 9, 1, "OVER"],
      "a legacy batch without completedAt still has its BOM standard");
    assert.deepEqual([lg("PB-T-L1", lb.id).standardQty, lg("PB-T-L1", lb.id).status], [4, "WITHIN"]);
    const legacyJob = aug.jobs.find((j) => j.jobNo === "PB-T-L1")!;
    assert.deepEqual([legacyJob.output, legacyJob.batches, legacyJob.standardValue, legacyJob.actualValue, legacyJob.varianceValue, legacyJob.noOutput], [4, 1, 100, 110, 10, false]);
    const wipLine = lg("JC-T-W", la.id);
    assert.deepEqual(
      [wipLine.status, wipLine.standardQty, wipLine.bayQty, wipLine.actualQty, wipLine.varianceQty, wipLine.varianceValue, wipLine.wastagePct, wipLine.actualValue],
      ["NO_OUTPUT", 0, 6, 6, 0, 0, null, 60],
      "consumption with no output in the period is not a variance and not 'not in BOM'",
    );
    const wipJob = aug.jobs.find((j) => j.jobNo === "JC-T-W")!;
    assert.deepEqual([wipJob.noOutput, wipJob.noOutputValue, wipJob.overLines, wipJob.varianceValue, wipJob.actualValue], [true, 60, 0, 0, 60]);
    assert.deepEqual(
      [aug.totals.jobs, aug.totals.lines, aug.totals.overLines, aug.totals.standardValue, aug.totals.actualValue, aug.totals.varianceValue, aug.totals.wastagePct, aug.totals.noOutputJobs, aug.totals.noOutputValue],
      [2, 3, 1, 100, 110, 10, 10, 1, 60],
      "totals compare like for like; the no-output consumption is reported apart",
    );
    assert.deepEqual(aug.byFinishedItem.map((g) => [g.label.split(" · ")[0], g.jobs, g.output, g.actualValue]), [["T-FGL", 1, 4, 110]], "roll-ups leave out jobs with no output");
    // The batch date bounds the legacy batch like completedAt would.
    const sep = await sr.bomVariance({ from: "2026-09-01", to: "2026-09-30" });
    assert.ok(!sep.jobs.some((j) => j.jobNo === "PB-T-L1" || j.jobNo === "JC-T-W"), "August jobs are outside September");
    const augLb = await sr.bomVariance({ from: "2026-08-01", to: "2026-08-31", componentId: lb.id });
    assert.deepEqual(augLb.jobs.map((j) => j.jobNo), ["PB-T-L1"], "a job without a line for the component is not listed");
    assert.deepEqual(augLb.lines.map((l) => [l.jobNo, l.componentId]), [["PB-T-L1", lb.id]]);
    const augCsv = await call(api.bomVarianceReport(qs("from=2026-08-01&to=2026-08-31&format=csv"), admin));
    assert.match(augCsv.text, /No output in period/);

    const varianceJson = ok(await call(api.bomVarianceReport(qs(`from=2026-11-01&to=2026-11-30&jobcardId=${jc.id}`), staff)));
    assert.equal(varianceJson.jobs.length, 1);
    const varianceCsv = await call(api.bomVarianceReport(qs("from=2026-11-01&to=2026-11-30&format=csv"), admin));
    assert.equal(varianceCsv.status, 200);
    assert.match(varianceCsv.text, /JC-T-1/);
    rejected(await call(api.bomVarianceReport(qs(""), operator)), 403);

    /* ── 5. Inventory planning: SLOW > 90 days, DEAD > 180 days, suggested = max(reorderQty, min − ATP) ── */
    const slow = await item("T-SLOW");
    const dead = await item("T-DEAD");
    const dead2 = await item("T-DEAD2");
    const low1 = await item("T-LOW1", { minStock: 50, reorderQty: 100 });
    const low2 = await item("T-LOW2", { minStock: 40 });
    const retired = await item("T-RETIRED", { minStock: 10 });
    await move(slow.id, RM.id, day("2026-08-01"), "OPENING", 10);
    await move(dead.id, RM.id, day("2026-05-01"), "OPENING", 5);
    await move(dead2.id, RM.id, day("2026-04-01"), "GRN", 5);
    await move(dead2.id, RM.id, day("2026-12-01"), "TRANSFER_OUT", -5); // a move between stores is not movement
    await move(dead2.id, FGW.id, day("2026-12-01"), "TRANSFER_IN", 5);
    await move(retired.id, RM.id, day("2026-06-01"), "OPENING", 4);
    await prisma.item.update({ where: { id: retired.id }, data: { isActive: false } });
    await move(low1.id, RM.id, day("2026-12-20"), "GRN", 30);
    await move(low2.id, RM.id, day("2026-12-20"), "GRN", 10);
    await prisma.purchaseOrder.create({
      data: { number: "PO-T-1", date: day("2026-12-21"), partyId: vendor.id, status: "APPROVED", lines: { create: [{ itemId: low1.id, description: "Test item T-LOW1", qty: 80, rate: 15 }] } },
    });
    await prisma.purchaseOrder.create({
      data: { number: "PO-T-2", date: day("2026-12-21"), partyId: vendor.id, status: "CANCELLED", lines: { create: [{ itemId: low2.id, description: "Test item T-LOW2", qty: 500, rate: 15 }] } },
    });
    await prisma.purchaseRequisition.create({
      data: { number: "REQ-T-1", date: day("2026-12-22"), status: "APPROVED", lines: { create: [{ itemId: low2.id, qty: 5 }] } },
    });

    const plan = await sr.inventoryPlanning({}, prisma, now);
    const p = (id: number) => {
      const r = plan.rows.find((x) => x.itemId === id);
      assert.ok(r, `planning row for item #${id}`);
      return r;
    };
    assert.deepEqual([p(slow.id).movementClass, p(slow.id).daysIdle, p(slow.id).lastMovement], ["SLOW", 146, "2026-08-01"]);
    assert.deepEqual([p(dead.id).movementClass, p(dead.id).daysIdle], ["DEAD", 238]);
    assert.deepEqual([p(dead2.id).movementClass, p(dead2.id).lastMovement], ["DEAD", "2026-04-01"]);
    assert.deepEqual([p(retired.id).movementClass, p(retired.id).isActive, p(retired.id).suggested], ["DEAD", false, 0], "inactive items holding stock are listed, never reordered");
    const l1 = p(low1.id);
    assert.deepEqual([l1.movementClass, l1.atp, l1.needsReorder, l1.suggested, l1.onOrder, l1.toOrder], ["ACTIVE", 30, true, 100, 80, 0]);
    const l2 = p(low2.id);
    assert.deepEqual([l2.atp, l2.suggested, l2.onOrder, l2.openIndent, l2.toOrder], [10, 30, 0, 5, 25], "the cancelled PO is not on order");
    assert.ok(!plan.rows.some((r) => r.itemId === svc.id), "service items are not planned");
    assert.ok(plan.totals.dead >= 3 && plan.totals.slow >= 1);
    near(plan.totals.deadValue, plan.rows.filter((r) => r.movementClass === "DEAD").reduce((s, r) => s + r.value, 0), "dead stock value");

    const deadOnly = await sr.inventoryPlanning({ movementClass: "DEAD" }, prisma, now);
    assert.ok(deadOnly.rows.length >= 3 && deadOnly.rows.every((r) => r.movementClass === "DEAD"));
    const reorderOnly = await sr.inventoryPlanning({ reorderOnly: true }, prisma, now);
    assert.ok(reorderOnly.rows.some((r) => r.itemId === low1.id) && reorderOnly.rows.every((r) => r.needsReorder));
    const planCsv = await call(api.inventoryPlanningReport(qs("format=csv"), admin));
    assert.equal(planCsv.status, 200);
    assert.match(planCsv.text, /T-LOW2/);
    rejected(await call(api.inventoryPlanningReport(qs("class=NOPE"), admin)), 422);
    rejected(await call(api.inventoryPlanningReport(qs(""), engineer)), 403);

    /* ── 6. Route rules: GET only, reports for the reports, stock readers for the buckets ── */
    assert.deepEqual(stockReportsExt.permission?.("GET", ["stock-reports", "statement"]), { kind: "module", module: "reports", action: "read" });
    assert.deepEqual(stockReportsExt.permission?.("GET", ["stock-reports", "buckets"]), { kind: "module", module: "stock", action: "read" });
    assert.equal(stockReportsExt.permission?.("POST", ["stock-reports", "statement"]), undefined);
    assert.equal(stockReportsExt.permission?.("GET", ["stock-reports", "statement", "1"]), undefined);
    assert.equal(stockReportsExt.permission?.("GET", ["stock-reports", "toString"]), undefined);
    assert.equal(stockReportsExt.permission?.("GET", ["stock"]), undefined);
    assert.equal(authorizeRoute("GET", ["stock-reports", "statement"], staff), null);
    assert.equal(authorizeRoute("GET", ["stock-reports", "statement"], engineer)?.status, 403);
    assert.equal(authorizeRoute("GET", ["stock-reports", "bom-variance"], operator)?.status, 403);
    assert.equal(authorizeRoute("GET", ["stock-reports", "buckets"], engineer), null);
    assert.equal(authorizeRoute("GET", ["stock-reports", "buckets"], operator)?.status, 403);
    assert.equal(authorizeRoute("POST", ["stock-reports", "statement"], admin)?.status, 404);
    const req = (url: string) => new NextRequest(`http://localhost/api/${url}`);
    const viaExt = ok(await call(stockReportsExt.get!(req(`stock-reports/statement?from=2026-11-01&to=2026-11-30&itemId=${stm.id}`), ["stock-reports", "statement"], admin)));
    assert.equal(viaExt.rows.length, 3);
    assert.equal(await stockReportsExt.get!(req("stock"), ["stock"], admin), null);
    assert.equal(await stockReportsExt.post!(req("stock-reports/statement"), ["stock-reports", "statement"], {}, admin), null);
    // The BOM line the PB-T-4 batch never consumed is reported as such.
    assert.equal(allTime.lines.find((l) => l.jobNo === "PB-T-4" && l.componentId === va.id)?.status, "NOT_CONSUMED");
  } finally {
    await db.cleanup();
  }
});
