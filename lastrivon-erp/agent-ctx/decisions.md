# Build decisions
- Clean-room implementation (GPL-3 ERPNext: concepts only, no code copied; UTech repo has no LICENSE: patterns re-implemented).
- RSC constraint: server pages pass only serialisable props to client components (DataTable uses type-driven cell rendering).
- Thin catch-all API dispatcher (`src/app/api/[...path]/route.ts`) enforces `guard` + `authorizeRoute` and routes into typed domain modules under `src/server/api/`.
- Landing page at / (HTTP 200 for the preview gateway); authenticated app under /home.
- DB note: uses `DATABASE_URL` from `lastrivon-erp/.env` (see `.env.example`, default `file:./dev.db`); versioned SQLite migrations live in `prisma/migrations/`.
- Fixed during verification: Prisma Decimal truthiness (0 || qty bug) in GRN accept; seed payment amounts matched to invoice totals.

## UTech assignment flow port (2026-12-17)

- **Source**: UTech repo's evolved controllers (`assignment.controller.js`, `jobcardAccess.js`, `jobcardProgress.js`, `attachment.controller.js`) — newer than its own `PROJECT_CURRENT_FLOW_ANALYSIS.md` (which described the pre-chain state).
- **Ported**: Department master + head, `Attachment` (refType/refId polymorphic, 4 categories, UUID disk names, 100/record cap, 10 MB, ext↔mime agreement, server-derived download filename), `Assignment` (per-attachment, optional page-range, PE→DH→Operator chain with ASSIGNED/IN_PROGRESS/COMPLETED/REOPENED/CANCELLED, conditional updateMany claims), Jobcard operator/engineer markers + 6-item checklist + workStatus + notes.
- **Chain rules (server-enforced)**: PE may assign only DEPARTMENT_HEAD users; DH only same-department non-management users; duplicate (attachment,user) active rows rejected 409; assignment delete blocked while open; jobcard complete gated on qtyProduced>0 and zero open assignments.
- **Access**: operators/PEs reach a jobcard only via assignedOperatorId / projectEngineerId / drawing assignment (API + pages, 403 otherwise) — UTech `assertJobcardAccess` semantics.
- **Deliberate gaps vs UTech**: no per-operation task-assignment module (kept the simpler operation status flow already in Lastrivon), no VendorWorkOrder/vendor portal, no customer-material reservations. _(Note: the in-app `Notification` model and bell UI were added in the subsequent upgrade pass.)_
- **SQLite adjustments**: `checklist` and `pageNumbers` stored as JSON text columns (Prisma Json unsupported on SQLite); Assignment `updateMany` conditional claims replace MySQL `SELECT ... FOR UPDATE`.


## Deep-audit pass (2026-12-17, round 2)

- **Dispatch**: ported UTech's full lifecycle (DRAFT→DISPATCHED→DELIVERED, cancel restores stock + order qty), the invoice-coverage guard (assertInvoiceCoversDispatch semantics incl. error wording), SO coverage guard at dispatch action, supplier-party refusal, driver/phone/e-way fields. UTech moves stock OUT at create; Lastrivon keeps its own discipline (OUT at dispatch action) — documented divergence.
- **Accounts**: PaymentAllocation + Payment Entry form (ERPNext style, per-invoice outstanding validation); Expense register with balanced GL posting (UTech fields + category→account map, new accounts 1005/5500/5600/5700/5900); Trial Balance (Balanced invariant), P&L, Party Ledger with 5-bucket aging + credit-limit + statement Dr/Cr line.
- **Scheduling**: 14-day jobcard board (CSS grid by start/end), machine-load bars, open batch queue, awaiting-schedule list — new page, no schema change.
- **Workflow**: /approvals inbox (PO/leave/QC) using existing guarded endpoints; approvals page server-gated to ADMIN/MANAGER.
- **RBAC**: static auditable matrix (lib/permissions.ts, six roles × 30 modules) distilled from UTech seed.js grants + ERPNext profiles; drives sidebar, API LISTS read-gates, createDoc write-gates, dashboard KPI gating; operator/PE jobcard list row-scoping server-side. Settings shows the matrix; /users lists roles.
- **Bug found & fixed**: seed sequence keys lacked the year suffix (EXP vs EXP-26), colliding with nextNumber(); all sequences re-synced to max existing number per prefix.
- **Known gaps (documented)**: vendor portal/VWO chain, e-way Part-A JSON export, expense edit GL reversal, balance sheet, configurable workflow states. _(In-app notifications were added in the subsequent upgrade pass.)_

## HSN approval gate + lastrivon.tech gap features (2026-12-18)

- **Refined HSN rule (user instruction)**: an HSN unknown at item creation can only be written onto the item after the **Admin or a user granted HSN approval access** approves. Implemented: `User.canApproveHsn` grant (Users screen toggle), DB-fresh `hsnApproverGate()` on approve/close (JWT may predate a grant/revoke), item PUT no longer writes hsnCode for non-approvers — the proposal lands on the HsnTask (SUBMITTED) and approvers get a notification; creation-time HSN stays direct; MANAGER alone lost the auto right.
- **Site reviews**: www.lastrivon.tech = live UTech ERP (login page confirms; sandbox TCP-blocked → reviewed from the full repo source); www.erp.lastrivon.cloud = ForgeERPSaaS ("one workspace per organization", Manufacturing·Jobwork·GST·Double-Entry) — multi-tenancy noted as roadmap, GET-only probing (no login POST from sandbox).
- **UTech gaps implemented**: GST Returns & Exports page (GSTR-1 draft JSON with b2b/b2cs/cdnr/hsn/doc_issue + proportional tax split + missing-HSN warnings, GSTR-3B worksheet, e-invoice INV-01 JSON per invoice, Tally XML masters parties/items + sales vouchers with Sales/CGST/SGST/IGST/RoundOff ledgers); Receivables Aging (0-30/31-60/61-90/90+ by party + open invoices); Purchase Suggestions (min-stock reorder list, last rate/vendor from PO history, one draft PO per vendor via createDoc); Quality Certificate print page.
- **UTech gaps not ported** (documented): vendor portal login + VendorWorkOrders (user's F6 keeps jobwork admin-only, vendors have no login), Tasks module (covered by the richer Assignment port), emails page (not wired in UTech either), quotation templates, department sub-categories, production plan page (scheduling board covers), ABC analysis (already in inventory analytics).
- **Verified end-to-end**: staff propose→item unchanged; manager 403; granted staff approve→code lands; admin direct-edit path; change-proposal keeps old code; GSTR-1 fp122026 4 b2b/2 hsn rows; aging grand 245,433.20; suggestion→PO-26-00007 raised and restored; 50+ pages 200.

## Security, integrity & hygiene remediation (2026-12-17)

- **Access control & auth**: HS256 middleware + DB-fresh `getFreshSessionUser()`, `requirePageAccess()` across all RSC dashboard/print pages (client-only `tools/metal-calculator` relies on middleware + dashboard layout), centralized `authorizeRoute()` in `src/server/api/rbac.ts`, aligned `jobcardWhereForUser` / `jobcardAccessError` row scoping (incl. scheduling batches), per-IP/email login rate limiting, relative `safeRedirect`, stripped `storedName` from `Attachment` page payloads, and `posInt` guards on dynamic `[id]` pages.
- **API modularization & validation**: decomposed monolithic catch-all route into `src/server/api/{rbac,helpers,reports,attachments,assignments,documents,actions,masters,misc}.ts` backed by `zod` schemas (`src/lib/validation.ts`).
- **Financial & inventory integrity**: added GRN accrual clearing (`2110`) to prevent GRN + vendor-bill double counting, `1005` Cash in Hand, `5790` Round Off, expense tax splitting to `1305` Input GST, atomic journal/stock posting with rollback on `Response` errors, CSV formula-injection neutralization, and attachment MIME/magic-byte validation.
- **Schema, migrations & seeds**: added 9 performance `@@index` entries and baseline SQLite migration (`prisma/migrations/20261217000000_init`); unified all 5 fragmented seed scripts into a single strictly typed `prisma/seed.ts` referencing `prisma/fixtures/uploads/` with zero hardcoded sandbox paths.
- **Repo hygiene & Prisma pin**: removed unused root template, tracked `.env`, `db/custom.db`, unrestricted `Caddyfile`, duplicate `test-evidence/`, broken `repos/` gitlinks, and one-off Python patchers; added `.env.example`, `.github/workflows/ci.yml`, `docs/OPERATIONS.md`, and automated unit/contract/migration tests. Pinned Prisma `6.19.3` (see `docs/OPERATIONS.md` §7 regarding Prisma 7 native-addon advisories).

## HR module removed (2026-12-21)

- Migration `20261221000000_remove_hr` dropped `Employee` and `LeaveRequest`; the HR screens, approval inbox entries and seed rows were removed with them. Departments remain as an organisational master (assignment routing, department heads). The blueprint's HR/leave rows are out of scope. Seed notifications no longer link to `/leaves`.

## Accepted limitations (2026-12-22 review)

- **Report aggregation scalability**: `generalLedger`, the trial-balance/P&L pages and the GST reports aggregate posted journal lines in JS after fetching every matching row, and `listResource` list endpoints are unpaginated (SQLite pilot scale: thousands of rows). Acceptable for a single-node SQLite deployment; move to SQL `groupBy` / keyset pagination before multi-year or multi-tenant volumes.
- **Invoice `OVERDUE` status** is refreshed on payment/return recalculation and by the notification reminder sweep; read paths (`/invoices`, invoice detail/print, `/api/invoices`) use `effectiveInvoiceStatus()` so a lapsed due date always displays as OVERDUE even between sweeps.
- **Passwordless demo login** requires both `NEXT_PUBLIC_DEMO_LOGIN=true` and (in production builds) `ALLOW_DEMO_LOGIN=true`; it is IP rate-limited like `/api/auth/login` and logs a warning when active in a production build. Never enable it on a real deployment.
- **Upload memory cap**: attachment uploads reject a `content-length` above 50 MB before multipart parsing and enforce the same total across files (10 MB per file, 100 per record).
