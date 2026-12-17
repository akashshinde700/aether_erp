#!/usr/bin/env python3
"""Generate sample engineering-drawing PDFs (assembly / subassembly / subpart)
for the Lastrivon demo, stored with UUID names like the app's upload flow."""
import json
import os
import uuid

from reportlab.lib.pagesizes import A4
from reportlab.pdfgen import canvas

UPLOAD_DIR = "/home/z/my-project/lastrivon-erp/uploads"
MANIFEST = "/home/z/my-project/scripts/pdf_manifest.json"
os.makedirs(UPLOAD_DIR, exist_ok=True)


def drawing_page(c, title, subtitle, rev, sheet, note=""):
    w, h = A4
    # drawing border + title block, engineering-drawing style
    c.setLineWidth(1.4)
    c.rect(20, 20, w - 40, h - 40)
    c.setLineWidth(0.8)
    c.rect(26, 26, w - 52, h - 52)
    # simple "part" outline
    c.setLineWidth(1.2)
    if sheet % 2 == 1:
        c.circle(w / 2, h / 2 + 40, 110)
        c.circle(w / 2, h / 2 + 40, 30)
        c.line(w / 2 - 130, h / 2 + 40, w / 2 + 130, h / 2 + 40)
        c.line(w / 2, h / 2 - 60, w / 2, h / 2 + 140)
    else:
        c.rect(w / 2 - 120, h / 2 - 60, 240, 160)
        c.line(w / 2 - 120, h / 2 + 40, w / 2 + 120, h / 2 + 40)
        for i in range(5):
            c.line(w / 2 - 100 + i * 50, h / 2 - 60, w / 2 - 100 + i * 50, h / 2 - 20)
    # title block
    tb_y = 44
    c.setLineWidth(1.0)
    c.rect(w - 260, tb_y, 234, 70)
    c.line(w - 260, tb_y + 24, w - 26, tb_y + 24)
    c.line(w - 260, tb_y + 48, w - 26, tb_y + 48)
    c.setFont("Helvetica-Bold", 8)
    c.drawString(w - 250, tb_y + 56, title[:44])
    c.setFont("Helvetica", 7)
    c.drawString(w - 250, tb_y + 33, subtitle[:60])
    c.drawString(w - 250, tb_y + 9, f"ShreeForge Industries  ·  REV {rev}  ·  SHEET {sheet}")
    c.setFont("Helvetica", 6)
    c.drawString(w - 250, tb_y + 1, "MATERIAL: SS304  ·  TOL +/-0.05  ·  DO NOT SCALE DRAWING")
    if note:
        c.setFont("Helvetica-Oblique", 8)
        c.drawString(34, h - 46, note)


def make_pdf(filename, title, subtitle, rev, pages, notes):
    stored = f"{uuid.uuid4()}.pdf"
    path = os.path.join(UPLOAD_DIR, stored)
    c = canvas.CanvasCanvas if False else canvas.Canvas(path, pagesize=A4)
    for i in range(pages):
        drawing_page(c, title, subtitle, rev, i + 1, notes[i] if i < len(notes) else "")
        c.showPage()
    c.save()
    size = os.path.getsize(path)
    return {"storedName": stored, "filename": filename, "pages": pages, "size": size}


docs = [
    # jobcard 7 — gear blanks EN19 (live project)
    make_pdf("gear-blank-EN19-assembly-rev-C.pdf", "GEAR BLANK EN19 - ASSEMBLY", "GB-114 / JC-26-00007 / OD 220mm x 60mm", "C", 3,
             ["ASSEMBLY OVERVIEW — 3 sheets", "SECTION A-A, BORE DETAIL 2:1", "TOLERANCE & SURFACE FINISH TABLE"]),
    make_pdf("gear-blank-hub-subassembly.pdf", "GEAR BLANK HUB - SUBASSEMBLY", "GB-114-HUB / press fit H7/k6", "B", 2,
             ["HUB DETAIL & FIT SCHEDULE", "KEYWAY 12x8 SLOT DETAIL"]),
    make_pdf("gear-blank-keyway-subpart.pdf", "KEYWAY SUBPART - MACHINED SLOT", "GB-114-KW / width 12 +0.0/-0.1", "A", 1,
             ["KEYWAY SLOT — SINGLE SHEET"]),
    make_pdf("inspection-plan-GB114.pdf", "INSPECTION PLAN GB-114", "QAP rev 2 — dimensional + hardness", "2", 1,
             ["HOLD POINTS: H1 OD, H2 BORE, H3 HARDNESS"]),
    # jobcard 8 — flange DN50 (live project)
    make_pdf("flange-DN50-assembly-rev-B.pdf", "FLANGE DN50 - ASSEMBLY", "FL-450 / JC-26-00008 / ASME B16.5", "B", 2,
             ["ASSEMBLY OVERVIEW", "BOLT HOLE PCD DETAIL"]),
    make_pdf("flange-DN50-gasket-subpart.pdf", "FLANGE DN50 - GASKET SUBPART", "FL-450-GSK / SS316L spiral wound", "A", 1,
             ["GASKET DETAIL — SINGLE SHEET"]),
    # jobcard 1 — completed history project
    make_pdf("flange-DN50-assembly-rev-A.pdf", "FLANGE DN50 - ASSEMBLY (HISTORY)", "FL-450 / JC-26-00001 / first revision", "A", 2,
             ["ASSEMBLY OVERVIEW", "RAISED FACE DETAIL"]),
]

with open(MANIFEST, "w", encoding="utf-8") as f:
    json.dump(docs, f, indent=1)
print(f"generated {len(docs)} sample PDFs -> {UPLOAD_DIR}")
for d in docs:
    print(f"  {d['filename']:45s} {d['pages']}p {d['size']}B")
