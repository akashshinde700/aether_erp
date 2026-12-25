import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { ProcessForm } from "@/components/jobcard/ProcessForm";

export const dynamic = "force-dynamic";

export default async function NewProcessPage() {
  await requirePageAccess("processes", "write");
  const departments = await prisma.department.findMany({ where: { isActive: true }, select: { id: true, name: true }, orderBy: { name: "asc" } });
  return <ProcessForm departments={departments} />;
}
