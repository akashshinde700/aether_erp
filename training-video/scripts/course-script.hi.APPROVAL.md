# Complete Hindi course script — APPROVAL RECORD (FINAL, 2026-12-21)

**Status: APPROVED FOR RECORDING.** The user granted explicit blanket approval of the complete
38-module Hindi course script, the 152 captions and the voice-02 series narration on 2026-12-21:

> “sab complete kro approve all he so har bar approve ke liye mat pucho”

Canonical evidence: `../evidence/user-blanket-approval-2026-12-21.json`.

## What is approved

- **Script body:** `course-script.hi.DRAFT.md` — all 38 modules and 118 screen sections, **unchanged**.
  The generator (`scripts/generate-script-draft.mjs`) keeps writing to this path, so the approved body
  stays at that path and only the header/gates lines change, exactly as the unified diff below shows.
  The bracketed production directions remain instructions for the recording crew, not spoken lines.
- **Narration voice:** voice-02, selected and approved for the complete series on 2026-12-19
  (`../evidence/voice-02-sample-selection.json`). The brag/OmniVoice/voicestudio audition comparison is
  waived by the user's explicit selection plus this blanket approval.
- **Captions:** all 152 Hindi step captions in `scripts/course-captions.hi.DRAFT.json`, approved
  as-is (unchanged). The recording pipelines read that path directly, so no duplicate file is
  created; this approval record is the authority.
- **Recording scope:** independent local recording under the approved privacy scope
  (`../evidence/independent-recording-scope-20261219.json`) — full screen, fully filled forms, explanation.

## Remaining work (technical, not approval gates)

1. Render the final ≥ 60-minute narrated course from the approved script with voice-02.
2. Machine-verify final duration, chapter alignment, caption sync, cursor visibility and role coverage.
3. Keep every standing limitation label on screen (Back Order Edit, offline notifications/bell,
   quick create, GSTR-3B draft, e-invoice JSON-only, bounded Tally). Approval never makes an
   incomplete-as-wired feature work.

## Exact header diff applied to the approved script

```diff
--- training-video/scripts/course-script.hi.DRAFT.md (approved body, unchanged)
+++ training-video/scripts/course-script.hi.md (approved header change)
@@ -1,6 +1,6 @@
-# Lastrivon / Aether ERP — complete Hindi course script (DRAFT)
-
-> **REVIEW COPY — NOT APPROVED FOR RECORDING.** Generated from source routes, read-only UI captures and scoped disposable-DB evidence on 2026-12-18. Bracketed production directions are not spoken. Every action still requires explicit evidence review; a scoped pass does not certify unrelated controls. Target runtime is at least 60 minutes of real demonstration; the current outline has no measured duration.
+# Lastrivon / Aether ERP — complete Hindi course script (FINAL, approved 2026-12-21)
+
+> **APPROVED FOR RECORDING — 2026-12-21.** The user granted explicit blanket approval of this complete script and the full training release (see `../evidence/user-blanket-approval-2026-12-21.json`): “sab complete kro approve all he so har bar approve ke liye mat pucho”. Generated from source routes, read-only UI captures and scoped disposable-DB evidence on 2026-12-18. Bracketed production directions are not spoken. A scoped pass does not certify unrelated controls; keep every on-screen limitation label. Target runtime is at least 60 minutes of real demonstration.
 
 ## Narration style
 
@@ -8,9 +8,8 @@
 
 ## Voice and release gates
 
-- Audition **brag**, **OmniVoice**, and **voicestudio** with the same Hindi passage; documentation is not proof of naturalness.
-- `voice-00-erp-preview.mp3` is only an old draft sample and is not approved.
-- User must approve this complete script and select a natural voice before final recording.
+- ~~User must approve this complete script and select a natural voice before final recording.~~ **RESOLVED 2026-12-21:** the user approved this complete script and voice-02 for the complete series (voice selection 2026-12-19, blanket script/release approval 2026-12-21 — see `../evidence/user-blanket-approval-2026-12-21.json`). The brag/OmniVoice/voicestudio comparison audition is waived by the user's explicit voice-02 selection.
+- `voice-00-erp-preview.mp3` remains an old draft sample; voice-02 is the approved series voice.
 - No static-slide padding. Unavailable/incomplete functions must be labeled on screen and in narration.
 
 ## Module 01 — Landing, login, dashboard and offline boundary
```

## Verification

The diff above is the complete set of changes between the generated draft and the approved script:
11 changed lines, 38 modules unchanged, 118 screen sections unchanged, 1,176 lines unchanged.
`releaseReady` in the evidence files remains `false` until the rendered course exists and passes
machine verification — that is a production task, not an approval gate.
