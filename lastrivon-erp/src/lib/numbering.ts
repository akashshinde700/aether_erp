import { prisma, type DbClient } from "./db";
import { todayISO } from "./format";
import { HttpError } from "./api";
import { fyOf } from "./controls";
import {
  formatSeriesNumber,
  fyShort,
  MANUAL_DOC_TYPES,
  normaliseManualNumber,
  seriesKey,
  type SeriesConfig,
} from "./numberingMeta";

/** Business (IST) calendar year "26": a UTC server would otherwise keep the old year until 05:30 IST on 1 January. */
function calendarPeriod(now: Date): string {
  return todayISO(now).slice(2, 4);
}

async function fyStartMonth(db: DbClient): Promise<number> {
  const c = await db.company.findFirst({ orderBy: { id: "asc" }, select: { fyStartMonth: true } });
  const m = Number(c?.fyStartMonth);
  return Number.isInteger(m) && m >= 1 && m <= 12 ? m : 4;
}

/** The configured series for a document type, or null when it keeps the default format. */
export async function getSeriesConfig(docType: string, db: DbClient = prisma): Promise<SeriesConfig | null> {
  // Unit tests pass hand-made clients that only model numberSequence: no series table → default format.
  const series = (db as Partial<Pick<DbClient, "numberSeries">>).numberSeries;
  if (!series) return null;
  const row = await series.findUnique({ where: { docType } });
  return row ? { docType: row.docType, prefix: row.prefix, fyBased: row.fyBased, padding: row.padding, allowManual: row.allowManual } : null;
}

/** The FY period ("26-27") and calendar period ("26") a document dated `now` belongs to. */
export async function seriesPeriods(db: DbClient = prisma, now: Date = new Date()): Promise<{ fy: string; calendar: string }> {
  return { fy: fyShort(fyOf(now, await fyStartMonth(db))), calendar: calendarPeriod(now) };
}

/**
 * Race-free document numbering: INV-26-00001, SO-26-00004, PO-26-00002 ...
 * Uses atomic upsert so concurrent creates never collide on the same key and
 * participates in the caller's Prisma transaction when `db` is supplied.
 *
 * `prefix` is the document type. When an Admin configured its series (Settings → Number series) the
 * printed prefix, the digits and the financial-year format (INV/26-27/00001) come from there.
 */
export async function nextNumber(prefix: string, db: DbClient = prisma, now: Date = new Date()): Promise<string> {
  // A typed number (or, for credit and debit notes, the other type sharing the table) may already hold
  // the next draw: skip it, so no create path can jam on a unique-constraint error.
  for (let i = 0; i < 200; i++) {
    const n = await drawNumber(prefix, db, now);
    if (!(await numberTaken(prefix, n, db))) return n;
  }
  throw new HttpError("Could not draw a free document number; check Settings → Number series", 409);
}

/**
 * Document tables whose `number` a draw can find already taken: the typed-number types, and credit /
 * debit notes, which share one table.
 */
const NUMBER_TABLE: Readonly<Record<string, string>> = {
  QTN: "quotation", SO: "salesOrder", INV: "salesInvoice", PO: "purchaseOrder", PAY: "payment",
  CN: "creditDebitNote", DN: "creditDebitNote",
};

async function numberTaken(docType: string, n: string, db: DbClient): Promise<boolean> {
  const model = NUMBER_TABLE[docType];
  if (!model) return false;
  // Hand-made test clients model only some tables: a table that is not there holds no numbers.
  const delegate = (db as unknown as Record<string, { findFirst?: (args: unknown) => Promise<unknown> } | undefined>)[model];
  if (typeof delegate?.findFirst !== "function") return false;
  return Boolean(await delegate.findFirst({ where: { number: n }, select: { id: true } }));
}

async function drawNumber(prefix: string, db: DbClient, now: Date): Promise<string> {
  const cfg = await getSeriesConfig(prefix, db);
  if (!cfg) {
    const yy = calendarPeriod(now);
    const key = `${prefix}-${yy}`;
    const seq = await db.numberSequence.upsert({
      where: { key },
      update: { current: { increment: 1 } },
      create: { key, current: 1 },
    });
    return `${prefix}-${yy}-${String(seq.current).padStart(5, "0")}`;
  }
  const period = cfg.fyBased ? fyShort(fyOf(now, await fyStartMonth(db))) : calendarPeriod(now);
  const key = seriesKey(prefix, cfg.fyBased, period);
  const seq = await db.numberSequence.upsert({
    where: { key },
    update: { current: { increment: 1 } },
    create: { key, current: 1 },
  });
  return formatSeriesNumber(cfg, period, seq.current);
}

/** Roles that may type a document number instead of drawing one. */
const MANUAL_ROLES = new Set(["ADMIN", "MANAGER"]);

/**
 * The number for a new document of a type that may take a typed number (quotation, sales order,
 * invoice, purchase order, receipt / payment).
 *
 * - A typed number is accepted only when the series allows manual entry and the user is an Admin or
 *   Manager. It is upper-cased, must be a valid GST document number (16 characters, letters, digits,
 *   "/" and "-") and must not be in use (409).
 * - Otherwise the next number is drawn from the series. A draw that is already taken (a typed number
 *   earlier claimed it) is skipped, so a manual entry can never jam the series.
 *
 * `exists` checks the document table, inside the caller's transaction.
 */
export async function allocateDocNumber(
  docType: string,
  db: DbClient,
  opts: { manual?: unknown; role?: string | null; exists: (n: string) => Promise<boolean>; now?: Date },
): Promise<string> {
  const typed = typeof opts.manual === "string" ? opts.manual.trim() : "";
  if (typed) {
    const cfg = await getSeriesConfig(docType, db);
    if (!MANUAL_DOC_TYPES.has(docType) || !cfg?.allowManual) {
      throw new HttpError("Typed document numbers are not enabled for this document type (Settings → Number series)", 422);
    }
    if (!opts.role || !MANUAL_ROLES.has(opts.role)) throw new HttpError("Only an Admin or Manager can type a document number", 403);
    const n = normaliseManualNumber(typed);
    if (!n) throw new HttpError("Document number: up to 16 letters, digits, / or -", 422);
    if (await opts.exists(n)) throw new HttpError(`Document number ${n} is already used`, 409);
    return n;
  }
  for (let i = 0; i < 200; i++) {
    const n = await nextNumber(docType, db, opts.now);
    if (!(await opts.exists(n))) return n;
  }
  throw new HttpError("Could not draw a free document number; check Settings → Number series", 409);
}

/** Whether the create form of `docType` should offer a typed-number field to this user. */
export async function manualNumberAllowed(docType: string, role: string | null | undefined, db: DbClient = prisma): Promise<boolean> {
  if (!role || !MANUAL_ROLES.has(role) || !MANUAL_DOC_TYPES.has(docType)) return false;
  return (await getSeriesConfig(docType, db))?.allowManual === true;
}
