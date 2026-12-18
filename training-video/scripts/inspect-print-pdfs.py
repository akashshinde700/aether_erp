#!/usr/bin/env python3
"""Open generated print PDFs with pypdf and publish structural/text evidence.

This proves that a file parses and contains expected document text. It does NOT
prove that a native print dialog was completed. Install the tooling dependency
from requirements-pdf.txt in an external virtual environment, then pass PDF paths
and --output. Generated PDFs themselves remain outside Git.
"""
import argparse
import hashlib
import json
import unicodedata
from pathlib import Path

from pypdf import PdfReader
import pypdf


def markers_for(name: str) -> list[str]:
    lower = name.lower()
    if "quotation" in lower:
        return ["QUOTATION", "QUOTATION FOR"]
    if "quality" in lower:
        return ["QUALITY CERTIFICATE", "Certificate No."]
    if "jobcard" in lower:
        return ["JOB CARD", "Work order for the shop"]
    if "invoice" in lower:
        return ["TAX INVOICE", "Invoice No.", "BILL TO"]
    return []


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("pdfs", nargs="+", type=Path)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    entries = []
    for file in args.pdfs:
        raw = file.read_bytes()
        entry = {
            "file": file.name,
            "bytes": len(raw),
            "sha256": hashlib.sha256(raw).hexdigest(),
            "pdfHeader": raw[:4] == b"%PDF",
            "openedWith": f"pypdf {pypdf.__version__}",
        }
        try:
            reader = PdfReader(file)
            page_text = [(page.extract_text() or "") for page in reader.pages]
            raw_text = "\n".join(page_text)
            # Chromium may emit ﬁ/ﬂ ligatures; NFKC preserves the visible wording.
            text = unicodedata.normalize("NFKC", raw_text)
            markers = markers_for(file.name)
            entry.update({
                "parseOk": True,
                "encrypted": reader.is_encrypted,
                "pageCount": len(reader.pages),
                "pageTextCharacters": [len(value) for value in page_text],
                "textCharacters": len(text),
                "textNormalization": "NFKC (PDF ligatures normalized for marker checks)",
                "rawTextSha256": hashlib.sha256(raw_text.encode("utf-8")).hexdigest(),
                "textSha256": hashlib.sha256(text.encode("utf-8")).hexdigest(),
                "expectedMarkers": {marker: marker in text for marker in markers},
            })
        except Exception as error:
            entry.update({"parseOk": False, "error": str(error)})
        entries.append(entry)
    output = {
        "generatedBy": "training-video/scripts/inspect-print-pdfs.py",
        "fileCount": len(entries),
        "allParsed": all(entry.get("parseOk") for entry in entries),
        "allExpectedMarkersPresent": all(
            entry.get("parseOk")
            and entry.get("pageCount", 0) > 0
            and entry.get("textCharacters", 0) > 0
            and bool(entry.get("expectedMarkers"))
            and all(entry["expectedMarkers"].values())
            for entry in entries
        ),
        "interpretation": "pypdf successfully opened each file and extracted expected text. This is opened-PDF evidence, not proof of native print-dialog completion or final-video quality.",
        "nativePrintDialogAutomated": False,
        "files": entries,
    }
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(output, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"output": str(args.output), "fileCount": output["fileCount"], "allParsed": output["allParsed"], "allExpectedMarkersPresent": output["allExpectedMarkersPresent"]}, indent=2))
    if not output["allParsed"] or not output["allExpectedMarkersPresent"]:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
