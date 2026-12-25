import type { ApiExtension } from "./types";

/**
 * Round 3 · B9b invoiceFromDispatch routes:
 *   POST /dispatch/:id/create-invoice   DRAFT invoice for what the challan has left to bill   invoices write
 *   GET  /dispatch/:id/billing          the challan's billing position + default invoice     invoices read
 *   GET  /reports/dispatch-unbilled     dispatched / delivered, not billed yet                reports read
 * It also guards POST /dispatch (permission left to the central rule, dispatch write): a dispatch
 * against an invoice that was raised from a dispatch challan is refused (409) — those goods shipped.
 * Every other route is left to the built-in handlers (permission undefined, handlers null).
 * The handlers module is imported lazily (it pulls in the invoice / journal stack).
 * The billing loader gets the session user (through salesRowScope, for row scoping).
 */
const idOf = (s: string | undefined): number | null => {
  const v = Number(s);
  return Number.isSafeInteger(v) && v > 0 ? v : null;
};

const isCreateInvoice = (segments: string[]) => segments.length === 3 && segments[0] === "dispatch" && segments[2] === "create-invoice";
const isBilling = (segments: string[]) => segments.length === 3 && segments[0] === "dispatch" && segments[2] === "billing";
const isUnbilledReport = (segments: string[]) => segments.length === 2 && segments[0] === "reports" && segments[1] === "dispatch-unbilled";
const isDispatchCreate = (segments: string[]) => segments.length === 1 && segments[0] === "dispatch";

export const dispatchBillingExt: ApiExtension = {
  name: "dispatchBilling",
  permission: (method, segments) => {
    if (method === "POST" && isCreateInvoice(segments)) return { kind: "module", module: "invoices", action: "write" };
    if (method === "GET" && isBilling(segments)) return { kind: "module", module: "invoices", action: "read" };
    if (method === "GET" && isUnbilledReport(segments)) return { kind: "module", module: "reports", action: "read" };
    return undefined;
  },
  get: async (req, segments, user) => {
    if (isUnbilledReport(segments)) {
      const { getDispatchUnbilled } = await import("../dispatchBilling");
      return getDispatchUnbilled(req.nextUrl.searchParams);
    }
    if (isBilling(segments)) {
      const id = idOf(segments[1]);
      if (!id) return null;
      const { getDispatchBillingFor } = await import("../salesRowScope");
      return getDispatchBillingFor(id, user);
    }
    return null;
  },
  post: async (_req, segments, body, user) => {
    if (isCreateInvoice(segments)) {
      const id = idOf(segments[1]);
      if (!id) return null;
      const { createInvoiceFromDispatch } = await import("../dispatchBilling");
      return createInvoiceFromDispatch(id, body, user);
    }
    if (isDispatchCreate(segments) && body.invoiceId !== undefined && body.invoiceId !== null && body.invoiceId !== "") {
      const { dispatchAgainstBilledDispatchError } = await import("../dispatchBilling");
      const error = await dispatchAgainstBilledDispatchError(body);
      return error ? Response.json({ error }, { status: 409 }) : null;
    }
    return null;
  },
  put: async () => null,
  del: async () => null,
};
