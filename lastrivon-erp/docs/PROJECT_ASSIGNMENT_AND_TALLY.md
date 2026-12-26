# Project drawing workflow and Tally connection

This is a clean implementation of the relevant workflow patterns reviewed in `akashshinde700/utech`; it is not a copy of that repository. The Lastrivon implementation is in `prisma/schema.prisma`, `src/server/api/` (dispatched by `src/app/api/[...path]/route.ts`), `src/lib/gst-tally.ts`, `AttachmentPanel`, `AssignmentItem`, and the GST/Tally screen.

## Drawing and assignment flow

1. **Project setup:** create a jobcard and record the Project Engineer and (where relevant) the job-running Operator. Upload PDF drawings under Assembly, Subassembly, Subpart, or General.
2. **Engineer → Department Head:** the Project Engineer creates an assignment to the selected Department Head. They can assign the whole PDF or a specific page list/range (`1, 3-5, 8`). The assignment is visible on the jobcard, in My Projects, and in the recipient's My Work queue.
3. **Department Head → Operator:** the Head chooses an active incoming assignment on the same PDF as the source, then delegates the whole document or a subset of that source's pages to an Operator/Staff member in their own department. The API, not just the UI, checks the source owner, drawing, page scope, role, and department. Sibling page allocations cannot overlap.
4. **Work lifecycle:** the assignee starts and completes the task; the person who handed it down may cancel an unstarted assignment or reopen completed work. A parent assignment cannot be completed while any delegated child task remains open. All changes are auditable and the assignee receives a notification.
5. **Project closeout:** the jobcard cannot complete without recorded production and all drawing assignments (including delegated tasks) closed. Deleting a drawing with open work is blocked.

Blank/whole-document is represented as `pageNumbers = null`; selected pages are stored as a canonical, sorted JSON integer list. The entry field supports comma/space-separated values and inclusive ranges. Page indices are one-based. The app currently does not inspect the PDF's internal page tree, so it validates positive page indices and delegation scope but does not prove that a requested page is below the PDF's actual page count; the user should confirm against the viewer.

The schema includes a nullable `Assignment.parentAssignmentId` for the delegation chain, tracked in the baseline migration under `prisma/migrations/`. Apply migrations with `npm run db:migrate:deploy` (`npx prisma migrate deploy`) from `lastrivon-erp/`.

### Access and roles

- Project Engineers may hand drawing work to Department Heads, not directly to Operators.
- Department Heads can only delegate to Operators/Staff in their own department and only from an assignment they currently own.
- Admin/Manager can make oversight assignments; Operator and Staff cannot create drawing assignments.
- Jobcard detail views apply the same operator/engineer row checks as API reads, including for direct URL navigation.
- A Department Head opens a jobcard when their department holds a live (not cancelled) drawing assignment on it, or when one of its operations (not skipped) is routed to the department. On that card they see only their department's drawings, tasks and operation controls; changing the jobcard itself stays with Admin, Manager, Staff and its own Project Engineer.

## Tally workflow

### Current choices

- **Download XML:** parties, stock items, and date-filtered sales vouchers can still be downloaded and imported manually in Tally. This works without network access from the ERP host to Tally.
- **Direct push:** Admin/Manager can send those same XML envelopes to a configured Tally HTTP listener from GST Returns & Exports. The route is fixed to a server environment variable; the browser cannot submit an arbitrary URL. It rejects non-private/loopback hosts, redirects, credentials and non-Tally ports, has a 15-second timeout, audits successful sends, and surfaces the response. Verify counts/import errors in Tally before retrying to avoid duplicate imports.

### Configure direct push

1. In Tally Prime/ERP 9, open the target company and enable its HTTP server/listener on port **9000** (the exact menu varies by Tally release). Confirm the machine is reachable from the ERP server on the same trusted LAN.
2. Set the ERP server environment variable, for example:

   ```env
   TALLY_ENDPOINT=http://192.168.1.20:9000
   ```

   Use the actual private LAN address of the Tally computer. Do not expose Tally's port to the public internet. Restart the ERP server after changing the environment.
3. In the ERP, check that the Tally company already has the ledger names used by the voucher export (`Sales Account`, `Output CGST`, `Output SGST`, `Output IGST`, `Round Off`) and matching party/item masters. Download the masters first if needed.
4. From **GST Returns & Exports**, push parties or items, then select a voucher date range and push vouchers. Review the Tally import response and Tally's imported voucher/master counts.

Direct push is suitable when the ERP server can reach the private office LAN. A cloud-hosted ERP generally cannot reach a PC on a customer's private LAN; in that setup use the XML download/import path or deploy a small, authenticated LAN-side relay before enabling direct push. Do not make the Tally HTTP listener internet-facing. The direct-push path covers the existing parties/items/sales-voucher exports; it does not yet implement bidirectional ledger/voucher reconciliation or automatic background sync.
