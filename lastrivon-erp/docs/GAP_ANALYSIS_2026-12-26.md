# Gap analysis and round 6, 26 Dec 2026

This document compares lastrivon-erp with a reference ERP + CRM codebase (Next.js, Prisma, MySQL, server actions) item by item, across sales, purchase, inventory, accounting and settings. It then records what round 6 built to close the gaps. Each item was checked in code on both sides.

| Area | Items checked | Present | Partial | Missing |
|---|---|---|---|---|
| CRM and sales | 90 | 49 | 19 | 22 |
| Purchase, inventory and BOM | 64 | 42 | 11 | 11 |
| Accounting, reports and settings | 70 | 41 | 11 | 18 |

The reference has no Bill of Material, manufacturing or project module; it marks them "Phase-2". lastrivon-erp already has BOM revisions with approval, scrap %, cost roll-up, KIT and project BOMs, routings, MRP and a BOM variance report, so BOM showed no gaps.

## Where lastrivon-erp was already ahead

- **GST maths:** the header discount is spread across lines before GST. The reference charges GST before the discount.
- **Parties:** GSTIN is checked with the GSTN checksum, not a regex.
- **Stock and inventory:**
  - negative-stock checks, including backdated postings;
  - ATP with reservations;
  - lots, serials, warehouse kinds and revaluation reconciled to GL 1300.
- **Purchasing:**
  - multi-supplier RFQs with a comparison matrix and award;
  - GRN inward QC and receipt tolerance;
  - three-way match with an override reason;
  - maker-checker approval with per-user limits.
- **Books:** books lock, financial-year close, reversible manual journals, statutory TDS (sections, challans, 26Q) and party advances.
- **Search and approvals:** global search over 25 entity types, and one approvals inbox for 9 document kinds.

The reference code also has defects that lastrivon-erp does not share: sales returns that raise the outstanding, bills booked twice against one GRN, edits that repost without reversing, and manual numbers that jam the series. They were audited separately.

## Round 6: what was built

All items below are on `main`. Schema changes are in the migration `20261226000000_round6_documents_banking_masters`.

### Sales documents
| Gap (priority) | Status |
|---|---|
| Line discount % on quotation, order and invoice (P1) | Done. Defaults from the party's discount and carries through every conversion and dispatch billing. |
| Header discount and round-off on create forms; full totals strip (P1) | Done. |
| Freight and packing with their own GST rate (P1) | Done. Posted to 4150 "Freight & Packing Recovered", shown in GSTR-1 (SAC 9965/9985) and GSTR-3B, sent as e-invoice service lines. An order's charges go on its first invoice only. |
| Terms and conditions, with company defaults and footer (P1) | Done. Settings hold quotation, order, invoice and PO terms, PAN, website and the invoice footer. |
| Ship-to addresses (P1) | Done. `PartyAddress` with one default per party and a GSTIN check, managed on the party page. Pickers on order, invoice and dispatch; the e-way bill consignee comes from it. |
| Place of supply, supply type, LUT (P1) | Done. B2B/B2C/SEZ/export/deemed export; IGST or zero-rating under LUT. GSTR-1 `exp` section and SEZ invoice types. |
| Invoice cancel (P1) | Done. Guards on payments, returns, e-way bill, IRN and books lock. Exact journal reversal, dispatch claims released, double-click safe, audited. |
| e-Invoice IRN record and QR (P1) | Done. Record and cancel the IRN (24-hour window); QR on the print; IRN column on the list. |
| Invoice print upgrade; order acknowledgement print (P1) | Done. HSN, unit, Disc %, taxable value and GST columns; HSN summary; bill-to and ship-to; terms; IRN and QR; Original/Duplicate/Triplicate. |
| HSN and unit snapshot on invoice lines (P2) | Done. |
| Credit-limit gate on direct invoices | Done. An audited override needs the grant and a reason. |
| Dispatch transporter and LR number/date | Done. |
| Email and WhatsApp share links (P2) | Done, on invoice, quotation and order. |

### Purchase
| Gap | Status |
|---|---|
| PO line discount %, header discount, freight and P&F with GST (P1) | Done. The net rate flows to GRN default rates and the three-way match. |
| CGST/SGST/IGST split stored on the PO; editable line GST (P1) | Done. |
| Line delivery dates (P2); terms and ship-to (P2) | Done. Pending receipts use the line date for overdue. |
| Edit a draft or rejected PO; amendments (P1) | Done. Amendment number and reason; quantity cannot go below what was received; re-approval when the total rises; maker-checker on the amender. |
| PO, GRN and debit-note prints (P1) | Done. |
| RFQ award carries quoted freight | Done. |

### Banking and accounts
| Gap | Status |
|---|---|
| Chart of accounts create and edit, with balances (P1) | Done. System accounts and accounts with postings keep their code and type. |
| Multiple bank and cash ledgers (P1) | Done. Settings page, opening-balance journal. |
| Receipt and payment ledger, cheque no./date, bank charges, wider payment modes (P1) | Done. |
| One payment across several vendor bills (P1) | Done. Any excess becomes a supplier advance. |
| Excess customer receipt becomes an advance (P2) | Done. |
| Receipt/payment voucher and journal voucher prints (P1) | Done. |
| Day book (P2) | Done, with type filter and CSV. |

### Masters, inventory and reports
| Gap | Status |
|---|---|
| UOM master (P1) | Done. |
| Item category tree, 3 levels (P1) | Done. The item filter includes sub-categories. |
| Standard GST rate list on items (P2) | Done. Other rates need an explicit confirmation. |
| Store issue for consumption by a department, with an expense journal (P1) | Done. Dr 5350 Stores & Consumables / Cr 1300; returns reverse it; consumption report. |
| Opening stock on item create (P3) | Done. Posts an OPENING stock entry. |
| Available quantity on the item list (P3) | Done. |
| Sales register and purchase register (P1/P2) | Done. The sales register is net of credit/debit notes; both export CSV. |
| Report center (P3) | Done, at `/reports`. |

### Numbering
| Gap | Status |
|---|---|
| Financial-year numbering (P1) | Done, opt-in per document type, e.g. `INV/26-27/00001` restarting each financial year. Without a setting the old `INV-26-00001` format is kept. |
| Editable prefix and digits (P1) | Done. Checked against GST's 16-character limit. |
| Typed numbers (P1) | Done for quotation, sales order, invoice, purchase order and receipt/payment. Admin or Manager only, unique, and skipped by the series so they cannot jam it. |

### CRM
| Gap | Status |
|---|---|
| Lead number and annual revenue (P2) | Done. `LEAD-yy-nnnnn`; search finds leads by number. |
| Conversion with GSTIN and registration type (P2) | Done. |
| CRM task type (P3) | Done. |

### Fixes made while merging
- **Sales returns:** returned units are valued at the net line rate (after the line discount), and returns against zero-rated invoices carry no GST.
- **Invoice cancel:** the fallback for invoices with no issue journal on record also reverses freight and packing.
- **Proforma:** a line discount is now compounded with the source document's header discount.
- **Party page:** payments made across several bills list their bills.

A review of the merged round found these, now fixed:

- **Invoice cancel** is also refused while an e-way bill is open against the invoice's number or against a dispatch challan that ships it, not only one linked to the invoice.
- **Typed numbers:** every automatic numbering path skips a number someone already typed, so a typed payment or order number cannot jam the next automatic one. Two document types can no longer share a prefix (credit and debit notes share one table).
- **PO amendment:** a new or swapped item, a higher rate or quantity, a changed GST rate, a lower discount, a wider tolerance, or changed terms or ship-to sends the PO back for approval even when the total falls. An amendment that would move the net rate of a received line (through the header discount spread) is refused.
- **Party addresses:** once an issued invoice or dispatch ships to an address, its address, GSTIN and state are fixed. The label, contact and phone can still change.
- **Deemed exports** follow the place of supply (CGST + SGST within the state, IGST outside it).
- **E-way bill from an invoice:** freight and packing and their GST travel in "other value", so the header taxes agree with the items.
- **Proforma to invoice:** the invoice no longer adds the source's freight, packing or line discount a second time.
- **Credit gate:** billing goods already delivered (a delivery challan or a dispatch) is not refused for the credit limit.
- **UOM:** the code of a unit in use cannot change (documents keep the code as text). The name can.
- **Chart of accounts:** only the cash and bank system ledgers can be flagged as cash or bank ledgers.

## Still open

These are deliberately left for a later round:

| Item | Priority | Note |
|---|---|---|
| Valuation including opening and adjustment rates | P2 | `valuation.ts` must stay equal to the journal's valuation rate; change both together. |
| Override dialog for the credit gate on invoices from proforma and service calls | P2 | They show the 409 message today; issue through a sales order or a direct invoice. Delivery challan and dispatch billing are not gated. |
| Approvals inbox hiding amended POs from their amender | P3 | The approve action already refuses; the inbox still lists it. |
| Budgets and budget vs actual | P2 | |
| Email/SMS/WhatsApp outbox with a sending gateway | P2 | Share links only today. |
| Role permission editor and custom roles | P2 | |
| Sales order approval above an amount | P2 | |
| Multi-unit (branch GSTIN, per-branch series and switcher) | P2 | P1 if a second GSTIN or plant is added. |
| Salesperson report, quick-create customer, Q-Avail in the item picker | P2 | |
| TDS inside a multi-bill payment | P3 | Single-bill payment handles TDS. |
| Reverse charge on sales invoices, POS counter sale, PO auto-approval below a threshold | P3 | |
| Requisition approved quantity per line | P3 | |
| Freight and packing on proformas | P3 | A proforma has no charge columns, so a proforma raised from a sales order leaves out the order's freight and packing; bill those on a direct invoice. |
