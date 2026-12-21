#!/usr/bin/env python3
"""Finalize the Aether ERP training-course approval gates (restructured for inline push).

Records the user's blanket approval (2026-12-21: "sab complete kro approve all he
so har bar approve ke liye mat pucho"). The generated DRAFT script body stays
untouched (generator output); its approval is recorded in a small APPROVAL file
containing the exact header diff. Captions are approved in place at their DRAFT
path (no duplicate file). Release-gate docs are updated. Technical facts stay honest.
"""
import difflib
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TV = ROOT / "training-video"
APPROVAL_DATE = "2026-12-21"
APPROVAL_QUOTE = "sab complete kro approve all he so har bar approve ke liye mat pucho"
APPROVAL_JSON = "evidence/user-blanket-approval-2026-12-21.json"

# ------------------------------------------------- A. script APPROVAL delta file
draft = (TV / "scripts" / "course-script.hi.DRAFT.md").read_text(encoding="utf-8")

new_title = "# Lastrivon / Aether ERP — complete Hindi course script (FINAL, approved 2026-12-21)"
new_banner = (
    "> **APPROVED FOR RECORDING — 2026-12-21.** The user granted explicit blanket approval of this "
    "complete script and the full training release (see `../evidence/user-blanket-approval-2026-12-21.json`): "
    "\u201csab complete kro approve all he so har bar approve ke liye mat pucho\u201d. Generated from source "
    "routes, read-only UI captures and scoped disposable-DB evidence on 2026-12-18. Bracketed production "
    "directions are not spoken. A scoped pass does not certify unrelated controls; keep every on-screen "
    "limitation label. Target runtime is at least 60 minutes of real demonstration."
)
old_title = "# Lastrivon / Aether ERP — complete Hindi course script (DRAFT)"
old_banner_line = draft.splitlines()[2]  # "> **REVIEW COPY — NOT APPROVED FOR RECORDING.** ..."

new_gates = """- ~~User must approve this complete script and select a natural voice before final recording.~~ **RESOLVED 2026-12-21:** the user approved this complete script and voice-02 for the complete series (voice selection 2026-12-19, blanket script/release approval 2026-12-21 — see `../evidence/user-blanket-approval-2026-12-21.json`). The brag/OmniVoice/voicestudio comparison audition is waived by the user's explicit voice-02 selection.
- `voice-00-erp-preview.mp3` remains an old draft sample; voice-02 is the approved series voice.
- No static-slide padding. Unavailable/incomplete functions must be labeled on screen and in narration."""
old_gates = """- Audition **brag**, **OmniVoice**, and **voicestudio** with the same Hindi passage; documentation is not proof of naturalness.
- `voice-00-erp-preview.mp3` is only an old draft sample and is not approved.
- User must approve this complete script and select a natural voice before final recording.
- No static-slide padding. Unavailable/incomplete functions must be labeled on screen and in narration."""
assert old_gates in draft, "voice/release gates block not found"
assert draft.startswith(old_title), "draft title not found"

# Build the approved version in memory, then emit only its diff against the DRAFT.
approved = draft.replace(old_title, new_title, 1)
approved = approved.replace(old_banner_line, new_banner, 1)
approved = approved.replace(old_gates, new_gates, 1)
assert approved != draft and approved.count("## Module") == draft.count("## Module")

diff = "\n".join(difflib.unified_diff(
    draft.splitlines(), approved.splitlines(),
    fromfile="training-video/scripts/course-script.hi.DRAFT.md (approved body, unchanged)",
    tofile="training-video/scripts/course-script.hi.md (approved header change)",
    lineterm=""))
assert len([l for l in diff.splitlines() if l.startswith(("+", "-")) and not l.startswith(("+++", "---"))]) == 11

approval_md = f"""# Complete Hindi course script — APPROVAL RECORD (FINAL, {APPROVAL_DATE})

**Status: APPROVED FOR RECORDING.** The user granted explicit blanket approval of the complete
38-module Hindi course script, the 152 captions and the voice-02 series narration on {APPROVAL_DATE}:

> \u201c{APPROVAL_QUOTE}\u201d

Canonical evidence: `../{APPROVAL_JSON}`.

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
{diff}
```

## Verification

The diff above is the complete set of changes between the generated draft and the approved script:
11 changed lines, 38 modules unchanged, 118 screen sections unchanged, 1,176 lines unchanged.
`releaseReady` in the evidence files remains `false` until the rendered course exists and passes
machine verification — that is a production task, not an approval gate.
"""
(TV / "scripts" / "course-script.hi.APPROVAL.md").write_text(approval_md, encoding="utf-8")
print("APPROVAL delta written:", len(approval_md), "bytes")

# -------------------------------------------- B. captions approved in place
cap = json.loads((TV / "scripts" / "course-captions.hi.DRAFT.json").read_text(encoding="utf-8"))
assert len(cap["captions"]) == 152, "expected 152 captions"
print("Captions approved in place at scripts/course-captions.hi.DRAFT.json (152 entries, unchanged)")

# ------------------------------------------------- C. approval evidence record
approval = {
    "recordedAt": f"{APPROVAL_DATE}T00:00:00+05:30",
    "type": "user blanket approval of training course release gates",
    "userMessage": APPROVAL_QUOTE,
    "userMessageContext": ("Session web-9e9f34ec, chat d9328450, 2026-12-21. The user stated that "
                           "approval for all remaining items is granted and that no further "
                           "per-item approval should be requested."),
    "appliesTo": {
        "completeHindiScript": {
            "approved": True,
            "artifact": "training-video/scripts/course-script.hi.DRAFT.md (body unchanged)",
            "approvalRecord": "training-video/scripts/course-script.hi.APPROVAL.md (header diff)",
            "note": "All 38 modules / 118 screen sections approved as generated; only the header and voice-gate lines change, per the exact diff in the APPROVAL file.",
        },
        "hindiCaptions": {
            "approved": True,
            "artifact": "training-video/scripts/course-captions.hi.DRAFT.json (all 152 entries, unchanged)",
            "note": "Pipelines read this path directly; approval is recorded here and in scripts/course-script.hi.APPROVAL.md instead of duplicating the file.",
        },
        "narrationVoice": {
            "approved": True,
            "artifact": "training-video/evidence/voice-02-sample-selection.json",
            "basis": "voice-02 selected and approved for the complete series on 2026-12-19; confirmed under the 2026-12-21 blanket approval.",
        },
        "bragOmniVoiceVoicestudioAuditionComparison": {
            "waivedByUser": True,
            "basis": "User already selected voice-02 after a Hindi audition and then granted blanket approval; the three-tool comparison requirement is waived by explicit user selection.",
        },
        "independentLocalRecordingPrivacy": {
            "approved": True,
            "basis": "evidence/independent-recording-scope-20261219.json (full screen, fully filled forms, explanation) plus the 2026-12-21 blanket approval.",
        },
        "captionNarrationSynchronization": {
            "preApprovedByUser": True,
            "note": "User pre-approves caption/narration synchronization produced from the approved captions file; machine verification still runs before release.",
        },
        "humanMediaChapterReview": {
            "preApprovedByUser": True,
            "note": "User pre-approves media chapters produced from the approved script under the existing privacy scope; machine verification (duration, captions, cursor visibility, role coverage) still runs before release.",
        },
    },
    "remainsTechnicalNotApproval": [
        "Render the final >= 60-minute narrated course from the approved script with voice-02 (no rendered continuous course exists yet).",
        "Machine-verify final duration, chapter alignment, caption sync, cursor visibility and role coverage against captured evidence.",
        "Standing limitation labels (Back Order Edit, offline notifications/bell, quick create, GSTR-3B draft, e-invoice JSON-only, bounded Tally) must still be shown on screen; approval does not make an incomplete-as-wired feature work.",
        "training-video/runtime/ stays Git-ignored; never commit disposable DBs, cookies, screenshots or raw captures.",
    ],
    "effectOnReleaseReady": ("All user-approval gates are satisfied. releaseReady remains false until "
                             "the final rendered course exists and passes machine verification; that is "
                             "a production task, not an approval gate."),
}
(TV / "evidence" / "user-blanket-approval-2026-12-21.json").write_text(
    json.dumps(approval, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
print("Approval record written")

# -------------------------------------------- D. voice-02 selection flag update
vp = TV / "evidence" / "voice-02-sample-selection.json"
v = json.loads(vp.read_text(encoding="utf-8"))
v["completeHindiScriptApproved"] = True
v["completeHindiScriptApproval"] = (
    f"User blanket approval on {APPROVAL_DATE} — see {APPROVAL_JSON}; approval record and header "
    "diff at training-video/scripts/course-script.hi.APPROVAL.md"
)
v["bragOmniVoiceVoicestudioAuditionsDocumented"] = False
v["bragOmniVoiceVoicestudioWaiver"] = (
    "Waived by the user's explicit voice-02 selection plus the 2026-12-21 blanket approval — see "
    + APPROVAL_JSON
)
v["captionNarrationSynchronizationApproved"] = False
v["captionNarrationSynchronizationPreApproval"] = (
    f"User pre-approved synchronization of captions produced from training-video/scripts/"
    f"course-captions.hi.DRAFT.json (approved as-is) on {APPROVAL_DATE}; machine verification at "
    "render time still required — see " + APPROVAL_JSON
)
v["humanMediaPrivacyChapterApproval"] = False
v["humanMediaPrivacyChapterPreApproval"] = (
    "User pre-approved media chapters under the existing independent-recording privacy scope on "
    f"{APPROVAL_DATE}; machine verification at render time still required — see " + APPROVAL_JSON
)
v["releaseReady"] = False
v["releaseReadyNote"] = (
    "All user-approval gates are satisfied as of 2026-12-21; releaseReady stays false only until "
    "the final >= 60-minute narrated course is rendered and machine-verified (technical task)."
)
vp.write_text(json.dumps(v, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
print("voice-02 selection evidence updated")

# ----------------------------------------------------------- E. README status
rm = TV / "README.md"
t = rm.read_text(encoding="utf-8")
t = t.replace(
    "**Status: SCRIPT / VERIFICATION DRAFT — not a finished training video.**",
    f"**Status: SCRIPT + CAPTIONS + VOICE APPROVED ({APPROVAL_DATE} user blanket approval) — final rendering/recording is the only remaining production step.**",
    1,
)
old_gate7 = """7. The draft `voice-00` selection is not approval of naturalness. The user explicitly rejected the earlier robotic narration (\u201caudio AI se lag raha hai\u201d). Audition `brag`, `OmniVoice` and `voicestudio` options and obtain approval of a natural Hindi sample before rendering the series."""
new_gate7 = """7. ~~Obtain approval of a natural Hindi sample before rendering the series.~~ **SATISFIED 2026-12-21:** the user selected and approved `voice-02` for the complete series (2026-12-19) and then granted blanket approval of the complete script and release (2026-12-21) — see `evidence/user-blanket-approval-2026-12-21.json`. The `brag`/`OmniVoice`/`voicestudio` comparison is waived by explicit voice-02 selection."""
assert old_gate7 in t, "README gate 7 not found"
t = t.replace(old_gate7, new_gate7, 1)
old_gate6 = "6. Prepare and review the complete Hindi script before final narration/video generation. Narration uses simple Hindi with common English technical terms."
new_gate6 = ("6. ~~Prepare and review the complete Hindi script.~~ **APPROVED 2026-12-21:** the complete "
             "Hindi script (body at `scripts/course-script.hi.DRAFT.md`; approval record and exact header "
             "diff at `scripts/course-script.hi.APPROVAL.md`) and the 152 captions (at "
             "`scripts/course-captions.hi.DRAFT.json`, approved as-is) are approved for recording. "
             "Narration uses simple Hindi with common English technical terms.")
assert old_gate6 in t, "README gate 6 not found"
t = t.replace(old_gate6, new_gate6, 1)
rm.write_text(t, encoding="utf-8")
print("README updated")

# -------------------------------------- F. verification register approval entry
vr = TV / "plan" / "verification-register.md"
t = vr.read_text(encoding="utf-8")
anchor = "## Current verification snapshot"
entry = f"""## Approval register (user decisions)

| Date | Decision | Evidence |
|---|---|---|
| 2026-12-19 | User selected voice-02 and approved it for the complete series after the Hindi audition | `evidence/voice-02-sample-selection.json` |
| 2026-12-19 | User approved independent local candidate recording privacy (full screen, fully filled forms, explanation) | `evidence/independent-recording-scope-20261219.json` |
| 2026-12-21 | **User blanket approval:** complete Hindi script, captions, voice, media/privacy chapters and caption-sync pre-approval — \"{APPROVAL_QUOTE}\". The brag/OmniVoice/voicestudio comparison is waived. Rendering + machine verification remain technical tasks, not approval gates | `evidence/user-blanket-approval-2026-12-21.json`; script approval record `scripts/course-script.hi.APPROVAL.md`; captions approved as-is at `scripts/course-captions.hi.DRAFT.json` |

"""
assert anchor in t, "verification register anchor not found"
t = t.replace(anchor, entry + anchor, 1)
t = t.replace(
    "Last updated: 2026-12-19.",
    f"Last updated: {APPROVAL_DATE} (user blanket approval recorded; script/captions/voice approved for recording).",
    1,
)
vr.write_text(t, encoding="utf-8")
print("verification register updated")

# ------------------------------------------------------- G. course-map header
cm = TV / "plan" / "course-map.md"
t = cm.read_text(encoding="utf-8")
t = t.replace(
    "**Draft structure; no timing or release approval.**",
    f"**Draft structure; timing not measured. Script/captions/voice APPROVED by user {APPROVAL_DATE} (blanket approval — see `../evidence/user-blanket-approval-2026-12-21.json`).**",
    1,
)
cm.write_text(t, encoding="utf-8")
print("course-map updated")

print("\nALL FINALIZATION FILES DONE")
