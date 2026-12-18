const path = require("node:path");
const REPO_ROOT = process.env.REPO_ROOT || path.resolve(__dirname, "..");
/* Lastrivon ERP — Module Deep Audit report (docx)
 * Dispatch / Accounts / Scheduling / Workflow / RBAC deep audit of UTech +
 * ERPNext + Mapsoft, with the Lastrivon implementation map.
 * 3-section architecture: Cover / Front matter (TOC, Roman) / Body (Arabic). */
const {
  Document, Packer, Paragraph, TextRun, Table, TableRow, TableCell,
  Header, Footer, PageNumber, NumberFormat, AlignmentType, HeadingLevel,
  WidthType, BorderStyle, ShadingType, TableOfContents, SectionType, PageBreak,
} = require("docx");
const fs = require("fs");

const FONT = { ascii: "Times New Roman", eastAsia: "SimSun" };
const HFONT = { ascii: "Times New Roman", eastAsia: "SimHei" };
const C = { heading: "162235", accent: "1B6B7A", text: "000000", gray: "707070" };
const TBL = { headerBg: "1B6B7A", headerText: "FFFFFF", line: "C8DDE2", surface: "EDF3F5" };

const thin = { style: BorderStyle.SINGLE, size: 2, color: TBL.line };
const allLine = { top: thin, bottom: thin, left: thin, right: thin, insideHorizontal: thin, insideVertical: thin };

function H1(text) {
  return new Paragraph({ heading: HeadingLevel.HEADING_1, pageBreakBefore: true, spacing: { before: 240, after: 120 },
    children: [new TextRun({ text, bold: true, size: 30, color: C.heading, font: HFONT })] });
}
function H2(text) {
  return new Paragraph({ heading: HeadingLevel.HEADING_2, spacing: { before: 220, after: 100 },
    children: [new TextRun({ text, bold: true, size: 24, color: C.accent, font: HFONT })] });
}
function H3(text) {
  return new Paragraph({ heading: HeadingLevel.HEADING_3, spacing: { before: 160, after: 80 },
    children: [new TextRun({ text, bold: true, size: 21, color: "333333", font: HFONT })] });
}
function P(text, opts = {}) {
  return new Paragraph({ spacing: { after: 100, line: 300 }, alignment: opts.just ? AlignmentType.JUSTIFIED : undefined,
    children: [new TextRun({ text, size: 22, color: C.text, font: FONT, italics: opts.italic })] });
}
function B(text) { return P(text, { just: true }); }
function bullets(items) {
  return items.map((t) => new Paragraph({ bullet: { level: 0 }, spacing: { after: 60 },
    children: [new TextRun({ text: t, size: 22, color: C.text, font: FONT })] }));
}
function cell(text, opts = {}) {
  return new TableCell({
    width: opts.w ? { size: opts.w, type: WidthType.PERCENTAGE } : undefined,
    shading: opts.head ? { type: ShadingType.CLEAR, fill: TBL.headerBg } : (opts.fill ? { type: ShadingType.CLEAR, fill: TBL.surface } : undefined),
    margins: { top: 60, bottom: 60, left: 80, right: 80 },
    verticalAlign: "center",
    children: [new Paragraph({
      alignment: opts.right ? AlignmentType.RIGHT : AlignmentType.LEFT,
      children: [new TextRun({ text: String(text), size: opts.head ? 18 : 17, bold: !!opts.head, color: opts.head ? TBL.headerText : C.text, font: FONT })],
    })],
  });
}
function table(head, rows, widths) {
  const trs = [new TableRow({ tableHeader: true, children: head.map((h, i) => cell(h, { head: true, w: widths?.[i] })) })];
  rows.forEach((r, i) => trs.push(new TableRow({ children: r.map((c, j) => cell(c, { fill: i % 2 === 1, w: widths?.[j] })) })));
  return new Table({ width: { size: 100, type: WidthType.PERCENTAGE }, borders: allLine, rows: trs });
}
const GAP = () => new Paragraph({ spacing: { after: 80 }, children: [] });

/* ─────────── content ─────────── */

const coverChildren = [
  new Paragraph({ spacing: { before: 2600 }, children: [] }),
  new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: "Lastrivon ERP", bold: true, size: 64, color: "162235", font: HFONT })] }),
  new Paragraph({ alignment: AlignmentType.CENTER, spacing: { before: 120, after: 400 },
    children: [new TextRun({ text: "Module Deep Audit — Dispatch · Accounts · Scheduling · Workflow · RBAC", size: 30, color: "37DCF2", font: HFONT, bold: true })] }),
  new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: "UTech ERP (akashshinde700/utech) · ERPNext v16 (frappe/erpnext) · Mapsoft ERP demo", size: 21, color: "B0B8C0", font: FONT })] }),
  new Paragraph({ alignment: AlignmentType.CENTER, spacing: { before: 500 },
    children: [new TextRun({ text: "Reverse-engineered from repository source code and live sites, then implemented in Lastrivon ERP", size: 19, color: "90989F", font: FONT, italics: true })] }),
  new Paragraph({ alignment: AlignmentType.CENTER, spacing: { before: 900 },
    children: [new TextRun({ text: "ShreeForge Industries (demo) · Pune, Maharashtra · 17 December 2026", size: 18, color: "687078", font: FONT })] }),
];

const tocChildren = [
  new Paragraph({ spacing: { before: 400 }, children: [new TextRun({ text: "Contents", bold: true, size: 32, color: C.heading, font: HFONT })] }),
  new Paragraph({ children: [new TextRun({ text: "", size: 2 })] }),
  new TableOfContents("Table of Contents", { hyperlink: true, headingStyleRange: "1-2" }),
];

const bodyChildren = [];

/* ── 1. scope ── */
bodyChildren.push(H1("1. Audit Scope, Sources & Method"));
bodyChildren.push(P("This report is the second, deeper pass over the four sources already audited in the first report (UTech ERP, ERPNext, Mapsoft ERP, and the reverse-engineering methodology repos). Where the first audit mapped the module landscape, this one traces the business logic inside five module families — dispatch/delivery, accounts, scheduling, workflow and user permissions — line by line against the live source code, then ports the best of each into Lastrivon ERP. Everything marked IMPLEMENTED below is running in the application that accompanies this document.", { just: true }));
bodyChildren.push(B("Primary sources for this pass: UTech's backend controllers (dispatch, expense, production, jobcard, assignment, attachment), the Role/Permission seed in prisma/seed.js, and the schema; ERPNext v16's Delivery Note, Payment Entry, Journal Entry, Workflow and Permission model behaviour as documented in its codebase and docs; and the audited Mapsoft ERP demo for dashboard and pending-actions patterns. UTech's own PROJECT_CURRENT_FLOW_ANALYSIS.md describes an older snapshot of the code — the repository has since grown a full drawing-assignment chain; this audit follows the newer code."));
bodyChildren.push(table(["Module family", "UTech (audited)", "ERPNext (audited)", "Lastrivon (implemented)"], [
  ["Dispatch / delivery", "Stock OUT at create; DRAFT→DISPATCHED→DELIVERED; cancel restores stock; invoice coverage guard; e-way Part-A JSON", "Delivery Note with SO/Invoice linkage, returned qty, status flow", "Coverage guards + full lifecycle + driver/e-way fields — implemented"],
  ["Accounts", "Invoice/PartyLedger/Expense/Tally export; payment rows per invoice", "Payment Entry with multi-invoice allocation, GL Entry, P&L/BS, aging", "Allocations, expenses + GL, trial balance, P&L, party ledger + aging"],
  ["Scheduling", "Shift master, batch lifecycle PLANNED→IN_PROGRESS→COMPLETED", "Work Order planning, job card time logs, production calendar", "Two-week jobcard board, machine load, today's batches"],
  ["Workflow", "Hard-coded gates (PO approve, returns, jobcard complete)", "Workflow state machine per doctype with role transitions", "Approvals inbox + transition guards per document type"],
  ["RBAC", "Dynamic Role/Permission tables, operator row-scope, hierarchy", "User permissions, field permission levels, module profiles", "Six-role matrix driving sidebar + API + row-level scoping"],
], [16, 28, 26, 30]));
bodyChildren.push(GAP());

/* ── 2. dispatch ── */
bodyChildren.push(H1("2. Dispatch / Delivery Challan — Deep Audit"));
bodyChildren.push(H2("2.1 UTech's logic as traced in source"));
bodyChildren.push(...bullets([
  "Creation is the stock event: a challan moves stock OUT the moment it is created (a draft reserves stock), and a DRAFT→CANCEL therefore has to move every line back IN — dispatch.controller.js markStatus() with transitions {DRAFT: [DISPATCHED, CANCELLED], DISPATCHED: [DELIVERED, CANCELLED]} and a conditional updateMany claim before restoring stock.",
  "assertInvoiceCoversDispatch(): a challan that names an invoice must share its party, the invoice must be live, every shipped item must sit on that invoice, and shipped (including prior challans) can never exceed invoiced — the exact error carries the arithmetic: invoiced, already dispatched, remaining, requested.",
  "E-way bill support: deriveEwayBill() computes consignment-value eligibility and prepares the NIC Part-A payload; ewayBillJson() exports it in the portal's bulk-upload shape. The ERP never files the bill itself — the number is issued on the portal and typed back.",
  "Party guard: dispatching against a VENDOR party is refused.",
]));
bodyChildren.push(H2("2.2 The gap found in Lastrivon before this pass"));
bodyChildren.push(P("Lastrivon had one action — dispatch posts stock OUT — with no delivered state, no cancel, no driver or e-way fields, no invoice linkage, and no coverage guard: a challan could ship any quantity against any order or invoice without a word of protest. Stock could never go negative (the ledger guard catches it), but the document flow stopped making sense after the goods left the building.", { just: true }));
bodyChildren.push(H2("2.3 What was implemented"));
bodyChildren.push(...bullets([
  "Lifecycle DRAFT → DISPATCHED (stock OUT, conditional-claim against double dispatch) → DELIVERED (deliveredAt stamp); CANCEL from DRAFT or DISPATCHED — a cancelled dispatched challan restores every line to stock and gives the sales order its quantities back.",
  "Two coverage guards, both server-side: a sales-order guard at dispatch time (shipping qty ≤ ordered − dispatched per line) and a full port of UTech's invoice coverage check at create time, including the same explanatory error text.",
  "Schema and UI: driverName, driverPhone, ewayBillNo, deliveredAt, invoiceId — all on the form, detail page and the lifecycle banner.",
  "Verified by test: create → dispatch → deliver OK; double-deliver refused; over-qty against an order refused at dispatch; over-qty against an invoice refused at create; cancel restored the pre-dispatch balance exactly.",
]));

/* ── 3. accounts ── */
bodyChildren.push(H1("3. Accounts — Deep Audit"));
bodyChildren.push(H2("3.1 What UTech had, and what it lacked"));
bodyChildren.push(P("UTech's accounting layer is real but thin: invoices with per-invoice payment rows and derived statuses, a PartyLedger of debit/credit rows (written by the expense module for party-linked expenses, kept in sync on update and delete — a genuinely good discipline), an expense register with category summary, and Tally/XLSX exports. It has no payment allocation across invoices, no trial balance, no P&L, no aging report, and expenses never touch a general ledger.", { just: true }));
bodyChildren.push(H2("3.2 What ERPNext adds"));
bodyChildren.push(...bullets([
  "Payment Entry: one receipt or payment allocated across many invoices with per-invoice allocated amounts, outstanding validation, and unallocated balance.",
  "GL Entry discipline: every posting is a balanced journal; invoices, payments and expenses all land in the ledger; reports build on posted entries.",
  "Financial statements in-app: trial balance, P&L, balance sheet, accounts-receivable aging.",
]));
bodyChildren.push(H2("3.3 What was implemented in Lastrivon"));
bodyChildren.push(...bullets([
  "PaymentAllocation model + Payment Entry form (/payments/new): pick a customer, see every outstanding invoice with paid/outstanding columns, allocate with a Full button, live total, over-allocation blocked in the UI and again at the API (allocation exceeding outstanding is refused). Each allocation writes its own InvoicePayment row and independently re-drives its invoice's status — a 60/40 split receipt is seeded as the demo.",
  "Expense module (UTech fields exactly: category whitelist, party link, tax, mode, reference) — plus the GL discipline UTech lacked: every expense posts a balanced journal (Dr category account, Cr cash/bank by mode) with category→account mapping (Material 5100, Travel 5500, Salary 5200, Utility 5400, Office 5600, Tax 5900, Other 5700; new chart accounts seeded, including Cash in Hand 1005).",
  "Trial Balance (/reports/trial-balance): every account's posted Dr/Cr movement and closing, with a Balanced indicator that must read Balanced (Dr = Cr) — the ERPNext invariant on UTech's exported sheets.",
  "P&L statement (/reports/pnl): income vs expense accounts over posted journals with a net profit/loss banner.",
  "Party Ledger (/reports/party-ledger): per-customer statement (invoices debit, receipts credit, returns credit) with a running balance, outstanding, five-bucket aging (not-due/1-30/31-60/61-90/90+) and an over-credit-limit warning on the header.",
]));
bodyChildren.push(P("A defect found and fixed during implementation: the document-number sequence keys used by the seeding scripts did not match the application's key format (EXP vs EXP-26), which made any new expense or journal collide on its unique number. All sequence rows are now synchronized to the maximum existing number per prefix — and journal creation was verified to work again.", { just: true }));

/* ── 4. scheduling ── */
bodyChildren.push(H1("4. Scheduling — Deep Audit"));
bodyChildren.push(H2("4.1 Sources"));
bodyChildren.push(P("UTech has the data for scheduling but no surface: a Shift master (06-14 / 14-22 / 22-06), batches with a PLANNED → IN_PROGRESS → COMPLETED lifecycle guarded by conditional claims, startTime/endTime, a machine master, and start/complete/cancel endpoints with the same state checks. Its UI lists batches in a table — nothing places work on a calendar. ERPNext plans work orders on a production calendar with job-card time logs. Neither system in our set gives the plant a week view.", { just: true }));
bodyChildren.push(H2("4.2 Implemented: the Scheduling board"));
bodyChildren.push(...bullets([
  "(/scheduling) A 14-day board: every open jobcard with a start date renders as a bar spanning its start/end dates (rose when overdue, indigo when in progress, slate when planned), positioned on a day grid with today highlighted.",
  "Machine load: planned quantity per machine as proportional bars, plus the count of batches.",
  "Today's batches (highlighted) and the upcoming queue, each linking to its batch and jobcard.",
  "Awaiting-schedule list for jobcards with no start date, and an overdue counter in the stats row.",
]));

/* ── 5. workflow ── */
bodyChildren.push(H1("5. Workflow — Deep Audit"));
bodyChildren.push(H2("5.1 Sources"));
bodyChildren.push(P("ERPNext's Workflow is a configurable state machine per doctype: states, transitions allowed per role, conditions, and a Workflow Action inbox listing everything awaiting the current user. UTech hard-codes its gates instead — purchase orders require ADMIN/MANAGER approval, returns approve/reject, leaves approve/reject, jobcard completion requires recorded production, closed drawing assignments and released reservations. Both models agree on the part that matters: status transitions are guarded server-side and each gate has an owner.", { just: true }));
bodyChildren.push(H2("5.2 Implemented: the approvals inbox"));
bodyChildren.push(...bullets([
  "(/approvals) One queue for every gate in the app: purchase orders awaiting approval, leave requests pending, and quality checks awaiting a result — each with Approve/Reject (or Pass/Fail) actions wired to the existing guarded endpoints, and a count per section.",
  "The inbox is the ADMIN/MANAGER workspace; other roles are redirected (server-side, not just hidden).",
  "Guards summary now enforced across the app: PO submit→approve/reject (manager-only), leave approve/reject (manager-only), QC result, journal post (balanced), GRN accept (stock IN + journal), jobcard complete (production recorded AND zero open drawing assignments), dispatch transitions, assignment lifecycle, payment allocation bounds.",
]));

/* ── 6. RBAC ── */
bodyChildren.push(H1("6. Users, Roles & Permissions — Kisko Kitna Dikhta Hai"));
bodyChildren.push(H2("6.1 UTech's model (from prisma/seed.js)"));
bodyChildren.push(P("UTech is fully dynamic: a Permission table of dot-keys (module.action), RolePermission grants, SUPERADMIN bypass, and hierarchy levels 0-6 (Super Admin, Admin, Plant Head, Project Engineer, Department Head, Supervisor/Team Leader, Operator) with requiresDepartment and scopeToDepartment flags. Two literal role-name checks remain (operator row-scope, project-engineer chain access) — everything else is data-driven.", { just: true }));
bodyChildren.push(H2("6.2 The distilled matrix implemented in Lastrivon"));
bodyChildren.push(P("Lastrivon keeps a static, auditable matrix (src/lib/permissions.ts) — one place that drives the sidebar, every list read and every create write at the API, plus the visible matrix screen on Settings. Row-level rules are layered on top: an OPERATOR only ever reaches jobcards they operate or hold drawing assignments for (jobcard list scoped server-side, detail 404 otherwise); a PROJECT_ENGINEER sees what they engineer, operate or are assigned. The table below is the live configuration.", { just: true }));
bodyChildren.push(table(["Module", "ADMIN", "MANAGER", "STAFF", "PROJ ENGR", "DEPT HEAD", "OPERATOR"], [
  ["Parties / Items", "W", "W", "W", "R", "R", "R items / — parties"],
  ["Quotations / Sales orders / Invoices / Dispatch / Returns", "W", "W", "W", "W quotes · R orders·inv·disp", "—", "—"],
  ["Purchase orders / GRN / Purchase returns", "W", "W", "W", "R", "—", "—"],
  ["Stock / Stock entries / Warehouses", "W", "W", "R", "R stock", "—", "—"],
  ["Accounts / Journals / Payments / Expenses / Reports", "W", "W", "R", "—", "—", "—"],
  ["BOMs / Jobcards / Production / Quality / Jobwork", "W", "W", "W", "W (bom/jc/prod/qual)", "W (jc/prod/qual)", "R · quality W"],
  ["Scheduling", "R", "R", "R", "R", "R", "R"],
  ["Approvals inbox", "W", "W", "—", "—", "—", "—"],
  ["Employees / Departments / Leaves / Leads", "W", "W", "R emp / W leaves", "—", "R emp/dept", "—"],
  ["Users / Settings", "W / W", "R / R", "—", "R users", "R users/dept", "—"],
  ["My Work / My Projects / Department dashboards", "R all", "R all", "R work", "R all three", "R dept", "R work"],
], [24, 11, 11, 11, 15, 13, 15]));
bodyChildren.push(GAP());
bodyChildren.push(P("W = read+write, R = read-only, — = hidden from the sidebar and refused at the API with 403. Verified by test: an operator's invoice list/create requests are refused; item reads succeed (UTech grants operators item.read); a staff user cannot create users; the operator's jobcard list returns only their one assigned card.", { just: true }));
bodyChildren.push(P("Where UTech's roles map into Lastrivon: SUPERADMIN+Admin → ADMIN; Plant Head (read-everything oversight) → covered by MANAGER read grants; Project Engineer → PROJECT_ENGINEER; Department Head / Supervisor / Team Leader → DEPARTMENT_HEAD; Operator → OPERATOR. UTech's VENDOR portal role and VendorWorkOrder chain were scoped out of this pass deliberately — they are on the roadmap.", { just: true }));

/* ── 7. implementation summary ── */
bodyChildren.push(H1("7. Implementation Map & How to Verify"));
bodyChildren.push(table(["Feature", "Where", "Try it as"], [
  ["Six-role permission matrix", "lib/permissions.ts · Settings → Permission matrix", "Admin: Settings; operator login sees 6 sidebar items only"],
  ["API read/write gating + row scoping", "api/[...path]/route.ts guard", "Operator: GET /api/invoices → 403"],
  ["Dispatch lifecycle + guards", "dispatch pages + /api/dispatch/:id/…", "Create vs an invoice with excess qty → refused"],
  ["Payment Entry allocations", "/payments/new", "Allocate 60/40 across two invoices of one party"],
  ["Expenses with GL posting", "/expenses", "Create an expense → find its balanced journal"],
  ["Trial balance / P&L", "/reports/trial-balance · /reports/pnl", "Balanced banner + net profit figure"],
  ["Party ledger + aging", "/reports/party-ledger", "Pick a party with an overdue invoice"],
  ["Scheduling board", "/scheduling", "Jobcard bars on the 14-day grid, machine load"],
  ["Approvals inbox", "/approvals", "Pending PO/leave/QC with one-click actions"],
  ["Users & roles screen", "/users", "Role list per user; create as admin"],
], [30, 34, 36]));
bodyChildren.push(GAP());
bodyChildren.push(H2("7.1 Demo credentials"));
bodyChildren.push(table(["Role", "Login", "Password env var"], [
  ["Admin", "admin@shreeforge.example.com", "SEED_ADMIN_PASSWORD (local seed only)"],
  ["Manager", "manager@shreeforge.example.com", "SEED_MANAGER_PASSWORD (local seed only)"],
  ["Staff", "staff@shreeforge.example.com", "SEED_STAFF_PASSWORD (local seed only)"],
  ["Project Engineer", "pe.rahul@shreeforge.example.com", "SEED_ENGINEER_PASSWORD (local seed only)"],
  ["Department Head (Machining)", "dh.suresh@shreeforge.example.com", "SEED_DEPT_PASSWORD (local seed only)"],
  ["Operator", "op.ganesh@shreeforge.example.com", "SEED_OPERATOR_PASSWORD (local seed only)"],
], [34, 40, 26]));
bodyChildren.push(GAP());

/* ── 8. remaining ── */
bodyChildren.push(H1("8. Remaining Gaps (Honest Ledger)"));
bodyChildren.push(...bullets([
  "Vendor portal + VendorWorkOrder chain (UTech's external-development flow) — not ported.",
  "E-way bill Part-A JSON export — fields and number are captured; the NIC payload generator is not ported.",
  "Expense edit/delete with GL reversal, and a balance sheet — trial balance and P&L are in, BS is not.",
  "Shift master UI (three shifts exist as data conventions on batches); no time-log per operation yet.",
  "Configurable workflow states à la ERPNext (states/roles in data) — Lastrivon's gates remain code-defined; the inbox centralizes them.",
  "Notifications (in-app or email) — the audit trail covers history, not alerts.",
  "UTech's process master (60+ stage processes) and customer-material reservations — already scoped in the first audit, still future work.",
]));
bodyChildren.push(P("Conclusion: the dispatch flow now carries UTech's full discipline, the accounts suite covers the four things UTech never had, scheduling and approvals give the plant a plan and a queue, and visibility is a single auditable matrix instead of folklore.", { just: true }));

/* ─────────── assemble ─────────── */

const pageFooter = new Footer({ children: [new Paragraph({ alignment: AlignmentType.CENTER,
  children: [new TextRun({ children: [PageNumber.CURRENT], size: 18, color: "888888", font: FONT })] })] });

const doc = new Document({
  styles: { default: { document: { run: { font: FONT, size: 22 } } } },
  features: { updateFields: true },
  sections: [
    { properties: {}, children: coverChildren },
    {
      properties: {},
      headers: { default: new Header({ children: [new Paragraph({ alignment: AlignmentType.RIGHT,
        children: [new TextRun({ text: "Lastrivon ERP — Module Deep Audit", size: 16, color: "999999", font: FONT })] })] }) },
      footers: { default: pageFooter },
      children: tocChildren,
    },
    {
      properties: { page: { pageNumbers: { start: 1, formatType: NumberFormat.DECIMAL } } },
      headers: { default: new Header({ children: [new Paragraph({ alignment: AlignmentType.RIGHT,
        children: [new TextRun({ text: "Module Deep Audit — Dispatch · Accounts · Scheduling · Workflow · RBAC", size: 16, color: "999999", font: FONT })] })] }) },
      footers: { default: pageFooter },
      children: bodyChildren,
    },
  ],
});

Packer.toBuffer(doc).then((buf) => {
  fs.writeFileSync(path.join(REPO_ROOT, "download/Lastrivon_ERP_Module_Deep_Audit.docx"), buf);
  console.log("docx written", buf.length, "bytes");
});
