import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { prisma } from "@/lib/db";
import { DataTable } from "@/components/DataTable";
import { PageHeader, LinkButton } from "@/components/ui";

export const dynamic = "force-dynamic";

export default async function BomsPage() {
  const user = await requirePageAccess("boms");
  const rows = await prisma.bom.findMany({ orderBy: { id: "desc" }, include: { finishedItem: true, items: { include: { item: true } } } });
  const data = rows.map((b) => ({ id: b.id, code: b.code, name: b.name, finished: b.finishedItem.name, components: b.items.length, qty: b.items.reduce((s, i) => s + Number(i.qty), 0) }));
  return (
    <div>
      <PageHeader title="Bills of Material" subtitle="Component explosion for production batches"
        actions={can(user.role, "boms", "write") ? <LinkButton href="/boms/new" label="New BOM" /> : undefined} />
      <DataTable rows={data} searchKeys={["code", "name", "finished"]} rowHrefPattern="/boms/"
        columns={[
          { key: "code", label: "Code", type: "docnum" },
          { key: "name", label: "Name" },
          { key: "finished", label: "Finished item", type: "strong" },
          { key: "components", label: "Components" },
          { key: "qty", label: "Total comp qty", type: "qty" },        ]} />
    </div>
  );
}
