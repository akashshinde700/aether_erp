# Lastrivon ERP — PWA implementation and audit report

> **Historical snapshot notice:** This report was recorded immediately after the initial PWA pass and before the subsequent full-repo remediation. The ESLint backlog (278 errors / 74 warnings), TypeScript/Prisma build errors, missing migration/CI setup, and lack of login rate limiting listed in Sections 7, 10, and 12 have since been resolved (0 ESLint errors/warnings, 0 TypeScript errors, `prisma/migrations` baseline, rate-limited auth, same-origin CSRF guard, Next.js 16 `src/proxy.ts`, `prisma.config.ts`, automated `node:test` suites, and passing GitHub Actions CI). Real-browser/device install, Lighthouse, and production TLS verification remain deployment-time checks. See [`OPERATIONS.md`](./OPERATIONS.md) for current deployment and dependency-advisory guidance.

**Status: PWA foundation implemented; historical snapshot retained for reference.** This report records what was changed and what could actually be verified in this environment. The existing ERP was extended in place; no new project or business database was created.

## 1. Existing architecture and PWA condition

- **Framework:** Next.js 16 App Router, React 19, TypeScript, Tailwind CSS 4, Lucide icons.
- **Application surface:** 109 `page.tsx` routes across login, dashboard, print and API areas; business areas include sales, purchasing, inventory, accounting, manufacturing, projects, HR/CRM, reports and settings. API routes consist of auth endpoints and a shared ERP route handler.
- **Data/auth:** Prisma 6 with a SQLite pilot schema; JWT HS256 session cookie (`lastrivon_session`), server-rendered pages, role permission matrix and middleware page gates.
- **Prior PWA state:** no manifest, service worker, install experience, offline fallback or web-push endpoints were present. The dashboard used a permanently visible 240px desktop sidebar and `h-screen` layout; mobile navigation was not provided.
- **Data safety constraint:** many ERP operations affect accounting, stock, payroll or order state. Generic offline queuing/draft persistence was not added because no idempotency/conflict protocol or safe draft classification exists in the current backend.

## 2. Issues addressed

1. Added install metadata, artwork, a dynamic-version service worker, offline fallback and install/update/network UI.
2. Service worker now deliberately excludes all API requests, HTML page responses, RSC/data responses, uploads and user records from Cache Storage.
3. Added small-screen navigation and viewport/safe-area behavior; wide tables are contained in horizontal scrollers rather than widening the page.
4. Removed demo passwords from the public landing/login screens and README.
5. Replaced the production JWT secret fallback with a fail-fast requirement for a 32-byte `JWT_SECRET`; added production-only `Secure` cookies, CSP with per-response script nonce, HSTS and no-store rules for APIs/authenticated pages.
6. Moved the Prisma CLI to devDependencies; npm audit still reports advisories for the Prisma 6 tool/config dependency graph (see below).

## 3. Implemented PWA features

- `public/manifest.webmanifest`: standalone display, scope/start URL, names, description, colors, orientation, shortcuts and any/maskable icon declarations.
- `public/icons/`: 192px/512px icons, 512px maskable icon, Apple touch icon and editable SVG source; custom multi-size favicon installed in both public and App Router metadata locations.
- `src/app/layout.tsx`: manifest, viewport-fit, theme color, Apple web-app metadata and global PWA runtime.
- `src/components/PwaRuntime.tsx`: online/offline state, installed detection, explicit `beforeinstallprompt` flow, manual instructions for unsupported/Safari browsers, update-available UI and user-confirmed update activation. The app does not auto-open the install prompt or request notification permission.
- `src/app/api/pwa/sw/route.ts`: serves the worker with a build-specific ID, no-store response, and `Service-Worker-Allowed: /`; uses `APP_BUILD_ID`, common CI commit variables, or `.next/BUILD_ID`.
- `public/sw.js`: versioned cache cleanup, user-confirmed skip-waiting, offline navigation fallback and cache-first behavior for immutable `/_next/static/` assets only.
- `src/app/offline/page.tsx`: generic non-sensitive offline message and a native retry link.
- No registration is attempted outside a secure context (HTTPS/localhost).

## 4. Offline behavior and data-integrity policy

**Implemented:** precaches the generic offline page, manifest and icons; caches hashed Next static assets after successful retrieval; network-first navigations fall back to the generic offline page; online/offline state is visible; old app cache versions are removed when a new worker activates.

**Intentionally not implemented:** cached ERP datasets, IndexedDB records, offline form drafts, queued business mutations, Background Sync and “success” messages before the server confirms. The worker never intercepts POST/PUT/PATCH/DELETE and never caches `/api/*`. Existing open tabs may still display their already-rendered content while disconnected, but that data is not written to persistent app storage. Transactions should be retried online and confirmed by the server.

## 5. Installation status

Manifest, icons, root-scope worker, explicit install prompt and browser-specific instructions are in place. The endpoints were verified over the local dev server, but a real Chrome/Android/Windows/Safari install prompt was **not browser-verified**. iOS relies on Safari’s Share → Add to Home Screen flow.

## 6. Responsive behavior

- Mobile: fixed brand/menu header, role-aware drawer with Escape handling/focus cycling/body scroll lock, quick bottom navigation for Home/My Work/Jobs/Alerts, touch-sized navigation and safe-area padding.
- Desktop: existing role-filtered sidebar remains; dashboard stays a viewport-height two-column application shell.
- Forms: small-screen inputs/selects/textareas use 44px minimum height and 16px type to avoid iOS auto-zoom.
- Tables: table content is constrained to an inner horizontal scroller on small screens; body horizontal overflow is clipped.
- Reduced-motion preference is honored; compact landscape hides bottom navigation to preserve usable height.
- **Verification limitation:** no real browser/device screenshots or viewport-by-viewport interaction test could run, so responsive layout is implemented but not certified across all listed devices.

## 7. Security changes and findings

### Changes

- `src/lib/auth.ts` and `src/middleware.ts` now reject production startup when `JWT_SECRET` is absent or shorter than 32 bytes. Development retains a clearly local-only fallback.
- Login/logout cookies are `HttpOnly`, `SameSite=Lax`, and `Secure` in production.
- Middleware applies a fresh CSP nonce to rendered pages, plus `frame-ancestors 'none'`, `object-src 'none'`, same-origin form/action and worker policies. Production gets HSTS; APIs and authenticated HTML use `Cache-Control: private, no-store`.
- Public PWA assets and `/offline` are available without authentication; protected ERP pages still redirect unauthenticated users to `/login`.
- No password, JWT, API secret or ERP data is placed in localStorage, IndexedDB, service-worker caches or the manifest.

### Remaining security work

- `npm audit` reports **4 high, 0 critical** advisories in the Prisma 6 CLI/config dependency tree (`prisma`, `@prisma/config`, `deepmerge-ts`, `effect`). A compatible fix points at a breaking Prisma major upgrade; it was not applied without a validated Prisma 7 migration.
- Deployment HTTPS termination was not verified. Set a strong unique `JWT_SECRET`, serve only over HTTPS, and confirm the production TLS edge honors the HSTS response.
- Seed/demo accounts and sample data exist in the repository’s demo setup. Removing their display from the public landing/login pages and README does not rotate already-seeded passwords; rotate or replace those credentials before production.
- No server-side rate limiting, push-subscription endpoints or VAPID configuration was added in this PWA task.

## 8. Push notifications

**Not implemented.** Existing in-app notifications remain unchanged. There are no VAPID keys, subscription model/migration, notification preferences or delivery worker in the current project, and Prisma generation is blocked in this sandbox. No permission prompt is shown, and no fake push-success UI was added. Production push requires a schema migration, authenticated subscription endpoints, VAPID secrets, expiration cleanup and event delivery integration.

## 9. Performance and UX

- Next App Router route splitting remains the project’s existing chunking model; font stack is system-local; generated icons are small PNGs; immutable hashed bundles use cache-first storage.
- Added online/offline, update-ready, install/help, empty offline and retry states; native navigation link allows retry without requiring client JS.
- No image conversion pipeline, database-query optimization or extra code-splitting refactor was justified by measured evidence in this task.
- **Lighthouse scores/Core Web Vitals:** not measured. No score is claimed.

## 10. Tests and measurements

| Check | Result |
| --- | --- |
| `npm run test:pwa` | **Passed: 6/6** Node tests for manifest/icon dimensions, shell-only precache, cache cleanup, API bypass, offline fallback, static bundle caching, and absence of hardcoded demo passwords. |
| Targeted ESLint on changed PWA/auth/layout files | **Passed** with no findings at the last targeted run. |
| Full `npm run lint -- --format json` | **Failed:** 278 errors and 74 warnings across 173 files, mostly existing `any`, hook and link rule findings. |
| `npm run build` | Next production compilation passed; TypeScript stage failed. Generated Prisma Client is still the uninitialized placeholder (`PrismaClient` missing), causing widespread follow-on implicit-any diagnostics. |
| `npx prisma generate --no-engine` | **Blocked:** Prisma attempted to fetch `schema-engine` from `binaries.prisma.sh`; TLS connection was unavailable. |
| HTTP endpoint checks via dev server | Manifest, `/api/pwa/sw`, `/offline`, `/login` returned 200; worker allowed `/` scope and substituted a build ID; unauthenticated `/home` redirected to `/login`; `/api/auth/me` returned 401 with no-store. Rendered HTML script nonces matched the CSP nonce. Demo passwords were absent from login HTML. |
| Playwright browser E2E / responsive screenshots | **Not run:** attempted Chromium package could not launch because system library `libnspr4.so` is absent. This blocks install prompt, service-worker lifecycle, actual offline mode, browser console/network, and viewport assertions. |
| Lighthouse | **Not run:** no working browser executable. |
| Existing business workflows | Not run; existing shell E2E scripts mutate data and no isolated seeded test DB was prepared. |

## 11. Files changed/created

- `next.config.ts`, `package.json`, `package-lock.json`
- `src/app/layout.tsx`, `src/app/globals.css`, `src/app/(dashboard)/layout.tsx`, `src/app/offline/page.tsx`, `src/app/login/page.tsx`
- `src/components/PwaRuntime.tsx`, `src/components/Sidebar.tsx`, `src/components/TopBar.tsx`
- `src/app/api/pwa/sw/route.ts`, `src/app/api/auth/login/route.ts`, `src/app/api/auth/logout/route.ts`
- `src/lib/auth.ts`, `src/middleware.ts`
- `public/manifest.webmanifest`, `public/sw.js`, `public/favicon.ico`, `src/app/favicon.ico`, `public/icons/*`
- `tests/pwa.test.mjs`

## 12. Production requirements and next actions

1. Generate/provision a unique 32-byte-or-longer `JWT_SECRET`; rotate demo credentials and do not deploy the seeded sample DB as a live tenant database.
2. Terminate TLS in the public-facing edge, enforce HTTPS/HSTS and test secure cookies on the deployed hostname.
3. Make Prisma engine binaries available, generate the client and validate/migrate against a disposable database; do not use the existing seeded `db/custom.db` for exploratory tests.
4. Install a browser with its OS runtime libraries; run Playwright installation, worker update, offline network interruption and responsive tests on Android/iOS/Desktop browser profiles.
5. Run Lighthouse and record measured scores; resolve the existing full-build TypeScript and ESLint backlog before production release.
6. If offline transactions or push are required, design idempotency/conflict policy and subscription schema/server infrastructure first; do not queue finance or stock mutations without those controls.
