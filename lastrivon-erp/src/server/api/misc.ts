import type { NextRequest } from "next/server";
import type { CmKind, NoteKind } from "@prisma/client";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { isManager } from "@/lib/auth";
import { can } from "@/lib/permissions";
import { HttpError, audit, bad, dateOf, isRecord, num, ok, optionalStr, posInt } from "@/lib/api";
import { nextNumber } from "@/lib/numbering";
import { ACC, postJournal, type JLine } from "@/lib/journal";
import { postMovement } from "@/lib/stock";
import { notifyRoles, notifyUsers } from "@/lib/notify";
import { hsnApproverIds, isJobcardScopedRole, jobcardAccessError, jobcardWhereForUser } from "@/lib/scoping";
import { cmKindSchema, expenseCategorySchema, noteRefTypeSchema, paymentModeSchema } from "@/lib/validation";
import { createNoteRecord, r2, r3, requireWarehouse } from "./helpers";
import { requisitionScope } from "./requisitions";
import { ncrWhereForUser } from "./qualityTemplates";
import { businessDay, fmtDate, fmtMoney } from "@/lib/format";
import { jobworkPendingQty } from "@/lib/jobworkQuantities";
import { materialIdentityMatches, normalizeMaterialDescription, normalizeMaterialUom } from "@/lib/materialIdentity";
import { z } from "zod";
import { PROJECT_STATUS_LABEL, isProjectOpen } from "@/lib/pm";
import { createIssueSlipGated } from "./issueSlipFlow";

/** Optional project the expense is booked to (PM "other" cost): blank / null = none, else a positive id. */
const expenseProjectIdSchema = z.union([z.number(), z.string().trim(), z.null()]).optional()
  .refine((v) => v === undefined || v === null || v === "" || posInt(v) !== null, { message: "Invalid project" })
  .transform((v) => (v === undefined || v === null || v === "" ? null : posInt(v)));

const EXPENSE_ACCOUNT: Record<string, string> = {
  Material: "5100",
  Travel: "5500",
  Salary: "5200",
  Utility: "5400",
  Office: "5600",
  Tax: "5900",
  Other: "5700",
};

export async function createExpense(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const description = optionalStr(body.description);
  if (!description) return bad("Description is required");
  const amount = r2(num(body.amount));
  if (amount <= 0) return bad("Amount must be greater than 0");
  const taxAmount = r2(num(body.taxAmount));
  if (taxAmount < 0) return bad("Tax amount cannot be negative");

  const catParsed = expenseCategorySchema.safeParse(body.category ?? "Other");
  const category = catParsed.success ? catParsed.data : "Other";
  // Accept both `paymentMode` (EntityForm field) and legacy `mode`
  const modeParsed = paymentModeSchema.safeParse(body.paymentMode ?? body.mode ?? "CASH");
  if (!modeParsed.success) return bad("Invalid payment mode");
  const mode = modeParsed.data;
  const date = dateOf(body.date);
  const expCode = EXPENSE_ACCOUNT[category] ?? "5700";
  const liquidityCode = mode === "CASH" ? ACC.Cash : ACC.Bank;
  const projectParsed = expenseProjectIdSchema.safeParse(body.projectId);
  if (!projectParsed.success) return bad("Invalid project", 422);
  const projectId = projectParsed.data;
  if (projectId && !can(user.role, "pm", "read")) return bad("Your role can't see projects, so it can't book an expense to one", 403);

  const expense = await prisma.$transaction(async (tx) => {
    // Booked to a project at entry (instead of POST /pm-projects/:id/link-expenses later): only an open project takes costs.
    const project = projectId ? await tx.project.findUnique({ where: { id: projectId }, select: { id: true, code: true, status: true } }) : null;
    if (projectId && !project) throw new HttpError("Project not found", 422);
    if (project && !isProjectOpen(project.status)) {
      throw new HttpError(`Project ${project.code} is ${PROJECT_STATUS_LABEL[project.status].toLowerCase()} — only open projects take costs`, 422);
    }
    const number = await nextNumber("EXP", tx);
    const created = await tx.expense.create({
      data: {
        number,
        date,
        category,
        description,
        amount,
        taxAmount,
        paymentMode: mode,
        partyId: posInt(body.partyId),
        projectId: project?.id ?? null,
        reference: optionalStr(body.reference),
        notes: optionalStr(body.notes),
        createdById: user.id,
      },
    });
    const lines: JLine[] = [
      { accountCode: expCode, debit: amount, notes: `${category} expense ${number}` },
      ...(taxAmount > 0 ? [{ accountCode: ACC.InputGST, debit: taxAmount, notes: `Input GST ${number}` }] : []),
      { accountCode: liquidityCode, credit: r2(amount + taxAmount), notes: `${mode} ${number}` },
    ];
    await postJournal(date, `Expense ${number} — ${description}`, lines, tx);
    await audit(user.email, "CREATE", "Expense", created.id, tx, {
      userId: user.id,
      details: { number, category, amount, taxAmount, ...(project ? { projectId: project.id, project: project.code } : {}) },
    });
    return created;
  });
  return ok({ id: expense.id }, 201);
}

type SearchResult = {
  id: number;
  title: string;
  /** Secondary line (party · date · status …). `subtitle` carries the same text. */
  sub?: string;
  subtitle?: string;
  href: string;
  /** Master code or document number when the title is a name. */
  code?: string;
  /** Machine-readable record type, e.g. "party", "invoice". */
  type: string;
};
type SearchGroup = { label: string; type: string; results: SearchResult[] };
type RankedResult = SearchResult & { rank: number };

const SEARCH_TAKE = 6;
const SEARCH_MAX_TOKENS = 5;

/** Words of the query; every word must match one of a record's searchable fields. */
function searchTokens(q: string): string[] {
  return q.split(/\s+/).map((t) => t.trim()).filter(Boolean).slice(0, SEARCH_MAX_TOKENS);
}

function everyToken<W>(tokens: string[], anyField: (token: string) => W[]): { AND: { OR: W[] }[] } {
  return { AND: tokens.map((t) => ({ OR: anyField(t) })) };
}

/** Lower is better: exact code/number/name, then prefix, then word start, then anywhere. */
function relevance(q: string, keys: (string | null | undefined)[]): number {
  const needle = q.trim().toLowerCase();
  let best = 9;
  keys.forEach((key, i) => {
    if (!key) return;
    const v = key.toLowerCase();
    const primary = i === 0 ? 0 : 1;
    if (v === needle) best = Math.min(best, primary);
    else if (v.startsWith(needle)) best = Math.min(best, 2 + primary);
    else if (v.split(/[^a-z0-9]+/).some((w) => w.startsWith(needle))) best = Math.min(best, 4 + primary);
    else if (v.includes(needle)) best = Math.min(best, 6 + primary);
  });
  return best;
}

function joinSub(...parts: (string | null | undefined | false)[]): string | undefined {
  const text = parts.filter((p): p is string => Boolean(p && String(p).trim())).join(" · ");
  return text || undefined;
}

/** "PARTIALLY_PAID" → "Partially paid". */
function statusText(s: string | null | undefined): string | undefined {
  if (!s) return undefined;
  const t = s.replace(/_/g, " ").toLowerCase();
  return t.charAt(0).toUpperCase() + t.slice(1);
}

function result(q: string, r: Omit<SearchResult, "subtitle">, rankKeys: (string | null | undefined)[]): RankedResult {
  return { ...r, subtitle: r.sub, rank: relevance(q, rankKeys) };
}

/**
 * Round-2 modules (RFQs, proformas, e-way bills, service, projects, lots, advances, MRP), read
 * through the Prisma DMMF: a model or field that is renamed or not generated yet is skipped
 * instead of breaking the build or the search. Each runs only when the role can read its
 * module; results open the module's list filtered by `?q=` (DataTable reads it).
 */
type OptionalRelation = "party" | "item";
type OptionalSearch = {
  label: string; type: string; module: string; list: string;
  models: string[];
  /** String fields searched (missing ones are skipped). */
  fields: string[];
  /** The first existing String field is the result title. */
  titleFields: string[];
  /** String or enum fields shown on the second line (strings first, enums such as status last). */
  subFields: string[];
  /** A DateTime field shown on the second line. */
  dateField?: string;
  /** To-one relations searched by code / name and shown on the second line. */
  relations?: OptionalRelation[];
};

const RELATION_MODEL: Record<OptionalRelation, string> = { party: "Party", item: "Item" };

const OPTIONAL_SEARCH: OptionalSearch[] = [
  { label: "RFQ", type: "rfq", module: "rfqs", list: "/rfqs", models: ["Rfq", "RFQ", "RequestForQuotation"],
    fields: ["number"], titleFields: ["number"], subFields: ["status"], dateField: "date" },
  { label: "Proforma invoice", type: "proforma-invoice", module: "proforma-invoices", list: "/proforma-invoices", models: ["ProformaInvoice", "Proforma"],
    fields: ["number", "customerRef"], titleFields: ["number"], subFields: ["status"], dateField: "date", relations: ["party"] },
  { label: "E-way bill", type: "eway-bill", module: "eway-bills", list: "/eway-bills", models: ["EwayBill"],
    fields: ["number", "ewbNo", "docNo", "vehicleNo", "toName"], titleFields: ["number"], subFields: ["ewbNo", "docNo", "toName", "status"], dateField: "docDate" },
  { label: "Service call", type: "service-call", module: "service-calls", list: "/service-calls", models: ["ServiceCall", "ServiceTicket"],
    fields: ["number", "serialNo", "contactName", "contactPhone", "issue"], titleFields: ["number"], subFields: ["issue", "status"], dateField: "openedAt", relations: ["party"] },
  { label: "Service contract", type: "service-contract", module: "service-calls", list: "/service-calls/contracts", models: ["ServiceContract"],
    fields: ["number", "serialNo"], titleFields: ["number"], subFields: ["serialNo", "status"], relations: ["party"] },
  { label: "Project", type: "project", module: "pm", list: "/pm/projects", models: ["Project", "PmProject"],
    fields: ["code", "name", "location"], titleFields: ["code", "name"], subFields: ["name", "status"], relations: ["party"] },
  { label: "Lot", type: "lot", module: "lots", list: "/lots", models: ["InventoryLot", "Lot", "StockLot", "ItemLot"],
    fields: ["lotNo", "supplierLotNo", "sourceNo"], titleFields: ["lotNo"], subFields: ["supplierLotNo", "status"], relations: ["item"] },
  { label: "Serial", type: "serial", module: "lots", list: "/lots/trace", models: ["SerialNumber", "Serial"],
    fields: ["serialNo"], titleFields: ["serialNo"], subFields: ["status"], relations: ["item"] },
  { label: "Party advance", type: "advance", module: "advances", list: "/advances", models: ["PartyAdvance"],
    fields: ["number", "reference"], titleFields: ["number"], subFields: ["status"], dateField: "date", relations: ["party"] },
  { label: "MRP run", type: "mrp-run", module: "mrp", list: "/mrp", models: ["MrpRun"],
    fields: ["number"], titleFields: ["number"], subFields: ["status"], dateField: "runDate" },
];

type DynamicDelegate = { findMany(args: unknown): Promise<Record<string, unknown>[]> };
type CodeName = { code?: string | null; name?: string | null } | null | undefined;

function clip(s: string | null | undefined, max = 60): string | undefined {
  if (!s) return undefined;
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

async function searchOptionalModel(spec: OptionalSearch, tokens: string[], q: string): Promise<RankedResult[]> {
  const models = Prisma.dmmf?.datamodel?.models ?? [];
  const model = spec.models.map((n) => models.find((m) => m.name === n)).find(Boolean);
  if (!model) return [];
  const byName = new Map(model.fields.map((f) => [f.name, f]));
  const isString = (n: string) => byName.get(n)?.kind === "scalar" && byName.get(n)?.type === "String";
  const isEnum = (n: string) => byName.get(n)?.kind === "enum";
  const hasIntId = byName.get("id")?.type === "Int";
  const fields = spec.fields.filter(isString);
  const titleField = spec.titleFields.find(isString);
  if (!hasIntId || !fields.length || !titleField) return [];
  const subStrings = spec.subFields.filter((f) => f !== titleField && isString(f));
  const subEnums = spec.subFields.filter(isEnum);
  const dateField = spec.dateField && byName.get(spec.dateField)?.type === "DateTime" ? spec.dateField : undefined;
  const relations = (spec.relations ?? []).filter((r) => {
    const f = byName.get(r);
    return f?.kind === "object" && f.type === RELATION_MODEL[r] && !f.isList;
  });
  const delegate = (prisma as unknown as Record<string, DynamicDelegate | undefined>)[model.name.charAt(0).toLowerCase() + model.name.slice(1)];
  if (!delegate || typeof delegate.findMany !== "function") return [];

  const select: Record<string, unknown> = { id: true, [titleField]: true };
  for (const f of [...subStrings, ...subEnums]) select[f] = true;
  if (dateField) select[dateField] = true;
  for (const r of relations) select[r] = { select: { code: true, name: true } };
  // A failing query (e.g. a table not migrated yet) is logged and skipped by searchAll.
  const rows = await delegate.findMany({
    where: everyToken(tokens, (t) => [
      ...fields.map((f) => ({ [f]: { contains: t } })),
      ...relations.map((r) => ({ [r]: { is: { OR: [{ code: { contains: t } }, { name: { contains: t } }] } } })),
    ]),
    select,
    orderBy: { id: "desc" },
    take: SEARCH_TAKE,
  });
  return rows.map((r) => {
    const title = String(r[titleField] ?? "");
    const strings = subStrings.map((f) => clip(r[f] as string | null));
    const related = relations.map((rel) => {
      const v = r[rel] as CodeName;
      return rel === "item" ? joinSub(v?.code, v?.name) : v?.name ?? undefined;
    });
    const date = dateField && r[dateField] ? fmtDate(r[dateField] as Date) : undefined;
    return result(q, {
      id: Number(r.id), type: spec.type, title,
      sub: joinSub(...strings, ...related, date, ...subEnums.map((f) => statusText(r[f] as string | null))),
      href: `${spec.list}?q=${encodeURIComponent(title)}`,
    }, [title, ...strings, ...relations.flatMap((rel) => [(r[rel] as CodeName)?.code, (r[rel] as CodeName)?.name])]);
  }).filter((r) => r.title);
}

/**
 * Global search: every group is gated by the module's read permission (and row scope where the
 * module has one — jobcards, requisitions). Words are ANDed; each may match any listed field.
 */
export async function searchAll(req: NextRequest, user: SessionUser): Promise<Response> {
  const q = (req.nextUrl.searchParams.get("q") ?? "").trim().slice(0, 100);
  if (q.length < 2) return ok({ groups: [] });
  const tokens = searchTokens(q);
  const role = user.role;
  const TAKE = SEARCH_TAKE;
  const day = (d: Date | null | undefined) => (d ? fmtDate(d) : undefined);
  const money = (n: unknown) => (n == null ? undefined : fmtMoney(Number(n)));
  const party = { select: { name: true } } as const;
  const partyMatch = (t: string) => ({ party: { is: { OR: [{ name: { contains: t } }, { code: { contains: t } }] } } });

  type Job = { label: string; type: string; run: () => Promise<RankedResult[]> };
  const jobs: Job[] = [];
  const add = (label: string, type: string, module: string, run: () => Promise<RankedResult[]>) => {
    if (can(role, module, "read")) jobs.push({ label, type, run });
  };

  add("Party", "party", "parties", async () => {
    const rows = await prisma.party.findMany({
      where: everyToken<Prisma.PartyWhereInput>(tokens, (t) => [
        { code: { contains: t } }, { name: { contains: t } }, { nickName: { contains: t } }, { legalName: { contains: t } },
        { gstin: { contains: t } }, { city: { contains: t } }, { mobile: { contains: t } }, { phone: { contains: t } },
        { email: { contains: t } }, { contactPerson: { contains: t } },
      ]),
      select: { id: true, code: true, name: true, city: true, type: true, gstin: true },
      orderBy: { name: "asc" }, take: TAKE,
    });
    return rows.map((r) => result(q, {
      id: r.id, type: "party", title: r.name, code: r.code, href: `/parties/${r.id}`,
      sub: joinSub(r.code, statusText(r.type), r.city, r.gstin),
    }, [r.code, r.name, r.gstin]));
  });

  add("Item", "item", "items", async () => {
    const rows = await prisma.item.findMany({
      where: everyToken<Prisma.ItemWhereInput>(tokens, (t) => [
        { code: { contains: t } }, { name: { contains: t } }, { hsnCode: { contains: t } }, { metal: { contains: t } },
        { partNo: { contains: t } }, { drawingNo: { contains: t } }, { brand: { contains: t } }, { barcode: { contains: t } },
      ]),
      select: { id: true, code: true, name: true, hsnCode: true, partNo: true },
      orderBy: { code: "asc" }, take: TAKE,
    });
    return rows.map((r) => result(q, {
      id: r.id, type: "item", title: r.name, code: r.code, href: `/items/${r.id}`,
      sub: joinSub(r.code, r.partNo && `Part ${r.partNo}`, r.hsnCode && `HSN ${r.hsnCode}`),
    }, [r.code, r.name, r.partNo, r.hsnCode]));
  });

  add("Invoice", "invoice", "invoices", async () => {
    const rows = await prisma.salesInvoice.findMany({
      where: everyToken<Prisma.SalesInvoiceWhereInput>(tokens, (t) => [{ number: { contains: t } }, partyMatch(t)]),
      select: { id: true, number: true, date: true, status: true, total: true, party },
      orderBy: { id: "desc" }, take: TAKE,
    });
    return rows.map((r) => result(q, {
      id: r.id, type: "invoice", title: r.number, href: `/invoices/${r.id}`,
      sub: joinSub(r.party?.name, day(r.date), money(r.total), statusText(r.status)),
    }, [r.number, r.party?.name]));
  });

  add("Sales order", "sales-order", "sales-orders", async () => {
    const rows = await prisma.salesOrder.findMany({
      where: everyToken<Prisma.SalesOrderWhereInput>(tokens, (t) => [{ number: { contains: t } }, partyMatch(t)]),
      select: { id: true, number: true, date: true, status: true, total: true, party },
      orderBy: { id: "desc" }, take: TAKE,
    });
    return rows.map((r) => result(q, {
      id: r.id, type: "sales-order", title: r.number, href: `/sales-orders/${r.id}`,
      sub: joinSub(r.party?.name, day(r.date), money(r.total), statusText(r.status)),
    }, [r.number, r.party?.name]));
  });

  add("Quotation", "quotation", "quotations", async () => {
    const rows = await prisma.quotation.findMany({
      where: everyToken<Prisma.QuotationWhereInput>(tokens, (t) => [{ number: { contains: t } }, partyMatch(t)]),
      select: { id: true, number: true, date: true, status: true, total: true, party },
      orderBy: { id: "desc" }, take: TAKE,
    });
    return rows.map((r) => result(q, {
      id: r.id, type: "quotation", title: r.number, href: `/quotations/${r.id}`,
      sub: joinSub(r.party?.name, day(r.date), money(r.total), statusText(r.status)),
    }, [r.number, r.party?.name]));
  });

  add("Dispatch challan", "dispatch", "dispatch", async () => {
    const rows = await prisma.dispatchChallan.findMany({
      where: everyToken<Prisma.DispatchChallanWhereInput>(tokens, (t) => [
        { number: { contains: t } }, { vehicleNo: { contains: t } }, { ewayBillNo: { contains: t } }, partyMatch(t),
      ]),
      select: { id: true, number: true, date: true, status: true, vehicleNo: true, party },
      orderBy: { id: "desc" }, take: TAKE,
    });
    return rows.map((r) => result(q, {
      id: r.id, type: "dispatch", title: r.number, href: `/dispatch/${r.id}`,
      sub: joinSub(r.party?.name, day(r.date), r.vehicleNo, statusText(r.status)),
    }, [r.number, r.party?.name, r.vehicleNo]));
  });

  add("Delivery challan", "delivery-challan", "delivery-challans", async () => {
    const rows = await prisma.deliveryChallan.findMany({
      where: everyToken<Prisma.DeliveryChallanWhereInput>(tokens, (t) => [
        { number: { contains: t } }, { vehicleNo: { contains: t } }, { ewayBillNo: { contains: t } },
        { referenceNo: { contains: t } }, { shipToName: { contains: t } }, partyMatch(t),
      ]),
      select: { id: true, number: true, date: true, status: true, challanType: true, party },
      orderBy: { id: "desc" }, take: TAKE,
    });
    return rows.map((r) => result(q, {
      id: r.id, type: "delivery-challan", title: r.number, href: `/delivery-challans/${r.id}`,
      sub: joinSub(r.party?.name, day(r.date), statusText(r.challanType), statusText(r.status)),
    }, [r.number, r.party?.name]));
  });

  add("Requisition", "requisition", "requisitions", async () => {
    const rows = await prisma.purchaseRequisition.findMany({
      where: {
        AND: [
          requisitionScope(user),
          everyToken<Prisma.PurchaseRequisitionWhereInput>(tokens, (t) => [
            { number: { contains: t } }, { purpose: { contains: t } }, { requestedBy: { is: { name: { contains: t } } } },
          ]),
        ],
      },
      select: { id: true, number: true, date: true, status: true, purpose: true, requestedBy: { select: { name: true } } },
      orderBy: { id: "desc" }, take: TAKE,
    });
    return rows.map((r) => result(q, {
      id: r.id, type: "requisition", title: r.number, href: `/requisitions/${r.id}`,
      sub: joinSub(r.purpose, r.requestedBy?.name, day(r.date), statusText(r.status)),
    }, [r.number, r.purpose]));
  });

  add("Purchase order", "purchase-order", "purchase-orders", async () => {
    const rows = await prisma.purchaseOrder.findMany({
      where: everyToken<Prisma.PurchaseOrderWhereInput>(tokens, (t) => [{ number: { contains: t } }, partyMatch(t)]),
      select: { id: true, number: true, date: true, status: true, total: true, party },
      orderBy: { id: "desc" }, take: TAKE,
    });
    return rows.map((r) => result(q, {
      id: r.id, type: "purchase-order", title: r.number, href: `/purchase-orders/${r.id}`,
      sub: joinSub(r.party?.name, day(r.date), money(r.total), statusText(r.status)),
    }, [r.number, r.party?.name]));
  });

  add("GRN", "grn", "grn", async () => {
    const rows = await prisma.gRN.findMany({
      where: everyToken<Prisma.GRNWhereInput>(tokens, (t) => [{ number: { contains: t } }, { vehicleNo: { contains: t } }, partyMatch(t)]),
      select: { id: true, number: true, date: true, status: true, party },
      orderBy: { id: "desc" }, take: TAKE,
    });
    return rows.map((r) => result(q, {
      id: r.id, type: "grn", title: r.number, href: `/grn/${r.id}`,
      sub: joinSub(r.party?.name, day(r.date), statusText(r.status)),
    }, [r.number, r.party?.name]));
  });

  add("Vendor bill", "vendor-bill", "vendor-bills", async () => {
    const rows = await prisma.vendorBill.findMany({
      where: everyToken<Prisma.VendorBillWhereInput>(tokens, (t) => [{ number: { contains: t } }, partyMatch(t)]),
      select: { id: true, number: true, date: true, status: true, total: true, party },
      orderBy: { id: "desc" }, take: TAKE,
    });
    return rows.map((r) => result(q, {
      id: r.id, type: "vendor-bill", title: r.number, href: `/vendor-bills/${r.id}`,
      sub: joinSub(r.party?.name, day(r.date), money(r.total), statusText(r.status)),
    }, [r.number, r.party?.name]));
  });

  add("Payment", "payment", "payments", async () => {
    const rows = await prisma.payment.findMany({
      where: everyToken<Prisma.PaymentWhereInput>(tokens, (t) => [{ number: { contains: t } }, { reference: { contains: t } }, partyMatch(t)]),
      select: { id: true, number: true, date: true, direction: true, amount: true, party },
      orderBy: { id: "desc" }, take: TAKE,
    });
    return rows.map((r) => result(q, {
      id: r.id, type: "payment", title: r.number, href: `/payments?q=${encodeURIComponent(r.number)}`,
      sub: joinSub(r.party?.name, day(r.date), money(r.amount), statusText(r.direction)),
    }, [r.number, r.party?.name]));
  });

  add("Expense", "expense", "expenses", async () => {
    const rows = await prisma.expense.findMany({
      where: everyToken<Prisma.ExpenseWhereInput>(tokens, (t) => [
        { number: { contains: t } }, { description: { contains: t } }, { reference: { contains: t } }, partyMatch(t),
      ]),
      select: { id: true, number: true, date: true, category: true, amount: true, description: true },
      orderBy: { id: "desc" }, take: TAKE,
    });
    return rows.map((r) => result(q, {
      id: r.id, type: "expense", title: r.number, href: `/expenses?q=${encodeURIComponent(r.number)}`,
      sub: joinSub(r.description, r.category, day(r.date), money(r.amount)),
    }, [r.number, r.description]));
  });

  add("Jobcard", "jobcard", "jobcards", async () => {
    const scope = await jobcardWhereForUser(user);
    const rows = await prisma.jobcard.findMany({
      where: {
        AND: [
          scope,
          everyToken<Prisma.JobcardWhereInput>(tokens, (t) => [
            { number: { contains: t } }, { projectNumber: { contains: t } }, { itemDescription: { contains: t } },
            { assemblyNumber: { contains: t } }, { drawingNumber: { contains: t } },
          ]),
        ],
      },
      select: { id: true, number: true, itemDescription: true, projectNumber: true, status: true },
      orderBy: { id: "desc" }, take: TAKE,
    });
    return rows.map((r) => result(q, {
      id: r.id, type: "jobcard", title: r.number, href: `/jobcards/${r.id}`,
      sub: joinSub(r.itemDescription, r.projectNumber && `Project ${r.projectNumber}`, statusText(r.status)),
    }, [r.number, r.projectNumber, r.itemDescription]));
  });

  add("Machine", "machine", "machines", async () => {
    const rows = await prisma.machine.findMany({
      where: everyToken<Prisma.MachineWhereInput>(tokens, (t) => [{ code: { contains: t } }, { name: { contains: t } }]),
      select: { id: true, code: true, name: true, status: true },
      orderBy: { code: "asc" }, take: TAKE,
    });
    return rows.map((r) => result(q, {
      id: r.id, type: "machine", title: r.code, href: `/machines/${r.id}`,
      sub: joinSub(r.name, statusText(r.status)),
    }, [r.code, r.name]));
  });

  add("Lead", "lead", "crm", async () => {
    const rows = await prisma.lead.findMany({
      where: everyToken<Prisma.LeadWhereInput>(tokens, (t) => [
        { number: { contains: t } }, { name: { contains: t } }, { company: { contains: t } }, { email: { contains: t } },
        { phone: { contains: t } }, { altPhone: { contains: t } }, { city: { contains: t } },
      ]),
      select: { id: true, number: true, name: true, company: true, city: true, status: true },
      orderBy: { id: "desc" }, take: TAKE,
    });
    return rows.map((r) => result(q, {
      id: r.id, type: "lead", title: r.name, href: `/crm/leads/${r.id}`,
      sub: joinSub(r.number, r.company, r.city, statusText(r.status)),
    }, [r.name, r.company, r.number]));
  });

  add("Deal", "deal", "crm", async () => {
    const rows = await prisma.deal.findMany({
      where: everyToken<Prisma.DealWhereInput>(tokens, (t) => [{ number: { contains: t } }, { name: { contains: t } }, partyMatch(t)]),
      select: { id: true, number: true, name: true, stage: true, value: true, party },
      orderBy: { id: "desc" }, take: TAKE,
    });
    return rows.map((r) => result(q, {
      id: r.id, type: "deal", title: r.name, code: r.number, href: `/crm/deals/${r.id}`,
      sub: joinSub(r.number, r.party?.name, money(r.value), statusText(r.stage)),
    }, [r.number, r.name, r.party?.name]));
  });

  add("Contact", "contact", "crm", async () => {
    const rows = await prisma.contact.findMany({
      where: everyToken<Prisma.ContactWhereInput>(tokens, (t) => [
        { name: { contains: t } }, { email: { contains: t } }, { phone: { contains: t } }, { altPhone: { contains: t } },
        { company: { contains: t } }, { city: { contains: t } }, partyMatch(t),
      ]),
      select: { id: true, name: true, designation: true, company: true, party },
      orderBy: { name: "asc" }, take: TAKE,
    });
    return rows.map((r) => result(q, {
      id: r.id, type: "contact", title: r.name, href: `/crm/contacts/${r.id}`,
      sub: joinSub(r.designation, r.party?.name ?? r.company),
    }, [r.name, r.company, r.party?.name]));
  });

  /* round-2 records that have their own detail page (the OPTIONAL_SEARCH list below opens list?q= views) */

  add("Supplier quote", "supplier-quote", "rfqs", async () => {
    const rows = await prisma.supplierQuote.findMany({
      where: everyToken<Prisma.SupplierQuoteWhereInput>(tokens, (t) => [{ number: { contains: t } }, { quoteRef: { contains: t } }, partyMatch(t)]),
      select: {
        id: true, rfqId: true, number: true, quoteRef: true, quoteDate: true, status: true, landedTotal: true, taxAmount: true,
        party, rfq: { select: { number: true } },
      },
      orderBy: { id: "desc" }, take: TAKE,
    });
    return rows.map((r) => result(q, {
      id: r.id, type: "supplier-quote", title: r.number, href: `/rfqs/${r.rfqId}/quotes/${r.id}`,
      sub: joinSub(r.party?.name, r.quoteRef && `Ref ${r.quoteRef}`, r.rfq?.number, day(r.quoteDate),
        money(r2(Number(r.landedTotal) + Number(r.taxAmount))), statusText(r.status)),
    }, [r.number, r.quoteRef, r.party?.name]));
  });

  add("NCR", "ncr", "quality", async () => {
    const scope = await ncrWhereForUser(user);
    const rows = await prisma.qualityNcr.findMany({
      where: {
        AND: [
          scope,
          everyToken<Prisma.QualityNcrWhereInput>(tokens, (t) => [{ number: { contains: t } }, { description: { contains: t } }, { defectType: { contains: t } }]),
        ],
      },
      select: { id: true, number: true, date: true, description: true, defectType: true, status: true },
      orderBy: { id: "desc" }, take: TAKE,
    });
    return rows.map((r) => result(q, {
      id: r.id, type: "ncr", title: r.number, href: `/quality-templates/ncr/${r.id}`,
      sub: joinSub(clip(r.description), r.defectType, day(r.date), statusText(r.status)),
    }, [r.number, r.defectType, r.description]));
  });

  add("Quality template", "quality-template", "quality-templates", async () => {
    const rows = await prisma.qualityTemplate.findMany({
      where: everyToken<Prisma.QualityTemplateWhereInput>(tokens, (t) => [{ code: { contains: t } }, { name: { contains: t } }]),
      select: { id: true, code: true, name: true, stage: true, revision: true, isActive: true },
      orderBy: { code: "asc" }, take: TAKE,
    });
    return rows.map((r) => result(q, {
      id: r.id, type: "quality-template", title: r.name, code: r.code, href: `/quality-templates/${r.id}`,
      sub: joinSub(r.code, statusText(r.stage), `Rev ${r.revision}`, !r.isActive && "Inactive"),
    }, [r.code, r.name]));
  });

  add("Work center", "work-center", "routing", async () => {
    const rows = await prisma.workCenter.findMany({
      where: everyToken<Prisma.WorkCenterWhereInput>(tokens, (t) => [{ code: { contains: t } }, { name: { contains: t } }]),
      select: { id: true, code: true, name: true, kind: true, isActive: true, department: { select: { name: true } } },
      orderBy: { code: "asc" }, take: TAKE,
    });
    return rows.map((r) => result(q, {
      id: r.id, type: "work-center", title: r.name, code: r.code, href: `/work-centers/${r.id}`,
      sub: joinSub(r.code, statusText(r.kind), r.department?.name, !r.isActive && "Inactive"),
    }, [r.code, r.name]));
  });

  add("TDS deduction", "tds-deduction", "tds", async () => {
    const rows = await prisma.tdsDeduction.findMany({
      where: everyToken<Prisma.TdsDeductionWhereInput>(tokens, (t) => [{ number: { contains: t } }, { refNo: { contains: t } }, partyMatch(t)]),
      select: {
        id: true, number: true, date: true, refType: true, refId: true, refNo: true, partyId: true, amount: true,
        financialYear: true, status: true, party, section: { select: { code: true } },
      },
      orderBy: { id: "desc" }, take: TAKE,
    });
    // The source bill / advance when the role may open it; otherwise the register for that deductee and year.
    const hrefOf = (r: (typeof rows)[number]) => {
      if (r.refId && r.refType === "VENDOR_BILL" && can(role, "vendor-bills", "read")) return `/vendor-bills/${r.refId}`;
      if (r.refId && r.refType === "ADVANCE" && can(role, "advances", "read")) return `/advances/${r.refId}`;
      const qs = new URLSearchParams({ party: String(r.partyId), fy: r.financialYear });
      if (r.status === "CANCELLED") qs.set("status", "ALL");
      return `/tds?${qs}`;
    };
    return rows.map((r) => result(q, {
      id: r.id, type: "tds-deduction", title: r.number, href: hrefOf(r),
      sub: joinSub(r.party?.name, r.section?.code && `Sec ${r.section.code}`, r.refNo, day(r.date), money(r.amount), statusText(r.status)),
    }, [r.number, r.refNo, r.party?.name]));
  });

  add("TDS challan", "tds-challan", "tds", async () => {
    const rows = await prisma.tdsChallan.findMany({
      where: everyToken<Prisma.TdsChallanWhereInput>(tokens, (t) => [
        { number: { contains: t } }, { bsrCode: { contains: t } }, { challanSerialNo: { contains: t } }, { cin: { contains: t } },
      ]),
      select: { id: true, number: true, depositDate: true, bsrCode: true, cin: true, financialYear: true, quarter: true, totalAmount: true },
      orderBy: { id: "desc" }, take: TAKE,
    });
    // The challan list is per financial year; open the challan's year filtered to it.
    return rows.map((r) => result(q, {
      id: r.id, type: "tds-challan", title: r.number, href: `/tds/challans?${new URLSearchParams({ fy: r.financialYear, q: r.number })}`,
      sub: joinSub(r.bsrCode && `BSR ${r.bsrCode}`, r.cin && `CIN ${r.cin}`, `Q${r.quarter} FY ${r.financialYear}`, day(r.depositDate), money(r.totalAmount)),
    }, [r.number, r.bsrCode, r.cin]));
  });

  add("Downtime", "downtime", "downtime", async () => {
    const rows = await prisma.machineDowntime.findMany({
      where: everyToken<Prisma.MachineDowntimeWhereInput>(tokens, (t) => [
        { reason: { contains: t } }, { actionTaken: { contains: t } },
        { machine: { is: { OR: [{ code: { contains: t } }, { name: { contains: t } }] } } },
      ]),
      select: {
        id: true, startAt: true, endAt: true, minutes: true, category: true, reason: true,
        machine: { select: { code: true } }, workCenter: { select: { code: true } },
      },
      orderBy: { id: "desc" }, take: TAKE,
    });
    return rows.map((r) => {
      const target = r.machine?.code ?? r.workCenter?.code;
      return result(q, {
        id: r.id, type: "downtime", title: clip(r.reason) ?? joinSub(target, statusText(r.category)) ?? "Stoppage", href: `/downtime/${r.id}`,
        sub: joinSub(target, statusText(r.category), day(r.startAt), r.endAt ? (r.minutes != null ? `${r.minutes} min` : "Closed") : "Still down"),
      }, [r.reason]);
    });
  });

  for (const spec of OPTIONAL_SEARCH) add(spec.label, spec.type, spec.module, () => searchOptionalModel(spec, tokens, q));

  const settled = await Promise.all(jobs.map(async (job, order) => {
    let results: RankedResult[] = [];
    try {
      results = (await job.run()).sort((a, b) => a.rank - b.rank);
    } catch (error) {
      // One failing module (e.g. mid-migration) must not take the whole search down.
      console.warn(`[search] ${job.label} skipped: ${error instanceof Error ? error.message.split("\n")[0] : "error"}`);
    }
    return { job, order, results, best: results.length ? results[0].rank : 99 };
  }));
  // Groups holding an exact / prefix match come first; otherwise keep the fixed module order.
  const groups: SearchGroup[] = settled
    .filter((g) => g.results.length)
    .sort((a, b) => Math.min(a.best, 4) - Math.min(b.best, 4) || a.order - b.order)
    .map((g) => ({ label: g.job.label, type: g.job.type, results: g.results.map(({ rank: _rank, ...r }) => r) }));
  return ok({ groups });
}

const WEEK_MS = 7 * 86_400_000;
let lastSweepAt = 0;

/**
 * Atomic, throttled reminder engine:
 * Claims each due task/challan with a conditional `updateMany` BEFORE emitting
 * notifications so concurrent GET /notifications polls never duplicate alerts.
 */
export async function runReminderEngine(now = new Date()): Promise<void> {
  if (now.getTime() - lastSweepAt < 60_000) return;
  lastSweepAt = now.getTime();
  const weekAgo = new Date(now.getTime() - WEEK_MS);

  const dueTasks = await prisma.hsnTask.findMany({
    where: {
      status: { in: ["PENDING", "SUBMITTED"] },
      dueAt: { lte: now },
      OR: [{ notifiedAt: null }, { notifiedAt: { lt: weekAgo } }],
    },
    include: { item: { select: { code: true, name: true } } },
  });
  for (const t of dueTasks) {
    const claim = await prisma.hsnTask.updateMany({
      where: {
        id: t.id,
        status: { in: ["PENDING", "SUBMITTED"] },
        OR: [{ notifiedAt: null }, { notifiedAt: { lt: weekAgo } }],
      },
      data: { notifiedAt: now },
    });
    if (claim.count !== 1) continue;
    const urgent = t.urgency === "URGENT";
    const [adminsManagers, approvers] = await Promise.all([
      prisma.user.findMany({
        where: { isActive: true, role: { in: ["ADMIN", "MANAGER"] } },
        select: { id: true },
      }),
      hsnApproverIds(),
    ]);
    const recipients = [...new Set([...adminsManagers.map((u) => u.id), ...approvers])];
    await notifyUsers(recipients, {
      type: urgent ? "APPROVAL" : "INFO",
      title: urgent
        ? `URGENT: HSN code still missing — ${t.item.code} · ${t.item.name}`
        : `Optional: HSN code still missing — ${t.item.name}`,
      body: "Send the HSN code from the dropdown on the HSN Approvals screen and approve it.",
      link: "/hsn-approvals",
    });
  }

  // Refresh time-based OVERDUE so persisted status matches effectiveInvoiceStatus.
  // Due dates are date-only: an invoice due today (IST) is not overdue yet.
  await prisma.salesInvoice.updateMany({
    where: { status: { in: ["ISSUED", "PARTIALLY_PAID"] }, dueDate: { lt: businessDay(now) } },
    data: { status: "OVERDUE" },
  });

  const threeDaysAgo = new Date(now.getTime() - 3 * 86_400_000);
  const openChallans = await prisma.jobworkChallan.findMany({
    where: {
      status: { in: ["ISSUED", "PARTIAL_RECEIVED"] },
      expectedReturnDate: { lte: threeDaysAgo },
      OR: [{ returnNotifiedAt: null }, { returnNotifiedAt: { lt: weekAgo } }],
    },
    include: { party: { select: { name: true } }, lines: true },
  });
  for (const j of openChallans) {
    const pending = j.lines.reduce((sum, line) => sum + jobworkPendingQty(line), 0);
    if (pending <= 0.001) continue;
    const claim = await prisma.jobworkChallan.updateMany({
      where: {
        id: j.id,
        status: { in: ["ISSUED", "PARTIAL_RECEIVED"] },
        OR: [{ returnNotifiedAt: null }, { returnNotifiedAt: { lt: weekAgo } }],
      },
      data: { returnNotifiedAt: now },
    });
    if (claim.count !== 1) continue;
    await notifyRoles(["ADMIN", "MANAGER"], {
      type: "STOCK",
      title: `Return pending at ${j.party.name} — ${j.number}`,
      body: `${pending} unaccounted (sent - used - good - rejected). Expected by ${new Date(j.expectedReturnDate!).toDateString()}.`,
      link: `/jobwork/${j.id}`,
    });
  }
}

export async function listNotifications(user: SessionUser): Promise<Response> {
  await runReminderEngine().catch((err) => console.error("[reminders] sweep failed:", err));
  const rows = await prisma.notification.findMany({
    where: { userId: user.id },
    orderBy: { createdAt: "desc" },
    take: 100,
  });
  return ok(rows);
}

export async function unreadCount(user: SessionUser): Promise<Response> {
  const count = await prisma.notification.count({ where: { userId: user.id, isRead: false } });
  return ok({ count });
}

export async function markNotificationsRead(user: SessionUser, id: number | null): Promise<Response> {
  if (id) {
    const existing = await prisma.notification.findFirst({
      where: { id, userId: user.id },
      select: { id: true, isRead: true },
    });
    if (!existing) return bad("Notification not found", 404);
    if (!existing.isRead) {
      await prisma.notification.updateMany({
        where: { id, userId: user.id, isRead: false },
        data: { isRead: true },
      });
    }
  } else {
    await prisma.notification.updateMany({ where: { userId: user.id, isRead: false }, data: { isRead: true } });
  }
  return ok({ ok: true });
}

/** Customer material ledger — tracks balances per (party, normalized item description, UoM). */
export async function createCustomerMaterial(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const partyId = posInt(body.partyId);
  if (!partyId) return bad("Select the customer who owns the material");
  const kindParsed = cmKindSchema.safeParse(body.kind);
  if (!kindParsed.success) return bad("Kind must be IN, OUT or RETURN");
  const kind: CmKind = kindParsed.data;
  const qty = r3(num(body.qty));
  if (qty <= 0) return bad("Quantity must be positive");
  const itemDescription = optionalStr(body.itemDescription);
  if (!itemDescription) return bad("Describe the material");
  const uom = (optionalStr(body.uom) || "KG").toUpperCase();
  const date = dateOf(body.date);

  const jobcardId = posInt(body.jobcardId);
  const transactionId = posInt(body.transactionId);
  const inwardMovementId = posInt(body.inwardMovementId);
  const itemId = posInt(body.itemId);
  const lotBatchNo = optionalStr(body.lotBatchNo);
  const row = await prisma.$transaction(async (tx) => {
    const party = await tx.party.findUnique({ where: { id: partyId }, select: { id: true, name: true } });
    if (!party) throw new HttpError("Customer not found", 404);
    if (jobcardId) {
      const jc = await tx.jobcard.findUnique({
        where: { id: jobcardId },
        select: { id: true, status: true, assignedOperatorId: true, projectEngineerId: true, transactionId: true, inwardMovementId: true },
      });
      if (!jc) throw new HttpError("Jobcard not found", 404);
      const denied = await jobcardAccessError(user, jc, tx);
      if (denied) throw denied;
      if (jc.status === "CANCELLED") throw new HttpError("Cannot post customer material against a cancelled jobcard", 409);
    }
    let linkedInward: Prisma.CustomerMaterialMovementGetPayload<{ include: { transaction: true } }> | null = null;
    let linkedTransactionId: number | null = null;
    if (itemId) {
      const item = await tx.item.findUnique({ where: { id: itemId }, select: { id: true } });
      if (!item) throw new HttpError("Material Item not found", 404);
    }

    if (kind === "IN" && (transactionId || inwardMovementId)) {
      if (inwardMovementId) throw new HttpError("An IN row is the root inward entry; it cannot reference another Inward ID", 422);
      if (!transactionId) throw new HttpError("transactionId is required for a linked IN row", 422);
      if (jobcardId) throw new HttpError("Create the IN row first, then link its Jobcard by inwardMovementId", 422);
      const transaction = await tx.jobworkTransaction.findUnique({ where: { id: transactionId } });
      if (!transaction) throw new HttpError("Jobwork transaction not found", 404);
      if (transaction.cancelledAt) throw new HttpError("This jobwork transaction is cancelled", 409);
      if (partyId !== transaction.inwardPartyId) {
        throw new HttpError("Linked IN party must be the transaction Inward Party", 422);
      }
      linkedTransactionId = transaction.id;
    } else if (kind !== "IN" && (transactionId || inwardMovementId)) {
      if (!inwardMovementId) {
        throw new HttpError("Linked OUT/RETURN requires inwardMovementId; party-name matching is not allowed", 422);
      }
      linkedInward = await tx.customerMaterialMovement.findUnique({
        where: { id: inwardMovementId },
        include: { transaction: true },
      });
      if (!linkedInward || linkedInward.kind !== "IN") throw new HttpError("Select a valid root IN row", 422);
      if (!linkedInward.transaction || !linkedInward.transactionId) {
        throw new HttpError("The selected IN row is not linked to a jobwork transaction", 422);
      }
      if (transactionId && linkedInward.transactionId !== transactionId) {
        throw new HttpError("The Inward ID does not belong to the selected transaction", 422);
      }
      if (linkedInward.transaction.cancelledAt) throw new HttpError("This jobwork transaction is cancelled", 409);
      if (partyId !== linkedInward.partyId) {
        throw new HttpError("OUT/RETURN party must remain the original Inward Party; use transaction Outward Party for dispatch", 422);
      }
      if (!materialIdentityMatches(
        { itemId, itemDescription, uom, lotBatchNo },
        linkedInward,
      )) {
        throw new HttpError("OUT/RETURN Material ID, normalized description/UoM or Lot/Batch does not match its Inward ID", 422);
      }
      if (jobcardId) {
        const jcLink = await tx.jobcard.findUnique({ where: { id: jobcardId }, select: { transactionId: true, inwardMovementId: true } });
        if (!jcLink || jcLink.inwardMovementId !== linkedInward.id || jcLink.transactionId !== linkedInward.transactionId) {
          throw new HttpError("Customer material Jobcard must link to the same Inward ID and transaction", 422);
        }
      }
      const rows = await tx.customerMaterialMovement.findMany({
        where: { OR: [{ id: linkedInward.id }, { inwardMovementId: linkedInward.id }] },
      });
      const balance = r3(rows.reduce((sum, movement) => {
        if (movement.id === linkedInward!.id) return sum + Number(movement.qty);
        return movement.kind === "IN" ? sum : sum - Number(movement.qty);
      }, 0));
      if (balance - qty < -0.001) {
        throw new HttpError(`Inward ID ${linkedInward.id} has only ${balance} ${uom} available; requested ${qty}. Party-name balance cannot be used.`, 409);
      }
      linkedTransactionId = linkedInward.transactionId;
    }

    // Legacy unlinked rows retain their original party+description+UoM rule.
    if (kind !== "IN" && !linkedInward) {
      const rows = await tx.customerMaterialMovement.findMany({ where: { partyId } });
      const targetDesc = normalizeMaterialDescription(itemDescription);
      const targetUom = normalizeMaterialUom(uom);
      const matching = rows.filter(
        (r) => normalizeMaterialDescription(r.itemDescription) === targetDesc && normalizeMaterialUom(r.uom) === targetUom,
      );
      const balance = r3(matching.reduce((s, r) => s + (r.kind === "IN" ? Number(r.qty) : -Number(r.qty)), 0));
      if (balance - qty < -0.001) {
        throw new HttpError(
          `Customer material balance for ${party.name} (${itemDescription}, ${uom}) would go negative: available ${balance}, issuing ${qty}`,
          400,
        );
      }
    }
    const created = await tx.customerMaterialMovement.create({
      data: {
        partyId,
        jobcardId,
        transactionId: linkedTransactionId,
        inwardMovementId: linkedInward?.id ?? null,
        itemId: itemId ?? linkedInward?.itemId ?? null,
        lotBatchNo: lotBatchNo ?? linkedInward?.lotBatchNo ?? null,
        date,
        kind,
        itemDescription,
        qty,
        uom,
        refNo: optionalStr(body.refNo),
        remarks: optionalStr(body.remarks),
      },
    });
    await audit(user.email, `${kind} MATERIAL`, "CustomerMaterialMovement", created.id, tx);
    return created;
  });
  return ok({ id: row.id }, 201);
}

export async function createCreditDebitNote(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  if (!isManager(user)) return bad("Only Admin/Manager can raise credit/debit notes", 403);
  const partyId = posInt(body.partyId);
  if (!partyId) return bad("Select the party");
  const kind: NoteKind = body.kind === "DEBIT" ? "DEBIT" : "CREDIT";
  const amount = r2(num(body.amount));
  if (amount <= 0) return bad("Amount must be positive", 422);
  const qty = Math.max(0, r3(num(body.qty)));
  const refTypeRaw = optionalStr(body.refType) || "OTHER";
  const refTypeParsed = noteRefTypeSchema.safeParse(refTypeRaw);
  if (!refTypeParsed.success) {
    return bad("Reference type must be JOBWORK, INVOICE, VENDOR_BILL, SALES_RETURN, PURCHASE_RETURN, GRN, or OTHER", 400);
  }
  const refType = refTypeParsed.data;

  const number = await prisma.$transaction(async (tx) => {
    const numStr = await createNoteRecord(
      {
        kind,
        partyId,
        refType,
        refId: posInt(body.refId),
        refNo: optionalStr(body.refNo),
        qty,
        amount,
        reason: optionalStr(body.reason),
        // Note date as entered (blank → today's IST business day).
        date: dateOf(body.date),
        side: optionalStr(body.side),
      },
      tx,
    );
    await audit(user.email, "CREATE", kind === "CREDIT" ? "CreditNote" : "DebitNote", undefined, tx);
    return numStr;
  });
  return ok({ number });
}

/**
 * POST /issue-slips. Round 3 · B8a issueGates: the work-order release, BOM, project, requirement /
 * over-issue and available-to-promise gates live in issueSlipFlow.ts (legacy rules and messages kept).
 */
export async function createIssueSlip(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  return createIssueSlipGated(body, user);
}
