import { posInt } from "@/lib/api";
import { notFound } from "next/navigation";
import { prisma } from "@/lib/db";
import { PrintBar } from "../../../PrintBar";
import { effectiveChecklist } from "@/lib/checklist";
import { jobcardAccessError, requirePageAccess } from "@/lib/scoping";

export const dynamic = "force-dynamic";

export default async function JobcardPrintPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("jobcards");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const jc = await prisma.jobcard.findUnique({
    where: { id: recordId },
    include: {
      party: true, item: true, operations: { orderBy: { sequence: "asc" } },
      notes: { include: { author: { select: { name: true } } }, orderBy: { createdAt: "asc" } },
      assignedOperator: { select: { name: true } }, projectEngineer: { select: { name: true } },
    },
  });
  if (!jc) notFound();
  if (await jobcardAccessError(user, jc)) notFound();

  const viewerDeptId = user.role === "DEPARTMENT_HEAD" ? (user.departmentId ?? -1) : null;
  const restrictOp = user.role === "OPERATOR" && jc.assignedOperatorId !== user.id;
  const attachments = await prisma.attachment.findMany({
    where: {
      refType: "JOBCARD",
      refId: jc.id,
      ...(viewerDeptId !== null ? { assignments: { some: { departmentId: viewerDeptId } } } : {}),
      ...(restrictOp ? { assignments: { some: { assignedToId: user.id } } } : {}),
    },
    select: { id: true, filename: true, category: true },
  });
  const checklist = effectiveChecklist(jc.checklist);
  const qty = (n: unknown) => Number(n ?? 0).toLocaleString("en-IN");

  return (
    <div className="bg-white p-8 print:p-0" style={{ fontFamily: "ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif" }}>
      <PrintBar backHref={`/jobcards/${jc.id}`} />

      <div className="border-b-2 border-slate-800 pb-3">
        <div className="flex items-start justify-between">
          <div>
            <div className="text-xl font-bold uppercase tracking-wide text-slate-900">Job Card</div>
            <div className="text-[12px] text-slate-600">Work order for the shop floor</div>
          </div>
          <div className="text-right text-[12px]">
            <div className="text-lg font-bold text-slate-900">{jc.number}</div>
            <div className="text-slate-600">{new Date(jc.date).toLocaleDateString("en-IN")}</div>
            <div className="text-slate-600">Priority: <b>{jc.priority}</b> · Status: <b>{jc.status}</b></div>
          </div>
        </div>
      </div>

      <table className="mt-4 w-full border-collapse text-[12px]">
        <tbody>
          <tr>
            <td className="border border-slate-300 bg-slate-50 px-2 py-1.5 font-semibold w-40">Customer</td>
            <td className="border border-slate-300 px-2 py-1.5">{jc.party?.name ?? "-"}</td>
            <td className="border border-slate-300 bg-slate-50 px-2 py-1.5 font-semibold w-40">Project No.</td>
            <td className="border border-slate-300 px-2 py-1.5">{jc.projectNumber ?? "-"}</td>
          </tr>
          <tr>
            <td className="border border-slate-300 bg-slate-50 px-2 py-1.5 font-semibold">Item / job</td>
            <td className="border border-slate-300 px-2 py-1.5">{jc.itemDescription}{jc.item ? ` (${jc.item.code})` : ""}</td>
            <td className="border border-slate-300 bg-slate-50 px-2 py-1.5 font-semibold">Assembly No.</td>
            <td className="border border-slate-300 px-2 py-1.5">{jc.assemblyNumber ?? "-"}</td>
          </tr>
          <tr>
            <td className="border border-slate-300 bg-slate-50 px-2 py-1.5 font-semibold">Qty ordered / produced</td>
            <td className="border border-slate-300 px-2 py-1.5">{qty(jc.qtyOrdered)} / {qty(jc.qtyProduced)}</td>
            <td className="border border-slate-300 bg-slate-50 px-2 py-1.5 font-semibold">Drawing No.</td>
            <td className="border border-slate-300 px-2 py-1.5">{jc.drawingNumber ?? "-"}</td>
          </tr>
          <tr>
            <td className="border border-slate-300 bg-slate-50 px-2 py-1.5 font-semibold">Operator</td>
            <td className="border border-slate-300 px-2 py-1.5">{jc.assignedOperator?.name ?? "-"}</td>
            <td className="border border-slate-300 bg-slate-50 px-2 py-1.5 font-semibold">Project Engineer</td>
            <td className="border border-slate-300 px-2 py-1.5">{jc.projectEngineer?.name ?? "-"}</td>
          </tr>
          <tr>
            <td className="border border-slate-300 bg-slate-50 px-2 py-1.5 font-semibold">Start / End</td>
            <td className="border border-slate-300 px-2 py-1.5">
              {jc.startDate ? new Date(jc.startDate).toLocaleDateString("en-IN") : "-"} → {jc.endDate ? new Date(jc.endDate).toLocaleDateString("en-IN") : "-"}
            </td>
            <td className="border border-slate-300 bg-slate-50 px-2 py-1.5 font-semibold">Work status</td>
            <td className="border border-slate-300 px-2 py-1.5">{jc.workStatus}</td>
          </tr>
        </tbody>
      </table>

      <div className="mt-4 text-[13px] font-bold uppercase tracking-wide text-slate-800">Operations</div>
      <table className="mt-1 w-full border-collapse text-[11px]">
        <thead>
          <tr className="bg-slate-100 text-left">
            <th className="border border-slate-300 px-2 py-1.5 font-semibold">#</th>
            <th className="border border-slate-300 px-2 py-1.5 font-semibold">Process</th>
            <th className="border border-slate-300 px-2 py-1.5 font-semibold">Machine</th>
            <th className="border border-slate-300 px-2 py-1.5 font-semibold">Assigned to</th>
            <th className="border border-slate-300 px-2 py-1.5 font-semibold">Est. hrs</th>
            <th className="border border-slate-300 px-2 py-1.5 font-semibold">Status</th>
          </tr>
        </thead>
        <tbody>
          {jc.operations.length === 0 && (
            <tr><td colSpan={6} className="border border-slate-300 px-2 py-3 text-center text-slate-400">No routing operations recorded.</td></tr>
          )}
          {jc.operations.map((o) => (
            <tr key={o.id}>
              <td className="border border-slate-300 px-2 py-1.5">{o.sequence}</td>
              <td className="border border-slate-300 px-2 py-1.5">{o.processName}</td>
              <td className="border border-slate-300 px-2 py-1.5">{o.machineName ?? "-"}</td>
              <td className="border border-slate-300 px-2 py-1.5">{o.assignedTo ?? "-"}</td>
              <td className="border border-slate-300 px-2 py-1.5">{o.estimatedHours ? qty(o.estimatedHours) : "-"}</td>
              <td className="border border-slate-300 px-2 py-1.5">{o.status}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <div className="mt-4 grid grid-cols-2 gap-4">
        <div>
          <div className="text-[13px] font-bold uppercase tracking-wide text-slate-800">Manufacturing checklist</div>
          <ul className="mt-1 border border-slate-300 text-[11px]">
            {checklist.map((c) => (
              <li key={c.key} className="flex items-center gap-2 border-b border-slate-200 px-2 py-1.5 last:border-0">
                <span className="inline-flex h-3.5 w-3.5 items-center justify-center border border-slate-500 text-[10px] font-bold leading-none print:border-slate-700">
                  {c.done ? "✓" : ""}
                </span>
                <span className={c.done ? "font-medium text-slate-900" : ""}>{c.label}</span>
              </li>
            ))}
          </ul>
        </div>
        <div>
          <div className="text-[13px] font-bold uppercase tracking-wide text-slate-800">Drawings on file</div>
          <ul className="mt-1 border border-slate-300 text-[11px]">
            {attachments.length === 0 && <li className="px-2 py-1.5 text-slate-400">No drawings attached.</li>}
            {attachments.map((a) => (
              <li key={a.id} className="flex items-center justify-between border-b border-slate-200 px-2 py-1.5 last:border-0">
                <span className="truncate">{a.filename}</span>
                <span className="ml-2 shrink-0 text-[10px] text-slate-500">{a.category}</span>
              </li>
            ))}
          </ul>
          {jc.remarks && <div className="mt-2 text-[11px] text-slate-600"><b>Remarks:</b> {jc.remarks}</div>}
        </div>
      </div>

      {jc.notes.length > 0 && (
        <>
          <div className="mt-4 text-[13px] font-bold uppercase tracking-wide text-slate-800">Work notes</div>
          <div className="mt-1 border border-slate-300 text-[11px]">
            {jc.notes.map((n) => (
              <div key={n.id} className="border-b border-slate-200 px-2 py-1 last:border-0">
                <span className="text-slate-500">{new Date(n.createdAt).toLocaleDateString("en-IN")} · {n.author?.name ?? "system"} · {n.kind}</span><br />
                {n.body}
              </div>
            ))}
          </div>
        </>
      )}

      <div className="mt-10 flex justify-between text-[11px]">
        <div className="w-40 text-center"><div className="mb-10 text-slate-500">Operator</div><div className="border-t border-slate-400 pt-1">Sign & date</div></div>
        <div className="w-40 text-center"><div className="mb-10 text-slate-500">Quality</div><div className="border-t border-slate-400 pt-1">Sign & date</div></div>
        <div className="w-40 text-center"><div className="mb-10 text-slate-500">Project Engineer</div><div className="border-t border-slate-400 pt-1">Sign & date</div></div>
      </div>

      <style>{`@media print { @page { size: A4; margin: 12mm } }`}</style>
    </div>
  );
}
