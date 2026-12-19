# Module Connections — practical capstone contract

**Priority:** highest. **Release state:** planning and recording in progress; this is not a completion certificate.  
**Demo project:** one fictional, disposable valve-manufacturing project (`PRJ-CRS1`) with raw material, finished item, customer, supplier, drawings, production, quality, vendor work, dispatch, billing and reports. Never use the original fixture for mutations.

## Evidence labels used in the course

- **Verified-scoped:** a named disposable test proved only the stated role, record, action and related-data boundary.
- **Recorded-candidate:** the real UI recording passed, but human media review and the full action/role review are still open.
- **Demo pending:** the actual screen supports the stated path, but the final continuous demonstration is not yet approved.
- **Incomplete-as-wired:** a visible control does not reliably persist or represent the underlying state.
- **Unavailable automatic link:** the requested automatic connection is not present; only the separately shown manual path may be taught.

A route visit, visible button or latest-passing flow step is **not** certification of every role, validation or related-data effect.

## Non-negotiable distinctions

1. **Projects is a register, not a standalone project-creation form.** A project appears there when a jobcard carries a Project number. Jobcard creation supplies the item, customer, quantities, drawing/assembly numbers, operator and project engineer.
2. **Supervisor maps to the actual `DEPARTMENT_HEAD` role.** Quality, Inventory, Accounts and Management are functions performed by authorized existing roles, not additional invented logins.
3. **Three assignment mechanisms are different:** the jobcard’s Assigned operator, drawing-page delegation, and individual operation-task assignment. Each has a different destination and review chain.
4. **Two progress displays are different:** Projects uses good quantity produced ÷ quantity ordered; My Work/jobcard progress uses completed operations, then checklist/work status when no operations exist.
5. **Quality FAIL does not automatically create production rework.** The supported rework path starts from a completed production batch’s rejected quantity and the manual **Create linked rework batch** action.
6. **Rework completion does not automatically route work to the next department.** A new drawing/operation assignment is a separate manual action.
7. **Complete project does not automatically create an invoice or synchronize Tally.** Billing and Tally export are separate manual workflows.
8. **Packing exists as a jobcard checklist item.** No separate packing module or packing login was discovered; do not invent one.

## Connection contracts

### MC-01 — Item and project number → jobcard → Projects / My Projects / My Work

- **Initiating user/button:** an authorized existing role opens **New Jobcard**, selects the item/customer, enters Project number, quantities, drawing/assembly details and assignments, then **Create/Save** and **Start jobcard**.
- **Information carried:** item code/name, customer, project number, ordered quantity, drawing and assembly numbers, priority, dates, operator and project engineer.
- **Destination screens:** Jobcard detail; **Projects** register; **My Projects** for engineering oversight; **My Work** only where the user has a direct or assignment-based link.
- **Status/quantity change:** jobcard starts as Draft and moves to In Progress. Projects shows ordered/produced quantity and quantity-based progress. My Work shows operation/checklist-based progress.
- **Next action:** upload/assign drawings, assign operations, issue material and create a linked production batch.
- **Incomplete-predecessor behavior:** without a Project number the jobcard does not appear as a project row; the register explains that project numbers come from jobcards. An unassigned user does not gain My Work access merely because an item exists.
- **Later changes:** production completion increments good/rejected quantities; valid closure makes progress 100%. Item-master edits do not rewrite already entered document text unless the screen explicitly shows that behavior.
- **Evidence:** Demo pending in the continuous recording; source-screen distinction confirmed.

### MC-02 — Project Engineer drawing → Department Head workspace

- **Initiating user/button:** `PROJECT_ENGINEER` opens the jobcard, uploads the PDF and uses **Assign / Assign selected pages only**.
- **Information carried:** filename, allowed pages, department/head, instructions, priority and due date.
- **Destination screen:** `DEPARTMENT_HEAD` opens **Department** and sees the incoming root assignment, department drawings, workload and linked jobcard.
- **Status/quantity change:** assignment begins as Assigned; no production quantity changes merely because a drawing was assigned.
- **Next action:** Department Head delegates allowed, disjoint pages or reviews operation work.
- **Incomplete-predecessor behavior:** without the root assignment, the department has no corresponding incoming drawing task. Out-of-scope pages/users must not be treated as assignable.
- **Later changes:** operator child approval does not by itself finish the root; Department Head submits the covered root and Project Engineer independently approves it. History retains the chain.
- **Evidence:** prior real-UI steps passed; complete all-role/related-data certification and final media review remain open.

### MC-03 — Department Head delegation → Operator My Work

- **Initiating user/button:** `DEPARTMENT_HEAD` opens **Delegate disjoint drawing pages to an operator** and clicks **Create operator task**.
- **Information carried:** parent assignment, exact allowed pages, operator, instructions, priority and due date.
- **Destination screen:** `OPERATOR` opens **My Work → My drawings** and sees the delegated file/pages and jobcard link.
- **Status/quantity change:** Assigned → In Progress after **Start** → Submitted after remarks and **Confirm submission**. No stock quantity changes here.
- **Next action:** Department Head reviews the child; then the root submission/review chain continues.
- **Incomplete-predecessor behavior:** overlapping active pages, pages outside the parent allowance, missing required remarks and wrong-role review are blocked. No delegation means no operator drawing row.
- **Later changes:** Approve completes the child; Rework returns it with a reason; Cancel/History are demonstrated separately where visible.
- **Evidence:** prior real-UI steps passed; final continuous recording and exhaustive role review pending.

### MC-04 — Operation assignment → operator task → review/rework

- **Initiating user/button:** an authorized `ADMIN`, `MANAGER`, `PROJECT_ENGINEER` or scoped `DEPARTMENT_HEAD` uses **Assign / add operators → Assign selected operators** on a jobcard operation.
- **Information carried:** operation/process, department, one or more eligible operators and instructions.
- **Destination screen:** operator sees **My Work → My operation tasks**; reviewer sees the task on Jobcard detail or Department.
- **Status/quantity change:** Not Started → In Progress → Submitted → Completed, or Submitted/Completed → Reopened for rework. Submission requires remarks; this is not a stock-quantity transaction.
- **Next action:** independent reviewer approves or sends rework; operator corrects and resubmits a new revision.
- **Incomplete-predecessor behavior:** closed jobcards, ineligible department/users, missing submission remarks and missing rework reason are blocked. Self-review is not treated as independent approval.
- **Later changes:** operation completion affects jobcard progress and the Complete project gate; History shows rework and approval events.
- **Evidence:** prior operation direct/assign/submit/rework/resubmit/approve/skip steps passed; all-role capstone and media review pending.

### MC-05 — Production completion → stock ledger + jobcard quantities + Projects

- **Initiating user/button:** an authorized production user opens the linked batch and clicks **Complete and post stock**.
- **Information carried:** BOM/jobcard link, producing item, planned quantity, actual leaf-material consumption, source/finished warehouses, good quantity, rejected quantity and variance reasons.
- **Destination screens:** Production detail, **Stock Ledger**, Jobcard detail and **Projects**.
- **Status/quantity change:** batch becomes Completed; actual raw material goes out; **good only** finished output goes in; rejected output is not stocked. Linked jobcard good/rejected quantities increase. Projects quantity progress changes accordingly.
- **Next action:** quality inspection, linked rework for eligible rejected quantity, dispatch or further operation assignment.
- **Incomplete-predecessor behavior:** no material lines, missing actual consumption, missing variance reason, invalid warehouse, stock overdraft or repeat completion is rejected. Planned quantity alone is not posted as consumption.
- **Later changes:** rework posts its own actual consumption/good output; dispatch later removes available finished stock. Issue Slip bay consumption is shown separately, not conflated with production completion.
- **Evidence:** prior flow and scoped postcondition evidence exist; every role/related report effect is not certified.

### MC-06 — Quality result and the real rework boundary

- **Initiating user/button:** an authorized existing role opens Quality Check and uses **Save Quality Result**, or **Mark PASS / Mark FAIL** only when no parameter lines exist.
- **Information carried:** reference type/number, inspector, parameter, expected value, actual value and each line’s PASS/FAIL result.
- **Destination screen:** Quality detail and printable certificate.
- **Status/quantity change:** quality result becomes PASS or FAIL. **No automatic production rejected-quantity update or rework batch creation is claimed.**
- **Supported manual rework path:** on a **completed Production batch** with unplanned rejected quantity, an authorized user opens **Create linked rework batch**, enters quantity, reason, date/notes and clicks **Create rework**.
- **Next action:** complete the linked rework with actual material and good-only output; separately assign any required department/operation work.
- **Incomplete-predecessor behavior:** every QC line needs an explicit result and the header must match the lines; repeat QC recording is blocked. Rework requires a completed source batch, positive remaining rejected quantity, a reason and quantity within the remaining limit.
- **Later changes:** the source batch displays linked rework batches; the rework batch displays its source. Quality FAIL alone must not be narrated as the trigger.
- **Evidence:** **Unavailable automatic Quality FAIL → rework link.** Manual production-rework path has prior passing evidence; a dedicated QC-FAIL boundary recording is still required.

### MC-07 — Rework completion → next department (manual handoff only)

- **Initiating user/button:** after rework completion, an authorized user separately uses drawing delegation or **Assign selected operators**.
- **Information carried:** rework reason, corrected measurements/remarks, revision history, good quantity and any new instructions.
- **Destination screen:** the chosen Department or operator’s My Work; Jobcard detail retains the links/history.
- **Status/quantity change:** rework batch becomes Completed and good output posts; the new department task starts only from its own initial status.
- **Next action:** operator starts/submits; independent reviewer approves or returns rework.
- **Incomplete-predecessor behavior:** rework completion alone does not notify, assign or start the next department. Open tasks/drawings/vendor orders still block project closure.
- **Later changes:** later reviewer rework creates another visible revision rather than rewriting history.
- **Evidence:** **Unavailable automatic next-department routing.** Manual handoff demonstration pending in the final capstone.

### MC-08 — Complete project → closure, not automatic billing

- **Initiating user/button:** an authorized jobcard user clicks **Complete project**.
- **Information carried:** ordered/good quantity, operations, operator tasks, drawing assignments and linked vendor work orders.
- **Destination screen:** Jobcard detail and Projects register; My Work moves the card into its completed count where scoped.
- **Status/quantity change:** jobcard status and work status become Completed; Projects progress becomes 100%.
- **Next action:** separately create/issue any required invoice, dispatch, receipt and Tally export.
- **Incomplete-predecessor behavior:** closure is blocked when good quantity is short, operations/tasks are open, drawing assignments are open or linked vendor orders are open. The exact message and unchanged status must be shown.
- **Later changes:** closed cards restrict editing/upload/assignment. No general Reopen project button was discovered; do not claim one. **No invoice or Tally document is automatically created by closure.**
- **Evidence:** incomplete-predecessor guard has scoped evidence; a successful fresh closure demonstration is an open add-on requirement.

### MC-09 — Quotation → Sales Order → Invoice / Dispatch / Receipt

- **Initiating user/button:** **Convert to Sales Order**, **Confirm**, **Start Processing**, **Issue Invoice**, **Dispatch (stock OUT)**, **Mark delivered**, then **Full** allocation and **Post receipt**.
- **Information carried:** customer, item, description, quantity, rate, GST, dates, sales-order/invoice links, vehicle/driver and payment reference.
- **Destination screens:** Quotation, Sales Order, Invoice, Dispatch Challan, Payments and linked ledgers/reports.
- **Status/quantity change:** quotation converts; order is confirmed/processing; invoice is issued and posts its balanced accounting effect; dispatch removes stock and can become Delivered; allocated receipt can make the invoice Paid.
- **Next action:** aging/receivable review, sales return/credit note or back-order follow-up.
- **Incomplete-predecessor behavior:** invalid customer/item/quantity/rate, unconfirmed order, insufficient stock, mismatched transaction/jobcard links and excess receipt are rejected where implemented.
- **Later changes:** returns/credit notes and back-order fulfil/cancel are separate demonstrated corrections; similar Confirm/Issue/Dispatch buttons are not treated as interchangeable.
- **Evidence:** prior end-to-end steps passed; exhaustive action/role review and final media remain open.

### MC-10 — Inward/Outward transaction → exact Inward ID → jobcard → dispatch / Bill To invoice

- **Initiating user/button:** create the transaction with independent Inward, Outward and Bill To parties; receive against the exact Inward ID; link the jobcard; request/confirm any Bill To shift; create linked dispatch and invoice.
- **Information carried:** material owner, dispatch customer, current/original Bill To customer, Inward ID, material/lot, jobcard, quantities and confirmed shift.
- **Destination screen:** Transaction detail’s pending Inward/Outward/Billing tables and linked Job Cards, Outward and Billing cards.
- **Status/quantity change:** received/processed/dispatched/invoiced and pending quantities update; new invoices use the latest confirmed Bill To party.
- **Next action:** complete pending operations/approvals, dispatch and billing; review party ledger.
- **Incomplete-predecessor behavior:** wrong Inward ID, excess quantity, missing jobcard link, pending operations/approvals and unconfirmed shift requests block or remain pending as implemented.
- **Later changes:** a confirmed shift affects future invoices only; a pending reverse request can be cancelled without changing the current party.
- **Evidence:** prior transaction/Bill To steps passed; final continuous recording and every-role review pending.

### MC-11 — Purchase / vendor work → GRN → stock / quarantine → bills / accounts

- **Initiating user/button:** PO **Submit for approval / Approve**; GRN **Post line-wise QC**; Vendor Bill **Post to ledger / Record payment**; VWO **Issue selected quantities**; vendor **Submit delivery for company GRN/QC** and **Submit work order after delivery**; authorized rejection **Save disposition**.
- **Information carried:** supplier, item, ordered/sent/received/accepted/rejected quantities, rate/GST, warehouse, vehicle/challan, drawing/instructions, GRN/bill links and rejection reason.
- **Destination screens:** PO, GRN, Stock Ledger, Vendor Bill, Vendor Portal, Vendor Rejections, linked VWO/jobwork and journals.
- **Status/quantity change:** approved PO enables receipt; accepted GRN quantity posts stock and accounting; rejected vendor quantity stays in quarantine, not available stock; vendor delivery can create a pending GRN without posting stock; dispositions are manual.
- **Next action:** vendor bill/payment, rework/return/scrap disposition, linked rework order or project-closure review.
- **Incomplete-predecessor behavior:** unapproved PO, over-receipt/issue/delivery, duplicate issue, missing rejection reason, pending GRN and wrong-role/out-of-scope disposition are blocked.
- **Later changes:** supported bill cancellation/reversal and return workflows are shown separately; no double stock posting is allowed.
- **Evidence:** isolated results 38–42 verified a specific four kg single-line chain and selected denials (58/58 checks). Other roles, multi-line and concurrency boundaries remain open; those completed tests are not rerun for this recording.

### MC-12 — Posted business data → reports / GST / Tally boundary

- **Initiating user/button:** authorized user opens financial reports or **GST Returns & Exports**, chooses the available period/format and clicks the visible export/download/push control.
- **Information carried:** posted invoices, journals, parties, items, tax and stock data required by the selected report/export.
- **Destination screens:** General Ledger, Party Ledger, P&L, Trial Balance, Receivables Aging, GST Returns and the downloaded file.
- **Status/quantity change:** reports reflect the underlying posted records; export does not itself post a business transaction.
- **Next action:** accountant review, manual upload or separately configured Tally process.
- **Incomplete-predecessor behavior:** draft/unposted records and unverified ITC must not be presented as finalized returns. Disabled/unavailable push and export limits must be shown rather than bypassed.
- **Later changes:** corrections require review and a fresh export/reconciliation; no automatic bidirectional sync is claimed.
- **Evidence:** **GSTR-3B is a draft worksheet; e-invoice is JSON download, not government IRN submission; Tally is bounded export/optional configured push, not proven automatic sync/reconciliation.**

## Continuous capstone order

1. Login/dashboard and role-visible navigation.
2. Customer, supplier, warehouse, raw/finished items, machine/process and BOM.
3. Purchase order, approval, GRN acceptance, stock and vendor bill/payment.
4. Jobcard with `PRJ-CRS1`, issue slip, production batch and actual completion (48 good / 2 rejected in the existing flow).
5. Separate quality demonstration; explicitly distinguish PASS evidence from the missing automatic FAIL→rework link.
6. Quotation → Sales Order → Invoice → Dispatch → Receipt; then return/credit-note correction.
7. Project Engineer drawing → Department Head → Operator → independent reviews/history.
8. Inward/Outward transaction, exact Inward ID, linked jobcard, Bill To shift/reverse cancellation, dispatch and invoice.
9. Vendor work order → company issue → vendor delivery → GRN accept/quarantine → manual dispositions.
10. Production rejected quantity → linked rework → actual rework completion; operation assignment → submit → rework → resubmit → approve.
11. Projects, stock, jobcard, transaction, financial and operational reports; manual GST/Tally exports.
12. Users/settings/numbering/notifications, list filters/exports, global search, print/PDF and negative-validation clinic.
13. **Required add-ons before any full-course claim:** successful fresh project closure; dedicated QC-FAIL/no-automatic-rework boundary; packing-checklist boundary; MANAGER and STAFF views of the same capstone project; final manual invoice/Tally connection; explicit all-seven-role login/permission matrix.

## Release rule

The series may be called complete only when every route and every expanded control in `plan/coverage-gap-checklist.md` is marked with current evidence or an explicit unavailable/incomplete label, all required add-ons are recorded, Hindi narration/captions are aligned to measured audio, and a human reviews the final rendered videos. Until then, publish only clearly labeled parts—not “full completion.”
