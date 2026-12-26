// Round-3 controls end to end: approval rights, gates, line matching and the new pages.
// Mutations go through the JSON API with each user's browser session (page.request shares the cookies);
// every round-3 page is then rendered in the browser.
// Usage: node e2e/flow-round3.mjs [fromStep]   (server at BASE_URL, default http://localhost:3100)
// Run it only against a disposable seeded database, after e2e/flow.mjs. Admin turns the round-3 flags on
// through PUT /api/controls and the script puts every flag back in `finally`, even when a step fails.
//
// The API has no generic detail GET for documents (GET /api/purchase-orders/:id, /grn/:id, /sales-orders/:id,
// /jobcards/:id, /dispatch/:id and /invoices/:id answer 404; the detail screens are server pages), so ids and
// statuses come from the list endpoints and the round-3 views:
//   PO and invoice status        GET /purchase-orders, GET /invoices (lists)
//   SO status and line ids       GET /sales-orders/:id/fulfilment
//   GRN lines and inward QCs     POST /grn (qualityChecks) and GET /grn/:id/qc-status
//   jobcard operations           GET /jobcards (the list includes the operations)
//   production materials         GET /production (the list includes the materials)
//   dispatch lines               GET /dispatch/:id/inspection
import { chromium, expect } from "@playwright/test";
import { BASE, autoConfirm, go, login } from "./lib.mjs";

const E2E_USERS = {
  admin: [process.env.E2E_ADMIN_EMAIL, process.env.E2E_ADMIN_PASSWORD],
  // The grant user: a STAFF login that gets the Purchase Manager persona (indent + PO approval).
  staff: [process.env.E2E_STAFF_EMAIL, process.env.E2E_STAFF_PASSWORD],
  // A PROJECT_ENGINEER login that gets the Production Manager and Project Manager personas.
  engineer: [process.env.E2E_ENGINEER_EMAIL, process.env.E2E_ENGINEER_PASSWORD],
};

/** Flags the flow turns on, and flags it holds off so the run does not depend on the seed. */
const FLAGS_ON = [
  "requireQuotationApproval", "requireIndentForPo", "poMakerChecker", "requireBomApproval", "requireWorkOrderRelease",
  "enforceOperationSequence", "enforceQcGate", "requireDispatchInspection", "enforceThreeWayMatch", "requireProjectApproval",
];
const FLAGS_OFF = ["releaseRequiresMaterial", "releaseRequiresSchedule", "autoIndentOnShortage", "autoCreateProjectOnSo", "postProductionVariance"];

/** The personas the run needs: [who, persona key, the rights it carries]. */
const PERSONAS = [
  ["staff", "PURCHASE_MANAGER", ["APPROVE_INDENT", "APPROVE_PO"]],
  ["engineer", "PRODUCTION_MANAGER", ["RELEASE_WO", "APPROVE_BOM"]],
  ["engineer", "PROJECT_MANAGER", ["APPROVE_PROJECT"]],
];

// unique suffix so the flow can be re-run; E2E_RUN_ID reuses an earlier run's suffix
const U = process.env.E2E_RUN_ID || Date.now().toString(36).slice(-4).toUpperCase();
const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
const plus = (d) => new Date(Date.parse(today) + d * 86400000).toISOString().slice(0, 10);

/** Shared state. All names are fictional. */
export const ctx = {
  supplier: `Godavari Alloy Traders ${U}`,
  customer: `Tapti Flow Systems ${U}`,
  raw: `RM-R3-CI-${U}`,
  fg: `FG-R3-PUMP-${U}`,
  whRm: `R3RM${U}`,
  whFg: `R3FG${U}`,
  pages: {},
  ids: {},
  savedFlags: null,
  /** Grant rows the run created (revoked in `finally`). */
  addedGrants: [],
  /** APPROVE_PO caps a persona reset (put back in `finally`). */
  changedLimits: [],
};

/* ───────── helpers ───────── */

/** JSON API call with the page's session. Throws unless the status is one of `want`. */
async function api(page, method, path, body, want = [200, 201]) {
  const res = await page.request.fetch(`${BASE}/api/${path}`, {
    method,
    ...(body === undefined ? {} : { data: body }),
    failOnStatusCode: false,
    timeout: 30000,
  });
  const text = await res.text();
  let json;
  try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  if (!want.includes(res.status())) {
    throw new Error(`${method} /api/${path} → ${res.status()} (expected ${want.join("/")}): ${String(text).slice(0, 300)}`);
  }
  return { status: res.status(), body: json };
}
const get = async (page, path, want) => (await api(page, "GET", path, undefined, want)).body;
const post = async (page, path, body = {}, want) => (await api(page, "POST", path, body, want)).body;

/** Rows of a list response: a bare array or { <key> | rows | items | data | results }. */
function rowsOf(v, key) {
  if (Array.isArray(v)) return v;
  if (v && key && Array.isArray(v[key])) return v[key];
  for (const k of ["rows", "items", "data", "results"]) if (v && Array.isArray(v[k])) return v[k];
  return [];
}

/** The row with `id` in a list response (the list endpoints are the only way to read a document's status). */
function byId(list, id, what) {
  const row = rowsOf(list).find((r) => r.id === id);
  if (!row) throw new Error(`${what} #${id} is not in its list`);
  return row;
}

/** Integer ids only (drops undefined / null / strings). */
const ids = (values) => values.filter((v) => Number.isInteger(v) && v > 0);

/** A browser session per user; the admin one is the main page. Page errors and 5xx answers of every session land in `problems`. */
export const sessions = {};
const problems = [];
async function sessionFor(browser, role) {
  if (sessions[role]) return sessions[role];
  const credentials = E2E_USERS[role];
  if (!credentials?.every(Boolean)) {
    const env = role === "admin" ? "E2E_ADMIN" : role === "staff" ? "E2E_STAFF" : "E2E_ENGINEER";
    throw new Error(`Set ${env}_EMAIL and ${env}_PASSWORD for the ${role} login`);
  }
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  autoConfirm(page);
  page.on("pageerror", (e) => problems.push(`${role} pageerror: ${e.message.slice(0, 160)}`));
  page.on("response", (r) => { if (r.status() >= 500) problems.push(`${role} HTTP ${r.status()} ${r.url()}`); });
  await login(page, ...credentials);
  sessions[role] = page;
  return page;
}

/** Render one page: no error boundary, a heading in main, no redirect. */
async function render(page, path) {
  await go(page, path);
  await expect(page.locator("main")).toBeVisible({ timeout: 15000 });
  await expect(page.locator("main h1, main h2").first()).toBeVisible({ timeout: 15000 });
  const text = await page.locator("body").innerText();
  // The app's own not-found page reads "Page or record not found": a render that ends there is a failure too.
  if (/Application error|Something went wrong|This page could not be found|Page or record not found|could not be loaded|Unhandled Runtime Error/i.test(text)) {
    throw new Error(`${path} rendered an error page`);
  }
  if (!new URL(page.url()).pathname.startsWith(path.split("?")[0])) throw new Error(`${path} redirected to ${page.url()}`);
}

/** The work order of the run: the order line ties it to the order's project (requireProjectApproval). */
const workOrderBody = () => ({
  itemId: ctx.ids.fg, itemDescription: "Monoblock pumps", qtyOrdered: 10, bomId: ctx.ids.bom,
  salesOrderLineId: ctx.ids.soLine, projectEngineerId: ctx.ids.engineer,
  lines: [{ processName: "Casing machining" }, { processName: "Assembly and test" }],
});

/* ───────── steps ───────── */

let browserRef = null;
const as = (role) => sessionFor(browserRef, role);

/** Each step: { id, module, title, run(page) } (page = admin). Steps run in order and share ctx. */
export const steps = [
  { id: "logins", module: "Login", title: "Admin, grant user and engineer sign in", run: async () => {
    await as("admin");
    await as("staff");
    await as("engineer");
  } },

  { id: "controls-on", module: "Settings", title: "Admin turns the round-3 flags on through PUT /controls", run: async (p) => {
    const before = await get(p, "controls");
    if (!ctx.savedFlags) {
      ctx.savedFlags = Object.fromEntries([...FLAGS_ON, ...FLAGS_OFF].map((f) => [f, before[f] === true]));
    }
    const body = { ...Object.fromEntries(FLAGS_ON.map((f) => [f, true])), ...Object.fromEntries(FLAGS_OFF.map((f) => [f, false])) };
    await api(p, "PUT", "controls", body, [200]);
    const after = await get(p, "controls");
    for (const f of FLAGS_ON) if (after[f] !== true) throw new Error(`flag ${f} did not turn on`);
    for (const f of FLAGS_OFF) if (after[f] !== false) throw new Error(`flag ${f} did not turn off`);
    // Only Admin may change them.
    await api(await as("staff"), "PUT", "controls", { enforceQcGate: false }, [403]);
  } },

  { id: "personas", module: "Settings", title: "Approval personas for the grant user and the engineer", run: async (p) => {
    const view = await get(p, "user-grants");
    const users = rowsOf(view, "users");
    const find = (email) => {
      const u = users.find((x) => String(x.email).toLowerCase() === String(email).toLowerCase());
      if (!u) throw new Error(`user ${email} is not in GET /user-grants`);
      return u.id;
    };
    ctx.ids.staff = find(E2E_USERS.staff[0]);
    ctx.ids.engineer = find(E2E_USERS.engineer[0]);
    // `rows` are the grant rows ({ id, userId, grant, limitAmount }); `grants` lists the grant definitions.
    const rows = rowsOf(view, "rows");
    for (const [who, persona, grants] of PERSONAS) {
      const userId = ctx.ids[who];
      const held = new Map(rows.filter((g) => g.userId === userId).map((g) => [g.grant, g]));
      const missing = grants.filter((g) => !held.has(g));
      // Already set up (the demo seed gives these personas): leave the rows and their limits alone.
      if (!missing.length) continue;
      for (const g of missing) ctx.addedGrants.push({ userId, grant: g });
      // Applying a persona resets a held APPROVE_PO cap to the persona default: remember the cap to put back.
      if (grants.includes("APPROVE_PO") && held.has("APPROVE_PO")) {
        ctx.changedLimits.push({ userId, grant: "APPROVE_PO", limitAmount: held.get("APPROVE_PO").limitAmount ?? null });
      }
      await post(p, "user-grants/persona", { userId, persona }, [200, 201]);
    }
    const now = rowsOf(await get(p, "user-grants"), "rows");
    for (const [who, persona, grants] of PERSONAS) {
      for (const g of grants) {
        if (!now.some((r) => r.userId === ctx.ids[who] && r.grant === g)) throw new Error(`${who} does not hold ${g} after the ${persona} persona`);
      }
    }
    // The grant user cannot hand out rights.
    await api(await as("staff"), "POST", "user-grants/persona", { userId: ctx.ids.staff, persona: "QC_MANAGER" }, [403]);
    // The demo seed already gives the run's personas, so the loop above may apply none. Apply one whose rights the
    // engineer lacks for real (QC Manager unless he holds it) and revoke what it added at once, so the later steps
    // see the seed rights; `finally` revokes them as well if a DELETE below fails.
    const fresh = await get(p, "user-grants");
    const engineerHeld = new Set(rowsOf(fresh, "rows").filter((r) => r.userId === ctx.ids.engineer).map((r) => r.grant));
    const spare = rowsOf(fresh, "personas")
      .filter((x) => x.grants?.length && x.grants.every((g) => !engineerHeld.has(g)))
      .sort((a, b) => Number(b.key === "QC_MANAGER") - Number(a.key === "QC_MANAGER"))[0];
    if (!spare) throw new Error("the engineer already holds the rights of every persona: none is left to apply");
    await post(p, "user-grants/persona", { userId: ctx.ids.engineer, persona: spare.key }, [200, 201]);
    const added = rowsOf(await get(p, "user-grants"), "rows").filter((r) => r.userId === ctx.ids.engineer && !engineerHeld.has(r.grant));
    if (!added.length) throw new Error(`the ${spare.key} persona added no right to the engineer`);
    const notGranted = spare.grants.filter((g) => !added.some((r) => r.grant === g));
    if (notGranted.length) throw new Error(`the ${spare.key} persona did not grant ${notGranted.join(", ")}`);
    const extra = added.map((r) => ({ userId: ctx.ids.engineer, grant: r.grant }));
    ctx.addedGrants.push(...extra);
    for (const r of added) await api(p, "DELETE", `user-grants/${r.id}`, undefined, [200, 204]);
    ctx.addedGrants = ctx.addedGrants.filter((g) => !extra.includes(g));
    const left = rowsOf(await get(p, "user-grants"), "rows").filter((r) => added.some((a) => a.id === r.id));
    if (left.length) throw new Error(`revoking the ${spare.key} rights left ${left.map((r) => r.grant).join(", ")}`);
  } },

  { id: "masters", module: "Masters", title: "Supplier, customer, items and stores for the run", run: async (p) => {
    ctx.ids.supplier = (await post(p, "parties", { name: ctx.supplier, type: "SUPPLIER" })).id;
    ctx.ids.customer = (await post(p, "parties", { name: ctx.customer, type: "CUSTOMER", creditLimit: 800000 })).id;
    // Both items go through QC: the casing at inward QC (GRN), the pump at final QC (production into QC hold).
    ctx.ids.raw = (await post(p, "items", {
      code: ctx.raw, name: `Cast iron casing ${U}`, type: "RAW_MATERIAL", hsnCode: "73259910", gstRate: 18, purchaseRate: 240, qcRequired: true,
    })).id;
    ctx.ids.fg = (await post(p, "items", {
      code: ctx.fg, name: `Monoblock pump ${U}`, type: "FINISHED", hsnCode: "84137010", gstRate: 18, purchaseRate: 1150, saleRate: 2600, qcRequired: true,
    })).id;
    ctx.ids.whRm = (await post(p, "warehouses", { code: ctx.whRm, name: `Round-3 RM store ${U}` })).id;
    ctx.ids.whFg = (await post(p, "warehouses", { code: ctx.whFg, name: `Round-3 FG store ${U}` })).id;
  } },

  { id: "bom-approve", module: "BOMs", title: "BOM submitted by Admin, approved by the BOM-approval holder", run: async (p) => {
    const bom = await post(p, "boms", { finishedItemId: ctx.ids.fg, lines: [{ itemId: ctx.ids.raw, qty: 2 }] });
    ctx.ids.bom = bom.id;
    // requireBomApproval: a new BOM starts as a draft.
    if (bom.status !== "DRAFT") throw new Error(`a new BOM is ${bom.status ?? "APPROVED"} with requireBomApproval on`);
    await post(p, `boms/${bom.id}/submit`);
    await post(await as("engineer"), `boms/${bom.id}/approve`);
    const row = await get(p, `boms/${bom.id}`);
    if (row.status !== "APPROVED") throw new Error(`BOM status after approval: ${row.status}`);
  } },

  { id: "indent", module: "Purchase", title: "Indent raised by Admin, approved by the indent-approval holder", run: async (p) => {
    const req = await post(p, "requisitions", {
      purpose: `Casings for pump batch ${U}`, requiredBy: plus(7), submit: true,
      lines: [{ itemId: ctx.ids.raw, qty: 100, vendorId: ctx.ids.supplier }],
    });
    ctx.ids.requisition = req.id;
    await post(await as("staff"), `requisitions/${req.id}/approve`);
    const row = await get(p, `requisitions/${req.id}`);
    if (row.status !== "APPROVED") throw new Error(`requisition status ${row.status}`);
    ctx.ids.requisitionLine = rowsOf(row.lines)[0]?.id;
    if (!ctx.ids.requisitionLine) throw new Error("the requisition detail lists no lines");
  } },

  { id: "po-grant", module: "Purchase", title: "PO from the indent, approved by the grant user (maker-checker)", run: async (p) => {
    // requireIndentForPo: a PO line without its indent line is refused.
    await api(p, "POST", "purchase-orders", {
      partyId: ctx.ids.supplier, date: today, expectedDate: plus(10), lines: [{ itemId: ctx.ids.raw, description: "CI casing", qty: 5, rate: 240 }],
    }, [422]);
    const po = await post(p, "purchase-orders", {
      partyId: ctx.ids.supplier, date: today, expectedDate: plus(10), notes: `Round-3 flow ${U}`,
      lines: [{ itemId: ctx.ids.raw, description: "CI casing", qty: 100, rate: 240, requisitionLineId: ctx.ids.requisitionLine }],
    });
    ctx.ids.po = po.id;
    // The PO orders the whole indent: a fully ordered indent moves to ORDERED, as a convert moves it.
    const indent = await get(p, `requisitions/${ctx.ids.requisition}`);
    const short = rowsOf(indent.lines).filter((l) => Number(l.orderedQty ?? 0) < Number(l.qty) - 0.0005);
    if (short.length) throw new Error(`the PO left ${short.length} indent line(s) short of their quantity`);
    if (indent.status !== "ORDERED") throw new Error(`requisition status ${indent.status} after a PO ordered all of it (expected ORDERED)`);
    await post(p, `purchase-orders/${po.id}/submit`);
    // The engineer can read purchase orders but holds no PO approval right: the handler refuses.
    await api(await as("engineer"), "POST", `purchase-orders/${po.id}/approve`, {}, [403]);
    await post(await as("staff"), `purchase-orders/${po.id}/approve`);
    const row = byId(await get(p, "purchase-orders"), po.id, "purchase order");
    if (row.status !== "APPROVED") throw new Error(`PO status ${row.status}`);
  } },

  { id: "grn-qc", module: "Store", title: "GRN waits for inward QC, QC passes, GRN accepted", run: async (p) => {
    // One PO line for the item: the GRN line is matched to it without an explicit poLineId.
    const grn = await post(p, "grn", {
      date: today, partyId: ctx.ids.supplier, poId: ctx.ids.po, supplierDocNo: `GAT-DC-${U}`, supplierDocDate: today,
      lines: [{ itemId: ctx.ids.raw, qty: 100, rate: 240, warehouseId: ctx.ids.whRm }],
    });
    ctx.ids.grn = grn.id;
    // enforceQcGate: the qcRequired line gets its INCOMING check with the GRN.
    const qty = new Map(rowsOf(grn.qualityChecks).map((q) => [q.id, 100]));
    const pending = await get(p, `grn/${grn.id}/qc-status`);
    for (const l of rowsOf(pending, "lines")) if (l.gate && l.pending?.id) qty.set(l.pending.id, Number(l.qty));
    // Acceptance is refused while the QC is open (and raises a missing QC lazily).
    const early = await api(p, "POST", `grn/${grn.id}/accept`, {}, [409]);
    for (const id of ids(rowsOf(early.body?.qualityCheckIds))) if (!qty.has(id)) qty.set(id, 100);
    if (!qty.size) throw new Error("no inward QC was raised for the qcRequired line");
    for (const [qcId, inspected] of qty) {
      await post(p, `quality/${qcId}/result`, { result: "PASS", acceptedQty: inspected, rejectedQty: 0, remarks: "Dimensions and hardness within limits" });
    }
    await post(p, `grn/${grn.id}/accept`);
    const done = await get(p, `grn/${grn.id}/qc-status`);
    if (done.status !== "ACCEPTED") throw new Error(`GRN status after QC and acceptance: ${done.status}`);
    ctx.ids.grnLine = rowsOf(done, "lines")[0]?.lineId;
    if (!ctx.ids.grnLine) throw new Error("the GRN QC status lists no lines");
  } },

  { id: "bill-match", module: "Accounts", title: "Vendor bill matched line by line to the GRN and posted", run: async (p) => {
    const billable = rowsOf(await get(p, `vendor-bills/billable-lines?partyId=${ctx.ids.supplier}`), "lines");
    const line = billable.find((l) => l.grnLineId === ctx.ids.grnLine);
    if (!line) throw new Error("the accepted GRN line is not billable");
    const bill = await post(p, "vendor-bills", {
      date: today, partyId: ctx.ids.supplier, supplierInvoiceNo: `GAT-${U}-01`, supplierInvoiceDate: today,
      lines: [{ grnLineId: ctx.ids.grnLine, qty: 100 }],
    });
    ctx.ids.bill = bill.id;
    if (!ctx.ids.bill) throw new Error("the vendor bill create returned no id");
    // enforceThreeWayMatch: quantity and rate equal the GRN and the PO, so the bill posts.
    await post(p, `vendor-bills/${bill.id}/post`);
    await get(p, `vendor-bills/${bill.id}/match`);
  } },

  { id: "quote-approve", module: "Sales", title: "Quotation sent and approved by the customer, then converted", run: async (p) => {
    const q = await post(p, "quotations", {
      partyId: ctx.ids.customer, date: today, lines: [{ itemId: ctx.ids.fg, description: "Monoblock pump", qty: 10, rate: 2600 }],
    });
    ctx.ids.quotation = q.id;
    // requireQuotationApproval: a draft cannot be approved before it is sent, nor a sent one converted before approval.
    await api(p, "POST", `quotations/${q.id}/approve`, {}, [409]);
    await post(p, `quotations/${q.id}/send`);
    await api(p, "POST", `quotations/${q.id}/convert`, {}, [409]);
    await post(p, `quotations/${q.id}/approve`, { customerRef: `TFS-PO-${U}` });
    await get(p, `quotations/${q.id}/credit`);
    const conv = await post(p, `quotations/${q.id}/convert`);
    const soId = conv?.salesOrderId ?? (/^SO/i.test(String(conv?.number ?? "")) ? conv.id : null);
    if (!soId) throw new Error(`conversion returned no sales order: ${JSON.stringify(conv).slice(0, 200)}`);
    ctx.ids.salesOrder = soId;
  } },

  { id: "credit-check", module: "Sales", title: "Credit check passes inside the 8 lakh limit; order confirmed", run: async (p) => {
    await get(p, `sales-orders/${ctx.ids.salesOrder}/credit`);
    let f = await get(p, `sales-orders/${ctx.ids.salesOrder}/fulfilment`);
    if (f.status === "DRAFT") {
      await post(p, `sales-orders/${ctx.ids.salesOrder}/confirm`);
      f = await get(p, `sales-orders/${ctx.ids.salesOrder}/fulfilment`);
    }
    if (f.status === "DRAFT") throw new Error("sales order still draft after confirm");
    ctx.ids.soLine = rowsOf(f, "lines")[0]?.lineId;
    if (!ctx.ids.soLine) throw new Error("the sales order fulfilment lists no lines");
  } },

  { id: "project-approve", module: "Projects", title: "Order project submitted by Admin, approved by the project-approval holder", run: async (p) => {
    const project = await post(p, "pm-projects", {
      name: `Pump house revamp ${U}`, partyId: ctx.ids.customer, salesOrderId: ctx.ids.salesOrder, managerId: ctx.ids.engineer,
      startDate: today, endDate: plus(45),
    });
    ctx.ids.project = project.id;
    await post(p, `pm-projects/${project.id}/submit`);
    // requireProjectApproval: no work order for the order's project while it waits for approval.
    await api(p, "POST", "jobcards", workOrderBody(), [409]);
    // The grant user has no project right.
    await api(await as("staff"), "POST", `pm-projects/${project.id}/approve`, {}, [403]);
    await post(await as("engineer"), `pm-projects/${project.id}/approve`);
    const row = await get(p, `pm-projects/${project.id}`);
    const approvedAt = row.approvedAt ?? row.project?.approvedAt;
    if (!approvedAt) throw new Error("project has no approvedAt after approval");
  } },

  { id: "wo-release", module: "Manufacturing", title: "Work order waits for release; the release holder releases it", run: async (p) => {
    const jc = await post(p, "jobcards", workOrderBody());
    ctx.ids.jobcard = jc.id;
    const row = byId(await get(p, "jobcards"), jc.id, "jobcard");
    if (row.projectId !== ctx.ids.project) throw new Error(`the work order is linked to project ${row.projectId}, not the order's project ${ctx.ids.project}`);
    const ops = rowsOf(row.operations).slice().sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0));
    if (ops.length < 2) throw new Error("the jobcard lists fewer than two operations");
    ctx.ids.ops = ops.map((o) => o.id);
    // requireWorkOrderRelease: nothing is booked on an unreleased work order.
    await api(p, "POST", `jobcard-operations/${ctx.ids.ops[0]}/entries`, { qtyGood: 1 }, [409]);
    const eng = await as("engineer");
    await get(eng, `jobcards/${jc.id}/release-preview`);
    await post(eng, `jobcards/${jc.id}/release`);
    // The release raises the work order's material requirement and reserves its stock (both rendered on the pages step).
    const mrs = rowsOf(await get(p, `material-requirements?jobcardId=${jc.id}&status=ALL`), "rows");
    const mr = mrs.find((m) => m.jobcardId === jc.id);
    if (!mr) throw new Error(`releasing the work order raised no material requirement (${mrs.length} listed for jobcard ${jc.id})`);
    ctx.ids.mr = mr.id;
    // Filtered on the requirement itself, so the list's row cap never hides the reservation.
    const held = rowsOf(await get(p, `stock-reservations?status=ALL&refType=MATERIAL_REQUIREMENT&refId=${mr.id}`), "rows");
    if (!held.length) throw new Error(`${mr.number} reserved no stock on release`);
    ctx.ids.reservation = held[0].id;
  } },

  { id: "op-sequence", module: "Manufacturing", title: "Operation sequence: the second step waits for the first", run: async (p) => {
    const [first, second] = ctx.ids.ops;
    // enforceOperationSequence: an operation starts only after every earlier one is completed.
    await api(p, "POST", `jobcard-operations/${second}/entries`, { qtyGood: 10 }, [409, 422]);
    await post(p, `jobcard-operations/${first}/entries`, { qtyGood: 10, hours: 4, remarks: "Bores finished", complete: true });
    await post(p, `jobcard-operations/${second}/entries`, { qtyGood: 10, hours: 3, remarks: "Pressure tested", complete: true });
    const entries = await get(p, `jobcard-operations/${second}/entries`);
    if (!rowsOf(entries, "entries").length) throw new Error("no entry listed for the second operation");
  } },

  { id: "issue", module: "Store", title: "Material issued to the work order's bay", run: async (p) => {
    const slip = await post(p, "issue-slips", {
      date: today, warehouseId: ctx.ids.whRm, bay: "BAY-R3", jobcardId: ctx.ids.jobcard, bomId: ctx.ids.bom,
      lines: [{ itemId: ctx.ids.raw, qty: 20, remarks: "Casings for 10 pumps" }],
    });
    ctx.ids.issueSlip = slip.id;
  } },

  { id: "fg-qc", module: "Quality", title: "Production completes into QC hold; FG QC passes and releases the pumps", run: async (p) => {
    const batch = await post(p, "production", {
      date: today, itemId: ctx.ids.fg, bomId: ctx.ids.bom, qtyPlanned: 10, jobcardId: ctx.ids.jobcard, finishedWarehouseId: ctx.ids.whFg,
    });
    ctx.ids.batch = batch.id;
    const materials = rowsOf(byId(await get(p, "production"), batch.id, "production batch").materials);
    if (!materials.length) throw new Error("the production batch has no material lines");
    const info = await get(p, `production/${batch.id}/completion-info`);
    if (!info.gate?.gated) throw new Error("the finished item is not held for final QC (enforceQcGate + qcRequired)");
    if (info.sequence?.blocked) throw new Error(`operations still open: ${info.sequence.message}`);
    // The casings went to the bay on the issue slip: production consumes them there.
    const from = info.bay?.warehouseId ?? ctx.ids.whRm;
    const done = await post(p, `production/${batch.id}/complete`, {
      date: today, qtyProduced: 10, qtyRejected: 0,
      consumed: Object.fromEntries(materials.map((m) => [String(m.id), Number(m.qtyPlanned)])),
      warehouses: { ...Object.fromEntries(materials.map((m) => [String(m.id), from])), finished: ctx.ids.whFg },
      consumptionReasons: Object.fromEntries(materials.map((m) => [String(m.id), ""])),
    });
    const held = await get(p, `production/${batch.id}/qc-status`);
    if (!held.outputWarehouse?.held) throw new Error(`the pumps did not go to QC hold (${held.outputWarehouse?.code ?? "no output store"})`);
    const qcs = new Set(ids([done.qualityCheck?.id, ...rowsOf(held.qualityChecks).filter((q) => q.result === "PENDING").map((q) => q.id)]));
    if (!qcs.size) throw new Error("no FG gate QC after completion (enforceQcGate)");
    for (const qcId of qcs) await post(p, `quality/${qcId}/result`, { result: "PASS", acceptedQty: 10, rejectedQty: 0, remarks: "Performance test passed" });
    const after = await get(p, `production/${batch.id}/qc-status`);
    if (Number(after.batch?.qtyAccepted) !== 10 || after.dispositionPending) {
      throw new Error(`FG QC did not release the pumps: accepted ${after.batch?.qtyAccepted}, disposition pending ${after.dispositionPending}`);
    }
  } },

  { id: "dispatch-inspection", module: "Dispatch", title: "Dispatch waits for its inspection; inspected and dispatched", run: async (p) => {
    const dc = await post(p, "dispatch", {
      partyId: ctx.ids.customer, date: today, salesOrderId: ctx.ids.salesOrder,
      lines: [{ itemId: ctx.ids.fg, qty: 10, salesOrderLineId: ctx.ids.soLine, warehouseId: ctx.ids.whFg }],
    });
    ctx.ids.dispatch = dc.id;
    // requireDispatchInspection: the challan cannot leave before its pre-dispatch inspection.
    await api(p, "POST", `dispatch/${dc.id}/dispatch`, {}, [409]);
    const inspection = await get(p, `dispatch/${dc.id}/inspection`);
    if (!inspection.required) throw new Error("dispatch inspection is not required (requireDispatchInspection)");
    const lines = rowsOf(inspection, "lines");
    if (!lines.length) throw new Error("the dispatch inspection lists no lines");
    await post(p, `dispatch/${dc.id}/inspection`, {
      lines: lines.map((l) => ({ lineId: l.id, accepted: Number(l.qty), rejected: 0 })), remarks: "Packing and nameplates checked",
    });
    await post(p, `dispatch/${dc.id}/dispatch`);
  } },

  { id: "invoice-from-dispatch", module: "Sales", title: "Invoice raised from the dispatch and issued", run: async (p) => {
    await get(p, `dispatch/${ctx.ids.dispatch}/billing`);
    const inv = await post(p, `dispatch/${ctx.ids.dispatch}/create-invoice`, { notes: `Round-3 flow ${U}` });
    ctx.ids.invoice = inv.id ?? inv.invoiceId;
    if (!ctx.ids.invoice) throw new Error("create-invoice returned no invoice id");
    await post(p, `invoices/${ctx.ids.invoice}/issue`);
    // The same dispatch cannot be billed twice.
    await api(p, "POST", `dispatch/${ctx.ids.dispatch}/create-invoice`, {}, [409]);
  } },

  { id: "payment", module: "Accounts", title: "Customer receipt settles the invoice", run: async (p) => {
    const inv = byId(await get(p, "invoices"), ctx.ids.invoice, "invoice");
    const total = Number(inv.total);
    if (!(total > 0)) throw new Error(`invoice total is ${inv.total}`);
    await post(p, "payments", {
      date: today, direction: "RECEIPT", partyId: ctx.ids.customer, mode: "BANK", amount: total,
      reference: `NEFT-R3-${U}`, allocations: [{ invoiceId: ctx.ids.invoice, amount: total }],
    });
    const after = byId(await get(p, "invoices"), ctx.ids.invoice, "invoice");
    if (after.status !== "PAID") throw new Error(`invoice status after receipt: ${after.status}`);
  } },

  { id: "transfer-draft", module: "Store", title: "A draft stock transfer for the detail pages", run: async (p) => {
    const st = await post(p, "stock-transfers", {
      fromWarehouseId: ctx.ids.whRm, toWarehouseId: ctx.ids.whFg, reason: `Round-3 page check ${U}`, lines: [{ itemId: ctx.ids.raw, qty: 1 }],
    });
    ctx.ids.transfer = st.id;
    if (!ctx.ids.transfer) throw new Error("the stock transfer create returned no id");
    // The reservation detail page renders the work order's own reservation (step wo-release), never just the newest one.
    if (!ctx.ids.reservation) throw new Error("no reservation of the work order's material requirement to render (run from step wo-release)");
  } },

  { id: "pages", module: "Pages", title: "Every round-3 page renders for Admin", run: async (p) => {
    const machines = rowsOf(await get(p, "machines", [200]).catch(() => []));
    const detail = (id, ...paths) => (id ? paths : []);
    const paths = [
      "/action-center", "/stock-transfers", "/stock-transfers/new", "/stock-reservations", "/stock-reservations/new",
      "/stock/availability", "/material-requirements", "/material-requirements/new",
      "/reports/stock-statement", "/reports/inventory-planning", "/reports/bom-variance", "/reports/three-way-match",
      "/reports/supplier-performance", "/reports/dispatch-unbilled", "/reports/payables-aging", "/reports/balance-sheet", "/reports/cash-book",
      "/purchase/pending-receipts", "/grn/pending-qc", "/grn/rejections", "/scheduling/planner", "/project-costing",
      "/settings/workflow", "/settings/approvers", "/settings/bank", "/settings/books", "/settings/books/valuation", "/settings/audit",
      "/approvals",
      // round-3 detail pages, and the round-1/2 detail pages round 3 changed, for the records of the run
      ...detail(ctx.ids.po, `/settings/audit/PurchaseOrder/${ctx.ids.po}`, `/purchase-orders/${ctx.ids.po}`),
      ...detail(ctx.ids.whRm, `/warehouses/${ctx.ids.whRm}`),
      ...detail(ctx.ids.transfer, `/stock-transfers/${ctx.ids.transfer}`, `/stock-transfers/${ctx.ids.transfer}/edit`),
      ...detail(ctx.ids.mr, `/material-requirements/${ctx.ids.mr}`),
      ...detail(ctx.ids.reservation, `/stock-reservations/${ctx.ids.reservation}`),
      ...detail(ctx.ids.project, `/project-costing/${ctx.ids.project}`, `/pm/projects/${ctx.ids.project}`),
      ...detail(ctx.ids.requisition, `/requisitions/${ctx.ids.requisition}`),
      ...detail(ctx.ids.grn, `/grn/${ctx.ids.grn}`),
      ...detail(ctx.ids.bill, `/vendor-bills/${ctx.ids.bill}`),
      // the converted quotation: the C4 edit / revise forms explain why it can no longer change
      ...detail(ctx.ids.quotation, `/quotations/${ctx.ids.quotation}`, `/quotations/${ctx.ids.quotation}/edit`, `/quotations/${ctx.ids.quotation}/revise`),
      ...detail(ctx.ids.salesOrder, `/sales-orders/${ctx.ids.salesOrder}`),
      ...detail(ctx.ids.jobcard, `/jobcards/${ctx.ids.jobcard}`),
      ...detail(ctx.ids.issueSlip, `/issue-slips/${ctx.ids.issueSlip}`),
      ...detail(ctx.ids.batch, `/production/${ctx.ids.batch}`),
      ...detail(ctx.ids.dispatch, `/dispatch/${ctx.ids.dispatch}`),
      ...detail(ctx.ids.invoice, `/invoices/${ctx.ids.invoice}`),
      ...detail(ctx.ids.bom, `/boms/${ctx.ids.bom}`),
      ...detail(machines[0]?.id, `/machines/${machines[0]?.id}`, `/machines/${machines[0]?.id}/edit`),
    ];
    const failures = [];
    for (const path of paths) {
      try {
        await render(p, path);
        ctx.pages[path] = "ok";
      } catch (e) {
        ctx.pages[path] = e.message.split("\n")[0];
        failures.push(`${path}: ${ctx.pages[path]}`);
      }
    }
    if (failures.length) throw new Error(`${failures.length} page(s) failed:\n${failures.join("\n")}`);
  } },

  { id: "transfer-cancel", module: "Store", title: "The draft transfer is cancelled with a reason", run: async (p) => {
    if (!ctx.ids.transfer) return;
    await api(p, "POST", `stock-transfers/${ctx.ids.transfer}/cancel`, {}, [400, 422]);
    await post(p, `stock-transfers/${ctx.ids.transfer}/cancel`, { reason: "Created only for the page check" });
  } },

  { id: "action-centre", module: "Pages", title: "Grant user sees the round-3 work in the action centre", run: async () => {
    const staff = await as("staff");
    await get(staff, "action-center");
    await render(staff, "/action-center");
    await get(staff, "approval-queue/counts");
  } },
];

/* ───────── restore ───────── */

/** Put back every flag the run touched and the grants it added; check no books lock is left. */
export async function restore(browser) {
  const notes = [];
  let admin = sessions.admin;
  if (!admin) {
    try { admin = await sessionFor(browser, "admin"); } catch (e) { notes.push(`restore: admin login failed: ${e.message}`); return notes; }
  }
  if (ctx.savedFlags) {
    try {
      await api(admin, "PUT", "controls", ctx.savedFlags, [200]);
      notes.push(`restore: flags put back (${Object.keys(ctx.savedFlags).length})`);
    } catch (e) { notes.push(`restore: flags NOT restored: ${e.message}`); }
  }
  if (ctx.addedGrants.length || ctx.changedLimits.length) {
    try {
      const rows = rowsOf(await get(admin, "user-grants"), "rows");
      let revoked = 0;
      for (const { userId, grant } of ctx.addedGrants) {
        const row = rows.find((g) => g.userId === userId && g.grant === grant);
        if (!row?.id) continue;
        await api(admin, "DELETE", `user-grants/${row.id}`, undefined, [200, 204]);
        revoked++;
      }
      for (const { userId, grant, limitAmount } of ctx.changedLimits) {
        await post(admin, "user-grants", { userId, grant, limitAmount }, [200, 201]);
      }
      notes.push(`restore: ${revoked} of ${ctx.addedGrants.length} added approval right(s) revoked, ${ctx.changedLimits.length} PO limit(s) put back`);
      if (revoked < ctx.addedGrants.length) notes.push("restore: WARNING some added approval rights were not found to revoke");
    } catch (e) { notes.push(`restore: approval rights NOT restored: ${e.message}`); }
  }
  try {
    const books = await get(admin, "books/status");
    if (books?.locked || books?.lockedUntil) notes.push(`restore: WARNING books are locked up to ${books.lockedUntil}`);
  } catch (e) { notes.push(`restore: books status unavailable: ${e.message}`); }
  return notes;
}

async function main() {
  const from = process.argv[2];
  const browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH, args: ["--no-sandbox"] } : {});
  browserRef = browser;
  let failed = 0;
  try {
    const page = await as("admin");
    let started = !from;
    for (const s of steps) {
      if (!started && s.id !== from) continue;
      started = true;
      const t = Date.now();
      try {
        await s.run(page);
        console.log(`ok   ${s.id.padEnd(22)} ${((Date.now() - t) / 1000).toFixed(1)}s  ${s.title}`);
      } catch (e) {
        failed++;
        console.log(`FAIL ${s.id.padEnd(22)} ${s.title}\n     ${e.message.split("\n").slice(0, 6).join("\n     ")}\n     at ${page.url()}`);
        const msg = `flow-round3 step ${s.id}: ${e.message.split("\n")[0]} @ ${page.url()}`.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
        console.log(`::error::${msg}`);
        await page.screenshot({ path: `e2e/fail-r3-${s.id}.png`, fullPage: true }).catch(() => {});
        if (!process.env.CONTINUE) break;
      }
    }
  } catch (e) {
    failed++;
    console.log(`FAIL setup ${e.message}`);
  } finally {
    for (const note of await restore(browser)) console.log("     " + note);
  }
  for (const pr of problems) console.log("     " + pr);
  await browser.close();
  process.exitCode = failed || problems.length ? 1 : 0;
}

import { pathToFileURL } from "node:url";
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
