/**
 * Amount in words, Indian convention (crore / lakh) — used on printed GST
 * invoices: "Rupees One Lakh Two Thousand Five Hundred Only".
 * Supports negatives, arbitrary magnitudes (>= 100 Crore), and clean rounding
 * of fractional paise (e.g. 99.999 -> "Rupees One Hundred Only").
 */
const ONES = [
  "", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine",
  "Ten", "Eleven", "Twelve", "Thirteen", "Fourteen", "Fifteen", "Sixteen",
  "Seventeen", "Eighteen", "Nineteen",
];
const TENS = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];

function twoDigits(n: number): string {
  if (n < 20) return ONES[n] ?? "";
  const t = TENS[Math.floor(n / 10)] ?? "";
  const o = ONES[n % 10] ?? "";
  return t + (o ? " " + o : "");
}

function positiveIntInWords(value: number): string {
  let n = Math.floor(value);
  if (n === 0) return "Zero";
  const parts: string[] = [];
  const crore = Math.floor(n / 10_000_000);
  n %= 10_000_000;
  const lakh = Math.floor(n / 100_000);
  n %= 100_000;
  const thousand = Math.floor(n / 1_000);
  n %= 1_000;
  const hundred = Math.floor(n / 100);
  n %= 100;
  if (crore) parts.push(`${positiveIntInWords(crore)} Crore`);
  if (lakh) parts.push(`${twoDigits(lakh)} Lakh`);
  if (thousand) parts.push(`${twoDigits(thousand)} Thousand`);
  if (hundred) parts.push(`${ONES[hundred]} Hundred`);
  if (n) parts.push(twoDigits(n));
  return parts.join(" ").replace(/\s+/g, " ").trim();
}

export function amountInWords(amount: number | string): string {
  const raw = Number(amount ?? 0);
  if (!Number.isFinite(raw)) return "Zero";
  const neg = raw < 0;
  const whole = Math.floor(Math.abs(raw));
  if (whole === 0) return "Zero";
  const words = positiveIntInWords(whole);
  return neg ? `Minus ${words}` : words;
}

export function rupeesInWords(amount: number | string): string {
  const raw = Number(amount ?? 0);
  if (!Number.isFinite(raw)) return "Rupees Zero Only";
  const neg = raw < 0;
  const totalPaise = Math.round(Math.abs(raw) * 100);
  if (totalPaise === 0) return "Rupees Zero Only";
  const whole = Math.floor(totalPaise / 100);
  const paise = totalPaise % 100;
  const prefix = neg ? "Minus " : "";
  const wholeStr = positiveIntInWords(whole);
  const paiseStr = paise > 0 ? ` and ${positiveIntInWords(paise)} Paise` : "";
  return `${prefix}Rupees ${wholeStr}${paiseStr} Only`;
}
