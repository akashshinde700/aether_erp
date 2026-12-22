# Lastrivon ERP — ERP + CRM Blueprint (Dolibarr-informed)

A build plan for completing the ERP+CRM story, informed by a module-by-module comparison against **Dolibarr ERP/CRM** (official module catalog, wiki.dolibarr.org + SourceForge feature list, checked 2026-12). The goal is not to clone Dolibarr — it is to close the gaps that matter for a B2B manufacturing company, using the architecture this codebase already has.

## 1. Where we stand today

Lastrivon already covers the manufacturing ERP core (verified against the shipped modules):

- **Selling** — parties, quotations → sales orders, GST invoices, dispatch, sales returns, back orders
- **Purchasing** — PO approvals, GRN, vendor bills, purchase returns, min-stock reorder suggestions
- **Inventory** — items, warehouses/bays, movement stock ledger, issue slips, customer material, HSN approvals
- **Accounting** — double-entry journals, payments, expenses, GL/TB/P&L/party ledger/receivables aging, GST returns & exports, Tally XML
- **Manufacturing** — BOMs, machines/processes, jobcards with operation tasks, production, projects register, QC, jobwork, scheduling
- **HR & CRM (basic)** — departments + **simple leads list** (status `NEW → CONTACTED → QUALIFIED → PROPOSAL → WON/LOST`). The HR module (employees, leave requests/approvals) was removed in migration `20261221000000_remove_hr`; HR is out of scope for this ERP.
- **Platform** — 7-role RBAC, notifications, approvals inbox, global search, number series, CSV export, PWA

## 2. Dolibarr comparison — what Dolibarr has that we lack

| Dolibarr capability | Lastrivon today | Verdict |
| --- | --- | --- |
| **Contacts** (multiple persons per third party) | One email/phone per party | **Gap** — B2B sales need 2–5 named people per customer |
| **Opportunities** (pipeline with value, stage, expected close, linked proposals) | Lead list with status only | **Gap** — no weighted forecast, no lead→quote thread |
| **Proposals with online signing** | Quotations (internal) | **Partial** — no customer-facing link/signature |
| **Contracts / subscriptions (recurring billing)** | — | **Gap** — AMC/service contracts are common for machine builders |
| **Ticket system + knowledge base** | — | **Gap** — post-dispatch complaints route through calls today |
| **Interventions (field service visits)** | — | **Gap** — commissioning/service visits untracked |
| **Agenda (calendar, ical export) + Email-Collector + mass emailing** | Internal notifications only | **Gap** — no customer-facing activities timeline or email capture |
| **Batches / Lots / Serials on stock** | Production batches only | **Partial** — raw material lots lack traceability to dispatch |
| **Product variants** | One item = one SKU | **Gap** — low priority for custom manufacturing |
| **Multi-currency** | INR only | **Gap only if exports grow** |
| **Recruitment, timesheets, expense reports** | Not in scope (HR removed) | **Gap** — out of scope; expense register exists |
| POS, memberships, donations, surveys, loan mgmt | — | **Not relevant** for this business; skip |

## 3. Phased blueprint

### Phase 1 — CRM core (highest value, ~4–6 weeks)

**Goal: replace spreadsheets used by the sales team.**

1. **Contact persons** — `Contact { partyId, name, designation, email, phone, isPrimary }`; attach contacts (not just parties) to quotations/invoices; contact-scoped notifications.
2. **Opportunities** — upgrade `Lead` to `Opportunity { partyId, contactId, title, value, expectedCloseDate, stage, probability, source, nextActionDate }`; weighted pipeline view (stage × probability × value); won → one-click quotation prefilled; lost → reason code.
3. **Activities / agenda** — `Activity { type: CALL/EMAIL/MEETING/VISIT, partyId, contactId, opportunityId?, userId, dueAt, notes, doneAt }`; day/week view for each user; overdue on the dashboard; ical feed export (Dolibarr parity).
4. **Sales analytics v2** — funnel conversion by stage, forecast by month, win rate by source.

### Phase 2 — Post-sales service (~3–4 weeks)

1. **Tickets** — `Ticket { partyId, contactId, subject, category, severity, status, assignedTo, slaDueAt }` linked to invoices/jobcards/dispatch (trace a complaint to a batch); customer-visible status via the existing PWA shell.
2. **Interventions** — service visit records with engineer assignment; feeds jobcards when rework enters the shop.
3. **Contracts / AMCs** — recurring service contracts with billing schedule → auto-generate scheduled invoices via a daily job (uses existing number series + journals).

### Phase 3 — Traceability & depth (~4–6 weeks)

1. **Lot/serial tracking** — extend stock movements with `lotNo` (GRN-in, production-in, dispatch-out) and a genealogy view (which raw lots went into which dispatched batch).
2. **Timesheets** — operator time per operation task (already exists as tasks) → utilization analytics per machine/department.
3. **Multi-currency** — if export orders appear: rate table, unrealized forex gain/loss journal entries.

## 4. What we deliberately skip (and why)

POS, memberships, surveys, payroll — Dolibarr ships them, but they do not fit a custom-manufacturing B2B shop; adding them dilutes the product. Dolibarr itself notes missing task-dependencies and payroll; we already have the harder part (operation-level jobcard tasks with assignment gating).

## 5. Implementation notes (fit with the existing architecture)

- Every new entity follows the existing pattern: Prisma model + migration, `src/server/api/` domain module, zod validation in `src/lib/validation.ts`, RBAC matrix entry, notification hooks, number series where documents are created.
- Opportunities → quotation conversion mirrors the existing quotations/convert action (atomic transaction + audit log).
- Tickets reuse the assignment delegation pattern (PE→DH→Operator) adapted for service engineers.
- Contracts' scheduled billing uses the same "auto-posted balanced journal" invariant as GRN/issue — never a document without its ledger entry.

---

*Sources: Dolibarr official wiki user documentation module index (wiki.dolibarr.org) and the Dolibarr SourceForge feature list, reviewed 2026-12-21; Lastrivon module set as shipped in this repository (`lastrivon-erp/README.md`).*
