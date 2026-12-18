import { prisma } from "@/lib/db";
import { PageHeader, Badge } from "@/components/ui";
import { EntityForm } from "@/components/EntityForm";
import { MODULES, ROLES } from "@/lib/permissions";
import { requirePageAccess } from "@/lib/scoping";

export const dynamic = "force-dynamic";

export default async function SettingsPage() {
  const user = await requirePageAccess("settings");
  const canWrite = user.role === "ADMIN";
  const [company, users] = await Promise.all([
    prisma.company.findFirst(),
    prisma.user.findMany({
      orderBy: { id: "asc" },
      select: { id: true, name: true, email: true, role: true, isActive: true },
    }),
  ]);
  return (
    <div>
      <PageHeader title="Settings" subtitle="Company profile, users and the role permission matrix" />
      <div className="space-y-6">
        <div className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
          <div className="border-b border-slate-100 px-4 py-3 text-sm font-semibold text-slate-800">Company</div>
          <div className="p-5">
            {company && canWrite ? (
              <EntityForm title="" subtitle="" endpoint={`/api/company/${company.id}`} method="PUT" successHref="/settings" back="/settings"
                initial={{ name: company.name, gstin: company.gstin, stateCode: company.stateCode, addressLine: company.addressLine ?? "", city: company.city ?? "", pincode: company.pincode ?? "", email: company.email ?? "", phone: company.phone ?? "" }}
                fields={[
                  { key: "name", label: "Company name", type: "text", required: true },
                  { key: "gstin", label: "GSTIN", type: "text" },
                  { key: "stateCode", label: "GST state code", type: "number" },
                  { key: "addressLine", label: "Address", type: "text", col: 2 },
                  { key: "city", label: "City", type: "text" },
                  { key: "pincode", label: "Pincode", type: "text" },
                  { key: "email", label: "Email", type: "email" },
                  { key: "phone", label: "Phone", type: "text" },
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
                <p className="text-xs text-slate-400 sm:col-span-2">Only Admin users can modify company settings.</p>
              </dl>
            ) : <p className="text-sm text-slate-400">Run the seed to create the company.</p>}
          </div>
        </div>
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
          <div className="border-b border-slate-100 px-4 py-3 text-sm font-semibold text-slate-800">Permission matrix — kisko kitna dikhta hai</div>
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
            W = read + write · R = read-only · – = hidden from sidebar AND blocked at the API (403).
            Distilled from UTech&apos;s RolePermission seed, ERPNext module profiles and Lastrivon&apos;s role set.
          </p>
        </div>
      </div>
    </div>
  );
}
