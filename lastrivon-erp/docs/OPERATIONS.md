# Operations & Deployment Guide

This guide covers environment configuration, database migrations, reverse-proxy setup, backups, attachment storage, and known dependency advisories for **Lastrivon ERP**.

## 1. Environment variables

Requires **Node.js `>=22.5`** (used by the built-in `node:sqlite` migration test suite and `process.loadEnvFile` in `prisma.config.ts`). Copy `lastrivon-erp/.env.example` to `lastrivon-erp/.env` (never commit `.env`):

| Variable | Required | Description |
| --- | --- | --- |
| `DATABASE_URL` | Yes | SQLite URL (e.g. `file:/var/lib/lastrivon/erp.db`). Relative paths resolve from `prisma/`. |
| `JWT_SECRET` | Yes (prod) | Random secret of **at least 32 UTF-8 bytes** (`openssl rand -base64 36`). Startup throws in production if missing or shorter than 32 bytes. |
| `APP_ORIGIN` | Recommended | Canonical public origin (e.g. `https://erp.example.com`) for strict redirect and Origin checks behind a proxy. |
| `TRUST_PROXY` | Behind proxy only | Set `true` when a reverse proxy owns `x-forwarded-for` / `x-real-ip`. When unset, those headers are stripped at the socket boundary so clients cannot spoof the IP used by the login rate limiter. |
| `TALLY_ENDPOINT` | No | Private-LAN Tally HTTP listener URL (e.g. `http://192.168.1.20:9000`). Must be a private/loopback IP/host with no credentials; redirects are blocked. |
| `APP_BUILD_ID` | No | Optional version string used to rotate the PWA service worker cache (`/api/pwa/sw`). |
| `SEED_*_PASSWORD` | No | Overrides default fixture passwords during `npm run db:seed` (local/staging only). |

## 2. Database migrations & seeding

Lastrivon ERP uses versioned Prisma migrations under `prisma/migrations/`.

- **Fresh or production deploy:**
  ```bash
  cd lastrivon-erp
  npm run db:generate
  npm run db:migrate:deploy
  ```
- **Local development with demo data:**
  ```bash
  npm run db:seed
  ```
  `prisma/seed.ts` wipes all 73 tables in foreign-key order, creates the balanced ShreeForge Industries demo dataset, copies sample drawing PDFs from `prisma/fixtures/uploads/` into `uploads/`, and syncs all `NumberSequence` rows. It refuses to run in `NODE_ENV=production` unless `ALLOW_DEMO_SEED=true`. (`tests/seed-smoke.test.ts` runs migrations + seed against a fresh temp database on every `npm test`.)
- **SQLite pragmas:** ensure the database file resides on reliable local storage (not NFS) and run regular online backups (see Section 5). Enable WAL mode (`PRAGMA journal_mode=WAL;`) when deploying for concurrent readers/writers.

## 3. Reverse proxy & TLS

Terminate TLS at a reverse proxy (Caddy, Nginx, or Traefik) in front of `next start -H 127.0.0.1 -p 3000`. Session cookies are always `HttpOnly` and `SameSite=Lax`; the `Secure` flag is set only when the browser reached the app over HTTPS (`APP_ORIGIN=https://…`, an `https://` request URL, or `X-Forwarded-Proto: https` from the TLS-terminating proxy) — a plain-HTTP factory-LAN deployment keeps the cookie usable while still refusing to send it cross-site. In production (`NODE_ENV=production`), `src/proxy.ts` (Next.js 16 proxy convention) adds a strict nonce-based CSP with `upgrade-insecure-requests`. State-changing API routes (`POST`, `PUT`, `DELETE`) also enforce same-origin CSRF verification (`Origin` and `Sec-Fetch-Site` via `checkSameOrigin` in `src/lib/api.ts`) against `APP_ORIGIN` / `Host` / `X-Forwarded-Host`.

Example minimal Caddy config (do **not** forward arbitrary query-controlled upstream ports such as `?XTransformPort`, as that creates an open proxy/SSRF vulnerability):

```caddyfile
erp.example.com {
    reverse_proxy 127.0.0.1:3000 {
        header_up Host {host}
        header_up X-Forwarded-Proto {scheme}
    }
}
```

## 4. Attachment storage

Uploaded PDF drawings and document attachments are stored under `lastrivon-erp/uploads/` using generated UUID filenames (the original filename is stored only as metadata and sanitized on download). Mount `uploads/` on a persistent volume and back it up together with the SQLite database. `uploads/*` is gitignored (only `.gitkeep` is tracked).

## 5. Backups & restore

Use SQLite's online backup command so active transactions are not corrupted:

```bash
sqlite3 /var/lib/lastrivon/erp.db ".backup '/var/backups/lastrivon/erp-$(date +%F-%H%M).db'"
tar -czf "/var/backups/lastrivon/uploads-$(date +%F-%H%M).tar.gz" -C /srv/lastrivon/lastrivon-erp uploads
```

To restore, stop the Node process, replace the `.db` file and `uploads/` directory, verify `PRAGMA integrity_check;`, and restart.

## 6. Rotating `JWT_SECRET` & user access

- Rotating `JWT_SECRET` immediately invalidates all active sessions (users must sign in again).
- Role changes, deactivation (`isActive = false`), and `canApproveHsn` grants take effect immediately without waiting for JWT expiry because `getFreshSessionUser()` re-reads the user record from the database on protected pages and API calls.
- Login is rate-limited per IP and per normalized email address (`src/lib/rate-limit.ts`). In direct (no-proxy) deployments, client-supplied `x-forwarded-for` / `x-real-ip` headers are stripped at startup by `src/instrumentation.ts`, so the per-IP limit cannot be spoofed; behind a reverse proxy set `TRUST_PROXY=true` so the proxy's forwarded headers are honored (the last XFF entry is used — the address your single proxy observed). If running multiple instances behind a load balancer, replace the in-memory store with a shared Redis/edge rate limiter.

## 7. Known dependency advisories

- **`prisma` / `@prisma/config` / `deepmerge-ts` / `effect` (via `prisma@6.19.3`)**: `npm audit` reports 4 high-severity (0 critical) advisories in the Prisma CLI's transitive dependencies (`devOptional: true` in `package-lock.json`; `npm audit --omit=dev --omit=optional` reports **0 vulnerabilities** for the production runtime). Their upstream fix moves to Prisma `7.x` (major version requiring driver adapters such as `@prisma/adapter-better-sqlite3` and native `node-gyp` compilation). The repository intentionally stays pinned to `6.19.3` for zero-native-build portability in constrained environments; evaluate upgrading to Prisma `7.x` on a host with a C++ toolchain (or when moving to PostgreSQL/MySQL with `@prisma/adapter-pg`).
