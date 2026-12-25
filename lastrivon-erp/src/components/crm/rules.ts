import type { PromptConfig } from "./usePrompt";
import { isoDatePlus } from "./request";

/** What to ask before moving a lead to `next` (null = no questions). */
export function leadStatusPrompt(next: string, name?: string): PromptConfig | null {
  const who = name ? ` — ${name}` : "";
  if (next === "LOST") {
    return {
      title: `Mark lead lost${who}`, confirmLabel: "Mark lost", tone: "danger",
      fields: [{ key: "lostReason", label: "Why was it lost?", type: "textarea", required: true, placeholder: "e.g. chose a local vendor on price" }],
    };
  }
  if (next === "NOT_QUALIFIED") {
    return {
      title: `Not qualified${who}`, confirmLabel: "Save", tone: "danger",
      fields: [{ key: "lostReason", label: "Reason (optional)", type: "textarea", placeholder: "e.g. volume too small, outside our product range" }],
    };
  }
  if (next === "CONTACT_IN_FUTURE") {
    return {
      title: `Contact again later${who}`, confirmLabel: "Set follow-up",
      fields: [{ key: "nextFollowUpAt", label: "Contact again on", type: "date", required: true, defaultValue: isoDatePlus(30) }],
    };
  }
  return null;
}

/** What to ask before moving a deal to `next` (null = no questions). */
export function dealStagePrompt(next: string, name?: string): PromptConfig | null {
  const what = name ? ` — ${name}` : "";
  if (next === "WON") {
    return { title: `Mark deal won${what}`, message: "Probability becomes 100 % and the deal is closed.", confirmLabel: "Mark won", tone: "success", fields: [] };
  }
  if (next === "LOST") {
    return {
      title: `Mark deal lost${what}`, confirmLabel: "Mark lost", tone: "danger",
      fields: [{ key: "lostReason", label: "Why was it lost?", type: "textarea", required: true, placeholder: "e.g. project postponed, budget cut" }],
    };
  }
  if (next === "LOST_TO_COMPETITION") {
    return {
      title: `Lost to competition${what}`, confirmLabel: "Mark lost", tone: "danger",
      fields: [
        { key: "competitor", label: "Competitor who won", required: true, placeholder: "Company name" },
        { key: "lostReason", label: "Why did they win?", type: "textarea", required: true, placeholder: "e.g. 6 % cheaper, shorter delivery" },
      ],
    };
  }
  return null;
}
