import { prisma } from "@/lib/db";

/** Choices for the template form: active items, item categories and active processes. */
export async function templateFormOptions() {
  const [items, categories, processes] = await Promise.all([
    prisma.item.findMany({ where: { isActive: true }, orderBy: { code: "asc" }, select: { id: true, code: true, name: true, category: { select: { name: true } } } }),
    prisma.itemCategory.findMany({ orderBy: { name: "asc" }, select: { id: true, name: true, _count: { select: { items: true } } } }),
    prisma.process.findMany({ where: { isActive: true }, orderBy: [{ sequence: "asc" }, { code: "asc" }], select: { id: true, code: true, name: true } }),
  ]);
  return {
    items: items.map((i) => ({ value: i.id, label: `${i.code} · ${i.name}`, sub: i.category?.name ?? "" })),
    categories: categories.map((c) => ({ value: c.id, label: c.name, sub: `${c._count.items} item${c._count.items === 1 ? "" : "s"}` })),
    processes: processes.map((p) => ({ value: p.id, label: `${p.code} · ${p.name}` })),
  };
}
