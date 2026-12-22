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

For the login/logout session smoke check, provide all seven role accounts as JSON and run `node e2e/auth.mjs`. The check signs in, opens protected Home, signs out, confirms protected navigation returns to Login, verifies the seeded Operator is denied invoice API access but can read items, checks 10-row pagination and the mobile collapsible navigation as Admin, and verifies the real service worker's generic offline fallback in Chromium:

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

Use `node e2e/flow.mjs <step-id>` to resume only when the referenced records/state already exist and are known-good. `CONTINUE=1` keeps going after an error for diagnostics; later steps may depend on failed state. Preserve and inspect screenshots/logs before changing the business workflow. `_fields.mjs` is an ad-hoc recording helper and needs the same admin environment variables.

## What these checks do not certify

- Redirect checks do not equal a formal expected-access matrix; audit each role/action against `src/lib/permissions.ts` and API authorization.
- A passing route navigation does not prove every form validation, mutation, row scope, accounting entry or stock postcondition.
- Browser/device PWA installation, offline navigation and mobile accessibility need a browser/device run; Node service-worker tests are not a substitute.
- Tests should not use public demo passwords. Use disposable, unique credentials and destroy the test database after the run.
