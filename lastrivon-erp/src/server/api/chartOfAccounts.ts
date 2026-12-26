import type { Account, AccountType, Prisma } from "@prisma/client";
import { prisma, type DbClient } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { HttpError, audit, ok, posInt } from "@/lib/api";
import { can } from "@/lib/permissions";
import { diffFields } from "@/lib/auditTrail";
import { businessDay, fmtMoney } from "@/lib/format";
import { IFSC_REGEX } from "@/lib/partyMaster";
import { ACC, SYSTEM_ACCOUNTS, ensureAccount, postJournal, type JLine } from "@/lib/journal";
import {
  ACCOUNT_CODE_REGEX, ACCOUNT_TYPE_LABELS, ACCOUNT_TYPE_VALUES, DEFAULT_BANK_CODE, DEFAULT_CASH_CODE, openingNarration,
  openingNarrationKey, type AccountTypeValue,
} from "@/lib/banking";

/**
 * Round 6 · chart of accounts and bank / cash ledgers (module "accounts": Admin and Manager write,
 * Staff read).
 *
 *   POST /accounts                      create an account (group or ledger)
 *   PUT  /accounts/:id                  edit name, parent, group flag, description, active flag (and
 *                                       code / type while nothing is posted to it)
 *   POST /bank-accounts                 create a bank or cash ledger (+ optional opening balance)
 *   PUT  /bank-accounts/:id             edit a bank / cash ledger (bank details, name, active flag)
 *   POST /bank-accounts/:id/opening     post its opening balance: Dr ledger / Cr Opening Balance
 *                                       Equity 3200 (a credit balance, e.g. an overdraft, the other way)
 *
 * Guards: codes are unique; a parent is a group of the same type (and never the account itself or
 * one below it); groups take no postings (postJournal refuses them) so an account with postings
 * cannot become a group and a group with children cannot stop being one. System accounts (the codes
 * lib/journal posts to, and the groups their system accounts sit under) and accounts with journal
 * lines keep their code and type. System accounts are never deactivated, and no account carrying a
 * balance is. Bank and cash ledgers are postable asset accounts.
 */

type Tx = Prisma.TransactionClient;

const r2 = (n: number) => Math.round(n * 100) / 100;

/** Codes lib/journal.ts posts to, plus the parent groups its system accounts are created under. */
export const SYSTEM_ACCOUNT_CODES: ReadonlySet<string> = new Set<string>([
  ...Object.values(ACC),
  ...Object.values(SYSTEM_ACCOUNTS).map((s) => s.parentCode),
]);

export const isSystemAccount = (code: string) => SYSTEM_ACCOUNT_CODES.has(code);

/* ───────── balances ───────── */

/** Dr − Cr of POSTED journal lines per account id. */
export async function accountNets(db: DbClient = prisma): Promise<Map<number, number>> {
  const rows = await db.journalLine.groupBy({
    by: ["accountId"],
    where: { journalEntry: { status: "POSTED" } },
    _sum: { debit: true, credit: true },
  });
  return new Map(rows.map((r) => [r.accountId, r2(Number(r._sum.debit ?? 0) - Number(r._sum.credit ?? 0))]));
}

export type AccountTreeRow = {
  id: number;
  code: string;
  name: string;
  type: AccountType;
  parentId: number | null;
  isGroup: boolean;
  isActive: boolean;
  isBank: boolean;
  isCash: boolean;
  description: string | null;
  bankName: string | null;
  bankAccountNo: string | null;
  bankIfsc: string | null;
  bankBranch: string | null;
  depth: number;
  /** Own postings, Dr − Cr. */
  net: number;
  /** Own postings plus every account below it, Dr − Cr. */
  rollup: number;
  /** Balance in the account's natural direction (assets / expenses Dr − Cr, others Cr − Dr). */
  natural: number;
  children: number;
  postings: number;
  system: boolean;
};

/** The whole chart depth-first (parents before children, by code) with balances and group roll-ups. */
export async function accountTree(db: DbClient = prisma): Promise<AccountTreeRow[]> {
  const [all, nets, counts] = await Promise.all([
    db.account.findMany({ orderBy: { code: "asc" } }),
    accountNets(db),
    db.journalLine.groupBy({ by: ["accountId"], _count: { _all: true } }),
  ]);
  const postings = new Map(counts.map((c) => [c.accountId, c._count._all]));
  const ids = new Set(all.map((a) => a.id));
  const byParent = new Map<number | null, Account[]>();
  for (const a of all) {
    const key = a.parentId !== null && ids.has(a.parentId) ? a.parentId : null;
    const list = byParent.get(key) ?? [];
    list.push(a);
    byParent.set(key, list);
  }
  const rollups = new Map<number, number>();
  const seen = new Set<number>();
  const rollupOf = (a: Account): number => {
    if (rollups.has(a.id)) return rollups.get(a.id) as number;
    if (seen.has(a.id)) return 0; // a parent cycle in legacy data: count each account once
    seen.add(a.id);
    const total = r2((nets.get(a.id) ?? 0) + (byParent.get(a.id) ?? []).reduce((s, c) => s + rollupOf(c), 0));
    rollups.set(a.id, total);
    return total;
  };
  const out: AccountTreeRow[] = [];
  const visited = new Set<number>();
  const walk = (a: Account, depth: number) => {
    if (visited.has(a.id)) return;
    visited.add(a.id);
    const rollup = rollupOf(a);
    const debitNature = a.type === "ASSET" || a.type === "EXPENSE";
    out.push({
      id: a.id, code: a.code, name: a.name, type: a.type, parentId: a.parentId, isGroup: a.isGroup, isActive: a.isActive,
      isBank: a.isBank, isCash: a.isCash, description: a.description, bankName: a.bankName, bankAccountNo: a.bankAccountNo,
      bankIfsc: a.bankIfsc, bankBranch: a.bankBranch, depth,
      net: nets.get(a.id) ?? 0, rollup, natural: r2(debitNature ? rollup : -rollup),
      children: (byParent.get(a.id) ?? []).length, postings: postings.get(a.id) ?? 0, system: isSystemAccount(a.code),
    });
    for (const c of byParent.get(a.id) ?? []) walk(c, depth + 1);
  };
  for (const root of byParent.get(null) ?? []) walk(root, 0);
  for (const a of all) walk(a, 0); // anything left (cycles) still shows
  return out;
}

/* ───────── input ───────── */

type Flag = boolean | undefined;
const flagOf = (v: unknown): Flag => {
  if (v === undefined || v === null || v === "") return undefined;
  if (v === true || v === "true" || v === "1" || v === 1 || v === "on" || v === "yes") return true;
  if (v === false || v === "false" || v === "0" || v === 0 || v === "off" || v === "no") return false;
  throw new HttpError("Expected yes or no", 422);
};
const has = (body: Record<string, unknown>, key: string) => Object.prototype.hasOwnProperty.call(body, key);
function text(body: Record<string, unknown>, key: string, max: number, label: string): string | null | undefined {
  if (!has(body, key)) return undefined;
  const v = body[key];
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  if (s.length > max) throw new HttpError(`${label} must be at most ${max} characters`, 422);
  return s || null;
}

type AccountInput = {
  code?: string;
  name?: string;
  type?: AccountTypeValue;
  parentId?: number | null;
  isGroup?: boolean;
  isActive?: boolean;
  isBank?: boolean;
  isCash?: boolean;
  description?: string | null;
  bankName?: string | null;
  bankAccountNo?: string | null;
  bankIfsc?: string | null;
  bankBranch?: string | null;
};

function parseAccountInput(body: Record<string, unknown>): AccountInput {
  const out: AccountInput = {};
  const code = text(body, "code", 20, "The code");
  if (code !== undefined) {
    if (!code) throw new HttpError("Enter the account code", 422);
    if (!ACCOUNT_CODE_REGEX.test(code)) throw new HttpError("The code may use letters, digits, dots and dashes (up to 20)", 422);
    out.code = code;
  }
  const name = text(body, "name", 120, "The name");
  if (name !== undefined) {
    if (!name) throw new HttpError("Enter the account name", 422);
    out.name = name;
  }
  if (has(body, "type")) {
    const t = String(body.type ?? "").trim().toUpperCase();
    if (!(ACCOUNT_TYPE_VALUES as readonly string[]).includes(t)) throw new HttpError("Choose the account type (asset, liability, equity, income or expense)", 422);
    out.type = t as AccountTypeValue;
  }
  if (has(body, "parentId")) {
    const raw = body.parentId;
    if (raw === null || raw === undefined || raw === "") out.parentId = null;
    else {
      const id = posInt(raw);
      if (!id) throw new HttpError("Invalid parent group", 422);
      out.parentId = id;
    }
  }
  for (const key of ["isGroup", "isActive", "isBank", "isCash"] as const) {
    const f = flagOf(body[key]);
    if (f !== undefined) out[key] = f;
  }
  const description = text(body, "description", 500, "The description");
  if (description !== undefined) out.description = description;
  const bankName = text(body, "bankName", 120, "The bank name");
  if (bankName !== undefined) out.bankName = bankName;
  const bankBranch = text(body, "bankBranch", 120, "The branch");
  if (bankBranch !== undefined) out.bankBranch = bankBranch;
  const accountNo = text(body, "bankAccountNo", 34, "The account number");
  if (accountNo !== undefined) {
    const v = accountNo ? accountNo.replace(/\s+/g, "") : null;
    if (v && !/^[0-9A-Za-z]{4,34}$/.test(v)) throw new HttpError("The account number may only use letters and digits (4 to 34)", 422);
    out.bankAccountNo = v;
  }
  const ifsc = text(body, "bankIfsc", 11, "The IFSC");
  if (ifsc !== undefined) {
    const v = ifsc ? ifsc.toUpperCase() : null;
    if (v && !IFSC_REGEX.test(v)) throw new HttpError("IFSC must be 11 characters: 4 letters, 0, then 6 letters/digits (e.g. SNHG0001234)", 422);
    out.bankIfsc = v;
  }
  return out;
}

function assertWrite(user: SessionUser) {
  if (!can(user.role, "accounts", "write")) throw new HttpError(`Your role (${user.role}) cannot write accounts`, 403);
}

/* ───────── rules ───────── */

async function isDescendant(tx: Tx, candidateId: number, ancestorId: number): Promise<boolean> {
  let cur: number | null = candidateId;
  const seen = new Set<number>();
  while (cur !== null && !seen.has(cur)) {
    if (cur === ancestorId) return true;
    seen.add(cur);
    const row: { parentId: number | null } | null = await tx.account.findUnique({ where: { id: cur }, select: { parentId: true } });
    cur = row?.parentId ?? null;
  }
  return false;
}

/** Validate the account as it will be (`next`), against what it was (`current`, on edit). */
async function assertAccountRules(tx: Tx, next: Omit<Account, "id"> & { id?: number }, current: Account | null): Promise<void> {
  const dup = await tx.account.findUnique({ where: { code: next.code }, select: { id: true, name: true } });
  if (dup && dup.id !== current?.id) throw new HttpError(`Code ${next.code} is already used by ${dup.name}`, 409);
  const system = current ? isSystemAccount(current.code) : false;
  const [postings, children] = current
    ? await Promise.all([
      tx.journalLine.count({ where: { accountId: current.id } }),
      tx.account.findMany({ where: { parentId: current.id }, select: { id: true, isActive: true, type: true } }),
    ])
    : [0, [] as { id: number; isActive: boolean; type: AccountType }[]];
  // Code and type first: a system account or one with postings keeps both, whatever else changes.
  if (current && next.code !== current.code && (system || postings > 0)) {
    throw new HttpError(system
      ? `${current.code} is a system account: its code cannot change`
      : `${current.code} has journal postings: its code cannot change`, 409);
  }
  if (current && next.type !== current.type) {
    if (system || postings > 0) {
      throw new HttpError(system
        ? `${current.code} is a system account: its type cannot change`
        : `${current.code} has journal postings: its type cannot change`, 409);
    }
    if (children.length) throw new HttpError(`${current.code} has accounts under it: move them first, then change its type`, 409);
  }
  if (next.parentId !== null) {
    const parent = await tx.account.findUnique({ where: { id: next.parentId } });
    if (!parent) throw new HttpError("The parent group was not found", 422);
    if (!parent.isGroup) throw new HttpError(`${parent.code} ${parent.name} is a ledger, not a group: choose a group as the parent`, 422);
    if (parent.type !== next.type) {
      throw new HttpError(`${parent.code} ${parent.name} is a ${ACCOUNT_TYPE_LABELS[parent.type].toLowerCase()} group: the parent must be a ${ACCOUNT_TYPE_LABELS[next.type].toLowerCase()} group`, 422);
    }
    if (current && (parent.id === current.id || (await isDescendant(tx, parent.id, current.id)))) {
      throw new HttpError("An account cannot sit under itself or under an account below it", 422);
    }
  }
  if (next.isBank && next.isCash) throw new HttpError("A ledger is either a bank ledger or a cash ledger, not both", 422);
  if ((next.isBank || next.isCash) && (next.type !== "ASSET" || next.isGroup)) {
    throw new HttpError("Bank and cash ledgers are postable asset accounts (not groups)", 422);
  }
  // System ledgers (debtors, stock, GST, ...) are posted to by the books: only the cash and bank ones
  // may be picked as a payment's cash / bank account, each in its own role.
  if ((next.isBank || next.isCash) && isSystemAccount(next.code)) {
    const fits = (next.code === ACC.Cash && next.isCash) || (next.code === ACC.Bank && next.isBank);
    if (!fits) throw new HttpError(`${next.code} is a system ledger: it cannot be marked as a ${next.isBank ? "bank" : "cash"} ledger`, 422);
  }
  if (!current) return;

  if (next.isGroup && !current.isGroup) {
    if (postings > 0) throw new HttpError(`${current.code} has journal postings: a group cannot take postings`, 409);
    if ((Object.values(ACC) as string[]).includes(current.code)) {
      throw new HttpError(`${current.code} is a system ledger: it cannot become a group`, 409);
    }
  }
  if (!next.isGroup && current.isGroup && children.length) {
    throw new HttpError(`${current.code} has accounts under it: it must stay a group`, 409);
  }
  if (!next.isActive && current.isActive) {
    if (system) throw new HttpError(`${current.code} is a system account: it cannot be deactivated`, 409);
    const net = (await accountNetOf(tx, current.id));
    if (Math.abs(net) >= 0.005) {
      throw new HttpError(`${current.code} ${current.name} carries a balance of ${fmtMoney(Math.abs(net))} ${net > 0 ? "Dr" : "Cr"}: clear it before deactivating`, 409);
    }
    if (children.some((c) => c.isActive)) throw new HttpError(`${current.code} has active accounts under it: deactivate them first`, 409);
    const drafts = await tx.journalLine.count({ where: { accountId: current.id, journalEntry: { status: "DRAFT" } } });
    if (drafts) throw new HttpError(`${current.code} is on ${drafts} draft journal line${drafts === 1 ? "" : "s"}: post or change them first`, 409);
  }
}

async function accountNetOf(db: DbClient, accountId: number): Promise<number> {
  const agg = await db.journalLine.aggregate({
    where: { accountId, journalEntry: { status: "POSTED" } },
    _sum: { debit: true, credit: true },
  });
  return r2(Number(agg._sum.debit ?? 0) - Number(agg._sum.credit ?? 0));
}

const AUDIT_KEYS = ["code", "name", "type", "parentId", "isGroup", "isActive", "isBank", "isCash", "description", "bankName", "bankAccountNo", "bankIfsc", "bankBranch"] as const;

function blankAccount(): Omit<Account, "id"> {
  return {
    code: "", name: "", type: "ASSET", parentId: null, isGroup: false, isActive: true, isBank: false, isCash: false,
    bankName: null, bankAccountNo: null, bankIfsc: null, bankBranch: null, description: null,
  };
}

/** Bank details are kept only on bank ledgers. */
function withBankDetails<T extends Omit<Account, "id">>(a: T): T {
  if (a.isBank) return a;
  return { ...a, bankName: null, bankAccountNo: null, bankIfsc: null, bankBranch: null };
}

export async function createAccountTx(tx: Tx, input: AccountInput, user: SessionUser): Promise<Account> {
  if (!input.code) throw new HttpError("Enter the account code", 422);
  if (!input.name) throw new HttpError("Enter the account name", 422);
  if (!input.type) throw new HttpError("Choose the account type", 422);
  const next = withBankDetails({ ...blankAccount(), ...stripUndefined(input) } as Omit<Account, "id">);
  await assertAccountRules(tx, next, null);
  const created = await tx.account.create({ data: next });
  await audit(user.email, "CREATE", "Account", created.id, tx, {
    userId: user.id,
    details: { code: created.code, name: created.name, type: created.type, isGroup: created.isGroup, isBank: created.isBank, isCash: created.isCash },
  });
  return created;
}

export async function updateAccountTx(tx: Tx, id: number, input: AccountInput, user: SessionUser): Promise<Account> {
  const current = await tx.account.findUnique({ where: { id } });
  if (!current) throw new HttpError("Account not found", 404);
  const { id: _id, ...rest } = current;
  void _id;
  const next = withBankDetails({ ...rest, ...stripUndefined(input) });
  await assertAccountRules(tx, next, current);
  const updated = await tx.account.update({ where: { id }, data: next });
  const changes = diffFields(current, updated, AUDIT_KEYS);
  if (Object.keys(changes).length) {
    const action = current.isActive && !updated.isActive ? "DEACTIVATE" : !current.isActive && updated.isActive ? "ACTIVATE" : "UPDATE";
    await audit(user.email, action, "Account", id, tx, { userId: user.id, details: changes });
  }
  return updated;
}

function stripUndefined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}

export async function createAccount(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  assertWrite(user);
  const input = parseAccountInput(body);
  const created = await prisma.$transaction((tx) => createAccountTx(tx, input, user));
  return ok({ id: created.id, code: created.code });
}

export async function updateAccount(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  assertWrite(user);
  const input = parseAccountInput(body);
  const updated = await prisma.$transaction((tx) => updateAccountTx(tx, id, input, user));
  return ok({ id: updated.id, code: updated.code });
}

/* ───────── bank and cash ledgers ───────── */

export type LedgerKind = "BANK" | "CASH";

function kindOf(v: unknown): LedgerKind {
  const s = String(v ?? "").trim().toUpperCase();
  if (s === "BANK" || s === "CASH") return s;
  throw new HttpError("Choose whether this is a bank or a cash ledger", 422);
}

/** Groups a new bank / cash ledger may sit under: active asset groups. */
export async function ledgerParentGroups(db: DbClient = prisma) {
  return db.account.findMany({
    where: { type: "ASSET", isGroup: true, isActive: true },
    select: { id: true, code: true, name: true },
    orderBy: { code: "asc" },
  });
}

/** Default parent of a new ledger: the group the default bank (1200) / cash (1005) ledger sits under, else the first asset group. */
export async function defaultLedgerParent(db: DbClient, kind: LedgerKind): Promise<number | null> {
  const anchor = await db.account.findUnique({
    where: { code: kind === "CASH" ? DEFAULT_CASH_CODE : DEFAULT_BANK_CODE },
    select: { parent: { select: { id: true, isGroup: true, type: true, isActive: true } } },
  });
  const p = anchor?.parent;
  if (p && p.isGroup && p.type === "ASSET" && p.isActive) return p.id;
  const first = await db.account.findFirst({ where: { type: "ASSET", isGroup: true, isActive: true }, orderBy: { code: "asc" }, select: { id: true } });
  return first?.id ?? null;
}

/** Next free numeric code after the default ledger: 1201 … 1299 for banks, 1006 … 1099 for cash. */
export async function suggestLedgerCode(db: DbClient, kind: LedgerKind): Promise<string | null> {
  const [from, to] = kind === "CASH" ? [1006, 1099] : [1201, 1299];
  const used = new Set((await db.account.findMany({ select: { code: true } })).map((a) => a.code));
  for (let c = from; c <= to; c++) if (!used.has(String(c))) return String(c);
  return null;
}

type OpeningInput = { amount: number; side: "DR" | "CR"; date: Date };

function parseOpening(body: Record<string, unknown>, required: boolean): OpeningInput | null {
  const raw = body.openingBalance ?? body.amount;
  if (raw === undefined || raw === null || raw === "") {
    if (required) throw new HttpError("Enter the opening balance", 422);
    return null;
  }
  const amount = r2(Number(raw));
  if (!Number.isFinite(amount) || amount < 0 || amount > 1e12) throw new HttpError("The opening balance must be zero or a positive amount", 422);
  if (amount === 0) {
    if (required) throw new HttpError("The opening balance must be more than zero", 422);
    return null;
  }
  const sideRaw = String(body.openingSide ?? body.side ?? "DR").trim().toUpperCase();
  if (sideRaw !== "DR" && sideRaw !== "CR") throw new HttpError("The opening balance is a debit (DR) or a credit (CR)", 422);
  const dateRaw = String(body.openingDate ?? body.date ?? "").trim();
  let date = businessDay();
  if (dateRaw) {
    const m = /^(\d{4})-(\d{2})-(\d{2})(?:$|T)/.exec(dateRaw);
    const d = m ? new Date(`${m[1]}-${m[2]}-${m[3]}T00:00:00.000Z`) : null;
    if (!m || !d || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== `${m[1]}-${m[2]}-${m[3]}`) {
      throw new HttpError("Enter the opening balance date as a date (YYYY-MM-DD)", 422);
    }
    date = d;
  }
  return { amount, side: sideRaw, date };
}

/** Opening balance journal of a bank / cash ledger: Dr ledger / Cr 3200 (CR: the other way round). Once per ledger. */
export async function postLedgerOpeningTx(tx: Tx, ledger: Account, opening: OpeningInput, user: SessionUser) {
  if (!ledger.isBank && !ledger.isCash) throw new HttpError(`${ledger.code} is not a bank or cash ledger`, 422);
  if (!ledger.isActive) throw new HttpError(`${ledger.code} is inactive`, 409);
  const existing = await tx.journalEntry.findFirst({
    where: { narration: { startsWith: openingNarrationKey(ledger.code) }, status: "POSTED" },
    select: { number: true },
  });
  if (existing) throw new HttpError(`${ledger.code} already has its opening balance (${existing.number}); post an adjusting journal instead`, 409);
  await ensureAccount(ACC.OpeningEquity, tx);
  const lines: JLine[] = opening.side === "DR"
    ? [{ accountCode: ledger.code, debit: opening.amount, notes: "Opening balance" }, { accountCode: ACC.OpeningEquity, credit: opening.amount, notes: ledger.name }]
    : [{ accountCode: ACC.OpeningEquity, debit: opening.amount, notes: ledger.name }, { accountCode: ledger.code, credit: opening.amount, notes: "Opening balance (credit)" }];
  const journal = await postJournal(opening.date, openingNarration(ledger.code, ledger.name), lines, tx);
  await audit(user.email, "OPENING_BALANCE", "Account", ledger.id, tx, {
    userId: user.id,
    details: { amount: opening.amount, side: opening.side, date: opening.date.toISOString().slice(0, 10), journal: journal.number },
  });
  return journal;
}

export async function createBankLedger(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  assertWrite(user);
  const kind = kindOf(body.kind);
  const input = parseAccountInput({ ...body, type: "ASSET", isGroup: false, isActive: true, isBank: kind === "BANK", isCash: kind === "CASH" });
  const opening = parseOpening(body, false);
  const res = await prisma.$transaction(async (tx) => {
    if (!input.code) {
      const code = await suggestLedgerCode(tx, kind);
      if (!code) throw new HttpError("Enter the ledger code (the suggested range is full)", 422);
      input.code = code;
    }
    if (input.parentId === undefined || input.parentId === null) input.parentId = await defaultLedgerParent(tx, kind);
    const ledger = await createAccountTx(tx, input, user);
    const journal = opening ? await postLedgerOpeningTx(tx, ledger, opening, user) : null;
    return { id: ledger.id, code: ledger.code, journalId: journal?.id ?? null, journalNumber: journal?.number ?? null };
  });
  return ok(res);
}

const LEDGER_EDIT_KEYS = ["code", "name", "parentId", "isActive", "description", "bankName", "bankAccountNo", "bankIfsc", "bankBranch"] as const;

export async function updateBankLedger(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  assertWrite(user);
  const picked = Object.fromEntries(LEDGER_EDIT_KEYS.filter((k) => has(body, k)).map((k) => [k, body[k]]));
  const input = parseAccountInput(picked);
  const updated = await prisma.$transaction(async (tx) => {
    const current = await tx.account.findUnique({ where: { id } });
    if (!current || (!current.isBank && !current.isCash)) throw new HttpError("Bank / cash ledger not found", 404);
    return updateAccountTx(tx, id, input, user);
  });
  return ok({ id: updated.id, code: updated.code, isActive: updated.isActive });
}

export async function postLedgerOpening(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  assertWrite(user);
  const opening = parseOpening(body, true) as OpeningInput;
  const journal = await prisma.$transaction(async (tx) => {
    const ledger = await tx.account.findUnique({ where: { id } });
    if (!ledger) throw new HttpError("Bank / cash ledger not found", 404);
    return postLedgerOpeningTx(tx, ledger, opening, user);
  });
  return ok({ id, journalId: journal.id, journalNumber: journal.number });
}

export type BankLedgerRow = {
  id: number;
  code: string;
  name: string;
  kind: LedgerKind;
  isActive: boolean;
  parentId: number | null;
  parent: string | null;
  bankName: string | null;
  bankAccountNo: string | null;
  bankIfsc: string | null;
  bankBranch: string | null;
  description: string | null;
  /** Dr − Cr of posted journals. */
  balance: number;
  postings: number;
  lastMovement: Date | null;
  openingJournal: { id: number; number: string } | null;
  isDefault: boolean;
};

/** Every bank and cash ledger (inactive ones too) with its balance, last movement and opening journal. */
export async function bankLedgerRows(db: DbClient = prisma): Promise<BankLedgerRow[]> {
  const ledgers = await db.account.findMany({
    where: { OR: [{ isBank: true }, { isCash: true }] },
    include: { parent: { select: { code: true, name: true } } },
    orderBy: [{ isCash: "desc" }, { code: "asc" }],
  });
  if (!ledgers.length) return [];
  const ids = ledgers.map((l) => l.id);
  const [sums, counts, openings] = await Promise.all([
    db.journalLine.groupBy({ by: ["accountId"], where: { accountId: { in: ids }, journalEntry: { status: "POSTED" } }, _sum: { debit: true, credit: true } }),
    db.journalLine.groupBy({ by: ["accountId"], where: { accountId: { in: ids } }, _count: { _all: true } }),
    db.journalEntry.findMany({
      where: { status: "POSTED", OR: ledgers.map((l) => ({ narration: { startsWith: openingNarrationKey(l.code) } })) },
      select: { id: true, number: true, narration: true },
      orderBy: { id: "asc" },
    }),
  ]);
  const last = await Promise.all(ledgers.map((l) => db.journalLine.findFirst({
    where: { accountId: l.id, journalEntry: { status: "POSTED" } },
    orderBy: { journalEntry: { date: "desc" } },
    select: { journalEntry: { select: { date: true } } },
  })));
  const sumBy = new Map(sums.map((s) => [s.accountId, r2(Number(s._sum.debit ?? 0) - Number(s._sum.credit ?? 0))]));
  const countBy = new Map(counts.map((c) => [c.accountId, c._count._all]));
  return ledgers.map((l, i) => {
    const opening = openings.find((o) => o.narration?.startsWith(openingNarrationKey(l.code)));
    return {
      id: l.id, code: l.code, name: l.name, kind: l.isCash ? "CASH" : "BANK", isActive: l.isActive, parentId: l.parentId,
      parent: l.parent ? `${l.parent.code} · ${l.parent.name}` : null,
      bankName: l.bankName, bankAccountNo: l.bankAccountNo, bankIfsc: l.bankIfsc, bankBranch: l.bankBranch, description: l.description,
      balance: sumBy.get(l.id) ?? 0, postings: countBy.get(l.id) ?? 0, lastMovement: last[i]?.journalEntry.date ?? null,
      openingJournal: opening ? { id: opening.id, number: opening.number } : null,
      isDefault: l.code === DEFAULT_BANK_CODE || l.code === DEFAULT_CASH_CODE,
    };
  });
}
