# Lastrivon ERP — Hindi practical training production

**Status: SCRIPT / VERIFICATION DRAFT — not a finished training video.**

The current branch contains production-planning and disposable-UI verification tools, not a rendered 60-minute course. The older `demo-video/` recording is about 8:47 and must not be represented as this course.

## Non-negotiable release gates

1. Use the actual seven roles: `ADMIN`, `MANAGER`, `STAFF`, `PROJECT_ENGINEER`, `DEPARTMENT_HEAD`, `OPERATOR`, `VENDOR`.
2. Record the real ERP UI, not a slide-only presentation. Show cursor movement, zoom/highlight, module titles and chapter timestamps.
3. Cover every route and every exposed form/action, its permissions, validation, resulting status/data changes and common errors. Group related routes only when each route is still visibly demonstrated.
4. Test mutations only against a disposable seeded database. Never use or alter the developer's original `prisma/dev.db` for training recordings.
5. Separate verified working behavior, known incomplete behavior and unavailable integration. Do not invent Tally synchronisation, government e-invoice IRN generation, offline editing or a working Back Order Edit form.
6. Prepare and review the complete Hindi script before final narration/video generation. Narration uses simple Hindi with common English technical terms.
7. The draft `voice-00` selection is not approval of naturalness. The user explicitly rejected the earlier robotic narration (“audio AI se lag raha hai”). Audition `brag`, `OmniVoice` and `voicestudio` options and obtain approval of a natural Hindi sample before rendering the series.
8. Minimum final duration is 60 minutes; use 90–180 minutes where the verified content requires it. Do not shorten modules to meet a predetermined duration.
9. Verify final audio/video duration, chapter alignment, captions, cursor visibility, every login role, and every claimed action against captured evidence.

## Current evidence

- `source-inventory.json`: 118 routes, 128 component usages, 51 form/action usages, 25 component definitions and 75 models. PrintBar and inherited vendor-action routes are included; regenerate after ERP source changes.
- `plan/route-map.json` and `plan/route-coverage.json`: 38 modules, 118 unique primary routes, 60 related-route references and zero mapping errors. Modules 18–19 and 34–38 are cross-cutting only.
- `evidence/aether-course-flow-summary.json`: 141 source steps / 141 latest-passing, empty missing/failing/unknown arrays, six failed attempts retained and zero unexpected HTTP 5xx. This is not release approval.
- `evidence/aether-course-route-coverage.json`: 118/118 real-UI route templates visited; every-action certification remains false.
- `evidence/aether-course-action-coverage.json`: 179 uncertified inventory entries plus 12 scoped control reviews (seven verified-scoped, two verified-with-manual-gate, zero candidate-only, two incomplete-as-wired and one limited-as-wired); `releaseReady: false`.
- `evidence/aether-course-disposable-postconditions.json`: 14/14 scoped DB/file/original-hash checks passed after results 32–37. Result 37 changed no business table; its only DB addition was the expected ADMIN login audit event.
- `evidence/aether-course-vendor-action-postconditions.json`: 58/58 checks passed for one fresh four kg single-line VWO through results 38–42. Issue/delivery/submit/GRN quantities, stock, journal, selected guards and snapshot hashes were verified; other roles, multi-line/concurrency cases and fresh dispositions remain open.
- `evidence/aether-course-print-pdf-inspection.json`: eight PDFs parsed with expected text. Result 37 clicked all four actual PrintBar buttons and verified one native `window.print()` call plus print CSS for each; native-dialog completion and other-role review remain open.
- `evidence/aether-course-script-metrics.json`: current draft has 118 Hindi narration lines / 2,410 spoken whitespace tokens, an illustrative 18.5–21.9 minutes at 130–110 tokens/minute. This excludes directions/markup but is not measured audio, approved timing or a 60-minute course.
- `evidence/ui-inventory.readonly.json` and `evidence/detail-inventory.readonly.json`: sanitized read-only seven-role and detail/print crawls. Temporary `/tmp` captures are not release artifacts.
- `plan/verification-register.md`: authoritative current evidence, limitations and release gates. Offline notification page and TopBar bell are `incomplete-as-wired`; TopBar quick create is `limited-as-wired` to eight visible links.

The disposable server currently uses port 3101 and an external `/tmp/aether-course-test.db`. Canonical resume state contains session cookies and remains local-only. `training-video/runtime/` is Git-ignored; never commit its DB, credentials, cookies, screenshots or raw results. Role logins come from local `TRAINING_USERS_JSON`; disposable user creation/login additionally requires local `TRAINING_GENERATED_USER_PASSWORD`, with a runner preflight check before mutation. The tracked original `lastrivon-erp/prisma/dev.db` must never be the mutation target.

A `200` response alone is not proof of access: denied routes can redirect to `/home`, and VENDOR denied routes can render the Vendor Portal. Classify the final path, heading and body together. A visible button is not proof that the server permits its action. Likewise, a latest-passing evidence step can document an incomplete product function rather than certify it.

## Regenerate review artifacts

Run from the Git root after changing source or publishing new sanitized flow results:

```bash
node training-video/scripts/extract-source-inventory.mjs
node training-video/scripts/build-route-coverage.mjs
node training-video/scripts/summarize-flow-evidence.mjs
node training-video/scripts/audit-route-coverage.mjs
node training-video/scripts/audit-action-coverage.mjs
node training-video/scripts/generate-script-draft.mjs  # DRAFT ONLY; never approval; refreshes metrics
node training-video/scripts/generate-course-map.mjs
```

`audit-action-coverage.mjs --require-complete` intentionally fails while entries, scoped reviews, known limitations or scoped postcondition/PDF checks remain open. PDF inspection uses an external virtual environment and `scripts/requirements-pdf.txt`; `inspect-print-pdfs.py`, `verify-course-postconditions.py` and `verify-vendor-action-postconditions.py` document their inputs through `--help`. Generated PDFs, disposable DBs, snapshots and session state stay outside Git.

## Voice/tool assessment

- **brag**: useful for a short polished visual introduction/storyboard discipline, not for the required long practical course. Its standard workflow targets 15–25 seconds and Kokoro through Hyperframes; the user's longer duration is an explicit override, not a reason to use its default length. Do not let its launch-video style replace screen demonstration.
- **OmniVoice**: candidate for natural Hindi/voice-design or voice-clone experiments. Its documentation lists Hindi support and long-form chunking. Real model weights/runtime are not installed or validated in this environment; no quality claim is made. CPU generation may be slow and the documentation recommends substantial VRAM for practical use.
- **voicestudio / VoiceStudio**: candidate local OmniVoice runtime and audio-quality tooling. Checked-out GGUF files are zero-byte placeholders; build/download and real-model output remain unvalidated. Do not reuse the old Windows/CUDA-only scripts unchanged.

Tool selection must be based on an audible Hindi test, not repository names or documentation alone.

## Directory plan

- `scripts/`: reproducible source/UI inventory, bounded disposable-UI verification, PDF/postcondition checks and the unapproved Hindi draft generator/draft.
- `plan/`: 38-module course map, module contracts, route map/coverage and verification register.
- `evidence/`: sanitized screenshots, action before/after records and test results; keep credentials and private data out.
- `draft/`: explicitly unapproved voice/video experiments.
- `output/`: final rendered series only after all release gates pass.

No final file should be placed in `output/` until its module has passed the checklist in `plan/verification-register.md`.
