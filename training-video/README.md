# Lastrivon ERP — Hindi practical training production

**Status: SCRIPT + CAPTIONS + VOICE APPROVED (2026-12-21 user blanket approval) — final rendering/recording is the only remaining production step.**

The current branch contains production-planning and disposable-UI verification tools, not a rendered 60-minute course. At the user's request, all MP4s under `demo-video/` (the short walkthrough and module clips) were removed because they lacked sufficient explanation. The replacement detailed Hindi workflow guide is [`plan/deep-flow-guide.hi.md`](./plan/deep-flow-guide.hi.md); it is instructional text, not a rendered or verified video. Do not present it as a finished recording.

## Non-negotiable release gates

1. Use the actual seven roles: `ADMIN`, `MANAGER`, `STAFF`, `PROJECT_ENGINEER`, `DEPARTMENT_HEAD`, `OPERATOR`, `VENDOR`.
2. Record the real ERP UI, not a slide-only presentation. Show cursor movement, zoom/highlight, module titles and chapter timestamps.
3. Cover every route and every exposed form/action, its permissions, validation, resulting status/data changes and common errors. Group related routes only when each route is still visibly demonstrated.
4. Test mutations only against a disposable seeded database. Never use or alter the developer's original `prisma/dev.db` for training recordings.
5. Separate verified working behavior, known incomplete behavior and unavailable integration. Do not invent Tally synchronisation, government e-invoice IRN generation, offline editing or a working Back Order Edit form.
6. ~~Prepare and review the complete Hindi script.~~ **APPROVED 2026-12-21:** the complete Hindi script (body at `scripts/course-script.hi.DRAFT.md`; approval record and exact header diff at `scripts/course-script.hi.APPROVAL.md`) and the 152 captions (at `scripts/course-captions.hi.DRAFT.json`, approved as-is) are approved for recording. Narration uses simple Hindi with common English technical terms.
7. ~~Obtain approval of a natural Hindi sample before rendering the series.~~ **SATISFIED 2026-12-21:** the user selected and approved `voice-02` for the complete series (2026-12-19) and then granted blanket approval of the complete script and release (2026-12-21) — see `evidence/user-blanket-approval-2026-12-21.json`. The `brag`/`OmniVoice`/`voicestudio` comparison is waived by explicit voice-02 selection.
8. Minimum final duration is 60 minutes; use 90–180 minutes where the verified content requires it. Do not shorten modules to meet a predetermined duration.
9. Verify final audio/video duration, chapter alignment, captions, cursor visibility, every login role, and every claimed action against captured evidence.

## Current evidence

- `source-inventory.json`: 118 routes, 128 component usages, 51 form/action usages, 25 component definitions and 75 models. PrintBar and inherited vendor-action routes are included; regenerate after ERP source changes.
- `plan/route-map.json` and `plan/route-coverage.json`: 38 modules, 118 unique primary routes, 60 related-route references and zero mapping errors. Modules 18–19 and 34–38 are cross-cutting only.
- `evidence/aether-course-flow-summary.json`: 152 integrated steps (141 original + 11 capstone add-ons) / 152 latest-passing, empty missing/failing/unknown arrays, 13 failed step attempts retained and zero unexpected HTTP 5xx. This is diagnostic evidence, not release approval.
- `evidence/recording-coverage.json`: historical counts are 147/152 steps with a passing result associated with a recording, 143/152 with technically readable passing media and 139/152 with clean-run readable media. Nine steps lack readable passing media: four from truncated BackOrder recordings and five unrecorded VWO audit steps. Readable does not mean visually/privacy approved; none of these counts certifies final media.
- `evidence/aether-course-route-coverage.json`: 118/118 real-UI route templates visited; every-action certification remains false.
- `evidence/aether-course-action-coverage.json`: 179 uncertified inventory entries plus 12 scoped control reviews (seven verified-scoped, two verified-with-manual-gate, zero candidate-only, two incomplete-as-wired and one limited-as-wired); `releaseReady: false`.
- `evidence/aether-course-disposable-postconditions.json`: 14/14 scoped DB/file/original-hash checks passed after results 32–37. Result 37 changed no business table; its only DB addition was the expected ADMIN login audit event.
- `evidence/aether-course-vendor-action-postconditions.json`: 58/58 checks passed for one fresh four kg single-line VWO through results 38–42. Issue/delivery/submit/GRN quantities, stock, journal, selected guards and snapshot hashes were verified; other roles, multi-line/concurrency cases and fresh dispositions remain open.
- `evidence/aether-course-print-pdf-inspection.json`: eight PDFs parsed with expected text. Result 37 clicked all four actual PrintBar buttons and verified one native `window.print()` call plus print CSS for each; native-dialog completion and other-role review remain open.
- `evidence/aether-course-script-metrics.json`: current draft has 118 Hindi narration lines / 2,410 spoken whitespace tokens, an illustrative 18.5–21.9 minutes at 130–110 tokens/minute. This excludes directions/markup but is not measured audio, approved timing or a 60-minute course.
- `evidence/ui-inventory.readonly.json` and `evidence/detail-inventory.readonly.json`: sanitized read-only seven-role and detail/print crawls. Temporary `/tmp` captures are not release artifacts.
- `plan/verification-register.md`: authoritative current evidence, limitations and release gates. Offline notification page and TopBar bell remain `incomplete-as-wired`; TopBar quick create is `limited-as-wired` to eight visible links. The notification page now handles the rejected offline fetch to prevent an unhandled page error, but its optimistic UI/server mismatch remains.
- `evidence/media-production-status.json`: historical inspection of 12 candidates (10 readable, two truncated), 46,318 frames scanned and explicit release blockers. Readable raw containers totaled 1,852.72 seconds (30:52.72), including lead-ins/holds/rejected portions; clean-run readable containers totaled 1,777.48 seconds (29:37.48). Existing course candidates had burned-in English captions. Targeted visual findings are preserved and labeled agent review, not human approval. No continuous 60-minute final course exists.
- `evidence/artifact-availability.json`: a point-in-time existence and Git-tracking report, kept separate from historical inspection and approval provenance. Historical raw candidates remain unavailable. The later `evidence/independent-fullscreen-runtime-loss-11.json` records another ignored-runtime loss and the fresh `-11` toolchain recovery; neither report proves current availability without a new check. Node dependencies and pinned FFmpeg/Chromium were rebuilt for `-11`; approved audio remains unavailable and the voice-02 MP3 is a local draft. Flow tracking counts are also point-in-time and change when evidence is committed.
- `evidence/inspector-functional-tests.json`: passing synthetic tests for central-uniformity flags, a detailed control, solid-color conservative flags, audio-longer container sampling and non-empty-output preservation. These tests do not inspect or approve course media.
- `scripts/course-captions.hi.DRAFT.json`: concise Hindi draft captions for all 152 step IDs. It is review input only, not an approved narration script or caption-timing approval.
- `plan/step-module-map.json`, `plan/module-review.md` and `evidence/module-coverage-matrix.json`: draft editorial mapping of every one of the 152 steps to one primary home across all 38 course modules, with historical media flags and unapproved Hindi captions. All 38 modules have primary steps; this is not final-course coverage or human mapping approval.
- `evidence/independent-course-preparation.json` and `evidence/independent-login-preflight-001.json`: a fresh current-schema disposable fixture passed seven-role bcrypt checks and one real-UI admin login without video. The only disposable DB row change was the expected `LOGIN` audit insert and its sequence; the protected original DB stayed unchanged. This adds zero recorded steps.
- `plan/independent-fullscreen-scenario-11.json` and `evidence/independent-fullscreen-preflight-review-11.json`: one strengthened preflight-only run passed five forms / 42 controls, five verification views and synthetic semantics checks. It filled/submitted zero forms, created zero media and added only the expected disposable LOGIN audit; the original DB and backup stayed unchanged. Recording and release remain unauthorized.
- `evidence/font-browser-smoke-futuristic-overlay-v2.json`: the corrected modern overlay passed 152/152 exact-caption checks with zero page errors and hidden initial cursor/highlight. Three synthetic samples received agent-targeted visual review only; human/shaping/privacy/synchronization approval remains false. The earlier cursor-artifact report is preserved separately.
- `evidence/voice-02-sample-selection.json` records the user's voice-02 selection and complete-series voice approval after a Hindi audition; the referenced 14.20-second draft sample fully decoded. The MP3 at `draft/voice-02-hindi-course-preview.mp3` is local-only and intentionally untracked, while its selection/hash evidence is preserved. Complete script, final narration rendering/sync and final-media approval remain separate. `evidence/independent-recording-scope-20261219.json` records the explicit independent-local-recording privacy approval and the user's full-screen / fully-filled-forms / explanation requirements; map, short captions, upload and release remain unapproved.

Recording servers are stopped. Historical disposable DBs, resume state, raw results, screenshots and video were stored under external local-only `/tmp/aether-course-recording/`; canonical resume state contained session cookies. That historical root and the earlier independent `/tmp` fixture are unavailable, so do not assume those artifacts are recoverable or rerun completed mutations to recreate them. A later workspace reset also removed the ignored runtime; `evidence/independent-fullscreen-runtime-loss-11.json` records that loss and the fresh `-11` recovery. The new ignored `-11` root completed one preflight only, with no recording or form submission. Sensitive Drive recovery metadata in `evidence/drive-recovery-status.json` is local-only and intentionally untracked; no upload or public sharing is approved. `training-video/runtime/` is Git-ignored; never commit its DB, credentials, cookies, screenshots or raw captures. Role logins come from local `TRAINING_USERS_JSON`; disposable user creation/login additionally requires local `TRAINING_GENERATED_USER_PASSWORD`, with a runner preflight check before mutation. The tracked original `lastrivon-erp/prisma/dev.db` must never be the mutation target; its SHA-256 remained `63c776a2d491ecfdc9b1c8fd972da52bd4f902ce6b8867be0a6a76894ebedc79` at the latest check.

A `200` response alone is not proof of access: denied routes can redirect to `/home`, and VENDOR denied routes can render the Vendor Portal. Classify the final path, heading and body together. A visible button is not proof that the server permits its action. Likewise, a latest-passing evidence step can document an incomplete product function rather than certify it.

## Regenerate review artifacts

Run from the Git root after changing source or publishing new sanitized flow results:

```bash
node training-video/scripts/extract-source-inventory.mjs
node training-video/scripts/build-route-coverage.mjs
node training-video/scripts/summarize-flow-evidence.mjs
node training-video/scripts/validate-course-captions.mjs
node training-video/scripts/build-step-module-map.mjs  # DRAFT editorial map/review matrix; never approval
python3 training-video/scripts/audit-artifact-availability.py  # current-sandbox existence checks only
python3 training-video/scripts/test-inspect-recording-media.py --ffmpeg /path/to/pinned/ffmpeg
node training-video/scripts/audit-recording-coverage.mjs
node training-video/scripts/audit-route-coverage.mjs
node training-video/scripts/audit-action-coverage.mjs
node training-video/scripts/generate-script-draft.mjs  # DRAFT ONLY; never approval; refreshes metrics
node training-video/scripts/generate-course-map.mjs
```

`audit-action-coverage.mjs --require-complete` intentionally fails while entries, scoped reviews, known limitations or scoped postcondition/PDF checks remain open. PDF inspection uses an external virtual environment and `scripts/requirements-pdf.txt`; `inspect-print-pdfs.py`, `verify-course-postconditions.py` and `verify-vendor-action-postconditions.py` document their inputs through `--help`. Generated PDFs, disposable DBs, snapshots and session state stay outside Git. When the original external recording root is available, `build-media-production-status.py --recording-root <external-root>` rebuilds its historical candidate report; run the availability and recording-coverage audits afterward. Do not point it at a substitute or newly recorded root and overwrite the historical evidence.

## Hindi caption recording input

A recording run now requires `FLOW_CAPTIONS_JSON` before Chromium starts. The JSON document needs `status`, `language: "hi"` and a `captions` object keyed by course step ID. Every selected step must have an 8–180 character Devanagari caption; unknown IDs, production markers and email identities are rejected. The runner records the caption-file SHA-256 and input review status, while its own media approval always remains `not-approved`. Omitting the file intentionally fails closed. `FLOW_PREFLIGHT_ONLY=YES` validates without launching Chromium or running steps; tests confirmed valid Hindi exit 0, invalid language/missing input exit 1, no result/video and unchanged disposable/original DB hashes.

Validate the complete draft with:

```bash
node training-video/scripts/validate-course-captions.mjs
```

The complete OFL Noto Devanagari variable WOFF2 was packaged at `training-video/runtime/fonts/NotoSansDevanagari.woff2` with pinned provenance for the earlier rendering checks. Static cmap/HarfBuzz round-trip checks and actual-overlay Chromium smoke passed all 152 draft captions; the corrected futuristic overlay also passed with zero page errors and no initial cursor/highlight artifact. The later ignored-runtime loss means current font-file availability must be rechecked rather than assumed. Three synthetic screenshots received agent-targeted review only. These are historical rendering checks, not full shaping, real-ERP visibility, human Hindi/privacy approval or narration synchronization. A separate real-UI login preflight passed without video and produced only the expected disposable `LOGIN` audit row; it must not be described as non-mutating. Existing burned-in English captions required a separately reviewed post-production edit; completed mutations must not be rerun merely to replace captions, and the missing historical raw candidates cannot currently be edited.

## Voice/tool assessment

- **brag**: useful for a short polished visual introduction/storyboard discipline, not for the required long practical course. Its standard workflow targets 15–25 seconds and Kokoro through Hyperframes; the user's longer duration is an explicit override, not a reason to use its default length. Do not let its launch-video style replace screen demonstration.
- **OmniVoice**: candidate for natural Hindi/voice-design or voice-clone experiments. Its documentation lists Hindi support and long-form chunking. Real model weights/runtime are not installed or validated in this environment; no quality claim is made. CPU generation may be slow and the documentation recommends substantial VRAM for practical use.
- **voicestudio / VoiceStudio**: candidate local OmniVoice runtime and audio-quality tooling. Checked-out GGUF files are zero-byte placeholders; build/download and real-model output remain unvalidated. Do not reuse the old Windows/CUDA-only scripts unchanged.

Tool selection must be based on an audible Hindi test, not repository names or documentation alone. `voice-01` and the measured 25.60-second capstone introduction were approved for that introduction only; the approved intro audio file is not present in the current sandbox, so its historical approval must not be represented as an available asset. On 2026-12-19 the user selected `voice-02` after a new Hindi audition, explicitly approved it for the complete series, and a 14.20-second draft MP3 was rendered and fully decoded. The complete Hindi script, final narration rendering/synchronization and final-media review remain unapproved; the brag/OmniVoice/voicestudio comparison is not documented as completed or explicitly waived.

## Directory plan

- `scripts/`: reproducible source/UI inventory, bounded disposable-UI verification, PDF/postcondition checks and the unapproved Hindi draft generator/draft.
- `plan/`: 38-module course map, module contracts, route map/coverage and verification register.
- `evidence/`: sanitized screenshots, action before/after records and test results; keep credentials and private data out.
- `draft/`: explicitly unapproved voice/video experiments.
- `output/`: final rendered series only after all release gates pass.

No final file should be placed in `output/` until its module has passed the checklist in `plan/verification-register.md`.
