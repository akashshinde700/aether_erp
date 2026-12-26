import { bad, ok, posInt } from "@/lib/api";
import { can } from "@/lib/permissions";
import type { ApiExtension } from "./types";
import {
  accountTree, bankLedgerRows, createAccount, createBankLedger, ledgerParentGroups, postLedgerOpening, suggestLedgerCode, updateAccount,
  updateBankLedger,
} from "../chartOfAccounts";
import { listLedgers } from "../ledgers";
import { loadPayment } from "../banking";
import { dayBook } from "../dayBook";
import { prisma } from "@/lib/db";

const accountsRead = { kind: "module", module: "accounts", action: "read" } as const;
const accountsWrite = { kind: "module", module: "accounts", action: "write" } as const;
const paymentsRead = { kind: "module", module: "payments", action: "read" } as const;
const reportsRead = { kind: "module", module: "reports", action: "read" } as const;

/**
 * Round 6 · chart of accounts, bank / cash ledgers, payment vouchers and the day book.
 *
 *   GET  /accounts/tree                 the chart of accounts with balances and group roll-ups
 *   POST /accounts                      create an account                 (accounts write)
 *   PUT  /accounts/:id                  edit an account                   (accounts write)
 *   GET  /bank-accounts                 bank and cash ledgers with balances (accounts read)
 *   GET  /bank-accounts/options         active bank / cash ledgers for payment forms (payments read)
 *   POST /bank-accounts                 create a bank / cash ledger (+ opening balance)
 *   PUT  /bank-accounts/:id             edit a bank / cash ledger
 *   POST /bank-accounts/:id/opening     post its opening balance journal
 *   GET  /payments/:id                  one receipt / payment with allocations, journal and advance
 *   GET  /reports/day-book              journals in date order (?from&to&type&format=csv)
 *
 * The bare GET /accounts list stays with the masters handlers.
 */
export const bankingExt: ApiExtension = {
  name: "banking",

  permission(method, segments) {
    const [a, b, c, d] = segments;
    if (a === "accounts") {
      if (method === "GET" && b === "tree" && !c) return accountsRead;
      if (method === "POST" && !b) return accountsWrite;
      if (method === "PUT" && posInt(b) && !c) return accountsWrite;
      return undefined;
    }
    if (a === "bank-accounts") {
      if (method === "GET" && !b) return accountsRead;
      if (method === "GET" && b === "options" && !c) return paymentsRead;
      if (method === "POST" && !b) return accountsWrite;
      if (method === "POST" && posInt(b) && c === "opening" && !d) return accountsWrite;
      if (method === "PUT" && posInt(b) && !c) return accountsWrite;
      return undefined;
    }
    if (a === "payments" && method === "GET" && posInt(b) && !c) return paymentsRead;
    if (a === "reports" && b === "day-book" && !c && method === "GET") return reportsRead;
    return undefined;
  },

  async get(req, segments, user) {
    const [a, b, c] = segments;
    if (a === "accounts" && b === "tree" && !c) return ok({ rows: await accountTree() });
    if (a === "bank-accounts" && !b) {
      const [rows, groups, nextBank, nextCash] = await Promise.all([
        bankLedgerRows(), ledgerParentGroups(), suggestLedgerCode(prisma, "BANK"), suggestLedgerCode(prisma, "CASH"),
      ]);
      return ok({ rows, groups, suggestedCodes: { BANK: nextBank, CASH: nextCash }, canWrite: can(user.role, "accounts", "write") });
    }
    if (a === "bank-accounts" && b === "options" && !c) return ok({ rows: await listLedgers() });
    if (a === "payments" && posInt(b) && !c) {
      const payment = await loadPayment(posInt(b) as number);
      return payment ? ok(payment) : bad("Payment not found", 404);
    }
    if (a === "reports" && b === "day-book" && !c) return dayBook(req, user);
    return null;
  },

  async post(_req, segments, body, user) {
    const [a, b, c, d] = segments;
    if (a === "accounts" && !b) return createAccount(body, user);
    if (a === "bank-accounts" && !b) return createBankLedger(body, user);
    const id = posInt(b);
    if (a === "bank-accounts" && id && c === "opening" && !d) return postLedgerOpening(id, body, user);
    return null;
  },

  async put(_req, segments, body, user) {
    const [a, b, c] = segments;
    const id = posInt(b);
    if (!id || c) return null;
    if (a === "accounts") return updateAccount(id, body, user);
    if (a === "bank-accounts") return updateBankLedger(id, body, user);
    return null;
  },
};
