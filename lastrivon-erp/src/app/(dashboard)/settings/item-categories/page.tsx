import { PageHeader, Card } from "@/components/ui";
import { can } from "@/lib/permissions";
import { requirePageAccess } from "@/lib/scoping";
import { CATEGORY_MAX_DEPTH } from "@/lib/categoryTree";
import { listCategories } from "@/server/api/itemMasters";
import { CategoryTreeEditor } from "./CategoryTreeEditor";

export const dynamic = "force-dynamic";

/** Round 6 · masters: the item category tree (group › category › sub-category). */
export default async function ItemCategoriesPage() {
  const user = await requirePageAccess("items");
  const rows = await listCategories();
  return (
    <div>
      <PageHeader title="Item Categories" subtitle={`Group items in a tree of up to ${CATEGORY_MAX_DEPTH} levels — group › category › sub-category. The item list filter includes every level below the one picked.`} />
      <Card title={`${rows.length} categor${rows.length === 1 ? "y" : "ies"}`}>
        <CategoryTreeEditor rows={rows} canEdit={can(user.role, "items", "write")} />
      </Card>
      <p className="mt-4 rounded-lg bg-slate-50 p-4 text-xs text-slate-600 ring-1 ring-slate-200">
        A category with items, sub-categories or quality templates cannot be deleted — deactivate it instead. Deactivated
        categories (and the categories under a deactivated group) stay on their items but are not offered for new ones.
      </p>
    </div>
  );
}
