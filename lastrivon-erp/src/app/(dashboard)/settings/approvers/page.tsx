import Link from "next/link";
import { prisma } from "@/lib/db";
import { PageHeader, LinkButton } from "@/components/ui";
import { requirePageAccess } from "@/lib/scoping";
import { fmtMoney } from "@/lib/format";
import { GRANTS, GRANT_HINTS, GRANT_LABELS, GRANTABLE_ROLES, IMPLICIT_GRANT_ROLES, type GrantKey } from "@/lib/grants";
import { GrantMatrix, type MatrixGrantRow, type MatrixUser } from "@/components/controls/GrantMatrix";
import { PERSONAS } from "@/components/controls/meta";

export const dynamic = "force-dynamic";

const ROLE_LABEL: Record<string, string> = {
  ADMIN: "Admin", MANAGER: "Manager", STAFF: "Staff", PROJECT_ENGINEER: "Project Engineer", DEPARTMENT_HEAD: "Department Head", OPERATOR: "Operator",
};

export default async function ApproversPage() {
  const user = await requirePageAccess("settings");
  const canEdit = user.role === "ADMIN";
  const [users, rows, company] = await Promise.all([
    prisma.user.findMany({
      where: { role: { not: "VENDOR" } },
      orderBy: [{ isActive: "desc" }, { name: "asc" }],
      select: { id: true, name: true, email: true, role: true, isActive: true },
    }),
    prisma.userGrant.findMany({ orderBy: [{ userId: "asc" }, { grant: "asc" }], include: { grantedBy: { select: { name: true } } } }),
    prisma.company.findFirst({ orderBy: { id: "asc" }, select: { poApprovalLimit: true } }),
  ]);
  const companyPoLimit = company?.poApprovalLimit === null || company?.poApprovalLimit === undefined ? null : Number(company.poApprovalLimit);

  const matrixUsers: MatrixUser[] = users
    .map((u) => ({
      ...u,
      implicit: (IMPLICIT_GRANT_ROLES as readonly string[]).includes(u.role),
      eligible: u.isActive && (GRANTABLE_ROLES as readonly string[]).includes(u.role),
    }))
    // Implicit holders first, then grantable users, then the rest.
    .sort((a, b) => Number(b.implicit) - Number(a.implicit) || Number(b.eligible) - Number(a.eligible));
  const matrixRows: MatrixGrantRow[] = rows.map((r) => ({
    id: r.id, userId: r.userId, grant: r.grant as GrantKey, limitAmount: r.limitAmount === null ? null : Number(r.limitAmount), grantedByName: r.grantedBy?.name ?? null,
  }));
  const grants = GRANTS.map((g) => ({ key: g, label: GRANT_LABELS[g], hint: GRANT_HINTS[g] }));

  const activeIds = new Set(matrixUsers.filter((u) => u.eligible).map((u) => u.id));
  const holderCount = (g: GrantKey) =>
    matrixUsers.filter((u) => u.isActive && u.implicit).length + matrixRows.filter((r) => r.grant === g && activeIds.has(r.userId)).length;
  const heldBy = (userId: number) => new Set(matrixRows.filter((r) => r.userId === userId).map((r) => r.grant));
  const personaHolders = (grantsOf: GrantKey[]) =>
    grantsOf.length ? matrixUsers.filter((u) => u.eligible && grantsOf.every((g) => heldBy(u.id).has(g))).map((u) => u.name) : [];
  const nameOf = new Map(matrixUsers.map((u) => [u.id, u.name]));
  const latest = [...matrixRows].sort((a, b) => b.id - a.id)[0] ?? null;

  return (
    <div>
      <PageHeader
        title="Approvers"
        subtitle="Approval rights (grants) on top of the role permissions, the PO approval limit and persona presets"
        actions={<LinkButton href="/settings" label="All settings" variant="secondary" />}
      />

      <div className="mb-4 grid grid-cols-2 gap-3 sm:grid-cols-4 xl:grid-cols-8">
        {grants.map((g) => (
          <div key={g.key} className="rounded-xl bg-white px-3 py-2 shadow-sm ring-1 ring-slate-200" title={g.hint}>
            <div className="text-[11px] text-slate-500">{g.label}</div>
            <div className="text-lg font-semibold tabular-nums text-slate-900">{holderCount(g.key)}</div>
            <div className="text-[10px] text-slate-400">active holders</div>
          </div>
        ))}
      </div>

      <div className="mb-4 rounded-xl bg-white px-4 py-3 text-sm text-slate-600 shadow-sm ring-1 ring-slate-200">
        <b className="text-slate-800">Company PO approval limit:</b>{" "}
        {companyPoLimit === null ? "none — managers approve any PO value" : `${fmtMoney(companyPoLimit)} — managers and granted users cannot approve a PO above it (Admins can)`}.{" "}
        <Link href="/settings/workflow" className="text-indigo-700 hover:underline">Change it in Workflow controls</Link>
        <span className="mt-1 block text-xs text-slate-400">
          Admins and Managers hold every right through their role. Staff, Project Engineers and Department Heads hold a right only when it is granted here. Operators and vendor logins never hold approval rights.
        </span>
      </div>

      <GrantMatrix users={matrixUsers} rows={matrixRows} grants={grants} personas={PERSONAS} companyPoLimit={companyPoLimit} canEdit={canEdit} />

      <section className="mt-4 rounded-xl bg-white shadow-sm ring-1 ring-slate-200" aria-labelledby="personas-head">
        <h2 id="personas-head" className="border-b border-slate-100 px-4 py-3 text-sm font-semibold text-slate-800">Persona presets</h2>
        <div className="overflow-x-auto">
          <table className="min-w-full border-collapse text-sm">
            <thead>
              <tr className="bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
                <th className="px-3 py-2 text-left">Persona</th>
                <th className="px-3 py-2 text-left">Role</th>
                <th className="px-3 py-2 text-left">Approval rights</th>
                <th className="px-3 py-2 text-left">Users set up</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {PERSONAS.map((p) => {
                const holders = personaHolders(p.grants);
                return (
                  <tr key={p.key}>
                    <td className="px-3 py-2 align-top">
                      <div className="font-medium text-slate-800">{p.label}</div>
                      <div className="text-xs text-slate-500">{p.note}</div>
                    </td>
                    <td className="px-3 py-2 align-top text-slate-700">{ROLE_LABEL[p.role] ?? p.role}</td>
                    <td className="px-3 py-2 align-top text-slate-700">
                      {p.grants.length
                        ? p.grants.map((g) => (g === "APPROVE_PO" && p.poLimit ? `${GRANT_LABELS[g]} (up to ${fmtMoney(p.poLimit)})` : GRANT_LABELS[g])).join(", ")
                        : "None — use the Manager role"}
                    </td>
                    <td className="px-3 py-2 align-top text-slate-700">
                      {p.grants.length ? (holders.length ? holders.join(", ") : <span className="text-slate-400">nobody yet</span>) : (
                        <span>{matrixUsers.filter((u) => u.role === "MANAGER" && u.isActive).map((u) => u.name).join(", ") || <span className="text-slate-400">no active manager</span>}</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <p className="px-4 py-3 text-[11px] text-slate-400">
          A persona is a set of approval rights on top of a role; it never changes the role itself.
          {latest ? ` ${matrixRows.length} right${matrixRows.length === 1 ? "" : "s"} granted in total${latest.grantedByName ? `, most recently by ${latest.grantedByName}` : ""}.` : ""}
          {matrixRows.some((r) => !activeIds.has(r.userId)) ? ` Rights stored on inactive or ineligible users (${[...new Set(matrixRows.filter((r) => !activeIds.has(r.userId)).map((r) => nameOf.get(r.userId) ?? `#${r.userId}`))].join(", ")}) have no effect.` : ""}
        </p>
      </section>
    </div>
  );
}
