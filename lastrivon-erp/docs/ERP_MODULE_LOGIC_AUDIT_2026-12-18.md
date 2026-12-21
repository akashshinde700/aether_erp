# Lastrivon ERP — module-wise logic audit

**Audit date:** 2026-12-18
**Branch:** `arena/e42a72c3-aether-erp`
**Baseline:** `f0b0090d0e8b396cde9a71277718a49f05a0301a`
**Mode:** review-only static code audit; no business-logic changes made in this pass.

> **Remediation status (updated 2026-12-21):** Findings below are point-in-time
> as of the audit date. The following have since been fixed and are pinned by
> regression tests in `lastrivon-erp/tests/`:
>
> | Finding | Fix pinned by |
> | --- | --- |
> | F01 (P0 vendor/jobcard attachment exposure) | `audit-remediation.test.ts` (vendor 403, PE/operator page-range downloads) |
> | F02 (quality source links / row scope) | `quality-source.test.ts` |
> | F04 (GRN/PO lineage & accept guards) | `audit-remediation.test.ts` (poLineId claims, bad-accept atomicity, race) |
> | F05 (read-model row/field scope — issue slips, analytics) | `row-scoping.test.ts`, `rbac-scoping.test.ts` (employee-API part moot: HR removed 2026-12-21) |
> | F06 (multi-invoice receipt double-count) | `audit-remediation.test.ts` (ledger rows, unapplied credits, single receipt journal) |
> | F07 (returns preserve source value/tax/warehouse/aging) | `returns-sales.test.ts`, `returns-purchase.test.ts` |
> | F08 (production completion invariants) | `audit-remediation.test.ts` (empty-material completion rejected atomically) |
> | F09 (sales document state/quantity transitions) | `audit-remediation.test.ts` (back-order qty guards), `financial-tax-gst.test.ts` (invoice status recalc) |
> | F10 (tax/GST — partial) | `financial-tax-gst.test.ts` (allocation, Tally host allowlist, XML escaping); e-invoice IRN persistence still open |
>
> **Still open (not yet verified as fixed):** F03 (inventory valuation/COGS layers),
> F11 (financial report reconciliation gaps), F12–F14 (P2/P3 depth, hardening, security-ops).
> Treat the table above as the source of truth for what remains actionable.

## 1. Scope, evidence and limits

This review covered the current working tree under `lastrivon-erp/`: 108 dashboard pages, four print pages, 73 Prisma models, the catch-all API dispatcher, RBAC/scoping, document/action/master/report handlers, stock/journal/tax/BOM utilities, vendor and production flows, attachments, print/PWA/CSV paths, and the main UI forms/detail pages for every module group.

The working tree already contained historical, uncommitted manufacturing/notification changes. Findings below describe the **current working tree**, not a claim about the clean baseline commit. This audit added this documentation file and made no application business-logic, seed-data or test changes; only whitespace cleanup was applied to the new documentation/migration before commit.

This is a module-wide logic review, not a line-by-line proof or execution of every one of the 108 pages. UI routes were enumerated and the principal create/list/detail/transition/posting paths were traced through shared handlers. Findings are labelled:

- **[CODE]** — directly confirmed by reading the current code path.
- **[DESIGN]** — missing capability or a product/architecture decision that needs an explicit requirement.
- **[RISK]** — plausible concurrency/deployment issue that needs a targeted test before calling it a reproduced defect.

Severity used here:

| Priority | Meaning |
|---|---|
| **P0** | Immediate confidentiality, authorization or posting integrity exposure; contain first. |
| **P1** | High-impact business correctness, financial/stock integrity or cross-row authorization gap. |
| **P2** | Important workflow, reporting, validation, scalability or operability gap. |
| **P3** | Hardening and longer-term dependency/technical-debt work. |

### Representative ERP benchmarks

The topic pages were used as feature benchmarks, not as an exhaustive repository review:

- [`https://github.com/topics/erp-application`](https://github.com/topics/erp-application) — 317 public repositories were listed when fetched; representative projects included IDURAR ERP/CRM, FreshGerium, erp_laravel, Pandora ERP and Marello.
- [`https://github.com/topics/erp`](https://github.com/topics/erp) — 7,167 public repositories were listed when fetched; representative projects included Odoo, ERPNext, AureusERP, Akaunting, Grocy and IDURAR.
- [`frappe/erpnext`](https://github.com/frappe/erpnext) — accounting/cash flow, fulfillment/replenishment, manufacturing/material consumption/capacity/subcontracting, assets, and projects/tasks/timesheets/issues.
- [`odoo/odoo`](https://github.com/odoo/odoo) — independently usable but integrated CRM, website/eCommerce, warehouse, projects, billing/accounting, POS, HR, marketing and manufacturing apps.
- [`idurar/idurar-erp-crm`](https://github.com/idurar/idurar-erp-crm) — invoice/payment/quote/customer management; its documentation also describes inventory/POS and single-owner/single-company access.
- [`akaunting/akaunting`](https://github.com/akaunting/akaunting) — modular small-business accounting, invoices, payments, CRM, payroll, expenses, bookkeeping and budgets.

Their feature sets were compared; their internal implementation logic was **not** audited. No claim is made that all 317/7,167 repositories, or all internal code of the representative projects, were reviewed. Missing POS, website, payroll or assets are therefore scope/design observations, not automatically defects in this manufacturing-focused app.

---

## 2. Executive summary

The app has a substantial manufacturing/jobwork footprint and several good foundations: transactional multi-step writes, conditional `updateMany` claims in important flows, fresh DB user/vendor checks, deny-by-default route mapping, recursive BOM limits, balanced-journal checks, negative-stock checks, attachment file validation, CSV formula neutralization, and a PWA that avoids caching API/HTML/account responses.

The highest-priority issues are not missing screen names; they are **authorization boundaries and posting invariants**:

1. **P0 — vendor/jobcard attachment authorization is fail-open for VENDOR.** An active vendor can reach the JOBCARD attachment list/download code path without a vendor-party/jobcard grant. Page-range delegation also does not restrict the downloaded PDF to the assigned pages.
2. **P1 — quality checks have neither durable source references nor row-scoped result authorization.** OPERATOR has quality write access, while QC create/result accepts free-text references and does not check the linked jobcard/GRN/production row.
3. **P1 — quantity stock and financial stock are not the same system.** There is no cost-layer/valuation model or complete COGS/WIP posting matrix; a balanced Trial Balance does not prove correct inventory valuation or P&L.
4. **P1 — GRN/PO, production, sales and payment workflows have server-side invariant gaps** that direct API calls can bypass even where the UI looks restrictive.
5. **P1 — several read models bypass row/field scope** (analytics, issue slips, employee API), and multi-invoice receipt presentation can double-count in Party Ledger.

The remediation order below puts containment and invariant tests before new feature parity work.

---

## 3. Prioritized findings and concrete remediation

### F01 — P0 [CODE] JOBCARD attachments are exposed across vendor/jobcard boundaries

**Evidence**

- `src/server/api/rbac.ts` maps attachment GET/POST routes to `authenticated`, delegating authorization to `attachments.ts`.
- In `src/server/api/attachments.ts`, `checkAttachmentRefAccess()` handles `JOBCARD` by calling `jobcardAccessError()` but does not first require an internal module grant or explicitly deny `VENDOR`.
- `src/lib/scoping.ts` implements restrictions for OPERATOR, PROJECT_ENGINEER and DEPARTMENT_HEAD, then returns `null` for other roles, including VENDOR.
- `listAttachments()` and `downloadAttachment()` rely on that check. The download path returns the original stored file.
- A minimal function-level probe (no HTTP request, browser run or DB write) returned `attachmentRouteStatus: null` and `jobcardAccessStatus: null` for a VENDOR-shaped user. This confirms the code path, not an end-to-end exploit.

**Impact**

An active vendor who knows/guesses a jobcard or attachment ID can potentially list metadata or download another party's drawing. The vendor portal does not need to link to the file for the API path to exist. Separately, `operatorAttachmentAccessError()`/`departmentAttachmentAccessError()` check assignment to the **attachment**, not its `pageNumbers`; a user assigned only selected pages can download the complete original PDF. Thus page-range delegation is metadata/workflow control, not file-content confidentiality.

**Remediation**

1. Immediately deny VENDOR and unknown roles for JOBCARD attachments unless an explicit, party-scoped vendor grant is designed; make the helper fail closed for unrecognized roles.
2. Apply the same reference/row check to list, inline download, `?dl=1`, upload and delete; add cross-vendor and cross-jobcard regression tests for every method.
3. Either implement server-authorized page-rendition/download (with page-range enforcement) or stop representing page assignments as a restriction on file access.
4. Review existing attachment/access logs and rotate exposed drawing distribution processes if this app has been used with real vendor accounts.

### F02 — P1 [CODE] Quality creation/result is not source-linked or row-scoped

**Evidence**

- `QualityCheck` in `prisma/schema.prisma` stores only string `refType` and `refNo`; there is no FK to GRN, Jobcard or ProductionBatch.
- `createDoc("quality")` accepts those strings and creates a PENDING check without resolving the referenced document.
- `runAction("quality", id, "result")` checks the module-level quality `write` permission and PENDING state, but does not call `jobcardAccessError`, production scope, vendor-party scope or source-document validation.
- `MODULES` grants OPERATOR quality `write`; quality list/detail queries are also unscoped. One verdict can overwrite every QC line through `updateMany`.

**Impact**

An operator can create or finalize a QC record against an arbitrary reference, including another project's work, and can falsify a quality verdict without a durable source relationship. No reliable downstream QC gate was found, so this is primarily an authorization/audit-integrity defect rather than a claim that it automatically releases stock.

**Remediation**

Add nullable, typed source FKs (or separate QC models), resolve and authorize the source on both create and result, restrict inspectors/reviewers by assignment, store per-line actual/result values, and make required QC gates explicit in GRN/production/jobcard transitions. Add negative tests for cross-project OPERATOR create/result and free-text references.

### F03 — P1 [CODE]/[DESIGN] Inventory valuation and accounting postings are incomplete

**Evidence**

- `StockLedger` stores quantities and running quantity balance, but no unit cost, cost layer, valuation method or inventory value.
- `postMovement()` accepts quantity only. Dispatch, production consumption/output, jobwork, issue slips and adjustments do not have a corresponding complete COGS/inventory/WIP posting matrix.
- GRN accounting uses accepted subtotal; a direct vendor bill can debit Stock without a quantity movement. Service and stock purchases are not consistently separated.
- Analytics values quantities using current item purchase/sale rates rather than historical transaction cost.

**Impact**

Quantity ledgers can be correct while inventory value, COGS, WIP, margins and P&L are wrong. A balanced Trial Balance only proves debit equals credit; it does not prove that the right accounts or values were posted.

**Remediation**

Define FIFO/weighted-average policy, warehouse/item cost layers, transaction-cost snapshots, and a posting matrix for receipt, issue, consumption, output, return, scrap, rework and adjustment. Separate service bills from stock receipts, add inventory-to-GL reconciliation reports, and migrate historical balances only after a documented valuation policy. Treat this as an architecture change, not a small patch.

### F04 — P1 [CODE] GRN does not preserve/enforce PO lineage; approval and over-receipt guards are bypassable

**Evidence**

- Normal `createDoc("grn")` maps only `itemId`, `qty` and `rate`; it drops `poLineId`. The normal GRN form has no PO-line selector.
- PO creation/acceptance checks party and rejects DRAFT/REJECTED/CANCELLED, but the server paths also allow `PENDING_APPROVAL`; the UI only offers APPROVED/PARTIALLY_RECEIVED POs.
- Acceptance validates an explicitly linked line's item and remaining quantity. For an unlinked line it distributes by matching item, but does not assert that the entire accepted quantity was distributed before/after posting stock. An item absent from the PO or quantity above total remaining can therefore leave PO and stock desynchronized.
- Server item active/type checks are not consistent with the UI filters.

**Impact**

Direct API calls can receive against an unapproved PO, post stock for an item not ordered, or accept more than the PO remaining quantity while only part of the PO lines is updated. Concurrent stale remaining-balance updates are an additional **[RISK]**, not a reproduced race in this audit.

**Remediation**

Require an allow-list of receivable PO statuses, preserve `poLineId`, validate item/UoM/quantity/rate against the source line, and use conditional atomic PO-line claims. Reject any undistributed remainder before stock posting. Add unique/idempotency constraints where appropriate and run two-concurrent-GRN tests against the real DB.

### F05 — P1 [CODE] Row and field scope is inconsistent across read models

**Evidence**

- Sales, inventory and production analytics SSR pages require generic `analytics` read and query unscoped invoices, ledgers, batches, jobcards, operations and assignments. PROJECT_ENGINEER and DEPARTMENT_HEAD have that read permission. There is no mapped `/api/analytics` catch-all endpoint; this finding is about the SSR pages/CSV data, not an invented analytics API IDOR.
- Issue-slip list, detail and `GET /api/issue-slips` are unscoped although OPERATOR has issue-slip read. The consume mutation is module-write gated; this audit does **not** claim that a read-only OPERATOR can consume slips.
- `GET /api/employees` returns full Employee rows, including fields such as salary/email, while the employees UI displays a smaller subset. No password-hash exposure was found or claimed.

**Impact**

Roles can see financial, production, project or HR data beyond the row/field scope applied elsewhere. This also makes UI hiding an ineffective security boundary.

**Remediation**

Reuse shared scope predicates in SSR queries, API lists, details, exports and analytics; add finance-specific permission checks where analytics exposes invoice values. Return explicit public DTOs for employees and other masters. Test both page HTML and direct API/CSV responses for every scoped role.

### F06 — P1 [CODE] Multi-invoice receipts can be counted twice in Party Ledger

**Evidence**

- The multi-allocation payment path creates a parent `Payment` with `invoiceId: null`, plus `PaymentAllocation` and `InvoicePayment` rows for each invoice.
- `reports/party-ledger/page.tsx` adds credits from `invoice.payments` **and** from all `Payment` rows with `invoiceId: null`.
- The GL path creates one payment journal; the defect is in statement/read-model aggregation, not a claim that every payment posts two GL journals.

**Impact**

A receipt allocated across invoices can appear once against each invoice and again as an on-account receipt, overstating credits/negative outstanding and distorting unapplied-credit presentation. Invoice aging uses a different payment source, so statement and aging can disagree.

**Remediation**

Choose one canonical receipt/allocation read model (prefer parent Payment plus PaymentAllocation), remove the overlapping query, and reconcile statement balance, invoice aging, Payment allocations and GL. Add a test where ₹100 is split across two invoices: statement credit must be ₹100, not ₹200, with one GL payment journal.

### F07 — P1 [CODE] Returns and credit/debit notes do not fully preserve source value, tax, warehouse or aging

**Evidence**

- Sales/purchase return creation validates source item and cumulative quantity, but accepts client rate/GST inputs instead of comprehensively re-deriving value and tax from the source document lines.
- Sales return processing chooses a warehouse from the item's current type/default dispatch warehouse; purchase return processing uses WH-RM. Neither consistently restores the original movement/GRN warehouse.
- Sales returns do not update the source invoice's paid/outstanding state; Party Ledger includes the return while invoice aging can still show gross open amount.
- `createNoteRecord()` immediately creates a POSTED note and journal from a free reference; `noteJournalLines()` has no complete GST treatment. Reference existence, duplicate prevention and note/return linkage are not enforced as a single invariant.

**Impact**

Return value, tax, stock location, customer outstanding and credit-note accounting can diverge from the original transaction. Manual notes can also duplicate an automatically generated adjustment.

**Remediation**

Snapshot source line rate/GST/warehouse, calculate returns server-side, link notes to source lines with uniqueness rules, define tax reversal behavior, and update/reconcile invoice aging and outstanding after returns. Add partial/multiple return and billed/unbilled GRN tests.

### F08 — P1 [CODE]/[RISK] Production completion and rework invariants are incomplete

**Evidence**

- Production creation can create a batch with zero material rows when no BOM/materials are supplied.
- `completeProductionBatch()` posts good output before iterating `batch.materials`; there is no explicit empty-material guard, so an empty loop can commit output without consumption.
- For non-empty batches, actual consumption is required per material, but zero consumption is allowed when a variance reason is supplied.
- When a source BOM is linked, rework explodes a fresh full BOM for rejected quantity; rejected output has no equivalent quarantine stock ledger. Reserved-rework quantity is read and then created without a version/conditional claim, leaving a **[RISK]** of concurrent over-allocation.
- No production `IN_PROGRESS` writer was found in the traced paths.

**Impact**

Finished goods can be created without material consumption, consumption can be artificially zero, and rework can consume/produce against an uncontrolled rejected quantity. Concurrent rework requests need a targeted race test before calling the last issue reproduced.

**Remediation**

Reject empty-material completion before any posting, define allowable consumption/variance rules, add rejected/quarantine locations and rework-specific BOM/routing, and claim rejected quantity atomically. Add an explicit batch start transition and tests proving failed completion leaves no stock/journal/output changes.

### F09 — P1 [CODE] Sales document state and source-quantity transitions are not centralized

**Evidence**

- Invoice creation linked to a Sales Order checks party and that the SO is not CANCELLED, but does not validate invoice items against SO lines or cumulative invoiced quantity.
- `sales-orders/process` explicitly accepts DRAFT as well as CONFIRMED.
- Dispatch creation/action rejects CANCELLED linked SO/invoice but does not consistently require CONFIRMED/PROCESSING SO or ISSUED invoice; draft documents can therefore travel through server paths that the UI does not offer.
- Back-order fulfill/cancel changes status only; the admin edit path can change ordered/shipped figures independently of dispatch/SO facts.
- `runOperationStatus()` accepts `SKIPPED` without checking open assignee tasks, while central jobcard completion treats SKIPPED operations as closed. Skipping an operation can therefore bypass the open-task approval gate.
- Reversal coverage is uneven: dispatch and vendor-bill cancellation have explicit reversal logic, while several other enum CANCELLED states lack mapped handlers. Jobcard status reversal changes status without a corresponding production/stock reversal.

**Impact**

Overbilling, premature dispatch, misleading back orders and inconsistent cancellation history are possible through direct API calls or alternate transitions.

**Remediation**

Implement one server-side state machine per document, with allowed-from/to transitions, source-line quantity checks, cumulative invoiced/dispatched quantities, and an explicit reversal matrix. Require a manager reason and prohibit skipping operations with open tasks. Make back-order edits derive from dispatch facts or require a controlled adjustment document.

### F10 — P1/P2 [CODE] Tax, printable documents and statutory exports are not end-to-end reliable

**Evidence from traced paths**

- Missing party state can default server tax to CGST/SGST while invoice print labeling can show IGST; tax determination and print presentation need one shared rule.
- Draft invoices can be printed with final “TAX INVOICE” wording.
- GSTR-3B is explicitly a draft with zero ITC and incomplete credit-note tax adjustment; it should not be treated as a filing-ready return.
- E-invoice support downloads JSON but does not persist/complete IRN, QR, signing or IRP response state.
- Tally push has endpoint restrictions and response checks, but no durable idempotency/sync record; retries can duplicate imports.
- Vendor Bill UI hardcodes a GST 18% presentation/default, while server payloads can supply tax totals/rates without a complete source-line reconciliation.

**Remediation**

Create a single tax engine used by calculation, print, GST exports and Tally; label drafts/unfiled outputs prominently; implement IRP/IRN/QR persistence or explicitly mark e-invoice as an unsupported export; add Tally idempotency keys and sync status/reconciliation. Do not represent draft GST JSON/XML as filed statutory output.

### F11 — P1/P2 [CODE] Financial reports and analytics have definition/reconciliation gaps

**Evidence**

- Trial Balance and P&L load only active leaf accounts for display while reading posted lines more broadly; historical postings to subsequently inactive accounts can be omitted, and the TB “Balanced” badge can therefore be misleading.
- Receivables aging and Party Ledger do not use one consistent aging date basis (invoice date versus due date in the traced paths).
- Sales analytics uses GST-inclusive gross totals without a complete returns adjustment; inventory analytics can include inactive/service items in low/out-of-stock metrics.
- `openingBalance` is displayed but not incorporated into the ledger/reporting model; credit limits are displayed/warned but not enforced at order/invoice/dispatch creation.
- Many lists/reports load full tables without pagination or aggregate queries.

**Remediation**

Publish report definitions (date basis, tax inclusion, returns, inactive accounts, opening balances), reconcile TB/P&L/GL/party ledger, enforce or explicitly disable credit-limit policy, and add keyset pagination/aggregate queries for large datasets.

### F12 — P2 [CODE]/[DESIGN] Planning, BOM and master-data controls are below benchmark ERP depth

**Evidence**

- No stock reservation/ATP model was found; available quantity is not reduced by open allocations.
- Purchase suggestions primarily use min-stock/current-stock and last purchase rate; open supply/demand and lead time are not comprehensively netted.
- BOM explosion has useful cycle/depth/5,000-node protections, but BOMs lack UoM conversion, versioning/effective dating and approved revision control.
- Server-side item active/type validation is inconsistent with UI filters across document handlers.

**Remediation**

Add reservation/ATP and netting logic before promising replenishment accuracy; introduce BOM revisions, UoM conversions and approval/effective dates; centralize item/party/warehouse validation in server-side document services. Compare these with ERPNext/Odoo only as feature benchmarks, not as proof of their internal implementation.

### F13 — P2 [CODE]/[RISK] Validation and concurrency hardening needs a dedicated pass

**Evidence**

- Shared `num()` converts invalid numeric input to zero; depending on the handler this can silently drop a line or turn an invalid value into a zero rate/quantity instead of a 422.
- `postMovement()` rejects two zero deltas but does not explicitly reject simultaneous nonzero `qtyIn` and `qtyOut`.
- Journal imbalance tolerance is `> 0.01`, and same-line debit plus credit is not explicitly rejected.
- Stock balance calculation is read-then-write application logic, not a database constraint. Backdated/same-date ordering and concurrent writers need targeted verification; conditional claims in some other flows do not prove stock serialization.
- Numbering uses atomic upsert/increment, which is a positive control, but document uniqueness/idempotency still depends on each flow.

**Remediation**

Use strict finite-number schemas at every boundary, reject ambiguous movement/journal lines, define rounding tolerance exactly, and add DB constraints/locking or a serialized stock service appropriate to the deployment. Run concurrent stock, GRN, payment, rework and backdated-entry tests on the actual production DB engine; label any failure as reproduced only after that test.

### F14 — P2 [CODE]/[RISK] Security operations, auditability and scale are not production-complete

**Evidence**

- Login limiting is process-local; `clientIp()` trusts forwarded IP headers. The operations guide itself says a shared limiter is needed for multiple instances. Trusted-proxy/header behavior is deployment-dependent **[RISK]**, not a universally reproduced bypass.
- Sessions are signed JWTs with seven-day expiry. Protected pages/APIs re-read active user/role/party state (good), but there is no server-side session revocation/version; logout clears the browser cookie rather than revoking a copied token.
- `AuditLog` stores actor email/action/entity/id/time, but not before/after values, request ID, IP or immutable retention. No complete health/metrics/structured observability or automated backup/restore verification was found; the guide documents manual SQLite/uploads backup steps.
- Attachments are local files and must be backed up consistently with SQLite. Large lists and reminder/notification polling add operational load; notifications lack a durable transactional outbox.

**Remediation**

Document and enforce trusted proxy settings, use shared rate limiting for multi-instance deployments, add session revocation if token theft is in scope, enrich tamper-evident audit events, and implement monitored backup/restore drills plus health/metrics. Add a transactional outbox/retry policy for notifications and Tally.

### F15 — P3 [DESIGN] Dependency and feature-parity debt should be explicit

- Historical `npm audit` reported four high-severity advisories in Prisma 6 tooling transitives (`deepmerge-ts`/`effect`), with zero reported production-runtime vulnerabilities when dev/optional dependencies were omitted. Do not run a breaking `npm audit fix --force`; plan a tested Prisma upgrade or DB migration separately.
- ERPNext/Odoo/Akaunting show broader assets, payroll, budgets, POS, CRM, projects and multi-company capabilities. These are **[DESIGN]** scope decisions for Lastrivon, not reasons to delay the P0/P1 fixes above.

---

## 4. Module-wise coverage and logic assessment

The table is a coverage map, not a claim that every route was browser-executed. “Main logic traced” includes the shared server handler and the principal UI/detail/print path for that group.

| Module/group | Main logic traced | Assessment and finding links |
|---|---|---|
| Auth, users, roles, proxy | Login/logout/me, JWT, fresh user lookup, page/API guards, role matrix | Good fresh DB checks and deny-by-default mapping; attachment exception F01, session/rate-limit operations F14. |
| Dashboard/home | KPI queries, role-based finance visibility, audit activity, quick links | Role checks exist; hardcoded “All systems operational” is not a health check; full-table KPI queries need scale review (F11/F14). |
| Parties, items, warehouses, categories/UoM | Masters create/list/update, HSN approval, rate history, stock balances | HSN gate and rate history are useful; field-level employee-like DTO issue and inconsistent server item validation F05/F12/F13. |
| Settings, company, numbering, departments | Company update, number sequences, department/head administration | Admin checks and atomic numbering are positives; audit/detail and multi-company scope remain design gaps. |
| Quotations | Create/list/detail/print, conversion to SO | Conversion is conditional-claim protected, but current item GST is reapplied and quotation lines lack a GST snapshot (F09/F10). |
| Sales Orders | Create/confirm/process, detail, links to invoices/dispatch/back orders | Draft processing and missing cumulative/source-line controls F09. |
| Invoices | Create/issue/print/e-invoice JSON/payments/attachments | Issue posting is transactional; draft print/tax/e-invoice/source-SO gaps F09/F10. |
| Dispatch and delivery | Create/dispatch/deliver/cancel, stock OUT/IN reversal, SO quantities | Quantity checks and cancellation reversal exist in parts; draft-state and warehouse/valuation gaps F03/F09. |
| Sales Returns | Create/process, quantity limits, stock/journal | Source value/tax/warehouse/aging gaps F07. |
| Back Orders | Auto-sync after dispatch, list/edit/fulfill/cancel | Auto-sync is useful; manual status/quantity edits can diverge from actual dispatch F09. |
| Purchase Orders | Create/submit/approve/reject, detail/print | Conditional approval claims are positive; downstream GRN allows pending approval F04. |
| GRN | Create/accept/reject, PO/VWO/delivery links, QC/rejection disposition | Vendor-specific scoped flow has strong checks; normal PO GRN lineage/status/remainder gaps F04. |
| Vendor Bills | Create/post/pay/cancel, GRN clearing, direct bills | Duplicate GRN bill checks and cancellation reversal exist; direct stock/service classification and tax reconciliation F03/F10. |
| Purchase Returns | Create/process against accepted GRN, stock/journal | Source value/tax/original warehouse gaps F07. |
| Payments and Expenses | Single/multi allocation, vendor payment, expense journals, modes | Conditional outstanding checks and balanced journals are positives; Party Ledger double-read F06. |
| Credit/Debit Notes | Manual/automatic notes, references, journals | Immediate posting/free references/incomplete GST and duplicate-link controls F07. |
| Stock Ledger and Stock Entries | Movement posting, running balances, opening/adjustment entries, stock lists | Negative/backdated checks are useful; valuation, ambiguous movements and concurrency F03/F13. |
| Issue Slips | Store→bay issue, bay consumption, jobcard/BOM links | Transfer logic exists; read scope and source/item validation F05/F12; no operator-consume claim. |
| Customer Material | Party/item-description/UoM balance, IN/OUT/RETURN, jobcard scope | Party balance and jobcard checks exist; normalized description is not a strong item master/valuation model (F03/F12). |
| BOMs | Recursive explosion, cycle/depth/node limits, detail/print | Strong recursion guards; no revision/UoM/effective-date control F12. |
| Jobcards and Operations | Create/assign/progress/notes/status/complete, operation status/tasks | Central completion checks production/open assignments/VWOs; skip/status reversal and scope edge cases F08/F09. |
| Drawing Assignments | Create/delegate/page overlap, start/submit/review/rework/cancel | Conditional claims and independent review are positives; attachment/page download boundary F01. |
| Production and Rework | Plan/complete/rework, actual consumption, output, jobcard totals | Empty-material/zero-consumption/quarantine/reservation issues F08; valuation F03. |
| Scheduling, Machines, Processes | Two-week board, batch queue, machine load, machine activate/retire | Past dates clamp to day 0 and an always-true filter exists; load is planned quantity, not open estimated hours (F11/F12). |
| Vendor Portal, VWOs, Deliveries, Rejections | Fresh vendor-party scope, issue/submit/delivery, GRN/rejection disposition | Strong scoped transactional flow and conditional claims; attachment API exception F01 and concurrency tests still needed. |
| Jobwork | Issue/receive/return/reject, customer/vendor material, linked VWO duplicate prevention | Quantity accounting and duplicate-stock prevention are positives; valuation/source warehouse/note linkage F03/F07. |
| Quality | Create/list/detail/print/result/approvals | Free references, unscoped result and all-line overwrite F02. |
| Projects, My Projects, Department, My Work | Scoped jobcard/project rollups, assignment chains, operation review, workload | Several scopes are implemented; analytics/issue-slip/attachment exceptions F01/F05. |
| Analytics | Sales, inventory, production SSR pages and CSV | Generic read plus unscoped queries and metric-definition issues F05/F11. |
| Reports | GL, TB, P&L, party ledger, aging, purchase suggestions | Balanced journals are positive; inactive-account/date/return/opening-balance/reconciliation gaps F06/F11/F12. |
| GST Returns and Tally | GSTR-1/3B, e-invoice JSON, Tally masters/vouchers/push | Draft/not-filing-ready limitations and idempotency/tax consistency F10. |
| Employees, Leaves, Leads, CRM | Employee/leave/lead masters and approvals | Basic workflows exist; employee API field exposure and no full payroll/HR scope F05/F15. |
| Notifications/Approvals | Reminders, unread/read, approval inbox, assignment/task notices | Conditional reminder claims are positive; durable outbox/retry and complete audit metadata F14. |
| Attachments/Search | Upload/list/download/delete, magic bytes/path/CSP, global search | File validation and search module filters are positives; JOBCARD authorization/page scope F01. |
| Print, PWA, CSV, Tools | Four print pages, offline worker/manifest, CSV export, metal calculator | Print guards and CSV formula neutralization/PWA cache exclusions are positives; draft/tax wording F10. |

---

## 5. What is already working well

These controls should be preserved while fixing the findings:

- Multi-step document/stock/journal writes generally use Prisma transactions.
- Several high-risk transitions use conditional `updateMany` claims (GRN, production, payments, vendor delivery, assignments/tasks), rather than unconditional status writes.
- `authorizeRoute` is deny-by-default for unknown routes and dashboard/print pages have server guards; the attachment helper is an important exception, not a reason to discard the central model.
- Fresh DB checks re-read active user, role, HSN grant and vendor party instead of trusting only JWT claims.
- Vendor work-order/delivery/rejection flows include fresh party checks, scoped queries and rejection disposition tracking.
- Stock posting rejects negative balances and attempts chronological recalculation for backdated entries; this needs concurrency/same-date tests, not removal.
- Journals require balanced totals and active leaf accounts; recursive BOM explosion has cycle/depth/node limits.
- Attachments have magic-byte/path/download/CSP checks; CSV exports neutralize formula injection; PWA avoids caching API/HTML/account responses.

---

## 6. Recommended implementation order and acceptance tests

### Contain first (0–48 hours)

1. Fix F01 with explicit VENDOR/unknown-role denial and attachment regression tests; review existing access logs.
2. Restrict F02 QC create/result to resolved, authorized source rows; add cross-project negative tests.
3. Add F04/F08/F09 server guards before relying on UI-only restrictions; back up the DB/uploads before remediation.

**Minimum tests:** vendor A cannot list/download vendor B or unrelated jobcard files; page-limited user cannot obtain unassigned pages; operator cannot QC another jobcard; PENDING_APPROVAL PO receipt returns 409; empty production completion returns 422 with zero new stock/journal rows.

### Restore transaction invariants (week 1)

1. GRN line linkage/atomic remaining claims and undistributed-remainder rejection.
2. Canonical payment/allocation ledger query and return/aging reconciliation.
3. Production material/quarantine/rework reservation guards.
4. Shared row-scope predicates for analytics, issue slips, details and exports; explicit employee DTOs.
5. Central document state machine and source-line validation.

**Minimum tests:** split ₹100 receipt across two invoices produces ₹100 statement credit and one GL journal; two concurrent GRNs cannot exceed PO quantity; two concurrent reworks cannot exceed rejected quantity; return uses original rate/GST/warehouse and aging agrees with statement.

### Financial/statutory correctness (weeks 2–4)

1. Design and implement F03 valuation/WIP/COGS architecture with reconciliation.
2. Unify tax/print/GST/Tally rules; add Tally idempotency and e-invoice status persistence or clearly label unsupported output.
3. Fix TB/P&L inactive-account handling, aging definitions, returns analytics, opening balances and credit-limit policy.

### Scale and operability (next iteration)

Pagination/aggregate queries, shared rate limiting, session revocation policy, enriched audit logs, transactional outbox, monitored backup/restore, health/metrics, and a tested dependency upgrade. Add ATP/reservations, BOM revisions/UoM and broader ERP modules only after requirements are explicit.

---

## 7. Runtime evidence — separate from this static audit

Earlier completed verification is retained and is **not** represented as a new run for the findings above:

- Real Chromium **158.0.8127.0** run: **136/136 assertions**, `browserErrors: []`, `httpErrors: []`.
- Verified flow included admin, BOM/planning, production/rework, operator review, vendor issue/delivery, GRN/QC/scrap, cross-vendor scope and 390px mobile.
- Recorded results included batch 5 `COMPLETED` with planned/good/rejected `3/3/1`, batch 6 `PLANNED` linked rework, operation task 2 `COMPLETED`, GRN 8 `ACCEPTED`, journal 40 debit=credit=₹375, and rejection 2 `RESOLVED` 1/1.
- Nested BOM leaves remained `RB-20-SS304=6`, `PP-50-SS304=3`, `HW-BOLT-M16=24`; desktop/mobile screenshots were inspected and sane.
- Historical targeted suites also recorded 60/60 tests, successful build/lint/typecheck, and an earlier HTTP suite 145/145. Those results do not prove the newly identified static paths are safe.
- Evidence files include `/tmp/aether-real-browser-e2e.mjs`, `/tmp/aether-browser-production-complete.png`, and `/tmp/aether-browser-bom-mobile.png`.

The last known clean preview was `aether-erp-36afca24` (PID 13135, port 3000) using `/tmp/aether-browser-db-path`; it was **not rechecked during this static pass**. The disposable mutated DB was `/tmp/aether-real-browser-db-path`; the clean preview DB was preserved. No browser or test suite was rerun for this report. The only new probe was the isolated function-level VENDOR authorization check described in F01.

---

## 8. Bottom line

Lastrivon is not merely a collection of screens: it has real stock, journal, BOM, production, vendor and assignment logic, and several strong controls. It is **not yet safe to treat as a financially authoritative or fully row-secure ERP** until F01–F09 are addressed and reconciled with targeted tests. The best next step is a small invariant-fixing release with security/GRN/production/payment tests, followed by a deliberate inventory-valuation and statutory-reporting architecture—not a broad feature-count catch-up.
