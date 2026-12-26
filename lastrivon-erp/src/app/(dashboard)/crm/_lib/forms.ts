import type { CrmSection } from "@/components/crm/CrmForm";
import type { ComboOption } from "@/components/crm/Combo";
import {
  DEAL_STAGES, DEAL_TYPES, LEAD_RATINGS, LEAD_SOURCES, LEAD_STATUSES, OPEN_LEAD_STATUSES, PRIORITIES, TASK_STATUSES, TASK_TYPES, defaultProbability,
} from "@/lib/crm";
import { STATE_COMBO } from "./data";

/** Field layouts shared by the CRM create and edit pages (labels are what users — and the e2e flow — see). */

const opts = (list: readonly { value: string; label: string }[]): ComboOption[] => list.map((o) => ({ value: o.value, label: o.label }));

export function leadSections({ users, customers, editing }: {
  users: ComboOption[]; customers: ComboOption[];
  /** Editing: the current status and the statuses this user may move it to (leadStatusOptions). */
  editing?: { status: string; options?: readonly string[] };
}): CrmSection[] {
  const statuses = LEAD_STATUSES.filter((s) => s.key !== "CONVERTED"
    && (editing ? (!editing.options || s.key === editing.status || editing.options.includes(s.key)) : (OPEN_LEAD_STATUSES as string[]).includes(s.key)));
  return [
    {
      title: "Contact person",
      description: "Who enquired. Give a phone number or an email so the lead can be contacted.",
      fields: [
        { key: "name", label: "Contact name", type: "text", required: true, autoFocus: !editing, maxLength: 150, placeholder: "e.g. Pradeep Kulkarni" },
        { key: "designation", label: "Designation", type: "text", maxLength: 100, placeholder: "Purchase manager" },
        { key: "company", label: "Company", type: "text", maxLength: 200, placeholder: "Company name" },
        { key: "phone", label: "Phone", type: "tel", maxLength: 30, placeholder: "10-digit mobile" },
        { key: "altPhone", label: "Alternate phone", type: "tel", maxLength: 30 },
        { key: "email", label: "Email", type: "email", maxLength: 200, placeholder: "name@example.com" },
        { key: "website", label: "Website", type: "text", maxLength: 200, placeholder: "www.example.com" },
        { key: "industry", label: "Industry", type: "text", maxLength: 100, placeholder: "Pumps, valves, auto parts…" },
      ],
    },
    {
      title: "Opportunity",
      fields: [
        { key: "source", label: "Source", type: "select", options: opts(LEAD_SOURCES) },
        { key: "rating", label: "Rating", type: "select", options: opts(LEAD_RATINGS), hint: "Hot = ready to buy soon" },
        { key: "value", label: "Opportunity value (₹)", type: "number", min: 0, step: "1", placeholder: "Expected business" },
        { key: "annualRevenue", label: "Annual revenue (₹)", type: "number", min: 0, step: "1", placeholder: "Company turnover", hint: "The prospect's yearly turnover, for qualifying" },
        { key: "requirement", label: "Requirement", type: "textarea", span: 2, rows: 2, maxLength: 2000, placeholder: "What they need — item, quantity, timeline" },
        { key: "partyId", label: "Existing customer", type: "combo", options: customers, hint: "Only if the enquiry comes from a current customer" },
      ],
    },
    {
      title: "Follow-up & ownership",
      fields: [
        { key: "status", label: "Status", type: "select", required: true, options: statuses.map((s) => ({ value: s.key, label: s.label })) },
        { key: "ownerId", label: "Owner", type: "combo", options: users, hint: "Sales person responsible for this lead" },
        { key: "nextFollowUpAt", label: "Next follow-up", type: "date", hint: editing ? "Re-derived from open tasks and new activities; a date set here stays until then" : undefined },
        ...(editing ? [{ key: "lostReason", label: "Lost / not-qualified reason", type: "text" as const, span: 3 as const, maxLength: 500, hint: "Needed when the status is Lost Lead" }] : []),
      ],
    },
    {
      title: "Address",
      fields: [
        { key: "address", label: "Address", type: "textarea", span: 2, rows: 2, maxLength: 300 },
        { key: "city", label: "City", type: "text", maxLength: 100 },
        { key: "stateCode", label: "State", type: "combo", options: STATE_COMBO },
      ],
    },
    {
      title: "Notes",
      fields: [{ key: "notes", label: "Notes", type: "textarea", span: 3, rows: 3, maxLength: 4000, placeholder: "Anything the team should know" }],
    },
  ];
}

export const PROBABILITY_BY_STAGE: Record<string, string> = Object.fromEntries(DEAL_STAGES.map((s) => [s.key, String(defaultProbability(s.key))]));

export function dealSections({ users, customers, contacts, leads, quotations, lockedStage }: {
  users: ComboOption[]; customers: ComboOption[]; contacts: ComboOption[]; leads: ComboOption[]; quotations?: ComboOption[];
  /** A final deal (won with a sales order): stage, customer and quotation stay as they are. */
  lockedStage?: { stage: string; reason: string; partyId: number | null; quotationId: number | null };
}): CrmSection[] {
  if (lockedStage) {
    const sections = dealSections({ users, customers, contacts, leads, quotations });
    const keep: Record<string, string> = { partyId: String(lockedStage.partyId ?? ""), quotationId: String(lockedStage.quotationId ?? "") };
    for (const s of sections) {
      for (const f of s.fields) {
        if (f.key === "stage") {
          f.options = DEAL_STAGES.filter((st) => st.key === lockedStage.stage).map((st) => ({ value: st.key, label: st.label }));
          f.hint = lockedStage.reason;
        }
        if (f.key in keep) {
          f.options = (f.options ?? []).filter((o) => o.value === keep[f.key]);
          f.hint = lockedStage.reason;
          f.filterBy = undefined;
        }
      }
    }
    return sections;
  }
  return [
    {
      title: "Deal",
      fields: [
        { key: "name", label: "Deal name", type: "text", required: true, span: 2, maxLength: 200, autoFocus: true, placeholder: "e.g. Flanges — annual contract" },
        { key: "dealType", label: "Deal type", type: "select", options: opts(DEAL_TYPES) },
        { key: "partyId", label: "Customer", type: "combo", options: customers, hint: "Or link a lead below" },
        { key: "contactId", label: "Contact person", type: "combo", options: contacts, filterBy: "partyId", hint: "Contacts of the chosen customer" },
        { key: "leadId", label: "From lead", type: "combo", options: leads },
      ],
    },
    {
      title: "Value & stage",
      fields: [
        { key: "value", label: "Deal value (₹)", type: "number", min: 0, step: "1" },
        { key: "stage", label: "Stage", type: "select", required: true, options: DEAL_STAGES.map((s) => ({ value: s.key, label: s.label })) },
        { key: "probability", label: "Probability (%)", type: "number", min: 0, max: 100, step: "1", hint: "Follows the stage until you change it" },
        { key: "expectedCloseDate", label: "Expected close date", type: "date" },
        { key: "ownerId", label: "Owner", type: "combo", options: users },
        { key: "source", label: "Source", type: "select", options: opts(LEAD_SOURCES) },
        ...(quotations ? [{ key: "quotationId", label: "Quotation", type: "combo" as const, options: quotations, hint: "Linking a quotation moves the deal to Proposal" }] : []),
      ],
    },
    {
      title: "If lost",
      description: "Only needed for Lost or Lost To Competition.",
      fields: [
        { key: "lostReason", label: "Lost reason", type: "text", span: 2, maxLength: 500 },
        { key: "competitor", label: "Competitor", type: "text", maxLength: 200 },
      ],
    },
    {
      title: "Notes",
      fields: [{ key: "notes", label: "Notes", type: "textarea", span: 3, rows: 3, maxLength: 4000 }],
    },
  ];
}

export function contactSections({ users, customers }: { users: ComboOption[]; customers: ComboOption[] }): CrmSection[] {
  return [
    {
      title: "Contact",
      description: "Give a phone number or an email so the contact can be reached.",
      fields: [
        { key: "name", label: "Name", type: "text", required: true, autoFocus: true, maxLength: 150 },
        { key: "designation", label: "Designation", type: "text", maxLength: 100 },
        { key: "department", label: "Department", type: "text", maxLength: 100, placeholder: "Purchase, Quality, Accounts…" },
        { key: "phone", label: "Phone", type: "tel", maxLength: 30 },
        { key: "altPhone", label: "Alternate phone", type: "tel", maxLength: 30 },
        { key: "email", label: "Email", type: "email", maxLength: 200 },
      ],
    },
    {
      title: "Company",
      fields: [
        { key: "partyId", label: "Customer", type: "combo", options: customers, hint: "Leave empty for a prospect who is not a customer yet" },
        { key: "company", label: "Company (if not a customer)", type: "text", maxLength: 200 },
        { key: "city", label: "City", type: "text", maxLength: 100 },
        { key: "isPrimary", label: "Primary contact", type: "checkbox", checkboxLabel: "Main person to contact at this customer" },
        { key: "ownerId", label: "Owner", type: "combo", options: users },
      ],
    },
    { title: "Notes", fields: [{ key: "notes", label: "Notes", type: "textarea", span: 3, rows: 3, maxLength: 2000 }] },
  ];
}

export function taskSections({ users, leads, deals, contacts, customers }: {
  users: ComboOption[]; leads: ComboOption[]; deals: ComboOption[]; contacts: ComboOption[]; customers: ComboOption[];
}): CrmSection[] {
  return [
    {
      title: "Task",
      fields: [
        { key: "subject", label: "Subject", type: "text", required: true, span: 2, autoFocus: true, maxLength: 200, placeholder: "e.g. Send revised quotation" },
        { key: "type", label: "Type", type: "select", required: true, options: opts(TASK_TYPES) },
        { key: "priority", label: "Priority", type: "select", required: true, options: opts(PRIORITIES) },
        { key: "status", label: "Status", type: "select", required: true, options: TASK_STATUSES.map((s) => ({ value: s.key, label: s.label })) },
        { key: "startDate", label: "Start date", type: "date" },
        { key: "dueDate", label: "Due date", type: "date" },
        { key: "assignedToId", label: "Assigned to", type: "combo", options: users, hint: "Empty = you" },
        { key: "description", label: "Description", type: "textarea", span: 3, rows: 3, maxLength: 4000 },
      ],
    },
    {
      title: "Related to",
      description: "Link the task to a lead, deal, contact or customer so it shows on that record.",
      fields: [
        { key: "leadId", label: "Lead", type: "combo", options: leads },
        { key: "dealId", label: "Deal", type: "combo", options: deals },
        { key: "partyId", label: "Customer", type: "combo", options: customers },
        { key: "contactId", label: "Contact", type: "combo", options: contacts, filterBy: "partyId" },
      ],
    },
  ];
}
