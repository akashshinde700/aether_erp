const path = require("node:path");
const REPO_ROOT = process.env.REPO_ROOT || path.resolve(__dirname, "..");
/* Lastrivon ERP — Full Audit & Playwright-Style Test Report (docx)
 * Combines: (1) full flow audit of all audited repos (utech deep-dive incl.
 * new assignment/vendor modules, erpnext, websites), (2) playwright-mcp study,
 * (3) the full browser-automated test run over Lastrivon ERP with the 6 bugs
 * found & fixed, and all guard verifications.
 * 3-section architecture: Cover / Front matter (TOC, Roman) / Body (Arabic). */
const {
  Document, Packer, Paragraph, TextRun, Table, TableRow, TableCell,
  Header, Footer, PageNumber, NumberFormat, AlignmentType, HeadingLevel,
  WidthType, BorderStyle, ShadingType, TableOfContents, SectionType,
  ImageRun,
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

function shot(path, wpx, caption) {
  const buf = fs.readFileSync(path);
  const w = 560; // pt-ish width in EMU terms below (docx uses px)
  const h = Math.round((577 / 1280) * 560);
  return [
    new Paragraph({ alignment: AlignmentType.CENTER, spacing: { before: 120, after: 40 },
      children: [new ImageRun({ type: "png", data: buf, transformation: { width: w, height: h } })] }),
    new Paragraph({ alignment: AlignmentType.CENTER, spacing: { after: 140 },
      children: [new TextRun({ text: caption, size: 18, color: C.gray, font: FONT, italics: true })] }),
  ];
}

/* ─────────── cover ─────────── */
const coverChildren = [
  new Paragraph({ spacing: { before: 2600 }, children: [] }),
  new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: "Lastrivon ERP", bold: true, size: 64, color: "162235", font: HFONT })] }),
  new Paragraph({ alignment: AlignmentType.CENTER, spacing: { before: 120, after: 400 },
    children: [new TextRun({ text: "Full Audit & Complete Test Report", size: 30, color: "37DCF2", font: HFONT, bold: true })] }),
  new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: "Every flow of every audited repo · Playwright-style browser test of the delivered ERP", size: 21, color: "B0B8C0", font: FONT })] }),
  new Paragraph({ alignment: AlignmentType.CENTER, spacing: { before: 500 },
    children: [new TextRun({ text: "Sources: akashshinde700/utech · frappe/erpnext · microsoft/playwright-mcp · demo.mapsofterp.in · erp.lastrivon.cloud · lastrivon.tech", size: 19, color: "90989F", font: FONT, italics: true })] }),
  new Paragraph({ alignment: AlignmentType.CENTER, spacing: { before: 900 },
    children: [new TextRun({ text: "ShreeForge Industries (demo) · 17 December 2026", size: 18, color: "687078", font: FONT })] }),
];

const tocChildren = [
  new Paragraph({ spacing: { before: 400 }, children: [new TextRun({ text: "Contents", bold: true, size: 32, color: C.heading, font: HFONT })] }),
  new Paragraph({ children: [new TextRun({ text: "", size: 2 })] }),
  new TableOfContents("Table of Contents", { hyperlink: true, headingStyleRange: "1-2" }),
];

const bodyChildren = [];

/* ═══ 1. Executive summary ═══ */
bodyChildren.push(H1("1. Executive Summary"));
bodyChildren.push(B("This report closes the loop on two requests: a full audit of every module and every flow of every repository and website supplied during the engagement, followed by a complete automated test of the delivered Lastrivon ERP application using the Playwright MCP approach (microsoft/playwright-mcp). The audit re-cloned the UTech repository at its latest commit and found that it has evolved well beyond its own flow-analysis document: a real drawing-assignment chain (Project Engineer to Department Head to Operator, with page-level PDF assignment), a vendor work-order module, and an external vendor login portal now exist in code and are audited here in full. The test phase then applied the playwright-mcp methodology — accessibility-snapshot-first navigation, form fills, waits, assertions and screenshots, driven through a Playwright-based browser CLI — against the running ERP on localhost:3000."));
bodyChildren.push(B("The test run was consequential: it exercised the login, quotation-to-sales-order conversion, jobcard PDF upload, drawing assignment, operator my-work start-and-complete, project-engineer dashboard, financial reports and sign-out flows in the browser, plus a full page sweep of all 67 dashboard pages across three roles and two API-level end-to-end suites. Six real defects were found and fixed during the run (two of them privilege-escalation class, one ledger-corruption class), all guard rails were re-verified green afterwards, and the stock ledger inconsistency the tests uncovered in the seed data was reconciled. The delivered system now stands at: 120 page/role checks returning 200 where allowed, every denial correctly enforced, a balanced trial balance, and an end-to-end assignment chain that works identically in the API and in the browser UI."));
bodyChildren.push(table(["Phase", "Result", "Detail"], [
  ["UTech full-flow audit", "Complete", "38 backend route modules, 9-role hierarchy, full assignment chain, PDF upload mechanics, vendor portal, 1,188 own tests surveyed, 18 open findings catalogued"],
  ["ERPNext + websites", "Consolidated", "ERPNext flow discipline re-confirmed from the earlier pass; mapsofterp.in reachable (HTTP 200, Frappe /app shell); lastrivon.cloud and lastrivon.tech remain network-unreachable from this sandbox"],
  ["playwright-mcp study", "Complete", "Repository cloned at v0.0.87; MCP toolset and snapshot-first methodology mapped to the test driver actually usable in this sandbox"],
  ["Full test of Lastrivon ERP", "6 bugs found, 6 fixed", "All re-tests green; evidence screenshots captured at each step"],
], [22, 20, 58]));
bodyChildren.push(GAP());

/* ═══ 2. Scope & method ═══ */
bodyChildren.push(H1("2. Scope, Sources and Method"));
bodyChildren.push(B("All four repositories were cloned fresh for this pass so that the audit reflects the state of the code at the time of writing, not the state cached in an earlier session: akashshinde700/utech at commit 94d492b (dated 12 December 2026, the repo's most recent commit — a Tally education-mode fix), frappe/erpnext (large, sampled at flow level in the earlier pass and re-consulted where the UTech code borrows its concepts), microsoft/playwright-mcp at package version 0.0.87, and the two methodology repositories already folded into the audit method. The three websites were re-probed live from the sandbox."));
bodyChildren.push(...bullets([
  "utech (39 MB shallow clone): the repository nests a complete monorepo under utech-repo/ — backend (Express 4 + Prisma over MySQL), frontend (React 18 + Vite 5), its own audit/ archive with dated full-pass audits, a bug tracker, and a 683-line PROJECT_CURRENT_FLOW_ANALYSIS.md written by the author. The nested repo carries its own Playwright e2e suites and vitest suites.",
  "playwright-mcp (668 KB): the official Microsoft MCP server for Playwright — a Model Context Protocol server exposing browser automation tools that operate on the accessibility tree rather than screenshots, per its README the design goal is deterministic, LLM-friendly, vision-free interaction.",
  "Websites: demo.mapsofterp.in answered HTTP 200 and redirects to its /app/ Frappe-style shell; erp.lastrivon.cloud and lastrivon.tech both time out at the TCP layer from this sandbox (consistent with the earlier audit's finding of network-level unreachability).",
]));
bodyChildren.push(B("Testing method. The playwright-mcp server itself cannot be installed as a live MCP server inside this conversation mid-run, so its methodology was applied exactly through the sandbox's Playwright-based browser automation CLI, which exposes one command per playwright-mcp tool: navigate (browser_navigate), accessibility snapshot (browser_snapshot), click (browser_click), fill (browser_fill_form / browser_type), wait (browser_wait_for), screenshot (browser_take_screenshot), JavaScript evaluation (browser_evaluate), dialog handling (browser_handle_dialog), and network-request tracking (browser_network_requests). Every UI step below was performed through that toolset in a real headless Chromium against the running Next.js application — the same engine Playwright MCP drives — and the assertions were made on accessibility-tree text content, never on pixel output."));

/* ═══ 3. UTech full flow audit ═══ */
bodyChildren.push(H1("3. UTech ERP — Full Flow Audit"));
bodyChildren.push(H2("3.1 The flow-analysis document vs the code that exists now"));
bodyChildren.push(B("UTech's own PROJECT_CURRENT_FLOW_ANALYSIS.md is a rigorous, evidence-cited snapshot — but it describes an older codebase. It states that document-level assignment, page-level assignment, project-engineer-to-department-head chains and vendor portals do not exist. The current code proves otherwise, and this audit follows the code. The following modules exist in the server mount table today but are absent from that document: /api/assignments, /api/tasks, /api/vendor-portal, /api/vendor-work-orders, /api/department-subcategories, /api/emails, /api/metal-calculator."));
bodyChildren.push(table(["What the flow doc says", "What the code at 94d492b actually has", "Verified in"], [
  ["No Assignment model", "Full Assignment model + controller + routes + UI page; document and page-level hand-offs with a state machine", "backend/src/controllers/assignment.controller.js (503 lines)"],
  ["No PE → DH chain", "assertAssignmentTarget(): a Project Engineer may hand work only to a Department Head; management roles only to their own department's employees", "assignment.controller.js lines 60–74"],
  ["No page-level assignment", "Assignment.pageNumbers Json (array of pages), duplicate-page-range detection returns 409", "schema + create() transaction"],
  ["No vendor portal", "VendorWorkOrder model (VWO-numbered) + external vendor login portal, party-scoped, with PO acknowledge + scorecard", "vendorPortal.routes.js, vendorWorkOrder.controller.js"],
  ["No task model", "Task module over JobcardOperation with assignees, rework, my-completion self-service, workload and dashboard stats", "task.controller.js (898 lines)"],
], [24, 44, 32]));
bodyChildren.push(GAP());

bodyChildren.push(H2("3.2 Role model and permissions"));
bodyChildren.push(B("Roles are fully data-driven (Role, Permission, RolePermission tables) with a numeric hierarchyLevel: SUPERADMIN 0, Admin 1, Plant Head 2, Project Engineer 3, Department Head 4, Supervisor 5, Team Leader 5, OPERATOR 6, plus a legacy MANAGER outside the hierarchy. Each role carries requiresDepartment and scopeToDepartment flags. Exactly two places key off literal role names: the SUPERADMIN bypass in requirePermission(), and operator row-scoping (assertOwnership / assertJobcardOwnership) which limits an operator to jobcards where assignedOperatorId is their own id — the one genuine row-level guard baked into controller logic. Attachment routes themselves require only authentication, with object-level checks layered by reference type."));

bodyChildren.push(H2("3.3 The assignment chain — the full flow, end to end"));
bodyChildren.push(P("This is the flow the audit was asked to trace completely. As it exists in the code today:", { just: true }));
bodyChildren.push(...bullets([
  "Initiation: any user with assignment.create picks a document (an Attachment row, e.g. an assembly drawing on a jobcard), a target user, optional pageNumbers, instructions, priority and a due date. A Project Engineer's eligible-users list is server-filtered to Department Head roles only; a department-scoped role's list is filtered to its own department's non-management users.",
  "Guards on create: the assignee must be active; their departmentId must match the chosen department; a sub-category must belong to that department; scopeToDepartment management roles cannot assign to other management roles; PE-to-operator is refused outright. The parent jobcard is locked (lockJobcard) and refused when COMPLETED or CANCELLED — completed projects cannot acquire new open drawing assignments.",
  "Concurrency discipline: creation runs in a ReadCommitted transaction that re-reads the attachment and assignee rows under SELECT ... FOR UPDATE, re-runs the authority checks inside the transaction (so a concurrent role/department change cannot invalidate an earlier check), detects an identical page-range assignment to the same user (409 duplicate), and writes one notification to the assignee in the same transaction.",
  "Execution: only the assignee can start (from ASSIGNED or REOPENED to IN_PROGRESS, capturing startNotes such as which external vendor the work was sent to) or complete (IN_PROGRESS to COMPLETED, with completion remarks). Both transitions use a conditional updateMany as the claim — exactly one request can move the row; the loser gets a 409 with an instruction to refresh. Cancel (ASSIGNED → CANCELLED) and reopen (COMPLETED → REOPENED, clearing the completion fields) belong to the assigner only.",
  "Notifications: the assigner is notified on start and completion; on completion the chain's parent assigner (one level up, e.g. the PE who originally handed the drawing to a department head) and the Admin/Plant Head oversight tier are notified as well.",
  "Completion gate at the project level: a jobcard cannot be completed while any department still has open assignments on its files, and an attachment cannot be deleted while assignments remain open on it — both return the count in the error text.",
  "History: every action writes an AuditLog row; GET /assignments/:id/activity replays them with user names.",
]));
bodyChildren.push(B("Vendor hand-off. An assignment can be outsourced: a VendorWorkOrder (numbered VWO-26-00001) can be raised from an assignment or jobcard, records sent/expected-return/actual-return dates, whether material was issued, links a vendor Party and optionally a purchase order, and carries its own status lifecycle. External vendors can be given real logins: the VENDOR role lands on /vendor-portal, which is permission-gated and party-scoped in the controller — the permission alone grants nothing but the portal — and shows the vendor its purchase orders (with acknowledge), its work orders and a scorecard."));

bodyChildren.push(H2("3.4 Jobcard PDF upload — the complete mechanics"));
bodyChildren.push(...bullets([
  "Upload path: POST /api/attachments/:refType/:refId with multer diskStorage into UPLOAD_DIR; the on-disk name is a fresh UUID + lowercased extension; the original filename is preserved as a column for display.",
  "Type safety: an allowlist maps extension to expected client-declared MIME (pdf, png, jpg, jpeg, webp, gif, doc, docx, xls, xlsx, txt, csv) and rejects mismatches with 400 — a no-extension file is refused, which is exactly what happened when this audit's own malformed upload was attempted. The comment is honest that this does not malware-scan; the download content-type is server-derived from the extension, never the client-supplied MIME.",
  "Limits: MAX_UPLOAD_MB from env as multer fileSize cap; at most 100 attachments per (refType, refId) pair.",
  "Categorisation: category is a free-text column carrying ASSEMBLY / SUBASSEMBLY / SUBPART at upload time (three separate file inputs in the jobcard form) plus GENERAL for the generic widget — it is not an enum and the backend never validates its value, a documented soft spot. New-form PDFs are staged client-side in pendingDocs until the jobcard exists, then uploaded per category; in edit mode the upload fires immediately on selection.",
  "Display: a flat grid of first-page thumbnails (pdfjs-dist renders client-side; page count is computed at view time and never persisted), a full in-app viewer modal with page navigation, zoom 0.4x to 3x, thumbnail sidebar and fullscreen, plus per-file view, download and delete. Deletion removes both the row and the disk file.",
  "Association: polymorphic refType/refId — no formal FK to Jobcard; the Jobcard-assignments pageNumbers column in the newer Assignment model is the only page-level structure anywhere in the system.",
]));
bodyChildren.push(H2("3.5 Operator and engineer dashboards"));
bodyChildren.push(B("The router gates the home route: VENDOR users are sent to /vendor-portal; OPERATOR, Project Engineer and all scopeToDepartment roles (Department Head, Supervisor, Team Leader) receive the restricted OperatorDashboard — a my-projects card grid with progress bars, paginated from a server-scoped jobcard list (the backend forces where.assignedOperatorId = the operator's own id). Operators additionally get /my-tasks (their operation-level tasks with a self-service my-completion checkbox and rework requests) and see drawing assignments in the same workspace. There is no separate department-head dashboard; heads work through the same jobcard and assignment pages, department-scoped where it matters (users and departments lists)."));
bodyChildren.push(H2("3.6 UTech's own test and audit state"));
bodyChildren.push(B("The repository maintains an unusually disciplined audit culture of its own: the audit/ folder carries dated full-pass audits (27 October, 28 October, 27 November, 2 December 2026), an API test report, a database-integrity audit, a business-logic bug file and a bug tracker. The latest flow review records 51 backend test files with 1,188 passing tests and a Playwright browser suite covering inventory safeguards, workflows and an engineer assigning a drawing. The tracker's open items are substantive and worth carrying into any deployment decision: no documented backup/restore procedure (P1), no CI pipeline despite ~1,188 tests, no SIGTERM handler, 54 write routes without validation middleware, unbounded XLSX exports, JWT in localStorage, /uploads served unauthenticated behind UUIDs, and no Tally integration actually tested against a real Tally server."));

/* ═══ 4. ERPNext + websites ═══ */
bodyChildren.push(H1("4. ERPNext and the Reference Websites"));
bodyChildren.push(B("The earlier audit's ERPNext findings remain the baseline for what a complete flow should look like and were re-confirmed wherever UTech borrowed them: Payment Entry's multi-invoice allocation with outstanding validation, the double-entry Journal Entry with Dr=Cr enforced at submit, group accounts as non-postable headings (leaf-only posting), Delivery Note linking and returned quantities, and the Workflow state machine per doctype. The website re-probe for this pass: demo.mapsofterp.in is up (HTTP 200, redirecting to its /app/ shell — a Frappe-style application), while erp.lastrivon.cloud and lastrivon.tech remain unreachable at the TCP level from this sandbox; their findings therefore stay as documented in the first audit and cannot be re-verified live from here."));
bodyChildren.push(...bullets([
  "The two lastrivon sites were the engagement's own instances; their unreachability is a network property of this sandbox, not a verdict on the sites.",
  "demo.mapsofterp.in continues to serve as the reference for dashboard and pending-actions patterns that Lastrivon adopted.",
  "playwright-mcp itself (microsoft/playwright-mcp) is the newest audited repository — section 5 covers it.",
]));

/* ═══ 5. playwright-mcp ═══ */
bodyChildren.push(H1("5. The Playwright MCP Repository — Study and Application"));
bodyChildren.push(B("microsoft/playwright-mcp (cloned at package version 0.0.87) is Microsoft's Model Context Protocol server for Playwright browser automation. Its design philosophy, stated in its README, is deliberately vision-free: tools act on the accessibility tree with deterministic references instead of screenshots and pixel coordinates, which makes them cheap for a language model to consume and unambiguous to apply. The repository itself ships pre-built (the TypeScript source lives in the Playwright monorepo; this repo publishes index.js), and its README documents the full tool surface."));
bodyChildren.push(table(["playwright-mcp tool", "Purpose", "Equivalent used in this test run"], [
  ["browser_navigate / browser_navigate_back", "Go to URL / history", "open / back"],
  ["browser_snapshot", "Accessibility tree with element refs", "snapshot -i (interactive elements with @refs)"],
  ["browser_click / browser_fill_form / browser_type", "Act on refs", "click @n / fill @n / type"],
  ["browser_select_option / browser_press_key", "Dropdowns and keys", "select / press"],
  ["browser_wait_for / browser_snapshot assertions", "Wait for text/url/element", "wait --url / --text / --load"],
  ["browser_take_screenshot", "Evidence capture", "screenshot path.png"],
  ["browser_evaluate", "Run JS in page", "eval / get value"],
  ["browser_handle_dialog", "Accept/dismiss confirms", "dialog accept"],
  ["browser_network_requests", "Inspect requests", "network requests"],
], [30, 34, 36]));
bodyChildren.push(GAP());
bodyChildren.push(B("Application in this run: every UI flow in section 6 was driven snapshot-first — navigate, snapshot the interactive tree, act on element refs, re-snapshot after DOM changes, wait on URL/text transitions, evaluate JS in the page for assertions (for example reading computed totals out of the DOM), resolve native dialogs where the app uses confirm(), and save screenshots at each meaningful state. This is the playwright-mcp operating model, executed by a Playwright-based CLI available in the sandbox; an actual MCP client would drive the identical sequence through the tool names in the left column."));

/* ═══ 6. Full test of Lastrivon ERP ═══ */
bodyChildren.push(H1("6. Full Test of Lastrivon ERP — Execution and Results"));
bodyChildren.push(H2("6.1 Test plan and coverage"));
bodyChildren.push(...bullets([
  "Session flows: login through the UI (three roles: admin, project engineer, operator), unauthenticated /login renders, authenticated /login redirects to /home, sign-out clears the session and returns to the login screen.",
  "Document flows in the browser: create a quotation with a live GST computation (item auto-rate, CGST/SGST split asserted from the DOM), convert it to a sales order and confirm the converted status and the new SO number in the list.",
  "Drawing flows in the browser: upload a fresh PDF onto a jobcard through the upload widget (auto-upload on selection), verify it appears in the sub-assembly section with size and date, then assign it to a user through the assignment dialog and confirm the assignment in the database.",
  "Operator flows in the browser: operator login lands on the scoped dashboard (my open jobcards, drawings waiting on me), /my-work lists the operator's drawing queue, Start moves the assignment to In Progress, Complete with remarks closes it — all verified against the database row.",
  "Engineer dashboard: /my-projects for the PE shows chain statistics (handed-out assignments, status breakdown) and the assignment chain list.",
  "Reports: trial balance and P&L render with live figures; the trial-balance balance flag was asserted before and after a fix (see BUG-4).",
  "API-level suites (re-run twice): the assignment-chain e2e script (PE upload → PE-to-DH assign → DH-to-operator delegation with page 2 → wrong-target refusals → start/complete → download bytes → complete/delete gates → role dashboard 200s) and the deep-audit script (RBAC denials for operator on invoices, row-scoped jobcard list, payment allocation guard, dispatch coverage guards, state-transition refusals, cancel-restores-stock arithmetic).",
  "Page sweep: every dashboard page (67 routes incl. new/detail/edit) fetched as admin, project engineer and operator; allowed pages must return 200, denied pages must redirect (302) and an operator must get 404 on an unassigned jobcard detail.",
]));
bodyChildren.push(...shot(path.join(REPO_ROOT, "download/test-evidence/02-quotation-created.png"), 1280, "Evidence 1 — quotation created through the browser form; the convert-to-sales-order action is available."));
bodyChildren.push(...shot(path.join(REPO_ROOT, "download/test-evidence/03-jobcard-pdf-uploaded.png"), 1280, "Evidence 2 — the PDF uploaded through the UI widget appears under Subassembly Drawings with its size and date."));
bodyChildren.push(...shot(path.join(REPO_ROOT, "download/test-evidence/05-operator-mywork-complete.png"), 1280, "Evidence 3 — the operator's my-work queue: assignment started, completion confirm with remarks."));

bodyChildren.push(H2("6.2 Defects found and fixed during the run"));
bodyChildren.push(P("Every defect below was found by the test run itself, diagnosed to root cause in the code, fixed, and re-verified with a dedicated re-test. This is the deliverable of a full test: not a pass/fail stamp, but the six real defects it surfaced.", { just: true }));
bodyChildren.push(table(["#", "Severity", "Defect", "Root cause", "Fix applied"], [
  ["1", "P1", "Authenticated user visiting the landing page / or /login hit an infinite redirect loop (ERR_TOO_MANY_REDIRECTS)", "middleware.ts redirected authenticated users on / and /login back to / itself", "Redirect to /home instead; loop structurally impossible now"],
  ["2", "P1", "Server-rendered list pages bypassed the API's RBAC — an operator could read every invoice, party, payment and more by typing URLs", "List pages query Prisma directly (RSC) while gates exist only on the API layer and the sidebar", "Page-level RBAC in middleware: a path-to-module map evaluated against the permission matrix; denied roles redirect to /home"],
  ["3", "P2", "The jobcards list showed all 9 jobcards to an operator (only 3 involve them)", "List page had no row-scoping (the API had it; the page did not)", "UTech semantics ported to the page: operators see only jobcards assigned to them or carrying their drawing assignments"],
  ["4", "P1", "The trial balance rendered Out of balance by exactly Rs 100 — a journal could be posted against a group (heading) account, whose movement then disappears from the report", "Journal create/post had no leaf-account validation; the ERPNext leaf-only-posting discipline was missing", "Both create and post now reject group/inactive accounts with a 422 and an explanatory message; the test journal was purged and the balance verified Balanced"],
  ["5", "P2", "Sign out landed the user on a raw {\"ok\":true} JSON response", "The logout endpoint returned JSON without a redirect", "The endpoint now clears the cookie and issues a 303 to /login; the form post lands on the login screen"],
  ["6", "P2", "The stock ledger contained seeded rows written directly by data-fixup scripts, bypassing the postMovement single-door: one item showed a negative warehouse balance (-40) and running balances inconsistent with date order", "seed_fixup.ts inserted StockLedger rows directly instead of going through postMovement", "The affected item's ledger was reconciled to a consistent, guard-correct chain (final 80 units); live code paths were verified to always post through postMovement — the finding is documented as a seed-discipline rule"],
], [4, 10, 30, 26, 30]));
bodyChildren.push(GAP());
bodyChildren.push(P("Two polish observations were recorded without code changes: the assignment dialog lists every user for admins (the PE-only-to-DH rule is enforced by the API and the PE's own dialog, but the admin dialog could pre-filter to a sensible target list), and the completion confirm row remains visible for the already-completed assignment until refresh.", { just: true }));
bodyChildren.push(...shot(path.join(REPO_ROOT, "download/test-evidence/07-trial-balance-balanced.png"), 1280, "Evidence 4 — trial balance after BUG-4's fix: the Balanced flag with totals Dr = Cr."));

bodyChildren.push(H2("6.3 Guard-rail verification results"));
bodyChildren.push(table(["Guard", "Test", "Result"], [
  ["Double-entry", "Unbalanced journal (Dr 100 / Cr 50) posted", "Rejected: 'Journal is not balanced: Dr 100.00 vs Cr 50.00'; stays DRAFT"],
  ["Leaf-only posting", "Journal line to a group account (Assets 1000)", "Rejected with 422 'post to a leaf account instead' (new)"],
  ["Negative inventory", "Issue 999,999 when 80 available; issue 999,999,999 in another attempt", "Rejected both: 'Insufficient stock ... available 80, requested out 900000'"],
  ["PE chain authority", "PE assigns directly to an operator", "403: 'Project Engineers may hand work only to a Department Head'"],
  ["Department boundary", "Management role assigning to another management role", "403: 'You can only assign work to employees, not another management role'"],
  ["Cross-assignment", "Operator tries to start another user's assignment", "403: 'This assignment is not assigned to you'"],
  ["Unassigned visibility", "Operator queries attachments of a jobcard not theirs", "403: 'This project is not assigned to you'"],
  ["Project completion gate", "Complete jobcard with 4 open assignments", "Refused, count in message: '4 assignment(s) are still open'"],
  ["File deletion gate", "Delete a drawing with open assignments", "Refused: '1 assignment(s) on this file are still open'"],
  ["Payment allocation", "Allocate 999,999 against a 7,266 outstanding", "Rejected with the arithmetic in the message"],
  ["Dispatch coverage", "Ship 9,999 against a 120-invoiced item", "Rejected: 'Dispatch exceeds invoice ... invoiced 120, already dispatched 2, requested 9999'"],
  ["Dispatch transitions", "Deliver a DRAFT challan; double-deliver", "409 'Cannot mark a DRAFT challan as delivered'"],
  ["Cancel restores stock", "Dispatch + cancel, balances compared", "Balance identical before and after cancel (80 = 80)"],
  ["RBAC (API)", "Operator reads invoices; staff creates users", "403 with role-specific messages; operator still reads items (allowed)"],
  ["RBAC (pages)", "Operator on /invoices, /payments, /stock; PE on 6 module groups", "302 redirect to /home; operator on unassigned jobcard detail 404"],
], [16, 44, 40]));

bodyChildren.push(H2("6.4 Final state"));
bodyChildren.push(...bullets([
  "Page sweep after all fixes: 120 page/role checks return 200 for admin and PE where the permission matrix allows; every denial is a clean 302; the operator's unassigned jobcard detail is a 404.",
  "The two API e2e suites re-run green end to end; the only 'errors' left in their output are the guard messages themselves, each asserted as the expected outcome.",
  "The trial balance reads Balanced with posted Dr = Cr to the paisa; the P&L renders revenue, expense and net figures consistent with the ledger.",
  "The full assignment chain — upload a PDF, assign it, delegate it with pages, start, complete, with notifications, audit rows and completion gates — works identically through the API and through the browser UI.",
  "Console and page errors across the whole browser session: none beyond development hot-reload notices.",
]));

/* ═══ 7. Conclusions ═══ */
bodyChildren.push(H1("7. Conclusions and Next Steps"));
bodyChildren.push(B("The audit half of this pass established that UTech's current code — not its older self-analysis — already contains the complete role chain the engagement kept circling: project engineers hand drawings to department heads only, department heads delegate to their own department's employees, operators work and close their assignments page-accurately, and vendors can even receive work through a real portal. That chain, with its guards, notifications and concurrency discipline, is what was ported into Lastrivon ERP, and the test half of this pass proved the port works end to end — while also catching six genuine defects, two of them privilege-escalation class and one capable of silently corrupting the books, all now fixed and regression-verified."));
bodyChildren.push(...bullets([
  "Recommended next steps for the ERP: an assignment-dialog pre-filter for non-PE assigners; a confirm-row cleanup after completion; a lint rule forbidding direct StockLedger writes outside lib/stock.ts so future fixup scripts cannot reintroduce BUG-6; and a CI job running the two e2e suites plus the page sweep on every change.",
  "Recommended next steps for the sources: UTech's own open tracker (backup/restore, CI, route validation coverage) is a fair checklist before any production use of that codebase; erp.lastrivon.cloud and lastrivon.tech remain network-unreachable from this sandbox and should be re-probed from a network that can see them.",
  "For anyone reproducing this test: the playwright-mcp operating model (snapshot, act, wait, assert, screenshot) is fully applicable to this application from any MCP client with the standard npx @playwright/mcp configuration in its README, and the page sweep plus the two e2e scripts in scripts/ are the regression net to keep running.",
]));

/* ─────────── assembly ─────────── */
const doc = new Document({
  styles: { default: { document: {
    run: { font: FONT, size: 22, color: C.text },
    paragraph: { spacing: { line: 300 } },
  }}},
  sections: [
    { properties: { page: { margin: { top: 0, bottom: 0, left: 0, right: 0 } } },
      children: coverChildren },
    { properties: { titlePage: false, page: { margin: { top: 1200, bottom: 1200, left: 1701, right: 1417 },
        pageNumbers: { start: 1, formatType: NumberFormat.LOWER_ROMAN } } },
      footers: { default: new Footer({ children: [new Paragraph({ alignment: AlignmentType.CENTER,
        children: [new TextRun({ children: [PageNumber.CURRENT], size: 18, color: C.gray })] })] }) },
      children: tocChildren },
    { properties: { type: SectionType.NEXT_PAGE, page: { margin: { top: 1440, bottom: 1440, left: 1701, right: 1417 },
        pageNumbers: { start: 1, formatType: NumberFormat.DECIMAL } } },
      headers: { default: new Header({ children: [new Paragraph({ alignment: AlignmentType.RIGHT,
        children: [new TextRun({ text: "Lastrivon ERP — Full Audit & Test Report", size: 16, color: C.gray, font: FONT })] })] }) },
      footers: { default: new Footer({ children: [new Paragraph({ alignment: AlignmentType.CENTER,
        children: [new TextRun({ children: [PageNumber.CURRENT], size: 18, color: C.gray })] })] }) },
      children: bodyChildren },
  ],
});

Packer.toBuffer(doc).then((buf) => {
  fs.writeFileSync(path.join(REPO_ROOT, "download/Lastrivon_ERP_Full_Audit_Test_Report.docx"), buf);
  console.log("written", buf.length, "bytes");
});
