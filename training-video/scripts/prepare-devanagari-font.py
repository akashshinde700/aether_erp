#!/usr/bin/env python3
"""Package the full OFL Noto Devanagari variable font as WOFF2 and validate captions.

This preserves all source glyphs/layout tables instead of risking a subset shaping
regression. Cmap/HarfBuzz checks are not visual shaping or human approval.
"""
import argparse
import hashlib
import json
from pathlib import Path
import shutil
from datetime import datetime, timezone

from fontTools import __version__ as fonttools_version
from fontTools.ttLib import TTFont
import uharfbuzz as hb

ROOT = Path(__file__).resolve().parents[2]
DEFAULT_OUTPUT = ROOT / "training-video/runtime/fonts"
DEFAULT_EVIDENCE = ROOT / "training-video/evidence/font-provenance.json"
DEFAULT_CAPTIONS = ROOT / "training-video/scripts/course-captions.hi.DRAFT.json"


def sha256(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def git_blob_sha1(path):
    data = path.read_bytes()
    return hashlib.sha1(f"blob {len(data)}\0".encode() + data).hexdigest()


def feature_tags(font):
    tags = set()
    for table_name in ("GSUB", "GPOS"):
        if table_name not in font:
            continue
        table = font[table_name].table
        if table.FeatureList:
            tags.update(record.FeatureTag for record in table.FeatureList.FeatureRecord)
    return sorted(tags)


def script_tags(font):
    tags = set()
    for table_name in ("GSUB", "GPOS"):
        if table_name not in font:
            continue
        table = font[table_name].table
        if table.ScriptList:
            tags.update(record.ScriptTag for record in table.ScriptList.ScriptRecord)
    return sorted(tags)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--source", type=Path, required=True)
    parser.add_argument("--license", type=Path, required=True)
    parser.add_argument("--source-commit", required=True)
    parser.add_argument("--expected-source-blob-sha", required=True)
    parser.add_argument("--expected-license-blob-sha", required=True)
    parser.add_argument("--captions", type=Path, default=DEFAULT_CAPTIONS)
    parser.add_argument("--output-dir", type=Path, default=DEFAULT_OUTPUT)
    parser.add_argument("--evidence", type=Path, default=DEFAULT_EVIDENCE)
    args = parser.parse_args()
    source = args.source.resolve()
    license_path = args.license.resolve()
    captions_path = args.captions.resolve()
    output_dir = args.output_dir.resolve()
    evidence_path = args.evidence.resolve()
    if output_dir != DEFAULT_OUTPUT and (output_dir == ROOT or ROOT in output_dir.parents):
        parser.error("Use the default ignored runtime font directory or an external output directory")
    if git_blob_sha1(source) != args.expected_source_blob_sha:
        raise SystemExit("Source font Git blob SHA-1 mismatch")
    if git_blob_sha1(license_path) != args.expected_license_blob_sha:
        raise SystemExit("License Git blob SHA-1 mismatch")
    caption_document = json.loads(captions_path.read_text())
    captions = caption_document.get("captions") or {}
    if caption_document.get("language") != "hi" or not captions:
        raise SystemExit("A non-empty Hindi caption map is required")
    output_dir.mkdir(parents=True, exist_ok=True)
    destination = output_dir / "NotoSansDevanagari.woff2"
    license_destination = output_dir / "OFL.txt"
    temporary = output_dir / ".NotoSansDevanagari.tmp.woff2"
    temporary_ttf = output_dir / ".NotoSansDevanagari.tmp.ttf"
    if destination.exists() or license_destination.exists() or temporary.exists() or temporary_ttf.exists():
        raise SystemExit("Font output already exists; use a fresh output directory to preserve prior evidence")

    source_font = TTFont(source)
    source_cmap = source_font.getBestCmap() or {}
    required = {ord(character) for text in captions.values() if isinstance(text, str) for character in text if not character.isspace()}
    missing_source = sorted(required - set(source_cmap))
    if missing_source:
        raise SystemExit(f"Source font lacks caption codepoints: {[f'U+{value:04X}' for value in missing_source]}")

    # Convert the complete variable font; do not subset away shaping glyphs/features.
    source_features = feature_tags(source_font)
    source_scripts = script_tags(source_font)
    source_font.flavor = "woff2"
    source_font.save(temporary)
    source_font.close()
    try:
        packaged = TTFont(temporary)
        packaged_cmap = packaged.getBestCmap() or {}
        missing_packaged = sorted(required - set(packaged_cmap))
        if missing_packaged:
            raise RuntimeError(f"Packaged font lacks caption codepoints: {[f'U+{value:04X}' for value in missing_packaged]}")
        axes = [(axis.axisTag, axis.minValue, axis.defaultValue, axis.maxValue) for axis in packaged["fvar"].axes] if "fvar" in packaged else []
        tags = feature_tags(packaged)
        scripts = script_tags(packaged)
        missing_features = sorted(set(source_features) - set(tags))
        missing_scripts = sorted(set(source_scripts) - set(scripts))
        if missing_features or missing_scripts:
            raise RuntimeError(f"Packaged font did not preserve source layout tables: features={missing_features}, scripts={missing_scripts}")
        if not {"deva", "dev2"}.issubset(set(scripts)):
            raise RuntimeError("Packaged font lacks Devanagari script tables")
        family = packaged["name"].getDebugName(1)
        subfamily = packaged["name"].getDebugName(2)
        glyph_count = len(packaged.getGlyphOrder())
        cmap_count = len(packaged_cmap)
        # Some HarfBuzz builds cannot decode WOFF2. Round-trip the actual
        # packaged tables back to TTF for the missing-glyph smoke test.
        packaged.flavor = None
        packaged.save(temporary_ttf)
        packaged.close()

        blob = hb.Blob.from_file_path(str(temporary_ttf))
        face = hb.Face(blob)
        font = hb.Font(face)
        font.scale = (face.upem, face.upem)
        if hasattr(hb, "ot_font_set_funcs"):
            hb.ot_font_set_funcs(font)
        if axes:
            font.set_variations({"wght": 600, "wdth": 100})
        missing_glyph_captions = []
        for step_id, text in captions.items():
            buffer = hb.Buffer()
            buffer.add_str(text)
            buffer.guess_segment_properties()
            hb.shape(font, buffer, {"kern": True, "liga": True})
            if not buffer.glyph_infos or any(info.codepoint == 0 for info in buffer.glyph_infos):
                missing_glyph_captions.append(step_id)
        if missing_glyph_captions:
            raise RuntimeError(f"HarfBuzz missing-glyph smoke failed for: {missing_glyph_captions}")

        report = {
            "sessionDate": datetime.now(timezone.utc).date().isoformat(),
            "status": "packaged-and-static-validation-passed",
            "source": {
                "project": "google/fonts",
                "commit": args.source_commit,
                "fontPath": "ofl/notosansdevanagari/NotoSansDevanagari[wdth,wght].ttf",
                "fontUrl": f"https://github.com/google/fonts/blob/{args.source_commit}/ofl/notosansdevanagari/NotoSansDevanagari%5Bwdth,wght%5D.ttf",
                "licensePath": "ofl/notosansdevanagari/OFL.txt",
                "licenseUrl": f"https://github.com/google/fonts/blob/{args.source_commit}/ofl/notosansdevanagari/OFL.txt",
                "fontBlobSha1": args.expected_source_blob_sha,
                "licenseBlobSha1": args.expected_license_blob_sha,
                "fontSha256": sha256(source),
                "licenseSha256": sha256(license_path),
                "license": "SIL Open Font License 1.1; license text copied beside the packaged font",
            },
            "package": {
                "file": "NotoSansDevanagari.woff2",
                "sha256": sha256(temporary),
                "bytes": temporary.stat().st_size,
                "family": family,
                "subfamily": subfamily,
                "format": "WOFF2 conversion of the complete variable font; no glyph subsetting",
                "axes": axes,
                "glyphCount": glyph_count,
                "cmapCodepoints": cmap_count,
                "layoutFeatureCount": len(tags),
                "layoutFeatures": tags,
                "sourceLayoutFeatureCount": len(source_features),
                "allSourceLayoutFeaturesPreserved": True,
                "scriptTags": scripts,
                "allSourceScriptTagsPreserved": True,
            },
            "validation": {
                "captionFileSha256": sha256(captions_path),
                "captionCount": len(captions),
                "requiredNonWhitespaceCodepoints": len(required),
                "missingCaptionCodepoints": [],
                "harfbuzzVersion": hb.version_string(),
                "harfbuzzInput": "FontTools round-trip of the packaged WOFF2 tables to temporary TTF; used because this HarfBuzz build does not decode WOFF2",
                "harfbuzzVariation": {"wght": 600, "wdth": 100},
                "harfbuzzCaptionsChecked": len(captions),
                "missingGlyphCaptions": [],
                "fonttoolsVersion": fonttools_version,
                "scope": "Cmap, layout-table and HarfBuzz missing-glyph smoke only; not visual shaping, synchronization, narration or human approval",
            },
            "shapingApproved": False,
            "humanApproval": False,
            "releaseReady": False,
        }
        if evidence_path.exists():
            previous = json.loads(evidence_path.read_text())
            for key in ("commit",):
                if previous.get("source", {}).get(key) != report["source"][key]:
                    raise RuntimeError("Existing provenance belongs to a different source commit; choose a fresh evidence path")
            if previous.get("validation", {}).get("captionFileSha256") != report["validation"]["captionFileSha256"]:
                raise RuntimeError("Existing provenance belongs to different captions; choose a fresh evidence path")
            report["priorPackageSha256"] = previous.get("package", {}).get("sha256")
        temporary.replace(destination)
        shutil.copyfile(license_path, license_destination)
        evidence_path.parent.mkdir(parents=True, exist_ok=True)
        evidence_path.write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n")
        (output_dir / "provenance.json").write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n")
        print(json.dumps({"status": report["status"], "package": report["package"], "validation": report["validation"]}, indent=2, ensure_ascii=False))
    finally:
        if temporary.exists():
            temporary.unlink()
        if temporary_ttf.exists():
            temporary_ttf.unlink()


if __name__ == "__main__":
    main()
