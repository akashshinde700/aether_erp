#!/usr/bin/env python3
"""Build sanitized media status from external inspection evidence; never modify media."""
import argparse
import hashlib
import json
from pathlib import Path
from datetime import datetime, timezone

ROOT = Path(__file__).resolve().parents[2]
CANDIDATES = [
    ("segment-01-v4", 45, "segments/segment-01-v4/segment-login-to-home.webm", "segments/segment-01-v4/timeline.json"),
    ("segment-003-customer-to-production", 46, "segments/segment-003-customer-to-production/segment-customer-to-production.webm", "segments/segment-003-customer-to-production/timeline.json"),
    ("segment-023-production-complete-to-suggestions", 47, "segments/segment-023-production-complete-to-suggestions/segment-production-complete-to-suggestions.webm", "segments/segment-023-production-complete-to-suggestions/timeline.json"),
    ("segment-043-hsn-to-calculator", 48, "segments/segment-043-hsn-to-calculator/segment-hsn-to-calculator.webm", "segments/segment-043-hsn-to-calculator/timeline.json"),
    ("segment-063-search-to-vendor-dispose-scrap", 49, "segments/segment-063-search-to-vendor-dispose-scrap/segment-search-to-vendor-dispose-scrap.webm", "segments/segment-063-search-to-vendor-dispose-scrap/timeline.json"),
    ("segment-083-production-rework-to-backorder-edit-rejected", 51, "segments/segment-083-production-rework-to-backorder-edit-rejected/segment-production-rework-to-backorder-edit-rejected.webm", "segments/segment-083-production-rework-to-backorder-edit-rejected/timeline.json"),
    ("segment-103-interrupted-fulfil", 53, "segments/segment-103-backorder-dispatch-a2-to-negative-stock/segment-backorder-dispatch-a2-to-negative-stock.webm", "segments/segment-103-backorder-dispatch-a2-to-negative-stock/timeline.json"),
    ("segment-103-interrupted-cancel", 58, "segments/segment-103-resume-01-backorder-fulfil-to-negative-stock/segment-backorder-fulfil-to-negative-stock.webm", "segments/segment-103-resume-01-backorder-fulfil-to-negative-stock/timeline.json"),
    ("segment-103-resume-02-passed", 60, "segments/segment-103-resume-02-backorder-cancel-to-negative-stock/segment-backorder-cancel-to-negative-stock.webm", "segments/segment-103-resume-02-backorder-cancel-to-negative-stock/timeline.json"),
    ("segment-123-rejected-page-error", 61, "segments/segment-123-gst-remaining-actions-to-jobwork-attachment-panel/segment-gst-remaining-actions-to-jobwork-attachment-panel.webm", "segments/segment-123-gst-remaining-actions-to-jobwork-attachment-panel/timeline.json"),
    ("segment-123-resume-01-passed", 62, "segments/segment-123-resume-01-notification-actions-offline-to-jobwork-attachment-panel/segment-notification-actions-offline-to-jobwork-attachment-panel.webm", "segments/segment-123-resume-01-notification-actions-offline-to-jobwork-attachment-panel/timeline.json"),
    ("capstone-main-media-02-passed", 63, "segments/capstone-main-media-02/segment-capstone-fresh-project-to-capstone-seven-roles.webm", "segments/capstone-main-media-02/timeline.json"),
]
MANUAL_REVIEW = {
    "segment-01-v4": {
        "reviewedArtifacts": ["contact sheet", "3.96s full-size frame", "6.93s full-size frame"],
        "findings": ["Burned-in English caption", "Caption absent in the reviewed 3.96s frame", "Gray signing-in transition and measured white prefix remain", "Full-video privacy review is incomplete"],
    },
    "segment-003-customer-to-production": {
        "reviewedArtifacts": ["contact sheet", "120.0s full-size frame"],
        "findings": ["Burned-in English caption", "Control zoom covers controls and part of the top-right screen", "Measured 0.20s initial white prefix", "Full-video caption/privacy review is incomplete"],
    },
    "segment-023-production-complete-to-suggestions": {
        "reviewedArtifacts": ["contact sheet"],
        "findings": ["Burned-in English captions", "Gray transition around 14.927s", "Giant zoom around 149.267s covers most of the screen", "Mostly blank trailing frame around 179.080s", "Full-video privacy review is incomplete"],
    },
    "segment-043-hsn-to-calculator": {
        "reviewedArtifacts": ["contact sheet"],
        "findings": ["Burned-in English captions", "Gray transition around 43.787s", "Giant Save zoom around 98.520s", "Mostly blank trailing frame around 131.320s", "Full-video privacy review is incomplete"],
    },
    "segment-063-search-to-vendor-dispose-scrap": {
        "reviewedArtifacts": ["contact sheet", "105.560s full-size frame"],
        "findings": ["Burned-in English captions", "Giant Shift Bill To Party zoom around 70.373s", "Severe gray/blank content across multiple later samples", "Displaced small UI fragment on a uniform gray field at 105.560s", "Full-video privacy review is incomplete"],
    },
    "segment-083-production-rework-to-backorder-edit-rejected": {
        "reviewedArtifacts": ["contact sheet"],
        "findings": ["Burned-in English captions", "Giant Production zoom around 223.890s", "Gray transition around 248.767s", "Mostly blank trailing frame around 298.480s", "Full-video privacy review is incomplete"],
    },
    "segment-103-interrupted-fulfil": {
        "reviewedArtifacts": ["FFmpeg duration/decode attempt"],
        "findings": ["Truncated WebM; no reliable frame review or final edit is possible", "Preserve only as historical failed evidence"],
    },
    "segment-103-interrupted-cancel": {
        "reviewedArtifacts": ["FFmpeg duration/decode attempt"],
        "findings": ["Truncated WebM; no reliable frame review or final edit is possible", "Preserve only as historical failed evidence"],
    },
    "segment-103-resume-02-passed": {
        "reviewedArtifacts": ["contact sheet"],
        "findings": ["Burned-in English captions", "Multiple mostly blank white/gray samples despite clean step results", "Gray transition around 349.467s", "Clean diagnostics do not establish usable visual media", "Full-video privacy review is incomplete"],
    },
    "segment-123-rejected-page-error": {
        "reviewedArtifacts": ["contact sheet"],
        "findings": ["Burned-in English captions", "Giant Send zoom around 37.620s", "Gray transition around 43.890s", "Mostly blank later samples", "Failed run is rejected and retained only as evidence"],
    },
    "segment-123-resume-01-passed": {
        "reviewedArtifacts": ["contact sheet", "102.037s full-size frame"],
        "findings": ["Burned-in English captions", "Gray transition around 58.307s", "Mostly blank later samples", "Displaced UI slivers on a blank field at 102.037s", "Clean diagnostics do not establish usable visual media", "Full-video privacy review is incomplete"],
    },
    "capstone-main-media-02-passed": {
        "reviewedArtifacts": ["contact sheet", "20.0s full-size frame", "74.760s full-size frame"],
        "findings": ["Burned-in English captions", "Login pages are visible during role transitions", "Multiple mostly blank later samples", "Displaced caption/overlay on a blank field at 74.760s", "Clean diagnostics do not establish usable visual media", "Full-video privacy review is incomplete"],
    },
}

def load(path):
    return json.loads(path.read_text())

def clean_run(report):
    results = report.get("results") or []
    return bool(
        (report.get("recording") or {}).get("file")
        and report.get("selected") and len(results) == len(report["selected"]) and results
        and all(step.get("ok") and not (step.get("pageErrors") or []) for step in results)
        and not report.get("fatalRunError") and not (report.get("serverErrors") or [])
        and not (report.get("unattributedPageErrors") or []) and not (report.get("stateErrors") or [])
    )

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--recording-root", type=Path, required=True)
    parser.add_argument("--inspection-summary", type=Path)
    parser.add_argument("--output", type=Path, default=ROOT / "training-video/evidence/media-production-status.json")
    args = parser.parse_args()
    recording_root = args.recording_root.resolve()
    if recording_root == ROOT or ROOT in recording_root.parents:
        raise SystemExit("Recording root must be external to Git")
    summary_path = args.inspection_summary or recording_root / "final-inspection/summary.json"
    summary = {row["name"]: row for row in load(summary_path)}
    flow_summary = load(ROOT / "training-video/evidence/aether-course-flow-summary.json")
    step_ids = [step["id"] for step in flow_summary["steps"]]
    reviews = []
    readable_steps = set()
    clean_readable_steps = set()
    timeline_choices = {}
    for name, result_number, video_rel, timeline_rel in CANDIDATES:
        if name not in summary:
            raise SystemExit(f"Missing inspection row: {name}")
        row = summary[name]
        video = recording_root / video_rel
        report_path = ROOT / f"training-video/evidence/flow/aether-course-flow-result-{result_number}.json"
        report = load(report_path)
        if (report.get("recording") or {}).get("file") != video.name:
            raise SystemExit(f"Recording/result mismatch for {name}")
        source_hash = hashlib.sha256(video.read_bytes()).hexdigest()
        if row.get("sourceSha256") and row["sourceSha256"] != source_hash:
            raise SystemExit(f"Source hash mismatch for {name}")
        readable = row.get("inspectionStatus") == "completed" and isinstance(row.get("durationSeconds"), (int, float))
        clean = clean_run(report)
        passing = [step["id"] for step in report.get("results", []) if step.get("ok") and not (step.get("pageErrors") or [])]
        if readable:
            readable_steps.update(passing)
            if clean:
                clean_readable_steps.update(passing)
        timeline = load(recording_root / timeline_rel)
        timeline_by_id = {step["id"]: step for step in timeline.get("steps", [])}
        if readable:
            for step_id in passing:
                item = timeline_by_id.get(step_id)
                if not item:
                    raise SystemExit(f"Missing timeline entry {step_id} in {name}")
                choice = {"resultNumber": result_number, "seconds": (item["endMs"] - item["startMs"]) / 1000, "cleanRun": clean}
                previous = timeline_choices.get(step_id)
                if previous is None or (clean and not previous["cleanRun"]):
                    timeline_choices[step_id] = choice
        findings = []
        if not readable:
            findings.append("Unreadable/truncated WebM; container duration cannot be measured. Exclude from final edit and preserve as failed evidence.")
        if row.get("prefixSeconds"):
            findings.append(f"Measured initial near-white prefix: {row['prefixSeconds']:.2f}s; trim and review required.")
        if row.get("freezeIntervals"):
            findings.append(f"{row['freezeIntervals']} freeze interval(s) flagged by the >=2s heuristic; semantic review required.")
        findings.append("Recorder burned in English module/title captions; Hindi caption language and timing are not approved.")
        manual = MANUAL_REVIEW.get(name, {"reviewedArtifacts": [], "findings": ["Automated scan/contact sheet only; complete human visual and privacy review is not performed."]})
        reviews.append({
            "candidate": name,
            "resultNumber": result_number,
            "resultFile": f"evidence/flow/aether-course-flow-result-{result_number}.json",
            "inspectionStatus": row.get("inspectionStatus"),
            "containerReadable": readable,
            "cleanRunEvidence": clean,
            "measuredContainerSeconds": row.get("durationSeconds"),
            "sourceSha256": source_hash,
            "sourceBytes": video.stat().st_size,
            "fullScan": {
                "framesScanned": row.get("framesScanned"),
                "nearWhiteFrames": row.get("nearWhiteFrames"),
                "lowDetailFrames": row.get("lowDetailFrames"),
                "freezeIntervalsAtLeastTwoSeconds": row.get("freezeIntervals"),
            },
            "nearWhitePrefixSeconds": row.get("prefixSeconds"),
            "captionAssessment": "English module/title captions from the recorder; full visual review and Hindi alignment approval remain open",
            "manualReview": {"reviewer": "agent-targeted-review-not-human-approval", **manual},
            "privacyReviewStatus": "not-complete",
            "fullFrameHumanReviewCompleted": False,
            "heuristicFlagsAreApproval": False,
            "usableForFinalMedia": False,
            "approval": "not-approved",
            "findings": findings + manual["findings"],
            "passingStepIdsIfReadable": passing if readable else [],
            "cleanRunPassingStepIdsIfReadable": passing if readable and clean else [],
        })
    readable_duration = round(sum(row["measuredContainerSeconds"] for row in reviews if row["containerReadable"]), 3)
    clean_duration = round(sum(row["measuredContainerSeconds"] for row in reviews if row["containerReadable"] and row["cleanRunEvidence"]), 3)
    unique_timeline_seconds = round(sum(item["seconds"] for item in timeline_choices.values()), 3)
    original = ROOT / "lastrivon-erp/prisma/dev.db"
    output = {
        "sessionDate": datetime.now(timezone.utc).date().isoformat(),
        "releaseReady": False,
        "voice": {"voiceId": "voice-01", "approvedIntroductionSeconds": 25.6, "approvedForCompleteSeries": False, "finalNarrationRendered": False},
        "recording": {
            "status": "candidates-only-release-blocked",
            "sourceStepCount": len(step_ids),
            "candidateCount": len(reviews),
            "readableCandidateCount": sum(row["containerReadable"] for row in reviews),
            "unreadableCandidateCount": sum(not row["containerReadable"] for row in reviews),
            "readablePassingRecordedSteps": len(readable_steps),
            "cleanRunReadableSteps": len(clean_readable_steps),
            "withoutReadablePassingMedia": [step_id for step_id in step_ids if step_id not in readable_steps],
            "withoutCleanRunReadableMedia": [step_id for step_id in step_ids if step_id not in clean_readable_steps],
            "readableRawContainerSeconds": readable_duration,
            "cleanRunReadableRawContainerSeconds": clean_duration,
            "uniqueReadablePassingStepTimelineSeconds": unique_timeline_seconds,
            "durationInterpretation": "Raw candidate/container and timeline totals include lead-ins, holds and rejected portions; they are not a continuous edited course duration.",
            "fullScanFrames": sum(row["fullScan"]["framesScanned"] or 0 for row in reviews),
            "heuristicFreezeIntervals": sum(row["fullScan"]["freezeIntervalsAtLeastTwoSeconds"] or 0 for row in reviews),
            "originalFixtureSha256AtLastCheck": hashlib.sha256(original.read_bytes()).hexdigest(),
        },
        "candidateReviews": reviews,
        "captionPipeline": {
            "draftCaptionIds": 152,
            "draftCaptionStatus": "DRAFT — human review required",
            "futureRecordingRequiresHindiInput": True,
            "preflightOnlyValidHindiExit": 0,
            "preflightOnlyInvalidLanguageExit": 1,
            "realLoginSmokeTest": {"computedFontSizePx": 18, "reloadRestorationPassed": True, "pageErrors": 0, "diagnosticOnly": True, "approval": "not-approved"},
            "existingCandidatesHaveHindiCaptions": False,
        },
        "finalMedia": {
            "completeCourseVideoProduced": False,
            "measuredContinuousSeconds": None,
            "minimumContinuousSeconds": 3600,
            "minimumContinuousDurationPassed": False,
            "hindiNarrationApproved": False,
            "hindiCaptionsAligned": False,
            "chapterTimestampsMeasured": False,
            "completePrivacyReviewCompleted": False,
            "fullFrameHumanReviewCompleted": False,
            "humanMediaApproval": False,
        },
        "releaseBlockers": [
            "Nine steps lack readable passing media: four from truncated BackOrder recordings and five unrecorded VWO audit steps.",
            "Readable raw candidates total only 1852.72 seconds before editing; no continuous 60-minute course exists.",
            "Existing candidates have burned-in English captions; the 152-caption Hindi map and complete narration script remain draft.",
            "Complete visual/privacy review, measured chapter alignment, final narration and explicit human approval are unfinished.",
            "Every-form/action certification and manual native print-dialog review remain open.",
        ],
        "note": "Automated full-frame scans and heuristic flags are not approval. Raw video, credentials, cookies, disposable DBs and frames remain local-only. No candidate is approved for release.",
    }
    availability_path = ROOT / "training-video/evidence/artifact-availability.json"
    if availability_path.is_file():
        availability = load(availability_path)
        output["currentArtifactAvailability"] = {"report": "evidence/artifact-availability.json", "sessionDate": availability.get("sessionDate"), "observedInCurrentSandbox": True, **availability.get("checks", {}), "counts": availability.get("counts", {})}
        output["voice"]["approvedIntroductionAudioFileAvailable"] = False
        output["voice"]["approvedIntroductionAudioAvailabilityNote"] = availability.get("approvalProvenance", {}).get("note", "Approved-audio file and provenance are not verified; existence alone is not approval.")
    args.output.write_text(json.dumps(output, indent=2, ensure_ascii=False) + "\n")
    print(json.dumps({"output": str(args.output), "readableCandidates": output["recording"]["readableCandidateCount"], "unreadableCandidates": output["recording"]["unreadableCandidateCount"], "readablePassingRecordedSteps": len(readable_steps), "cleanRunReadableSteps": len(clean_readable_steps), "readableRawContainerSeconds": readable_duration, "cleanRunReadableRawContainerSeconds": clean_duration, "uniqueReadablePassingStepTimelineSeconds": unique_timeline_seconds, "withoutReadablePassingMedia": output["recording"]["withoutReadablePassingMedia"]}, indent=2))

if __name__ == "__main__":
    main()
