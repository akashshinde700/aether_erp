import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it } from "node:test";
import { pathToFileURL } from "node:url";
import { parseEnv } from "node:util";
import { setupPrismaTestDb } from "./helpers/prismaTestDb";

/*
 * Round-2 wrap-up for config, e2e and seeds:
 *  - e2e/sweep.mjs tolerates a 404 on every route that opens record id 1, nested ones included
 *    (/rfqs/1/compare, /eway-bills/1/edit, ...), and fails fast when a round-2 hub is no longer discovered;
 *  - .env.example documents the e-way bill limits read by ewbThresholds as optional (commented-out) settings,
 *    so deploy.py's env report does not list them as missing on servers that rely on the defaults;
 *  - the demo e-way bill seed uses a transporter GSTIN with a valid check digit.
 */

const appDir = path.resolve(__dirname, "..");
const sweepFile = path.join(appDir, "e2e", "sweep.mjs");

type Sweep = { ALL: string[]; REQUIRED_ROUTES: string[]; recordRoute: (url: string) => boolean };

const ROUND2_HUBS = [
  "/mrp", "/rfqs", "/vendor-prices", "/lots", "/lots/trace", "/quality-templates",
  "/routings", "/work-centers", "/capacity", "/shifts", "/downtime", "/downtime/logs", "/oee",
  "/proforma-invoices", "/eway-bills", "/advances", "/tds", "/service-calls", "/pm",
];

/** Nested routes on record id 1 that used to be reported as "page 404" when that record is missing or not editable. */
const NESTED_RECORD_ROUTES = [
  "/rfqs/1/compare", "/rfqs/1/quotes/new", "/downtime/1/edit", "/downtime/logs/1/edit", "/pm/projects/1/edit",
  "/proforma-invoices/1/edit", "/eway-bills/1/edit", "/quality-templates/1/edit", "/service-calls/1/edit",
  "/service-calls/contracts/1/edit",
];

function dirNames(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    out.push(e.name, ...dirNames(path.join(dir, e.name)));
  }
  return out;
}

it("e2e sweep: a 404 on any record-id route is tolerated, other routes must not 404, round-2 hubs fail fast", async () => {
  const prevUsers = process.env.TEST_USERS;
  const prevCwd = process.cwd();
  const fake = fs.mkdtempSync(path.join(os.tmpdir(), "sweep-routes-"));
  // The sweep refuses to load without credentials; these are never used because nothing is visited.
  process.env.TEST_USERS = JSON.stringify([["sweep-check@example.test", "not-used"]]);
  try {
    process.chdir(appDir);
    const sweep = (await import(pathToFileURL(sweepFile).href)) as Sweep;

    // ── 1. which 404s are acceptable ──
    for (const url of NESTED_RECORD_ROUTES) {
      assert.ok(sweep.ALL.includes(url), `${url} is discovered from src/app`);
      assert.equal(sweep.recordRoute(url), true, `${url} may 404 when record 1 is missing or not editable`);
    }
    for (const url of ["/items/1", "/rfqs/1/quotes/1", "/settings/audit/1/1", "/quotations/new/deal/1/1", "/eway-bills/1/print"]) {
      assert.equal(sweep.recordRoute(url), true, `${url} is a record route`);
    }
    for (const url of [...ROUND2_HUBS, "/rfqs/new", "/items", "/items/new", "/home", "/", "/reports/10", "/x/12/edit", "/a/1x", "/v1"]) {
      assert.equal(sweep.recordRoute(url), false, `${url} must not 404`);
    }
    // Only dynamic [id] segments become "1": no static folder is named "1", so the exemption never hides a real page.
    assert.equal(dirNames(path.join(appDir, "src", "app")).includes("1"), false, "src/app has no static folder named 1");
    const recordRoutes = sweep.ALL.filter((u) => sweep.recordRoute(u));
    const staticRoutes = sweep.ALL.filter((u) => !sweep.recordRoute(u));
    assert.ok(recordRoutes.length >= 40, `record routes discovered: ${recordRoutes.length}`);
    assert.ok(staticRoutes.length >= 150, `static routes discovered: ${staticRoutes.length}`);
    for (const hub of ROUND2_HUBS) assert.ok(staticRoutes.includes(hub), `${hub} is swept as a static route`);

    // ── 2. the round-2 hubs are required and all discovered ──
    for (const hub of ROUND2_HUBS) {
      assert.ok(sweep.REQUIRED_ROUTES.includes(hub), `${hub} is a required route`);
      assert.ok(sweep.ALL.includes(hub), `${hub} is discovered`);
    }
    assert.equal(new Set(sweep.REQUIRED_ROUTES).size, sweep.REQUIRED_ROUTES.length, "no duplicate required route");
    for (const r of ["/crm", "/delivery-challans/new", "/boms/new", "/items", "/parties"]) {
      assert.ok(sweep.REQUIRED_ROUTES.includes(r), `round-1 hub ${r} is still required`);
    }

    // ── 3. a tree without the round-2 hubs stops the sweep before it opens a browser ──
    const round1 = sweep.REQUIRED_ROUTES.filter((r) => !ROUND2_HUBS.includes(r));
    for (const r of round1) {
      const dir = path.join(fake, "src", "app", "(dashboard)", ...r.split("/").filter(Boolean));
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "page.tsx"), "export default function Page() { return null; }\n");
    }
    process.chdir(fake);
    await assert.rejects(
      import(`${pathToFileURL(sweepFile).href}?tree=round1-only`),
      (error: Error) => {
        assert.equal(error.message, `route discovery no longer finds: ${ROUND2_HUBS.join(", ")}`);
        return true;
      },
    );
    // one hub moved away: only that hub is named
    for (const r of ROUND2_HUBS.filter((h) => h !== "/eway-bills")) {
      const dir = path.join(fake, "src", "app", "(dashboard)", ...r.split("/").filter(Boolean));
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "page.tsx"), "export default function Page() { return null; }\n");
    }
    fs.mkdirSync(path.join(fake, "src", "app", "(dashboard)", "logistics", "eway-bills"), { recursive: true });
    fs.writeFileSync(path.join(fake, "src", "app", "(dashboard)", "logistics", "eway-bills", "page.tsx"), "export default function Page() { return null; }\n");
    await assert.rejects(import(`${pathToFileURL(sweepFile).href}?tree=moved-hub`), /^Error: route discovery no longer finds: \/eway-bills$/);
  } finally {
    process.chdir(prevCwd);
    if (prevUsers === undefined) delete process.env.TEST_USERS;
    else process.env.TEST_USERS = prevUsers;
    fs.rmSync(fake, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

it(".env.example documents the e-way bill limits as optional settings with the code defaults (Rule 138(1))", async () => {
  const { DEFAULT_EWB_THRESHOLD, ewbRequirement, ewbThresholds } = await import("../src/lib/ewayBill");
  const text = fs.readFileSync(path.join(appDir, ".env.example"), "utf8");
  const env = parseEnv(text);

  // ── 1. both keys are documented as optional (commented-out) entries with the documented values ──
  assert.match(text, /^# EWAY_BILL_THRESHOLD=50000$/m);
  assert.match(text, /^# EWAY_BILL_INTRA_STATE_THRESHOLD=$/m);
  assert.match(text, /Rule 138\(1\) CGST Rules/);
  assert.match(text, /GST-inclusive/);
  assert.match(text, /ewbThresholds in src\/lib\/ewayBill\.ts/);
  // An active key is one every installation is expected to set: deploy.py's env report (same key
  // pattern as below) lists an active key that a server's .env lacks as "missing on the server" and
  // warns on every deploy. The limits have built-in defaults, so they stay commented out like the
  // other optional settings.
  const KEY = /^\s*(#)?\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/;
  const active = new Set<string>();
  const optional = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const m = KEY.exec(line);
    if (m) (m[1] ? optional : active).add(m[2]);
  }

  // Every EWAY_BILL_* variable the e-way bill rules read is documented in the example, as an optional key.
  const lib = fs.readFileSync(path.join(appDir, "src", "lib", "ewayBill.ts"), "utf8");
  const read = [...new Set([...lib.matchAll(/env\.(EWAY_BILL_[A-Z_]+)/g)].map((m) => m[1]))];
  assert.deepEqual(read.sort(), ["EWAY_BILL_INTRA_STATE_THRESHOLD", "EWAY_BILL_THRESHOLD"]);
  for (const key of read) {
    assert.ok(optional.has(key), `${key} is documented in .env.example`);
    assert.equal(active.has(key), false, `${key} is not an active (required) key`);
    assert.equal(key in env, false, `copying .env.example as it is leaves ${key} unset`);
  }

  // ── 2. leaving them unset, or uncommenting them as they are, keeps the built-in limits; a blank intra-state limit falls back ──
  const enabled = parseEnv(text.replace(/^# (EWAY_BILL_[A-Z_]+=.*)$/gm, "$1"));
  assert.equal(enabled.EWAY_BILL_THRESHOLD, "50000");
  assert.equal(enabled.EWAY_BILL_INTRA_STATE_THRESHOLD, "");
  assert.equal(Number(enabled.EWAY_BILL_THRESHOLD), DEFAULT_EWB_THRESHOLD, "the example matches the built-in default");
  const t = ewbThresholds(enabled);
  assert.deepEqual(t, { interState: 50_000, intraState: 50_000 });
  assert.deepEqual(t, ewbThresholds(env));
  assert.deepEqual(t, ewbThresholds({}));
  const intra = { fromStateCode: 27, toStateCode: 27 };
  const inter = { fromStateCode: 27, toStateCode: 24 };
  assert.equal(ewbRequirement({ ...intra, value: 50_000 }, t).required, false, "exactly the threshold does not exceed it");
  assert.equal(ewbRequirement({ ...intra, value: 50_000.01 }, t).required, true);
  assert.equal(ewbRequirement({ ...inter, value: 50_000.01 }, t).required, true);

  // ── 3. a state with a higher intra-state limit only changes moves within the state ──
  const higher = ewbThresholds({ ...enabled, EWAY_BILL_INTRA_STATE_THRESHOLD: "100000" });
  assert.deepEqual(higher, { interState: 50_000, intraState: 100_000 });
  assert.equal(ewbRequirement({ ...intra, value: 75_000 }, higher).required, false);
  assert.equal(ewbRequirement({ ...inter, value: 75_000 }, higher).required, true);
  const r = ewbRequirement({ ...intra, value: 100_000.5 }, higher);
  assert.equal(r.required, true);
  assert.equal(r.threshold, 100_000);
  assert.match(r.message, /Rule 138\(1\)/);
});

it("e-way bill demo seed: the calibration movement's transporter GSTIN passes the check digit", { timeout: 120_000 }, async () => {
  const db = await setupPrismaTestDb();
  const { prisma } = db;
  const warn = console.warn;
  const warnings: string[] = [];
  try {
    const { seedEwayBills } = await import("../prisma/seeds/ewayBills");
    const { asEwbDoc, validateEwb } = await import("../src/lib/ewayBill");
    const { checkGstin, gstinCheckChar } = await import("../src/lib/partyMaster");

    const users: Record<string, number> = {};
    for (const [local, role] of [["admin", "ADMIN"], ["manager", "MANAGER"], ["staff", "STAFF"]] as const) {
      const u = await prisma.user.create({ data: { email: `${local}@shreeforge.example.com`, name: local, role, passwordHash: "unused" } });
      users[u.email] = u.id;
    }
    const ownGstin = "27ABCDE1234F1Z0";
    assert.equal(checkGstin(ownGstin, true).ok, true, "the demo company GSTIN used here is checksum-valid");
    await prisma.company.create({
      data: { name: "ShreeForge Industries", gstin: ownGstin, stateCode: 27, addressLine: "Plot 42, MIDC Bhosari", city: "Pune", pincode: "411026" },
    });
    const ctx = {
      prisma, YY: "26", D: (s: string) => new Date(s), daysAgo: (n: number) => new Date(Date.now() - n * 86_400_000),
      users, partyIds: {}, itemIds: {}, whIds: {}, deptIds: {},
    };

    console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(" ")); };
    await seedEwayBills(ctx);
    console.warn = warn;

    // Without invoices, dispatches, challans and parties only the calibration movement can be made.
    const skipped = warnings.filter((m) => m.startsWith("seedEwayBills:"));
    assert.equal(skipped.length, 5, skipped.join("\n"));
    assert.ok(skipped.every((m) => / skipped — /.test(m) && !m.includes("calibration")), skipped.join("\n"));

    const rows = await prisma.ewayBill.findMany({ include: { items: true } });
    assert.equal(rows.length, 1, `seeded bills: ${rows.length}\n${warnings.join("\n")}`);
    const [bill] = rows;
    assert.equal(bill.status, "GENERATED");
    assert.equal(bill.toGstin, "URP");
    assert.equal(bill.transporterName, "Swift Parcel Carriers");
    assert.equal(bill.transporterId, "27AAHCW3344K1ZZ");
    const tid = bill.transporterId ?? "";
    assert.equal(gstinCheckChar(tid.slice(0, 14)), tid[14], "check character per gstinCheckChar");
    assert.deepEqual(checkGstin(tid, true), { ok: true, stateCode: 27, pan: "AAHCW3344K" });
    assert.equal(checkGstin("27AAHCW3344K1ZQ", true).ok, false, "the previous demo value failed the check digit");

    // The bill passes the portal checks; the only note left is the intended "Part-B pending" one.
    const check = validateEwb(asEwbDoc(bill), { ownGstin });
    assert.deepEqual(check.errors, [], JSON.stringify(check.errors));
    assert.deepEqual(check.warnings.filter((w) => /check digit/i.test(w.message)), []);
    assert.deepEqual(check.warnings.map((w) => w.field), ["transMode"], JSON.stringify(check.warnings));
    assert.equal(check.partB, false);
    assert.equal(check.requirement.required, true, "₹62,000 within Maharashtra exceeds the ₹50,000 limit");
  } finally {
    console.warn = warn;
    await db.cleanup();
  }
});
