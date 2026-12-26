import { z } from "zod";
import { HttpError } from "./api";

export const HSN_REGEX = /^\d{4,8}$/;
export const ROLE_VALUES = [
  "ADMIN",
  "MANAGER",
  "STAFF",
  "PROJECT_ENGINEER",
  "DEPARTMENT_HEAD",
  "OPERATOR",
  "VENDOR",
] as const;

export const loginSchema = z.object({
  email: z.string().trim().email("Enter a valid email address").max(200),
  password: z.string().min(1, "Password is required").max(200),
});

export const createUserSchema = z.object({
  email: z.string().trim().email("Valid email is required").max(200),
  name: z.string().trim().min(1, "Name is required").max(150),
  role: z.enum(ROLE_VALUES).default("STAFF"),
  password: z.string().min(8, "Password must be at least 8 characters").max(200),
  departmentId: z.union([z.number().int().positive(), z.string(), z.null()]).optional(),
  partyId: z.union([z.number().int().positive(), z.string(), z.null()]).optional(),
  canApproveHsn: z.union([z.boolean(), z.literal("true"), z.literal("false")]).optional(),
});

export const updateUserSchema = z.object({
  name: z.string().trim().min(1).max(150).optional(),
  role: z.enum(ROLE_VALUES).optional(),
  password: z.string().min(8, "Password must be at least 8 characters").max(200).optional(),
  isActive: z.union([z.boolean(), z.literal("true"), z.literal("false")]).optional(),
  departmentId: z.union([z.number().int().positive(), z.string(), z.null()]).optional(),
  partyId: z.union([z.number().int().positive(), z.string(), z.null()]).optional(),
  canApproveHsn: z.union([z.boolean(), z.literal("true"), z.literal("false")]).optional(),
});

export const partyTypeSchema = z.enum(["CUSTOMER", "SUPPLIER", "BOTH"]);
export const itemTypeSchema = z.enum(["RAW_MATERIAL", "SEMI_FINISHED", "FINISHED", "CONSUMABLE", "SERVICE"]);
export const leadStatusSchema = z.enum(["NOT_CONTACTED", "CONTACTED", "CONTACT_IN_FUTURE", "PRE_QUALIFIED", "QUALIFIED", "NOT_QUALIFIED", "CONVERTED", "LOST"]);
// Round 6: NEFT / RTGS / IMPS / CARD join the round-1 modes (CASH, BANK, UPI, CHEQUE stay valid).
export const paymentModeSchema = z.enum(["CASH", "CHEQUE", "NEFT", "RTGS", "IMPS", "UPI", "CARD", "BANK"]);
export const expenseCategorySchema = z.enum(["Material", "Travel", "Salary", "Utility", "Office", "Tax", "Other"]);
export const prioritySchema = z.enum(["LOW", "MEDIUM", "HIGH", "URGENT"]);
export const jobcardStatusSchema = z.enum(["DRAFT", "IN_PROGRESS", "ON_HOLD", "COMPLETED", "CANCELLED"]);
export const operationStatusSchema = z.enum(["NOT_STARTED", "IN_PROGRESS", "COMPLETED", "SKIPPED"]);
export const qcVerdictSchema = z.enum(["PASS", "FAIL"]);
export const cmKindSchema = z.enum(["IN", "OUT", "RETURN"]);
export const attachmentCategorySchema = z.enum(["ASSEMBLY", "SUBASSEMBLY", "SUBPART", "GENERAL"]);
export const noteRefTypeSchema = z.enum([
  "JOBWORK",
  "INVOICE",
  "VENDOR_BILL",
  "SALES_RETURN",
  "PURCHASE_RETURN",
  "GRN",
  "OTHER",
]);

export const hsnCodeSchema = z.string().trim().regex(HSN_REGEX, "HSN code must be 4–8 digits");

export function parseBool(v: unknown): boolean {
  return v === true || v === "true";
}

export function parseBody<T>(schema: z.ZodType<T>, input: unknown): T {
  const res = schema.safeParse(input);
  if (!res.success) {
    const first = res.error.issues[0];
    const where = first?.path?.length ? `${first.path.join(".")}: ` : "";
    throw new HttpError(first ? `${where}${first.message}` : "Invalid request payload", 400);
  }
  return res.data;
}
