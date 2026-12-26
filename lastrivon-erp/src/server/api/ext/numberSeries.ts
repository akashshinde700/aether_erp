import { audit, bad, ok } from "@/lib/api";
import { prisma } from "@/lib/db";
import { seriesPeriods } from "@/lib/numbering";
import {
  DOC_TYPES,
  formatSeriesNumber,
  SERIES_CATALOGUE,
  seriesKey,
  validateSeriesInput,
} from "@/lib/numberingMeta";
import type { RoutePermission } from "@/server/api/rbac";
import type { ApiExtension } from "./types";

/**
 * Round 6 · number series formats (Settings → Number series).
 *
 *   GET    /number-series            every document type with its format, next number and sample   numbering read
 *   PUT    /number-series/:docType   {prefix, fyBased, padding, allowManual}                         ADMIN
 *   DELETE /number-series/:docType   back to the default format (PREFIX-yy-00001)                    ADMIN
 *
 * The counters themselves stay on /numbering (masters.ts): this module only stores the format.
 * Changing the format never rewinds a counter: an FY format counts per financial year from 1, and
 * the calendar format keeps its original key, so switching back carries on where it stopped.
 */
const READ: RoutePermission = { kind: "module", module: "numbering", action: "read" };
const ADMIN: RoutePermission = { kind: "roles", roles: ["ADMIN"], label: "change number series formats" };

const isList = (s: string[]) => s.length === 1 && s[0] === "number-series";
const isOne = (s: string[]) => s.length === 2 && s[0] === "number-series";

export async function numberSeriesView(now: Date = new Date()) {
  const [configs, periods] = await Promise.all([prisma.numberSeries.findMany(), seriesPeriods(prisma, now)]);
  const byType = new Map(configs.map((c) => [c.docType, c]));
  const keys = SERIES_CATALOGUE.flatMap((s) => {
    const c = byType.get(s.docType);
    return [seriesKey(s.docType, c?.fyBased ?? false, c?.fyBased ? periods.fy : periods.calendar)];
  });
  const seqs = await prisma.numberSequence.findMany({ where: { key: { in: keys } } });
  const current = new Map(seqs.map((q) => [q.key, q.current]));
  return {
    periods,
    series: SERIES_CATALOGUE.map((s) => {
      const c = byType.get(s.docType);
      const format = { prefix: c?.prefix ?? s.docType, fyBased: c?.fyBased ?? false, padding: c?.padding ?? 5 };
      const period = format.fyBased ? periods.fy : periods.calendar;
      const used = current.get(seriesKey(s.docType, format.fyBased, period)) ?? 0;
      return {
        docType: s.docType,
        label: s.label,
        group: s.group,
        manualSupported: s.manual === true,
        configured: !!c,
        ...format,
        allowManual: c?.allowManual ?? false,
        lastUsed: used,
        nextSample: formatSeriesNumber(format, period, used + 1),
      };
    }),
  };
}

/**
 * The printed prefix another document type already uses (its configured prefix, else its code), so two
 * series never print the same numbers: credit and debit notes even share one table.
 */
async function prefixOwner(prefix: string, exceptDocType: string): Promise<string | null> {
  const configs = await prisma.numberSeries.findMany({ select: { docType: true, prefix: true } });
  const configured = new Map(configs.map((c) => [c.docType, c.prefix.toUpperCase()]));
  for (const s of SERIES_CATALOGUE) {
    if (s.docType === exceptDocType) continue;
    if ((configured.get(s.docType) ?? s.docType) === prefix.toUpperCase()) return s.label;
  }
  return null;
}

export const numberSeriesExt: ApiExtension = {
  name: "numberSeries",

  permission(method, s) {
    if (method === "GET" && isList(s)) return READ;
    if ((method === "PUT" || method === "DELETE") && isOne(s)) return ADMIN;
    return undefined;
  },

  async get(_req, s) {
    if (!isList(s)) return null;
    return ok(await numberSeriesView());
  },

  post: async () => null,

  async put(_req, s, body, user) {
    if (!isOne(s)) return null;
    const docType = s[1];
    if (!DOC_TYPES.has(docType)) return bad("Unknown document type", 404);
    const periods = await seriesPeriods(prisma);
    const v = validateSeriesInput(body, docType, periods);
    if (!v.ok) return bad(v.error, 422);
    const owner = await prefixOwner(v.value.prefix, docType);
    if (owner) return bad(`The prefix ${v.value.prefix} is already used by ${owner}; choose another`, 409);
    const before = await prisma.numberSeries.findUnique({ where: { docType } });
    await prisma.$transaction(async (tx) => {
      await tx.numberSeries.upsert({ where: { docType }, update: v.value, create: { docType, ...v.value } });
      await audit(user.email, "UPDATE", "NumberSeries", undefined, tx, {
        userId: user.id,
        details: { docType, before: before ? { prefix: before.prefix, fyBased: before.fyBased, padding: before.padding, allowManual: before.allowManual } : null, after: v.value },
      });
    });
    return ok(await numberSeriesView());
  },

  async del(_req, s, user) {
    if (!isOne(s)) return null;
    const docType = s[1];
    if (!DOC_TYPES.has(docType)) return bad("Unknown document type", 404);
    const owner = await prefixOwner(docType, docType);
    if (owner) return bad(`${owner} uses the prefix ${docType}; change it before restoring this default`, 409);
    await prisma.$transaction(async (tx) => {
      const n = await tx.numberSeries.deleteMany({ where: { docType } });
      if (n.count) await audit(user.email, "DELETE", "NumberSeries", undefined, tx, { userId: user.id, details: { docType } });
    });
    return ok(await numberSeriesView());
  },
};
