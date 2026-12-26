/**
 * Round 6 banking — shared constants and pure helpers (client + server safe, no database access).
 *
 * Payment modes: the round-1 values (CASH, BANK, UPI, CHEQUE) stay valid; NEFT, RTGS, IMPS and CARD
 * are bank transfers of their own name. CASH moves money through a cash ledger (Account.isCash),
 * every other mode through a bank ledger (Account.isBank). Without a chosen ledger a payment keeps
 * the round-1 default: Cash in Hand (1005) for CASH, Bank (1200) for anything else.
 *
 * Bank charges: a receipt credits the party with the gross amount, the bank keeps the charges
 * (Dr bank ledger amount − charges, Dr Bank Charges); a payment debits the party with the amount and
 * the bank takes amount + charges out of the ledger. Cash moves carry no bank charges.
 */

export const PAYMENT_MODE_VALUES = ["CASH", "CHEQUE", "NEFT", "RTGS", "IMPS", "UPI", "CARD", "BANK"] as const;
export type PaymentMode = (typeof PAYMENT_MODE_VALUES)[number];

export const PAYMENT_MODES: readonly { value: PaymentMode; label: string }[] = [
  { value: "NEFT", label: "NEFT" },
  { value: "RTGS", label: "RTGS" },
  { value: "IMPS", label: "IMPS" },
  { value: "UPI", label: "UPI" },
  { value: "CHEQUE", label: "Cheque" },
  { value: "CARD", label: "Card" },
  { value: "BANK", label: "Bank transfer (other)" },
  { value: "CASH", label: "Cash" },
];

export function paymentModeLabel(mode: string | null | undefined): string {
  if (!mode) return "-";
  if (mode === "TDS") return "TDS deduction";
  return PAYMENT_MODES.find((m) => m.value === mode)?.label ?? mode;
}

export const isCashMode = (mode: string | null | undefined): boolean => mode === "CASH";

/** Round-1 default ledgers (lib/journal ACC.Cash / ACC.Bank). */
export const DEFAULT_CASH_CODE = "1005";
export const DEFAULT_BANK_CODE = "1200";
/** Expense ledger the bank charges are booked to (created on first use). */
export const BANK_CHARGES_CODE = "5720";

export const defaultLedgerCode = (mode: string | null | undefined): string => (isCashMode(mode) ? DEFAULT_CASH_CODE : DEFAULT_BANK_CODE);

/** The party-advance mode (BANK | UPI | CHEQUE | CASH) a payment mode maps to. */
export function advanceModeOf(mode: string | null | undefined): "BANK" | "UPI" | "CHEQUE" | "CASH" {
  if (mode === "CASH" || mode === "UPI" || mode === "CHEQUE") return mode;
  return "BANK";
}

/** A bank or cash ledger a receipt / payment can move money through (forms and pickers). */
export type LedgerOption = {
  id: number;
  code: string;
  name: string;
  isBank: boolean;
  isCash: boolean;
  bankName: string | null;
  bankAccountNo: string | null;
};

/** Ledgers that fit a mode: cash ledgers for CASH, bank ledgers otherwise. */
export function ledgersForMode<T extends { isBank: boolean; isCash: boolean }>(ledgers: readonly T[], mode: string): T[] {
  return ledgers.filter((l) => (isCashMode(mode) ? l.isCash : l.isBank));
}

/** The ledger a form preselects for a mode: the default code when it is offered, else the first one. */
export function defaultLedgerFor<T extends { code: string; isBank: boolean; isCash: boolean }>(ledgers: readonly T[], mode: string): T | null {
  const fit = ledgersForMode(ledgers, mode);
  return fit.find((l) => l.code === defaultLedgerCode(mode)) ?? fit[0] ?? null;
}

export function ledgerLabel(l: { code: string; name: string; bankAccountNo?: string | null }): string {
  const acct = l.bankAccountNo ? ` · A/C …${l.bankAccountNo.slice(-4)}` : "";
  return `${l.code} · ${l.name}${acct}`;
}

const r2 = (n: number) => Math.round(n * 100) / 100;

/** Net of a ledger as Dr − Cr, shown as "₹x Dr" / "₹x Cr" (zero: "₹0.00"). */
export function drCrLabel(net: number, fmt: (n: number) => string): string {
  const v = r2(net);
  if (Math.abs(v) < 0.005) return fmt(0);
  return `${fmt(Math.abs(v))} ${v > 0 ? "Dr" : "Cr"}`;
}

/** Account types whose natural balance is a debit. */
export const DEBIT_NATURE_TYPES = ["ASSET", "EXPENSE"] as const;

export const ACCOUNT_TYPE_VALUES = ["ASSET", "LIABILITY", "EQUITY", "INCOME", "EXPENSE"] as const;
export type AccountTypeValue = (typeof ACCOUNT_TYPE_VALUES)[number];

export const ACCOUNT_TYPE_LABELS: Record<AccountTypeValue, string> = {
  ASSET: "Asset",
  LIABILITY: "Liability",
  EQUITY: "Equity",
  INCOME: "Income",
  EXPENSE: "Expense",
};

/** Account code: 1–20 letters, digits, dots or dashes, starting with a letter or digit. */
export const ACCOUNT_CODE_REGEX = /^[0-9A-Za-z][0-9A-Za-z.-]{0,19}$/;

/* ───────── day book voucher types ───────── */

export const VOUCHER_TYPES = [
  "RECEIPT", "PAYMENT", "CONTRA", "SALES", "PURCHASE", "NOTE", "STOCK", "ADVANCE", "TDS", "EXPENSE", "OPENING", "JOURNAL", "OTHER",
] as const;
export type VoucherType = (typeof VOUCHER_TYPES)[number];

export const VOUCHER_TYPE_LABELS: Record<VoucherType, string> = {
  RECEIPT: "Receipt",
  PAYMENT: "Payment",
  CONTRA: "Contra",
  SALES: "Sales",
  PURCHASE: "Purchase",
  NOTE: "Credit / debit note",
  STOCK: "Stock",
  ADVANCE: "Advance",
  TDS: "TDS",
  EXPENSE: "Expense",
  OPENING: "Opening balance",
  JOURNAL: "Journal",
  OTHER: "Other",
};

export function parseVoucherType(v: unknown): VoucherType | null {
  const s = String(Array.isArray(v) ? v[0] : v ?? "").trim().toUpperCase();
  return (VOUCHER_TYPES as readonly string[]).includes(s) ? (s as VoucherType) : null;
}

/** Narration of a bank / cash ledger's opening balance journal (also how it is found again). */
export const openingNarration = (code: string, name: string) => `Opening balance ${code} · ${name}`;
export const openingNarrationKey = (code: string) => `Opening balance ${code} · `;

/* ───────── payment-form ledger fields ───────── */

/** The mode / ledger / cheque / bank-charges part of a receipt or payment form (strings as typed). */
export type LedgerFieldsValue = {
  mode: string;
  /** Account id of the chosen ledger, "" for the default ledger of the mode. */
  accountId: string;
  chequeNo: string;
  chequeDate: string;
  bankCharges: string;
};

export function initialLedgerFields(ledgers: readonly LedgerOption[], mode = "NEFT"): LedgerFieldsValue {
  const l = defaultLedgerFor(ledgers, mode);
  return { mode, accountId: l ? String(l.id) : "", chequeNo: "", chequeDate: "", bankCharges: "" };
}

/** The bank charges typed in, as a number (0 for cash or blank). */
export function bankChargesOf(v: LedgerFieldsValue): number {
  if (isCashMode(v.mode)) return 0;
  const n = r2(Number(v.bankCharges));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** The request-body fields of a ledger-fields value: cheque details only for CHEQUE, charges never for CASH. */
export function ledgerPayload(v: LedgerFieldsValue): {
  mode: string; accountId?: number; chequeNo?: string; chequeDate?: string; bankCharges?: number;
} {
  const out: { mode: string; accountId?: number; chequeNo?: string; chequeDate?: string; bankCharges?: number } = { mode: v.mode };
  const id = Number(v.accountId);
  if (Number.isInteger(id) && id > 0) out.accountId = id;
  if (v.mode === "CHEQUE") {
    if (v.chequeNo.trim()) out.chequeNo = v.chequeNo.trim();
    if (v.chequeDate) out.chequeDate = v.chequeDate;
  }
  const charges = bankChargesOf(v);
  if (charges > 0) out.bankCharges = charges;
  return out;
}
