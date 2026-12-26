import { HttpError } from "@/lib/api";
import { requirePageAccess } from "@/lib/scoping";
import {
  GROUP_LABELS, PURCHASE_GROUPS, parsePeriod, purchaseGroupOf, purchaseRegister, type PurchaseGroup, type Register,
} from "@/server/api/registers";
import { RegisterView, firstParam, type RegisterSearch } from "../_registers/RegisterView";

export const dynamic = "force-dynamic";

/** Purchase register: posted vendor bills grouped, with the reverse-charge flag. */
export default async function PurchaseRegisterPage({ searchParams }: { searchParams: Promise<RegisterSearch> }) {
  await requirePageAccess("reports");
  const sp = await searchParams;
  const group = purchaseGroupOf(firstParam(sp.group));
  let data: Register<PurchaseGroup> | null = null;
  let error: string | null = null;
  let period = { from: "", to: "" };
  try {
    period = parsePeriod(firstParam(sp.from), firstParam(sp.to));
    data = await purchaseRegister({ ...period, group });
  } catch (e) {
    if (!(e instanceof HttpError)) throw e;
    error = e.message;
    period = parsePeriod(null, null);
  }
  return (
    <RegisterView
      kind="purchase"
      title="Purchase Register"
      subtitle="Posted vendor bills, with reverse-charge bills flagged"
      path="/reports/purchase-register"
      from={period.from}
      to={period.to}
      group={group}
      groups={PURCHASE_GROUPS.map((g) => ({ value: g, label: GROUP_LABELS[g] }))}
      groupLabel={GROUP_LABELS[group]}
      rows={data?.rows ?? []}
      summary={data?.summary ?? null}
      error={error}
      links={[{ href: "/vendor-bills", label: "Vendor bills" }, { href: "/reports/sales-register", label: "Sales register" }]}
      note={
        "Draft and cancelled bills are left out. A bill's GST total is spread over its lines by taxable value × GST rate and shown as CGST + SGST for a supplier " +
        "in the company's state, IGST otherwise. Lines that differ from the bill subtotal show as a charges row. RCM taxable is the taxable value of reverse-charge bills."
      }
    />
  );
}
