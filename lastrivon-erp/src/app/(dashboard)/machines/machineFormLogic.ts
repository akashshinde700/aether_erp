/*
 * Round 3 · C7 machinesMaster: the machine form's pure rules (client-safe, no React, unit-tested in
 * tests/machines-master.test.ts): inline validation and the request body.
 *
 * An edit sends only the fields that changed (PUT /machines/:id is a partial update). A value saved
 * before round 3 — a code outside today's code pattern, a name or notes longer than today's limits —
 * therefore never blocks correcting another field; the server checks the fields it receives.
 */

export type MachineFormValues = {
  code: string;
  name: string;
  machineType: string;
  make: string;
  model: string;
  serialNo: string;
  capacity: string;
  hourRate: string;
  installedOn: string;
  departmentId: string;
  workCenterId: string;
  notes: string;
};

export type MachineFormLimits = {
  code: number; name: number; machineType: number; make: number; model: number; serialNo: number; capacity: number; notes: number;
  maxHourRate: number; earliestInstallDay: string;
};

export type MachineFormProblems = Partial<Record<keyof MachineFormValues, string>>;

/** Same rule as the server (machinesMaster.ts CODE_PATTERN). */
export const MACHINE_CODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ._/-]*$/;

/** The JSON body of POST /api/machines and PUT /api/machines/:id. */
export type MachineBody = {
  code: string;
  name: string;
  machineType: string | null;
  make: string | null;
  model: string | null;
  serialNo: string | null;
  capacity: string | null;
  hourRate: number | null;
  installedOn: string | null;
  departmentId: number | null;
  workCenterId: number | null;
  notes: string | null;
};

const text = (s: string) => s.trim() || null;

/**
 * Inline problems of the form, keyed by field. The code pattern is checked for a new code only:
 * an edit that keeps the stored code (even one from before the pattern existed) is fine.
 */
export function validateMachineForm(
  v: MachineFormValues,
  mode: "create" | "edit",
  today: string,
  limits: MachineFormLimits,
  initial?: MachineFormValues,
): MachineFormProblems {
  const p: MachineFormProblems = {};
  const code = v.code.trim();
  const codeChanged = mode === "create" || code !== (initial?.code ?? "").trim();
  if (mode === "edit" && !code) p.code = "Code cannot be empty.";
  else if (code && codeChanged && !MACHINE_CODE_PATTERN.test(code)) p.code = "Use letters, digits, spaces and . _ / - (start with a letter or digit).";
  if (!v.name.trim()) p.name = "Machine name is required.";
  const rate = v.hourRate.trim();
  if (rate) {
    const n = Number(rate);
    if (!Number.isFinite(n)) p.hourRate = "Enter a number.";
    else if (n < 0) p.hourRate = "The rate cannot be negative.";
    else if (n > limits.maxHourRate) p.hourRate = `At most ₹${limits.maxHourRate.toLocaleString("en-IN")} per hour.`;
  }
  if (v.installedOn) {
    if (v.installedOn > today) p.installedOn = "The installation date cannot be in the future.";
    else if (v.installedOn < limits.earliestInstallDay) p.installedOn = "The installation date cannot be before 1950.";
  }
  return p;
}

/** Every field of the form as the API expects it (trimmed text, blank → null, numbers). */
export function machineFormBody(v: MachineFormValues): MachineBody {
  const rate = v.hourRate.trim();
  return {
    code: v.code.trim(),
    name: v.name.trim(),
    machineType: text(v.machineType),
    make: text(v.make),
    model: text(v.model),
    serialNo: text(v.serialNo),
    capacity: text(v.capacity),
    hourRate: rate === "" ? null : Number(rate),
    installedOn: v.installedOn.trim() || null,
    departmentId: v.departmentId ? Number(v.departmentId) : null,
    workCenterId: v.workCenterId ? Number(v.workCenterId) : null,
    notes: text(v.notes),
  };
}

/** Create: the whole body. Edit: only the fields whose value differs from what the form opened with. */
export function machineFormPayload(mode: "create" | "edit", v: MachineFormValues, initial: MachineFormValues): Partial<MachineBody> {
  const body = machineFormBody(v);
  if (mode === "create") return body;
  const before = machineFormBody(initial);
  const out: Partial<MachineBody> = {};
  for (const key of Object.keys(body) as (keyof MachineBody)[]) {
    if (body[key] !== before[key]) (out as Record<string, unknown>)[key] = body[key];
  }
  return out;
}
