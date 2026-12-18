import { prisma } from "@/lib/db";
import { DataTable } from "@/components/DataTable";
import { PageHeader, Badge } from "@/components/ui";
import { MiniForm } from "@/components/MiniForm";
import { can } from "@/lib/permissions";
import { requirePageAccess } from "@/lib/scoping";
import { HsnGrantPanel } from "./HsnGrantPanel";

export const dynamic = "force-dynamic";

const ROLE_OPTS = [
  { value: "ADMIN", label: "Admin — everything" },
  { value: "MANAGER", label: "Manager — approvals, all business modules" },
  { value: "STAFF", label: "Staff — documents & manufacturing" },
  { value: "PROJECT_ENGINEER", label: "Project Engineer — jobcards, drawings, quotations" },
  { value: "DEPARTMENT_HEAD", label: "Department Head — one department" },
  { value: "OPERATOR", label: "Operator — own assignments only" },
  { value: "VENDOR", label: "Vendor — own supplier party portal only" },
];

export default async function UsersPage() {
  const me = await requirePageAccess("users");
  const rows = await prisma.user.findMany({
    where: me.role === "DEPARTMENT_HEAD" ? { departmentId: me.departmentId ?? -1 } : undefined,
    orderBy: { id: "asc" },
    select: {
      id: true,
      name: true,
      email: true,
      role: true,
      canApproveHsn: true,
      isActive: true,
      department: { select: { name: true } },
      party: { select: { name: true, code: true } },
    },
  });
  const suppliers = await prisma.party.findMany({
    where: { isActive: true, type: { in: ["SUPPLIER", "BOTH"] } },
    orderBy: { name: "asc" },
    select: { id: true, name: true, code: true },
  });
  const data = rows.map((u) => ({
    id: u.id, name: u.name, email: u.email,
    role: u.role.replace("_", " ").toLowerCase(),
    department: u.department?.name ?? "-",
    party: u.party ? `${u.party.code} · ${u.party.name}` : "-",
    hsn: u.role === "ADMIN" ? "built-in" : u.canApproveHsn ? "granted" : "—",
    active: u.isActive,
  }));
  const canWrite = can(me.role, "users", "write");
  const grantRows = rows.map((u) => ({
    id: u.id, name: u.name, email: u.email, role: u.role, canApproveHsn: u.canApproveHsn,
  }));

  return (
    <div className="space-y-5">
      <PageHeader title="Users & Roles" subtitle="Seven audited roles — the visibility matrix each one gets is on the Settings → Permission Matrix screen"
        actions={canWrite ? (
          <MiniForm label="New user" endpoint="/api/users" title="New User"
            fields={[
              { key: "name", label: "Name", type: "text", required: true },
              { key: "email", label: "Email", type: "email", required: true },
              { key: "role", label: "Role", type: "select", defaultValue: "STAFF", opts: ROLE_OPTS },
              { key: "partyId", label: "Supplier party (required for Vendor)", type: "select", required: false, opts: [
                { value: "", label: "— Internal user / no party —" },
                ...suppliers.map((party) => ({ value: party.id, label: `${party.code} · ${party.name}` })),
              ] },
              { key: "canApproveHsn", label: "HSN approval access", type: "select", defaultValue: "false", hint: "granted users can approve HSN codes like an admin", opts: [
                { value: "false", label: "No — propose only" },
                { value: "true", label: "Yes — can approve HSN codes" },
              ] },
              { key: "password", label: "Password", type: "password", required: true, minLength: 8, hint: "minimum 8 characters" },
            ]} />
        ) : undefined} />
      <DataTable rows={data} searchKeys={["name", "email", "role", "department"]}
        columns={[
          { key: "name", label: "Name", type: "strong" },
          { key: "email", label: "Email" },
          { key: "role", label: "Role", type: "strong" },
          { key: "department", label: "Department" },
          { key: "party", label: "Vendor party" },
          { key: "hsn", label: "HSN approval" },
          { key: "active", label: "Status", type: "status" },
        ]} />
      <HsnGrantPanel rows={grantRows} canWrite={canWrite} />
      <p className="text-xs text-slate-400">
        <Badge status="ACTIVE" /> row-level rules apply on top of the matrix: an Operator only ever reaches their own jobcards
        and delegated drawings; a Department Head only their department&apos;s people.
      </p>
    </div>
  );
}
