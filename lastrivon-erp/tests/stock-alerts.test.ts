/**
 * /analytics/inventory showed Low stock 12 / Out of stock 12 while /inventory showed 1 / 1: it
 * counted every item at or below a minimum of 0 (services and never-stocked items included) as
 * low, and every item with zero on hand as out of stock. Both pages now use stockAlerts().
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb } from "./helpers/prismaTestDb";

const admin: SessionUser = { id: 1, email: "alerts-admin@test", name: "Alerts Admin", role: "ADMIN" };

describe("stock alerts: /analytics/inventory counts like /inventory", () => {
  it("applies the Inventory dashboard's low / out-of-stock rules to item rows", async () => {
    const db = await setupPrismaTestDb();
    const { prisma } = db;
    try {
      const { stockAlerts, stockLevel } = await import("../src/lib/dashboards/common");
      const { loadInventoryDashboard } = await import("../src/lib/dashboards/inventory");
      const { stockByItem } = await import("../src/lib/stock");

      const wh = await prisma.warehouse.create({ data: { code: "WH-A", name: "Stores" } });
      const date = new Date("2026-12-01T00:00:00.000Z");
      const items: Record<string, number> = {};
      const add = async (code: string, type: "RAW_MATERIAL" | "FINISHED" | "CONSUMABLE" | "SERVICE", minStock: number, moves: [number, number][], isActive = true) => {
        const item = await prisma.item.create({ data: { code, name: `Item ${code}`, type, minStock, isActive, gstRate: 18 } });
        let balance = 0;
        for (const [qtyIn, qtyOut] of moves) {
          balance += qtyIn - qtyOut;
          await prisma.stockLedger.create({ data: { itemId: item.id, warehouseId: wh.id, date, refType: "TEST", qtyIn, qtyOut, balance } });
        }
        items[code] = item.id;
      };
      await add("SRV", "SERVICE", 0, []);                 // service, min 0: neither
      await add("SRV-MIN", "SERVICE", 5, []);             // services carry no stock: neither
      await add("FG-NEW", "FINISHED", 0, []);             // never stocked, no minimum: neither
      await add("FG-SOLD", "FINISHED", 0, [[10, 0], [0, 10]]); // stocked, sold out: out of stock only
      await add("RM-LOW", "RAW_MATERIAL", 10, [[5, 0]]);  // low (deficit 5)
      await add("RM-ZERO", "RAW_MATERIAL", 10, []);       // low (deficit 10) and out of stock
      await add("RM-EQ", "RAW_MATERIAL", 4, [[4, 0]]);    // at the minimum: low (deficit 0)
      await add("RM-OK", "RAW_MATERIAL", 4, [[9, 0]]);    // above the minimum: neither
      await add("CON-NEG", "CONSUMABLE", 0, [[0, 2]]);    // negative stock: out of stock only
      await add("OLD", "RAW_MATERIAL", 10, [], false);    // inactive: neither

      // /inventory (stockSnapshot + stockAlerts).
      const dash = await loadInventoryDashboard(admin, new Date("2026-12-20T00:00:00.000Z"));
      assert.equal(dash.kpi.low, 3);
      assert.equal(dash.kpi.outOfStock, 3);
      assert.deepEqual(dash.low.map((i) => [i.code, i.deficit]), [["RM-ZERO", 10], ["RM-LOW", 5], ["RM-EQ", 0]]);

      // /analytics/inventory reads raw item rows + stockByItem(), exactly as its page does.
      const rows = await prisma.item.findMany({ include: { uom: true, category: true } });
      const stock = await stockByItem();
      const alerts = stockAlerts(rows.map((i) => stockLevel(i, stock)));
      assert.deepEqual(alerts.low.map((l) => [l.code, l.deficit, l.qty, l.minStock]), [["RM-ZERO", 10, 0, 10], ["RM-LOW", 5, 5, 10], ["RM-EQ", 0, 4, 4]]);
      assert.deepEqual(alerts.low.map((l) => l.item.id), [items["RM-ZERO"], items["RM-LOW"], items["RM-EQ"]], "the reorder list rows keep their item");
      assert.deepEqual(alerts.outOfStock.map((l) => l.code).sort(), ["CON-NEG", "FG-SOLD", "RM-ZERO"]);
      assert.equal(alerts.low.length, dash.kpi.low);
      assert.equal(alerts.outOfStock.length, dash.kpi.outOfStock);

      // The old analytics rules, for the record: 9 "low" and 7 "out of stock" on the same data.
      assert.equal(rows.filter((i) => (stock[i.id] ?? 0) <= Number(i.minStock ?? 0) + 0.001).length, 9);
      assert.equal(rows.filter((i) => (stock[i.id] ?? 0) <= 0).length, 7);

      // /home's Low-stock KPI counts the same items (it used to count the service SRV-MIN too: 4).
      const { loadOfficeHome } = await import("../src/lib/dashboards/home");
      const home = await loadOfficeHome(admin, new Date("2026-12-20T00:00:00.000Z"));
      assert.equal(home.kpi.lowStock, dash.kpi.low);
    } finally {
      await db.cleanup();
    }
  });

  it("the analytics page uses the shared rules for its tiles and reorder list", () => {
    const src = fs.readFileSync(path.join(__dirname, "..", "src", "app", "(dashboard)", "analytics", "inventory", "page.tsx"), "utf8");
    assert.match(src, /stockAlerts\(items\.map\(\(i\) => stockLevel\(i, stock\)\)\)/);
    assert.doesNotMatch(src, /\(stock\[i\.id\] \?\? 0\) <=/, "no page-local low / out-of-stock rule");
    assert.match(src, /const lowRows = lowStock\.map\(/, "the reorder list is the low-stock list");
  });
});
