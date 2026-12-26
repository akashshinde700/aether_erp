# /brag output — Lastrivon ERP launch brief

> Ye folder [latent-spaces/brag](https://github.com/latent-spaces/brag) skill ke
> output format me hai: plan + composition brief + share copy.
> `brag.mp4` yahan **asal Playwright screenshots ki zoom slideshow + Hinglish
> narration (clip 01)** se render hua hai (22.2 sec, 1280×720) — Hyperframes
> wala full motion version tumhare PC par neeche wale command se banta hai.

## Angle (product story)
"Factory ka har order, har drawing, har rupya — ek hi screen se."
Quote-to-cash, procure-to-pay, plan-to-produce aur GST/Tally — chaar chains, ek ledger.

## 20-second composition (shots, real screens se)
| Sec | Screen | On-screen text |
|---|---|---|
| 0–3 | Login (`01-login.png`) | Lastrivon ERP — ShreeForge Industries, Pune |
| 3–7 | Dashboard (`02-home-dashboard.png`) | Aaj ka hisaab, ek nazar me |
| 7–11 | Quotations → Invoices (`06`, `08`) | Quote se invoice tak, GST auto |
| 11–15 | Jobcards + Vendor Portal (`09`, `16`) | Drawing PE → Head → Operator; vendor apne portal par |
| 15–18 | Trial Balance (`12`) | Stock aur ledger, hamesha match |
| 18–20 | End card | You built it. Now brag. |

Music/SFX: brag repo ke bundled tracks (Kenney SFX, ende.app music CC BY 4.0).

## Render karne ke liye (tumhare PC par)
```bash
# Node 22+ aur FFmpeg PATH par hona chahiye
npx skills add https://github.com/latent-spaces/brag --skill brag
# apne agent (Claude Code / Codex / Cursor...) me:
#   let's /brag --voice
# → brag-output/brag.mp4 + share copy
```
Ya bina setup: https://letsbrag.app/ par site link paste karo.

## Share copy (ready-to-post)
- `share-copy.md` dekho.
