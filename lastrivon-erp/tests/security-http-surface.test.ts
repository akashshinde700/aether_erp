import assert from "node:assert/strict";
import http from "node:http";
import { it } from "node:test";
import { NextRequest } from "next/server";
import type { SessionUser } from "../src/lib/auth";
import { MODULES } from "../src/lib/permissions";
import { setupPrismaTestDb, type TestDb } from "./helpers/prismaTestDb";

const admin: SessionUser = { id: 1, email: "sec-admin@test", name: "Sec Admin", role: "ADMIN" };

/**
 * One migrated temp database for this file: `@/lib/db` evaluates its Prisma
 * client at first import, so every handler in the file must share one DB.
 */
let sharedDbPromise: Promise<TestDb> | null = null;
function sharedDb(): Promise<TestDb> {
  sharedDbPromise ??= setupPrismaTestDb();
  return sharedDbPromise;
}
import { after } from "node:test";
after(async () => {
  if (!sharedDbPromise) return;
  const db = await sharedDbPromise;
  await db.cleanup();
});

it("maps every API resource module to a real module in the permission matrix", async () => {
  await sharedDb();
  // Dynamic import: rbac.ts -> lib/api.ts -> lib/db.ts binds its client on first import.
  const { RESOURCE_MODULE } = await import("../src/server/api/rbac");
  const modules = Object.keys(MODULES);
  assert.ok(modules.length >= 50, `Expected the full module matrix, got ${modules.length}`);
  const missing = Object.entries(RESOURCE_MODULE).filter(([, module]) => !modules.includes(module));
  assert.deepEqual(missing, [], `RESOURCE_MODULE references unknown modules: ${JSON.stringify(missing)}`);
});

it("declares GET /reports/<name> only: the bare /reports is no route (the router serves no list there)", async () => {
  await sharedDb();
  const { authorizeRoute, resolveRoutePermission } = await import("../src/server/api/rbac");
  assert.deepEqual(resolveRoutePermission("GET", ["reports"]), { kind: "unknown" });
  assert.equal(authorizeRoute("GET", ["reports"], admin)?.status, 404, "an undeclared route answers 404 before any handler");
  const reportsRead = { kind: "module", module: "reports", action: "read" };
  // built-in reports (route.ts) and the ones the extensions serve (financeReports, apMatch, dispatchBilling)
  for (const name of ["general-ledger", "gstr-1", "gstr-3b", "receivables-aging", "tally-masters", "tally-vouchers", "cash-book", "three-way-match", "dispatch-unbilled"]) {
    assert.deepEqual(resolveRoutePermission("GET", ["reports", name]), reportsRead, `GET /reports/${name}`);
  }
  assert.deepEqual(resolveRoutePermission("GET", ["reports", "purchase-suggestions"]), { kind: "module", module: "purchase-orders", action: "read" });
  assert.equal(resolveRoutePermission("GET", ["reports", "no-such-report"]).kind, "unknown");
  // the stock statement is served under /stock-reports, not /reports
  assert.deepEqual(resolveRoutePermission("GET", ["stock-reports", "statement"]), reportsRead);
  assert.equal(resolveRoutePermission("GET", ["reports", "stock-statement"]).kind, "unknown");
  // other bare list routes are unchanged
  assert.deepEqual(resolveRoutePermission("GET", ["parties"]), { kind: "module", module: "parties", action: "read" });
  assert.deepEqual(resolveRoutePermission("POST", ["reports"]), { kind: "unknown" });
});

it("scopes jobwork transactions to jobcards the OPERATOR / PROJECT_ENGINEER / DEPARTMENT_HEAD can access", async () => {
  const db = await sharedDb();
  const { prisma } = db;
  {
    const { listJobworkTransactions, getJobworkTransaction } = await import("../src/server/api/jobworkTransactions");
    const partyA = await prisma.party.create({ data: { code: "JW-A", name: "Jobwork A", type: "CUSTOMER", stateCode: 27 } });
    const partyB = await prisma.party.create({ data: { code: "JW-B", name: "Jobwork B", type: "CUSTOMER", stateCode: 27 } });
    const department = await prisma.department.create({ data: { code: "JW-DEPT", name: "Jobwork dept" } });
    const operatorRow = await prisma.user.create({ data: { email: "jw-op@test", name: "JW Op", role: "OPERATOR", departmentId: department.id, passwordHash: "x" } });
    const peRow = await prisma.user.create({ data: { email: "jw-pe@test", name: "JW PE", role: "PROJECT_ENGINEER", passwordHash: "x" } });
    const dhRow = await prisma.user.create({ data: { email: "jw-dh@test", name: "JW DH", role: "DEPARTMENT_HEAD", departmentId: department.id, passwordHash: "x" } });
    const operator: SessionUser = { id: operatorRow.id, email: operatorRow.email, name: operatorRow.name, role: "OPERATOR", departmentId: department.id };
    const pe: SessionUser = { id: peRow.id, email: peRow.email, name: peRow.name, role: "PROJECT_ENGINEER" };
    const dh: SessionUser = { id: dhRow.id, email: dhRow.email, name: dhRow.name, role: "DEPARTMENT_HEAD", departmentId: department.id };

    const makeTx = (number: string, partyId: number) =>
      prisma.jobworkTransaction.create({
        data: { number, date: new Date("2026-12-01T00:00:00.000Z"), inwardPartyId: partyId, outwardPartyId: partyId, billToPartyId: partyId, originalBillToPartyId: partyId },
      });
    const mine = await makeTx("JWT-MINE", partyA.id);
    const other = await makeTx("JWT-OTHER", partyB.id);
    const date = new Date("2026-12-01T00:00:00.000Z");
    // Assigned to the operator and PE; the other transaction has no jobcard link.
    const jobcard = await prisma.jobcard.create({
      data: {
        number: "JC-JW-MINE", date, itemDescription: "Scoped job", qtyOrdered: 1, status: "IN_PROGRESS",
        transactionId: mine.id, assignedOperatorId: operator.id, projectEngineerId: pe.id,
      },
    });
    // An assignment ties the department head to the jobcard through an attachment.
    const attachment = await prisma.attachment.create({
      data: { refType: "JOBCARD", refId: jobcard.id, filename: "d.pdf", storedName: "d.pdf", mimeType: "application/pdf", size: 1 },
    });
    await prisma.assignment.create({
      data: { attachmentId: attachment.id, assignedById: admin.id, assignedToId: operator.id, departmentId: department.id, status: "IN_PROGRESS" },
    });

    for (const user of [operator, pe, dh]) {
      const listRes = await listJobworkTransactions(user);
      assert.equal(listRes.status, 200);
      const rows = await listRes.json() as { id: number; number: string }[];
      assert.deepEqual(rows.map((r) => r.number), ["JWT-MINE"], `${user.role} sees only the scoped transaction`);
      const own = await getJobworkTransaction(mine.id, user);
      assert.equal(own.status, 200, `${user.role} can open its scoped transaction`);
      const denied = await getJobworkTransaction(other.id, user);
      assert.equal(denied.status, 403, `${user.role} is denied an unscoped transaction`);
    }

    const all = (await (await listJobworkTransactions(admin)).json() as { number: string }[]).filter((r) => r.number.startsWith("JWT-"));
    assert.equal(all.length, 2, "admin sees every transaction");
  }
});

it("rejects oversized attachment uploads before parsing and rolls back partial batches", async () => {
  const db = await sharedDb();
  const { prisma } = db;
  {
    const { uploadAttachments } = await import("../src/server/api/attachments");
    const { MAX_UPLOAD_MB } = await import("../src/lib/attachments");
    await prisma.company.create({ data: { name: "Att Co", gstin: "27AAAAA0000A1Z5", stateCode: 27 } });
    const customer = await prisma.party.create({ data: { code: "ATT-CUS", name: "Att Customer", type: "CUSTOMER", stateCode: 27 } });
    const inv = await prisma.salesInvoice.create({
      data: { number: "INV-ATT-1", date: new Date("2026-12-01T00:00:00.000Z"), partyId: customer.id, status: "ISSUED", subtotal: 100, total: 100 },
    });
    const supplier = await prisma.party.create({ data: { code: "ATT-SUP", name: "Att Supplier", type: "SUPPLIER" } });
    // A vendor bill exists so the same cap applies to another ref type.
    await prisma.vendorBill.create({
      data: { number: "VB-ATT-1", date: new Date("2026-12-01T00:00:00.000Z"), partyId: supplier.id, status: "DRAFT", subtotal: 100, total: 100 },
    });

    // 1. A declared Content-Length over the 50 MB request cap is refused with 413
    //    without ever touching formData().
    let parsed = false;
    const hugeRequest = {
      headers: new Headers({ "content-length": String(51 * 1024 * 1024) }),
      formData: async () => { parsed = true; throw new Error("formData must not be called"); },
    } as unknown as NextRequest;
    const huge = await uploadAttachments(hugeRequest, admin, "INVOICE", inv.id);
    assert.equal(huge.status, 413, `unexpected: ${huge.status} ${await huge.clone().text()}`);
    assert.equal(parsed, false, "oversized body is rejected before multipart parsing");

    // 1b. A missing or non-numeric Content-Length (chunked upload) is refused with
    //     411 before formData() can buffer an unbounded body.
    for (const headers of [new Headers(), new Headers({ "content-length": "abc" }), new Headers({ "content-length": "-5" })]) {
      parsed = false;
      const chunked = await uploadAttachments({
        headers,
        formData: async () => { parsed = true; throw new Error("formData must not be called"); },
      } as unknown as NextRequest, admin, "INVOICE", inv.id);
      assert.equal(chunked.status, 411, `unexpected: ${chunked.status} ${await chunked.clone().text()}`);
      assert.equal(parsed, false, "length-less body is rejected before multipart parsing");
    }
    // A small declared length that understates the real body still hits the actual caps below.
    const declared = () => new Headers({ "content-length": "1024" });

    // 2. A multi-file batch whose total exceeds the per-request cap is refused.
    const bigFile = (name: string, bytes: Uint8Array<ArrayBuffer>) => new File([bytes], name, { type: "application/pdf" });
    const pdfHeader = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]); // %PDF-
    const oneOverMax: Uint8Array<ArrayBuffer> = new Uint8Array(MAX_UPLOAD_MB * 1024 * 1024 + 1);
    oneOverMax.set(pdfHeader);
    const files = Array.from({ length: 6 }, (_, i) => bigFile(`file-${i}.pdf`, oneOverMax));
    const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
    assert.ok(totalBytes > 50 * 1024 * 1024, "test fixture exceeds the 50 MB request cap");
    const form = new FormData();
    form.set("category", "GENERAL");
    for (const f of files) form.append("files", f);
    const batchRequest = { headers: declared(), formData: async () => form } as unknown as NextRequest;
    const batch = await uploadAttachments(batchRequest, admin, "INVOICE", inv.id);
    assert.equal(batch.status, 413);
    assert.equal(await prisma.attachment.count({ where: { refType: "INVOICE", refId: inv.id } }), 0,
      "no attachment rows are left behind");

    // 3. A single file over the 10 MB per-file cap fails with its own error and
    //    leaves nothing behind.
    const overFile: Uint8Array<ArrayBuffer> = new Uint8Array(MAX_UPLOAD_MB * 1024 * 1024 + 1);
    overFile.set(pdfHeader);
    const singleForm = new FormData();
    singleForm.set("category", "GENERAL");
    singleForm.append("files", new File([overFile], "too-big.pdf", { type: "application/pdf" }));
    const single = await uploadAttachments(
      { headers: declared(), formData: async () => singleForm } as unknown as NextRequest,
      admin, "INVOICE", inv.id,
    );
    assert.equal(single.status, 400);
    assert.match((await single.json() as { error: string }).error, /File too large/);

    // 4. The per-record cap (100 files) is enforced before any file is written.
    const supplier2 = await prisma.party.create({ data: { code: "ATT-SUP2", name: "Att Supplier 2", type: "SUPPLIER" } });
    const bill2 = await prisma.vendorBill.create({
      data: { number: "VB-ATT-2", date: new Date("2026-12-01T00:00:00.000Z"), partyId: supplier2.id, status: "DRAFT", subtotal: 100, total: 100 },
    });
    const tinyPdf = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]);
    await prisma.attachment.createMany({
      data: Array.from({ length: 100 }, (_, i) => ({
        refType: "VENDOR_BILL", refId: bill2.id, filename: `existing-${i}.pdf`, storedName: `existing-${i}.pdf`,
        mimeType: "application/pdf", size: tinyPdf.byteLength,
      })),
    });
    const capForm = new FormData();
    capForm.set("category", "GENERAL");
    capForm.append("files", new File([tinyPdf], "overflow.pdf", { type: "application/pdf" }));
    const capped = await uploadAttachments(
      { headers: declared(), formData: async () => capForm } as unknown as NextRequest,
      admin, "VENDOR_BILL", bill2.id,
    );
    assert.equal(capped.status, 400);
    assert.match((await capped.json() as { error: string }).error, /Per-record attachment limit \(100\) exceeded/);
    assert.equal(await prisma.attachment.count({ where: { refType: "VENDOR_BILL", refId: bill2.id } }), 100);

    // 5. A magic-byte mismatch is rejected even with a .pdf extension and PDF mime.
    const fakeForm = new FormData();
    fakeForm.set("category", "GENERAL");
    fakeForm.append("files", new File([new Uint8Array([0x4d, 0x5a, 0x90, 0x00])], "fake.pdf", { type: "application/pdf" }));
    const fake = await uploadAttachments(
      { headers: declared(), formData: async () => fakeForm } as unknown as NextRequest,
      admin, "INVOICE", inv.id,
    );
    assert.equal(fake.status, 400);
    assert.match((await fake.json() as { error: string }).error, /do not match declared type/);
    assert.equal(await prisma.attachment.count({ where: { refType: "INVOICE", refId: inv.id } }), 0);
  }
});

it("auth routes rate-limit demo access, set cookie flags, log out and gate demo login", async () => {
  const db = await sharedDb();
  const { prisma } = db;
  {
    const demoLogin = await import("../src/app/api/auth/demo-login/route");
    const demoAccounts = await import("../src/app/api/auth/demo-accounts/route");
    const logout = await import("../src/app/api/auth/logout/route");
    const { loginIpLimiter, loginEmailLimiter, demoAccountsIpLimiter } = await import("../src/lib/rate-limit");
    const { SESSION_COOKIE, SESSION_MAX_AGE_SECONDS } = await import("../src/lib/auth");

    const envPrev = { demo: process.env.NEXT_PUBLIC_DEMO_LOGIN, allow: process.env.ALLOW_DEMO_LOGIN };
    const mutableEnv = process.env as Record<string, string | undefined>;
    try {
      // ── demo login disabled matrix ──
      delete process.env.NEXT_PUBLIC_DEMO_LOGIN;
      process.env.NEXT_PUBLIC_DEMO_LOGIN = "false";
      const disabled = await demoLogin.POST(new NextRequest("http://localhost/api/auth/demo-login", {
        method: "POST", headers: { host: "localhost", origin: "http://localhost" }, body: JSON.stringify({ email: "admin@shreeforge.example.com" }),
      }));
      assert.equal(disabled.status, 404, "demo login is off unless explicitly enabled");

      process.env.NEXT_PUBLIC_DEMO_LOGIN = "true";
      const disabledAccounts = await demoAccounts.GET(new NextRequest("http://localhost/api/auth/demo-accounts", { headers: { host: "localhost" } }));
      assert.notEqual(disabledAccounts.status, 500);
      process.env.NEXT_PUBLIC_DEMO_LOGIN = "false";

      // ── cross-origin requests are refused ──
      process.env.NEXT_PUBLIC_DEMO_LOGIN = "true";
      const crossOrigin = await demoLogin.POST(new NextRequest("http://localhost/api/auth/demo-login", {
        method: "POST",
        headers: { host: "localhost", origin: "https://evil.example" },
        body: JSON.stringify({ email: "admin@shreeforge.example.com" }),
      }));
      assert.equal(crossOrigin.status, 403);

      // ── enabled: unknown account is 400, real account signs in with cookie flags ──
      const user = await prisma.user.create({
        data: { email: "admin@shreeforge.example.com", name: "Demo Admin", role: "ADMIN", passwordHash: "x" },
      });
      const unknown = await demoLogin.POST(new NextRequest("http://localhost/api/auth/demo-login", {
        method: "POST", headers: { host: "localhost", origin: "http://localhost", "x-forwarded-for": "10.9.9.1" },
        body: JSON.stringify({ email: "nobody@example.com" }),
      }));
      assert.equal(unknown.status, 400);

      const signedIn = await demoLogin.POST(new NextRequest("http://localhost/api/auth/demo-login", {
        method: "POST", headers: { host: "localhost", origin: "http://localhost", "x-forwarded-for": "10.9.9.2" },
        body: JSON.stringify({ email: "admin@shreeforge.example.com" }),
      }));
      assert.equal(signedIn.status, 200);
      const cookie = signedIn.headers.get("set-cookie") ?? "";
      assert.match(cookie, new RegExp(`^${SESSION_COOKIE}=`));
      assert.match(cookie, /HttpOnly/i);
      assert.match(cookie, /SameSite=lax/i);
      assert.match(cookie, new RegExp(`Max-Age=${SESSION_MAX_AGE_SECONDS}`));
      assert.doesNotMatch(cookie, /Secure/i, "plain-HTTP requests do not get a Secure cookie");
      assert.equal((await signedIn.json() as { user: { email: string } }).user.email, user.email);
      assert.ok(await prisma.auditLog.findFirst({ where: { action: "DEMO_LOGIN", userEmail: user.email } }), "demo login is audited");

      // HTTPS requests do get Secure.
      const secureLogin = await demoLogin.POST(new NextRequest("https://erp.example.com/api/auth/demo-login", {
        method: "POST", headers: { host: "erp.example.com", origin: "https://erp.example.com", "x-forwarded-for": "10.9.9.3" },
        body: JSON.stringify({ email: "admin@shreeforge.example.com" }),
      }));
      assert.equal(secureLogin.status, 200);
      assert.match(secureLogin.headers.get("set-cookie") ?? "", /Secure/i);

      // ── demo-accounts listing: disabled is 404, enabled returns accounts without passwords ──
      process.env.NEXT_PUBLIC_DEMO_LOGIN = "false";
      const offAccounts = await demoAccounts.GET(new NextRequest("http://localhost/api/auth/demo-accounts", { headers: { host: "localhost" } }));
      assert.equal(offAccounts.status, 404);
      process.env.NEXT_PUBLIC_DEMO_LOGIN = "true";
      const onAccounts = await demoAccounts.GET(new NextRequest("http://localhost/api/auth/demo-accounts", {
        headers: { host: "localhost", "x-forwarded-for": "10.9.9.4" },
      }));
      assert.equal(onAccounts.status, 200);
      const accountsBody = await onAccounts.json() as { accounts: { email: string; role: string }[] };
      assert.ok(accountsBody.accounts.some((a) => a.email === "admin@shreeforge.example.com"));
      assert.equal(JSON.stringify(accountsBody).includes("password"), false, "passwords are never exposed");

      // ── demo-login is IP rate limited even though it is passwordless ──
      const limiterIp = "203.0.113.77";
      loginIpLimiter.reset(limiterIp);
      // Use up most of the (coarse, 100-attempt) IP budget directly, then let demo-login exhaust it.
      for (let i = 0; i < 95; i += 1) loginIpLimiter.check(limiterIp);
      let lastStatus = 0;
      for (let i = 0; i < 10; i += 1) {
        const res = await demoLogin.POST(new NextRequest("http://localhost/api/auth/demo-login", {
          method: "POST",
          headers: { host: "localhost", origin: "http://localhost", "x-forwarded-for": limiterIp },
          body: JSON.stringify({ email: "unknown@example.com" }),
        }));
        lastStatus = res.status;
        if (res.status === 429) {
          assert.ok(Number(res.headers.get("retry-after")) > 0, "429 carries retry-after");
          break;
        }
      }
      assert.equal(lastStatus, 429, "demo-login hits the shared IP limiter");
      assert.equal(loginIpLimiter.check(limiterIp).allowed, false);
      loginIpLimiter.reset(limiterIp);

      // demo-accounts has its own budget and does not consume the login budget.
      const acctIp = "203.0.113.78";
      demoAccountsIpLimiter.reset(acctIp);
      loginIpLimiter.reset(acctIp);
      for (let i = 0; i < 65; i += 1) {
        const res = await demoAccounts.GET(new NextRequest("http://localhost/api/auth/demo-accounts", {
          headers: { host: "localhost", "x-forwarded-for": acctIp },
        }));
        if (res.status === 429) break;
      }
      assert.equal(demoAccountsIpLimiter.check(acctIp).allowed, false, "demo-accounts is rate limited");
      assert.equal(loginIpLimiter.check(acctIp).allowed, true, "listing demo accounts never consumes the sign-in budget");
      demoAccountsIpLimiter.reset(acctIp);
      loginIpLimiter.reset(acctIp);
      loginEmailLimiter.reset("admin@shreeforge.example.com");

      // ── logout clears the cookie ──
      const out = await logout.POST(new NextRequest("http://localhost/api/auth/logout", {
        method: "POST", headers: { host: "localhost", origin: "http://localhost" },
      }));
      assert.equal(out.status, 303);
      const outCookie = out.headers.get("set-cookie") ?? "";
      assert.match(outCookie, new RegExp(`^${SESSION_COOKIE}=;`));
      assert.match(outCookie, /Max-Age=0/);
      assert.match(outCookie, /HttpOnly/i);
      assert.equal(out.headers.get("location"), "/login");
    } finally {
      if (envPrev.demo === undefined) delete process.env.NEXT_PUBLIC_DEMO_LOGIN;
      else process.env.NEXT_PUBLIC_DEMO_LOGIN = envPrev.demo;
      if (envPrev.allow === undefined) delete process.env.ALLOW_DEMO_LOGIN;
      else process.env.ALLOW_DEMO_LOGIN = envPrev.allow;
      void mutableEnv;
    }
  }
});

it("rate-limits /api/auth/login per (IP, account), per account and coarsely per IP with retry-after", async () => {
  const db = await sharedDb();
  const loginRoute = await import("../src/app/api/auth/login/route");
  const { loginIpLimiter, loginEmailLimiter, loginAccountLimiter, loginAttemptKey } = await import("../src/lib/rate-limit");

  const attempt = (ip: string, email: string, password = "wrong-password") =>
    loginRoute.POST(new NextRequest("http://localhost/api/auth/login", {
      method: "POST",
      headers: { host: "localhost", origin: "http://localhost", "x-forwarded-for": ip, "content-type": "application/json" },
      body: JSON.stringify({ email, password }),
    }));

  // 1. One (IP, account) pair gets 10 failed attempts; the 11th is limited with retry-after.
  const ip = "203.0.113.90";
  const email = "target@example.com";
  loginIpLimiter.reset(ip);
  const pairStatuses: number[] = [];
  for (let i = 0; i < 11; i += 1) {
    const res = await attempt(ip, email);
    pairStatuses.push(res.status);
    if (res.status === 429) {
      assert.ok(Number(res.headers.get("retry-after")) > 0, "429 carries retry-after");
      break;
    }
  }
  assert.equal(pairStatuses.filter((x) => x === 401).length, 10, "10 wrong-password attempts are evaluated");
  assert.equal(pairStatuses[pairStatuses.length - 1], 429, "the 11th attempt for this (IP, account) is limited");

  // 2. The same attacker cannot lock the account (or anyone else) out for other clients:
  //    a different IP still reaches the credential check, as does another account on the same IP.
  const otherIp = "198.51.100.7";
  loginIpLimiter.reset(otherIp);
  assert.equal((await attempt(otherIp, email)).status, 401, "a victim on another IP is not locked out");
  assert.equal((await attempt(ip, "colleague@example.com")).status, 401, "other accounts behind the same IP are not locked out");
  loginEmailLimiter.reset(loginAttemptKey(ip, email));
  loginEmailLimiter.reset(loginAttemptKey(otherIp, email));
  loginEmailLimiter.reset(loginAttemptKey(ip, "colleague@example.com"));
  loginAccountLimiter.reset(email);
  loginAccountLimiter.reset("colleague@example.com");

  // 3. A coarse per-IP ceiling (100) still applies across accounts.
  const floodIp = "203.0.113.91";
  loginIpLimiter.reset(floodIp);
  for (let i = 0; i < 100; i += 1) assert.equal(loginIpLimiter.check(floodIp).allowed, true);
  const flooded = await attempt(floodIp, "anyone@example.com");
  assert.equal(flooded.status, 429);
  assert.ok(Number(flooded.headers.get("retry-after")) > 0);
  loginIpLimiter.reset(floodIp);

  // 4. A distributed guesser rotating IPs hits the cross-IP account ceiling (50).
  const spread = "spread@example.com";
  loginAccountLimiter.reset(spread);
  for (let i = 0; i < 50; i += 1) loginAccountLimiter.check(spread);
  const spreadIp = "198.51.100.50";
  loginIpLimiter.reset(spreadIp);
  const spreadRes = await attempt(spreadIp, spread);
  assert.equal(spreadRes.status, 429);
  assert.equal(loginEmailLimiter.check(loginAttemptKey(spreadIp, spread)).remaining, 9,
    "an attempt refused by the account ceiling is refunded to the (IP, account) budget");
  loginAccountLimiter.reset(spread);
  loginEmailLimiter.reset(loginAttemptKey(spreadIp, spread));

  // 5. A successful sign-in resets its (IP, account) and account budgets and refunds the IP budget.
  const bcrypt = (await import("bcryptjs")).default;
  const okEmail = "rate-ok@example.com";
  await db.prisma.user.create({ data: { email: okEmail, name: "Rate OK", role: "STAFF", passwordHash: await bcrypt.hash("right-password", 4) } });
  const okIp = "203.0.113.92";
  loginIpLimiter.reset(okIp);
  for (let i = 0; i < 3; i += 1) assert.equal((await attempt(okIp, okEmail)).status, 401);
  assert.equal((await attempt(okIp, okEmail, "right-password")).status, 200);
  assert.equal(loginEmailLimiter.check(loginAttemptKey(okIp, okEmail)).remaining, 9, "pair budget reset on success");
  assert.equal(loginIpLimiter.check(okIp).remaining, 100 - 4, "only the 3 failures (plus this probe) count against the IP");
  loginIpLimiter.reset(okIp);
  loginEmailLimiter.reset(loginAttemptKey(okIp, okEmail));
  loginIpLimiter.reset(ip);
  loginIpLimiter.reset(otherIp);
  loginIpLimiter.reset(spreadIp);

  // A cross-origin login request is refused before any credential check.
  const cross = await loginRoute.POST(new NextRequest("http://localhost/api/auth/login", {
    method: "POST",
    headers: { host: "localhost", origin: "https://evil.example", "content-type": "application/json" },
    body: JSON.stringify({ email, password: "x" }),
  }));
  assert.equal(cross.status, 403);
});

it("strips client forwarding headers at the raw Node request boundary", async () => {
  const original = http.Server.prototype.emit;
  const observed: { xff?: string | string[]; realIp?: string | string[]; host?: string | string[] }[] = [];
  const server = http.createServer((req, res) => {
    observed.push({ xff: req.headers["x-forwarded-for"], realIp: req.headers["x-real-ip"], host: req.headers.host });
    res.end("ok");
  });
  try {
    // Simulate instrumentation.node.ts without the http patch being applied:
    // the raw request is captured before any header stripping would occur.
    const port = await new Promise<number>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port));
    });

    // Patch the same way the instrumentation hook does and issue a request
    // with spoofed forwarding headers.
    // instrumentation.node has no .ts import specifier in the source hook
    // (`./instrumentation.node`), so resolve the compiled file path here.
    const nodeInstrumentation = await import(new URL("../src/instrumentation.node.ts", import.meta.url).href);
    const { patchForwardingHeaders } = nodeInstrumentation as { patchForwardingHeaders: () => void };
    patchForwardingHeaders();
    await new Promise<void>((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1", port, path: "/", method: "GET",
          headers: { "x-forwarded-for": "198.51.100.9", "x-real-ip": "198.51.100.9" },
        },
        (res) => { res.resume(); res.on("end", () => resolve()); },
      );
      req.on("error", reject);
      req.end();
    });
    assert.equal(observed.length, 1);
    // The instrumentation strips the untrusted headers from the raw request.
    assert.equal(observed[0].xff, undefined, "client x-forwarded-for is removed before Next.js reads it");
    assert.equal(observed[0].realIp, undefined, "client x-real-ip is removed before Next.js reads it");
    assert.equal(observed[0].host, `127.0.0.1:${port}`, "other headers are left intact");

    // Direct helper check: TRUST_PROXY style toggle skips stripping.
    const { stripUntrustedForwardingHeaders } = await import("../src/lib/client-ip");
    const headers: Record<string, unknown> = { "x-forwarded-for": "198.51.100.9", "x-real-ip": "198.51.100.9" };
    stripUntrustedForwardingHeaders(headers, true);
    assert.equal(headers["x-forwarded-for"], "198.51.100.9", "a trusted proxy's headers are preserved");
  } finally {
    http.Server.prototype.emit = original;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
