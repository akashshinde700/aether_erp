import { prisma } from "@/lib/db";
import { PageHeader, LinkButton } from "@/components/ui";
import { requirePageAccess } from "@/lib/scoping";
import { BankBlockPreview, BankDetailsForm } from "@/components/controls/BankDetailsForm";
import { maskAccountNo } from "@/components/controls/meta";
import { can } from "@/lib/permissions";

export const dynamic = "force-dynamic";

export default async function BankSettingsPage() {
  const user = await requirePageAccess("settings");
  const company = await prisma.company.findFirst({
    orderBy: { id: "asc" },
    select: { id: true, name: true, bankName: true, bankAccountNo: true, bankIfsc: true, bankBranch: true, upiId: true },
  });
  const header = (
    <PageHeader
      title="Bank details"
      subtitle="The bank account and UPI ID printed on invoices for customer payments. The bank and cash ledgers money moves through are under Bank & cash accounts"
      actions={<>
        {can(user.role, "accounts") && <LinkButton href="/settings/bank-accounts" label="Bank & cash accounts (ledgers)" variant="secondary" />}
        <LinkButton href="/settings" label="All settings" variant="secondary" />
      </>}
    />
  );
  if (!company) {
    return (
      <div>
        {header}
        <div className="rounded-xl bg-white px-6 py-10 text-center shadow-sm ring-1 ring-slate-200">
          <p className="text-sm text-slate-600">Set up the company profile first — the bank details are stored on it.</p>
          <div className="mt-4"><LinkButton href="/settings" label="Open company settings" /></div>
        </div>
      </div>
    );
  }
  const draft = {
    bankName: company.bankName ?? "",
    bankAccountNo: company.bankAccountNo ?? "",
    bankIfsc: company.bankIfsc ?? "",
    bankBranch: company.bankBranch ?? "",
    upiId: company.upiId ?? "",
  };
  return (
    <div>
      {header}
      <div className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
        {user.role === "ADMIN" ? (
          <BankDetailsForm initial={draft} companyName={company.name} />
        ) : (
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-[1fr_320px]">
            <dl className="grid grid-cols-1 gap-3 text-sm sm:grid-cols-2">
              <div><dt className="text-xs text-slate-500">Bank name</dt><dd className="text-slate-800">{company.bankName || "—"}</dd></div>
              <div><dt className="text-xs text-slate-500">Branch</dt><dd className="text-slate-800">{company.bankBranch || "—"}</dd></div>
              <div><dt className="text-xs text-slate-500">Account number</dt><dd className="text-slate-800">{maskAccountNo(company.bankAccountNo) ?? "—"}</dd></div>
              <div><dt className="text-xs text-slate-500">IFSC</dt><dd className="text-slate-800">{company.bankIfsc || "—"}</dd></div>
              <div><dt className="text-xs text-slate-500">UPI ID</dt><dd className="text-slate-800">{company.upiId || "—"}</dd></div>
              <p className="text-xs text-slate-400 sm:col-span-2">Only an Admin can change the bank details or see the full account number here.</p>
            </dl>
            <div>
              <div className="mb-2 text-xs font-medium text-slate-500">Invoice preview</div>
              <BankBlockPreview bank={{ ...draft, bankAccountNo: maskAccountNo(company.bankAccountNo) ?? "" }} companyName={company.name} />
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
