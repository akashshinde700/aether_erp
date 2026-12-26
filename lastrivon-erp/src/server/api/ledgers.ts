import { prisma, type DbClient } from "@/lib/db";
import { HttpError, optionalStr, posInt } from "@/lib/api";
import { defaultLedgerCode, isCashMode, type LedgerOption } from "@/lib/banking";

/**
 * Round 6 · bank and cash ledgers: which ledger a receipt / payment moves money through, and the
 * cheque and bank-charge fields every receipt and payment form sends. Shared by the payment flows
 * (./banking), vendor-bill payments (actions.ts) and party advances (./advances).
 */

export type ResolvedLedger = { id: number | null; code: string; name: string };

const LEDGER_SELECT = { id: true, code: true, name: true, isBank: true, isCash: true, bankName: true, bankAccountNo: true } as const;

/** Active, postable bank and cash ledgers (Account.isBank / isCash), cash first then by code. */
export async function listLedgers(db: DbClient = prisma): Promise<LedgerOption[]> {
  const rows = await db.account.findMany({
    where: { isActive: true, isGroup: false, OR: [{ isBank: true }, { isCash: true }] },
    select: LEDGER_SELECT,
    orderBy: { code: "asc" },
  });
  return rows;
}

/**
 * The ledger for `mode`: the chosen `accountId` (an active, postable bank ledger — a cash ledger
 * for CASH), else the round-1 default (Cash 1005 for CASH, Bank 1200 otherwise). A missing default
 * is left to postJournal ("Chart of accounts missing code …"), exactly as before.
 */
export async function resolveLedger(db: DbClient, input: { accountId?: number | null; mode: string }): Promise<ResolvedLedger> {
  const cash = isCashMode(input.mode);
  if (input.accountId) {
    const a = await db.account.findUnique({ where: { id: input.accountId } });
    if (!a) throw new HttpError("The bank / cash ledger was not found", 422);
    if (a.isGroup || !a.isActive) throw new HttpError(`${a.code} ${a.name} is not an active postable ledger`, 422);
    if (cash && !a.isCash) throw new HttpError(`${a.code} ${a.name} is not a cash ledger: cash moves through a cash ledger`, 422);
    if (!cash && !a.isBank) throw new HttpError(`${a.code} ${a.name} is not a bank ledger: choose a bank ledger for ${input.mode}`, 422);
    return { id: a.id, code: a.code, name: a.name };
  }
  const code = defaultLedgerCode(input.mode);
  const a = await db.account.findUnique({ where: { code }, select: { id: true, code: true, name: true } });
  return a ? { id: a.id, code: a.code, name: a.name } : { id: null, code, name: code };
}

export type BankFields = {
  accountId: number | null;
  chequeNo: string | null;
  chequeDate: Date | null;
  bankCharges: number;
};

const MAX_CHARGES = 1_000_000;

/** Ledger, cheque and bank-charge fields of a receipt / payment request (all optional). */
export function parseBankFields(body: Record<string, unknown>, mode: string): BankFields {
  const rawAccount = body.accountId ?? body.ledgerId;
  const given = rawAccount !== undefined && rawAccount !== null && rawAccount !== "";
  const accountId = given ? posInt(rawAccount) : null;
  if (given && !accountId) throw new HttpError("Invalid bank / cash ledger", 422);
  const chequeNo = optionalStr(body.chequeNo);
  if (chequeNo && chequeNo.length > 30) throw new HttpError("The cheque number must be at most 30 characters", 422);
  let chequeDate: Date | null = null;
  const rawDate = body.chequeDate;
  if (rawDate !== undefined && rawDate !== null && rawDate !== "") {
    const s = String(rawDate).trim();
    const m = /^(\d{4})-(\d{2})-(\d{2})(?:$|T)/.exec(s);
    const d = m ? new Date(`${m[1]}-${m[2]}-${m[3]}T00:00:00.000Z`) : null;
    if (!m || !d || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== `${m[1]}-${m[2]}-${m[3]}`) {
      throw new HttpError("Enter the cheque date as a date (YYYY-MM-DD)", 422);
    }
    chequeDate = d;
  }
  const rawCharges = body.bankCharges;
  const bankCharges = rawCharges === undefined || rawCharges === null || rawCharges === "" ? 0 : Number(rawCharges);
  if (!Number.isFinite(bankCharges) || bankCharges < 0 || bankCharges > MAX_CHARGES) {
    throw new HttpError("Bank charges must be zero or a positive amount", 422);
  }
  const charges = Math.round(bankCharges * 100) / 100;
  if (charges > 0 && isCashMode(mode)) throw new HttpError("A cash receipt or payment carries no bank charges", 422);
  if ((chequeNo || chequeDate) && mode !== "CHEQUE") throw new HttpError("Cheque details apply only to the CHEQUE mode", 422);
  return { accountId, chequeNo, chequeDate, bankCharges: charges };
}
