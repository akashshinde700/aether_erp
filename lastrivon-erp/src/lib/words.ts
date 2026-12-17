/**
 * Amount in words, Indian convention (crore / lakh) — the UTech numberToWords
 * port used on printed GST invoices: "Rupees One Lakh Two Thousand Five Hundred
 * Only".
 */
const ONES = [
  "", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine",
  "Ten", "Eleven", "Twelve", "Thirteen", "Fourteen", "Fifteen", "Sixteen",
  "Seventeen", "Eighteen", "Nineteen",
];
const TENS = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];

function twoDigits(n: number): string {
  if (n < 20) return ONES[n];
  const t = TENS[Math.floor(n / 10)];
  const o = ONES[n % 10];
  return t + (o ? " " + o : "");
}

export function amountInWords(amount: number | string): string {
  let n = Math.floor(Number(amount ?? 0));
  if (!isFinite(n)) n = 0;
  if (n === 0) return "Zero";
  const parts: string[] = [];
  const crore = Math.floor(n / 10000000);
  n %= 10000000;
  const lakh = Math.floor(n / 100000);
  n %= 100000;
  const thousand = Math.floor(n / 1000);
  n %= 1000;
  const hundred = Math.floor(n / 100);
  n %= 100;
  if (crore) parts.push(`${twoDigits(crore)} Crore`);
  if (lakh) parts.push(`${twoDigits(lakh)} Lakh`);
  if (thousand) parts.push(`${twoDigits(thousand)} Thousand`);
  if (hundred) parts.push(`${ONES[hundred]} Hundred`);
  if (n) parts.push(twoDigits(n));
  return parts.join(" ").replace(/\s+/g, " ").trim();
}

export function rupeesInWords(amount: number | string): string {
  const n = Number(amount ?? 0);
  const whole = amountInWords(Math.floor(n));
  const paise = Math.round((n - Math.floor(n)) * 100);
  const paiseStr = paise > 0 ? ` and ${amountInWords(paise)} Paise` : "";
  return `Rupees ${whole}${paiseStr} Only`;
}
