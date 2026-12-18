type ClassValue = string | number | boolean | null | undefined | readonly ClassValue[];

function pushClasses(out: string[], value: ClassValue): void {
  if (!value || value === true) return;
  if (typeof value === "string" || typeof value === "number") {
    out.push(String(value));
    return;
  }
  for (const item of value) pushClasses(out, item);
}

export function clsx(...args: ClassValue[]): string {
  const out: string[] = [];
  for (const arg of args) pushClasses(out, arg);
  return out.join(" ");
}
