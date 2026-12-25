/**
 * Blank requisition form line. A plain module (no "use client") so the server page that
 * prefills a new requisition and the client form share it: a function exported from a
 * "use client" module is only a client reference on the server, and calling it there throws.
 */
import type { ReqLineValues } from "./RequisitionForm";

export const blankReqLine = (): ReqLineValues => ({ itemId: "", qty: "", estRate: "", vendorId: "", remarks: "" });
