import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { DocForm } from "@/components/DocForm";

export const dynamic = "force-dynamic";

export default async function NewJournalPage() {
  await requirePageAccess("journals", "write");
  const accounts = await prisma.account.findMany({ where: { isGroup: false, isActive: true }, orderBy: { code: "asc" } });
  return (
    <DocForm title="New Journal Entry" subtitle="Balanced double-entry — Dr must equal Cr before posting"
      endpoint="/api/journals" successBase="/journals" back="/journals" taxMode="plain"
      accounts={accounts.map((a) => ({ id: a.id, code: a.code, name: a.name }))}
      headers={[
        { key: "date", label: "Date", type: "date", required: true },
        { key: "narration", label: "Narration", type: "text", wide: true },
      ]}
      lineCols={[
        { key: "accountId", label: "Account", kind: "account", opts: accounts.map((a) => ({ value: a.id, label: `${a.code} · ${a.name}` })) },
        { key: "debit", label: "Debit", kind: "number" },
        { key: "credit", label: "Credit", kind: "number" },
        { key: "notes", label: "Notes", kind: "text" },
      ]}
      lineInit={{ accountId: "", debit: "", credit: "", notes: "" }}
    />
  );
}
