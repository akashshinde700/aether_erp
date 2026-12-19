#!/usr/bin/env python3
"""Trim a measured initial near-white prefix from a silent raw candidate.

The source and all derived media must remain outside Git. This does not approve
the resulting media and refuses files with audio/subtitle/data streams.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[2]


def file_sha256(path):
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("video", type=Path)
    parser.add_argument("inspection", type=Path, help="inspection.json produced by inspect-recording-media.py")
    parser.add_argument("output", type=Path, help="New .webm path; existing files are never overwritten")
    parser.add_argument("--ffmpeg", default=os.environ.get("FFMPEG_BINARY", "ffmpeg"))
    args = parser.parse_args()
    video = args.video.resolve()
    inspection_path = args.inspection.resolve()
    output = args.output.resolve()
    ffmpeg = str(Path(args.ffmpeg).resolve()) if args.ffmpeg != "ffmpeg" else args.ffmpeg
    if not video.is_file() or not inspection_path.is_file():
        parser.error("Source video and inspection report must exist")
    if output.suffix != ".webm" or output == video or output.exists():
        parser.error("Output must be a new .webm path different from the source")
    if output == ROOT or ROOT in output.parents:
        parser.error("Derived media must remain outside the Git repository")
    report = json.loads(inspection_path.read_text())
    source_hash = file_sha256(video)
    if report.get("sourceSha256") != source_hash:
        raise SystemExit("Inspection sourceSha256 does not match the video; inspect this exact source again")
    seconds = report.get("whitePrefix", {}).get("recommendedInitialTrimSeconds")
    if not isinstance(seconds, (int, float)) or seconds <= 0:
        raise SystemExit("A positive measured initial trim is required")
    if seconds >= float(report["containerSeconds"]):
        raise SystemExit("Trim must be shorter than the container")

    probe = subprocess.run([ffmpeg, "-hide_banner", "-i", str(video)], text=True, capture_output=True)
    stream_lines = [line for line in probe.stderr.splitlines() if line.strip().startswith("Stream #")]
    if any(": Audio:" in line or ": Subtitle:" in line or ": Data:" in line for line in stream_lines):
        raise SystemExit("Refusing to trim a file with audio/subtitle/data streams; trim silent raw video before narration")
    output.parent.mkdir(parents=True, exist_ok=True)
    command = [
        ffmpeg, "-y", "-hide_banner", "-loglevel", "warning", "-i", str(video),
        "-map", "0:v:0", "-vf", f"trim=start={seconds:.3f},setpts=PTS-STARTPTS",
        "-an", "-sn", "-dn", "-c:v", "libvpx-vp9", "-deadline", "good", "-cpu-used", "4", "-b:v", "2M", str(output),
    ]
    encoded = subprocess.run(command, text=True, capture_output=True)
    if encoded.returncode:
        sys.stderr.write(encoded.stderr)
        raise SystemExit(encoded.returncode)

    inspection_output = output.parent / f"{output.stem}-inspection"
    inspector = Path(__file__).with_name("inspect-recording-media.py")
    checked = subprocess.run([
        sys.executable, str(inspector), str(output), "--output-dir", str(inspection_output),
        "--ffmpeg", ffmpeg, "--samples", "0,0.5,1,2", "--full-scan", "--require-no-white-prefix",
    ], text=True, capture_output=True)
    result = {
        "sensitivity": "LOCAL ONLY",
        "source": str(video),
        "sourceSha256": source_hash,
        "output": str(output),
        "outputSha256": file_sha256(output),
        "trimSeconds": seconds,
        "verificationExitCode": checked.returncode,
        "verificationOutput": str(inspection_output),
        "approval": "not-approved",
        "note": "Only the measured initial prefix was trimmed. Complete visual, caption, zoom, transition, privacy and chapter review remains required.",
    }
    result_path = output.parent / f"{output.stem}-trim.json"
    result_path.write_text(json.dumps(result, indent=2) + "\n")
    print(json.dumps(result, indent=2))
    if checked.returncode:
        sys.stderr.write(checked.stdout + "\n" + checked.stderr)
        raise SystemExit("Trimmed output failed the fresh white-prefix gate; preserved as rejected")


if __name__ == "__main__":
    main()
