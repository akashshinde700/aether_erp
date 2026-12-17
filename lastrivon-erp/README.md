# Lastrivon ERP

**Smart Manufacturing Suite** — a complete, clean-room ERP for ShreeForge Industries (Pune), synthesised from a full audit of UTech ERP (akashshinde700/utech), ERPNext (frappe/erpnext) and the Mapsoft ERP live demo. See `Lastrivon_ERP_Audit_Report.docx` for the audit and the adoption matrix.

## Run

```bash
npm install
npx prisma db push          # applies schema to DATABASE_URL (db/custom.db)
npx tsx prisma/seed.ts       # seeds the ShreeForge demo company
npx tsx scripts/seed_flow.ts  # departments + PE/DH/operator flow + drawing PDFs
npx tsx scripts/seed_upgrade.ts  # machines, processes, notifications, customer material, vendor bills
npm run dev                  # http://localhost:3000
```

Demo accounts (seeded):

| Email | Password | Role |
| --- | --- | --- |
| admin@shreeforge.example.com | forge123 | ADMIN |
| manager@shreeforge.example.com | manager123 | MANAGER |
| staff@shreeforge.example.com | staff123 | STAFF |
| hsn.staff@shreeforge.example.com | hsn123 | STAFF with HSN approval access |
| pe.rahul@shreeforge.example.com | engineer123 | PROJECT_ENGINEER |
| dh.suresh@shreeforge.example.com | dept123 | DEPARTMENT_HEAD (Machining) |
| dh.prakash@shreeforge.example.com | dept123 | DEPARTMENT_HEAD (Fabrication) |
| op.ganesh@shreeforge.example.com | operator123 | OPERATOR (Machining) |
| op.kiran@shreeforge.example.com | operator123 | OPERATOR (Machining) |
| op.mahesh@shreeforge.example.com | operator123 | OPERATOR (Fabrication) |

## Modules

- **Dashboard** — KPIs, attention required (overdue invoices, low stock), pending actions, quick links, recent activity
- **Global search & shortcuts** — Ctrl/⌘+K command palette searches every record type and page; `g`+letter navigation; `?` shortcut sheet; quick-create menu in the top bar
- **Notifications** — bell with unread count (30 s poll), per-user feed: drawing assignments, assignment completions, PO approvals, leave requests
- **Selling** — parties, quotations (→ convert to sales order), sales orders, GST invoices (CGST/SGST vs IGST by party state), dispatch challans, sales returns, **back orders** (auto-created on short dispatch, fulfil/cancel)
- **Purchasing** — purchase orders with submit/approve flow, goods receipts (GRN) with accept/reject, **vendor bills** (post → Dr Stock+Input GST / Cr Creditors; pay → vendor payment voucher), purchase returns, **purchase suggestions** (min-stock reorder list with last rate & vendor → one draft PO per vendor)
- **Inventory** — items, warehouses, movement-based stock ledger (running balance, no negative stock), stock entries, **customer material** (customer-owned stock on its own ledger — never touches item stock; negative balance forbidden), **HSN approvals** (item created without an HSN raises a task: anyone proposes from the dropdown, only the Admin or a user granted HSN approval access approves it onto the item — item edit also routes through the queue; weekly reminder)
- **Accounting** — chart of accounts, balanced double-entry journals (auto-posted on invoice issue / payment / GRN accept / vendor bill post / vendor payment), payments with ERPNext-style multi-invoice allocation, expenses (UTech register + GL posting), reports: general ledger, trial balance, P&L, party ledger with aging & credit-limit, **receivables aging (0-30/31-60/61-90/90+ by party)**, **GST Returns & Exports** — GSTR-1 / GSTR-3B draft JSON, per-invoice e-invoice INV-01 JSON, Tally XML masters + sales vouchers and optional direct push to a private-LAN Tally listener
- **Manufacturing** — BOMs, **machines & processes masters** (retire-not-delete, autocomplete on jobcard operations), jobcards with operation-level task progress, production batches, **projects register** (groups jobcards by project number), quality checks, jobwork challans; scheduling board (2-week jobcard view, machine load, today's batches)
- **Analytics** — sales (12-month revenue, top customers/products, pipeline), inventory (value by category, ABC classes, reorder list, movement volume), production (planned vs produced, scrap, WIP, machine & department load) — all dependency-free SVG charts
- **Printing** — GST tax invoice, quotation, jobcard and **quality certificate** print views (`/…/print`) with amount-in-words (Indian crore/lakh), A4 layout, Print/Save-as-PDF button
- **Every list** — search box, pagination and one-click **CSV export** of the filtered rows
- **Setup** — number-series screen: view and forward-set every document sequence (INV-26-00013 → …)
- **Dispatch lifecycle** — DRAFT → DISPATCHED (stock OUT + order/invoice coverage guards) → DELIVERED; CANCEL restores stock and the sales order; driver, phone and e-way bill fields
- **Project assignment flow (UTech)** — jobcards carry an assigned operator + project engineer, drawing PDFs in four categories, and a PE → Department Head → Operator delegation chain (see below)
- **Workflow approvals** — one inbox (/approvals) for purchase orders, leave requests and quality results
- **RBAC** — a six-role permission matrix (lib/permissions.ts) drives the sidebar AND the API read/write gates; see Settings → Permission matrix. Operators/PEs are row-scoped on jobcards.
- **HR & CRM** — employees, departments, leave approvals, leads pipeline
- **Tools** — metal weight & price calculator (round/hex/square bar, pipe, plate, tube, ring, angle)

## The UTech assignment & drawing flow

```
Project Engineer creates jobcard (project/drawing/assembly no., operator, engineer)
      │ uploads drawing PDFs: ASSEMBLY / SUBASSEMBLY / SUBPART / GENERAL
      ▼
Assignment (whole PDF or selected pages/ranges, e.g. 1, 3-5)
      │  PE may hand drawings ONLY to a Department Head
      ▼
Department Head  ── delegates only their incoming pages within own department ──▶  Operator
      │  status: ASSIGNED → IN_PROGRESS → COMPLETED
      │  assigner can REOPEN (back to work) or CANCEL
      ▼
Operator works: checklist (6 fixed items), work status, notes,
      │  starts & completes drawing assignments with remarks
      ▼
Jobcard completion is gated: production must be recorded AND
every drawing assignment must be closed first
```

- Role dashboards: `/my-work` (operator), `/my-projects` (PE), `/department` (DH), `/departments` (master)
- Row-level access: Operators/PEs see only their assigned/engineered jobcards; Department Heads see only jobcards and drawing files assigned to their department (server-enforced, including direct URLs and file downloads)
- Files live on local disk under `uploads/` with UUID names, streamed through an auth-gated endpoint (`/api/attachments/file/:id`), downloads use a server-sanitized filename
- Assignment records retain the parent delegation link, reject overlapping page allocations, and prevent a manager/engineer/Department Head from closing parent work while delegated work remains open. See [`docs/PROJECT_ASSIGNMENT_AND_TALLY.md`](docs/PROJECT_ASSIGNMENT_AND_TALLY.md) for the full flow and Tally LAN setup.

## Architecture

- Next.js 16 (App Router, TypeScript) + Tailwind CSS
- Prisma + SQLite (port the DATABASE_URL to MySQL for production — the schema is production-shaped with Decimal money/qty columns)
- One catch-all REST dispatcher (`src/app/api/[...path]/route.ts`) with document services
- Business rules in `src/lib`: `numbering` (race-free doc numbers), `tax` (GST split), `stock` (single-door movement ledger), `journal` (balanced GL posting)
- JWT cookie auth with roles (ADMIN/MANAGER/STAFF); bcrypt passwords

## Stock discipline (audited from UTech ERP)

A purchase order never moves stock; an accepted GRN brings stock IN. Invoices and payments never reduce stock; dispatch does. Production completion posts finished goods IN and consumes materials. Every mutation writes one StockLedger row with a running balance and cannot go negative.
