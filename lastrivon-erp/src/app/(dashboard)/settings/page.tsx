import Link from "next/link";
import { prisma } from "@/lib/db";
import { PageHeader, Badge } from "@/components/ui";
import { EntityForm } from "@/components/EntityForm";
import { AuditHistory } from "@/components/AuditHistory";
import { MODULES, ROLES, can } from "@/lib/permissions";
import { requirePageAccess } from "@/lib/scoping";
import { CONTROL_FLAGS } from "@/lib/controlsMeta";
import { GRANTABLE_ROLES } from "@/lib/grantsMeta";
import { fmtDate } from "@/lib/format";

export const dynamic = "force-dynamic";

type HubLink = { href: string; module: string; title: string; text: string; status?: string };

export default async function SettingsPage() {
  const user = await requirePageAccess("settings");
  const canWrite = user.role === "ADMIN";
  const [company, users, grantCount, warehouseCount] = await Promise.all([
    prisma.company.findFirst(),
    prisma.user.findMany({
      orderBy: { id: "asc" },
      select: { id: true, name: true, email: true, role: true, isActive: true },
    }),
    // Rights in force: stored rights of inactive users or of roles that cannot hold them do not count.
    prisma.userGrant.count({ where: { user: { isActive: true, role: { in: [...GRANTABLE_ROLES] } } } }),
    prisma.warehouse.count({ where: { isActive: true } }),
  ]);
  const flagsOn = company ? CONTROL_FLAGS.filter((f) => company[f]).length : 0;
  const hasBank = !!(company?.bankName || company?.bankAccountNo || company?.upiId);
  const links: HubLink[] = [
    { href: "/settings/workflow", module: "settings", title: "Workflow controls", text: "Approval, quality and stock gates, tolerances and the financial year start", status: `${flagsOn} of ${CONTROL_FLAGS.length} gates on` },
    { href: "/settings/approvers", module: "settings", title: "Approvers", text: "Approval rights per user, the PO approval limit and persona presets", status: `${grantCount} right${grantCount === 1 ? "" : "s"} granted` },
    { href: "/settings/bank", module: "settings", title: "Bank details", text: "Bank account and UPI ID printed on invoices", status: hasBank ? "Set" : "Not set" },
    { href: "/settings/books", module: "settings", title: "Books lock", text: "Lock closed periods and close the financial year", status: company?.booksLockedUntil ? `Locked up to ${fmtDate(company.booksLockedUntil)}` : "Open" },
    { href: "/settings/numbering", module: "numbering", title: "Number series", text: "Document number prefixes and the next numbers" },
    { href: "/settings/audit", module: "audit-log", title: "Audit log", text: "Who changed what, and when" },
    { href: "/warehouses", module: "warehouses", title: "Warehouses", text: "Stores, kinds (raw material, QC hold, …), in-charge and branch GSTIN", status: `${warehouseCount} active` },
    { href: "/users", module: "users", title: "Users", text: "Logins, roles and departments" },
  ];
  const visible = links.filter((l) => can(user.role, l.module, "read"));
  return (
    <div>
      <PageHeader title="Settings" subtitle="Company profile, workflow controls, approvers, users and the role permission matrix" />
      <div className="space-y-6">
        <nav aria-label="Administration" className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
          {visible.map((l) => (
            <Link key={l.href} href={l.href}
              className="group rounded-xl bg-white px-4 py-3 shadow-sm ring-1 ring-slate-200 transition hover:ring-indigo-300 focus:outline-none focus:ring-2 focus:ring-indigo-400">
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-semibold text-slate-800 group-hover:text-indigo-700">{l.title}</span>
                {l.status && <span className="whitespace-nowrap text-[11px] text-slate-500">{l.status}</span>}
              </div>
              <p className="mt-0.5 text-xs text-slate-500">{l.text}</p>
            </Link>
          ))}
        </nav>
        <div className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
          <div className="border-b border-slate-100 px-4 py-3 text-sm font-semibold text-slate-800">Company</div>
          <div className="p-5">
            {company && canWrite ? (
              <EntityForm title="" subtitle="" endpoint={`/api/company/${company.id}`} method="PUT" successHref="/settings" back="/settings"
                initial={{
                  name: company.name, gstin: company.gstin, stateCode: company.stateCode, addressLine: company.addressLine ?? "", city: company.city ?? "", pincode: company.pincode ?? "", email: company.email ?? "", phone: company.phone ?? "",
                  pan: company.pan ?? "", website: company.website ?? "",
                  quotationTerms: company.quotationTerms ?? "", salesOrderTerms: company.salesOrderTerms ?? "", invoiceTerms: company.invoiceTerms ?? "",
                  purchaseOrderTerms: company.purchaseOrderTerms ?? "", invoiceFooter: company.invoiceFooter ?? "",
                }}
                fields={[
                  { key: "name", label: "Company name", type: "text", required: true },
                  { key: "gstin", label: "GSTIN", type: "text" },
                  { key: "stateCode", label: "GST state code", type: "number" },
                  { key: "addressLine", label: "Address", type: "text", col: 2 },
                  { key: "city", label: "City", type: "text" },
                  { key: "pincode", label: "Pincode", type: "text" },
                  { key: "email", label: "Email", type: "email" },
                  { key: "phone", label: "Phone", type: "text" },
                  { key: "pan", label: "PAN", type: "text", placeholder: "ABCDE1234F" },
                  { key: "website", label: "Website", type: "text", placeholder: "www.example.com" },
                  { key: "quotationTerms", label: "Quotation terms", type: "textarea", col: 2, hint: "Printed on quotations that carry no terms of their own" },
                  { key: "salesOrderTerms", label: "Sales order terms", type: "textarea", col: 2, hint: "Printed on order acknowledgements" },
                  { key: "invoiceTerms", label: "Invoice terms", type: "textarea", col: 2, hint: "Printed on tax invoices that carry no terms of their own" },
                  { key: "purchaseOrderTerms", label: "Purchase order terms", type: "textarea", col: 2 },
                  { key: "invoiceFooter", label: "Invoice footer", type: "text", col: 2, hint: "One line at the foot of every invoice, e.g. Subject to Pune jurisdiction" },
                ]} />
            ) : company ? (
              <dl className="grid grid-cols-1 gap-3 text-sm sm:grid-cols-2">
                <div><dt className="text-xs text-slate-500">Company name</dt><dd className="font-medium text-slate-800">{company.name}</dd></div>
                <div><dt className="text-xs text-slate-500">GSTIN</dt><dd className="text-slate-700">{company.gstin || "—"}</dd></div>
                <div><dt className="text-xs text-slate-500">GST state code</dt><dd className="text-slate-700">{company.stateCode}</dd></div>
                <div><dt className="text-xs text-slate-500">City / Pincode</dt><dd className="text-slate-700">{[company.city, company.pincode].filter(Boolean).join(" ") || "—"}</dd></div>
                <div className="sm:col-span-2"><dt className="text-xs text-slate-500">Address</dt><dd className="text-slate-700">{company.addressLine || "—"}</dd></div>
                <div><dt className="text-xs text-slate-500">Email</dt><dd className="text-slate-700">{company.email || "—"}</dd></div>
                <div><dt className="text-xs text-slate-500">Phone</dt><dd className="text-slate-700">{company.phone || "—"}</dd></div>
                <div><dt className="text-xs text-slate-500">PAN</dt><dd className="text-slate-700">{company.pan || "—"}</dd></div>
                <div><dt className="text-xs text-slate-500">Website</dt><dd className="text-slate-700">{company.website || "—"}</dd></div>
                <div className="sm:col-span-2"><dt className="text-xs text-slate-500">Invoice terms</dt><dd className="whitespace-pre-line text-slate-700">{company.invoiceTerms || "—"}</dd></div>
                <div className="sm:col-span-2"><dt className="text-xs text-slate-500">Invoice footer</dt><dd className="text-slate-700">{company.invoiceFooter || "—"}</dd></div>
                <p className="text-xs text-slate-400 sm:col-span-2">Only Admin users can modify company settings.</p>
              </dl>
            ) : <p className="text-sm text-slate-400">Run the seed to create the company.</p>}
          </div>
        </div>
        {/* Round 3 · A2: company profile, control and bank changes (bank account numbers masked for non-Admins) */}
        {company && <AuditHistory entity="Company" id={company.id} title="Company history" defaultOpen={false} />}
        <div className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
          <div className="border-b border-slate-100 px-4 py-3 text-sm font-semibold text-slate-800">Users</div>
          <table className="w-full border-collapse">
            <thead><tr className="bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
              <th className="px-3 py-2 text-left">Name</th><th className="px-3 py-2 text-left">Email</th><th className="px-3 py-2 text-left">Role</th><th className="px-3 py-2 text-left">Status</th>
            </tr></thead>
            <tbody className="divide-y divide-slate-100">
              {users.map((u) => (
                <tr key={u.id}>
                  <td className="px-3 py-2 text-sm font-medium">{u.name}</td>
                  <td className="px-3 py-2 text-sm">{u.email}</td>
                  <td className="px-3 py-2 text-sm">{u.role}</td>
                  <td className="px-3 py-2 text-sm"><Badge status={u.isActive ? "APPROVED" : "CANCELLED"} label={u.isActive ? "Active" : "Disabled"} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
          <div className="border-b border-slate-100 px-4 py-3 text-sm font-semibold text-slate-800">Permission matrix — what each role can see and change</div>
          <div className="overflow-x-auto">
            <table className="min-w-full border-collapse text-xs">
              <thead>
                <tr className="bg-slate-50 text-[10px] uppercase tracking-wide text-slate-500">
                  <th className="px-3 py-2 text-left">Module</th>
                  {ROLES.map((r) => <th key={r} className="px-2 py-2 text-center">{r.replace("_", " ")}</th>)}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-50">
                {Object.keys(MODULES).map((mod) => (
                  <tr key={mod} className="hover:bg-slate-50/60">
                    <td className="px-3 py-1.5 font-medium text-slate-700">{mod}</td>
                    {ROLES.map((r) => {
                      const a = MODULES[mod][r];
                      return (
                        <td key={r} className="px-2 py-1.5 text-center">
                          {a === "write" ? <span className="rounded bg-emerald-50 px-1.5 py-0.5 font-semibold text-emerald-700">W</span> :
                           a === "read" ? <span className="rounded bg-sky-50 px-1.5 py-0.5 font-semibold text-sky-700">R</span> :
                           <span className="text-slate-300">–</span>}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="px-4 py-3 text-[11px] text-slate-400">
            W = read + write · R = read-only · – = hidden from the sidebar and blocked at the API (403).
            Approval rights (PO, indent, BOM, work-order release, QC sign-off, …) come on top of these through <Link href="/settings/approvers" className="text-indigo-700 hover:underline">Approvers</Link>.
          </p>
        </div>
      </div>
    </div>
  );
}
