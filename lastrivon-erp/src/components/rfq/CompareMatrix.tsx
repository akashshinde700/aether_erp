"use client";

import { Fragment, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { AlertTriangle, Check, Crown, RefreshCcw, ShoppingCart, Timer, Trophy, Wand2, X } from "lucide-react";
import { Button, Textarea, cn } from "@/components/ui";
import { fmtDate } from "@/lib/format";
import {
  MIN_REASON_LENGTH, awardPremium, checkAwardPicks, inr, r2, r3, unawardedRequisitionLines, type AwardPickInput, type Comparison, type Offer,
} from "@/lib/rfq";
import { callApi, ErrorNote, Modal } from "./dialogs";

export type SupplierRating = { label: string; tone: "green" | "amber" | "red" | "slate"; detail: string };

const RATING_TONE: Record<SupplierRating["tone"], string> = {
  green: "bg-emerald-50 text-emerald-700 ring-emerald-200",
  amber: "bg-amber-50 text-amber-700 ring-amber-200",
  red: "bg-rose-50 text-rose-700 ring-rose-200",
  slate: "bg-slate-100 text-slate-600 ring-slate-200",
};

type AwardResult = {
  purchaseOrders: { id: number; number: string; partyName: string; total: number }[];
  failed: { partyName: string; error: string }[];
  requisitionOrdered: boolean;
};

/**
 * Supplier quote comparison: rows = RFQ lines, columns = suppliers. L1 (lowest landed unit cost)
 * is green, L2 amber. While the RFQ is open, a purchaser picks a supplier per line (a reason is
 * needed when it is not L1) and awards — one purchase order is raised per awarded supplier.
 */
export function CompareMatrix({
  rfqId, version, status, canAward, cmp, ratings, poByParty,
}: {
  rfqId: number;
  version: string;
  status: string;
  canAward: boolean;
  cmp: Comparison;
  ratings: Record<number, SupplierRating>;
  poByParty: Record<number, { id: number; number: string }>;
}) {
  const router = useRouter();
  const editable = canAward && status === "QUOTED";
  const decided = status === "AWARDED" || status === "CLOSED";

  const initialPicks = useMemo(() => {
    const p: Record<number, number | null> = {};
    if (decided) {
      for (const row of cmp.rows) {
        const o = row.offers.find((x) => x?.awarded);
        p[row.line.id] = o ? o.quoteId : null;
      }
    }
    return p;
  }, [cmp, decided]);
  const [picks, setPicks] = useState<Record<number, number | null>>(initialPicks);
  const [reasons, setReasons] = useState<Record<number, string>>({});
  const [qtys, setQtys] = useState<Record<number, string>>({});
  const [note, setNote] = useState("");
  const [tried, setTried] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [serverError, setServerError] = useState("");
  const [result, setResult] = useState<AwardResult | null>(null);

  const quoteIndex = (quoteId: number) => cmp.quotes.findIndex((q) => q.quoteId === quoteId);
  const offerOf = (lineId: number, quoteId: number | null | undefined): Offer | null => {
    if (!quoteId) return null;
    const row = cmp.rows.find((r) => r.line.id === lineId);
    const qi = quoteIndex(quoteId);
    return row && qi >= 0 ? row.offers[qi] : null;
  };

  const pickList: AwardPickInput[] = cmp.rows
    .filter((r) => picks[r.line.id])
    .map((r) => ({
      rfqLineId: r.line.id,
      quoteId: picks[r.line.id] as number,
      qty: qtys[r.line.id]?.trim() ? Number(qtys[r.line.id]) : null,
      reason: reasons[r.line.id]?.trim() || null,
    }));
  const check = pickList.length ? checkAwardPicks(cmp, pickList) : null;
  const premium = awardPremium(cmp, pickList);
  // Requisition lines left out are not ordered by this RFQ (the requisition is marked ordered), so
  // the award note becomes mandatory — the server refuses the award without it.
  const leftOut = unawardedRequisitionLines(cmp, pickList);
  const noteRequired = leftOut.length > 0 && pickList.some((p) => cmp.rows.some((r) => r.line.id === p.rfqLineId && r.line.fromRequisition));
  const noteShort = note.trim().length < MIN_REASON_LENGTH;

  // One purchase order per supplier: lines and landed value (cheap — recomputed every render).
  const groups = (() => {
    const map = new Map<number, { quoteId: number; partyName: string; lines: number; value: number }>();
    for (const p of pickList) {
      const o = offerOf(p.rfqLineId, p.quoteId);
      const q = cmp.quotes.find((x) => x.quoteId === p.quoteId);
      if (!o || !q) continue;
      // Same quantity as awardPremium and the purchase order: the order qty typed, else the quoted qty.
      const qty = p.qty !== null && p.qty !== undefined && p.qty > 0 ? r3(p.qty) : o.qty;
      const g = map.get(p.quoteId) ?? { quoteId: p.quoteId, partyName: q.partyName, lines: 0, value: 0 };
      g.lines += 1;
      g.value = r2(g.value + o.landedUnit * qty);
      map.set(p.quoteId, g);
    }
    return [...map.values()];
  })();

  function pick(lineId: number, quoteId: number) {
    if (!editable) return;
    setPicks((p) => ({ ...p, [lineId]: p[lineId] === quoteId ? null : quoteId }));
    setServerError("");
  }
  function awardAllL1() {
    const next: Record<number, number | null> = {};
    for (const s of cmp.suggested) next[s.rfqLineId] = s.quoteId;
    setPicks(next);
    setReasons({});
    setQtys({});
    setTried(false);
    setServerError("");
  }

  async function submitAward() {
    setBusy(true);
    setServerError("");
    const res = await callApi(`/api/rfqs/${rfqId}/award`, "POST", { picks: pickList, reason: note.trim(), version });
    setBusy(false);
    if (!res.ok) {
      setServerError(res.data?.error || "Award failed");
      return;
    }
    setResult({ purchaseOrders: res.data.purchaseOrders ?? [], failed: res.data.failed ?? [], requisitionOrdered: Boolean(res.data.requisitionOrdered) });
    router.refresh();
  }

  const needsReason = (lineId: number) => {
    const o = offerOf(lineId, picks[lineId]);
    return Boolean(o && o.rank !== 1);
  };
  const reasonShort = (lineId: number) => (reasons[lineId]?.trim().length ?? 0) < MIN_REASON_LENGTH;

  if (!cmp.quotes.length) {
    return (
      <div className="rounded-xl bg-white p-10 text-center shadow-sm ring-1 ring-slate-200">
        <p className="text-sm font-medium text-slate-700">No quotes to compare yet</p>
        <p className="mt-1 text-sm text-slate-500">Record the suppliers&apos; quotes on the RFQ first.</p>
        <div className="mt-4 flex justify-center"><Link href={`/rfqs/${rfqId}`} className="text-sm font-medium text-indigo-700 hover:underline">Back to the RFQ</Link></div>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3 text-xs text-slate-500">
        <span className="inline-flex items-center gap-1.5"><span className="h-3 w-3 rounded-sm bg-emerald-100 ring-1 ring-emerald-300" /> L1 — lowest landed cost per unit</span>
        <span className="inline-flex items-center gap-1.5"><span className="h-3 w-3 rounded-sm bg-amber-100 ring-1 ring-amber-300" /> L2 — second lowest</span>
        <span>Expired or rejected quotes are not ranked. Landed = net rate + share of freight / other charges, excl. GST. Judged on {fmtDate(cmp.asOf)}.</span>
      </div>

      <div className="overflow-x-auto rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
        <table className="w-full min-w-[720px] border-collapse text-sm">
          <thead>
            <tr className="bg-slate-50 align-bottom">
              <th className="sticky left-0 z-10 min-w-[14rem] bg-slate-50 px-3 py-2 text-left text-[11px] font-semibold uppercase tracking-wide text-slate-500">Line</th>
              {cmp.quotes.map((q) => (
                <th key={q.quoteId} className="min-w-[11rem] px-3 py-2 text-left align-bottom">
                  <div className="text-sm font-semibold text-slate-800">{q.partyName}</div>
                  <Link href={`/rfqs/${rfqId}/quotes/${q.quoteId}`} className="text-[11px] font-medium text-indigo-700 hover:underline">{q.number}</Link>
                  <div className="mt-1 flex flex-wrap gap-1">
                    {q.quoteId === cmp.lowestQuoteId && <span className="rounded-full bg-emerald-600 px-1.5 py-0.5 text-[10px] font-semibold text-white">Lowest total</span>}
                    {q.quoteId === cmp.fastestQuoteId && <span className="inline-flex items-center gap-0.5 rounded-full bg-sky-600 px-1.5 py-0.5 text-[10px] font-semibold text-white"><Timer className="h-2.5 w-2.5" />Fastest</span>}
                    {q.expired && <span className="rounded-full bg-rose-100 px-1.5 py-0.5 text-[10px] font-semibold text-rose-700">Expired {fmtDate(q.validUntil)}</span>}
                    {q.rejected && <span className="rounded-full bg-rose-100 px-1.5 py-0.5 text-[10px] font-semibold text-rose-700">Rejected</span>}
                    {ratings[q.partyId] && (
                      <span title={ratings[q.partyId].detail} className={cn("rounded-full px-1.5 py-0.5 text-[10px] font-semibold ring-1", RATING_TONE[ratings[q.partyId].tone])}>{ratings[q.partyId].label}</span>
                    )}
                  </div>
                </th>
              ))}
              {(editable || decided) && <th className="min-w-[13rem] px-3 py-2 text-left text-[11px] font-semibold uppercase tracking-wide text-slate-500">{decided ? "Award" : "Your choice"}</th>}
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {cmp.rows.map((row) => {
              const chosen = picks[row.line.id] ?? null;
              const chosenOffer = offerOf(row.line.id, chosen);
              return (
                <tr key={row.line.id} className="align-top" role={editable ? "radiogroup" : undefined} aria-label={editable ? `Line ${row.lineNo} supplier` : undefined}>
                  <td className="sticky left-0 z-10 bg-white px-3 py-2">
                    <div className="text-xs text-slate-400">#{row.lineNo}{row.line.itemCode ? ` · ${row.line.itemCode}` : ""}</div>
                    <div className="font-medium text-slate-800">{row.line.description}</div>
                    <div className="text-xs text-slate-500">{row.line.qty} {row.line.uom ?? ""}{row.line.requiredBy ? ` · by ${fmtDate(row.line.requiredBy)}` : ""}</div>
                    {!row.line.itemId && <div className="mt-1 text-[11px] text-amber-700">Not linked to an item — link it before awarding</div>}
                  </td>
                  {cmp.quotes.map((q, qi) => {
                    const o = row.offers[qi];
                    if (!o) return <td key={q.quoteId} className="px-3 py-2 text-xs text-slate-400">Not quoted</td>;
                    const isPicked = chosen === q.quoteId;
                    const tone = !o.rankable ? "bg-slate-50 text-slate-400 ring-slate-200"
                      : o.tag === "L1" ? "bg-emerald-50 ring-emerald-300"
                        : o.tag === "L2" ? "bg-amber-50 ring-amber-300" : "bg-white ring-slate-200";
                    const content = (
                      <>
                        <div className="flex items-start justify-between gap-1">
                          <span className="tabular-nums">{inr(o.rate)}{o.discountPct > 0 && <span className="ml-1 text-[11px] text-slate-500">−{o.discountPct}%</span>}</span>
                          {o.tag && o.rankable && <span className={cn("rounded px-1 text-[10px] font-bold", o.tag === "L1" ? "bg-emerald-600 text-white" : "bg-amber-500 text-white")}>{o.tag}</span>}
                          {(isPicked || o.awarded) && <span className="rounded bg-indigo-600 p-0.5 text-white">{decided ? <Trophy className="h-3 w-3" /> : <Check className="h-3 w-3" />}</span>}
                        </div>
                        <div className="mt-0.5 text-[11px]">Landed <b className="tabular-nums text-slate-800">{inr(o.landedUnit)}</b>/unit</div>
                        <div className="text-[11px]">Total <span className="tabular-nums">{inr(o.lineTotal)}</span></div>
                        <div className="text-[11px] text-slate-500">
                          {o.leadTimeDays !== null ? `${o.leadTimeDays} d lead` : "lead —"}{o.make ? ` · ${o.make}` : ""}
                        </div>
                        {o.moq !== null && (
                          <div className={cn("text-[11px]", o.moqAboveQty ? "font-medium text-amber-700" : "text-slate-500")}>
                            {o.moqAboveQty && <AlertTriangle className="mr-0.5 inline h-3 w-3" />}MOQ {o.moq}
                          </div>
                        )}
                        {o.qty !== row.line.qty && <div className="text-[11px] text-slate-500">quoted qty {o.qty}</div>}
                        {o.remarks && <div className="mt-0.5 text-[11px] italic text-slate-500">{o.remarks}</div>}
                        {!o.rankable && <div className="mt-0.5 text-[10px] font-semibold uppercase">{q.expired ? "expired" : "rejected"} — not ranked</div>}
                      </>
                    );
                    return (
                      <td key={q.quoteId} className="px-2 py-2">
                        {editable ? (
                          <button type="button" role="radio" aria-checked={isPicked} onClick={() => pick(row.line.id, q.quoteId)}
                            aria-label={`${q.partyName}: landed ${inr(o.landedUnit)} per unit${o.tag ? `, ${o.tag}` : ""}`}
                            className={cn("block w-full rounded-lg p-2 text-left ring-1 transition focus:outline-none focus:ring-2 focus:ring-indigo-400", tone, isPicked && "ring-2 ring-indigo-600")}>
                            {content}
                          </button>
                        ) : (
                          <div className={cn("rounded-lg p-2 ring-1", tone, o.awarded && "ring-2 ring-indigo-600")}>{content}</div>
                        )}
                      </td>
                    );
                  })}
                  {(editable || decided) && (
                    <td className="px-3 py-2 text-xs">
                      {decided ? (
                        chosenOffer ? (
                          <div>
                            <div className="font-medium text-slate-800">{cmp.quotes.find((q) => q.quoteId === chosen)?.partyName}</div>
                            <div className="text-slate-500">qty {chosenOffer.awardedQty ?? chosenOffer.qty}{chosenOffer.rank === 1 ? " · L1" : ""}</div>
                            {chosenOffer.awardReason && <div className="mt-0.5 italic text-slate-500">“{chosenOffer.awardReason}”</div>}
                          </div>
                        ) : <span className="text-slate-400">Not awarded</span>
                      ) : chosenOffer ? (
                        <div className="space-y-1.5">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-medium text-slate-800">{cmp.quotes.find((q) => q.quoteId === chosen)?.partyName}</span>
                            <button type="button" className="rounded p-0.5 text-slate-400 hover:bg-slate-100" aria-label="Clear choice" onClick={() => setPicks((p) => ({ ...p, [row.line.id]: null }))}><X className="h-3.5 w-3.5" /></button>
                          </div>
                          <label className="block">
                            <span className="text-[11px] text-slate-500">Order qty</span>
                            <input type="number" min={0} step="any" inputMode="decimal" value={qtys[row.line.id] ?? ""} placeholder={String(chosenOffer.qty)}
                              onChange={(e) => setQtys((p) => ({ ...p, [row.line.id]: e.target.value }))}
                              className="w-full rounded-md px-2 py-1 text-xs ring-1 ring-inset ring-slate-300 focus:ring-2 focus:ring-indigo-500" />
                          </label>
                          {needsReason(row.line.id) && (
                            <label className="block">
                              <span className="text-[11px] font-medium text-amber-700">Not L1 — reason <span className="text-rose-600">*</span></span>
                              <input value={reasons[row.line.id] ?? ""} maxLength={500} placeholder="e.g. faster delivery, better quality record"
                                onChange={(e) => setReasons((p) => ({ ...p, [row.line.id]: e.target.value }))}
                                aria-invalid={tried && reasonShort(row.line.id)}
                                className={cn("w-full rounded-md px-2 py-1 text-xs ring-1 ring-inset focus:ring-2 focus:ring-indigo-500", tried && reasonShort(row.line.id) ? "ring-rose-400" : "ring-slate-300")} />
                              {tried && reasonShort(row.line.id) && <span className="text-[11px] text-rose-600">At least {MIN_REASON_LENGTH} characters</span>}
                            </label>
                          )}
                        </div>
                      ) : <span className="text-slate-400">Not awarded — click a price to choose</span>}
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
          <tfoot className="border-t-2 border-slate-200 bg-slate-50 text-xs">
            {([
              ["Material value", (q) => inr(q.subtotal)],
              ["Freight + other", (q) => inr(q.charges)],
              ["Landed total (excl. GST)", (q) => <b className={cn("tabular-nums", q.quoteId === cmp.lowestQuoteId && "text-emerald-700")}>{inr(q.landedTotal)}</b>],
              ["GST (input credit)", (q) => inr(q.taxAmount)],
              ["Total incl. GST", (q) => <b className="tabular-nums">{inr(q.totalInclGst)}</b>],
              ["Delivery", (q) => (q.leadDays !== null ? `${q.leadDays} days` : "—")],
              ["Valid until", (q) => <span className={q.expired ? "font-semibold text-rose-700" : ""}>{q.validUntil ? fmtDate(q.validUntil) : "—"}</span>],
              ["Lines quoted", (q) => `${q.quotedLines} of ${cmp.rows.length}${q.l1Lines ? ` · L1 on ${q.l1Lines}` : ""}`],
              ["Purchase order", (q) => (poByParty[q.partyId] ? <Link className="font-medium text-indigo-700 hover:underline" href={`/purchase-orders/${poByParty[q.partyId].id}`}>{poByParty[q.partyId].number}</Link> : "—")],
            ] as [string, (q: Comparison["quotes"][number]) => React.ReactNode][]).map(([label, render]) => (
              <tr key={label}>
                <th scope="row" className="sticky left-0 z-10 bg-slate-50 px-3 py-1.5 text-left font-medium text-slate-600">{label}</th>
                {cmp.quotes.map((q) => <td key={q.quoteId} className="px-3 py-1.5 tabular-nums text-slate-700">{render(q)}</td>)}
                {(editable || decided) && <td />}
              </tr>
            ))}
          </tfoot>
        </table>
      </div>

      {editable && (
        <div className="rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="text-sm text-slate-600">
              <b className="text-slate-800">{pickList.length}</b> of {cmp.rows.length} lines chosen
              {pickList.length > 0 && (
                <> · landed <b className="tabular-nums text-slate-800">{inr(premium.chosen)}</b>
                  {premium.premium > 0.005 && <span className="ml-1 text-amber-700">(+{inr(premium.premium)} over all-L1)</span>}</>
              )}
            </div>
            <div className="flex flex-wrap gap-2">
              <Button variant="secondary" onClick={awardAllL1} disabled={!cmp.suggested.length}><Wand2 className="h-4 w-4" /> Award all to L1</Button>
              {pickList.length > 0 && <Button variant="ghost" onClick={() => { setPicks({}); setReasons({}); setQtys({}); }}>Clear</Button>}
              <Button variant="success" disabled={!pickList.length}
                onClick={() => { setTried(true); if (check && check.ok) { setServerError(""); setResult(null); setConfirmOpen(true); } }}>
                <ShoppingCart className="h-4 w-4" /> Award and create POs
              </Button>
            </div>
          </div>
          {groups.length > 0 && (
            <ul className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {groups.map((g) => (
                <li key={g.quoteId} className="rounded-lg bg-slate-50 px-3 py-2 text-xs ring-1 ring-slate-200">
                  <div className="font-semibold text-slate-800">{g.partyName}</div>
                  <div className="text-slate-500">{g.lines} line{g.lines === 1 ? "" : "s"} · landed {inr(g.value)}</div>
                </li>
              ))}
            </ul>
          )}
          {tried && check && !check.ok && <div className="mt-3"><ErrorNote>{check.error}</ErrorNote></div>}
          {!cmp.suggested.length && <p className="mt-3 text-xs text-rose-700">No valid quote to award — every quote is expired or rejected. Ask the suppliers to revalidate.</p>}
        </div>
      )}

      <Modal open={confirmOpen} wide title={result ? "Award done" : "Award and create purchase orders"} onClose={() => { if (!busy) setConfirmOpen(false); }}
        footer={result ? (
          <Button onClick={() => { setConfirmOpen(false); router.push(`/rfqs/${rfqId}`); }}>Open the RFQ</Button>
        ) : (
          <>
            <Button variant="ghost" onClick={() => setConfirmOpen(false)} disabled={busy}>Back</Button>
            <button type="button" data-primary onClick={submitAward} disabled={busy || (noteRequired && noteShort)}
              className="inline-flex items-center gap-1.5 rounded-md bg-emerald-600 px-3.5 py-2 text-sm font-medium text-white hover:bg-emerald-700 focus:outline-none focus:ring-2 focus:ring-emerald-300 disabled:opacity-50">
              {busy ? <RefreshCcw className="h-3.5 w-3.5 animate-spin" /> : <Crown className="h-4 w-4" />}
              Award and create {groups.length} purchase order{groups.length === 1 ? "" : "s"}
            </button>
          </>
        )}>
        {result ? (
          <div className="space-y-3">
            {result.purchaseOrders.length > 0 && (
              <div>
                <p className="font-medium text-emerald-700">Purchase orders raised (draft — they go through the usual PO approval):</p>
                <ul className="mt-1 space-y-1">
                  {result.purchaseOrders.map((po) => (
                    <li key={po.id}><Link href={`/purchase-orders/${po.id}`} className="font-medium text-indigo-700 hover:underline">{po.number}</Link> · {po.partyName} · {inr(po.total)} incl. GST</li>
                  ))}
                </ul>
              </div>
            )}
            {result.failed.length > 0 && (
              <ErrorNote>
                {result.failed.map((f) => `${f.partyName}: ${f.error}`).join(" · ")} — use “Create purchase orders” on the RFQ to retry.
              </ErrorNote>
            )}
            {result.requisitionOrdered && <p className="text-xs text-slate-600">The requisition is now marked as ordered.</p>}
          </div>
        ) : (
          <div className="space-y-3">
            <p>This awards the RFQ and raises one draft purchase order per supplier at the quoted net rates. Suppliers not chosen are marked “not selected”. It cannot be undone from here.</p>
            <ul className="space-y-1 rounded-lg bg-slate-50 p-3 text-xs ring-1 ring-slate-200">
              {groups.map((g) => (
                <li key={g.quoteId} className="flex justify-between gap-3"><span><b>{g.partyName}</b> — {g.lines} line{g.lines === 1 ? "" : "s"}</span><span className="tabular-nums">{inr(g.value)}</span></li>
              ))}
              <li className="flex justify-between gap-3 border-t border-slate-200 pt-1 font-semibold"><span>Landed total (excl. GST)</span><span className="tabular-nums">{inr(premium.chosen)}</span></li>
              {premium.premium > 0.005 && <li className="flex justify-between gap-3 text-amber-700"><span>Premium over awarding every line to L1</span><span className="tabular-nums">+{inr(premium.premium)}</span></li>}
              {pickList.length < cmp.rows.length && <li className="text-amber-700">{cmp.rows.length - pickList.length} line(s) will not be awarded.</li>}
              {noteRequired && (
                <li className="text-amber-700">
                  Requisition line{leftOut.length === 1 ? "" : "s"} {leftOut.map((r) => r.lineNo).join(", ")} will not be ordered — the requisition is still marked ordered, and the requester is told which lines were left out.
                </li>
              )}
            </ul>
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-slate-600">
                Award note {noteRequired ? <span className="text-rose-600">* (why the requisition lines are left out)</span> : "(optional)"}
              </span>
              <Textarea rows={2} maxLength={1000} value={note} onChange={(e) => setNote(e.target.value)}
                aria-invalid={noteRequired && noteShort}
                placeholder={noteRequired ? "e.g. no acceptable quote for line 2 — will be raised again" : "Saved on the RFQ and on the quotes not selected"} />
              {noteRequired && noteShort && <span className="text-[11px] text-rose-600">At least {MIN_REASON_LENGTH} characters</span>}
            </label>
            <ErrorNote>{serverError}</ErrorNote>
          </div>
        )}
      </Modal>

      {decided && Object.keys(poByParty).length > 0 && (
        <div className="rounded-xl bg-white p-4 text-sm shadow-sm ring-1 ring-slate-200">
          <span className="font-medium text-slate-700">Purchase orders: </span>
          {Object.entries(poByParty).map(([pid, po], i) => (
            <Fragment key={pid}>{i > 0 && ", "}<Link href={`/purchase-orders/${po.id}`} className="font-medium text-indigo-700 hover:underline">{po.number}</Link></Fragment>
          ))}
        </div>
      )}
    </div>
  );
}
