import { HttpError } from "@/lib/api";
import { requirePageAccess } from "@/lib/scoping";
import {
  GROUP_LABELS, SALES_GROUPS, parsePeriod, salesGroupOf, salesRegister, type Register, type SalesGroup,
} from "@/server/api/registers";
import { RegisterView, firstParam, type RegisterSearch } from "../_registers/RegisterView";

export const dynamic = "force-dynamic";

/** Sales register: posted invoices net of customer credit notes (returns) and debit notes, grouped. */
export default async function SalesRegisterPage({ searchParams }: { searchParams: Promise<RegisterSearch> }) {
  await requirePageAccess("reports");
  const sp = await searchParams;
  const group = salesGroupOf(firstParam(sp.group));
  let data: Register<SalesGroup> | null = null;
  let error: string | null = null;
  let period = { from: "", to: "" };
  try {
    period = parsePeriod(firstParam(sp.from), firstParam(sp.to));
    data = await salesRegister({ ...period, group });
  } catch (e) {
    if (!(e instanceof HttpError)) throw e;
    error = e.message;
    period = parsePeriod(null, null);
  }
  return (
    <RegisterView
      kind="sales"
      title="Sales Register"
      subtitle="Posted invoices net of credit notes and sales returns, plus debit notes"
      path="/reports/sales-register"
      from={period.from}
      to={period.to}
      group={group}
      groups={SALES_GROUPS.map((g) => ({ value: g, label: GROUP_LABELS[g] }))}
      groupLabel={GROUP_LABELS[group]}
      rows={data?.rows ?? []}
      summary={data?.summary ?? null}
      error={error}
      links={[{ href: "/gst-returns", label: "GST returns" }, { href: "/reports/purchase-register", label: "Purchase register" }]}
      note={
        "Draft and cancelled invoices are left out. Header discount and the stored CGST / SGST / IGST are spread over the lines as in GSTR-1; " +
        "freight, packing and other header charges show as their own row. Credit notes (a processed sales return raises one) are negative and debit notes positive, " +
        "spread over the returned or invoiced lines; notes take the salesperson of their invoice. Totals are taxable + GST, before round-off."
      }
    />
  );
}
