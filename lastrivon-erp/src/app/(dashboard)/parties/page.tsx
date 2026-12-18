import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { prisma } from "@/lib/db";
import { DataTable } from "@/components/DataTable";
import { PageHeader, LinkButton } from "@/components/ui";

export const dynamic = "force-dynamic";

export default async function PartiesPage() {
  const user = await requirePageAccess("parties");
  const rows = await prisma.party.findMany({ orderBy: { name: "asc" } });
  const data = rows.map((p) => ({
    id: p.id, code: p.code, name: p.name, type: p.type, gstin: p.gstin,
    stateCode: p.stateCode, city: p.city, msebNo: p.msebNo ?? "", credit: Number(p.creditLimit ?? 0),
  }));
  return (
    <div>
      <PageHeader title="Customers & Suppliers" subtitle="Party master — customers, suppliers and both"
        actions={can(user.role, "parties", "write") ? <LinkButton href="/parties/new" label="New Party" /> : undefined} />
      <DataTable
        rows={data} searchKeys={["name", "code", "gstin", "city", "msebNo"]} rowHrefPattern="/parties/"
        columns={[
          { key: "code", label: "Code" },
          { key: "name", label: "Name", type: "strong" },
          { key: "type", label: "Type", type: "badge" },
          { key: "gstin", label: "GSTIN" },
          { key: "stateCode", label: "State", type: "state" },          { key: "city", label: "City" },
          { key: "msebNo", label: "MSEB no." },
          { key: "credit", label: "Credit limit", type: "money" },        ]}
      />
    </div>
  );
}
