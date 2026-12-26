import { notFound } from "next/navigation";
import { posInt } from "@/lib/api";
import { prisma } from "@/lib/db";
import { fmtDate } from "@/lib/format";
import { requirePageAccess } from "@/lib/scoping";
import { rupeesInWords } from "@/lib/words";
import { PrintBar } from "../../../PrintBar";
import { journalOrigin } from "@/server/api/books";

export const dynamic = "force-dynamic";

/** Round 6 · journal voucher: number, date, status, origin, the Dr / Cr lines with notes, narration, totals in words. */
export default async function JournalPrintPage({ params }: { params: Promise<{ id: string }> }) {
  await requirePageAccess("journals");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const [j, company] = await Promise.all([
    prisma.journalEntry.findUnique({
      where: { id: recordId },
      include: {
        lines: { include: { account: { select: { code: true, name: true } } }, orderBy: { id: "asc" } },
        reversalOf: { select: { number: true } },
        reversedBy: { select: { number: true, date: true } },
      },
    }),
    prisma.company.findFirst({ orderBy: { id: "asc" }, select: { name: true, addressLine: true, city: true, pincode: true, gstin: true } }),
  ]);
  if (!j) notFound();
  const origin = await journalOrigin(j, prisma);
  const money = (n: number) => n.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const dr = Math.round(j.lines.reduce((s, l) => s + Number(l.debit), 0) * 100) / 100;
  const cr = Math.round(j.lines.reduce((s, l) => s + Number(l.credit), 0) * 100) / 100;
  const label = "text-[10px] font-bold uppercase tracking-wider text-slate-500";
  const originText = origin.kind === "MANUAL" ? "Manual journal"
    : origin.kind === "REVERSAL" ? `Reversal of ${j.reversalOf?.number ?? "a journal"}`
      : origin.kind === "LINKED" ? `Posted by ${origin.what}` : "Posted by a document";

  return (
    <div className="bg-white p-8 text-slate-800 print:p-0" style={{ fontFamily: "ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif" }}>
      <PrintBar backHref={`/journals/${j.id}`} />

      <div className="flex items-start justify-between border-b-2 border-slate-800 pb-4">
        <div>
          <div className="text-xl font-bold uppercase tracking-wide text-slate-900">{company?.name ?? "Lastrivon ERP"}</div>
          <div className="mt-1 max-w-xs text-[11px] leading-4 text-slate-600">
            {company?.addressLine}{company?.city ? `, ${company.city}` : ""} {company?.pincode}
            {company?.gstin ? <> · GSTIN: {company.gstin}</> : null}
          </div>
        </div>
        <div className="text-right">
          <div className="text-lg font-bold text-slate-900">JOURNAL VOUCHER</div>
          <div className="mt-1 text-[11px] leading-4 text-slate-600">
            <div><b>No.:</b> {j.number}</div>
            <div><b>Date:</b> {fmtDate(j.date)}</div>
            <div><b>Status:</b> {j.status === "POSTED" ? "Posted" : "Draft"}</div>
            <div><b>Origin:</b> {originText}</div>
          </div>
        </div>
      </div>

      {j.status !== "POSTED" && (
        <div className="mt-3 rounded border-2 border-amber-500 px-3 py-2 text-center text-sm font-bold uppercase tracking-wider text-amber-600">Draft — not posted</div>
      )}
      {j.reversedBy && (
        <div className="mt-3 rounded border-2 border-rose-500 px-3 py-2 text-center text-sm font-bold uppercase tracking-wider text-rose-600">
          Reversed by {j.reversedBy.number} on {fmtDate(j.reversedBy.date)}
        </div>
      )}

      <table className="mt-4 w-full border-collapse text-[11px]">
        <thead>
          <tr className="bg-slate-100 text-left">
            <th className="border border-slate-300 px-2 py-1">Account</th>
            <th className="border border-slate-300 px-2 py-1">Particulars</th>
            <th className="border border-slate-300 px-2 py-1 text-right">Debit (₹)</th>
            <th className="border border-slate-300 px-2 py-1 text-right">Credit (₹)</th>
          </tr>
        </thead>
        <tbody>
          {j.lines.map((l) => (
            <tr key={l.id}>
              <td className="border border-slate-300 px-2 py-1">
                {Number(l.credit) > 0 && Number(l.debit) === 0 ? <span className="pl-4">To </span> : null}
                {l.account.code} · {l.account.name}
              </td>
              <td className="border border-slate-300 px-2 py-1 text-slate-600">{l.notes || "-"}</td>
              <td className="border border-slate-300 px-2 py-1 text-right tabular-nums">{Number(l.debit) ? money(Number(l.debit)) : ""}</td>
              <td className="border border-slate-300 px-2 py-1 text-right tabular-nums">{Number(l.credit) ? money(Number(l.credit)) : ""}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr className="font-semibold">
            <td colSpan={2} className="border border-slate-300 px-2 py-1">Total</td>
            <td className="border border-slate-300 px-2 py-1 text-right tabular-nums">{money(dr)}</td>
            <td className="border border-slate-300 px-2 py-1 text-right tabular-nums">{money(cr)}</td>
          </tr>
        </tfoot>
      </table>
      <div className="mt-1 text-[11px] italic text-slate-600">{rupeesInWords(dr)}</div>

      <div className="mt-3 rounded border border-slate-300 p-3 text-[11px] leading-5">
        <div className={label}>Narration</div>
        <div className="mt-1 whitespace-pre-line text-slate-800">{j.narration || "-"}</div>
        {j.reverseReason && <div className="mt-1 text-slate-700"><b>Reversal reason:</b> {j.reverseReason}</div>}
      </div>

      <div className="mt-10 grid grid-cols-3 gap-6 text-[11px] text-slate-600">
        <div className="border-t border-slate-400 pt-1">Prepared by</div>
        <div className="border-t border-slate-400 pt-1">Checked by</div>
        <div className="border-t border-slate-400 pt-1 text-right">Authorised signatory</div>
      </div>
      <style>{`@media print { @page { size: A4; margin: 12mm } }`}</style>
    </div>
  );
}
