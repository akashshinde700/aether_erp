# Build decisions
- Clean-room implementation (GPL-3 ERPNext: concepts only, no code copied; UTech repo has no LICENSE: patterns re-implemented).
- RSC constraint: server pages pass only serialisable props to client components (DataTable uses type-driven cell rendering).
- Catch-all API dispatcher keeps the REST surface in one auditable file.
- Landing page at / (HTTP 200 for the preview gateway); authenticated app under /home.
- DB note: sandbox has a parent .env whose DATABASE_URL (db/custom.db) wins for the Prisma client — the live DB is /home/z/my-project/db/custom.db; app .env mirrors it.
- Fixed during verification: Prisma Decimal truthiness (0 || qty bug) in GRN accept; seed payment amounts matched to invoice totals.

## UTech assignment flow port (2026-12-17)

- **Source**: UTech repo's evolved controllers (`assignment.controller.js`, `jobcardAccess.js`, `jobcardProgress.js`, `attachment.controller.js`) — newer than its own `PROJECT_CURRENT_FLOW_ANALYSIS.md` (which described the pre-chain state).
- **Ported**: Department master + head, `Attachment` (refType/refId polymorphic, 4 categories, UUID disk names, 100/record cap, 10 MB, ext↔mime agreement, server-derived download filename), `Assignment` (per-attachment, optional page-range, PE→DH→Operator chain with ASSIGNED/IN_PROGRESS/COMPLETED/REOPENED/CANCELLED, conditional updateMany claims), Jobcard operator/engineer markers + 6-item checklist + workStatus + notes.
- **Chain rules (server-enforced)**: PE may assign only DEPARTMENT_HEAD users; DH only same-department non-management users; duplicate (attachment,user) active rows rejected 409; assignment delete blocked while open; jobcard complete gated on qtyProduced>0 and zero open assignments.
- **Access**: operators/PEs reach a jobcard only via assignedOperatorId / projectEngineerId / drawing assignment (API + pages, 403 otherwise) — UTech `assertJobcardAccess` semantics.
- **Deliberate gaps vs UTech**: no Notification model/bell (audit log covers the trail), no per-operation task-assignment module (kept the simpler operation status flow already in Lastrivon), no VendorWorkOrder/vendor portal, no customer-material reservations. Documented as future work.
- **SQLite adjustments**: `checklist` and `pageNumbers` stored as JSON text columns (Prisma Json unsupported on SQLite); Assignment `updateMany` conditional claims replace MySQL `SELECT ... FOR UPDATE`.


## Deep-audit pass (2026-12-17, round 2)

- **Dispatch**: ported UTech's full lifecycle (DRAFT→DISPATCHED→DELIVERED, cancel restores stock + order qty), the invoice-coverage guard (assertInvoiceCoversDispatch semantics incl. error wording), SO coverage guard at dispatch action, supplier-party refusal, driver/phone/e-way fields. UTech moves stock OUT at create; Lastrivon keeps its own discipline (OUT at dispatch action) — documented divergence.
- **Accounts**: PaymentAllocation + Payment Entry form (ERPNext style, per-invoice outstanding validation); Expense register with balanced GL posting (UTech fields + category→account map, new accounts 1005/5500/5600/5700/5900); Trial Balance (Balanced invariant), P&L, Party Ledger with 5-bucket aging + credit-limit + statement Dr/Cr line.
- **Scheduling**: 14-day jobcard board (CSS grid by start/end), machine-load bars, open batch queue, awaiting-schedule list — new page, no schema change.
- **Workflow**: /approvals inbox (PO/leave/QC) using existing guarded endpoints; approvals page server-gated to ADMIN/MANAGER.
- **RBAC**: static auditable matrix (lib/permissions.ts, six roles × 30 modules) distilled from UTech seed.js grants + ERPNext profiles; drives sidebar, API LISTS read-gates, createDoc write-gates, dashboard KPI gating; operator/PE jobcard list row-scoping server-side. Settings shows the matrix; /users lists roles.
- **Bug found & fixed**: seed sequence keys lacked the year suffix (EXP vs EXP-26), colliding with nextNumber(); all sequences re-synced to max existing number per prefix.
- **Known gaps (documented)**: vendor portal/VWO chain, e-way Part-A JSON export, expense edit GL reversal, balance sheet, configurable workflow states, notifications.

## HSN approval gate + lastrivon.tech gap features (2026-12-18)

- **Refined HSN rule (user instruction)**: an HSN unknown at item creation can only be written onto the item after the **Admin or a user granted HSN approval access** approves. Implemented: `User.canApproveHsn` grant (Users screen toggle), DB-fresh `hsnApproverGate()` on approve/close (JWT may predate a grant/revoke), item PUT no longer writes hsnCode for non-approvers — the proposal lands on the HsnTask (SUBMITTED) and approvers get a notification; creation-time HSN stays direct; MANAGER alone lost the auto right.
- **Site reviews**: www.lastrivon.tech = live UTech ERP (login page confirms; sandbox TCP-blocked → reviewed from the full repo source); www.erp.lastrivon.cloud = ForgeERPSaaS ("one workspace per organization", Manufacturing·Jobwork·GST·Double-Entry) — multi-tenancy noted as roadmap, GET-only probing (no login POST from sandbox).
- **UTech gaps implemented**: GST Returns & Exports page (GSTR-1 draft JSON with b2b/b2cs/cdnr/hsn/doc_issue + proportional tax split + missing-HSN warnings, GSTR-3B worksheet, e-invoice INV-01 JSON per invoice, Tally XML masters parties/items + sales vouchers with Sales/CGST/SGST/IGST/RoundOff ledgers); Receivables Aging (0-30/31-60/61-90/90+ by party + open invoices); Purchase Suggestions (min-stock reorder list, last rate/vendor from PO history, one draft PO per vendor via createDoc); Quality Certificate print page.
- **UTech gaps not ported** (documented): vendor portal login + VendorWorkOrders (user's F6 keeps jobwork admin-only, vendors have no login), Tasks module (covered by the richer Assignment port), emails page (not wired in UTech either), quotation templates, department sub-categories, production plan page (scheduling board covers), ABC analysis (already in inventory analytics).
- **Verified end-to-end**: staff propose→item unchanged; manager 403; granted staff approve→code lands; admin direct-edit path; change-proposal keeps old code; GSTR-1 fp122026 4 b2b/2 hsn rows; aging grand 245,433.20; suggestion→PO-26-00007 raised and restored; 50+ pages 200.
