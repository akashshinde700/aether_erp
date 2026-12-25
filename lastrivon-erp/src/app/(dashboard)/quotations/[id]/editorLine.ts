/**
 * Round 3 · C4 salesDocsUi: what a quotation editor line becomes when its item is changed (pure, so
 * it is unit-tested). What the user typed stays; a blank field, or one still holding the previous
 * item's own name / sale rate, follows the new item. GST % comes from the item's HSN, so a stored or
 * typed rate never carries over to a different item: it goes blank (= the item master's rate).
 */
import type { EditorItem, EditorLine } from "./QuotationEditor";

export function lineForPickedItem(cur: EditorLine, prev: EditorItem | undefined, next: EditorItem | undefined, value: string): EditorLine {
  if (value === cur.itemId) return cur;
  // Unlinking the item (free text): the line keeps its text, rate and GST %.
  if (!next) return { ...cur, itemId: value };
  const follows = (typed: string, prevDefault: string | null) => !typed.trim() || (prevDefault !== null && typed.trim() === prevDefault);
  const prevRate = prev?.saleRate != null ? String(prev.saleRate) : null;
  return {
    ...cur,
    itemId: value,
    description: follows(cur.description, prev?.name ?? null) ? next.name : cur.description,
    rate: follows(cur.rate, prevRate) ? (next.saleRate ? String(next.saleRate) : "") : cur.rate,
    gstRate: "",
  };
}
