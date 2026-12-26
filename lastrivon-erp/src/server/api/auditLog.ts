import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma, type DbClient } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { audit, HttpError } from "@/lib/api";
import { can } from "@/lib/permissions";
import { buildCsv } from "@/lib/csv";
import { APP_TIME_ZONE, todayISO } from "@/lib/format";
import { isFieldDiff, isTruncatedAuditDetails, parseAuditDetails, type FieldDiff } from "@/lib/auditTrail";
import {
  isJobcardScopedRole, issueSlipWhereForUser, jobcardAccessError, jobworkTransactionWhereForUser, productionBatchAccessError,
} from "@/lib/scoping";
import { qualityWhereForUser } from "./qualitySource";
import { ncrWhereForUser } from "./qualityTemplates";
import { requisitionScope } from "./requisitions";

/**
 * Round 3 · A2 auditTrail: the audit-log viewer (GET /audit-log, settings/audit) and the
 * per-record history (GET /audit-log/:entity/:id, <AuditHistory>).
 *
 * - The list is for audit-log readers (Admin, Manager): filters user, entity, action, from, to,
 *   q and page; 50 rows per page, newest first, details parsed. `format=csv` exports up to
 *   AUDIT_CSV_MAX rows (the export itself is audited).
 * - A record's history needs read access to the record's module (ENTITY_MODULE) and, for the
 *   row-scoped documents (jobcards, production, quality, NCRs, issue slips, jobwork transactions,
 *   requisitions), access to that very record. Unknown entities are 404.
 * - Legacy composite entities: "Quotation->SalesOrder" rows carry the sales order id, so they show
 *   in that sales order's history and (through SalesOrder.quotationId) in the quotation's;
 *   "Attachment:<REFTYPE>" rows carry the record id and show in that record's history.
 * - Company bank account numbers are masked for everyone but Admin; IP addresses are shown to
 *   audit-log readers only.
 */

export const AUDIT_PAGE_SIZE = 50;
export const AUDIT_CSV_MAX = 5000;

/** Audited entity → permission-matrix module whose read access opens its history. */
export const ENTITY_MODULE: Readonly<Record<string, string>> = {
  // documents and masters named by the plan
  Quotation: "quotations",
  SalesOrder: "sales-orders",
  SalesInvoice: "invoices",
  DispatchChallan: "dispatch",
  PurchaseOrder: "purchase-orders",
  GRN: "grn",
  VendorBill: "vendor-bills",
  Party: "parties",
  Item: "items",
  Bom: "boms",
  Jobcard: "jobcards",
  ProductionBatch: "production",
  QualityCheck: "quality",
  StockEntry: "stock-entries",
  StockTransfer: "stock-transfers",
  PurchaseRequisition: "requisitions",
  Project: "pm",
  MaterialRequirement: "material-requirements",
  JournalEntry: "journals",
  Payment: "payments",
  Company: "settings",
  // other records with a detail page or a master screen (module read = full visibility,
  // or a row check below)
  JobcardOperation: "jobcards",
  IssueSlip: "issue-slips",
  JobworkTransaction: "jobwork-transactions",
  JobworkChallan: "jobwork",
  DeliveryChallan: "delivery-challans",
  SalesReturn: "sales-returns",
  PurchaseReturn: "purchase-returns",
  ProformaInvoice: "proforma-invoices",
  EwayBill: "eway-bills",
  PartyAdvance: "advances",
  TdsSection: "tds",
  TdsDeduction: "tds",
  TdsChallan: "tds",
  TdsReceivable: "tds",
  Expense: "expenses",
  BackOrder: "back-orders",
  Warehouse: "warehouses",
  StockReservation: "stock-reservations",
  InventoryLot: "lots",
  HsnTask: "hsn-approvals",
  Rfq: "rfqs",
  RfqSupplier: "rfqs",
  SupplierQuote: "rfqs",
  ItemVendor: "rfqs",
  MrpRun: "mrp",
  MrpForecast: "mrp",
  QualityTemplate: "quality-templates",
  Machine: "machines",
  MachineDowntime: "downtime",
  MachineLog: "downtime",
  WorkCenter: "routing",
  Routing: "routing",
  Process: "processes",
  Shift: "oee",
  Holiday: "oee",
  ProjectPhase: "pm",
  ProjectTask: "pm",
  ProjectMember: "pm",
  Lead: "crm",
  Deal: "crm",
  Contact: "crm",
  CrmTask: "crm",
  CrmActivity: "crm",
  Department: "departments",
  NumberSequence: "numbering",
  NumberSeries: "numbering",
  // the module each detail page requires (NCRs are also row-scoped below; service calls are not)
  QualityNcr: "quality",
  ServiceCall: "service-calls",
  ServiceContract: "service-calls",
  // people and access: audit-log readers (Admin, Manager) only
  User: "audit-log",
  UserGrant: "audit-log",
  // per-user timesheet rows have no detail page: like User / UserGrant, for audit-log readers only
  Timesheet: "audit-log",
};

/** Human names for entity keys (fallback: the key split into words). */
const ENTITY_LABEL: Readonly<Record<string, string>> = {
  SalesOrder: "Sales order", SalesInvoice: "Invoice", DispatchChallan: "Dispatch challan", PurchaseOrder: "Purchase order",
  GRN: "GRN", VendorBill: "Vendor bill", Bom: "BOM", ProductionBatch: "Production batch", QualityCheck: "Quality check",
  StockEntry: "Stock entry", StockTransfer: "Stock transfer", PurchaseRequisition: "Requisition", MaterialRequirement: "Material requirement",
  JournalEntry: "Journal entry", JobcardOperation: "Jobcard operation", IssueSlip: "Issue slip", JobworkTransaction: "Jobwork transaction",
  JobworkChallan: "Jobwork challan", DeliveryChallan: "Delivery challan", ProformaInvoice: "Proforma invoice", EwayBill: "E-way bill",
  PartyAdvance: "Party advance", TdsSection: "TDS section", TdsDeduction: "TDS deduction", TdsChallan: "TDS challan",
  TdsReceivable: "TDS receivable", HsnTask: "HSN task", Rfq: "RFQ", RfqSupplier: "RFQ supplier", ItemVendor: "Vendor price",
  MrpRun: "MRP run", MrpForecast: "MRP forecast", StockReservation: "Stock reservation", UserGrant: "User grant", InventoryLot: "Inventory lot",
  CrmTask: "CRM task", CrmActivity: "CRM activity", NumberSequence: "Number series", NumberSeries: "Number series format", "Quotation->SalesOrder": "Quotation → sales order",
  QualityNcr: "NCR", ServiceCall: "Service call", ServiceContract: "Service contract", Timesheet: "Timesheet",
};

/** Detail page of a record, when it has one. */
const ENTITY_PATH: Readonly<Record<string, string>> = {
  Quotation: "/quotations/", SalesOrder: "/sales-orders/", SalesInvoice: "/invoices/", DispatchChallan: "/dispatch/",
  PurchaseOrder: "/purchase-orders/", GRN: "/grn/", VendorBill: "/vendor-bills/", Party: "/parties/", Item: "/items/",
  Bom: "/boms/", Jobcard: "/jobcards/", ProductionBatch: "/production/", QualityCheck: "/quality/", StockEntry: "/stock-entries/",
  StockTransfer: "/stock-transfers/", PurchaseRequisition: "/requisitions/", Project: "/pm/projects/",
  MaterialRequirement: "/material-requirements/", JournalEntry: "/journals/", IssueSlip: "/issue-slips/",
  JobworkTransaction: "/jobwork-transactions/", JobworkChallan: "/jobwork/", DeliveryChallan: "/delivery-challans/",
  SalesReturn: "/sales-returns/", PurchaseReturn: "/purchase-returns/", ProformaInvoice: "/proforma-invoices/",
  EwayBill: "/eway-bills/", PartyAdvance: "/advances/", Rfq: "/rfqs/", MrpRun: "/mrp/", QualityTemplate: "/quality-templates/", InventoryLot: "/lots/",
  // Process is left out: it has no detail page (only /processes/:id/edit, which needs write), so its rows link the history only.
  Machine: "/machines/", WorkCenter: "/work-centers/", Lead: "/crm/leads/", Deal: "/crm/deals/",
  Contact: "/crm/contacts/", CrmTask: "/crm/tasks/", StockReservation: "/stock-reservations/", Warehouse: "/warehouses/",
  QualityNcr: "/quality-templates/ncr/", ServiceCall: "/service-calls/", ServiceContract: "/service-calls/contracts/",
};

/** Attachment refType (attachments.ts) → the entity whose id the "Attachment:<REFTYPE>" rows carry. */
const ATTACHMENT_ENTITY: Readonly<Record<string, string>> = {
  JOBCARD: "Jobcard", VENDOR_BILL: "VendorBill", INVOICE: "SalesInvoice", JOBWORK: "JobworkChallan", PARTY: "Party",
  DELIVERY_CHALLAN: "DeliveryChallan", REQUISITION: "PurchaseRequisition", BOM: "Bom", LEAD: "Lead", DEAL: "Deal",
};
const REF_TYPE_OF: Readonly<Record<string, string>> = Object.fromEntries(Object.entries(ATTACHMENT_ENTITY).map(([k, v]) => [v, k]));

const ENTITY_RE = /^[A-Za-z][A-Za-z0-9_]{0,59}(->[A-Za-z][A-Za-z0-9_]{0,59}|:[A-Z][A-Z0-9_]{0,39})?$/;

export function entityLabel(entity: string): string {
  if (ENTITY_LABEL[entity]) return ENTITY_LABEL[entity];
  if (entity.startsWith("Attachment:")) return `Attachment (${entity.slice(11).replace(/_/g, " ").toLowerCase()})`;
  if (entity.includes("->")) return entity.split("->").map(entityLabel).join(" → ");
  const words = entity.replace(/([a-z0-9])([A-Z])/g, "$1 $2");
  return words.charAt(0) + words.slice(1).toLowerCase();
}

/** The detail-page URL of a record, or null when it has none. */
export function entityHref(entity: string, id: number | null | undefined): string | null {
  if (entity === "Company") return "/settings";
  if (!id) return null;
  const base = ENTITY_PATH[entity];
  return base ? `${base}${id}` : null;
}

export type ResolvedAuditEntity = {
  /** The entity as requested. */
  entity: string;
  /** The entity whose id the rows carry (the conversion target, the attachment's record). */
  target: string;
  /** Every module the viewer must be able to read. */
  modules: string[];
};

/**
 * Resolve an audit entity name to its record entity and required modules, or null when unknown.
 * A legacy composite matches by prefix: "Quotation->SalesOrder" needs the Quotation module (and the
 * target's when known); "Attachment:JOBCARD" is the jobcard's own module.
 */
export function resolveAuditEntity(entity: string): ResolvedAuditEntity | null {
  if (!ENTITY_RE.test(entity)) return null;
  if (ENTITY_MODULE[entity]) return { entity, target: entity, modules: [ENTITY_MODULE[entity]] };
  if (entity.startsWith("Attachment:")) {
    const target = ATTACHMENT_ENTITY[entity.slice("Attachment:".length)];
    return target ? { entity, target, modules: [ENTITY_MODULE[target]] } : null;
  }
  const arrow = entity.indexOf("->");
  if (arrow > 0) {
    const source = entity.slice(0, arrow);
    const target = entity.slice(arrow + 2);
    if (!ENTITY_MODULE[source]) return null;
    const modules = [ENTITY_MODULE[source]];
    if (ENTITY_MODULE[target] && ENTITY_MODULE[target] !== modules[0]) modules.push(ENTITY_MODULE[target]);
    return { entity, target, modules };
  }
  return null;
}

/* ───────── filters ───────── */

const blank = (v: unknown) => (typeof v === "string" ? (v.trim() === "" ? undefined : v.trim()) : v);
const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use a YYYY-MM-DD date")
  .refine((s) => !Number.isNaN(new Date(`${s}T00:00:00.000Z`).getTime()) && new Date(`${s}T00:00:00.000Z`).toISOString().startsWith(s), "Invalid date");

export const auditFilterSchema = z.object({
  user: z.preprocess(blank, z.string().max(120).optional()),
  entity: z.preprocess(blank, z.string().max(110).regex(ENTITY_RE, "Unknown entity name").optional()),
  entityId: z.preprocess(blank, z.coerce.number().int().positive().max(2147483647).optional()),
  // Some round-2 actions are free text ("CREATE r1 · 2 parameters"); a verb matches all of them.
  action: z.preprocess(blank, z.string().max(300).regex(/^[^\u0000-\u001f\u007f]+$/, "Invalid action name").optional()),
  from: z.preprocess(blank, isoDay.optional()),
  to: z.preprocess(blank, isoDay.optional()),
  q: z.preprocess(blank, z.string().max(100).optional()),
  page: z.preprocess(blank, z.coerce.number().int().min(1).max(1000000).optional()),
}).refine((f) => !f.from || !f.to || f.from <= f.to, { message: "The from date must be on or before the to date", path: ["to"] });

export type AuditFilters = z.infer<typeof auditFilterSchema>;

/** Query-string (URLSearchParams or a Next searchParams object) → validated filters; 422 when invalid. */
export function parseAuditFilters(input: URLSearchParams | Record<string, string | string[] | undefined>): AuditFilters {
  const raw: Record<string, string> = {};
  const keys = ["user", "entity", "entityId", "action", "from", "to", "q", "page"];
  for (const k of keys) {
    const v = input instanceof URLSearchParams ? input.get(k) : input[k];
    const s = Array.isArray(v) ? v[0] : v;
    if (typeof s === "string") raw[k] = s;
  }
  const res = auditFilterSchema.safeParse(raw);
  if (!res.success) {
    const first = res.error.issues[0];
    const where = first?.path?.length ? `${first.path.join(".")}: ` : "";
    throw new HttpError(first ? `${where}${first.message}` : "Invalid audit-log filter", 422);
  }
  return res.data;
}

/**
 * Characters that end the leading verb of a free-text action: "CREATE r1 · 2 lines" (space),
 * "STATUS:APPROVED" (crm lead / task status), "UPDATE+STAGE:WON" (crm deal). The verb filter
 * (auditWhere) and the verb menu (auditFilterOptions → actionVerb) use the same rule, so a verb
 * offered in the menu always finds the rows it counts.
 */
const VERB_SEPARATORS = [" ", ":", "+"] as const;
const VERB_RE = /^([A-Za-z][A-Za-z0-9_]*)(?=$|[ :+])/;

/** Start of an IST calendar day as an instant. */
function istDayStart(day: string): Date {
  return new Date(`${day}T00:00:00.000+05:30`);
}

/** Entity filter: the entity itself plus legacy composites that start or end with it. */
function entityWhere(entity: string): Prisma.AuditLogWhereInput {
  if (entity.includes("->") || entity.includes(":")) return { entity };
  return {
    OR: [
      { entity },
      { entity: { startsWith: `${entity}->` } },
      { entity: { endsWith: `->${entity}` } },
      { entity: { startsWith: `${entity}:` } },
    ],
  };
}

async function userWhere(user: string, db: DbClient): Promise<Prisma.AuditLogWhereInput> {
  if (/^\d+$/.test(user)) {
    const id = Number(user);
    const u = await db.user.findUnique({ where: { id }, select: { email: true } });
    return { OR: [{ userId: id }, ...(u ? [{ userEmail: u.email }] : [])] };
  }
  return { userEmail: { contains: user.toLowerCase() } };
}

export async function auditWhere(f: AuditFilters, db: DbClient = prisma): Promise<Prisma.AuditLogWhereInput> {
  const and: Prisma.AuditLogWhereInput[] = [];
  if (f.user) and.push(await userWhere(f.user, db));
  if (f.entity && f.entityId) {
    // One record: exactly its history (own rows, composites that carry its id, its attachments),
    // never a "Quotation->SalesOrder" row whose id is a sales order's, not this quotation's.
    const resolved = resolveAuditEntity(f.entity);
    and.push(resolved
      ? await historyWhere(resolved, f.entityId, db)
      : { entityId: f.entityId, OR: [{ entity: f.entity }, { entity: { endsWith: `->${f.entity}` } }] });
  } else {
    if (f.entity) and.push(entityWhere(f.entity));
    if (f.entityId) and.push({ entityId: f.entityId });
  }
  if (f.action) {
    const verb = f.action.toUpperCase();
    and.push({
      OR: [
        { action: { in: [...new Set([f.action, verb])] } },
        ...VERB_SEPARATORS.map((sep) => ({ action: { startsWith: `${verb}${sep}` } })),
      ],
    });
  }
  if (f.from) and.push({ createdAt: { gte: istDayStart(f.from) } });
  if (f.to) and.push({ createdAt: { lt: new Date(istDayStart(f.to).getTime() + 86400000) } });
  if (f.q) {
    and.push({
      OR: [
        { details: { contains: f.q } },
        { userEmail: { contains: f.q.toLowerCase() } },
        { entity: { contains: f.q } },
        { action: { contains: f.q.toUpperCase() } },
      ],
    });
  }
  return and.length ? { AND: and } : {};
}

/* ───────── row views ───────── */

export type AuditRefs = Record<string, Record<string, string>>;

export type AuditRowView = {
  id: number;
  /** ISO timestamp. */
  at: string;
  action: string;
  entity: string;
  entityLabel: string;
  entityId: number | null;
  user: { id: number | null; name: string | null; email: string | null };
  /** Client address; only for audit-log readers. */
  ip: string | null;
  /** AuditLog.details parsed (JSON → value; legacy plain text stays text), masked for the viewer. */
  details: unknown;
  /** The field diff inside details (`{ field: { from, to } }`), when there is one. */
  diff: FieldDiff | null;
  truncated: boolean;
  /** The record the row belongs to (a composite's target) and its detail page. */
  record: { entity: string; id: number; href: string | null; historyHref: string | null } | null;
};

type RawRow = Prisma.AuditLogGetPayload<{ include: { user: { select: { id: true; name: true; email: true } } } }>;

/** The field diff inside a details value: the value itself, or its `changes` / `diff` member. */
export function diffOfDetails(details: unknown): FieldDiff | null {
  if (isFieldDiff(details)) return details;
  if (details && typeof details === "object" && !Array.isArray(details)) {
    const d = details as Record<string, unknown>;
    if (isFieldDiff(d.changes)) return d.changes;
    if (isFieldDiff(d.diff)) return d.diff;
  }
  return null;
}

const MASK_KEY = /^bankAccountNo$/i;

function maskAccount(v: unknown): unknown {
  if (v === null || v === undefined || v === "") return v ?? null;
  const s = String(v);
  return s.length <= 4 ? "••••" : `••••${s.slice(-4)}`;
}

function maskDeep(v: unknown, depth = 0): unknown {
  if (!v || typeof v !== "object" || depth > 6) return v;
  if (Array.isArray(v)) return v.map((x) => maskDeep(x, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    if (MASK_KEY.test(k)) {
      out[k] = x && typeof x === "object" && "from" in (x as object) && "to" in (x as object)
        ? { from: maskAccount((x as { from: unknown }).from), to: maskAccount((x as { to: unknown }).to) }
        : maskAccount(x);
    } else out[k] = maskDeep(x, depth + 1);
  }
  return out;
}

/**
 * Who sees full bank account numbers inside audit details, matching the record screens:
 * the company's (settings-module records) only Admin, as GET /controls and settings/bank;
 * a party's (and anything else's) parties writers, as the party page, which masks the
 * number for Project Engineers and Department Heads.
 */
function seesFullBankAccount(entity: string, viewer: Pick<SessionUser, "role">): boolean {
  if (viewer.role === "ADMIN") return true;
  if (resolveAuditEntity(entity)?.modules.includes("settings")) return false;
  return can(viewer.role, "parties", "write");
}

/**
 * Details as this viewer may see them: bank account numbers are masked ("••••1234") for viewers
 * who may not see them in full (seesFullBankAccount); a truncated preview or a legacy text that
 * mentions one is hidden.
 */
export function maskAuditDetails(entity: string, details: unknown, viewer: Pick<SessionUser, "role">): unknown {
  if (seesFullBankAccount(entity, viewer)) return details;
  if (isTruncatedAuditDetails(details)) {
    return /bankAccountNo/i.test(details.preview) ? { ...details, preview: "(hidden: the text includes bank account details)" } : details;
  }
  if (typeof details === "string") return /bankAccountNo/i.test(details) ? "(hidden)" : details;
  return maskDeep(details);
}

function recordOf(entity: string, entityId: number | null): AuditRowView["record"] {
  if (!entityId) return null;
  const resolved = resolveAuditEntity(entity);
  const target = resolved?.target ?? entity;
  return {
    entity: target,
    id: entityId,
    href: entityHref(target, entityId),
    // only entities with a history mapping get a history page (others would be a 404)
    historyHref: resolved ? `/settings/audit/${encodeURIComponent(target)}/${entityId}` : null,
  };
}

async function buildViews(rows: RawRow[], viewer: SessionUser, db: DbClient): Promise<AuditRowView[]> {
  const emails = [...new Set(rows.filter((r) => !r.user && r.userEmail).map((r) => r.userEmail as string))];
  const byEmail = new Map(
    emails.length
      ? (await db.user.findMany({ where: { email: { in: emails } }, select: { id: true, name: true, email: true } })).map((u) => [u.email, u] as const)
      : [],
  );
  const showIp = can(viewer.role, "audit-log", "read");
  return rows.map((r) => {
    const parsed = maskAuditDetails(r.entity, parseAuditDetails(r.details), viewer);
    const u = r.user ?? (r.userEmail ? byEmail.get(r.userEmail) ?? null : null);
    return {
      id: r.id,
      at: r.createdAt.toISOString(),
      action: r.action,
      entity: r.entity,
      entityLabel: entityLabel(r.entity),
      entityId: r.entityId,
      user: { id: u?.id ?? r.userId ?? null, name: u?.name ?? null, email: r.userEmail ?? u?.email ?? null },
      ip: showIp ? r.ip ?? null : null,
      details: parsed,
      diff: diffOfDetails(parsed),
      truncated: isTruncatedAuditDetails(parsed),
      record: recordOf(r.entity, r.entityId),
    };
  });
}

/** Diff fields whose values are ids of other records, resolved to names for display. */
const REF_KIND: Readonly<Record<string, "user" | "party" | "category" | "uom" | "warehouse" | "item" | "department">> = {
  salespersonId: "user", managerId: "user", inChargeId: "user", assignedOperatorId: "user", projectEngineerId: "user",
  preferredVendorId: "party", partyId: "party", categoryId: "category", uomId: "uom", warehouseId: "warehouse",
  itemId: "item", departmentId: "department",
};

const isRefId = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x) && x > 0;

/**
 * Every id-valued REF_KIND field in a row's diff and anywhere in its details (create payloads and their
 * nested lines, e.g. a dispatch's lines[].itemId / warehouseId), as `visit(field, id)`.
 */
function visitRefIds(value: unknown, visit: (field: string, id: number) => void, depth = 0): void {
  if (depth > 8 || !value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const x of value) visitRefIds(x, visit, depth + 1);
    return;
  }
  for (const [key, x] of Object.entries(value as Record<string, unknown>)) {
    if (REF_KIND[key]) {
      if (isRefId(x)) visit(key, x);
      else if (x && typeof x === "object" && !Array.isArray(x)) {
        const change = x as { from?: unknown; to?: unknown };
        for (const y of [change.from, change.to]) if (isRefId(y)) visit(key, y);
      }
    }
    if (x && typeof x === "object") visitRefIds(x, visit, depth + 1);
  }
}

/** `{ field: { id: label } }` for the id-valued fields of these rows' diffs and details, nested lines included. */
export async function resolveAuditRefs(views: AuditRowView[], db: DbClient = prisma): Promise<AuditRefs> {
  const want: Record<string, Set<number>> = {};
  const seen: [string, number][] = [];
  const collect = (field: string, id: number) => {
    (want[REF_KIND[field]] ??= new Set()).add(id);
    seen.push([field, id]);
  };
  for (const v of views) {
    visitRefIds(v.diff, collect);
    visitRefIds(v.details, collect);
  }
  const ids = (k: string) => [...(want[k] ?? [])];
  const labels: Record<string, Map<number, string>> = {};
  const load = async <T extends { id: number }>(kind: string, rows: Promise<T[]>, label: (r: T) => string) => {
    if (!want[kind]?.size) return;
    labels[kind] = new Map((await rows).map((r) => [r.id, label(r)]));
  };
  await Promise.all([
    load("user", db.user.findMany({ where: { id: { in: ids("user") } }, select: { id: true, name: true } }), (r) => r.name),
    load("party", db.party.findMany({ where: { id: { in: ids("party") } }, select: { id: true, code: true, name: true } }), (r) => `${r.name} (${r.code})`),
    load("category", db.itemCategory.findMany({ where: { id: { in: ids("category") } }, select: { id: true, name: true } }), (r) => r.name),
    load("uom", db.uom.findMany({ where: { id: { in: ids("uom") } }, select: { id: true, code: true } }), (r) => r.code),
    load("warehouse", db.warehouse.findMany({ where: { id: { in: ids("warehouse") } }, select: { id: true, code: true, name: true } }), (r) => `${r.name} (${r.code})`),
    load("item", db.item.findMany({ where: { id: { in: ids("item") } }, select: { id: true, code: true, name: true } }), (r) => `${r.code} ${r.name}`),
    load("department", db.department.findMany({ where: { id: { in: ids("department") } }, select: { id: true, name: true } }), (r) => r.name),
  ]);
  const refs: AuditRefs = {};
  for (const [field, id] of seen) {
    const label = labels[REF_KIND[field]]?.get(id);
    if (label) (refs[field] ??= {})[String(id)] = label;
  }
  return refs;
}

/* ───────── list (GET /audit-log) ───────── */

export type AuditPage = {
  rows: AuditRowView[];
  refs: AuditRefs;
  page: number;
  pageSize: number;
  total: number;
  pages: number;
};

const INCLUDE_USER = { user: { select: { id: true, name: true, email: true } } } as const;
const NEWEST_FIRST: Prisma.AuditLogOrderByWithRelationInput[] = [{ createdAt: "desc" }, { id: "desc" }];

function assertAuditReader(viewer: SessionUser): void {
  if (!can(viewer.role, "audit-log", "read")) throw new HttpError(`Your role (${viewer.role}) cannot view the audit log`, 403);
}

export async function listAuditLog(filters: AuditFilters, viewer: SessionUser, db: DbClient = prisma): Promise<AuditPage> {
  assertAuditReader(viewer);
  const where = await auditWhere(filters, db);
  const page = filters.page ?? 1;
  const [total, raw] = await Promise.all([
    db.auditLog.count({ where }),
    db.auditLog.findMany({ where, orderBy: NEWEST_FIRST, skip: (page - 1) * AUDIT_PAGE_SIZE, take: AUDIT_PAGE_SIZE, include: INCLUDE_USER }),
  ]);
  const rows = await buildViews(raw, viewer, db);
  return { rows, refs: await resolveAuditRefs(rows, db), page, pageSize: AUDIT_PAGE_SIZE, total, pages: Math.max(1, Math.ceil(total / AUDIT_PAGE_SIZE)) };
}

/**
 * "CREATE r1 · 2 parameters" → "CREATE", "STATUS:APPROVED" → "STATUS", "UPDATE+STAGE:WON" → "UPDATE";
 * "STATUS_DONE" stays "STATUS_DONE". An action whose leading word is not followed by a verb
 * separator (VERB_SEPARATORS) is its own verb, so filtering by it is an exact match.
 */
export function actionVerb(action: string): string {
  return VERB_RE.exec(action)?.[1]?.toUpperCase() ?? action;
}

/** Distinct entities, action verbs and all users, for the viewer's filter menus. */
export async function auditFilterOptions(db: DbClient = prisma) {
  const [entities, actions, users] = await Promise.all([
    db.auditLog.groupBy({ by: ["entity"], _count: { _all: true }, orderBy: { entity: "asc" }, take: 500 }),
    db.auditLog.groupBy({ by: ["action"], _count: { _all: true }, orderBy: { action: "asc" }, take: 5000 }),
    db.user.findMany({ orderBy: [{ isActive: "desc" }, { name: "asc" }], select: { id: true, name: true, email: true, role: true, isActive: true } }),
  ]);
  // Free-text actions ("CREATE from QC-26-00004") are grouped under their leading verb.
  const verbs = new Map<string, number>();
  for (const a of actions) {
    const verb = actionVerb(a.action);
    verbs.set(verb, (verbs.get(verb) ?? 0) + a._count._all);
  }
  return {
    entities: entities.map((e) => ({ value: e.entity, label: entityLabel(e.entity), count: e._count._all })),
    actions: [...verbs].sort(([a], [b]) => a.localeCompare(b)).map(([value, count]) => ({ value, count })),
    users: users.map((u) => ({ value: String(u.id), label: `${u.name} (${u.email})${u.isActive ? "" : " · inactive"}` })),
  };
}

/* ───────── CSV export (GET /audit-log?format=csv) ───────── */

function cellText(v: unknown, field: string, refs: AuditRefs): string {
  if (v === null || v === undefined || v === "") return "(blank)";
  if (typeof v === "number" && refs[field]?.[String(v)]) return `${refs[field][String(v)]} [#${v}]`;
  if (typeof v === "boolean") return v ? "Yes" : "No";
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

/** One-line text of a row's details (diff as "field: from → to; …"). */
export function auditChangesText(view: Pick<AuditRowView, "details" | "diff" | "truncated">, refs: AuditRefs = {}): string {
  if (view.diff) {
    return Object.entries(view.diff).map(([k, c]) => `${k}: ${cellText(c.from, k, refs)} → ${cellText(c.to, k, refs)}`).join("; ");
  }
  const d = view.details;
  if (d === null || d === undefined) return "";
  if (isTruncatedAuditDetails(d)) return `[truncated, ${d.length} characters] ${d.preview.slice(0, 1000)}`;
  const text = typeof d === "string" ? d : JSON.stringify(d);
  return text.length > 2000 ? `${text.slice(0, 2000)}…` : text;
}

/** "2026-12-24 18:05:09" in IST. */
export function istStamp(iso: string | Date): string {
  const d = typeof iso === "string" ? new Date(iso) : iso;
  return d.toLocaleString("sv-SE", { timeZone: APP_TIME_ZONE });
}

export async function auditLogCsv(filters: AuditFilters, viewer: SessionUser, db: DbClient = prisma): Promise<{ csv: string; rows: number; capped: boolean }> {
  assertAuditReader(viewer);
  const where = await auditWhere(filters, db);
  const raw = await db.auditLog.findMany({ where, orderBy: NEWEST_FIRST, take: AUDIT_CSV_MAX + 1, include: INCLUDE_USER });
  const capped = raw.length > AUDIT_CSV_MAX;
  const views = await buildViews(raw.slice(0, AUDIT_CSV_MAX), viewer, db);
  const refs = await resolveAuditRefs(views, db);
  const csv = buildCsv(
    ["Time (IST)", "User", "Email", "Action", "Entity", "Record id", "Changes / details", "IP"],
    views.map((v) => [istStamp(v.at), v.user.name ?? "", v.user.email ?? "", v.action, v.entityLabel, v.entityId ?? "", auditChangesText(v, refs), v.ip ?? ""]),
  );
  await audit(viewer.email, "EXPORT", "AuditLog", undefined, db, {
    userId: viewer.id,
    details: { filters: Object.fromEntries(Object.entries(filters).filter(([k, v]) => k !== "page" && v !== undefined)), rows: views.length, capped },
  });
  return { csv, rows: views.length, capped };
}

export async function auditLogCsvResponse(filters: AuditFilters, viewer: SessionUser): Promise<Response> {
  const { csv } = await auditLogCsv(filters, viewer);
  // The UTF-8 byte-order mark makes Excel read "→", "•" and "₹" correctly (as the other CSV exports do).
  return new Response(`\uFEFF${csv}`, {
    status: 200,
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="audit-log-${todayISO()}.csv"`,
      "cache-control": "no-store",
    },
  });
}

/* ───────── per-record history (GET /audit-log/:entity/:id) ───────── */

export type EntityHistory = AuditPage & {
  entity: string;
  entityLabel: string;
  entityId: number;
  href: string | null;
  /** The viewer may open /settings/audit (audit-log read). */
  canOpenLog: boolean;
};

/** The jobcard columns jobcardAccessError() reads. */
const JOBCARD_ACCESS = { id: true, assignedOperatorId: true, projectEngineerId: true } as const;

async function responseError(res: Response): Promise<HttpError> {
  const body = (await res.json().catch(() => ({}))) as { error?: unknown };
  return new HttpError(typeof body.error === "string" ? body.error : "You cannot view this record", res.status);
}

/** Row-level access to the record behind a history, for the documents that are row-scoped. */
async function assertRecordAccess(target: string, id: number, viewer: SessionUser, db: DbClient): Promise<void> {
  const scoped = isJobcardScopedRole(viewer.role);
  switch (target) {
    case "Jobcard": {
      if (!scoped) return;
      const jc = await db.jobcard.findUnique({ where: { id }, select: { id: true, assignedOperatorId: true, projectEngineerId: true } });
      if (!jc) throw new HttpError("Jobcard not found", 404);
      const denied = await jobcardAccessError(viewer, jc, db);
      if (denied) throw await responseError(denied);
      return;
    }
    case "JobcardOperation": {
      if (!scoped) return;
      const op = await db.jobcardOperation.findUnique({
        where: { id },
        select: { jobcard: { select: { id: true, assignedOperatorId: true, projectEngineerId: true } } },
      });
      if (!op) throw new HttpError("Operation not found", 404);
      const denied = await jobcardAccessError(viewer, op.jobcard, db);
      if (denied) throw await responseError(denied);
      return;
    }
    case "ProductionBatch": {
      if (!scoped) return;
      const batch = await db.productionBatch.findUnique({
        where: { id },
        select: { jobcardId: true, jobcard: { select: { id: true, assignedOperatorId: true, projectEngineerId: true } } },
      });
      if (!batch) throw new HttpError("Production batch not found", 404);
      const denied = await productionBatchAccessError(viewer, batch, db);
      if (denied) throw await responseError(denied);
      return;
    }
    case "QualityCheck": {
      const scope = await qualityWhereForUser(viewer, db);
      if (!Object.keys(scope).length) return;
      if (!(await db.qualityCheck.count({ where: { AND: [{ id }, scope] } }))) throw new HttpError("This quality check is not linked to work assigned to you", 403);
      return;
    }
    // As on /quality-templates/ncr/:id, an NCR outside the viewer's scope is not found.
    case "QualityNcr": {
      const scope = await ncrWhereForUser(viewer, db);
      if (!Object.keys(scope).length) return;
      if (!(await db.qualityNcr.count({ where: { AND: [{ id }, scope] } }))) throw new HttpError("NCR not found", 404);
      return;
    }
    case "IssueSlip": {
      const scope = await issueSlipWhereForUser(viewer, db);
      if (!Object.keys(scope).length) return;
      if (!(await db.issueSlip.count({ where: { AND: [{ id }, scope] } }))) throw new HttpError("This issue slip is not linked to work assigned to you", 403);
      return;
    }
    case "JobworkTransaction": {
      const scope = await jobworkTransactionWhereForUser(viewer, db);
      if (!Object.keys(scope).length) return;
      if (!(await db.jobworkTransaction.count({ where: { AND: [{ id }, scope] } }))) throw new HttpError("This jobwork transaction is not linked to work assigned to you", 403);
      return;
    }
    case "PurchaseRequisition": {
      const scope = requisitionScope(viewer);
      if (!Object.keys(scope).length) return;
      if (!(await db.purchaseRequisition.count({ where: { AND: [{ id }, scope] } }))) throw new HttpError("You can only see your own (or your department's) requisitions", 403);
      return;
    }
    // A3 scopes a material requirement or a reservation that belongs to a work order by that
    // jobcard (materialRequirements.ts readAccessError, reservations.ts getReservationData);
    // unlinked ones are open to every reader of the module.
    case "MaterialRequirement": {
      if (!scoped) return;
      const mr = await db.materialRequirement.findUnique({ where: { id }, select: { jobcard: { select: JOBCARD_ACCESS } } });
      if (!mr) throw new HttpError("Material requirement not found", 404);
      if (!mr.jobcard) return;
      const denied = await jobcardAccessError(viewer, mr.jobcard, db);
      if (denied) throw await responseError(denied);
      return;
    }
    case "StockReservation": {
      if (!scoped) return;
      const res = await db.stockReservation.findUnique({ where: { id }, select: { refType: true, refId: true } });
      if (!res) throw new HttpError("Stock reservation not found", 404);
      const jobcardId = res.refType === "JOBCARD"
        ? res.refId
        : res.refType === "MATERIAL_REQUIREMENT"
          ? (await db.materialRequirement.findUnique({ where: { id: res.refId }, select: { jobcardId: true } }))?.jobcardId ?? null
          : null;
      const jc = jobcardId ? await db.jobcard.findUnique({ where: { id: jobcardId }, select: JOBCARD_ACCESS }) : null;
      if (!jc) return;
      const denied = await jobcardAccessError(viewer, jc, db);
      if (denied) throw await responseError(denied);
      return;
    }
    default:
      return;
  }
}

/** The OR branches of one record's history (its own rows plus the legacy composites that point at it). */
async function historyWhere(resolved: ResolvedAuditEntity, id: number, db: DbClient): Promise<Prisma.AuditLogWhereInput> {
  if (resolved.entity !== resolved.target) return { entity: resolved.entity, entityId: id };
  const e = resolved.entity;
  const or: Prisma.AuditLogWhereInput[] = [{ entity: e, entityId: id }, { entity: { endsWith: `->${e}` }, entityId: id }];
  const refType = REF_TYPE_OF[e];
  if (refType) or.push({ entity: `Attachment:${refType}`, entityId: id });
  if (e === "Quotation") {
    const orders = await db.salesOrder.findMany({ where: { quotationId: id }, select: { id: true } });
    if (orders.length) or.push({ entity: "Quotation->SalesOrder", entityId: { in: orders.map((o) => o.id) } });
  }
  return { OR: or };
}

function decodeSegment(s: string): string {
  if (!s.includes("%")) return s;
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/**
 * One record's history, newest first (50 per page). 404 for an unknown entity; 403 without read
 * access to the record's module or, for row-scoped documents, to the record itself.
 */
export async function entityHistory(
  entityRaw: string,
  idRaw: string | number,
  viewer: SessionUser,
  opts: { page?: number } = {},
  db: DbClient = prisma,
): Promise<EntityHistory> {
  const entity = decodeSegment(String(entityRaw ?? "").trim());
  const resolved = resolveAuditEntity(entity);
  if (!resolved) throw new HttpError(`Unknown audit entity: ${entity.slice(0, 60)}`, 404);
  const id = Number(idRaw);
  if (!Number.isSafeInteger(id) || id <= 0) throw new HttpError("Invalid record id", 400);
  for (const mod of resolved.modules) {
    if (!can(viewer.role, mod, "read")) {
      throw new HttpError(`Your role (${viewer.role}) cannot view the history of ${entityLabel(resolved.target).toLowerCase()} records`, 403);
    }
  }
  await assertRecordAccess(resolved.target, id, viewer, db);
  const where = await historyWhere(resolved, id, db);
  const page = opts.page && Number.isSafeInteger(opts.page) && opts.page > 0 ? opts.page : 1;
  const [total, raw] = await Promise.all([
    db.auditLog.count({ where }),
    db.auditLog.findMany({ where, orderBy: NEWEST_FIRST, skip: (page - 1) * AUDIT_PAGE_SIZE, take: AUDIT_PAGE_SIZE, include: INCLUDE_USER }),
  ]);
  const rows = await buildViews(raw, viewer, db);
  return {
    entity: resolved.entity,
    entityLabel: entityLabel(resolved.target),
    entityId: id,
    href: entityHref(resolved.target, id),
    canOpenLog: can(viewer.role, "audit-log", "read"),
    rows,
    refs: await resolveAuditRefs(rows, db),
    page,
    pageSize: AUDIT_PAGE_SIZE,
    total,
    pages: Math.max(1, Math.ceil(total / AUDIT_PAGE_SIZE)),
  };
}

/** `page` query value → a page number (1 when absent or invalid). */
export function pageParam(v: string | null | undefined): number {
  const n = Number(v);
  return Number.isSafeInteger(n) && n > 0 && n <= 1000000 ? n : 1;
}
