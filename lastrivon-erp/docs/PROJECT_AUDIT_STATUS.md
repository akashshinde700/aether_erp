# Lastrivon ERP audit — interim status

**Status: incomplete / blocked before browser and workflow execution.** This is a partial audit record, not a sign-off. The request was to use Microsoft's `playwright-mcp` to test and fully audit the ERP.

## Scope and safety

- Target project: `lastrivon-erp/` (not the repository-root starter app).
- Microsoft Playwright MCP source is available at `/home/user/aether_erp/repos/playwright-mcp`; its dependencies installed successfully. It is a browser-control MCP server, not an ERP-specific test suite; ERP workflows still need to be exercised explicitly.
- Existing shell E2E scripts under `/home/user/aether_erp/scripts/` were inspected, not run. They assume local server, fixed credentials/seed records, and mutate business data.
- The existing `/home/user/aether_erp/db/custom.db` is seeded and persistent; it was not modified. No isolated test DB was prepared.

## Checks performed

| Check | Result |
| --- | --- |
| `git diff --check` | Passed |
| `npm run lint -- --no-warn-ignored` | Failed: 281 errors and 74 warnings across the project. Examples include `no-explicit-any`, `react-hooks/immutability`, `react-hooks/set-state-in-effect`, and Next.js link rule violations. |
| `npm run build` | Production compilation completed, then TypeScript failed. There are numerous implicit-any diagnostics, in part because the generated Prisma client is still the uninitialized placeholder. |
| Prisma generate / schema validation | Not completed: Prisma engine download from `binaries.prisma.sh` was blocked by the environment's TLS/network restriction. |
| Browser / Playwright workflows | Not run: no browser executable/cache was present and no ERP server was running. |

## Confirmed security issue (conditional on deployment configuration)

**High — a known JWT signing secret is used whenever `JWT_SECRET` is unset.** Both `src/lib/auth.ts:6-8` (token signing/verification) and `src/middleware.ts:5-7` (page authorization) fall back to the literal `lastrivon-erp-dev-secret-change-in-production`. If a deployment omits `JWT_SECRET`, anyone who knows that public literal can mint a valid HS256 session token, including a token claiming the `ADMIN` role. This is a source-confirmed unsafe fallback; whether any live deployment is affected is unverified. Remove the fallback and fail startup when a strong secret is absent; also verify deployment secrets and rotate any secret used in a reachable deployment.

**Medium — session cookie lacks the `Secure` attribute.** `src/app/api/auth/login/route.ts:20-25` sets the session cookie `httpOnly` and `sameSite: "lax"`, but not `secure`; logout also clears the cookie without the attribute. If the production host accepts plain HTTP, browsers can send this session cookie over an unencrypted connection. Configure `secure: true` for production (while retaining an intentional local-HTTP development path) and enforce HTTPS/HSTS at the deployment edge. Deployment exposure is unverified.

## Not yet established

No authenticated browser session, API workflow, RBAC matrix, department boundary, assignment delegation, PDF page-selection, Tally export/sync, inventory/accounting reconciliation, or persistence behavior was tested. Do not interpret the checks above as passing those features. The `receivables-aging` TypeScript diagnostics and other source-level reports need re-evaluation after Prisma client generation, because the current placeholder client removes model typing and produces cascading diagnostics.

## Required to continue

1. Make a Prisma engine/client available and validate/generate against the current schema.
2. Create and seed a disposable isolated DB; never point exploratory scripts at `db/custom.db`.
3. Start the ERP against that DB, provide a compatible browser executable, and execute explicit workflows via Playwright MCP (login/logout, role access, assignments/delegation, document/PDF handling, core ERP CRUD, Tally path, and negative authorization cases).
4. Re-run build/lint after client generation; classify pre-existing versus regression findings and record reproducible results.
