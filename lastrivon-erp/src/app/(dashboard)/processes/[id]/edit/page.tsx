import { notFound } from "next/navigation";
import { posInt } from "@/lib/api";
import { prisma } from "@/lib/db";
import { requirePageAccess } from "@/lib/scoping";
import { toProcessRow } from "@/server/api/processes";
import { ProcessForm } from "@/components/jobcard/ProcessForm";

export const dynamic = "force-dynamic";

export default async function EditProcessPage({ params }: { params: Promise<{ id: string }> }) {
  await requirePageAccess("processes", "write");
  const { id } = await params;
  const processId = posInt(id);
  if (!processId) notFound();
  const [row, departments] = await Promise.all([
    prisma.process.findUnique({ where: { id: processId }, include: { department: { select: { id: true, name: true, code: true } } } }),
    prisma.department.findMany({ where: { isActive: true }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
  ]);
  if (!row) notFound();
  // Keep an inactive department selectable while editing a process that still points at it.
  const options = row.department && !departments.some((d) => d.id === row.department!.id)
    ? [...departments, { id: row.department.id, name: `${row.department.name} (inactive)` }]
    : departments;
  return <ProcessForm initial={toProcessRow(row)} departments={options} />;
}
