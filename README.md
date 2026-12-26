# Aether ERP — Lastrivon ERP Workspace

Clean-room manufacturing ERP for **ShreeForge Industries** (Pune), built with Next.js 16 (App Router), React 19, TypeScript, Tailwind CSS 4, Prisma 6, and SQLite.

The application lives in [`lastrivon-erp/`](./lastrivon-erp).

## Repository layout

| Path | Contents |
| --- | --- |
| `lastrivon-erp/` | Next.js ERP application, Prisma schema/migrations/seed, tests, and PWA assets |
| `lastrivon-erp/docs/` | Architecture, drawing/Tally workflow, PWA audit, and operations/deployment guides |
| `download/` | Generated `.docx` audit reports, charts, and archived browser test screenshots |
| `audit-evidence/` | Reference screenshots used by the audit reports |
| `scripts/` | Audit report generators (`.js`), live-server smoke/E2E scripts (`.sh`), and `e2e_business_flow.py` (quote-to-cash + procure-to-pay chain test) |
| `.github/workflows/ci.yml` | CI workflow (schema validate, migrate, seed, typecheck, lint, tests, build) |
| `repos/` | Reference-only git submodules (`playwright-mcp`, `utech`) — not required to install, build, test, or run the app; clone with `git clone --recurse-submodules` if you want them |

## Quick start

```bash
cp .env.example lastrivon-erp/.env
# Edit lastrivon-erp/.env and set a random 32+ byte JWT_SECRET (e.g. `openssl rand -base64 36`)

cd lastrivon-erp
npm ci
npm run db:generate
npm run db:migrate:deploy   # applies prisma/migrations/ baseline
npm run db:seed             # optional: seeds demo ShreeForge dataset + drawing PDF fixtures
npm run dev                 # http://localhost:3000
```

You can also invoke common commands from the repository root via the forwarding `package.json`:

```bash
npm run typecheck
npm run lint
npm test
npm run build
```

> **Note:** `npm run build` runs with `NODE_ENV=production`, so `lastrivon-erp/.env` must exist with a ≥32-byte `JWT_SECRET` first (see Quick start). Without it the build fails fast with `JWT_SECRET must be configured with at least 32 bytes in production`.

## Documentation

- **Hinglish deep guide (zero se pura flow) + audio walkthrough**: [`lastrivon-erp/docs/HINGLISH_DEEP_GUIDE.md`](./lastrivon-erp/docs/HINGLISH_DEEP_GUIDE.md) · [`hinglish-deep-guide/`](./hinglish-deep-guide/README.md) · launch video brief: [`brag-output/`](./brag-output/README.md)
- Application overview & module catalog: [`lastrivon-erp/README.md`](./lastrivon-erp/README.md)
- Operations, deployment, reverse proxy, backups & security: [`lastrivon-erp/docs/OPERATIONS.md`](./lastrivon-erp/docs/OPERATIONS.md)
- Project drawing delegation & Tally XML integration: [`lastrivon-erp/docs/PROJECT_ASSIGNMENT_AND_TALLY.md`](./lastrivon-erp/docs/PROJECT_ASSIGNMENT_AND_TALLY.md)
- PWA security & audit report: [`lastrivon-erp/docs/PWA_AUDIT_REPORT.md`](./lastrivon-erp/docs/PWA_AUDIT_REPORT.md)

## Security

- `lastrivon-erp/.env` is no longer tracked in Git. The `JWT_SECRET` value that was previously committed must be treated as **public** — rotate it on every deployed environment (generate a new one with `openssl rand -base64 36` and update the server's `.env`). Rotation also invalidates all existing session cookies, forcing a fresh login for every user.
- CI provides its own `DATABASE_URL` and `JWT_SECRET`, so nothing in the pipeline depends on the removed file. Local setup continues to work via `cp .env.example lastrivon-erp/.env`.
- The old secret remains visible in Git **history**; untracking only stops future checkouts. If the repository is shared beyond trusted developers, prefer rotating the secret (done above) over rewriting history.
