# Lastrivon ERP — Cross-Module Connections Guide

How every module connects to the others, end to end. Written for operators, new joiners, and anyone wiring automation or integrations. All flows below reflect the shipped behaviour of this repository.

## The four end-to-end chains

```
(1) QUOTE-TO-CASH      Selling ─▶ Inventory ─▶ Accounting ─▶ GST/Tally
(2) PROCURE-TO-PAY     Purchasing ─▶ Inventory ─▶ Accounting ─▶ Payments
(3) PLAN-TO-PRODUCE    Projects ─▶ Jobcards ─▶ Assignments ─▶ Production ─▶ Quality ─▶ Stock
(4) COMPLIANCE         Accounting ─▶ GST Returns & Exports ─▶ Tally / e-invoice JSON
```

---

## 1. Quote-to-Cash (Selling chain)

| Step | Module | What happens | Where it touches other modules |
| --- | --- | --- | --- |
| 1 | Selling — Quotations | Quote created for a customer party; totals computed with CGST/SGST vs IGST chosen by the party's state code | Party master (`/parties`) supplies GSTIN + state; item GST rates come from Inventory |
| 2 | Selling — Convert | Convert action creates a **CONFIRMED** sales order (status `SENT → CONVERTED`, SO born `CONFIRMED`) | Number series (`Setup → Number Series`) issues `QTN`/`SO` numbers |
| 3 | Selling — Invoices | Invoice created against the SO; an over-billing guard blocks invoicing more than ordered minus already invoiced | On **issue**, Accounting gets an auto-posted balanced GST journal |
| 4 | Selling — Dispatch | Challan `DRAFT → DISPATCHED` posts stock OUT with order/invoice coverage guards; `→ DELIVERED` closes it; CANCEL restores stock and dispatched qty | Inventory stock ledger is written; short dispatch auto-creates a **back order** |
| 5 | Accounting — Payments | Payment allocated across invoices; receivables aging buckets (0-30/31-60/61-90/90+) update per party | Party ledger + credit limit report reflect the payment |

**Key rule:** the sales order is the coverage anchor — invoices and dispatches both check against it, so nothing ships or bills twice.

---

## 2. Procure-to-Pay (Purchasing chain)

| Step | Module | What happens | Where it touches other modules |
| --- | --- | --- | --- |
| 1 | Purchasing — PO | Draft PO created, then `submit` → `approve` (approval appears in the `/approvals` inbox for ADMIN/MANAGER) | Notifications notify approvers |
| 2 | Purchasing — GRN | Goods receipt against the PO; **accept** posts `Dr 1300 Stock in Hand / Cr 2110 GRN Clearing` | Inventory stock ledger + Accounting journal written atomically |
| 3 | Purchasing — Vendor bill | Bill linked to the accepted GRN; posting clears `2110 GRN Clearing`, books `1305 Input GST` against `2100 Sundry Creditors` | Duplicate-bill guard: one active bill per GRN |
| 4 | Accounting — Payment | Vendor payment records the payment voucher against the party | Party ledger updates; supplier aging changes |
| 5 | Purchasing — Suggestions | Min-stock reorder list groups items by vendor into draft POs | Feeds back into step 1 (automation loop) |

**Key rule:** stock cannot enter the books twice — GRN posts provisional stock, the vendor bill clears the provisional account, and the GRN link prevents double-billing.

---

## 3. Plan-to-Produce (Manufacturing + drawing delegation)

```
Project Engineer creates jobcard (project / drawing / assembly no., operator, engineer)
      │ uploads drawing PDFs: ASSEMBLY / SUBASSEMBLY / SUBPART / GENERAL
      ▼
Assignment (whole PDF or selected pages, e.g. 1, 3-5)
      │ PE may hand drawings ONLY to a Department Head
      ▼
Department Head delegates only their incoming pages within own department ─▶ Operator
      │ ASSIGNED → IN_PROGRESS → COMPLETED (assigner may REOPEN / CANCEL)
      ▼
Operator works the checklist (6 fixed items) with remarks
      ▼
Jobcard completion gated: production recorded AND every drawing assignment closed
```

- Role dashboards: `/my-projects` (PE), `/department` (DH), `/my-work` (operator).
- Files are validated (extension, MIME, magic bytes, size), stored under `uploads/`, and streamed through a row-scoped endpoint — attachments follow jobcard permissions.
- Production batches write finished goods into stock; Quality checks gate release; jobwork challans move material to vendors and back (receive posts stock IN).

**Key rule:** a jobcard cannot complete until production is recorded AND all drawing assignments are closed — this is what keeps the shop floor and the ledger in sync.

---

## 4. Compliance chain (Accounting → GST → Tally)

- Every invoice issue/GRN accept/payment writes **balanced double-entry journals inside the same transaction** as the document — the ledger can never drift from the documents.
- GSTR-1 / GSTR-3B draft JSON, per-invoice e-invoice INV-01 JSON, and Tally XML (masters + sales vouchers) are generated from the same journal/invoice base — one source of truth, three export formats.
- Optional direct Tally push to a configured private-LAN listener; bounded and never claimed as automatic sync.

---

## Cross-cutting services (how they connect everything)

| Service | Connection |
| --- | --- |
| **RBAC** (6 roles) | One static permission matrix enforced at three layers: middleware, every RSC page (`requirePageAccess`), and the API dispatcher (`authorizeRoute`). Jobcards/attachments are row-scoped server-side. |
| **Notifications** | Single per-user feed fed by: drawing assignments, assignment completions, PO approvals, leave requests, HSN reminders. Bell polls unread count every 30 s. |
| **Approvals inbox** (`/approvals`) | Unified queue for purchase orders, leave requests, quality checks (ADMIN/MANAGER gated). |
| **Global search & shortcuts** | Ctrl/⌘+K palette searches records AND pages; `g`+letter jumps; the quick-create New menu offers every write-permitted action for the role. |
| **Number series** | Every document type draws from one forward-set series (`QTN`, `SO`, `INV`, …) under `Setup → Number Series`. |
| **CSV export** | Every list page exports with formula-injection neutralization — safe to open in Excel. |

---

## Module-to-module quick map

```
Selling ─────┬─▶ Inventory (stock coverage, back orders)
             ├─▶ Accounting (GST journals, payments, receivables)
             └─▶ GST/Exports (GSTR-1/3B, e-invoice, Tally XML)
Purchasing ──┬─▶ Inventory (GRN stock IN, returns)
             ├─▶ Accounting (GRN clearing → vendor bill → payment)
             └─▶ Setup (suggestions → draft PO per vendor)
Manufacturing┬─▶ Inventory (production stock IN, issue slips to bays, customer material)
             ├─▶ HR (departments, operators, leave approvals)
             └─▶ Quality (QC gates jobcard/batch release)
HR & CRM ────┬─▶ Approvals (leave requests)
             └─▶ Notifications (assignment + approval events)
Accounting ──┴─▶ Reports (GL, trial balance, P&L, party ledger, receivables aging)
```

## Reading the code

- API surface: thin catch-all dispatcher `src/app/api/[...path]/route.ts` → typed domain modules in `src/server/api/` (`documents`, `actions`, `masters`, `reports`, `assignments`, `vendorFlow`, `jobworkTransactions`, …).
- Domain helpers: `src/lib/` (`stock`, `journal`, `tax`, `numbering`, `notify`, `gst-tally`, `scoping`, `permissions`, …).
- See `docs/PROJECT_ASSIGNMENT_AND_TALLY.md` for the full delegation rules and Tally LAN setup, and `../scripts/e2e_business_flow.py` for an executable version of chains 1 and 2.
