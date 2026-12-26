# Hinglish Deep Guide — audio + script

> Poori likhit guide: [`../lastrivon-erp/docs/HINGLISH_DEEP_GUIDE.md`](../lastrivon-erp/docs/HINGLISH_DEEP_GUIDE.md)
> Audio page: `index.html` is folder me (koi bhi static server se kholo, jaise `python3 -m http.server` repo root par).

## Audio (natural women voice, Hinglish/Hindi narration)
| File | Topic | Time |
|---|---|---|
| `audio/00-poora-flow-ek-saath.mp3` | **Poora flow ek saath** (saare clips jude hue) | 12:37 |
| `audio/01-project-kya-hai.mp3` | Project kya hai, ShreeForge, 4 chains | 1:09 |
| `audio/02-chalana-login-roles.mp3` | Chalana kaise, login, 7 roles | 1:12 |
| `audio/03-masters-setup.mp3` | Parties, items, warehouse, BOM, users, numbering | 1:25 |
| `audio/04-purchase-chain.mp3` | Indent → PO → GRN QC → vendor bill | 1:17 |
| `audio/05-inventory.mp3` | Stock ledger, no-negative, customer material | 1:10 |
| `audio/06-manufacturing-drawing.mp3` | Jobcard, drawing PE→DH→Operator, QC/rework, vendor work | 1:24 |
| `audio/07-sales-chain.mp3` | CRM → quotation → order → invoice → dispatch → payment | 1:10 |
| `audio/08-accounting-gst-tally.mp3` | Journals, reports, aging, GST/Tally ki asal limits | 1:15 |
| `audio/09-baaki-modules.mp3` | Service, MRP, scheduling, search, offline limit | 1:09 |
| `audio/10-test-proof-aapko-kya-karna.mp3` | 63/63 flow PASS, 968 tests, issues fixed, tumhare next steps | 1:26 |

## Script
- `narration-script.hi.md` — wahi lines jo boli gayi hain (Devanagari, natural Hinglish style).
- `narration-lines.json` — `demo-video/tts.py` (OmniVoice) format: `[{"id","title","text"}]`.
  Apne PC (CUDA GPU) par VoiceStudio ki female Indian reference voice ke saath dobara banane ke liye:
  ```bash
  pip install omnivoice soundfile   # + torch CUDA pehle (see OmniVoice README)
  python demo-video/tts.py hinglish-deep-guide/narration-lines.json out_dir
  ```
  (`tts.py` me REF path tumhare VoiceStudio sample ki taraf badalna.)

## Video
- `../brag-output/brag.mp4` — 22-sec launch slideshow (asal screenshots + clip-01 narration).
  Poori Hyperframes wali brag video ke liye `../brag-output/README.md` ke commands dekho.
