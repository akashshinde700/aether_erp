# Lastrivon ERP

**Smart Manufacturing Suite** — a clean-room ERP for ShreeForge Industries (Pune), synthesised from a full audit of UTech ERP (`akashshinde700/utech`), ERPNext (`frappe/erpnext`), and the Mapsoft ERP live demo. See `../download/Lastrivon_ERP_Audit_Report.docx` for the audit and adoption matrix.

## Run

```bash
cp .env.example .env
# Set a random 32+ byte JWT_SECRET in .env (e.g. `openssl rand -base64 36`)

npm ci
npm run db:generate          # generates the Prisma client
npm run db:migrate:deploy    # applies prisma/migrations/ to DATABASE_URL
npm run db:seed              # unified demo seed (COA, masters, txns, flow users, PDF fixtures)
npm run dev                  # http://localhost:3000
```

> **Security notice:** `prisma/seed.ts` creates local-development/test fixture accounts only and refuses to run when `NODE_ENV=production` (unless `ALLOW_DEMO_SEED=true` is explicitly set for staging). Override default seed passwords via `SEED_*_PASSWORD` environment variables (see `.env.example`). Never deploy a seeded demo database to production; provision unique operator credentials instead.

## Verification commands

```bash
npm run typecheck    # tsc --noEmit
npm run lint         # eslint .
npm test             # node --import tsx --test tests/*.test.ts tests/*.test.mjs
npm run test:pwa     # PWA manifest/SW/security checks
npm run build        # production Next.js build
```

## Modules

- **Dashboard** — KPIs, attention required (overdue invoices, low stock), pending actions, quick links, recent activity
- **Global search & shortcuts** — Ctrl/⌘+K command palette searches records and pages; `g`+letter navigation; `?` shortcut sheet; quick-create menu in the top bar
- **Notifications** — bell with unread count (30 s poll), per-user feed: drawing assignments, assignment completions, PO approvals, HSN reminders
- **Selling** — parties, quotations (→ convert to sales order), sales orders, GST invoices (CGST/SGST vs IGST by party state, discounts & round-off), dispatch challans, sales returns, **back orders** (auto-created on short dispatch, fulfil/cancel)
- **Purchasing** — purchase orders with submit/approve flow, goods receipts (GRN) with accept/reject (posts `Dr 1300 Stock in Hand / Cr 2110 GRN Clearing`), **vendor bills** (post clears `2110 GRN Clearing` for linked GRNs and books `1305 Input GST` against `2100 Sundry Creditors`; pay records vendor payment voucher), purchase returns, **purchase suggestions** (min-stock reorder list → draft PO per vendor)
- **Inventory** — items, warehouses (incl. `WH-BAY` Shop Floor Bays), movement-based stock ledger (running balance, no negative stock), stock entries, issue slips, **customer material** (customer-owned ledger separate from item stock; negative balance forbidden), **HSN approvals** (DB-fresh `canApproveHsn` grant or `ADMIN` required; item edits by non-approvers route into `HsnTask`)
- **Accounting** — chart of accounts (incl. `1005 Cash in Hand`, `2110 GRN Clearing`, `5790 Round Off`, expense accounts), balanced double-entry journals (auto-posted atomically inside transactions), payments with multi-invoice allocation, expenses (splits `taxAmount` to `1305 Input GST`, routes `CASH` to `1005`), reports: general ledger, trial balance, P&L, party ledger with aging & credit limit, **receivables aging (0-30/31-60/61-90/90+ by party)**, **GST Returns & Exports** (GSTR-1 / GSTR-3B draft JSON, per-invoice e-invoice INV-01 JSON, Tally XML masters + sales vouchers and optional private-LAN direct push)
- **Manufacturing** — BOMs, **machines & processes masters** (retire-not-delete), jobcards with operation-level task progress, production batches, **projects register**, quality checks, jobwork challans, scheduling board (2-week jobcard view, machine load, open batches)
- **Analytics** — sales, inventory, and production dashboards with dependency-free SVG charts
- **Printing** — GST tax invoice (incl. discount & round-off), quotation, jobcard, and **quality certificate** print views (`/…/print`) with Indian-numbering amount-in-words and A4 layout
- **Every list** — search box, pagination, and one-click **CSV export** (with spreadsheet formula-injection neutralization)
- **Setup** — company profile, **number series** forward-set screen, users & HSN approval grants, departments, permission matrix view
- **Dispatch lifecycle** — `DRAFT → DISPATCHED` (stock OUT + order/invoice coverage guards) `→ DELIVERED`; `CANCEL` restores stock and sales-order dispatched quantities
- **Workflow approvals** — unified inbox (`/approvals`) for purchase orders and quality checks (gated to `ADMIN`/`MANAGER`)
- **RBAC** — seven-role static permission matrix (`src/lib/permissions.ts`: `ADMIN`, `MANAGER`, `STAFF`, `PROJECT_ENGINEER`, `DEPARTMENT_HEAD`, `OPERATOR`, `VENDOR`) enforced in Next.js 16 `src/proxy.ts`, every RSC page via `requirePageAccess()`, and the API dispatcher via `authorizeRoute()`. Jobcards and attachments are row-scoped server-side.
- **CRM** — leads pipeline with status progression (`NEW → CONTACTED → QUALIFIED → PROPOSAL → WON/LOST`). HR (employees/leave) removed by owner decision 2026-12-21
- **Tools** — metal weight & price calculator

## The assignment & drawing flow

```
Project Engineer creates jobcard (project/drawing/assembly no., operator, engineer)
      │ uploads drawing PDFs: ASSEMBLY / SUBASSEMBLY / SUBPART / GENERAL
      ▼
Assignment (whole PDF or selected pages/ranges, e.g. 1, 3-5)
      │  PE may hand drawings ONLY to a Department Head
      ▼
Department Head  ── delegates only their incoming pages within own department ──▶  Operator
      │  status: ASSIGNED → IN_PROGRESS → COMPLETED
      │  assigner can REOPEN or CANCEL
      ▼
Operator works: checklist (6 fixed items), work status, notes,
      │  starts & completes drawing assignments with remarks
      ▼
Jobcard completion is gated: production must be recorded AND
every drawing assignment must be closed first
```

- Role dashboards: `/my-work` (operator), `/my-projects` (PE), `/department` (DH), `/departments` (master)
- Files are validated by extension, MIME type, magic bytes, and size, stored on local disk under `uploads/` with UUID names, and streamed through an auth- and row-scoped endpoint (`/api/attachments/file/:id`).
- See [`docs/PROJECT_ASSIGNMENT_AND_TALLY.md`](./docs/PROJECT_ASSIGNMENT_AND_TALLY.md) for the full delegation rules and Tally LAN setup.

## Architecture

- Next.js 16 (App Router, TypeScript) + React 19 + Tailwind CSS 4
- Prisma 6 + SQLite with versioned migrations under `prisma/migrations/` (use `Decimal` money/qty columns; keep `prisma/schema.prisma` ready for PostgreSQL/MySQL migration if scaling beyond single-node SQLite)
- Thin catch-all REST dispatcher (`src/app/api/[...path]/route.ts`) delegating to typed domain modules under `src/server/api/` (`rbac`, `helpers`, `reports`, `attachments`, `assignments`, `documents`, `actions`, `masters`, `misc`) with `zod` request validation (`src/lib/validation.ts`)
- Core domain helpers in `src/lib/`: `auth` (HS256 JWT + DB-fresh lookup + origin check), `rate-limit`, `permissions`, `scoping`, `numbering`, `tax`, `stock`, `journal`, `notify`, `checklist`, `attachments`, `csv`, `words`, `gst-tally`
- Auth: `HS256` JWT HttpOnly cookie across all 7 roles with bcrypt password hashing, per-IP/email login rate limiting (unspoofable in direct deployments — see `TRUST_PROXY` in `docs/OPERATIONS.md`), and nonce-based CSP headers
