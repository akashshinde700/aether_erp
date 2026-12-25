/**
 * Quality templates: sampling (fixed / percent / 100 % / simple AQL), reading judgement, the
 * automatic inspection result and template matching. Pure and client-safe (no Prisma, no server
 * imports) so the measurement grid can judge readings live with exactly the server's rules.
 *
 * AQL: single sampling, normal inspection, general inspection level II of ISO 2859-1
 * (IS 2500 Part 1 / ANSI Z1.4), for AQL 1.0, 2.5 and 4.0 only.
 */

/* ───────── enums & labels (mirror the Prisma enums) ───────── */

export const QUALITY_STAGES = ["INCOMING", "IN_PROCESS", "FINAL", "PRE_DISPATCH"] as const;
export type QualityStageKey = (typeof QUALITY_STAGES)[number];
export const STAGE_LABELS: Record<QualityStageKey, string> = {
  INCOMING: "Incoming",
  IN_PROCESS: "In-process",
  FINAL: "Final",
  PRE_DISPATCH: "Pre-dispatch",
};
export const STAGE_HINTS: Record<QualityStageKey, string> = {
  INCOMING: "Goods received from suppliers or subcontractors (GRN)",
  IN_PROCESS: "First-off and patrol checks during an operation",
  FINAL: "Finished parts at the end of a jobcard or production batch",
  PRE_DISPATCH: "Packing, marking and documents before the goods leave",
};

export const SAMPLING_METHODS = ["FIXED", "PERCENT", "FULL", "AQL"] as const;
export type SamplingMethodKey = (typeof SAMPLING_METHODS)[number];
export const SAMPLING_LABELS: Record<SamplingMethodKey, string> = {
  FIXED: "Fixed sample",
  PERCENT: "Percent of lot",
  FULL: "100 % inspection",
  AQL: "AQL (level II)",
};

export const PARAM_KINDS = ["NUMERIC", "PASS_FAIL", "TEXT", "VISUAL"] as const;
export type ParamKindKey = (typeof PARAM_KINDS)[number];
export const PARAM_KIND_LABELS: Record<ParamKindKey, string> = {
  NUMERIC: "Measured value",
  PASS_FAIL: "Pass / fail (gauge)",
  TEXT: "Text / record",
  VISUAL: "Visual check",
};

export const AQL_VALUES = ["1.0", "2.5", "4.0"] as const;
export type AqlValue = (typeof AQL_VALUES)[number];

/** Readings are entered one by one, so a sample this large is the most a grid may hold. */
export const MAX_SAMPLES = 500;
export const MAX_PARAMETERS = 100;

export const NCR_SOURCES = ["INCOMING", "IN_PROCESS", "FINAL", "PRE_DISPATCH", "CUSTOMER_COMPLAINT", "AUDIT", "OTHER"] as const;
export type NcrSourceKey = (typeof NCR_SOURCES)[number];
export const NCR_SOURCE_LABELS: Record<NcrSourceKey, string> = {
  INCOMING: "Incoming inspection",
  IN_PROCESS: "In-process inspection",
  FINAL: "Final inspection",
  PRE_DISPATCH: "Pre-dispatch inspection",
  CUSTOMER_COMPLAINT: "Customer complaint",
  AUDIT: "Internal audit",
  OTHER: "Other",
};

export const NCR_DISPOSITIONS = ["REWORK", "SCRAP", "USE_AS_IS", "RETURN_TO_VENDOR"] as const;
export type NcrDispositionKey = (typeof NCR_DISPOSITIONS)[number];
export const NCR_DISPOSITION_LABELS: Record<NcrDispositionKey, string> = {
  REWORK: "Rework",
  SCRAP: "Scrap",
  USE_AS_IS: "Use as is (concession)",
  RETURN_TO_VENDOR: "Return to vendor",
};

export const NCR_STATUSES = ["OPEN", "IN_PROGRESS", "CLOSED"] as const;
export type NcrStatusKey = (typeof NCR_STATUSES)[number];
export const NCR_STATUS_LABELS: Record<NcrStatusKey, string> = { OPEN: "Open", IN_PROGRESS: "Investigation / CAPA", CLOSED: "Closed" };
export const NCR_STEPS = NCR_STATUSES.map((key) => ({ key, label: NCR_STATUS_LABELS[key] }));

export const DEFECT_TYPES = [
  "Dimensional", "Material / grade", "Surface / finish", "Visual / cosmetic", "Hardness / heat treatment",
  "Functional / leak", "Documentation", "Packing / marking", "Other",
] as const;

export function isQualityStage(v: unknown): v is QualityStageKey {
  return typeof v === "string" && (QUALITY_STAGES as readonly string[]).includes(v);
}

/** Which stage a QC naturally belongs to, from what it is raised against. */
export function stageForSource(refType: string, jobcardStatus?: string | null): QualityStageKey {
  if (refType === "GRN") return "INCOMING";
  if (refType === "PRODUCTION") return "FINAL";
  return jobcardStatus === "COMPLETED" ? "FINAL" : "IN_PROCESS";
}

/** NCR source for an NCR raised from a QC of this stage. */
export function ncrSourceForStage(stage: string | null | undefined): NcrSourceKey {
  return isQualityStage(stage) ? stage : "OTHER";
}

/* ───────── AQL: ISO 2859-1 tables I and II-A (level II, normal, single sampling) ───────── */

/** Table I — sample size code letter by lot size, general inspection level II. */
export const LEVEL_II_CODE_LETTERS: readonly { from: number; to: number; letter: string }[] = [
  { from: 2, to: 8, letter: "A" },
  { from: 9, to: 15, letter: "B" },
  { from: 16, to: 25, letter: "C" },
  { from: 26, to: 50, letter: "D" },
  { from: 51, to: 90, letter: "E" },
  { from: 91, to: 150, letter: "F" },
  { from: 151, to: 280, letter: "G" },
  { from: 281, to: 500, letter: "H" },
  { from: 501, to: 1200, letter: "J" },
  { from: 1201, to: 3200, letter: "K" },
  { from: 3201, to: 10000, letter: "L" },
  { from: 10001, to: 35000, letter: "M" },
  { from: 35001, to: 150000, letter: "N" },
  { from: 150001, to: 500000, letter: "P" },
  { from: 500001, to: Number.POSITIVE_INFINITY, letter: "Q" },
];

export const CODE_LETTERS = ["A", "B", "C", "D", "E", "F", "G", "H", "J", "K", "L", "M", "N", "P", "Q", "R"] as const;

/** Table II-A — sample size for each code letter. */
export const SAMPLE_SIZE_BY_LETTER: Readonly<Record<string, number>> = {
  A: 2, B: 3, C: 5, D: 8, E: 13, F: 20, G: 32, H: 50, J: 80, K: 125, L: 200, M: 315, N: 500, P: 800, Q: 1250, R: 2000,
};

export type AqlCell = number | "down" | "up";

/**
 * Table II-A acceptance numbers (Ac) per code letter A…R; the rejection number is Ac + 1.
 * "down" = use the first plan below the arrow, "up" = the first plan above it (the sample size
 * changes with the plan).
 */
export const ACCEPTANCE_TABLE: Readonly<Record<AqlValue, readonly AqlCell[]>> = {
  "1.0": ["down", "down", "down", "down", 0, "up", "down", 1, 2, 3, 5, 7, 10, 14, 21, "up"],
  "2.5": ["down", "down", 0, "up", "down", 1, 2, 3, 5, 7, 10, 14, 21, "up", "up", "up"],
  "4.0": ["down", 0, "up", "down", 1, 2, 3, 5, 7, 10, 14, 21, "up", "up", "up", "up"],
};

export type AqlPlan = {
  lotSize: number;
  aql: AqlValue;
  /** Code letter for the lot size (Table I). */
  codeLetter: string;
  /** Letter of the plan actually used after following the arrows of Table II-A. */
  planLetter: string;
  /** Sample size of that plan in the table. */
  tableSampleSize: number;
  /** Units to inspect: the table sample size, or the whole lot when the lot is smaller. */
  sampleSize: number;
  ac: number;
  re: number;
  /** The plan's sample is at least the lot size, so every unit is inspected. */
  fullInspection: boolean;
};

/** Lot size in whole units (a lot of 12.5 kg counts as 13 sampling units). */
export function lotUnits(lotQty: number | null | undefined): number | null {
  const n = Number(lotQty);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.max(1, Math.ceil(n - 1e-9));
}

export function aqlCodeLetter(lotSize: number): string {
  const lot = Math.max(1, Math.ceil(lotSize));
  if (lot < 2) return "A";
  return LEVEL_II_CODE_LETTERS.find((r) => lot >= r.from && lot <= r.to)?.letter ?? "Q";
}

export function aqlPlan(lotSize: number, aql: AqlValue): AqlPlan {
  const lot = Math.max(1, Math.ceil(lotSize));
  const codeLetter = aqlCodeLetter(lot);
  const row = ACCEPTANCE_TABLE[aql];
  let i = CODE_LETTERS.indexOf(codeLetter as (typeof CODE_LETTERS)[number]);
  for (let guard = 0; typeof row[i] !== "number" && guard < CODE_LETTERS.length; guard++) {
    i += row[i] === "down" ? 1 : -1;
  }
  const ac = row[i];
  if (typeof ac !== "number") throw new Error(`AQL table has no plan for letter ${codeLetter} at AQL ${aql}`);
  const planLetter = CODE_LETTERS[i];
  const tableSampleSize = SAMPLE_SIZE_BY_LETTER[planLetter];
  const fullInspection = tableSampleSize >= lot;
  return { lotSize: lot, aql, codeLetter, planLetter, tableSampleSize, sampleSize: fullInspection ? lot : tableSampleSize, ac, re: ac + 1, fullInspection };
}

/** "2.5", "II/2.5", "II / 2.5 %", 2.5 → "2.5"; anything outside 1.0 / 2.5 / 4.0 → null. */
export function parseAql(raw: unknown): AqlValue | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).toUpperCase().replace(/%/g, "").replace(/\s+/g, "");
  const m = /^(?:(?:LEVEL)?II[/:-])?(\d+(?:\.\d+)?)$/.exec(s);
  if (!m) return null;
  const v = Number(m[1]);
  return (AQL_VALUES.find((a) => Number(a) === v) as AqlValue | undefined) ?? null;
}

export function formatAqlLevel(aql: AqlValue): string {
  return `II/${aql}`;
}

/* ───────── sampling plan for a template and a lot ───────── */

export type SamplingInput = {
  samplingMethod: string;
  sampleSize?: number | null;
  samplePercent?: number | string | null;
  aqlLevel?: string | null;
};

export type SamplingPlan = {
  method: SamplingMethodKey;
  lotSize: number | null;
  sampleSize: number;
  acceptanceNumber: number;
  rejectionNumber: number;
  fullInspection: boolean;
  aql?: AqlValue;
  codeLetter?: string;
  planLetter?: string;
  /** Sample size the method prescribes (FIXED / PERCENT may be changed by the inspector). */
  adjustable: boolean;
  summary: string;
};

export type PlanResult = { ok: true; plan: SamplingPlan } | { ok: false; error: string };

function fmtN(n: number): string {
  return n.toLocaleString("en-IN");
}

/**
 * How many units to inspect and the acceptance number. FIXED, PERCENT and 100 % plans accept zero
 * non-critical NG readings (c = 0); AQL plans use Ac from Table II-A.
 */
export function samplingPlan(t: SamplingInput, lotQty: number | null | undefined): PlanResult {
  const lot = lotUnits(lotQty);
  const method = (SAMPLING_METHODS as readonly string[]).includes(t.samplingMethod) ? (t.samplingMethod as SamplingMethodKey) : "FIXED";
  const tooBig = (n: number): PlanResult => ({
    ok: false,
    error: `A sample of ${fmtN(n)} units is more than the ${MAX_SAMPLES} readings a grid can hold — use a fixed sample or AQL sampling for this lot`,
  });
  if (method === "FIXED") {
    const fixed = Number(t.sampleSize);
    if (!Number.isInteger(fixed) || fixed < 1) return { ok: false, error: "The template has no fixed sample size" };
    const n = lot ? Math.min(fixed, lot) : fixed;
    if (n > MAX_SAMPLES) return tooBig(n);
    const full = lot !== null && n >= lot;
    return {
      ok: true,
      plan: {
        method, lotSize: lot, sampleSize: n, acceptanceNumber: 0, rejectionNumber: 1, fullInspection: full, adjustable: true,
        summary: `Fixed sample of ${fmtN(fixed)}${full && n < fixed ? ` — whole lot of ${fmtN(n)}` : ""} · accept on 0 NG`,
      },
    };
  }
  if (!lot) return { ok: false, error: "Enter the lot quantity to size the sample" };
  if (method === "PERCENT") {
    const pct = Number(t.samplePercent);
    if (!Number.isFinite(pct) || pct <= 0 || pct > 100) return { ok: false, error: "The template has no valid sample percentage" };
    const n = Math.min(lot, Math.max(1, Math.ceil((lot * pct) / 100 - 1e-9)));
    if (n > MAX_SAMPLES) return tooBig(n);
    return {
      ok: true,
      plan: {
        method, lotSize: lot, sampleSize: n, acceptanceNumber: 0, rejectionNumber: 1, fullInspection: n >= lot, adjustable: true,
        summary: `${pct}% of ${fmtN(lot)} → ${fmtN(n)} sample${n === 1 ? "" : "s"} · accept on 0 NG`,
      },
    };
  }
  if (method === "FULL") {
    if (lot > MAX_SAMPLES) return tooBig(lot);
    return {
      ok: true,
      plan: {
        method, lotSize: lot, sampleSize: lot, acceptanceNumber: 0, rejectionNumber: 1, fullInspection: true, adjustable: false,
        summary: `100% inspection of ${fmtN(lot)} unit${lot === 1 ? "" : "s"} · accept on 0 NG`,
      },
    };
  }
  const aql = parseAql(t.aqlLevel);
  if (!aql) return { ok: false, error: "The template's AQL must be 1.0, 2.5 or 4.0" };
  const p = aqlPlan(lot, aql);
  if (p.sampleSize > MAX_SAMPLES) return tooBig(p.sampleSize);
  const via = p.planLetter !== p.codeLetter ? ` → plan ${p.planLetter}` : "";
  return {
    ok: true,
    plan: {
      method, lotSize: lot, sampleSize: p.sampleSize, acceptanceNumber: p.ac, rejectionNumber: p.re, fullInspection: p.fullInspection,
      aql, codeLetter: p.codeLetter, planLetter: p.planLetter, adjustable: false,
      summary: `AQL ${aql} · level II · lot ${fmtN(lot)} → code ${p.codeLetter}${via}: n = ${fmtN(p.sampleSize)}${p.fullInspection ? " (whole lot)" : ""}, Ac ${p.ac} / Re ${p.re}`,
    },
  };
}

/** One-line description of a template's sampling rule (no lot needed). */
export function samplingRuleText(t: SamplingInput): string {
  switch (t.samplingMethod) {
    case "FIXED": return `Fixed ${t.sampleSize ?? "?"} sample${Number(t.sampleSize) === 1 ? "" : "s"}`;
    case "PERCENT": return `${Number(t.samplePercent ?? 0)}% of lot`;
    case "FULL": return "100% of lot";
    case "AQL": {
      const aql = parseAql(t.aqlLevel);
      return aql ? `AQL ${aql} (level II)` : "AQL (not set)";
    }
    default: return t.samplingMethod;
  }
}

/* ───────── parameters, readings and judgement ───────── */

export type ParamSpec = {
  id: number;
  name: string;
  kind: string;
  unit?: string | null;
  nominal?: number | null;
  minValue?: number | null;
  maxValue?: number | null;
  expectedText?: string | null;
  method?: string | null;
  instrument?: string | null;
  isCritical: boolean;
  isRequired: boolean;
  sequence?: number;
};

export type ReadingInput = { value?: number | null; passFail?: boolean | null; text?: string | null };
export type ReadingResult = "OK" | "NG";

const EPS = 1e-9;

export function outOfLimits(value: number, min: number | null | undefined, max: number | null | undefined): boolean {
  return (min !== null && min !== undefined && value < min - EPS) || (max !== null && max !== undefined && value > max + EPS);
}

function normText(s: string | null | undefined): string {
  return String(s ?? "").trim().replace(/\s+/g, " ").toLowerCase();
}

/** OK / NG for one reading, or null when nothing was recorded for it. */
export function judgeReading(p: ParamSpec, r: ReadingInput): ReadingResult | null {
  switch (p.kind) {
    case "NUMERIC": {
      if (r.value === null || r.value === undefined || !Number.isFinite(r.value)) return null;
      return outOfLimits(r.value, p.minValue, p.maxValue) ? "NG" : "OK";
    }
    case "PASS_FAIL":
    case "VISUAL":
      if (r.passFail === null || r.passFail === undefined) return null;
      return r.passFail ? "OK" : "NG";
    case "TEXT": {
      const text = normText(r.text);
      if (!text) return r.passFail === false ? "NG" : null;
      if (r.passFail === false) return "NG";
      if (p.expectedText && normText(p.expectedText) && text !== normText(p.expectedText)) return "NG";
      return "OK";
    }
    default:
      return null;
  }
}

/** Parse what an inspector typed into a numeric cell; null for blank, NaN for garbage. */
export function parseReading(raw: string | number | null | undefined): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : Number.NaN;
  const s = raw.trim();
  if (!s) return null;
  if (!/^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(s)) return Number.NaN;
  return Number(s);
}

/** Up to four decimals, Indian grouping, no trailing zeros. */
export function fmtSpecNum(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "";
  return Number(n).toLocaleString("en-IN", { maximumFractionDigits: 4 });
}

function decimalsOf(n: number): number {
  const s = String(n);
  const i = s.indexOf(".");
  return i < 0 ? 0 : Math.min(4, s.length - i - 1);
}

/** Human specification, e.g. "50 ± 0.1 mm", "49.9 – 50.1 mm", "≤ 3.2 µm", "No burrs or dents". */
export function specText(p: Pick<ParamSpec, "kind" | "unit" | "nominal" | "minValue" | "maxValue" | "expectedText">): string {
  const unit = p.unit ? ` ${p.unit}` : "";
  if (p.kind === "NUMERIC") {
    const { nominal, minValue: min, maxValue: max } = p;
    const has = (v: number | null | undefined): v is number => v !== null && v !== undefined && Number.isFinite(v);
    if (has(min) && has(max)) {
      if (has(nominal)) {
        const plus = max - nominal;
        const minus = nominal - min;
        const places = Math.max(decimalsOf(nominal), decimalsOf(min), decimalsOf(max));
        const f = (v: number) => Number(v.toFixed(places)).toLocaleString("en-IN", { maximumFractionDigits: 4 });
        if (Math.abs(plus - minus) < 1e-9 && plus >= 0) return `${f(nominal)} ± ${f(plus)}${unit}`;
        return `${f(nominal)} (+${f(plus)} / −${f(minus)})${unit}`;
      }
      return `${fmtSpecNum(min)} – ${fmtSpecNum(max)}${unit}`;
    }
    if (has(min)) return `≥ ${fmtSpecNum(min)}${unit}`;
    if (has(max)) return `≤ ${fmtSpecNum(max)}${unit}`;
    if (has(nominal)) return `Nominal ${fmtSpecNum(nominal)}${unit} (record)`;
    return "Record value";
  }
  if (p.kind === "TEXT") return p.expectedText ? `= ${p.expectedText}` : "Record";
  if (p.kind === "VISUAL") return p.expectedText || "Visually acceptable";
  return p.expectedText || "Pass (OK)";
}

/* ───────── inspection evaluation ───────── */

export type ReadingRecord = { parameterId: number; sampleNo: number; result: ReadingResult };
export type CellRef = { parameterId: number; name: string; sampleNo: number };

export type Evaluation = {
  /** PASS / FAIL as soon as the readings decide it, INCOMPLETE while required readings are missing. */
  autoResult: "PASS" | "FAIL" | "INCOMPLETE";
  complete: boolean;
  sampleSize: number;
  acceptanceNumber: number;
  expectedReadings: number;
  recordedReadings: number;
  missingCount: number;
  /** The first missing required readings (at most 25). */
  missing: CellRef[];
  criticalNg: CellRef[];
  /** Number of NG readings on non-critical parameters (nonconformities). */
  nonCriticalNg: number;
  /** Samples with at least one NG reading. */
  ngSamples: number;
  perParameter: Record<number, { ok: number; ng: number; recorded: number }>;
  reasons: string[];
};

/**
 * Automatic result: any NG on a critical parameter fails the lot; otherwise the lot fails when the
 * count of NG readings on non-critical parameters is above the acceptance number. A lot passes only
 * when every required reading is recorded.
 */
export function evaluateReadings(params: ParamSpec[], readings: ReadingRecord[], sampleSize: number, acceptanceNumber: number): Evaluation {
  const byId = new Map(params.map((p) => [p.id, p]));
  const cell = new Map<string, ReadingResult>();
  for (const r of readings) {
    if (!byId.has(r.parameterId) || r.sampleNo < 1 || r.sampleNo > sampleSize) continue;
    cell.set(`${r.parameterId}:${r.sampleNo}`, r.result);
  }
  const perParameter: Evaluation["perParameter"] = {};
  const missing: CellRef[] = [];
  const criticalNg: CellRef[] = [];
  const ngSampleSet = new Set<number>();
  let missingCount = 0;
  let nonCriticalNg = 0;
  let expected = 0;
  const ordered = [...params].sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0) || a.id - b.id);
  for (const p of ordered) {
    const stat = { ok: 0, ng: 0, recorded: 0 };
    for (let s = 1; s <= sampleSize; s++) {
      const res = cell.get(`${p.id}:${s}`);
      if (p.isRequired) expected += 1;
      if (!res) {
        if (p.isRequired) {
          missingCount += 1;
          if (missing.length < 25) missing.push({ parameterId: p.id, name: p.name, sampleNo: s });
        }
        continue;
      }
      stat.recorded += 1;
      if (res === "OK") stat.ok += 1;
      else {
        stat.ng += 1;
        ngSampleSet.add(s);
        if (p.isCritical) criticalNg.push({ parameterId: p.id, name: p.name, sampleNo: s });
        else nonCriticalNg += 1;
      }
    }
    perParameter[p.id] = stat;
  }
  const recordedReadings = [...cell.keys()].length;
  const reasons: string[] = [];
  let autoResult: Evaluation["autoResult"];
  if (criticalNg.length) {
    autoResult = "FAIL";
    const first = criticalNg.slice(0, 3).map((c) => `${c.name} (sample ${c.sampleNo})`).join(", ");
    reasons.push(`Critical parameter NG: ${first}${criticalNg.length > 3 ? ` and ${criticalNg.length - 3} more` : ""}`);
  } else if (nonCriticalNg > acceptanceNumber) {
    autoResult = "FAIL";
    reasons.push(`${nonCriticalNg} non-critical NG reading${nonCriticalNg === 1 ? "" : "s"} — more than the acceptance number ${acceptanceNumber}`);
  } else if (missingCount > 0) {
    autoResult = "INCOMPLETE";
    reasons.push(`${missingCount} required reading${missingCount === 1 ? " is" : "s are"} still missing`);
  } else {
    autoResult = "PASS";
    reasons.push(nonCriticalNg
      ? `${nonCriticalNg} non-critical NG reading${nonCriticalNg === 1 ? "" : "s"}, within the acceptance number ${acceptanceNumber}`
      : "All readings within specification");
  }
  if (autoResult === "FAIL" && missingCount > 0) reasons.push(`${missingCount} required reading${missingCount === 1 ? " was" : "s were"} not taken`);
  return {
    autoResult, complete: missingCount === 0, sampleSize, acceptanceNumber, expectedReadings: expected, recordedReadings,
    missingCount, missing, criticalNg, nonCriticalNg, ngSamples: ngSampleSet.size, perParameter, reasons,
  };
}

/** One-cell summary of a parameter's readings for the per-parameter QC line and print. */
export function readingSummary(
  p: Pick<ParamSpec, "kind" | "unit">,
  values: { sampleNo: number; numericValue?: number | null; passFail?: boolean | null; textValue?: string | null; result: ReadingResult }[],
): string {
  if (!values.length) return "Not recorded";
  const sorted = [...values].sort((a, b) => a.sampleNo - b.sampleNo);
  const ng = sorted.filter((v) => v.result === "NG").length;
  if (p.kind === "NUMERIC") {
    const nums = sorted.map((v) => Number(v.numericValue)).filter((n) => Number.isFinite(n));
    if (!nums.length) return "Not recorded";
    const unit = p.unit ? ` ${p.unit}` : "";
    const base = nums.length <= 6
      ? nums.map(fmtSpecNum).join(", ") + unit
      : `min ${fmtSpecNum(Math.min(...nums))} · max ${fmtSpecNum(Math.max(...nums))}${unit} (n=${nums.length})`;
    return ng ? `${base} · ${ng} NG` : base;
  }
  if (p.kind === "TEXT") {
    const texts = [...new Set(sorted.map((v) => (v.textValue ?? "").trim()).filter(Boolean))];
    const base = texts.slice(0, 4).join(", ") + (texts.length > 4 ? ` +${texts.length - 4}` : "");
    return (ng ? `${base} · ${ng} NG` : base) || "Not recorded";
  }
  return `${sorted.length - ng} OK${ng ? `, ${ng} NG` : ""}`;
}

/* ───────── template matching ───────── */

export type MatchableTemplate = {
  id: number;
  stage: string;
  itemId: number | null;
  categoryId: number | null;
  processId: number | null;
  isActive: boolean;
  updatedAt: Date | string;
};

export type MatchContext = {
  stage?: string | null;
  itemId?: number | null;
  /** Category of the item (looked up by the caller). */
  categoryId?: number | null;
  processId?: number | null;
};

export type MatchedBy = "item" | "process" | "category" | "stage";
export type TemplateMatch<T> = { template: T; score: number; matchedBy: MatchedBy };

export const MATCHED_BY_LABELS: Record<MatchedBy, string> = {
  item: "Item-specific template",
  process: "Template for this process",
  category: "Template for the item's category",
  stage: "General template for this stage",
};

/**
 * Active templates that apply, most specific first: item > process > category > stage default.
 * A template scoped to an item, category or process only applies when that scope matches.
 * Ties go to the most recently revised template, then the newest.
 */
export function rankTemplates<T extends MatchableTemplate>(templates: T[], ctx: MatchContext): TemplateMatch<T>[] {
  const out: TemplateMatch<T>[] = [];
  for (const t of templates) {
    if (!t.isActive) continue;
    if (ctx.stage && t.stage !== ctx.stage) continue;
    if (t.itemId !== null && t.itemId !== (ctx.itemId ?? null)) continue;
    if (t.categoryId !== null && t.categoryId !== (ctx.categoryId ?? null)) continue;
    if (t.processId !== null && t.processId !== (ctx.processId ?? null)) continue;
    let score = 1;
    let matchedBy: MatchedBy = "stage";
    if (t.categoryId !== null) { score += 20; matchedBy = "category"; }
    if (t.processId !== null) { score += 40; matchedBy = "process"; }
    if (t.itemId !== null) { score += 100; matchedBy = "item"; }
    out.push({ template: t, score, matchedBy });
  }
  const time = (d: Date | string) => new Date(d).getTime() || 0;
  return out.sort((a, b) => b.score - a.score || time(b.template.updatedAt) - time(a.template.updatedAt) || b.template.id - a.template.id);
}

/* ───────── NCR helpers ───────── */

/** What is still needed before an NCR may be closed. */
export function ncrCloseBlockers(n: { disposition?: string | null; rootCause?: string | null; correctiveAction?: string | null }): string[] {
  const out: string[] = [];
  if (!n.disposition) out.push("a disposition");
  if (!n.rootCause?.trim()) out.push("the root cause");
  if (!n.correctiveAction?.trim()) out.push("the corrective action");
  return out;
}

/** Days between two dates (whole days, never negative). */
export function ageDays(from: Date | string, to: Date | string = new Date()): number {
  const ms = new Date(to).getTime() - new Date(from).getTime();
  return Number.isFinite(ms) ? Math.max(0, Math.floor(ms / 86_400_000)) : 0;
}
