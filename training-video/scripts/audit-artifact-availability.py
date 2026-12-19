#!/usr/bin/env python3
"""Report artifact existence without reading credentials or modifying media/DBs.

File existence is not provenance, privacy review or approval. Historical candidate
paths come from build-media-production-status.py so a random WebM is not counted
as the complete course candidate set.
"""
import argparse
import hashlib
import importlib.util
import json
from pathlib import Path
import shutil
import subprocess
from datetime import datetime, timezone

ROOT = Path(__file__).resolve().parents[2]
EVIDENCE = ROOT / "training-video/evidence"
MEDIA_TOOLS = Path("/tmp/aether-media-tools")
RUNTIME = ROOT / "training-video/runtime"


def load(path):
    return json.loads(path.read_text())


def save(path, value):
    path.write_text(json.dumps(value, indent=2, ensure_ascii=False) + "\n")


def workspace_file_status(relative):
    path = ROOT / relative
    tracked = subprocess.run(["git", "ls-files", "--error-unmatch", relative], cwd=ROOT, capture_output=True).returncode == 0
    return {"present": path.is_file(), "gitTracked": tracked}


def historical_candidate_paths(recording_root):
    script = ROOT / "training-video/scripts/build-media-production-status.py"
    spec = importlib.util.spec_from_file_location("media_status_candidates", script)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return [recording_root / row[2] for row in module.CANDIDATES]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--recording-root", type=Path, default=Path("/tmp/aether-course-recording"))
    args = parser.parse_args()
    external = args.recording_root.resolve()
    if external == ROOT or ROOT in external.parents:
        parser.error("Recording root must be external to the Git repository")

    webm_files = list(external.rglob("*.webm")) if external.is_dir() else []
    contact_sheets = list(external.rglob("contact.png")) if external.is_dir() else []
    database_files = list(external.rglob("*.db")) if external.is_dir() else []
    state_files = list((external / "state").glob("*.json")) if (external / "state").is_dir() else []
    candidate_paths = historical_candidate_paths(external)
    candidates_present = [path for path in candidate_paths if path.is_file()]
    font_files = sorted(path for path in (RUNTIME / "fonts").rglob("*") if path.is_file() and path.suffix.lower() in {".ttf", ".otf", ".woff", ".woff2"}) if (RUNTIME / "fonts").is_dir() else []
    audio_files = sorted(path for path in RUNTIME.rglob("*") if path.is_file() and path.suffix.lower() in {".mp3", ".wav", ".ogg", ".opus", ".flac", ".m4a"}) if RUNTIME.is_dir() else []
    local_ffmpeg = [path for path in MEDIA_TOOLS.glob("lib/python*/site-packages/imageio_ffmpeg/binaries/ffmpeg-*") if path.is_file()] if MEDIA_TOOLS.is_dir() else []
    original = ROOT / "lastrivon-erp/prisma/dev.db"
    old_demo = ROOT / "demo-video/Lastrivon-ERP-Full-Walkthrough.mp4"
    checks = {
        "rawRecordingRootPresent": external.is_dir(),
        "allHistoricalCandidateVideosPresent": len(candidates_present) == len(candidate_paths) and bool(candidate_paths),
        "webmFilesUnderRecordingRootPresent": bool(webm_files),
        "historicalInspectionSummaryPresent": (external / "final-inspection/summary.json").is_file(),
        "inspectionContactSheetsPresent": bool(contact_sheets),
        "databaseFilesUnderRecordingRootPresent": bool(database_files),
        "resumeStateFilesPresent": bool(state_files),
        "localCredentialConfigurationPresent": (external / "local.env").is_file(),
        "runtimeDirectoryPresent": RUNTIME.is_dir(),
        "runtimeFontFilesPresent": bool(font_files),
        "runtimeAudioFilesPresent": bool(audio_files),
        "nodeDependenciesPresent": (ROOT / "lastrivon-erp/node_modules/@playwright/test/package.json").is_file(),
        "localPythonMediaEnvironmentPresent": (MEDIA_TOOLS / "bin/python").is_file() and (MEDIA_TOOLS / "pyvenv.cfg").is_file(),
        "localFfmpegBinaryPresent": bool(local_ffmpeg),
        "ffmpegOnPath": shutil.which("ffmpeg") is not None,
        "oldDemoVideoPresent": old_demo.is_file(),
        "originalFixturePresent": original.is_file(),
    }
    flow_dir = EVIDENCE / "flow"
    flow_paths = list(flow_dir.glob("aether-course-flow-result-*.json"))
    all_flow_paths = list(flow_dir.glob("*.json"))
    independent_flow_paths = sorted(set(all_flow_paths) - set(flow_paths))
    flow_count = len(flow_paths)
    tracked_flow_files = set(subprocess.run(["git", "ls-files", "training-video/evidence/flow"], cwd=ROOT, text=True, capture_output=True, check=True).stdout.splitlines())
    tracked_flow_count = sum(str(path.relative_to(ROOT)) in tracked_flow_files for path in flow_paths)
    tracked_independent_flow_count = sum(str(path.relative_to(ROOT)) in tracked_flow_files for path in independent_flow_paths)
    optional_checks = {"oldDemoVideoPresent", "ffmpegOnPath", "localCredentialConfigurationPresent"}
    unavailable = [name for name, present in checks.items() if not present and name not in optional_checks]
    report = {
        "sessionDate": datetime.now(timezone.utc).date().isoformat(),
        "observedInCurrentSandbox": True,
        "releaseReady": False,
        "scope": "Objective current-sandbox existence checks only. No credential file is read; no media, database or resume state is modified. Existence does not establish provenance, privacy review or approval.",
        "environmentObservation": "External/ignored directories can disappear between turns. Preserved workspace evidence and historical inspection results must not be interpreted as current raw-file availability.",
        "checks": checks,
        "counts": {
            "historicalCandidateVideosExpected": len(candidate_paths),
            "historicalCandidateVideosPresent": len(candidates_present),
            "webmFilesUnderRecordingRoot": len(webm_files),
            "contactSheetsNamedContactPng": len(contact_sheets),
            "databaseFilesUnderRecordingRoot": len(database_files),
            "resumeStateFiles": len(state_files),
            "runtimeFontFiles": len(font_files),
            "runtimeAudioFiles": len(audio_files),
            "sanitizedFlowResultsInEvidenceFlowDirectory": flow_count,
            "sanitizedFlowResultsGitTracked": tracked_flow_count,
            "sanitizedFlowResultsUntracked": flow_count - tracked_flow_count,
            "allSanitizedFlowResultsInEvidenceFlowDirectory": len(all_flow_paths),
            "independentSanitizedFlowResults": len(independent_flow_paths),
            "independentSanitizedFlowResultsGitTracked": tracked_independent_flow_count,
        },
        "runtimeMediaFiles": {
            "fonts": [str(path.relative_to(ROOT)) for path in font_files],
            "audio": [str(path.relative_to(ROOT)) for path in audio_files],
        },
        "approvalProvenance": {
            "approvedIntroductionAudioFileVerified": False,
            "note": "No current approved-asset manifest/provenance is available. A runtime audio file's existence alone must not be treated as the historically approved voice-01 introduction.",
        },
        "unavailableInCurrentSandbox": unavailable,
        "workspaceFiles": {name: workspace_file_status(relative) for name, relative in {
            "originalFixture": "lastrivon-erp/prisma/dev.db",
            "flowSummary": "training-video/evidence/aether-course-flow-summary.json",
            "mediaStatus": "training-video/evidence/media-production-status.json",
            "recordingCoverage": "training-video/evidence/recording-coverage.json",
            "courseSourceInventory": "training-video/source-inventory.json",
            "oldDemoVideo": "demo-video/Lastrivon-ERP-Full-Walkthrough.mp4",
        }.items()},
        "sanitizedFlowResultsInEvidenceFlowDirectory": flow_count,
        "allSanitizedFlowResultsInEvidenceFlowDirectory": len(all_flow_paths),
        "independentSanitizedFlowResults": len(independent_flow_paths),
        "trackedLabelCaution": "Present files can be untracked local work. gitTracked is measured independently and does not imply committed, pushed or approved.",
        "originalFixtureSha256": hashlib.sha256(original.read_bytes()).hexdigest() if original.is_file() else None,
        "oldDemoVideoAcceptableSubstitute": False,
        "historicalEvidenceInterpretation": "Media durations, hashes, inspection findings and recording-coverage counts in preserved reports describe previously inspected candidates. They do not assert current raw-file availability. Missing raw media cannot be reviewed, edited or certified now.",
        "requiredRecovery": [
            "Do not rerun completed mutations merely to recreate missing media.",
            "Rebuild disposable tooling/dependencies only with fresh external paths and explicit safeguards.",
            "The private Drive target folder has been created, but every upload still requires exact file-set and privacy-scope approval; no public sharing.",
            "Use only new independent scenarios for newly authorized recording; preserve the historical failed/passed result ledger.",
            "Preserve the packaged font provenance; re-establish approved-audio provenance and do not claim a draft/missing intro file is approved and available.",
        ],
    }
    save(EVIDENCE / "artifact-availability.json", report)

    media_path = EVIDENCE / "media-production-status.json"
    if media_path.is_file():
        media = load(media_path)
        media["currentArtifactAvailability"] = {"report": "evidence/artifact-availability.json", "sessionDate": report["sessionDate"], "observedInCurrentSandbox": True, **checks, "counts": report["counts"]}
        media.setdefault("voice", {})["approvedIntroductionAudioFileAvailable"] = False
        media["voice"]["approvedIntroductionAudioAvailabilityNote"] = report["approvalProvenance"]["note"]
        media["releaseReady"] = False
        save(media_path, media)

    coverage_path = EVIDENCE / "recording-coverage.json"
    if coverage_path.is_file():
        coverage = load(coverage_path)
        coverage["currentRawMediaAvailable"] = checks["allHistoricalCandidateVideosPresent"]
        coverage["currentHistoricalCandidateVideosPresent"] = len(candidates_present)
        coverage["artifactAvailabilityReport"] = "evidence/artifact-availability.json"
        save(coverage_path, coverage)
    print(json.dumps({"checks": checks, "counts": report["counts"], "unavailable": unavailable, "originalFixtureSha256": report["originalFixtureSha256"]}, indent=2))


if __name__ == "__main__":
    main()
