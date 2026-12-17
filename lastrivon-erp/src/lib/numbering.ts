import { prisma } from "./db";

/**
 * Race-free document numbering (UTech ERP pattern):
 * INV-26-00001, SO-26-00004, PO-26-00002 ...
 * The row is incremented inside a transaction so two concurrent documents
 * can never draw the same number.
 */
export async function nextNumber(prefix: string): Promise<string> {
  const yy = String(new Date().getFullYear()).slice(-2);
  const key = `${prefix}-${yy}`;
  const seq = await prisma.$transaction(async (tx) => {
    const existing = await tx.numberSequence.findUnique({ where: { key } });
    if (existing) {
      return tx.numberSequence.update({ where: { key }, data: { current: { increment: 1 } } });
    }
    return tx.numberSequence.create({ data: { key, current: 1 } });
  });
  return `${prefix}-${yy}-${String(seq.current).padStart(5, "0")}`;
}
