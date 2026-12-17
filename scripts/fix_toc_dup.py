#!/usr/bin/env python3
"""Remove the duplicated first TOC entry that add_toc_placeholders.py injects
inside the TOC field paragraph (the entry also exists as a standalone entry
paragraph right after). Keeps: begin + instrText + separate; removes entry runs
after separate inside that paragraph."""
import sys, zipfile, shutil, re, os

path = sys.argv[1]
tmp = path + ".fixdir"
if os.path.exists(tmp): shutil.rmtree(tmp)
with zipfile.ZipFile(path) as z: z.extractall(tmp)

doc_path = os.path.join(tmp, "word", "document.xml")
with open(doc_path, encoding="utf-8") as f: xml = f.read()

# find paragraphs
paras = list(re.finditer(r"<w:p\b[^>]*>.*?</w:p>", xml, re.S))
fixed = 0
for m in paras:
    t = m.group(0)
    if 'fldCharType="begin"' in t and "TOC" in t and 'fldCharType="separate"' in t and "Executive Summary" in t:
        # find the run containing the separate fldChar, then keep only runs up to it
        runs = list(re.finditer(r"<w:r\b[^>]*>.*?</w:r>", t, re.S))
        cut_from = None
        for r in runs:
            if 'fldCharType="separate"' in r.group(0):
                cut_from = r.end()
                break
        if cut_from is None:
            continue
        # remove everything after the separate run until end of paragraph content
        rest = t[cut_from:]
        new_t = t[:cut_from] + rest[:0] + "</w:p>"
        # preserve possible trailing elements like bookmarks? keep simple: drop runs
        xml = xml[:m.start()] + new_t + xml[m.end():]
        fixed += 1
        print("removed duplicate first entry from TOC field paragraph")
        break

with open(doc_path, "w", encoding="utf-8") as f: f.write(xml)
print("paras fixed:", fixed)

out = path
if os.path.exists(out): os.remove(out)
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
    for root, _, files in os.walk(tmp):
        for fn in files:
            full = os.path.join(root, fn)
            z.write(full, os.path.relpath(full, tmp))
shutil.rmtree(tmp)
print("dedupe done")
