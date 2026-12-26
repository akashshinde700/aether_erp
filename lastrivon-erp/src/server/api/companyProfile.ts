/**
 * Round 6 · sales documents: the company profile fields printed on documents — PAN, website, the
 * default terms of quotations / sales orders / invoices / purchase orders and the invoice footer.
 * Read from the PUT /company/:id body (masters.ts "company", Admin only) with zod; a field that is
 * absent is left alone, "" (or null) clears it.
 */
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { HttpError } from "@/lib/api";
import { PAN_REGEX } from "@/lib/partyMaster";

const text = (max: number, label: string) =>
  z.union([z.string(), z.null()]).optional().transform((v, ctx) => {
    if (v === undefined) return undefined;
    const s = (v ?? "").replace(/\r\n/g, "\n").trim();
    if (s.length > max) {
      ctx.addIssue({ code: "custom", message: `${label} must be at most ${max} characters` });
      return z.NEVER;
    }
    return s ? s : null;
  });

export const companyProfileSchema = z.object({
  pan: text(10, "PAN").transform((v, ctx) => {
    if (!v) return v;
    const up = v.toUpperCase();
    if (!PAN_REGEX.test(up)) {
      ctx.addIssue({ code: "custom", message: "PAN must look like ABCDE1234F" });
      return z.NEVER;
    }
    return up;
  }),
  website: text(120, "Website").transform((v, ctx) => {
    if (!v) return v;
    if (!/^(https?:\/\/)?[\w-]+(\.[\w-]+)+(\/\S*)?$/i.test(v)) {
      ctx.addIssue({ code: "custom", message: "Enter a valid website (e.g. www.example.com)" });
      return z.NEVER;
    }
    return v;
  }),
  quotationTerms: text(4000, "Quotation terms"),
  salesOrderTerms: text(4000, "Sales order terms"),
  invoiceTerms: text(4000, "Invoice terms"),
  purchaseOrderTerms: text(4000, "Purchase order terms"),
  invoiceFooter: text(500, "Invoice footer"),
});

export const COMPANY_PROFILE_KEYS = ["pan", "website", "quotationTerms", "salesOrderTerms", "invoiceTerms", "purchaseOrderTerms", "invoiceFooter"] as const;

/** The profile part of a company update (only the keys present in the body). 422 on a bad value. */
export function parseCompanyProfile(body: Record<string, unknown>): Prisma.CompanyUpdateInput {
  const picked: Record<string, unknown> = {};
  for (const k of COMPANY_PROFILE_KEYS) if (body[k] !== undefined) picked[k] = body[k];
  const res = companyProfileSchema.safeParse(picked);
  if (!res.success) throw new HttpError(res.error.issues[0]?.message ?? "Invalid company profile", 422);
  const out: Prisma.CompanyUpdateInput = {};
  for (const k of COMPANY_PROFILE_KEYS) {
    const v = res.data[k];
    if (v !== undefined) out[k] = v;
  }
  return out;
}
