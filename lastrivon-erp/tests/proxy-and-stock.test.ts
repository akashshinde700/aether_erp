import assert from "node:assert/strict";
import { it } from "node:test";
import { NextRequest } from "next/server";
import { HttpError } from "../src/lib/api";
import { setupPrismaTestDb } from "./helpers/prismaTestDb";

/**
 * Direct unit coverage for `src/proxy.ts` (Next.js 16 proxy convention):
 * unauthenticated redirects, RBAC page gating, CSP nonce propagation and
 * cache headers. Runs the exported `proxy()` against synthetic NextRequests.
 */
it("proxy redirects unauthenticated users, gates pages by role and stamps a CSP nonce", async () => {
  const { proxy } = await import("../src/proxy");
  const { signSession, SESSION_COOKIE } = await import("../src/lib/auth");

  // 1. No session cookie → redirect to /login with a cleared cookie when a stale token exists.
  const anonymous = await proxy(new NextRequest("http://localhost:3000/home"));
  assert.equal(anonymous.status, 307);
  assert.match(anonymous.headers.get("location") ?? "", /\/login$/);
  assert.equal(anonymous.headers.get("content-security-policy"), null, "redirects don't carry the CSP page policy");

  // 2. Public routes are reachable and carry the security policy.
  const loginPage = await proxy(new NextRequest("http://localhost:3000/login"));
  assert.equal(loginPage.status, 200);
  assert.match(loginPage.headers.get("content-security-policy") ?? "", /script-src 'self' 'nonce-[^']+' 'strict-dynamic'/);
  assert.equal(loginPage.headers.get("x-middleware-request-x-nonce") !== null, true, "fresh nonce is forwarded on the request");
  assert.match(loginPage.headers.get("cache-control") ?? "", /no-store/);

  const offline = await proxy(new NextRequest("http://localhost:3000/offline"));
  assert.equal(offline.status, 200);
  assert.equal(offline.headers.get("cache-control"), null, "the offline page stays cacheable by the service worker");

  // 3. A valid session passes through with a per-request nonce; two requests get different nonces.
  const adminToken = await signSession({ id: 1, email: "proxy-admin@test", name: "Proxy Admin", role: "ADMIN" });
  const adminReq = new NextRequest("http://localhost:3000/home", { headers: { cookie: `${SESSION_COOKIE}=${adminToken}` } });
  const adminRes = await proxy(adminReq);
  assert.equal(adminRes.status, 200);
  const nonceA = adminRes.headers.get("x-middleware-request-x-nonce");
  assert.ok(nonceA && nonceA.length >= 16);
  const csp = adminRes.headers.get("content-security-policy") ?? "";
  assert.ok(csp.includes(`'nonce-${nonceA}'`), "the response CSP carries the same nonce forwarded to the request");
  assert.match(csp, /frame-ancestors 'none'/);
  assert.match(adminRes.headers.get("cache-control") ?? "", /private, no-store/);
  const adminRes2 = await proxy(adminReq);
  assert.notEqual(adminRes2.headers.get("x-middleware-request-x-nonce"), nonceA, "nonce is fresh per request");

  // 4. RBAC page gate: an OPERATOR cannot open /invoices (redirected to /home).
  const opToken = await signSession({ id: 2, email: "proxy-op@test", name: "Proxy Op", role: "OPERATOR" });
  const opInvoices = await proxy(new NextRequest("http://localhost:3000/invoices", { headers: { cookie: `${SESSION_COOKIE}=${opToken}` } }));
  assert.equal(opInvoices.status, 307);
  assert.match(opInvoices.headers.get("location") ?? "", /\/home$/);
  const opItems = await proxy(new NextRequest("http://localhost:3000/items", { headers: { cookie: `${SESSION_COOKIE}=${opToken}` } }));
  assert.equal(opItems.status, 200, "a permitted page passes");

  // 5. /new requires write: an OPERATOR with read-only items is redirected.
  const opNewItem = await proxy(new NextRequest("http://localhost:3000/items/new", { headers: { cookie: `${SESSION_COOKIE}=${opToken}` } }));
  assert.equal(opNewItem.status, 307);
  assert.match(opNewItem.headers.get("location") ?? "", /\/home$/);

  // 6. A tampered/invalid token is treated as anonymous and cleared.
  const bad = await proxy(new NextRequest("http://localhost:3000/home", { headers: { cookie: `${SESSION_COOKIE}=not-a-jwt` } }));
  assert.equal(bad.status, 307);
  assert.match(bad.headers.get("location") ?? "", /\/login$/);
  assert.match(bad.headers.get("set-cookie") ?? "", new RegExp(`^${SESSION_COOKIE}=;.*Max-Age=0`, "i"));
  assert.match(bad.headers.get("cache-control") ?? "", /no-store/, "redirect responses are never cached");
});

it("reports the backdated stock row that actually goes negative", async () => {
  const db = await setupPrismaTestDb();
  const { prisma } = db;
  try {
    const { postMovement } = await import("../src/lib/stock");
    const item = await prisma.item.create({ data: { code: "STK-BACK", name: "Backdated item", type: "RAW_MATERIAL" } });
    const wh = await prisma.warehouse.create({ data: { code: "WH-BACK", name: "Backdated warehouse" } });
    const d = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

    await postMovement({ itemId: item.id, warehouseId: wh.id, date: d("2026-10-01"), refType: "OPENING", qtyIn: 100 }, prisma);
    await postMovement({ itemId: item.id, warehouseId: wh.id, date: d("2026-10-10"), refType: "DISPATCH", qtyOut: 40 }, prisma);

    // Backdated OUT of 80 on Oct 6 leaves 20 on Oct 6; the Oct 10 row then needs
    // 40 out of 20 — the error must name 20 available / 40 out (the row that fails),
    // not the original opening balance.
    await assert.rejects(
      () => postMovement({ itemId: item.id, warehouseId: wh.id, date: d("2026-10-06"), refType: "ISSUE", qtyOut: 80 }, prisma),
      (error: unknown) => {
        assert.ok(error instanceof HttpError);
        assert.equal(error.status, 409);
        assert.match(error.message, /STK-BACK/);
        assert.match(error.message, /available 20, requested out 40/, error.message);
        return true;
      },
    );
    // Nothing was written or rebalanced by the failed attempt.
    const rows = await prisma.stockLedger.findMany({ where: { itemId: item.id }, orderBy: { date: "asc" } });
    assert.deepEqual(rows.map((r) => Number(r.balance)), [100, 60]);
  } finally {
    await db.cleanup();
  }
});
