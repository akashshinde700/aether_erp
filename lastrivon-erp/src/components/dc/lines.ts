/**
 * Blank delivery-challan form line. A plain module (no "use client") so the server page that
 * prefills a new challan and the client form share it: a function exported from a "use client"
 * module is only a client reference on the server, and calling it there throws.
 */
import type { DcLineValues } from "./DeliveryChallanForm";

export const blankDcLine = (): DcLineValues => ({ itemId: "", description: "", hsnCode: "", uom: "", qty: "", rate: "", gstRate: "", remarks: "" });
