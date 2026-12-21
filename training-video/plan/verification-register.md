# Verification register

Last updated: 2026-12-21 (user blanket approval recorded; script/captions/voice approved for recording). This register distinguishes source review, read-only observation, scoped mutation evidence and release approval. A latest-passing evidence-collection step is not necessarily a passing product function.

## Approval register (user decisions)

| Date | Decision | Evidence |
|---|---|---|
| 2026-12-19 | User selected voice-02 and approved it for the complete series after the Hindi audition | `evidence/voice-02-sample-selection.json` |
| 2026-12-19 | User approved independent local candidate recording privacy (full screen, fully filled forms, explanation) | `evidence/independent-recording-scope-20261219.json` |
| 2026-12-21 | **User blanket approval:** complete Hindi script, captions, voice, media/privacy chapters and caption-sync pre-approval — "sab complete kro approve all he so har bar approve ke liye mat pucho". The brag/OmniVoice/voicestudio comparison is waived. Rendering + machine verification remain technical tasks, not approval gates | `evidence/user-blanket-approval-2026-12-21.json`; script approval record `scripts/course-script.hi.APPROVAL.md`; captions approved as-is at `scripts/course-captions.hi.DRAFT.json` |

## Current verification snapshot

| Check | Current result | Meaning / limit |
|---|---|---|
| Source inventory | 118 routes, 128 component usages, 51 form/action usages, 25 component definitions, 75 models | Regenerated from current TSX/Prisma; PrintBar and inherited vendor-action routes are now represented |
| Route/module map | 38 modules; 118 unique primary routes; 60 related-route references; zero mapping errors | Modules 18–19 and 34–38 are cross-cutting and have no duplicate primary assignments |
| Real-UI route audit | 118/118 route templates visited; `missing: []` | Does not certify every exposed control, role, validation or related-data change |
| Consolidated flow ledger | 152 integrated steps (141 original + 11 capstone) / 152 latest-passing; 13 failed step attempts retained; zero unexpected HTTP 5xx | Latest-pass consolidation is not release approval; `missing`, `failing` and `unknown` are empty |
| Recorded-step coverage | 147/152 passing recorded results; 143/152 readable passing media; 139/152 clean-run readable media | Nine steps lack readable passing media: four from truncated BackOrder WebMs and five unrecorded VWO audit steps. English burned-in captions, visual/privacy review and final editing remain open |
| Raw media inspection | Historical: 12 candidates: 10 readable, two truncated; 46,318 frames scanned; readable raw total 1,852.72s (30:52.72), clean-run readable total 1,777.48s (29:37.48) | Totals included lead-ins/holds/rejected portions and were not final continuous duration. Heuristic scans were not visual/privacy approval; 60-minute gate fails |
| Current artifact availability | 63 historical sanitized results (42 Git-tracked, 21 untracked), source scripts and original DB remain; historical raw candidate videos/frames/DB/state are absent (0/12). Full runtime font, Node dependencies and local Python/FFmpeg n9.0.2 are present; approved runtime audio is absent | Historical media counts do not assert current raw-file availability or approval provenance. Missing media cannot be reviewed/edited; do not rerun completed mutations to recreate it. The separate independent login result is not included in the 63. See `evidence/artifact-availability.json` |
| Inspector functional tests | Synthetic suite passed: blank 15/15 central flags, detailed control 0/15, solid-color conservative 15/15, audio-longer default sampling clamped to 0.9s, non-empty output preserved | Heuristic tests only; solid uniform content can be flagged and zero flags never approve media. See `evidence/inspector-functional-tests.json` |
| Sanitized evidence scan | 91 evidence JSON files scanned on 2026-12-19; zero email, absolute local path, local URL, private-key or credential-assignment hits. Two preserved historical browser failures had local Chromium/profile identifiers redacted without removing the errors | Automated sanitization only, not complete visual/privacy approval; raw historical media remains unavailable and the Drive recovery report remains sensitive |
| Action-to-evidence matrix | 179 inventory entries, all candidate-reviewed and none auto-certified; 12 scoped control reviews | Seven verified-scoped, two with manual gate, zero candidate-only, two incomplete-as-wired, one limited-as-wired; `releaseReady: false` |
| Disposable postconditions | 14/14 scoped checks passed after results 32–37 | Operation, bills, attachments, notifications, upload cleanup, original-DB hash and result-37 business-data/login-audit diff only; not every-action certification |
| Isolated vendor-action postconditions | 58/58 checks passed after results 38–42 | One fresh four kg single-line VWO; quantities, stock, journal, selected guards and contiguous snapshot/report hashes only |
| Hindi draft metrics | 1,177 draft lines; 118 narration lines / 2,410 spoken whitespace tokens; illustrative 18.5–21.9 minutes at 130–110 tokens/minute | Directions/markup excluded; not measured audio, approved script/voice/timing, or a 60-minute final course |
| Isolated ERP tests | 74/74 passed across 20 suites after the notification fetch-handling fix | Used a disposable copy; typecheck, targeted ESLint and production build also passed |
| Historical remediation | Typecheck, ESLint, build, diff and HTTP/Chromium checks completed; PR #6 merged | Does not replace current action-level training evidence |
| Original fixture | SHA-256 `63c776a2d491ecfdc9b1c8fd972da52bd4f902ce6b8867be0a6a76894ebedc79` | Rechecked after the fresh independent seed/login preflight, media audits and caption smoke tests; tracked `lastrivon-erp/prisma/dev.db` was never the mutation target |
| Independent login preflight | Fresh current-schema disposable DB; seven-role bcrypt checks and one real-UI admin login passed without video; full row diff found only one expected `LOGIN` audit insert and its sequence | Adds zero recorded steps and zero continuous-course seconds; not a non-mutating login or media approval. See `evidence/independent-login-preflight-001.json` |
| 38-module editorial matrix | 38/38 modules have primary steps; 152/152 steps mapped exactly once; 152/152 short Hindi captions present as draft | Human mapping/Hindi approval and final-course presence remain false. See `plan/module-review.md` and `evidence/module-coverage-matrix.json` |
| Futuristic overlay smoke | Corrected overlay passed 152/152 exact-caption checks, zero page errors and hidden initial cursor/highlight; three synthetic samples agent-reviewed | Not real-ERP, full shaping, human visual/privacy or synchronization approval; earlier cursor-artifact report retained |
| Voice-02 sample/series decision | User selected voice-02 after Hindi audition and explicitly approved it for the complete series; 14.20-second draft MP3 fully decoded, 24 kHz mono | Complete script, final narration/sync and media review remain unapproved; requested tool comparison is neither documented complete nor explicitly waived |
| Independent recording scope | User explicitly approved new independent local candidate recording privacy and required full screen, completely filled forms and explanation | Fresh scenario paths and field-level evidence still required; historical reruns, draft-caption burn-in, Drive upload/public sharing and release are not approved |

Primary evidence: `evidence/aether-course-flow-summary.json`, `evidence/recording-coverage.json`, `evidence/media-production-status.json`, `evidence/artifact-availability.json`, `evidence/inspector-functional-tests.json`, `evidence/aether-course-route-coverage.json`, `evidence/aether-course-action-coverage.json`, `evidence/aether-course-disposable-postconditions.json`, `evidence/aether-course-vendor-action-postconditions.json`, `evidence/aether-course-print-pdf-inspection.json`, `evidence/aether-course-script-metrics.json`, and sanitized files under `evidence/flow/`. Hindi caption review input is `scripts/course-captions.hi.DRAFT.json`; it is not approved narration or timing evidence.

## New scoped control evidence (results 32–42)

| Control | Verified boundary | Remaining limit |
|---|---|---|
| All four PrintBars | Result 37 verified each quotation/invoice/jobcard/quality Back link and actual button; each invoked native `window.print()` once, print CSS hid the bar, and a fresh PDF was generated | Native print dialogs were not automated; other-role review remains pending |
| Print/PDF files | Eight PDFs opened with pypdf; all expected markers present after Unicode NFKC normalization | Opened-PDF evidence is not native-dialog or final-video proof |
| Result-37 DB diff | Every business table matched the pre-run snapshot; the sole addition was one expected ADMIN `LOGIN` AuditLog event | This establishes read-only business behavior for this step, not every route or role |
| TopBar quick create | ADMIN rendered eight expected links; New Party Cancel left 26→26 parties | Fifteen actions are defined but only the first eight render (`limited-as-wired`); other role menus pending |
| TopBar search/shortcuts | Remote invoice search opened invoice 16; no-match, Ctrl+K, Escape, help and g-then-h passed | Other shortcuts, result classes and role-scoped searches pending |
| TopBar bell | MANAGER online Mark all persisted 4→0 unread | Offline styling claimed read for notification 41 while server stayed unread; reload restored unread (`incomplete-as-wired`) |
| Notification page offline handling | Result 62 passed after `markAll` began catching the rejected fetch; online one/all persisted and offline server state stayed unchanged | Offline one/all can still visually claim read while the server remains unread (`incomplete-as-wired`). The fix removes the unhandled page error; it does not make offline editing work. Earlier failed result 61 is retained |
| Operation Skip | Fresh unassigned operation 40: Start, confirm-Cancel, blank-reason Cancel, direct 422, ADMIN 200 Skip and STAFF 403 | SQLite confirmed SKIPPED, timestamps, reason and jobcard IN_PROGRESS/TESTING; assigned-task Skip guard pending |
| INVOICE panel | Invalid PDF 400; upload 201; view 200; exact 1,955-byte download; Delete Cancel sent zero requests; PE UI/API denial; delete 200 then GET 404 | Attachment 10 cleaned; invoice 16 stayed PAID; other roles/formats/limits pending |
| VENDOR_BILL panel | Same scoped panel checks on fresh bill 4; PE UI/API denial | Attachment 11 cleaned; paid bill 3 untouched; other roles/formats/limits pending |
| JOBWORK panel | Same scoped panel checks on fresh challan 4; STAFF page/API denial | Attachment 12 cleaned; challan 4 stayed RECEIVED; Manager/other formats/limits pending |
| Fresh vendor-bill Cancel | Dismissed Cancel sent zero requests; confirmed Cancel 200 persisted CANCELLED; journals 52→52 | Applies to fresh draft bill 4 / VB-26-00004; paid/linked-return/role transition guards pending |
| Upload cleanup | Upload directory retained the same 20 filenames in the scoped before/after comparison through result 37 | No orphaned new upload file was found in this scoped comparison |
| Fresh VWO create/issue | Results 38–39 created isolated VWO 4 / line 4 for 4 kg; duplicate, over-issue and repeat guards returned 422; valid issue persisted ISSUED, qtySent 4, one jobwork/outgoing delivery and exactly one 4 kg stock-out | Single line, WH-RM and selected ADMIN path only; other roles, partial/multi-line/concurrent attempts and other record links pending |
| Vendor delivery/submit | Result 40 rejected early submit 409 and over-delivery 422; valid 4 kg return created SUBMITTED delivery + PENDING GRN with accepted/rejected quantities zero; submit persisted SUBMITTED/submittedAt and repeat returned 409 | StockLedger, jobwork and journals were byte-for-byte row-equivalent before/after this result; other roles and boundaries pending |
| Vendor GRN acceptance | Result 41 rejected over-quantity 422 and missing reason 422, rolled back to PENDING, then accepted 1 kg/quarantined 3 kg; delivery/jobwork/VWO lines matched and one ₹240 Dr Stock/Cr GRN Clearing journal posted | Exactly one 1 kg stock-in and no rejected-stock posting; fresh rejection 3 remained PENDING/unresolved; other QC cases pending |
| Vendor role/repeat guards | Result 42 found no submitted-order mutation controls; VENDOR issue/GRN/disposition returned 403, repeat delivery 409, and unlinked VWO was absent from PE scope with issue 403 | Every business table was unchanged; only two LOGIN audit events were added; this is not all-role certification |
| Vendor snapshot integrity | The reusable verifier passed 58/58 checks across results 38–42, including contiguous before/after hashes and report hashes | Scoped evidence only; it does not certify all 179 entries, every disposition, final narration or media |

## Corrections to raw crawl interpretation

- List rows navigate using clickable table rows, not ordinary anchor elements. Direct IDs from the disposable DB resolved the earlier “no linked demo record” capture limitation.
- Unauthorised routes can return HTTP 200 after redirecting to `/home`; VENDOR denied routes can render `/vendor-portal`. Final path, heading and body must be checked.
- A visible button does not prove action permission. Server authorization and resulting data require independent evidence.
- Earlier VENDOR screenshots with compiling/blank content are rejected as final evidence.
- Static component inventory and one-per-route export checks undercount controls. The extractor now includes PrintBar under `src/app/(print)` and resolves VendorWorkOrderActions through VendorWorkOrderCard, but conditional/hidden controls still require source and UI review.
- `page.pdf()` proves Chromium rendering, not that a PrintBar button called `window.print()` or that a user completed a native dialog.
- A form helper result of `not-attempted-no-native-invalid-control` is not a server-validation pass.

## Known findings and mandatory training treatment

| Area | Current finding | Required treatment |
|---|---|---|
| Back Order Edit | Controlled fields are rejected; supported dispatch/fulfil/cancel paths have evidence | Label incomplete-as-wired; never demonstrate Edit as working |
| Offline notification page | Online actions persist; offline Mark one/all can visually clear while server remains unread. Rejected Mark all fetch is now handled, preventing an unhandled page error | Label incomplete-as-wired; reload/server confirmation required. Do not describe the fetch-handling fix as offline support |
| Offline TopBar bell | Same optimistic offline mismatch confirmed independently; online Mark all persisted | Label incomplete-as-wired in script, captions and final media |
| TopBar quick create | Only the first eight of 15 defined actions render | Label limited-as-wired; do not claim the other seven are menu items |
| GSTR-3B | Draft worksheet; ITC zeroed/unverified | Label draft and accountant review; never call it filed |
| E-invoice | JSON download | Do not call it government IRN generation/submission |
| Tally | XML export and optional configured direct push; bounded import | No automatic sync/reconciliation claim; state endpoint and size/row/day limits only with evidence |
| Offline/PWA | No private ERP offline storage or queued mutations in result 19 | Keep this separate from the notification-control mismatch |
| PrintBar/native dialog | All four handlers and eight parsed PDFs verified; native dialogs not automated | Manual native-dialog, other-role and final-media review remains a release blocker |
| Seed/detail gaps | Fresh disposable records resolved prior dynamic-detail gaps | Fixture absence is not proof that a feature is unavailable |

## Release-blocking test and review gates

| Gate | Current state | What remains |
|---|---|---|
| Every new/edit form | 51 usages indexed; many valid/negative/Cancel steps pass | Exhaustive valid save, required/boundary validation, Cancel and resulting-data review for every field/form |
| Every document action | 128 component usages indexed; 12 scoped control reviews | Every allowed/denied role, invalid transition and related record; no blanket certification from shared components |
| Sales and purchase chains | Fresh disposable workflow evidence exists in the 141-step ledger | Human related-data review and final continuous capture |
| BOM/jobcard/production/quality/rework | Workflow and collaboration evidence exists | Complete field-level variance, delegation and related-ledger review |
| Drawing PE → Department Head → Operator | Jobcard assignment/collaboration and attachment evidence exists | Complete disjoint-page delegation, submit/review/rework chain certification |
| Customer material and Bill To Shift | Fresh transaction/shift lifecycle evidence exists | Final related-data and narration review |
| Vendor work order/delivery/rejection | Fresh four kg single-line issue/delivery/submit/GRN chain has 58/58 scoped checks; earlier disposition evidence is linked | Results 38–42 have no recorded media. Other roles, partial/multi-line/concurrency, other record links, fresh dispositions and final capture remain; do not rerun completed mutations just to manufacture coverage |
| Journal/stock/payment boundaries | Negative/limit evidence plus accepted-only vendor stock and balanced ₹240 GRN journal evidence exists | Exhaustive action-matrix review and final capture |
| Reports/filters/exports/print | Export sweeps, all four PrintBar handler checks and eight parsed PDFs exist | Every filter/export review, other-role printing and native-dialog review |
| Seven roles | Read-only navigation counts, selected role mutations and an 11/11 recorded capstone add-on run exist | All-role record scoping, denied URLs, caption/privacy review and final continuous edit remain |
| Exact common errors | Many literal messages captured | Complete every-form/action message review; never paraphrase as a literal UI message |

## Final media gates

- [x] Exact local independent candidate-recording privacy scope explicitly approved: new scenarios only, fresh disposable paths, fictional seed UI, credentials/cookies/original DB excluded, raw local-only, no upload/public sharing.
- [ ] Each new scenario's fresh DB/state/output and field-level full-screen/form-completion evidence verified before its bounded capture; historical drivers/results/mutations are not rerun.
- [ ] The 38-module editorial mapping and short Hindi captions are explicitly approved; current custom direction requires full screen, completely filled forms and explanation but does not record map/caption approval.
- [ ] Exact private-Drive file set and owner-only privacy scope are confirmed before every upload; no public sharing. The currently confirmed folder remains empty.
- [ ] Complete Hindi script reviewed and approved before final narration; current script remains draft.
- [ ] All 152 draft step captions reviewed for language and accuracy; existing course candidates still contain burned-in English captions. The new recorder requires Hindi caption input, but that does not repair old media.
- [ ] Readable source media confirmed for every included step; historically two interrupted BackOrder WebMs were truncated and five VWO audit steps had no recording. The current sandbox now lacks all raw course candidates, so none can be confirmed or edited without a new user-authorized recovery plan.
- [x] User explicitly approved `voice-02` for the complete series after the Hindi sample audition.
- [ ] Requested brag/OmniVoice/voicestudio comparison is documented complete or explicitly waived; it is currently neither. Existing `voice-00-erp-preview.mp3` is not approved. `voice-01` was approved only for the unavailable 25.60-second capstone introduction. Complete script, final narration rendering and final sync remain separate unchecked gates.
- [ ] Each module meets its content needs; final continuous series measures at least 60:00, with longer duration where content requires it.
- [ ] Actual UI demonstration dominates; no static-slide padding.
- [ ] Cursor, zoom/highlight, module titles, chapter timestamps and captions checked in rendered files.
- [ ] Final durations measured with FFprobe; audio/video sync and chapter alignment checked by watching sampled transitions and every mutation result.
- [ ] Native print-dialog/Save-as-PDF workflow manually completed and inspected where narrated.
- [ ] Offline notification/bell, quick-create, Back Order, GST, e-invoice and Tally limitations are spoken and shown accurately.
- [ ] No credentials, original business data, session state or temporary local paths exposed in final media.

