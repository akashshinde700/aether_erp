import { NextResponse } from "next/server";
import { bad, ok, posInt } from "@/lib/api";
import {
  cancelDeduction, cancelReceivable, createChallan, createReceivable, createSection, deductOnAdvance, deductOnVendorBill, deleteSection,
  depositAccounts, getDeduction, glCheck, listChallans, listReceivables, listSections, parseQuoteInput, parseTdsFilters,
  pendingDeposits, quarterlyReturn, receivableInvoiceOptions, registerRows, reverseChallan, sectionSummary, tdsCsv,
  tdsFilterOptions, tdsKpis, updateChallan, updateDeduction, updateReceivable, updateSection, vendorBillDeductions,
  vendorBillTdsQuote,
} from "@/server/api/tds";
import { quarterOf } from "@/lib/tds";
import type { ApiExtension } from "./types";

/**
 * TDS (module "tds"; pages /tds, /tds/sections, /tds/challans, /tds/returns, /tds/receivable).
 *
 *  GET    /tds/sections                      section master (with usage counts)
 *  POST   /tds/sections                      new section                     PUT / DELETE /tds/sections/:id
 *  GET    /tds/deductions?fy=&quarter=&section=&party=&status=   register rows + section summary
 *  GET    /tds/deductions/:id                one register row
 *  PUT    /tds/deductions/:id                Form 16A number, notes
 *  POST   /tds/deductions/:id/cancel         reverse a deduction not deposited yet { reason }
 *  GET    /tds/vendor-bills/:id              deductions of a vendor bill
 *  GET    /tds/vendor-bills/:id/quote?sectionId=&baseAmount=&date=&panInoperative=&deducteeType=&lowerDeductionCertNo=&lowerRate=&ignoreThreshold=
 *  POST   /tds/vendor-bills/:id/deduct       { input: quote fields, notes, expectedAmount }
 *  POST   /tds/advances/:id/deduct           TDS on a supplier advance { sectionId, rate?, baseAmount?, date?, lowerDeductionCertNo?, notes? }
 *                                            (reversed through POST /tds/deductions/:id/cancel)
 *  GET    /tds/summary?fy=&quarter=          KPIs, ledger check, section summary
 *  GET    /tds/pending                       deductions waiting for a challan
 *  GET    /tds/challans?fy=&quarter=&section=   challans
 *  POST   /tds/challans                      record a deposit { deductionIds, depositDate, bsrCode, challanSerialNo, cin?, taxAmount, interest, lateFee, accountCode, notes }
 *                                            (one section, quarter and major head; taxAmount must equal the deductions' total)
 *  PUT    /tds/challans/:id                  BSR code, serial, CIN, notes
 *  POST   /tds/challans/:id/reverse          undo a challan { reason }
 *  GET    /tds/accounts                      bank / cash ledgers for a challan
 *  GET    /tds/returns?fy=&quarter=          26Q quarter data with readiness checks
 *  GET    /tds/receivables?fy=&quarter=&party=&status=   TDS deducted by customers
 *  GET    /tds/receivable-invoices           open invoices it can settle
 *  POST   /tds/receivables                   { invoiceId, sectionCode, amount, date, certificateNo, certificateStatus, certificateDate, notes }
 *  PUT    /tds/receivables/:id               Form 16A status / number / date, notes
 *  POST   /tds/receivables/:id/cancel        undo an entry whose Form 16A is pending { reason }
 *  GET    /tds/export/:report                CSV: register | sections | returns | pending | receivables
 */

const ROUTES: Readonly<Record<string, "read" | "write">> = {
  "GET sections": "read",
  "GET deductions": "read",
  "GET deductions/:id": "read",
  "GET summary": "read",
  "GET filters": "read",
  "GET challans": "read",
  "GET pending": "read",
  "GET returns": "read",
  "GET receivables": "read",
  "GET receivable-invoices": "read",
  "GET accounts": "read",
  "GET vendor-bills/:id": "read",
  "GET vendor-bills/:id/quote": "read",
  "GET export/:report": "read",
  "POST sections": "write",
  "POST vendor-bills/:id/deduct": "write",
  "POST advances/:id/deduct": "write",
  "POST deductions/:id/cancel": "write",
  "POST challans": "write",
  "POST challans/:id/reverse": "write",
  "POST receivables": "write",
  "POST receivables/:id/cancel": "write",
  "PUT sections/:id": "write",
  "PUT deductions/:id": "write",
  "PUT challans/:id": "write",
  "PUT receivables/:id": "write",
  "DELETE sections/:id": "write",
};

type Match = { key: string; id: number | null; rawId: string | null; param: string | null };

/** "GET vendor-bills/:id/quote" for ["tds", "vendor-bills", "12", "quote"]; null for routes this module does not serve. */
export function matchTdsRoute(method: string, segments: string[]): Match | null {
  if (segments[0] !== "tds" || segments.length < 2 || segments.length > 4) return null;
  const [, b, c, d] = segments;
  const parts = [b];
  let rawId: string | null = null;
  let param: string | null = null;
  if (c !== undefined) {
    if (b === "export") { parts.push(":report"); param = c; }
    else { parts.push(":id"); rawId = c; }
  }
  if (d !== undefined) parts.push(d);
  const key = `${method} ${parts.join("/")}`;
  if (!ROUTES[key]) return null;
  return { key, id: rawId === null ? null : posInt(rawId), rawId, param };
}

export const tdsExt: ApiExtension = {
  name: "tds",

  permission(method, segments) {
    const m = matchTdsRoute(method, segments);
    if (!m) return undefined;
    return { kind: "module", module: "tds", action: ROUTES[m.key] };
  },

  async get(req, segments) {
    const m = matchTdsRoute("GET", segments);
    if (!m) return null;
    if (m.rawId !== null && !m.id) return bad("Invalid id");
    const sp = req.nextUrl.searchParams;
    const now = new Date();
    switch (m.key) {
      case "GET sections":
        return ok(await listSections());
      case "GET filters":
        return ok(await tdsFilterOptions());
      case "GET deductions": {
        const rows = await registerRows(parseTdsFilters(sp, now), now);
        return ok({ rows, summary: sectionSummary(rows) });
      }
      case "GET deductions/:id":
        return ok(await getDeduction(m.id as number, now));
      case "GET summary": {
        const f = parseTdsFilters(sp, now);
        const [kpis, gl, rows] = await Promise.all([tdsKpis(now), glCheck(), registerRows(f, now)]);
        return ok({ kpis, gl, sections: sectionSummary(rows), filters: f });
      }
      case "GET challans": {
        const f = parseTdsFilters(sp, now);
        return ok(await listChallans({ fy: sp.get("fy") ? f.fy : null, quarter: f.quarter, sectionId: f.sectionId }));
      }
      case "GET pending":
        return ok(await pendingDeposits(now));
      case "GET returns": {
        const f = parseTdsFilters(sp, now);
        return ok(await quarterlyReturn(f.fy, f.quarter ?? quarterOf(now), now));
      }
      case "GET receivables": {
        const f = parseTdsFilters(sp, now);
        const status = sp.get("status");
        return ok(await listReceivables({
          fy: sp.get("fy") ? f.fy : null, quarter: f.quarter, partyId: f.partyId,
          status: status === "PENDING" || status === "RECEIVED" ? status : null,
          invoiceId: posInt(sp.get("invoiceId")),
        }));
      }
      case "GET receivable-invoices":
        return ok(await receivableInvoiceOptions());
      case "GET accounts":
        return ok(await depositAccounts());
      case "GET vendor-bills/:id":
        return ok({ deductions: await vendorBillDeductions(m.id as number, now) });
      case "GET vendor-bills/:id/quote":
        return ok(await vendorBillTdsQuote(m.id as number, parseQuoteInput(Object.fromEntries(sp.entries())), now));
      case "GET export/:report": {
        const { filename, csv } = await tdsCsv(m.param ?? "", sp, now);
        return new NextResponse(`\uFEFF${csv}`, {
          status: 200,
          headers: {
            "content-type": "text/csv; charset=utf-8",
            "content-disposition": `attachment; filename="${filename}"`,
          },
        });
      }
      default:
        return bad(`Unknown TDS endpoint: /${segments.join("/")}`, 404);
    }
  },

  async post(_req, segments, body, user) {
    const m = matchTdsRoute("POST", segments);
    if (!m) return null;
    if (m.rawId !== null && !m.id) return bad("Invalid id");
    const id = m.id as number;
    switch (m.key) {
      case "POST sections":
        return ok(await createSection(body, user), 201);
      case "POST vendor-bills/:id/deduct":
        return ok(await deductOnVendorBill(id, body, user), 201);
      case "POST advances/:id/deduct":
        return ok(await deductOnAdvance(id, body, user), 201);
      case "POST deductions/:id/cancel":
        return ok(await cancelDeduction(id, body, user));
      case "POST challans":
        return ok(await createChallan(body, user), 201);
      case "POST challans/:id/reverse":
        return ok(await reverseChallan(id, body, user));
      case "POST receivables":
        return ok(await createReceivable(body, user), 201);
      case "POST receivables/:id/cancel":
        return ok(await cancelReceivable(id, body, user));
      default:
        return bad(`Unknown TDS endpoint: /${segments.join("/")}`, 404);
    }
  },

  async put(_req, segments, body, user) {
    const m = matchTdsRoute("PUT", segments);
    if (!m) return null;
    if (!m.id) return bad("Invalid id");
    switch (m.key) {
      case "PUT sections/:id":
        return ok(await updateSection(m.id, body, user));
      case "PUT deductions/:id":
        return ok(await updateDeduction(m.id, body, user));
      case "PUT challans/:id":
        return ok(await updateChallan(m.id, body, user));
      case "PUT receivables/:id":
        return ok(await updateReceivable(m.id, body, user));
      default:
        return bad(`Unknown TDS endpoint: /${segments.join("/")}`, 404);
    }
  },

  async del(_req, segments, user) {
    const m = matchTdsRoute("DELETE", segments);
    if (!m) return null;
    if (!m.id) return bad("Invalid id");
    if (m.key === "DELETE sections/:id") return ok(await deleteSection(m.id, user));
    return bad(`Unknown TDS endpoint: /${segments.join("/")}`, 404);
  },
};
