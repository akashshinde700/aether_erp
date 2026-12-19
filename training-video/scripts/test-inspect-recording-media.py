#!/usr/bin/env python3
"""Functional tests for inspect-recording-media.py using synthetic external media.

These tests exercise heuristics and sampling only. They never approve course media.
"""
import argparse
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
from datetime import datetime, timezone

ROOT = Path(__file__).resolve().parents[2]
INSPECTOR = ROOT / "training-video/scripts/inspect-recording-media.py"


def run(command, **kwargs):
    return subprocess.run(command, check=True, text=True, capture_output=True, **kwargs)


def make_video(ffmpeg, source, destination, *extra):
    run([ffmpeg, "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", source, *extra, "-y", str(destination)])


def inspect(python, ffmpeg, video, output, full_scan=True):
    command = [str(python), str(INSPECTOR), str(video), "--output-dir", str(output), "--ffmpeg", ffmpeg]
    if full_scan:
        command.append("--full-scan")
    run(command)
    return json.loads((output / "inspection.json").read_text())


def metrics(report):
    scan = report.get("fullScan") or {}
    central = scan.get("centralLowDetail") or {}
    return {
        "containerSeconds": report["containerSeconds"],
        "framesScanned": scan.get("framesScanned"),
        "centralFramesScanned": scan.get("centralFramesScanned"),
        "centralLowDetailFrames": central.get("frames"),
        "centralLowDetailIntervals": central.get("count"),
        "sampleCount": len(report["samples"]),
        "measuredLastVideoFrameSeconds": report["sampling"]["measuredLastVideoFrameSeconds"],
        "latestRequestedSampleSeconds": report["sampling"]["latestRequestedSampleSeconds"],
        "approval": report["approval"],
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--ffmpeg", required=True)
    parser.add_argument("--output", type=Path, default=ROOT / "training-video/evidence/inspector-functional-tests.json")
    args = parser.parse_args()
    ffmpeg = str(Path(args.ffmpeg).resolve())
    # Do not resolve the venv symlink: doing so would lose its site-packages.
    python = Path(sys.executable)
    cases = {}
    with tempfile.TemporaryDirectory(prefix="aether-inspector-tests-") as temporary:
        root = Path(temporary)
        blank = root / "blank.mp4"
        nonblank = root / "nonblank.mp4"
        solid_center = root / "solid-center.mp4"
        make_video(ffmpeg, "color=c=white:s=1440x900:r=5:d=3", blank, "-frames:v", "15", "-c:v", "libx264", "-pix_fmt", "yuv420p")
        make_video(ffmpeg, "testsrc2=s=1440x900:r=5:d=3", nonblank, "-frames:v", "15", "-c:v", "libx264", "-pix_fmt", "yuv420p")
        make_video(ffmpeg, "color=c=white:s=1440x900:r=5:d=3", solid_center, "-vf", "drawbox=x=240:y=180:w=960:h=540:color=black:t=fill", "-frames:v", "15", "-c:v", "libx264", "-pix_fmt", "yuv420p")

        blank_report = inspect(python, ffmpeg, blank, root / "blank-review")
        nonblank_report = inspect(python, ffmpeg, nonblank, root / "nonblank-review")
        solid_report = inspect(python, ffmpeg, solid_center, root / "solid-center-review")
        cases["uniformWhiteBlank"] = metrics(blank_report)
        cases["detailedControl"] = metrics(nonblank_report)
        cases["uniformSolidCenterConservativeFlag"] = metrics(solid_report)

        assert cases["uniformWhiteBlank"]["framesScanned"] == 15
        assert cases["uniformWhiteBlank"]["centralFramesScanned"] == 15
        assert cases["uniformWhiteBlank"]["centralLowDetailFrames"] == 15
        assert cases["detailedControl"]["framesScanned"] == 15
        assert cases["detailedControl"]["centralFramesScanned"] == 15
        assert cases["detailedControl"]["centralLowDetailFrames"] == 0
        # A uniform black rectangle is not automatically blank; conservative
        # review flags are expected and must not be interpreted as detection truth.
        assert cases["uniformSolidCenterConservativeFlag"]["centralLowDetailFrames"] == 15

        longer_audio = root / "longer-audio.mp4"
        run([
            ffmpeg, "-hide_banner", "-loglevel", "error",
            "-f", "lavfi", "-i", "testsrc2=s=320x180:r=10:d=1",
            "-f", "lavfi", "-i", "sine=frequency=1000:sample_rate=48000:duration=2",
            "-map", "0:v:0", "-map", "1:a:0", "-c:v", "libx264", "-pix_fmt", "yuv420p",
            "-c:a", "aac", "-t", "2", "-y", str(longer_audio),
        ])
        audio_review = root / "longer-audio-review"
        audio_report = inspect(python, ffmpeg, longer_audio, audio_review, full_scan=False)
        cases["longerAudioDefaultSampling"] = metrics(audio_report)
        assert cases["longerAudioDefaultSampling"]["containerSeconds"] >= 1.5
        assert cases["longerAudioDefaultSampling"]["measuredLastVideoFrameSeconds"] < 1.2
        assert cases["longerAudioDefaultSampling"]["latestRequestedSampleSeconds"] <= 1.0
        assert cases["longerAudioDefaultSampling"]["sampleCount"] > 0
        assert audio_report["fullScan"] is None

        before = hashlib.sha256((audio_review / "inspection.json").read_bytes()).hexdigest()
        repeated = subprocess.run([
            str(python), str(INSPECTOR), str(longer_audio), "--output-dir", str(audio_review), "--ffmpeg", ffmpeg,
        ], text=True, capture_output=True)
        after = hashlib.sha256((audio_review / "inspection.json").read_bytes()).hexdigest()
        assert repeated.returncode != 0 and "not empty" in repeated.stderr
        assert before == after

    assert all(case["approval"] == "not-approved" for case in cases.values())
    version = run([ffmpeg, "-version"]).stdout.splitlines()[0]
    report = {
        "sessionDate": datetime.now(timezone.utc).date().isoformat(),
        "status": "passed",
        "scope": "Synthetic functional tests of frame sampling and review heuristics only; not course-media, Hindi, privacy, chapter or release approval.",
        "ffmpegVersion": version,
        "cases": cases,
        "expectedLimitation": "Uniform solid-color content can be flagged as low detail. Flags require human review; zero flags never grant approval.",
        "preservationCheck": {"nonEmptyOutputRejected": True, "priorInspectionSha256Unchanged": True},
        "rawFixturesRetained": False,
        "releaseReady": False,
    }
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n")
    print(json.dumps(report, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
