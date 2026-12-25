"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { SearchSelect } from "@/components/SearchSelect";

/** RFQ list filter by invited supplier (server-side, via ?supplierId=). */
export function SupplierFilter({ options, value }: { options: { id: number; code: string; name: string }[]; value: number | null }) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  return (
    <div className="w-full sm:w-72">
      <SearchSelect
        value={value ?? ""}
        placeholder="All suppliers"
        label="Supplier"
        options={options.map((o) => ({ value: o.id, label: o.name, sub: o.code }))}
        onChange={(v) => {
          const next = new URLSearchParams(params.toString());
          if (v) next.set("supplierId", v);
          else next.delete("supplierId");
          const qs = next.toString();
          router.push(qs ? `${pathname}?${qs}` : pathname);
        }}
      />
    </div>
  );
}
