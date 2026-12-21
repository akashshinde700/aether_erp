// End-to-end business cycle through the real UI: every create form filled, every status action clicked.
// Usage: node e2e/flow.mjs [fromStep]      (server at BASE_URL, default http://localhost:3100)
import { chromium, expect } from "@playwright/test";
import { act, autoConfirm, choose, control, expectStatus, fill, go, hooks, line, login, mini, save, select } from "./lib.mjs";

const E2E_USERS = {
  admin: [process.env.E2E_ADMIN_EMAIL, process.env.E2E_ADMIN_PASSWORD],
  engineer: [process.env.E2E_ENGINEER_EMAIL, process.env.E2E_ENGINEER_PASSWORD],
  departmentHead: [process.env.E2E_DH_EMAIL, process.env.E2E_DH_PASSWORD],
  operator: [process.env.E2E_OPERATOR_EMAIL, process.env.E2E_OPERATOR_PASSWORD],
};
function loginAs(page, role) {
  const credentials = E2E_USERS[role];
  if (!credentials?.every(Boolean)) throw new Error(`Set E2E credentials for ${role} using E2E_*_EMAIL and E2E_*_PASSWORD environment variables.`);
  return login(page, ...credentials);
}

const U = Date.now().toString(36).slice(-4).toUpperCase(); // unique suffix so the flow can be re-run
const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
const plus = (d) => new Date(Date.parse(today) + d * 86400000).toISOString().slice(0, 10);

export const ctx = {
  customer: `Sahyadri Valves ${U}`,
  supplier: `Deccan Metals ${U}`,
  raw: `RM-SS304-${U}`,
  fg: `FG-VALVE-${U}`,
  wh: `WH-${U}`,
  ids: {},
};

/** Each step: { id, module, title, run(page) }. Steps run in order and share ctx. */
export const steps = [
  // ───────────── Masters ─────────────
  { id: "login", module: "Login", title: "Admin login", run: async (p) => loginAs(p, "admin") },
  { id: "home", module: "Dashboard", title: "Dashboard overview", run: async (p) => {
    await go(p, "/home");
    await expect(p.locator("main")).toContainText(/attention|recent|pending/i);
  } },
  { id: "customer", module: "Parties", title: "New customer", run: async (p) => {
    await go(p, "/parties/new");
    await fill(p, "Name", ctx.customer);
    await select(p, "Type", "Customer");
    await fill(p, "GSTIN", "27AAKCS4821M1Z3");
    await fill(p, "GST state code", 27);
    await fill(p, "Email", `purchase.${U.toLowerCase()}@sahyadri.example.com`);
    await fill(p, "Phone", "9822012345");
    await fill(p, "Address", "Plot 18, MIDC Chakan Phase 2");
    await fill(p, "City", "Pune");
    await fill(p, "Pincode", "410501");
    await fill(p, "MSEB consumer no.", "170019283746");
    await fill(p, "Credit limit (₹)", 800000);
    await fill(p, "Credit days", 30);
    ctx.ids.customer = await save(p);
  } },
  { id: "supplier", module: "Parties", title: "New supplier (Gujarat, IGST)", run: async (p) => {
    await go(p, "/parties/new");
    await fill(p, "Name", ctx.supplier);
    await select(p, "Type", "Supplier");
    await fill(p, "GSTIN", "24AAHFD7712Q1ZK");
    await fill(p, "GST state code", 24);
    await fill(p, "Email", `sales.${U.toLowerCase()}@deccanmetals.example.com`);
    await fill(p, "Phone", "9898011122");
    await fill(p, "Address", "GIDC Estate, Naroda");
    await fill(p, "City", "Ahmedabad");
    await fill(p, "Pincode", "382330");
    await fill(p, "MSEB consumer no.", "-");
    await fill(p, "Credit limit (₹)", 0);
    await fill(p, "Credit days", 45);
    ctx.ids.supplier = await save(p);
  } },
  { id: "warehouse", module: "Warehouses", title: "New warehouse", run: async (p) => {
    await go(p, "/warehouses/new");
    await fill(p, "Code", ctx.wh);
    await fill(p, "Name", `Valve Line Store ${U}`);
    await save(p);
  } },
  { id: "item-raw", module: "Items", title: "New raw material item", run: async (p) => {
    await go(p, "/items/new");
    await fill(p, "Code", ctx.raw);
    await fill(p, "Name", `SS304 Round Bar 40mm ${U}`);
    await select(p, "Type", "Raw material");
    await select(p, "Category", "Round Bar");
    await select(p, "UOM", "KG");
    await fill(p, "HSN code", "72221111");
    await fill(p, "GST %", 18);
    await fill(p, "Purchase rate (₹)", 240);
    await fill(p, "Sale rate (₹)", 0);
    await fill(p, "Min stock", 100);
    await fill(p, "Weight per piece (kg)", 0);
    await fill(p, "Metal", "SS304");
    await fill(p, "Shape", "Round");
    await fill(p, "Size", "40 mm");
    await select(p, "HSN urgency (if HSN unknown)", "Optional");
    await fill(p, "Description", "Bright bar, h9 tolerance, mill test certificate required");
    ctx.ids.raw = await save(p);
  } },
  { id: "item-fg", module: "Items", title: "New finished good item", run: async (p) => {
    await go(p, "/items/new");
    await fill(p, "Code", ctx.fg);
    await fill(p, "Name", `Ball Valve Body DN40 ${U}`);
    await select(p, "Type", "Finished good");
    await select(p, "Category", "Flange");
    await select(p, "UOM", "PCS");
    await fill(p, "HSN code", "84819090");
    await fill(p, "GST %", 18);
    await fill(p, "Purchase rate (₹)", 0);
    await fill(p, "Sale rate (₹)", 1850);
    await fill(p, "Min stock", 10);
    await fill(p, "Weight per piece (kg)", 2.4);
    await fill(p, "Metal", "SS304");
    await fill(p, "Shape", "Machined body");
    await fill(p, "Size", "DN40");
    await select(p, "HSN urgency (if HSN unknown)", "Optional");
    await fill(p, "Description", "CNC machined valve body, hydro-tested at 40 bar");
    ctx.ids.fg = await save(p);
  } },
  { id: "machine", module: "Machines", title: "New machine", run: async (p) => {
    await go(p, "/machines/new");
    await fill(p, "Code", `CNC-${U}`);
    await fill(p, "Machine name", `CNC Turning Centre LT-20 ${U}`);
    await select(p, "Department", "Machining");
    await fill(p, "Notes", "Installed Dec 2026, 8-station turret");
    await save(p);
  } },
  { id: "process", module: "Processes", title: "New process", run: async (p) => {
    await go(p, "/processes/new");
    await fill(p, "Code", `HYD-${U}`);
    await fill(p, "Process name", `Hydro Test ${U}`);
    await fill(p, "Description", "Pressure test at 1.5x rated pressure for 2 minutes");
    await save(p);
  } },

  // ───────────── Purchase cycle ─────────────
  { id: "po", module: "Purchase Orders", title: "Purchase order for raw material", run: async (p) => {
    await go(p, "/purchase-orders/new");
    await select(p, "Supplier", ctx.supplier);
    await fill(p, "Expected delivery", plus(5));
    await fill(p, "Notes", "Deliver with mill test certificate");
    await line(p, 0, ctx.raw, ["SS304 bright bar 40 mm, h9", 500, 240]);
    ctx.ids.po = await save(p);
    await expect(p.locator("main")).toContainText("21,600.00"); // 18% GST on 500 kg × ₹240
  } },
  { id: "po-approve", module: "Purchase Orders", title: "Submit and approve the PO", run: async (p) => {
    await act(p, "Submit for approval");
    await act(p, "Approve");
    await expectStatus(p, /^approved$/i);
  } },
  { id: "grn", module: "GRN", title: "Goods receipt against the PO", run: async (p) => {
    await go(p, "/grn/new");
    await select(p, "Supplier", ctx.supplier);
    await select(p, "Against PO (optional)", ctx.supplier);
    await fill(p, "Vehicle no", "GJ01AB4521");
    await fill(p, "Notes", "Received in good condition, MTC attached");
    await line(p, 0, ctx.raw, [500, 240]);
    ctx.ids.grn = await save(p);
  } },
  { id: "grn-accept", module: "GRN", title: "Accept GRN (line-wise QC → stock in + journal)", run: async (p) => {
    // Line-wise QC acceptance form (GrnAcceptanceForm): default accepted qty = received qty.
    await p.getByRole("button", { name: /post line-wise qc/i }).click();
    await expect(p.locator("main")).toContainText(/accepted/i, { timeout: 10000 });
    await expectStatus(p, /^accepted$/i);
  } },
  { id: "vendor-bill", module: "Vendor Bills", title: "Vendor bill linked to the GRN", run: async (p) => {
    await go(p, "/vendor-bills/new");
    await select(p, "Supplier", ctx.supplier);
    await fill(p, "Due date", plus(45));
    await select(p, "Link GRN (optional)", ctx.supplier);
    const r = p.locator("main table tbody tr").first();
    await r.locator("input").nth(0).fill(`SS304 round bar 40mm — ${U}`);
    await r.locator("input").nth(1).fill("500");
    await r.locator("input").nth(2).fill("240");
    await fill(p, "Notes", "Supplier invoice DM/2026/0912");
    ctx.ids.bill = await save(p, /save vendor bill/i);
  } },
  { id: "vendor-bill-post", module: "Vendor Bills", title: "Post bill and record payment", run: async (p) => {
    await act(p, "Post to ledger");
    await act(p, "Record payment");
    await expectStatus(p, /^paid$/i);
  } },

  // ───────────── Inventory ─────────────
  { id: "stock-entry", module: "Stock Entries", title: "Opening stock in the new warehouse", run: async (p) => {
    await go(p, "/stock-entries/new");
    await select(p, "Warehouse", `Valve Line Store ${U}`);
    await select(p, "Type", "Opening balance");
    await fill(p, "Notes", "Opening balance from physical count");
    await line(p, 0, ctx.raw, [120]);
    ctx.ids.se = await save(p);
    await act(p, "Post to ledger");
    await expectStatus(p, /^posted$/i);
  } },
  { id: "stock", module: "Stock", title: "Stock ledger shows the receipts", run: async (p) => {
    await go(p, "/stock");
    await choose(p.locator("main select[name=itemId]"), ctx.raw);
    await p.getByRole("button", { name: "Apply" }).click();
    await p.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});
    const rows = p.locator("main tbody tr");
    await expect(rows.filter({ hasText: "Raw Material Store" }).first()).toContainText("500"); // GRN
    await expect(rows.filter({ hasText: `Valve Line Store ${U}` }).first()).toContainText("120"); // opening
  } },
  { id: "customer-material", module: "Customer Material", title: "Customer material received", run: async (p) => {
    await go(p, "/customer-material/new");
    await select(p, "Customer (material owner)", ctx.customer);
    await select(p, "Movement", "IN");
    await fill(p, "Material description", "Customer-supplied PTFE seats");
    await fill(p, "Quantity", 60);
    await select(p, "UoM", "NOS");
    await fill(p, "Challan / reference no.", `SV-DC-${U}`);
    await fill(p, "Remarks", "For valve assembly, return unused");
    await save(p, /^save/i);
  } },

  // ───────────── Manufacturing ─────────────
  { id: "bom", module: "BOMs", title: "Bill of materials for the valve body", run: async (p) => {
    await go(p, "/boms/new");
    await fill(p, "BOM code", `BOM-${ctx.fg}`);
    await fill(p, "Name", `Valve body DN40 ${U}`);
    await select(p, "Finished item", ctx.fg);
    await fill(p, "Notes", "2.6 kg bar per body incl. machining allowance");
    await line(p, 0, ctx.raw, [2.6]);
    ctx.ids.bom = await save(p);
  } },
  { id: "jobcard", module: "Jobcards", title: "Jobcard with operations", run: async (p) => {
    await go(p, "/jobcards/new");
    await select(p, "Customer", ctx.customer);
    await select(p, "Item", ctx.fg);
    await fill(p, "Job description", `Valve bodies DN40 for ${ctx.customer}`);
    await fill(p, "Qty ordered", 50);
    await select(p, "Priority", "High");
    await fill(p, "Project number", `PRJ-${U}`);
    await fill(p, "Drawing number", `DRG-VB40-${U}`);
    await fill(p, "Assembly number", `ASM-VB40-${U}`);
    await fill(p, "Start date", today);
    await fill(p, "Target end date", plus(7));
    await select(p, "Assigned operator", "Ganesh Patil");
    await select(p, "Project engineer", "Rahul Deshmukh");
    await fill(p, "Remarks", "Hydro test every piece");
    await line(p, 0, null, ["CNC Turning", `CNC Turning Centre LT-20 ${U}`, "Ganesh Patil", 6]);
    await line(p, 1, null, ["Drilling & Tapping", "Radial Drill RD-40", "Kiran Shinde", 3]);
    await line(p, 2, null, [`Hydro Test ${U}`, "Hydro Test Bench HT-1", "Ganesh Patil", 2]);
    ctx.ids.jobcard = await save(p);
    await expect(p.locator("main")).toContainText("Drilling & Tapping");
    await act(p, "Start jobcard");
    await expect(p.locator("main").getByText("In Progress", { exact: true }).first()).toBeVisible();
  } },
  { id: "issue-slip", module: "Issue Slips", title: "Issue raw material to the bay", run: async (p) => {
    await go(p, "/issue-slips/new");
    await select(p, "Issue from", "Raw Material Store");
    await select(p, "Bay", "BAY-01");
    await fill(p, "Equipment at bay", "CNC LT-20");
    await select(p, "Jobcard (project)", `Valve bodies DN40`);
    await select(p, "BOM", `BOM-${ctx.fg}`);
    await fill(p, "Issued to", "Ganesh Patil");
    await fill(p, "Notes", "First lot for jobcard");
    await line(p, 0, ctx.raw, [130, "Cut to 95 mm blanks"]);
    ctx.ids.slip = await save(p);
    await act(p, "Mark consumed at bay");
  } },
  { id: "production", module: "Production", title: "Production batch completed", run: async (p) => {
    await go(p, "/production/new");
    await select(p, "Producing item", ctx.fg);
    await select(p, "BOM", `BOM-${ctx.fg}`);
    await select(p, "Jobcard", "Valve bodies DN40");
    await fill(p, "Qty planned", 50);
    await fill(p, "Machine", `CNC-${U}`);
    ctx.ids.batch = await save(p);
    const h1 = (await p.locator("main h1").innerText().catch(() => "")) || "";
    ctx.ids.batchNumber = /PB-\d+-\d+/.exec(h1)?.[0] ?? `#${ctx.ids.batch}`;
    await expect(p.locator("main tbody").first()).toContainText("130", { timeout: 20000 }); // planned from BOM: 2.6 kg × 50
    // Inline completion form (ProductionCompletionForm): good/rejected + per-material consumption.
    await fill(p, "Good produced qty", 48);
    await fill(p, "Rejected qty (no stock-in)", 2);
    await p.locator("input[aria-label^='Actual consumed for']").first().fill("130");
    await p.locator("input[aria-label^='Consumption variance reason for']").first().fill("As per plan");
    await act(p, /complete and post stock/i);
    await expectStatus(p, /completed/i);
  } },
  { id: "quality", module: "Quality", title: "Quality check passed", run: async (p) => {
    await go(p, "/quality/new");
    await select(p, "Against type", "Production batch");
    await fill(p, "Reference no", ctx.ids.batchNumber);
    await fill(p, "Inspector", "Rahul Patil");
    await fill(p, "Remarks", "Dimensional + hydro test OK");
    const r = p.locator("main table tbody tr").first();
    await r.locator("input").nth(0).fill("Bore diameter");
    await r.locator("input").nth(1).fill("40.00 ±0.05 mm");
    await r.locator("input").nth(2).fill("40.02 mm");
    await choose(r.locator("select").first(), "PASS");
    ctx.ids.qc = await save(p);
    // Record parameter results (QualityResultForm): line defaults PASS; enter actual and save.
    await p.locator("input[aria-label^='Actual for']").first().fill("40.02 mm");
    await act(p, "Save Quality Result");
    await expectStatus(p, /pass/i);
  } },
  { id: "jobwork", module: "Jobwork", title: "Send bodies for plating (jobwork)", run: async (p) => {
    await go(p, "/jobwork/new");
    await select(p, "Vendor (processor)", ctx.supplier);
    await select(p, "Send from warehouse", "Finished Goods Store");
    await fill(p, "Expected return", plus(4));
    await fill(p, "Drawing ref", `DRG-VB40-${U}`);
    await fill(p, "Instructions to vendor", "Electroless nickel plating, 25 micron");
    await line(p, 0, ctx.fg, [10, 85]);
    ctx.ids.jw = await save(p);
    await expect(p.locator("main")).toContainText("Finished Goods Store");
    await p.locator("main input[type=number]").first().fill("10"); // record the return: 10 good back
    await p.getByRole("button", { name: "Record return" }).click();
    await p.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});
    await expectStatus(p, /received/i);
  } },

  // ───────────── Sales cycle ─────────────
  { id: "quotation", module: "Quotations", title: "Quotation to the customer", run: async (p) => {
    await go(p, "/quotations/new");
    await select(p, "Customer", ctx.customer);
    await fill(p, "Valid till", plus(15));
    await fill(p, "Notes", "Prices ex-works Pune, delivery 2 weeks");
    await line(p, 0, ctx.fg, ["Ball valve body DN40, SS304, hydro-tested", 40, 1850]);
    ctx.ids.qt = await save(p);
    await expect(p.locator("main")).toContainText(/74,000/);
  } },
  { id: "quotation-convert", module: "Quotations", title: "Convert quotation to sales order", run: async (p) => {
    await act(p, "Convert to Sales Order");
    await expectStatus(p, /converted/i);
    await p.locator("main a[href^='/sales-orders/']").first().click();
    await p.waitForURL(/\/sales-orders\/\d+/);
    ctx.ids.so = Number(/sales-orders\/(\d+)/.exec(p.url())[1]);
  } },
  { id: "so-confirm", module: "Sales Orders", title: "Confirm and start the sales order", run: async (p) => {
    // An order converted from a quotation may already be CONFIRMED; a manual one starts as DRAFT.
    if (await p.getByRole("button", { name: "Confirm", exact: true }).count()) await act(p, "Confirm");
    await act(p, "Start Processing");
    await expectStatus(p, /processing/i);
  } },
  { id: "invoice", module: "Invoices", title: "GST invoice (CGST + SGST)", run: async (p) => {
    await go(p, "/invoices/new");
    await select(p, "Customer (bill to)", ctx.customer);
    await fill(p, "Due date", plus(30));
    await fill(p, "Notes", `Against PO SV/${U}/26`);
    await line(p, 0, ctx.fg, ["Ball valve body DN40, SS304, hydro-tested", 40, 1850]);
    ctx.ids.inv = await save(p);
    await expect(p.locator("main")).toContainText(/CGST/);
    await act(p, "Issue Invoice");
    await expectStatus(p, /issued/i);
  } },
  { id: "dispatch", module: "Dispatch", title: "Dispatch challan, stock out, delivered", run: async (p) => {
    await go(p, "/dispatch/new");
    await select(p, "Dispatch to party", ctx.customer);
    await select(p, "Sales order (optional)", ctx.customer);
    await select(p, "Invoice", ctx.customer);
    await fill(p, "Vehicle no", "MH12QW7788");
    await fill(p, "Driver name", "Santosh Gaikwad");
    await fill(p, "Driver phone", "9881234567");
    await fill(p, "E-way bill no", "331009876543");
    await fill(p, "Notes", "Pack in wooden crates");
    await line(p, 0, ctx.fg, [40]);
    ctx.ids.dc = await save(p);
    await act(p, "Dispatch (stock OUT)");
    await act(p, "Mark delivered");
    await expectStatus(p, /delivered/i);
  } },
  { id: "payment", module: "Payments", title: "Customer payment received", run: async (p) => {
    await go(p, "/payments/new");
    await select(p, "Customer", ctx.customer);
    await select(p, "Mode", "BANK");
    await fill(p, "Reference (UTR / cheque)", `HDFCR${U}88231`);
    await fill(p, "Notes", "Full payment");
    await p.getByRole("button", { name: "Full" }).first().click();
    await p.getByRole("button", { name: /post receipt/i }).click();
    await p.waitForURL((u) => !u.pathname.endsWith("/new"), { timeout: 20000 });
    await go(p, `/invoices/${ctx.ids.inv}`);
    await expectStatus(p, /^paid$/i);
  } },
  { id: "sales-return", module: "Sales Returns", title: "Sales return for 2 damaged pieces", run: async (p) => {
    await go(p, "/sales-returns/new");
    // SourceReturnForm: label without <span>, first select = invoice
    const docSel = p.locator("main form label").filter({ hasText: "Invoice" }).locator("select");
    await choose(docSel, ctx.customer);
    await p.locator("main form label").filter({ hasText: "Reason / notes" }).locator("input").first().fill("Transit damage on 2 pieces");
    await p.locator("main input[aria-label^='Return quantity for line']").first().fill("2");
    await p.getByRole("button", { name: /create return/i }).click();
    await p.waitForURL((u) => !u.pathname.endsWith("/new"), { timeout: 20000 });
    ctx.ids.sr = Number(/\/(\d+)$/.exec(new URL(p.url()).pathname)?.[1] ?? 0);
    await act(p, "Process (restore stock IN)");
  } },
  { id: "credit-note", module: "Credit Notes", title: "Credit note for the return", run: async (p) => {
    await go(p, "/credit-notes");
    await mini(p, "New Note", { Kind: "Credit note", Party: ctx.customer, "Qty involved": 2, "Amount (₹)": 4366, "Reference no.": `SR-${U}`, Reason: "Transit damage" });
    await expect(p.locator("main")).toContainText(ctx.customer);
  } },

  // ───────────── Accounts ─────────────
  { id: "expense", module: "Expenses", title: "Expense with input GST", run: async (p) => {
    await go(p, "/expenses/new");
    await select(p, "Category", "Utility");
    await fill(p, "Description", "MSEB electricity bill Dec 2026");
    await fill(p, "Amount (₹)", 48000);
    await fill(p, "Tax amount (₹)", 0);
    await select(p, "Paid by", "Bank");
    await fill(p, "Reference", `MSEB-${U}`);
    await fill(p, "Notes", "Factory connection");
    await save(p, /^save/i);
  } },
  { id: "journal", module: "Journals", title: "Manual journal, balanced and posted", run: async (p) => {
    await go(p, "/journals/new");
    await fill(p, "Narration", "Bank charges for December");
    await line(p, 0, "5700", [1180, 0, "NEFT/RTGS charges for December"]);
    await line(p, 1, "1200", [0, 1180, "Debited by HDFC bank"]);
    ctx.ids.je = await save(p);
    await act(p, "Post journal");
    await expectStatus(p, /posted/i);
  } },
  { id: "reports", module: "Reports", title: "Trial balance, P&L, ledgers, aging", run: async (p) => {
    for (const r of ["trial-balance", "pnl", "general-ledger", "party-ledger", "receivables-aging"]) {
      await go(p, `/reports/${r}`);
      await expect(p.locator("main h1")).toBeVisible();
    }
    await go(p, "/reports/trial-balance");
    await expect(p.locator("main")).toContainText(/balanced|difference|total/i);
  } },
  { id: "gst", module: "GST Returns", title: "GSTR-1 / 3B and Tally exports", run: async (p) => {
    await go(p, "/gst-returns");
    const [dl] = await Promise.all([p.waitForEvent("download"), p.getByRole("button", { name: "Download GSTR-1 JSON" }).click()]);
    if (!(await dl.suggestedFilename()).endsWith(".json")) throw new Error("GSTR-1 download is not JSON");
  } },

  // ───────────── CRM & HR ─────────────
  { id: "lead", module: "Leads", title: "New lead", run: async (p) => {
    await go(p, "/leads/new");
    await fill(p, "Contact name", "Pradeep Kulkarni");
    await fill(p, "Company", `Kolhapur Pumps ${U}`);
    await fill(p, "Email", `pradeep.${U.toLowerCase()}@kolhapurpumps.example.com`);
    await fill(p, "Phone", "9765012345");
    await select(p, "Source", "Exhibition");
    await fill(p, "Opportunity value (₹)", 450000);
    await fill(p, "Notes", "Met at Engimach 2026, needs 200 flanges per month");
    await save(p, /^save/i);
  } },
  { id: "employee", module: "Employees", title: "New employee", run: async (p) => {
    await go(p, "/employees/new");
    await fill(p, "Code", `EMP-${U}`);
    await fill(p, "Name", `Swati Jagtap ${U}`);
    await fill(p, "Department", "Quality");
    await fill(p, "Designation", "QC Engineer");
    await fill(p, "Email", `swati.${U.toLowerCase()}@shreeforge.example.com`);
    await fill(p, "Phone", "9922011223");
    await fill(p, "Salary (₹/month)", 42000);
    await save(p, /^save/i);
  } },
  { id: "leave", module: "Leaves", title: "Leave request and approval", run: async (p) => {
    await go(p, "/leaves/new");
    await select(p, "Employee", `Swati Jagtap ${U}`);
    await fill(p, "From", plus(10));
    await fill(p, "To", plus(11));
    await fill(p, "Reason", "Family function");
    await save(p, /^save/i);
    await go(p, "/leaves");
    const card = p.locator("main div", { hasText: `Swati Jagtap ${U} · Family function` }).filter({ has: p.getByRole("button", { name: "Approve" }) }).last();
    await card.getByRole("button", { name: "Approve" }).click();
    await expect(p.locator("main tr", { hasText: `Swati Jagtap ${U}` })).toContainText(/approved/i, { timeout: 10000 });
  } },

  // ───────────── More purchasing & inventory ─────────────
  { id: "purchase-return", module: "Purchase Returns", title: "Return 20 kg to the supplier", run: async (p) => {
    await go(p, "/purchase-returns/new");
    // SourceReturnForm: label without <span>, first select = accepted GRN
    const docSel = p.locator("main form label").filter({ hasText: "Accepted GRN" }).locator("select");
    await choose(docSel, ctx.supplier);
    await p.locator("main form label").filter({ hasText: "Reason / notes" }).locator("input").first().fill("Surface cracks found on 20 kg");
    await p.locator("main input[aria-label^='Return quantity for line']").first().fill("20");
    await p.getByRole("button", { name: /create return/i }).click();
    await p.waitForURL((u) => !u.pathname.endsWith("/new"), { timeout: 20000 });
    await act(p, "Process (stock OUT)");
    await expectStatus(p, /processed/i);
  } },
  { id: "suggestions", module: "Purchase Suggestions", title: "Reorder suggestions to a draft PO", run: async (p) => {
    await go(p, "/purchase-suggestions");
    const box = p.locator("main input[type=checkbox]").first();
    if (await box.count()) {
      await box.check();
      await p.getByRole("button", { name: /create draft po/i }).click();
      await expect(p.locator("main")).toContainText(/draft POs? created/i, { timeout: 15000 });
      await p.locator('main a[href^="/purchase-orders/"]').first().click();
      await expect(p.locator("main h1")).toContainText(/purchase order/i);
      await expectStatus(p, /draft/i);
    }
  } },
  { id: "hsn", module: "HSN Approvals", title: "HSN approval queue", run: async (p) => {
    await go(p, "/hsn-approvals");
    await expect(p.locator("main h1")).toContainText(/HSN/i);
  } },
  { id: "back-orders", module: "Back Orders", title: "Back orders list", run: async (p) => {
    await go(p, "/back-orders");
    await expect(p.locator("main h1")).toContainText(/back orders/i);
  } },

  // ───────────── Drawing assignment workflow (3 roles) ─────────────
  { id: "pe-upload", module: "Assignments", title: "Project engineer uploads and assigns a drawing", run: async (p) => {
    await p.context().clearCookies();
    await loginAs(p, "engineer");
    await go(p, `/jobcards/${ctx.ids.jobcard}`);
    const [resp] = await Promise.all([
      p.waitForResponse((r) => r.url().includes("/api/attachments") && r.request().method() === "POST"),
      p.locator("main input[type=file]").first().setInputFiles("e2e/fixtures/DRG-VB40-assembly.pdf"),
    ]);
    if (!resp.ok()) throw new Error(`upload failed: HTTP ${resp.status()}`);
    await p.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});
    await p.getByRole("button", { name: "Assign", exact: true }).first().click();
    const dlg = p.locator("div.fixed");
    await choose(dlg.getByLabel("Assign to"), "Suresh");
    await dlg.getByLabel("Due date").fill(plus(3));
    await choose(dlg.getByLabel("Priority"), "High");
    await dlg.getByLabel("Instructions").fill("Machine as per sheet 1-2, hydro test as per sheet 3");
    await dlg.getByRole("button", { name: "Assign", exact: true }).click();
    await expect(p.locator("main")).toContainText(/Suresh/);
  } },
  { id: "dh-delegate", module: "Assignments", title: "Department head delegates pages to an operator", run: async (p) => {
    await p.context().clearCookies();
    await loginAs(p, "departmentHead");
    await go(p, "/my-work");
    await expect(p.locator("main")).toContainText("DRG-VB40");
    await go(p, `/jobcards/${ctx.ids.jobcard}`);
    await p.getByRole("button", { name: "Assign", exact: true }).first().click();
    const dlg = p.locator("div.fixed");
    await choose(dlg.getByLabel("Delegate from incoming assignment"), "whole PDF");
    await choose(dlg.getByLabel("Assign to"), "Ganesh");
    await dlg.getByLabel("Due date").fill(plus(2));
    await dlg.getByText("Assign selected pages only").click();
    await dlg.getByLabel("Pages to assign").fill("1-2");
    await dlg.getByLabel("Instructions").fill("Turning and drilling only, pages 1-2");
    await dlg.getByRole("button", { name: "Assign", exact: true }).click();
    await expect(p.locator("main")).toContainText(/Ganesh/);
  } },
  { id: "op-complete", module: "Assignments", title: "Operator starts and submits the work for review", run: async (p) => {
    await p.context().clearCookies();
    await loginAs(p, "operator");
    await go(p, "/my-work");
    // the drawing row = smallest block holding both the file link and its action button
    const row = (btn) => p.locator("main div").filter({ has: p.getByRole("link", { name: "DRG-VB40-assembly.pdf" }) }).filter({ has: p.getByRole("button", { name: btn }) }).last();
    await row(/^start$/i).getByRole("button", { name: /^start$/i }).click();
    await p.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});
    await p.getByRole("button", { name: /submit for review/i }).first().click();
    await p.getByPlaceholder(/What did you complete/).fill("Pages 1-2 machined, 50 pcs OK");
    await p.getByRole("button", { name: /confirm submission/i }).click();
    await expect(p.locator("main")).toContainText(/submitted/i, { timeout: 10000 });
  } },
  { id: "dh-approve", module: "Assignments", title: "Department head approves the operator's submission", run: async (p) => {
    await p.context().clearCookies();
    await loginAs(p, "departmentHead");
    await go(p, "/department"); // DH reviews delegated work on the department board
    await p.getByRole("button", { name: /^approve$/i }).first().click();
    await expect(p.locator("main")).toContainText(/completed/i, { timeout: 10000 });
  } },
  { id: "pe-review", module: "Assignments", title: "Engineer sees progress in My Projects", run: async (p) => {
    await p.context().clearCookies();
    await loginAs(p, "engineer");
    await go(p, "/my-projects");
    await expect(p.locator("main")).toContainText("DRG-VB40-assembly.pdf");
    await go(p, `/jobcards/${ctx.ids.jobcard}`);
    await expect(p.locator("main")).toContainText(/completed/i); // operator's delegated part is done
  } },

  // ───────────── Setup & administration ─────────────
  { id: "admin-again", module: "Login", title: "Back to admin", run: async (p) => {
    await p.context().clearCookies();
    await loginAs(p, "admin");
  } },
  { id: "department", module: "Departments", title: "New department", run: async (p) => {
    await go(p, "/departments");
    await mini(p, "New department", { Name: `Quality Assurance ${U}`, Code: `QA-${U}`, Description: "Incoming, in-process and final inspection", "Department head": "Meera Joshi" });
    await expect(p.locator("main")).toContainText(`Quality Assurance ${U}`);
  } },
  { id: "user", module: "Users", title: "New user with a role", run: async (p) => {
    await go(p, "/users");
    await mini(p, "New user", { Name: `Swati Jagtap ${U}`, Email: `swati.${U.toLowerCase()}@shreeforge.example.com`, Role: "Staff", "HSN approval access": "No", Password: `Quality@${U}2026` });
    await expect(p.locator("main")).toContainText(`swati.${U.toLowerCase()}@`);
  } },
  { id: "numbering", module: "Settings", title: "Company settings and number series", run: async (p) => {
    await go(p, "/settings");
    await expect(control(p, "Company name")).toHaveValue(/ShreeForge/);
    await fill(p, "Company name", "ShreeForge Industries");
    await fill(p, "GSTIN", "27ABCDE1234F1Z5");
    await fill(p, "GST state code", 27);
    await fill(p, "Address", "Plot 42, MIDC Bhosari");
    await fill(p, "City", "Pune");
    await fill(p, "Pincode", "411026");
    await fill(p, "Email", "works@shreeforge.example.com");
    await fill(p, "Phone", "+91 20 4567 8900");
    const [resp] = await Promise.all([
      p.waitForResponse((r) => r.url().includes("/api/") && ["POST", "PUT", "PATCH"].includes(r.request().method())),
      p.getByRole("button", { name: "Save", exact: true }).first().click(),
    ]);
    if (!resp.ok()) throw new Error(`company save HTTP ${resp.status()}`);
    await go(p, "/settings/numbering");
    await expect(p.locator("main")).toContainText(/INV/);
  } },
  { id: "approvals", module: "Approvals", title: "Unified approvals inbox", run: async (p) => {
    await go(p, "/approvals");
    await expect(p.locator("main h1")).toContainText(/approvals/i);
  } },
  { id: "analytics", module: "Analytics", title: "Sales, inventory and production analytics", run: async (p) => {
    for (const a of ["sales", "inventory", "production"]) {
      await go(p, `/analytics/${a}`);
      await expect(p.locator("main svg").first()).toBeVisible();
    }
  } },
  { id: "scheduling", module: "Scheduling", title: "Two-week scheduling board", run: async (p) => {
    await go(p, "/scheduling");
    await expect(p.locator("main")).toContainText(`Valve bodies DN40`);
  } },
  { id: "projects", module: "Projects", title: "Projects register", run: async (p) => {
    await go(p, "/projects");
    await p.locator("main input[placeholder^='Search']").first().fill(`PRJ-${U}`);
    await expect(p.locator("main tbody")).toContainText(`PRJ-${U}`);
    await expect(p.locator("main tbody")).toContainText("96%"); // 48 of 50 produced
  } },
  { id: "print", module: "Printing", title: "Printable GST invoice", run: async (p) => {
    await go(p, `/invoices/${ctx.ids.inv}/print`);
    await expect(p.locator("body")).toContainText(/tax invoice/i);
    await expect(p.locator("body")).toContainText(/rupees/i);
  } },
  { id: "calculator", module: "Tools", title: "Metal weight calculator", run: async (p) => {
    await go(p, "/tools/metal-calculator");
    await select(p, "Shape", "Round");
    await select(p, "Metal", "SS");
    await fill(p, "Quantity (pieces)", 50);
    await fill(p, "Rate (₹ per kg)", 240);
    await expect(p.locator("main")).toContainText(/kg/);
  } },
  { id: "search", module: "Search", title: "Global search (Ctrl+K)", run: async (p) => {
    await go(p, "/home");
    await p.keyboard.press("Control+k");
    await p.keyboard.type(ctx.customer);
    await expect(p.getByText(ctx.customer).first()).toBeVisible({ timeout: 10000 });
    await p.keyboard.press("Escape");
  } },
  { id: "notifications", module: "Notifications", title: "Notifications feed", run: async (p) => {
    await go(p, "/notifications");
    await expect(p.locator("main h1")).toContainText(/notifications/i);
  } },
];

async function main() {
  const from = process.argv[2];
  const browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH, args: ["--no-sandbox"] } : {});
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  autoConfirm(page);
  const problems = [];
  page.on("pageerror", (e) => problems.push(`pageerror: ${e.message.slice(0, 160)}`));
  page.on("response", (r) => { if (r.status() >= 500) problems.push(`HTTP ${r.status()} ${r.url()}`); });
  let started = !from;
  let failed = 0;
  for (const s of steps) {
    if (!started && s.id !== from) continue;
    started = true;
    const t = Date.now();
    try {
      await hooks.step(s);
      await s.run(page);
      console.log(`ok   ${s.id.padEnd(18)} ${((Date.now() - t) / 1000).toFixed(1)}s  ${s.title}`);
    } catch (e) {
      failed++;
      console.log(`FAIL ${s.id.padEnd(18)} ${s.title}\n     ${e.message.split("\n").slice(0, 4).join("\n     ")}\n     at ${page.url()}`);
      await page.screenshot({ path: `e2e/fail-${s.id}.png`, fullPage: true }).catch(() => {});
      if (!process.env.CONTINUE) break;
    }
  }
  for (const pr of problems) console.log("     " + pr);
  await browser.close();
  process.exitCode = failed || problems.length ? 1 : 0;
}

import { pathToFileURL } from "node:url";
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
