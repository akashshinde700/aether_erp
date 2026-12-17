#!/usr/bin/env python3
"""Post-process footers: map section order -> footer files, patch PAGE instrText
with explicit format switches, and strip empty <w:pgNumType/>."""
import sys, zipfile, shutil, re, os

path = sys.argv[1]
tmp = path + ".tmpdir"
if os.path.exists(tmp): shutil.rmtree(tmp)
with zipfile.ZipFile(path) as z: z.extractall(tmp)

doc_path = os.path.join(tmp, "word", "document.xml")
rels_path = os.path.join(tmp, "word", "_rels", "document.xml.rels")
with open(doc_path, encoding="utf-8") as f: doc = f.read()
with open(rels_path, encoding="utf-8") as f: rels = f.read()

# rId -> footer file map
rid_to_file = dict(re.findall(r'<Relationship[^>]*Id="([^"]+)"[^>]*Target="(footer\d+\.xml)"', rels))
# also match reversed attr order
for m in re.findall(r'<Relationship[^>]*Target="(footer\d+\.xml)"[^>]*Id="([^"]+)"', rels):
    rid_to_file[m[1]] = m[0]

# find footerReference rIds in document order
refs = re.findall(r'<w:footerReference[^>]*r:id="([^"]+)"', doc)
print("footerReference order:", refs, "->", [rid_to_file.get(r) for r in refs])

# First referenced footer = front matter (Roman), second = body (Arabic)
seen, order = set(), []
for r in refs:
    f = rid_to_file.get(r)
    if f and f not in seen:
        seen.add(f); order.append(f)

def patch_footer(fname, fmt):
    fpath = os.path.join(tmp, "word", fname)
    with open(fpath, encoding="utf-8") as f: xml = f.read()
    xml2 = re.sub(r'(<w:instrText[^>]*>)\s*PAGE\s*(</w:instrText>)',
                  r'\1 PAGE \\* %s \\* MERGEFORMAT \2' % fmt, xml)
    if xml2 != xml:
        with open(fpath, "w", encoding="utf-8") as f: f.write(xml2)
        print("patched", fname, "->", fmt)
    else:
        print("WARN: no PAGE field found in", fname)

if len(order) >= 1: patch_footer(order[0], "ROMAN")
if len(order) >= 2: patch_footer(order[1], "arabic")

# strip empty pgNumType from document.xml
doc2 = doc.replace("<w:pgNumType/>", "")
if doc2 != doc:
    with open(doc_path, "w", encoding="utf-8") as f: f.write(doc2)
    print("removed empty pgNumType tags")

# rezip
out = path
if os.path.exists(out): os.remove(out)
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
    for root, _, files in os.walk(tmp):
        for fn in files:
            full = os.path.join(root, fn)
            z.write(full, os.path.relpath(full, tmp))
shutil.rmtree(tmp)
print("footer patch done")
