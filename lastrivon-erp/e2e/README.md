# Browser E2E checks

These scripts operate on a real ERP instance and create business records. Run only against a disposable seeded database, never a developer or production database. The business flow has mutations and is not safe to re-run against valuable data.

## Setup

1. Follow the root README to install dependencies, generate Prisma Client, apply migrations and seed a disposable database.
2. Start the app at `http://localhost:3100` (or set `BASE_URL`). Install a compatible Playwright browser with `npx playwright install chromium` on a machine with browser-download access.
3. Export test-user credentials from a local secret manager or shell. Do not commit them or paste them into reports:

```sh
export BASE_URL=http://localhost:3100
export TEST_USERS='[["admin@shreeforge.example.com","<disposable password>"],["manager@shreeforge.example.com","<disposable password>"],["staff@shreeforge.example.com","<disposable password>"],["pe.rahul@shreeforge.example.com","<disposable password>"],["dh.suresh@shreeforge.example.com","<disposable password>"],["op.ganesh@shreeforge.example.com","<disposable password>"]]'
node e2e/sweep.mjs
node e2e/pages-http.mjs   # zero-dependency HTTP variant of the same sweep
```

The sweep visits every app route per supplied role, captures console/page exceptions and HTTP 5xx responses, and reports redirected routes separately. Review the denied-route list against the current permission matrix; a redirect can be an expected role gate, so never interpret a raw denied count as a failure or proof of correct authorization.

For the login/logout session smoke check, provide all seven role accounts as JSON and run `node e2e/auth.mjs`. The check signs in, opens protected Home, signs out, confirms protected navigation returns to Login, verifies the seeded Operator is denied invoice API access but can read items, checks 10-row pagination and the mobile collapsible navigation as Admin, and verifies the real service worker's generic offline fallback in Chromium. A role fails on any page error, any browser console error and any same-origin HTTP response of 400 or more, except during the deliberate offline part (the service worker then answers 503 for assets it has not cached); the Operator's API probes go through `page.request`, which fires no page events, so their expected 403 does not count:

```sh
export TEST_USERS='[["admin@example.test","<password>"],["manager@example.test","<password>"],["staff@example.test","<password>"],["engineer@example.test","<password>"],["department-head@example.test","<password>"],["operator@example.test","<password>"],["vendor@example.test","<password>"]]'
node e2e/auth.mjs
```

For the quote-to-cash/procure-to-pay mutation flow, export dedicated accounts first:

```sh
export E2E_ADMIN_EMAIL=admin@shreeforge.example.com E2E_ADMIN_PASSWORD='<disposable password>'
export E2E_ENGINEER_EMAIL=pe.rahul@shreeforge.example.com E2E_ENGINEER_PASSWORD='<disposable password>'
export E2E_DH_EMAIL=dh.suresh@shreeforge.example.com E2E_DH_PASSWORD='<disposable password>'
export E2E_OPERATOR_EMAIL=op.ganesh@shreeforge.example.com E2E_OPERATOR_PASSWORD='<disposable password>'
node e2e/flow.mjs
```

The flow ends by closing its jobcard through the "Ready to complete?" gate: every operation is started and completed, the 2 rejected bodies go through a linked rework batch (good quantity reaches 50 of 50), the department head submits the drawing assignment, the project engineer approves it, and Admin presses **Complete project**.

The sweeps discover routes from `src/app`; both scripts stop early if a required hub/module page (CRM, Sales, Purchase, Inventory, Manufacturing, Accounting, Delivery Challans, Requisitions, Processes, My Work, Department, BOMs, Items, Parties) is no longer discovered.

Use `node e2e/flow.mjs <step-id>` to resume only when the referenced records/state already exist and are known-good. `CONTINUE=1` keeps going after an error for diagnostics; later steps may depend on failed state. Preserve and inspect screenshots/logs before changing the business workflow. `_fields.mjs` is an ad-hoc recording helper and needs the same admin environment variables.

## Round-3 controls flow

`e2e/flow-round3.mjs` checks the round-3 approval rights, gates and pages. Run it after `e2e/flow.mjs`, on the same disposable seeded database. It needs a STAFF login as the grant user, on top of the admin and engineer logins:

```sh
export E2E_ADMIN_EMAIL=admin@shreeforge.example.com E2E_ADMIN_PASSWORD='<disposable password>'
export E2E_STAFF_EMAIL=staff@shreeforge.example.com E2E_STAFF_PASSWORD='<disposable password>'
export E2E_ENGINEER_EMAIL=pe.rahul@shreeforge.example.com E2E_ENGINEER_PASSWORD='<disposable password>'
node e2e/flow-round3.mjs            # or: node e2e/flow-round3.mjs <step-id>, CONTINUE=1 for diagnostics
```

What it does:

- **Flags.** Admin saves the current flags, then uses `PUT /api/controls` to turn on quotation approval, indent-for-PO, PO maker-checker, BOM approval, work-order release, operation sequence, QC gate, dispatch inspection, three-way match and project approval. It also turns off the release material/schedule checks, auto-indent, auto-project and the production-variance journal. A `finally` block puts back every flag it touched, even when a step fails. It also checks that the grant user gets 403 from `PUT /controls`.
- **Approval rights.** Admin applies personas through `POST /api/user-grants/persona`: Purchase Manager for the staff login, Production Manager and Project Manager for the engineer. A persona whose rights the user already holds (the demo seed sets these up) is left alone. So that the apply and revoke paths are exercised every time, the step then applies a persona whose rights the engineer lacks (QC Manager unless he holds it), checks that every right of that persona was added, revokes the added rows at once with `DELETE /api/user-grants/:id` and checks they are gone. The `finally` block revokes only the grant rows the run added (it reads them from `rows` of `GET /api/user-grants`; `grants` there lists the right definitions) and puts back an APPROVE_PO limit that a persona reset.
- **Business flow.** All records are fictional and carry the run suffix (`E2E_RUN_ID` reuses one). Both run items are `qcRequired`. Mutations go through the JSON API with each user's own session:
  1. Admin creates a BOM (a draft under BOM approval) and submits it; the engineer approves it.
  2. Admin raises an indent; the staff user approves it.
  3. Admin creates a PO from the indent line (a PO line without its indent line gets 422) and submits it. The PO orders the whole indent, so `GET /api/requisitions/:id` must show it ORDERED. The engineer can read POs but has no PO right (403); the staff user approves it.
  4. The GRN of the casing gets its inward QC on create; acceptance gets 409 until the QC passes, then the GRN is accepted into the run's RM store.
  5. A vendor bill is matched line by line to the GRN line and posted under the three-way match; its match view loads.
  6. A quotation cannot be approved before it is sent, nor converted before the customer's approval (409). It is then approved, credit-checked and converted; the order is confirmed inside the customer's 8 lakh limit.
  7. Admin creates the order's project and submits it. While it waits, a work order for the order line gets 409; the staff user gets 403 on approval; the engineer approves it.
  8. The work order (order line, so the order's project) cannot book output before release (409); the engineer releases it, which raises its material requirement and reservation. The step fails unless `GET /api/material-requirements?jobcardId=…&status=ALL` lists the work order's requirement and `GET /api/stock-reservations?status=ALL&refType=MATERIAL_REQUIREMENT&refId=…` lists a reservation of it; the pages step renders exactly those two records.
  9. The second operation is refused before the first is completed; both are then booked and completed.
  10. Material is issued to the bay against the work order. Production consumes it from the bay and completes into QC hold; the FG gate QC passes and releases the pumps to the run's FG store.
  11. The dispatch is refused until its inspection is recorded, then dispatched.
  12. An invoice is created from the dispatch and issued; a second invoice from the same dispatch gets 409.
  13. A customer receipt settles the invoice (status PAID).
  14. A draft stock transfer is created for the detail pages and cancelled afterwards (the cancel needs a reason).
- **Reading state.** The API has no generic detail GET for documents (`GET /api/purchase-orders/:id`, `/grn/:id`, `/sales-orders/:id`, `/jobcards/:id`, `/dispatch/:id` and `/invoices/:id` answer 404), so the script reads ids and statuses from the list endpoints and the round-3 views (`/sales-orders/:id/fulfilment`, `/grn/:id/qc-status`, `/dispatch/:id/inspection`, `/production/:id/qc-status`). `tests/rbac-round3.test.ts` checks that every API path the script calls is a declared route.
- **Pages.** Admin renders every round-3 page: the action centre, stock transfers, reservations, availability, material requirements, the new reports, pending receipts, pending QC, rejections, the planner, project costing, the workflow/approvers/bank/books/valuation/audit settings, approvals, and the detail pages of the records the run created (warehouse, transfer and its edit form, material requirement, reservation, project and its cost sheet, the edit and revise forms of the converted quotation, and the documents round 3 changed). Each page must show a heading in `main` with no error page and no redirect. Any 5xx answer or page error from any session fails the run.

The flow never locks the books. At the end it reads `GET /api/books/status` and warns if a lock is set. Failure screenshots go to `e2e/fail-r3-<step>.png`.

## Deep Hinglish run (26 Dec 2026)

`deep-run-screenshots.mjs` captures the key screens (login, dashboard, CRM, parties, items,
quotations, sales orders, invoices, jobcards, production, quality, trial balance, GST returns,
purchase orders, GRN as Admin and the vendor portal as VENDOR) into
`../../download/playwright-deep-run-2026-12-26/` — evidence for `docs/HINGLISH_DEEP_GUIDE.md`:

```sh
BASE_URL=http://localhost:3000 CHROME_PATH=/path/to/chromium node e2e/deep-run-screenshots.mjs
```

That run's results (production `next start`): `auth.mjs` 7/7 roles PASS, `flow.mjs` **63/63 steps
PASS** (quote-to-cash, procure-to-pay, plan-to-produce incl. the PE→DH→Operator drawing chain and
project completion), `npm test` 968 pass / 0 fail. Two harness fixes came out of it:
`auth.mjs` now waits for the VENDOR `/home`→`/vendor-portal` redirect to settle before the
Sign-out click (it raced the navigation), and `lib.mjs` `go()`/`login()` use a 90s navigation
budget because `next dev` cold-compiles (`/reports/party-ledger` blew the 30s default).

## What these checks do not certify

- Redirect checks do not equal a formal expected-access matrix; audit each role/action against `src/lib/permissions.ts` and API authorization.
- A passing route navigation does not prove every form validation, mutation, row scope, accounting entry or stock postcondition.
- Browser/device PWA installation, offline navigation and mobile accessibility need a browser/device run; Node service-worker tests are not a substitute.
- Tests should not use public demo passwords. Use disposable, unique credentials and destroy the test database after the run.
