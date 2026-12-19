#!/usr/bin/env python3
"""Measure candidate recording lead-in and create a local-only visual review sheet.

This is a media inspection tool, not an approval decision. It never uploads media.
Requires Pillow and an ffmpeg binary supplied through FFMPEG_BINARY or --ffmpeg.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[2]


def run(cmd, **kwargs):
    return subprocess.run(cmd, check=True, text=True, capture_output=True, **kwargs)


def file_sha256(path):
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def duration_and_stream(ffmpeg, video):
    probe = subprocess.run([ffmpeg, "-hide_banner", "-i", str(video)], text=True, capture_output=True)
    text = probe.stderr
    match = re.search(r"Duration: (\d+):(\d+):(\d+(?:\.\d+)?)", text)
    if not match:
        raise RuntimeError("Could not measure container duration")
    hours, minutes, seconds = match.groups()
    duration = int(hours) * 3600 + int(minutes) * 60 + float(seconds)
    stream = re.search(r"Video:.*? (\d{2,5})x(\d{2,5}).*? ([\d.]+) fps", text)
    return {
        "containerSeconds": round(duration, 3),
        "width": int(stream.group(1)) if stream else None,
        "height": int(stream.group(2)) if stream else None,
        "fps": float(stream.group(3)) if stream else None,
    }


def last_video_frame_seconds(ffmpeg, video, container_seconds):
    """Find a decodable video endpoint without assuming container == video duration.

    Input seeking resets showinfo timestamps, so add the seek offset back. Expand
    the seek window only when a longer audio stream leaves no video in the tail.
    """
    window = min(2.0, max(0.0, container_seconds))
    for _ in range(7):
        seek = max(0.0, container_seconds - window)
        result = run([
            ffmpeg, "-hide_banner", "-loglevel", "info", "-ss", str(seek), "-i", str(video),
            "-map", "0:v:0", "-an", "-vf", "showinfo", "-fps_mode", "passthrough", "-f", "null", "-",
        ])
        matches = re.findall(r"pts_time:([\d.]+)", result.stderr)
        if matches:
            return round(min(container_seconds, seek + float(matches[-1])), 6)
        if seek == 0:
            break
        window = min(container_seconds, max(window + 0.001, window * 4))
    return None


def white_prefix(ffmpeg, video, seconds):
    result = run([
        ffmpeg, "-hide_banner", "-loglevel", "info", "-i", str(video),
        "-t", str(seconds), "-vf", "signalstats,metadata=mode=print:file=-",
        "-an", "-f", "null", "-",
    ])
    blocks = re.findall(r"frame:(\d+)\s+pts:\d+\s+pts_time:([\d.]+)\n(.*?)(?=frame:\d+|\Z)", result.stdout, re.S)
    frames = []
    for frame, pts, body in blocks:
        values = {key: float(value) for key, value in re.findall(r"lavfi\.signalstats\.([A-Z]+)=([\d.]+)", body)}
        frames.append({
            "frame": int(frame), "seconds": float(pts),
            "yMin": values.get("YMIN"), "yAvg": values.get("YAVG"), "yMax": values.get("YMAX"),
            "nearWhite": values.get("YAVG", 0) >= 254 and values.get("YMIN", 0) >= 250,
        })
    first_non_white = next((frame for frame in frames if not frame["nearWhite"]), None)
    prefix = []
    for frame in frames:
        if not frame["nearWhite"]:
            break
        prefix.append(frame)
    return {
        "scanSecondsRequested": seconds,
        "framesScanned": len(frames),
        "nearWhitePrefixFrames": len(prefix),
        "nearWhitePrefixSeconds": round(first_non_white["seconds"] if first_non_white else (prefix[-1]["seconds"] + 0.04 if prefix else 0), 3),
        "firstNonWhiteFrame": first_non_white,
        "recommendedInitialTrimSeconds": first_non_white["seconds"] if first_non_white else None,
        "status": "measured-review-required" if first_non_white else "no-nonwhite-frame-in-scan",
        "note": "Trim only the measured initial near-white prefix. Later white/blank frames and frozen content still require visual review.",
    }


def full_video_scan(ffmpeg, video, fps, width, height):
    """Flag review candidates across every frame; these heuristics are not approval."""
    def parse_signal_frames(output):
        blocks = re.findall(r"frame:(\d+)\s+pts:\d+\s+pts_time:([\d.]+)\n(.*?)(?=frame:\d+|\Z)", output, re.S)
        rows = []
        for frame, pts, body in blocks:
            values = {key: float(value) for key, value in re.findall(r"lavfi\.signalstats\.([A-Z]+)=([\d.]+)", body)}
            rows.append({"frame": int(frame), "seconds": float(pts), "values": values})
        return rows

    result = run([
        ffmpeg, "-hide_banner", "-loglevel", "info", "-i", str(video),
        "-vf", "signalstats,metadata=mode=print:file=-,freezedetect=n=0.003:d=2",
        "-an", "-f", "null", "-",
    ])
    frames = []
    for item in parse_signal_frames(result.stdout):
        values = item["values"]
        y_min, y_avg, y_max = values.get("YMIN"), values.get("YAVG"), values.get("YMAX")
        frames.append({
            "frame": item["frame"], "seconds": item["seconds"],
            "nearWhite": y_avg is not None and y_min is not None and y_avg >= 254 and y_min >= 250,
            "lowDetail": None not in (y_min, y_avg, y_max) and 24 <= y_avg <= 245 and y_max - y_min <= 12,
        })

    # Caption/install-help pixels can make a blank global frame look detailed.
    # Measure the central ERP content separately so uniform white/gray/dark
    # transitions cannot hide behind small overlays. Known course frames are
    # 1440x900; the crop scales for other sufficiently large recordings.
    crop_w = max(2, (int((width or 1440) * 2 / 3) // 2) * 2)
    crop_h = max(2, (int((height or 900) * 3 / 5) // 2) * 2)
    crop_x = max(0, ((width or 1440) - crop_w) // 2 // 2 * 2)
    crop_y = max(0, int((height or 900) * 0.2) // 2 * 2)
    crop = f"crop={crop_w}:{crop_h}:{crop_x}:{crop_y}"
    central_result = run([
        ffmpeg, "-hide_banner", "-loglevel", "info", "-i", str(video),
        "-vf", f"{crop},signalstats,metadata=mode=print:file=-",
        "-an", "-f", "null", "-",
    ])
    central_frames = []
    for item in parse_signal_frames(central_result.stdout):
        values = item["values"]
        y_min, y_avg, y_max = values.get("YMIN"), values.get("YAVG"), values.get("YMAX")
        central_frames.append({
            "frame": item["frame"], "seconds": item["seconds"],
            "lowDetail": None not in (y_min, y_avg, y_max) and y_max - y_min <= 12,
        })

    def intervals(key, source):
        groups = []
        for frame in (item for item in source if item[key]):
            if not groups or frame["frame"] != groups[-1][-1]["frame"] + 1:
                groups.append([frame])
            else:
                groups[-1].append(frame)
        rows = [{
            "startSeconds": group[0]["seconds"],
            "endSeconds": round(group[-1]["seconds"] + 1 / (fps or 25), 3),
            "frames": len(group),
        } for group in groups]
        return {"count": len(rows), "frames": sum(row["frames"] for row in rows), "intervals": rows[:100], "truncated": len(rows) > 100}

    freezes = []
    start = None
    for line in result.stderr.splitlines():
        started = re.search(r"freeze_start:\s*([\d.]+)", line)
        ended = re.search(r"freeze_duration:\s*([\d.]+)", line)
        if started:
            start = float(started.group(1))
        elif ended and start is not None:
            freezes.append({"startSeconds": start, "durationSeconds": float(ended.group(1))})
            start = None
    near_white = intervals("nearWhite", frames)
    low_detail = intervals("lowDetail", frames)
    central_low_detail = intervals("lowDetail", central_frames)
    return {
        "framesScanned": len(frames),
        "lastFrameSeconds": frames[-1]["seconds"] if frames else None,
        "centralFramesScanned": len(central_frames),
        "centralLastFrameSeconds": central_frames[-1]["seconds"] if central_frames else None,
        "nearWhite": near_white,
        "lowDetail": low_detail,
        "centralLowDetail": {"crop": crop, "rangeThreshold": 12, **central_low_detail},
        "freezesAtLeastTwoSeconds": freezes,
        "status": "review-required" if near_white["frames"] or low_detail["frames"] or central_low_detail["frames"] or freezes else "no-heuristic-flags",
        "note": "Every-frame heuristics only. Global/central low detail and freezes can be legitimate static UI or transitions; every flagged interval still requires human review. Central uniformity can reveal blank content hidden by small captions/overlays.",
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("video", type=Path)
    parser.add_argument("--output-dir", type=Path, required=True)
    parser.add_argument("--ffmpeg", default=os.environ.get("FFMPEG_BINARY", "ffmpeg"))
    parser.add_argument("--white-scan-seconds", type=float, default=5)
    parser.add_argument("--samples", help="Comma-separated timestamps; default: 13 evenly spaced samples plus early frames")
    parser.add_argument("--require-no-white-prefix", action="store_true")
    parser.add_argument("--full-scan", action="store_true", help="Scan every frame for review heuristics and freezes; slower, never an approval gate")
    args = parser.parse_args()
    video = args.video.resolve()
    output = args.output_dir.resolve()
    if not video.is_file():
        parser.error("Video does not exist")
    if output == ROOT or ROOT in output.parents:
        parser.error("Raw frames and review sheets must remain outside the Git repository")
    if output.exists() and any(output.iterdir()):
        parser.error("Output directory is not empty; use a fresh directory to preserve prior evidence")
    output.mkdir(parents=True, exist_ok=True)
    ffmpeg = str(Path(args.ffmpeg).resolve()) if args.ffmpeg != "ffmpeg" else args.ffmpeg
    try:
        from PIL import Image, ImageDraw, ImageFont, ImageStat
    except ImportError as error:
        raise SystemExit("Pillow is required in the local media-tool environment") from error

    info = duration_and_stream(ffmpeg, video)
    duration = info["containerSeconds"]
    if args.samples:
        samples = [float(value) for value in args.samples.split(",")]
    else:
        samples = sorted(set([0, 0.5, 1, 2] + [round(duration * index / 12, 3) for index in range(13)]))
    container_latest_frame = max(0, duration - (1 / (info["fps"] or 25)))
    latest_frame = container_latest_frame
    measured_last_frame = last_video_frame_seconds(ffmpeg, video, duration)
    if measured_last_frame is not None:
        latest_frame = min(latest_frame, measured_last_frame)
    samples = [min(latest_frame, max(0, value)) for value in samples]
    prefix = white_prefix(ffmpeg, video, min(args.white_scan_seconds, duration))
    full_scan = full_video_scan(ffmpeg, video, info["fps"], info["width"], info["height"]) if args.full_scan else None
    frame_rows = []
    images = []
    for index, requested_timestamp in enumerate(samples):
        timestamp = requested_timestamp
        destination = None
        for attempt in range(4):
            timestamp = max(0, requested_timestamp - attempt / (info["fps"] or 25))
            filename = f"frame-{index:02d}-{timestamp:07.3f}s.png"
            destination = output / filename
            extracted = subprocess.run([ffmpeg, "-y", "-loglevel", "error", "-ss", str(timestamp), "-i", str(video), "-frames:v", "1", str(destination)], text=True, capture_output=True)
            if extracted.returncode == 0 and destination.is_file() and destination.stat().st_size > 0:
                break
            if destination.exists():
                destination.unlink()
        else:
            raise RuntimeError(f"No frame was produced at or before {requested_timestamp} seconds")
        image = Image.open(destination).convert("RGB")
        means = [round(value, 2) for value in ImageStat.Stat(image.resize((144, 90))).mean]
        row = {"file": filename, "requestedSeconds": requested_timestamp, "seconds": timestamp, "meanRgb": means, "nearWhiteByMean": min(means) >= 254}
        frame_rows.append(row)
        images.append((timestamp, image.copy()))

    thumb_w, thumb_h, label_h, columns = 480, 300, 30, 3
    rows = (len(images) + columns - 1) // columns
    sheet = Image.new("RGB", (thumb_w * columns, (thumb_h + label_h) * rows), (225, 228, 233))
    draw = ImageDraw.Draw(sheet)
    try:
        font = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", 17)
    except OSError:
        font = ImageFont.load_default()
    for index, (timestamp, image) in enumerate(images):
        image.thumbnail((thumb_w, thumb_h))
        x, y = (index % columns) * thumb_w, (index // columns) * (thumb_h + label_h)
        draw.text((x + 7, y + 5), f"{video.stem[:34]} | {timestamp:.3f}s", font=font, fill=(15, 23, 42))
        sheet.paste(image, (x, y + label_h))
    sheet_name = "contact.png"
    sheet.save(output / sheet_name)
    report = {
        "segment": video.stem,
        "sensitivity": "LOCAL ONLY: frames can contain private data; inspect before any release",
        "sourceSha256": file_sha256(video),
        "sourceBytes": video.stat().st_size,
        **info,
        "whitePrefix": prefix,
        "fullScan": full_scan,
        "sampling": {
            "containerDerivedLatestFrameSeconds": round(container_latest_frame, 6),
            "measuredLastVideoFrameSeconds": measured_last_frame,
            "latestRequestedSampleSeconds": max(samples) if samples else None,
            "note": "Container duration can exceed video duration when audio is longer. Samples are clamped to a measured decodable video endpoint, with at most three earlier-frame retries.",
        },
        "samples": frame_rows,
        "contactSheet": sheet_name,
        "approval": "not-approved",
        "chapterTimingsApproved": False,
        "fullFrameReviewCompleted": False,
    }
    (output / "inspection.json").write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n")
    print(json.dumps({"segment": video.stem, **info, "whitePrefix": prefix, "fullScan": full_scan, "sampleCount": len(samples), "output": str(output)}, indent=2))
    if args.require_no_white_prefix and prefix["nearWhitePrefixFrames"]:
        sys.exit(1)


if __name__ == "__main__":
    main()
