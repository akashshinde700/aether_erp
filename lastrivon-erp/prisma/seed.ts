/* Lastrivon ERP — unified demo seed (ShreeForge Industries).
 * Run from lastrivon-erp/: npm run db:seed  (or: npx tsx prisma/seed.ts)
 *
 * Refuses to execute in production unless ALLOW_DEMO_SEED=true.
 * Idempotent: wipes all ERP tables in strict FK order and re-creates a
 * consistent, balanced dataset (COA, warehouses, masters, transactions,
 * flow users/departments, drawing PDF fixtures, assignments, expenses,
 * customer material, issue slips, HSN tasks, and synced number sequences). */
import fs from "node:fs";
import path from "node:path";
import {
  AccountType,
  AssignmentStatus,
  AttachmentCategory,
  ItemType,
  JobcardStatus,
  PartyType,
  Priority,
  PurchaseStatus,
  QcResult,
  VendorWorkOrderStatus,
  VendorDeliveryDirection,
  VendorDeliveryStatus,
  VendorRejectionStatus,
  DocStatus,
  Role,
  InvoiceStatus,
  SalesOrderStatus,
  WorkStatus,
  type DispatchStatus,
  type GrnStatus,
  type JobworkStatus,
  type OperationStatus,
  type BatchStatus,
} from "@prisma/client";
import bcrypt from "bcryptjs";
import { prisma } from "../src/lib/db";
import { seedModules } from "./seeds";
const COMPANY_STATE = 27;
const YY = "26";
const D = (s: string) => new Date(s);
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000);
const inDays = (n: number) => new Date(Date.now() + n * 86_400_000);
const r2 = (n: number) => Math.round(n * 100) / 100;
const r3 = (n: number) => Math.round(n * 1000) / 1000;

const EXPENSE_ACCOUNT: Record<string, string> = {
  Material: "5100",
  Travel: "5500",
  Salary: "5200",
  Utility: "5400",
  Office: "5600",
  Tax: "5900",
  Other: "5700",
};

const CHECKLIST_TEMPLATE = [
  { key: "material", label: "Material Ready" },
  { key: "drawing", label: "Drawing Approved" },
  { key: "production", label: "Production Started" },
  { key: "quality", label: "Quality Check Done" },
  { key: "packing", label: "Packing Done" },
  { key: "dispatch", label: "Dispatched" },
];
const checklist = (done: number) => CHECKLIST_TEMPLATE.map((c, i) => ({ ...c, done: i < done }));

type ManifestEntry = { storedName: string; filename: string; pages: number; size: number };

function seedPassword(envKey: string, fallback: string): string {
  return process.env[envKey] || fallback;
}

function gstSplit(amount: number, partyState: number | null, rate = 0.18) {
  const intra = (partyState ?? COMPANY_STATE) === COMPANY_STATE;
  const tax = r2(amount * rate);
  return intra
    ? { cgst: r2(tax / 2), sgst: r2(tax / 2), igst: 0, total: r2(amount + tax) }
    : { cgst: 0, sgst: 0, igst: tax, total: r2(amount + tax) };
}

async function wipeAll(): Promise<void> {
  // Break circular / self-referential FKs first so foreign_keys=ON always succeeds.
  await prisma.department.updateMany({ data: { headUserId: null } });
  await prisma.user.updateMany({ data: { departmentId: null, partyId: null } });
  await prisma.assignment.updateMany({ data: { parentAssignmentId: null } });
  await prisma.account.updateMany({ data: { parentId: null } });
  await prisma.vendorWorkOrder.updateMany({ data: { parentWorkOrderId: null } });
  await prisma.productionBatch.updateMany({ data: { reworkOfBatchId: null } });
  await prisma.projectTask.updateMany({ data: { dependsOnId: null } });
  // Round 3 self-references (revision / reversal chains) and links into the round-3 tables.
  await prisma.quotation.updateMany({ data: { supersedesId: null } });
  await prisma.bom.updateMany({ data: { supersedesId: null } });
  await prisma.journalEntry.updateMany({ data: { reversalOfId: null } });
  await prisma.issueSlip.updateMany({ data: { materialRequirementId: null } });
  await prisma.purchaseRequisition.updateMany({ data: { materialRequirementId: null } });

  // Round 3 (operation entries, stock transfers, reservations, material requirements, grants):
  // children first. They point at items and warehouses (restrict), so they go before every
  // round-2 and core table.
  await prisma.jobcardOperationEntry.deleteMany();
  await prisma.stockTransferLine.deleteMany();
  await prisma.stockTransfer.deleteMany();
  await prisma.stockReservation.deleteMany();
  await prisma.materialRequirementLine.deleteMany();
  await prisma.materialRequirement.deleteMany();
  await prisma.userGrant.deleteMany();

  // Round 2 (projects, service, e-way bills, TDS, advances, proforma, MRP, RFQs, quality,
  // lots, OEE, routing): children first. These tables only point at core tables (or at each
  // other), and core rows that point back at them (jobcards, expenses, machines, jobcard
  // operations, quality checks) are set to null, so they go before every core table.
  await prisma.timesheet.deleteMany();
  await prisma.projectMember.deleteMany();
  await prisma.projectTask.deleteMany();
  await prisma.projectPhase.deleteMany();
  await prisma.project.deleteMany();
  await prisma.serviceSparePart.deleteMany();
  await prisma.serviceVisit.deleteMany();
  await prisma.serviceCall.deleteMany();
  await prisma.serviceContract.deleteMany();
  await prisma.ewayBillVehicleUpdate.deleteMany();
  await prisma.ewayBillItem.deleteMany();
  await prisma.ewayBill.deleteMany();
  await prisma.tdsReceivable.deleteMany();
  await prisma.tdsDeduction.deleteMany();
  await prisma.tdsChallan.deleteMany();
  await prisma.tdsSection.deleteMany();
  await prisma.advanceRefund.deleteMany();
  await prisma.advanceAdjustment.deleteMany();
  await prisma.partyAdvance.deleteMany();
  await prisma.proformaInvoiceLine.deleteMany();
  await prisma.proformaInvoice.deleteMany();
  await prisma.mrpLine.deleteMany();
  await prisma.mrpDemand.deleteMany();
  await prisma.mrpRun.deleteMany();
  await prisma.mrpForecast.deleteMany();
  await prisma.supplierQuoteLine.deleteMany();
  await prisma.supplierQuote.deleteMany();
  await prisma.rfqSupplier.deleteMany();
  await prisma.rfqLine.deleteMany();
  await prisma.rfq.deleteMany();
  await prisma.itemVendor.deleteMany();
  await prisma.qualityMeasurement.deleteMany();
  await prisma.qualityNcr.deleteMany();
  await prisma.lotGenealogy.deleteMany();
  await prisma.lotMovement.deleteMany();
  await prisma.serialNumber.deleteMany();
  await prisma.inventoryLot.deleteMany();
  await prisma.qualityParameter.deleteMany();
  await prisma.qualityTemplate.deleteMany();
  await prisma.machineLog.deleteMany();
  await prisma.machineDowntime.deleteMany();
  await prisma.holiday.deleteMany();
  await prisma.shift.deleteMany();
  await prisma.routingOperation.deleteMany();
  await prisma.workCenter.deleteMany();
  // Jobwork transactions point at parties (restrict); rows that point at them are set to null.
  await prisma.billToShift.deleteMany();
  await prisma.jobworkTransaction.deleteMany();

  // Strict child -> parent order, including every new manufacturing/vendor FK.
  await prisma.auditLog.deleteMany();
  await prisma.notification.deleteMany();
  // CRM, delivery challans and requisitions reference parties, items, orders and users.
  await prisma.crmActivity.deleteMany();
  await prisma.crmTask.deleteMany();
  await prisma.deal.deleteMany();
  await prisma.contact.deleteMany();
  await prisma.deliveryChallanReturnLine.deleteMany();
  await prisma.deliveryChallanReturn.deleteMany();
  await prisma.deliveryChallanLine.deleteMany();
  await prisma.deliveryChallan.deleteMany();
  await prisma.purchaseRequisitionLine.deleteMany();
  await prisma.purchaseRequisition.deleteMany();
  await prisma.assignmentEvent.deleteMany();
  await prisma.jobcardOperationTaskEvent.deleteMany();
  await prisma.vendorRejectionDisposition.deleteMany();
  await prisma.vendorRejection.deleteMany();
  await prisma.assignment.deleteMany();
  await prisma.attachment.deleteMany();
  await prisma.jobcardNote.deleteMany();
  await prisma.hsnTask.deleteMany();
  await prisma.itemRateHistory.deleteMany();
  await prisma.creditDebitNote.deleteMany();
  await prisma.issueSlipLine.deleteMany();
  await prisma.issueSlip.deleteMany();
  await prisma.backOrder.deleteMany();
  await prisma.customerMaterialMovement.deleteMany();
  await prisma.vendorBillLine.deleteMany();
  await prisma.vendorBill.deleteMany();
  await prisma.expense.deleteMany();
  await prisma.paymentAllocation.deleteMany();
  await prisma.payment.deleteMany();
  await prisma.invoicePayment.deleteMany();
  await prisma.lead.deleteMany();
  await prisma.machine.deleteMany();
  await prisma.process.deleteMany();
  await prisma.qualityCheckLine.deleteMany();
  await prisma.qualityCheck.deleteMany();
  await prisma.productionMaterial.deleteMany();
  await prisma.productionBatch.deleteMany();
  await prisma.jobcardOperationAssignee.deleteMany();
  await prisma.jobcardOperation.deleteMany();
  await prisma.jobcard.deleteMany();
  await prisma.bomItem.deleteMany();
  await prisma.bom.deleteMany();
  await prisma.journalLine.deleteMany();
  await prisma.journalEntry.deleteMany();
  await prisma.purchaseReturnLine.deleteMany();
  await prisma.purchaseReturn.deleteMany();
  await prisma.grnLine.deleteMany();
  await prisma.gRN.deleteMany();
  await prisma.vendorDeliveryLine.deleteMany();
  await prisma.vendorDeliveryChallan.deleteMany();
  await prisma.jobworkLine.deleteMany();
  await prisma.jobworkChallan.deleteMany();
  await prisma.vendorWorkOrderLine.deleteMany();
  await prisma.vendorWorkOrder.deleteMany();
  await prisma.purchaseOrderLine.deleteMany();
  await prisma.purchaseOrder.deleteMany();
  await prisma.salesReturnLine.deleteMany();
  await prisma.salesReturn.deleteMany();
  await prisma.dispatchLine.deleteMany();
  await prisma.dispatchChallan.deleteMany();
  await prisma.salesInvoiceLine.deleteMany();
  await prisma.salesInvoice.deleteMany();
  await prisma.salesOrderLine.deleteMany();
  await prisma.salesOrder.deleteMany();
  await prisma.quotationLine.deleteMany();
  await prisma.quotation.deleteMany();
  await prisma.stockEntryLine.deleteMany();
  await prisma.stockEntry.deleteMany();
  await prisma.stockLedger.deleteMany();
  await prisma.item.deleteMany();
  await prisma.itemCategory.deleteMany();
  await prisma.uom.deleteMany();
  await prisma.party.deleteMany();
  await prisma.account.deleteMany();
  await prisma.warehouse.deleteMany();
  await prisma.numberSequence.deleteMany();
  await prisma.company.deleteMany();
  await prisma.department.deleteMany();
  await prisma.user.deleteMany();
  try {
    await prisma.$executeRawUnsafe("DELETE FROM sqlite_sequence");
  } catch {
    // Non-SQLite or no AUTOINCREMENT table yet.
  }
}

async function main(): Promise<void> {
  if (process.env.NODE_ENV === "production" && process.env.ALLOW_DEMO_SEED !== "true") {
    throw new Error("Refusing to run demo seed in production. Set ALLOW_DEMO_SEED=true only for staging.");
  }

  const partyIds: Record<string, number> = {};
  const itemIds: Record<string, number> = {};
  const whIds: Record<string, number> = {};
  const accIds: Record<string, number> = {};
  const soIds: Record<string, number> = {};
  const poIds: Record<string, number> = {};
  const balances: Record<string, number> = {};
  let jeSeq = 0;

  async function move(
    itemId: number,
    warehouseId: number,
    date: Date,
    refType: string,
    refId: number | null,
    refNo: string,
    qtyIn: number,
    qtyOut: number,
    notes?: string,
  ): Promise<void> {
    const key = `${itemId}:${warehouseId}`;
    const bal = r3((balances[key] ?? 0) + qtyIn - qtyOut);
    if (bal < 0) {
      throw new Error(`Seed stock went negative for ${key} (${refNo}): ${bal}`);
    }
    balances[key] = bal;
    await prisma.stockLedger.create({
      data: { itemId, warehouseId, date, refType, refId, refNo, qtyIn, qtyOut, balance: bal, notes: notes ?? null },
    });
  }

  async function journal(
    date: Date,
    narration: string,
    lines: { code: string; dr?: number; cr?: number; notes?: string }[],
  ): Promise<string> {
    const dr = r2(lines.reduce((s, l) => s + (l.dr ?? 0), 0));
    const cr = r2(lines.reduce((s, l) => s + (l.cr ?? 0), 0));
    if (Math.abs(dr - cr) > 0.01) {
      throw new Error(`Unbalanced seed journal "${narration}": Dr ${dr} != Cr ${cr}`);
    }
    jeSeq += 1;
    const number = `JE-${YY}-${String(jeSeq).padStart(5, "0")}`;
    await prisma.journalEntry.create({
      data: {
        number,
        date,
        narration,
        status: "POSTED",
        totalDebit: dr,
        totalCredit: cr,
        lines: {
          create: lines.map((l) => {
            const accountId = accIds[l.code];
            if (!accountId) throw new Error(`Missing COA account ${l.code}`);
            return { accountId, debit: l.dr ?? 0, credit: l.cr ?? 0, notes: l.notes ?? null };
          }),
        },
      },
    });
    return number;
  }

  await wipeAll();

  /* ── company + departments + users ── */
  await prisma.company.create({
    data: {
      name: "ShreeForge Industries",
      gstin: "27ABCDE1234F1Z0",
      stateCode: COMPANY_STATE,
      addressLine: "Plot 42, MIDC Bhosari",
      city: "Pune",
      pincode: "411026",
      email: "works@shreeforge.example.com",
      phone: "+91 20 4567 8900",
    },
  });

  const mch = await prisma.department.create({
    data: { code: "MCH", name: "Machining", description: "Turning, milling, drilling" },
  });
  const fab = await prisma.department.create({
    data: { code: "FAB", name: "Fabrication & Welding", description: "Cutting, forming, welding" },
  });

  const mkUser = async (
    email: string,
    name: string,
    role: Role,
    password: string,
    opts?: { hsn?: boolean; deptId?: number; partyId?: number },
  ) =>
    prisma.user.create({
      data: {
        email,
        name,
        role,
        passwordHash: await bcrypt.hash(password, 10),
        canApproveHsn: opts?.hsn ?? false,
        departmentId: opts?.deptId ?? null,
        partyId: opts?.partyId ?? null,
      },
    });

  const admin = await mkUser("admin@shreeforge.example.com", "Rajesh Forge (Admin)", Role.ADMIN, seedPassword("SEED_ADMIN_PASSWORD", "forge123"));
  await mkUser("manager@shreeforge.example.com", "Meera Joshi (Manager)", Role.MANAGER, seedPassword("SEED_MANAGER_PASSWORD", "manager123"));
  await mkUser("staff@shreeforge.example.com", "Sunil Pawar (Staff)", Role.STAFF, seedPassword("SEED_STAFF_PASSWORD", "staff123"));
  await mkUser("hsn.staff@shreeforge.example.com", "Asha Kulkarni (HSN Approver)", Role.STAFF, seedPassword("SEED_HSN_PASSWORD", "hsn123"), { hsn: true });
  const rahul = await mkUser("pe.rahul@shreeforge.example.com", "Rahul Deshmukh", Role.PROJECT_ENGINEER, seedPassword("SEED_ENGINEER_PASSWORD", "engineer123"));
  const suresh = await mkUser("dh.suresh@shreeforge.example.com", "Suresh Mane", Role.DEPARTMENT_HEAD, seedPassword("SEED_DEPT_PASSWORD", "dept123"), { deptId: mch.id });
  const prakash = await mkUser("dh.prakash@shreeforge.example.com", "Prakash Jadhav", Role.DEPARTMENT_HEAD, seedPassword("SEED_DEPT_PASSWORD", "dept123"), { deptId: fab.id });
  const ganesh = await mkUser("op.ganesh@shreeforge.example.com", "Ganesh Patil", Role.OPERATOR, seedPassword("SEED_OPERATOR_PASSWORD", "operator123"), { deptId: mch.id });
  const kiran = await mkUser("op.kiran@shreeforge.example.com", "Kiran Shinde", Role.OPERATOR, seedPassword("SEED_OPERATOR_PASSWORD", "operator123"), { deptId: mch.id });
  const mahesh = await mkUser("op.mahesh@shreeforge.example.com", "Mahesh Raut", Role.OPERATOR, seedPassword("SEED_OPERATOR_PASSWORD", "operator123"), { deptId: fab.id });

  await prisma.department.update({ where: { id: mch.id }, data: { headUserId: suresh.id } });
  await prisma.department.update({ where: { id: fab.id }, data: { headUserId: prakash.id } });

  /* ── chart of accounts (includes Cash 1005, GRN Clearing 2110, Round Off 5790, expense accounts) ── */
  const coa: [string, string, AccountType, string | null, boolean][] = [
    ["1000", "Assets", AccountType.ASSET, null, true],
    ["1005", "Cash in Hand", AccountType.ASSET, "1000", false],
    ["1100", "Sundry Debtors", AccountType.ASSET, "1000", false],
    ["1200", "Bank — Deccan Demo Bank A/C 4455", AccountType.ASSET, "1000", false],
    ["1201", "Bank — Western Ghats Demo Bank OD A/C 7781", AccountType.ASSET, "1000", false],
    ["1300", "Stock in Hand", AccountType.ASSET, "1000", false],
    ["1305", "Input GST Credit", AccountType.ASSET, "1000", false],
    ["2000", "Liabilities", AccountType.LIABILITY, null, true],
    ["2100", "Sundry Creditors", AccountType.LIABILITY, "2000", false],
    ["2110", "GRN Clearing (Unbilled Purchases)", AccountType.LIABILITY, "2000", false],
    ["2210", "Output CGST Payable", AccountType.LIABILITY, "2000", false],
    ["2220", "Output SGST Payable", AccountType.LIABILITY, "2000", false],
    ["2230", "Output IGST Payable", AccountType.LIABILITY, "2000", false],
    ["3000", "Equity", AccountType.EQUITY, null, true],
    ["3100", "Share Capital", AccountType.EQUITY, "3000", false],
    ["3200", "Opening Balance Equity", AccountType.EQUITY, "3000", false],
    ["4000", "Income", AccountType.INCOME, null, true],
    ["4100", "Sales — Forged Goods", AccountType.INCOME, "4000", false],
    ["4200", "Jobwork Income", AccountType.INCOME, "4000", false],
    ["5000", "Expenses", AccountType.EXPENSE, null, true],
    ["5050", "Cost of Goods Sold", AccountType.EXPENSE, "5000", false],
    ["5060", "Inventory Adjustment", AccountType.EXPENSE, "5000", false],
    ["5100", "Purchases — Raw Material", AccountType.EXPENSE, "5000", false],
    ["5110", "Jobwork Charges", AccountType.EXPENSE, "5000", false],
    ["5200", "Salaries & Wages", AccountType.EXPENSE, "5000", false],
    ["5300", "Rent", AccountType.EXPENSE, "5000", false],
    ["5400", "Electricity & Fuel", AccountType.EXPENSE, "5000", false],
    ["5500", "Travelling & Conveyance", AccountType.EXPENSE, "5000", false],
    ["5600", "Office & Administrative", AccountType.EXPENSE, "5000", false],
    ["5700", "Miscellaneous Expenses", AccountType.EXPENSE, "5000", false],
    ["5790", "Round Off", AccountType.EXPENSE, "5000", false],
    ["5900", "Taxes & Statutory", AccountType.EXPENSE, "5000", false],
  ];
  for (const [code, name, type, , isGroup] of coa) {
    const row = await prisma.account.create({ data: { code, name, type, isGroup } });
    accIds[code] = row.id;
  }
  for (const [code, , , parent] of coa) {
    if (parent) await prisma.account.update({ where: { code }, data: { parentId: accIds[parent] } });
  }
  // Round 6: the bank and cash ledgers receipts and payments are offered (fictional demo banks).
  await prisma.account.update({ where: { code: "1005" }, data: { isCash: true } });
  await prisma.account.update({
    where: { code: "1200" },
    data: { isBank: true, bankName: "Deccan Demo Bank", bankAccountNo: "50200012344455", bankIfsc: "DEMO0004455", bankBranch: "Chakan MIDC" },
  });
  await prisma.account.update({
    where: { code: "1201" },
    data: {
      isBank: true, bankName: "Western Ghats Demo Bank", bankAccountNo: "30910047781", bankIfsc: "DMWG0007781", bankBranch: "Bhosari",
      description: "Overdraft account for supplier payments (demo)",
    },
  });

  /* ── masters: UOMs, categories, warehouses, machines, processes ── */
  const uoms: Record<string, number> = {};
  for (const [code, name] of [["PCS", "Pieces"], ["KG", "Kilogram"], ["MTR", "Metre"], ["LTR", "Litre"]]) {
    const row = await prisma.uom.create({ data: { code, name } });
    uoms[code] = row.id;
  }
  const cats: Record<string, number> = {};
  for (const name of ["Round Bar", "Pipe", "Plate", "Flange", "Fasteners", "Finished Goods", "Consumables", "Services"]) {
    const row = await prisma.itemCategory.create({ data: { name } });
    cats[name] = row.id;
  }
  for (const [code, name] of [
    ["WH-MAIN", "Main Store"],
    ["WH-RM", "Raw Material Store"],
    ["WH-FG", "Finished Goods Store"],
    ["WH-DISP", "Dispatch Area"],
    ["WH-BAY", "Shop Floor Bays"],
  ]) {
    const row = await prisma.warehouse.create({ data: { code, name } });
    whIds[code] = row.id;
  }

  const machines: [string, string, number | null, string][] = [
    ["MC-01", "CNC Vertical Mill VMC-850", mch.id, "3-axis, 850mm travel"],
    ["MC-02", "CNC Turning Centre LC-250", mch.id, "Bar capacity 52mm"],
    ["MC-03", "Surface Grinder 400x200", mch.id, "Hydraulic, magnetic chuck"],
    ["MC-04", "Radial Drill RD-32", mch.id, "32mm capacity"],
    ["FB-01", "MIG Welding Station A", fab.id, "300A inverter"],
    ["FB-02", "Hydraulic Press 100T", fab.id, "Bending + forming dies"],
  ];
  for (const [code, name, departmentId, notes] of machines) {
    await prisma.machine.create({ data: { code, name, departmentId, notes } });
  }
  const processes: [string, string, string][] = [
    ["TURN", "Turning", "Cylindrical turning on lathe/turning centre"],
    ["MILL", "Milling", "Face, profile and slot milling"],
    ["DRILL", "Drilling", "Hole making incl. peck cycles"],
    ["GRIND", "Grinding", "Surface and cylindrical finishing"],
    ["WELD", "Welding", "MIG/TIG joining of fabrications"],
    ["FAB", "Fabrication", "Bending, forming, press work"],
    ["ASSY", "Assembly", "Sub-assembly and final assembly"],
    ["INSP", "Inspection", "In-process and final quality check"],
    ["PACK", "Packing", "Preservation and dispatch packing"],
  ];
  for (const [code, name, description] of processes) {
    await prisma.process.create({ data: { code, name, description } });
  }

  /* ── parties ── */
  const mseb: Record<string, string> = {
    "C-0001": "041234567890",
    "C-0002": "041239876543",
    "C-0005": "041245678912",
    "C-0010": "041265432198",
    "S-0001": "041271234567",
    "S-0004": "041287654321",
  };
  const parties: [string, string, PartyType, number, string, string][] = [
    ["C-0001", "Precision Auto Components Pvt Ltd", PartyType.CUSTOMER, 27, "27AAFCP9876K1ZJ", "Pune"],
    ["C-0002", "Koyna Hydraulics Ltd", PartyType.CUSTOMER, 27, "27AAACK5555M1Z5", "Pune"],
    ["C-0003", "Bavdhan Forge Equipment", PartyType.CUSTOMER, 27, "27AABCB1429P1ZI", "Pune"],
    ["C-0004", "Gujarat Forge Works LLP", PartyType.CUSTOMER, 24, "24AAHFG1234R1Z8", "Ahmedabad"],
    ["C-0005", "Vikrant Pumps & Valves", PartyType.CUSTOMER, 27, "27AADCV2233L1Z8", "Pimpri"],
    ["C-0006", "Karnataka Machine Tools", PartyType.CUSTOMER, 29, "29AAGCK7788N1ZE", "Bangalore"],
    ["C-0007", "Siddhi Steel Traders", PartyType.CUSTOMER, 27, "27AAHPS4455Q1ZU", "Pune"],
    ["C-0008", "Anand Marine Engineering", PartyType.CUSTOMER, 27, "27AACFA3355G1ZQ", "Chakan"],
    ["C-0009", "Rajkot Engineering Works", PartyType.CUSTOMER, 24, "24AAECR9911J1Z6", "Rajkot"],
    ["C-0010", "Shakti Gearboxes India", PartyType.CUSTOMER, 27, "27AABCS1122D1Z0", "Nashik"],
    ["C-0011", "Deccan Thermal Systems", PartyType.CUSTOMER, 27, "27AAFCD7789E1Z8", "Pune"],
    ["C-0012", "Mumbai Port Fabricators", PartyType.CUSTOMER, 27, "27AAFCM5566B1ZI", "Mumbai"],
    ["C-0013", "Tamil Nadu Agro Machinery", PartyType.CUSTOMER, 33, "33AAECA2244T1ZG", "Coimbatore"],
    ["C-0014", "Nagpur Foundry Cluster", PartyType.CUSTOMER, 27, "27AACFN8890H1ZT", "Nagpur"],
    ["C-0015", "Hyderabad Pumps Co", PartyType.CUSTOMER, 36, "36AAGCH6677S1ZI", "Hyderabad"],
    ["C-0016", "Aurangabad Auto Ancillaries", PartyType.CUSTOMER, 27, "27AAJCA9988F1Z0", "Aurangabad"],
    ["S-0001", "Mahavir Metals & Alloys", PartyType.SUPPLIER, 27, "27AAQCM3311J1ZB", "Pune"],
    ["S-0002", "Jejuri Steel Distribution", PartyType.SUPPLIER, 27, "27AAACJ7788K1ZV", "Pune"],
    ["S-0003", "Sorath Alloys Rajkot", PartyType.SUPPLIER, 24, "24AAACS4456F1ZK", "Rajkot"],
    ["S-0004", "Venkateswara Steels", PartyType.SUPPLIER, 27, "27AAFCV1234C1ZQ", "Chakan"],
    ["S-0005", "Kundalika Ispat Ltd", PartyType.SUPPLIER, 27, "27AAKCK5678L1ZP", "Pune"],
    ["S-0006", "Sunrise Hardware & Fasteners", PartyType.SUPPLIER, 27, "27AABSS9012E1ZO", "Pimpri"],
    ["S-0007", "Bhagwati Lubricants", PartyType.SUPPLIER, 27, "27AAHBB6677C1ZL", "Pune"],
    ["S-0008", "Precision Tool Room Services", PartyType.SUPPLIER, 27, "27AAFCT6789D1ZW", "Pune"],
  ];
  const partyStateOf = (code: string) => parties.find((p) => p[0] === code)![3];
  for (const [code, name, type, stateCode, gstin, city] of parties) {
    const row = await prisma.party.create({
      data: {
        code,
        name,
        type,
        gstin,
        stateCode,
        city,
        addressLine: "MIDC Area",
        pincode: "411026",
        creditLimit: type === PartyType.CUSTOMER ? 500000 : 0,
        creditDays: 30,
        msebNo: mseb[code] ?? null,
      },
    });
    partyIds[code] = row.id;
  }
  const vendorS1 = await mkUser("vendor.s0001@shreeforge.example.com", "S-0001 Vendor Portal", Role.VENDOR, seedPassword("SEED_VENDOR_PASSWORD", "vendor123"), { partyId: partyIds["S-0001"] });
  await mkUser("vendor.s0004@shreeforge.example.com", "S-0004 Vendor Portal", Role.VENDOR, seedPassword("SEED_VENDOR_PASSWORD", "vendor123"), { partyId: partyIds["S-0004"] });

  /* ── items + sizes + rate history ── */
  const sizes: Record<string, string> = {
    "RB-20-SS304": "20mm",
    "RB-25-EN8": "25mm",
    "RB-30-EN19": "30mm",
    "RB-40-SS316": "40mm",
    "RB-50-EN8": "50mm",
    "RB-60-MS": "60mm",
    "PP-50-SS304": "50NB",
    "PP-80-SS316": "80NB",
    "PP-100-MS": "100NB",
    "PL-12-SS304": "12mm",
    "PL-20-MS": "20mm",
    "PL-25-SS316": "25mm",
  };
  const items: [string, string, ItemType, string, string, number, number, number, number, string, number][] = [
    ["RB-20-SS304", "SS 304 Round Bar 20mm", ItemType.RAW_MATERIAL, "Round Bar", "SS 304", 2.47, 210, 0, 100, "7218", 18],
    ["RB-25-EN8", "EN8 Round Bar 25mm", ItemType.RAW_MATERIAL, "Round Bar", "EN8", 3.85, 92, 0, 150, "7228", 18],
    ["RB-30-EN19", "EN19 Round Bar 30mm", ItemType.RAW_MATERIAL, "Round Bar", "EN19", 5.55, 118, 0, 80, "7228", 18],
    ["RB-40-SS316", "SS 316 Round Bar 40mm", ItemType.RAW_MATERIAL, "Round Bar", "SS 316", 9.89, 320, 0, 40, "7218", 18],
    ["RB-50-EN8", "EN8 Round Bar 50mm", ItemType.RAW_MATERIAL, "Round Bar", "EN8", 15.41, 88, 0, 60, "7228", 18],
    ["RB-60-MS", "MS Round Bar 60mm", ItemType.RAW_MATERIAL, "Round Bar", "MS", 22.2, 62, 0, 40, "7214", 18],
    ["PP-50-SS304", "SS 304 Pipe 50 NB Sch 40", ItemType.RAW_MATERIAL, "Pipe", "SS 304", 5.1, 340, 0, 60, "7306", 18],
    ["PP-80-SS316", "SS 316 Pipe 80 NB Sch 40", ItemType.RAW_MATERIAL, "Pipe", "SS 316", 9.2, 480, 0, 30, "7306", 18],
    ["PP-100-MS", "MS Pipe 100 NB", ItemType.RAW_MATERIAL, "Pipe", "MS", 11.0, 78, 0, 25, "7306", 18],
    ["PL-12-SS304", "SS 304 Plate 12mm", ItemType.RAW_MATERIAL, "Plate", "SS 304", 94.2, 295, 0, 12, "7219", 18],
    ["PL-20-MS", "MS Plate 20mm", ItemType.RAW_MATERIAL, "Plate", "MS", 157.0, 58, 0, 10, "7208", 18],
    ["PL-25-SS316", "SS 316 Plate 25mm", ItemType.RAW_MATERIAL, "Plate", "SS 316", 196.25, 385, 0, 8, "7219", 18],
    ["FL-BLK-DN50", "Flange Blank DN50", ItemType.SEMI_FINISHED, "Flange", "SS 304", 3.9, 0, 0, 0, "7307", 18],
    ["FL-BLK-DN80", "Flange Blank DN80", ItemType.SEMI_FINISHED, "Flange", "SS 316", 8.1, 0, 0, 0, "7307", 18],
    ["HW-BOLT-M16", "Hex Bolt M16 x 60", ItemType.CONSUMABLE, "Fasteners", "MS", 0.12, 18, 0, 800, "7318", 18],
    ["HW-NUT-M16", "Hex Nut M16", ItemType.CONSUMABLE, "Fasteners", "MS", 0.04, 7, 0, 900, "7318", 18],
    ["CON-COOLANT", "Cutting Coolant 20L", ItemType.CONSUMABLE, "Consumables", "", 0, 1400, 0, 15, "3403", 18],
    ["CON-GLOVES", "Safety Gloves (pair)", ItemType.CONSUMABLE, "Consumables", "", 0, 90, 0, 50, "6116", 12],
    ["FG-FLANGE-DN50-SS304", "Machined Flange DN50 SS304", ItemType.FINISHED, "Finished Goods", "SS 304", 3.7, 0, 1450, 20, "7307", 18],
    ["FG-FLANGE-DN80-SS316", "Machined Flange DN80 SS316", ItemType.FINISHED, "Finished Goods", "SS 316", 7.7, 0, 3100, 10, "7307", 18],
    ["FG-SHAFT-EN8-40", "Machined Shaft EN8 40mm", ItemType.FINISHED, "Finished Goods", "EN8", 9.8, 0, 1650, 15, "8483", 18],
    ["FG-GEAR-BLANK-EN19", "Gear Blank EN19", ItemType.FINISHED, "Finished Goods", "EN19", 11.2, 0, 2400, 8, "8483", 18],
    ["FG-STUD-BOLT-KIT", "Stud Bolt Kit ASTM", ItemType.FINISHED, "Finished Goods", "MS", 4.5, 0, 1150, 12, "7318", 18],
    ["FG-PIPE-SPOOL-SS304", "Pipe Spool SS304 machined", ItemType.FINISHED, "Finished Goods", "SS 304", 21.0, 0, 7800, 4, "7306", 18],
    ["SF-SHAFT-ROUGH", "Rough Turned Shaft", ItemType.SEMI_FINISHED, "Finished Goods", "EN8", 10.4, 0, 0, 0, "8483", 18],
    ["SRV-MACHINING", "CNC Machining Service", ItemType.SERVICE, "Services", "", 0, 0, 350, 0, "998719", 18],
  ];
  for (const [code, name, type, category, metal, weightKg, purchaseRate, saleRate, minStock, hsnCode, gstRate] of items) {
    const row = await prisma.item.create({
      data: {
        code,
        name,
        type,
        categoryId: cats[category],
        uomId: uoms.PCS,
        hsnCode,
        gstRate,
        purchaseRate,
        saleRate,
        minStock,
        weightKg: weightKg || null,
        metal: metal || null,
        size: sizes[code] ?? null,
        shape: code.startsWith("RB") ? "roundbar" : code.startsWith("PP") ? "pipe" : code.startsWith("PL") ? "plate" : null,
      },
    });
    itemIds[code] = row.id;
  }

  await prisma.itemRateHistory.createMany({
    data: [
      { itemId: itemIds["RB-20-SS304"], purchaseRate: 195, saleRate: 240, source: "CREATE", changedAt: daysAgo(40) },
      { itemId: itemIds["RB-20-SS304"], purchaseRate: 204, saleRate: 240, source: "GRN", refNo: "GRN-26-00001", changedAt: daysAgo(25) },
      { itemId: itemIds["RB-20-SS304"], purchaseRate: 210, saleRate: 262, source: "MANUAL", changedAt: daysAgo(6) },
      { itemId: itemIds["RB-25-EN8"], purchaseRate: 84, saleRate: 110, source: "CREATE", changedAt: daysAgo(38) },
      { itemId: itemIds["RB-25-EN8"], purchaseRate: 92, saleRate: 118, source: "MANUAL", changedAt: daysAgo(12) },
    ],
  });

  // Items pending/submitted for HSN approval
  const coupling = await prisma.item.create({
    data: { code: "FG-COUPLING-DN50", name: "Machined Coupling DN50 EN9", type: ItemType.FINISHED, metal: "EN9", size: "50mm", gstRate: 18 },
  });
  const sprocket = await prisma.item.create({
    data: { code: "FG-SPROCKET-EN9", name: "Sprocket Blank EN9 32T", type: ItemType.FINISHED, metal: "EN9", size: "32T", gstRate: 18 },
  });
  const ink = await prisma.item.create({
    data: { code: "CON-DRAWING-INK", name: "Drawing Ink (blueprint)", type: ItemType.CONSUMABLE, gstRate: 18 },
  });
  const bracket = await prisma.item.create({
    data: { code: "FG-BRACKET-QT", name: "Quenched & Tempered Bracket", type: ItemType.FINISHED, metal: "MS", size: "6in", gstRate: 18 },
  });
  await prisma.hsnTask.createMany({
    data: [
      { itemId: coupling.id, urgency: "OPTIONAL", requestedAt: daysAgo(9), dueAt: daysAgo(2) },
      { itemId: sprocket.id, urgency: "URGENT", requestedAt: daysAgo(11), dueAt: daysAgo(4) },
      { itemId: ink.id, urgency: "OPTIONAL", requestedAt: daysAgo(0), dueAt: inDays(7) },
      { itemId: bracket.id, status: "SUBMITTED", urgency: "OPTIONAL", hsn: "732619", requestedAt: daysAgo(5), dueAt: inDays(2), submittedAt: daysAgo(1) },
    ],
  });

  /* ── opening stock (1 Oct 2026) ── */
  const opening: [string, string, number][] = [
    ["WH-RM", "RB-20-SS304", 500], ["WH-RM", "RB-25-EN8", 400], ["WH-RM", "RB-30-EN19", 300], ["WH-RM", "RB-40-SS316", 200],
    ["WH-RM", "RB-50-EN8", 150], ["WH-RM", "RB-60-MS", 100], ["WH-RM", "PP-50-SS304", 120], ["WH-RM", "PP-80-SS316", 80],
    ["WH-RM", "PP-100-MS", 60], ["WH-RM", "PL-12-SS304", 40], ["WH-RM", "PL-20-MS", 25], ["WH-RM", "PL-25-SS316", 18],
    ["WH-RM", "HW-BOLT-M16", 2000], ["WH-RM", "HW-NUT-M16", 2400], ["WH-RM", "CON-COOLANT", 40], ["WH-RM", "CON-GLOVES", 120],
    ["WH-FG", "FG-FLANGE-DN50-SS304", 200], ["WH-FG", "FG-FLANGE-DN80-SS316", 60], ["WH-FG", "FG-SHAFT-EN8-40", 60],
    ["WH-FG", "FG-GEAR-BLANK-EN19", 30], ["WH-FG", "FG-STUD-BOLT-KIT", 90], ["WH-MAIN", "HW-BOLT-M16", 500],
  ];
  for (const [wh, code, qty] of opening) {
    await move(itemIds[code], whIds[wh], D("2026-10-01"), "OPENING", null, `SE-${YY}-00001`, qty, 0);
  }
  await prisma.stockEntry.create({
    data: {
      number: `SE-${YY}-00001`,
      date: D("2026-10-01"),
      warehouseId: whIds["WH-RM"],
      type: "OPENING",
      status: "POSTED",
      notes: "Opening balances FY 2026-27",
      lines: { create: opening.map(([, code, qty]) => ({ itemId: itemIds[code], qty })) },
    },
  });

  /* ── purchasing flow (GRN posts Dr 1300 / Cr 2110 GRN Clearing) ── */
  let poSeq = 0;
  let grnSeq = 0;
  async function createPo(
    date: string,
    expected: string,
    lines: [string, number, number][],
    status: PurchaseStatus,
    supplier: string,
  ): Promise<string> {
    poSeq += 1;
    const number = `PO-${YY}-${String(poSeq).padStart(5, "0")}`;
    const ls = lines.map(([it, qty, rate]) => ({
      itemId: itemIds[it],
      description: it,
      qty,
      rate,
      gstRate: 18,
      amount: r2(qty * rate),
    }));
    const subtotal = r2(ls.reduce((s, l) => s + l.amount, 0));
    const gst = r2(subtotal * 0.18);
    const approved = ([
      PurchaseStatus.APPROVED,
      PurchaseStatus.RECEIVED,
      PurchaseStatus.PARTIALLY_RECEIVED,
    ] as PurchaseStatus[]).includes(status);
    const row = await prisma.purchaseOrder.create({
      data: {
        number,
        date: D(date),
        expectedDate: D(expected),
        partyId: partyIds[supplier],
        status,
        subtotal,
        gstTotal: gst,
        total: r2(subtotal + gst),
        approvedById: approved ? admin.id : null,
        approvedAt: approved ? D(date) : null,
        lines: { create: ls },
      },
    });
    poIds[number] = row.id;
    return number;
  }

  const po1 = await createPo("2026-10-05", "2026-10-20", [["RB-20-SS304", 300, 210], ["RB-25-EN8", 200, 92]], PurchaseStatus.RECEIVED, "S-0001");
  const po2 = await createPo("2026-10-12", "2026-11-02", [["PL-12-SS304", 20, 295], ["PL-25-SS316", 10, 385]], PurchaseStatus.RECEIVED, "S-0003");
  const po3 = await createPo("2026-11-10", "2026-11-25", [["PP-50-SS304", 100, 340], ["PP-80-SS316", 40, 480]], PurchaseStatus.PARTIALLY_RECEIVED, "S-0002");
  await createPo("2026-12-02", "2026-12-18", [["HW-BOLT-M16", 1000, 18], ["HW-NUT-M16", 1200, 7]], PurchaseStatus.PENDING_APPROVAL, "S-0006");
  await createPo("2026-12-05", "2026-12-22", [["CON-COOLANT", 30, 1400]], PurchaseStatus.PENDING_APPROVAL, "S-0007");
  await createPo("2026-12-08", "2026-12-28", [["RB-40-SS316", 80, 320]], PurchaseStatus.DRAFT, "S-0004");

  async function createGrn(
    poNum: string | null,
    date: string,
    supplier: string,
    lines: [string, number, number][],
    status: GrnStatus,
  ) {
    grnSeq += 1;
    const number = `GRN-${YY}-${String(grnSeq).padStart(5, "0")}`;
    const ls = lines.map(([it, qty, rate]) => ({
      itemId: itemIds[it],
      qty,
      qtyAccepted: status === "ACCEPTED" ? qty : 0,
      qtyRejected: 0,
      rate,
    }));
    const row = await prisma.gRN.create({
      data: {
        number,
        date: D(date),
        poId: poNum ? poIds[poNum] : null,
        partyId: partyIds[supplier],
        status,
        vehicleNo: "MH12 QR 4521",
        lines: { create: ls },
      },
    });
    if (status === "ACCEPTED") {
      const subtotal = r2(ls.reduce((s, l) => s + l.qty * l.rate, 0));
      for (const l of ls) await move(l.itemId, whIds["WH-RM"], D(date), "GRN", row.id, number, l.qty, 0);
      await journal(D(date), `Goods receipt ${number} accepted (GRN accrual)`, [
        { code: "1300", dr: subtotal },
        { code: "2110", cr: subtotal },
      ]);
    }
    return row;
  }

  await createGrn(po1, "2026-10-18", "S-0001", [["RB-20-SS304", 300, 210], ["RB-25-EN8", 200, 92]], "ACCEPTED");
  const grn2 = await createGrn(po2, "2026-11-01", "S-0003", [["PL-12-SS304", 20, 295], ["PL-25-SS316", 10, 385]], "ACCEPTED");
  await createGrn(po3, "2026-11-20", "S-0002", [["PP-50-SS304", 60, 340]], "ACCEPTED");
  await createGrn(null, "2026-11-28", "S-0005", [["CON-COOLANT", 10, 1400]], "ACCEPTED");
  await createGrn(null, "2026-12-09", "S-0004", [["RB-40-SS316", 40, 320]], "PENDING");

  // Purchase return against unbilled GRN-26-00002 (S-0003 is state 24 -> IGST)
  const prTax = gstSplit(2950, partyStateOf("S-0003"));
  const pr = await prisma.purchaseReturn.create({
    data: {
      number: `PR-${YY}-00001`,
      date: D("2026-11-25"),
      grnId: grn2.id,
      partyId: partyIds["S-0003"],
      status: "PROCESSED",
      subtotal: 2950,
      cgst: prTax.cgst,
      sgst: prTax.sgst,
      igst: prTax.igst,
      total: prTax.total,
      notes: "Plate thickness out of tolerance",
      lines: { create: [{ itemId: itemIds["PL-12-SS304"], qty: 10, rate: 295, amount: 2950 }] },
    },
  });
  await move(itemIds["PL-12-SS304"], whIds["WH-RM"], D("2026-11-25"), "GRN_RETURN", pr.id, pr.number, 0, 10);
  await journal(D("2026-11-25"), `Purchase return ${pr.number} (unbilled GRN)`, [
    { code: "2110", dr: 2950 },
    { code: "1300", cr: 2950 },
  ]);

  // Two draft vendor bills (ready to post via UI/API)
  await prisma.vendorBill.create({
    data: {
      number: `VB-${YY}-00001`,
      date: daysAgo(1),
      dueDate: inDays(30),
      partyId: partyIds["S-0001"],
      status: "DRAFT",
      subtotal: 85000,
      gstTotal: 15300,
      total: 100300,
      notes: "Tooling regrind — 40 carbide inserts",
      lines: { create: [{ description: "Carbide insert regrind (40 nos)", qty: 40, rate: 2125, amount: 85000 }] },
    },
  });
  await prisma.vendorBill.create({
    data: {
      number: `VB-${YY}-00002`,
      date: daysAgo(1),
      dueDate: inDays(15),
      partyId: partyIds["S-0002"],
      status: "DRAFT",
      subtotal: 126000,
      gstTotal: 22680,
      total: 148680,
      notes: "SS-316L round bar 60mm — 200 kg",
      lines: { create: [{ description: "SS-316L round bar 60mm", qty: 200, rate: 630, amount: 126000 }] },
    },
  });

  /* ── quotations → sales orders → invoices ── */
  let qtnSeq = 0;
  let soSeq = 0;
  let invSeq = 0;
  let paySeq = 0;
  let dcSeq = 0;
  const qtnIds: Record<string, number> = {};

  async function createQuotation(date: string, customer: string, lines: [string, number, number][], status: DocStatus) {
    qtnSeq += 1;
    const number = `QTN-${YY}-${String(qtnSeq).padStart(5, "0")}`;
    const ls = lines.map(([it, qty, rate]) => ({ itemId: itemIds[it], description: it, qty, rate, gstRate: 18, amount: r2(qty * rate) }));
    const subtotal = r2(ls.reduce((s, l) => s + l.amount, 0));
    const t = gstSplit(subtotal, partyStateOf(customer));
    const row = await prisma.quotation.create({
      data: {
        number,
        date: D(date),
        validTill: D("2026-12-31"),
        partyId: partyIds[customer],
        status,
        subtotal,
        cgst: t.cgst,
        sgst: t.sgst,
        igst: t.igst,
        total: t.total,
        lines: { create: ls },
      },
    });
    qtnIds[number] = row.id;
    return number;
  }

  const q1 = await createQuotation("2026-10-06", "C-0001", [["FG-FLANGE-DN50-SS304", 120, 1450], ["FG-STUD-BOLT-KIT", 20, 1150]], DocStatus.CONVERTED);
  const q2 = await createQuotation("2026-10-14", "C-0002", [["FG-SHAFT-EN8-40", 40, 1650]], DocStatus.CONVERTED);
  const q3 = await createQuotation("2026-11-05", "C-0004", [["FG-FLANGE-DN80-SS316", 25, 3100]], DocStatus.CONVERTED);
  await createQuotation("2026-11-18", "C-0006", [["FG-GEAR-BLANK-EN19", 12, 2400]], DocStatus.REJECTED);
  await createQuotation("2026-11-25", "C-0005", [["FG-PIPE-SPOOL-SS304", 4, 7800]], DocStatus.SENT);
  await createQuotation("2026-12-05", "C-0010", [["FG-FLANGE-DN50-SS304", 200, 1420]], DocStatus.APPROVED);

  async function createSo(date: string, customer: string, lines: [string, number, number][], status: SalesOrderStatus, qtn?: string) {
    soSeq += 1;
    const number = `SO-${YY}-${String(soSeq).padStart(5, "0")}`;
    const shipped = status === SalesOrderStatus.DISPATCHED || status === SalesOrderStatus.COMPLETED;
    const ls = lines.map(([it, qty, rate]) => ({
      itemId: itemIds[it],
      description: it,
      qty,
      qtyDispatched: shipped ? qty : 0,
      rate,
      gstRate: 18,
      amount: r2(qty * rate),
    }));
    const subtotal = r2(ls.reduce((s, l) => s + l.amount, 0));
    const t = gstSplit(subtotal, partyStateOf(customer));
    const row = await prisma.salesOrder.create({
      data: {
        number,
        date: D(date),
        partyId: partyIds[customer],
        quotationId: qtn ? qtnIds[qtn] : null,
        status,
        subtotal,
        cgst: t.cgst,
        sgst: t.sgst,
        igst: t.igst,
        total: t.total,
        lines: { create: ls },
      },
    });
    soIds[number] = row.id;
    return number;
  }

  const so1 = await createSo("2026-10-08", "C-0001", [["FG-FLANGE-DN50-SS304", 120, 1450], ["FG-STUD-BOLT-KIT", 20, 1150]], SalesOrderStatus.COMPLETED, q1);
  const so2 = await createSo("2026-10-16", "C-0002", [["FG-SHAFT-EN8-40", 40, 1650]], SalesOrderStatus.COMPLETED, q2);
  const so3 = await createSo("2026-11-06", "C-0003", [["FG-FLANGE-DN50-SS304", 60, 1450]], SalesOrderStatus.DISPATCHED);
  const so4 = await createSo("2026-11-08", "C-0004", [["FG-FLANGE-DN80-SS316", 25, 3100]], SalesOrderStatus.COMPLETED, q3);
  await createSo("2026-11-12", "C-0005", [["FG-SHAFT-EN8-40", 25, 1650]], SalesOrderStatus.DISPATCHED);
  await createSo("2026-11-20", "C-0007", [["FG-STUD-BOLT-KIT", 30, 1150]], SalesOrderStatus.PROCESSING);
  await createSo("2026-11-28", "C-0008", [["FG-GEAR-BLANK-EN19", 15, 2400]], SalesOrderStatus.CONFIRMED);
  await createSo("2026-12-02", "C-0011", [["FG-FLANGE-DN50-SS304", 80, 1450]], SalesOrderStatus.CONFIRMED);
  await createSo("2026-12-09", "C-0009", [["FG-PIPE-SPOOL-SS304", 3, 7800]], SalesOrderStatus.DRAFT);
  await createSo("2026-12-12", "C-0012", [["FG-FLANGE-DN50-SS304", 50, 1460], ["FG-FLANGE-DN80-SS316", 10, 3100]], SalesOrderStatus.DRAFT);

  async function createInvoice(
    date: string,
    dueDate: string,
    customer: string,
    lines: [string, number, number][],
    status: InvoiceStatus,
    payments: [string, number, string][] = [],
    notes?: string,
  ) {
    invSeq += 1;
    const number = `INV-${YY}-${String(invSeq).padStart(5, "0")}`;
    const ls = lines.map(([it, qty, rate]) => ({
      itemId: itemIds[it],
      description: it,
      qty,
      rate,
      gstRate: 18,
      amount: r2(qty * rate),
    }));
    const subtotal = r2(ls.reduce((s, l) => s + l.amount, 0));
    const t = gstSplit(subtotal, partyStateOf(customer));
    const paid = r2(payments.reduce((s, p) => s + p[1], 0));
    const row = await prisma.salesInvoice.create({
      data: {
        number,
        date: D(date),
        dueDate: D(dueDate),
        partyId: partyIds[customer],
        status,
        subtotal,
        cgst: t.cgst,
        sgst: t.sgst,
        igst: t.igst,
        total: t.total,
        amountPaid: paid,
        notes: notes ?? null,
        lines: { create: ls },
      },
    });
    if (status !== InvoiceStatus.DRAFT) {
      await journal(D(date), `Sales invoice ${number} issued`, [
        { code: "1100", dr: t.total },
        { code: "4100", cr: subtotal },
        ...(t.cgst ? [{ code: "2210", cr: t.cgst }] : []),
        ...(t.sgst ? [{ code: "2220", cr: t.sgst }] : []),
        ...(t.igst ? [{ code: "2230", cr: t.igst }] : []),
      ]);
    }
    for (const [pdate, amount, mode] of payments) {
      paySeq += 1;
      const pnum = `PAY-${YY}-${String(paySeq).padStart(5, "0")}`;
      await prisma.payment.create({
        data: { number: pnum, date: D(pdate), direction: "RECEIPT", partyId: partyIds[customer], invoiceId: row.id, amount, mode, reference: `UTR${9000 + paySeq}` },
      });
      await prisma.invoicePayment.create({
        data: { invoiceId: row.id, date: D(pdate), amount, mode, reference: `UTR${9000 + paySeq}` },
      });
      await journal(D(pdate), `Payment ${pnum} (receipt)`, [
        { code: mode === "CASH" ? "1005" : "1200", dr: amount },
        { code: "1100", cr: amount },
      ]);
    }
    return row;
  }

  const inv1 = await createInvoice("2026-10-10", "2026-11-09", "C-0001", [["FG-FLANGE-DN50-SS304", 120, 1450], ["FG-STUD-BOLT-KIT", 20, 1150]], InvoiceStatus.PAID, [["2026-11-05", 232460, "BANK"]]);
  await createInvoice("2026-10-18", "2026-11-17", "C-0002", [["FG-SHAFT-EN8-40", 40, 1650]], InvoiceStatus.PAID, [["2026-10-28", 77880, "BANK"]]);
  await createInvoice("2026-11-06", "2026-12-05", "C-0003", [["FG-FLANGE-DN50-SS304", 60, 1450]], InvoiceStatus.PAID, [["2026-11-15", 102660, "UPI"]]);
  await createInvoice("2026-11-09", "2026-12-08", "C-0004", [["FG-FLANGE-DN80-SS316", 25, 3100]], InvoiceStatus.PAID, [["2026-11-20", 91450, "BANK"]]);
  await createInvoice("2026-12-02", "2026-12-17", "C-0011", [["FG-FLANGE-DN50-SS304", 40, 1450]], InvoiceStatus.PAID, [["2026-12-08", 68440, "BANK"]]);
  const inv6 = await createInvoice("2026-11-13", "2026-12-12", "C-0005", [["FG-SHAFT-EN8-40", 25, 1650]], InvoiceStatus.PARTIALLY_PAID, [["2026-11-25", 24680, "BANK"]]);
  await createInvoice("2026-11-22", "2026-12-21", "C-0007", [["FG-STUD-BOLT-KIT", 30, 1150]], InvoiceStatus.PARTIALLY_PAID, [["2026-12-01", 20000, "UPI"]]);
  await createInvoice("2026-12-06", "2026-12-31", "C-0010", [["FG-FLANGE-DN50-SS304", 100, 1420]], InvoiceStatus.PARTIALLY_PAID, [["2026-12-10", 100000, "BANK"]]);
  await createInvoice("2026-11-01", "2026-11-30", "C-0006", [["FG-GEAR-BLANK-EN19", 8, 2400]], InvoiceStatus.OVERDUE, [["2026-11-18", 10000, "BANK"]]);
  await createInvoice("2026-11-04", "2026-11-20", "C-0008", [["FG-SHAFT-EN8-40", 18, 1650]], InvoiceStatus.OVERDUE);
  await createInvoice("2026-11-26", "2026-12-10", "C-0012", [["FG-FLANGE-DN50-SS304", 30, 1460]], InvoiceStatus.OVERDUE);
  await createInvoice("2026-11-29", "2026-12-14", "C-0013", [["FG-PIPE-SPOOL-SS304", 2, 7800]], InvoiceStatus.OVERDUE);
  await createInvoice("2026-12-10", "2027-01-09", "C-0014", [["FG-FLANGE-DN80-SS316", 8, 3100]], InvoiceStatus.ISSUED);
  await createInvoice("2026-12-14", "2027-01-13", "C-0015", [["FG-STUD-BOLT-KIT", 40, 1150]], InvoiceStatus.DRAFT);
  const inv15 = await createInvoice("2026-12-13", "2026-12-27", "C-0005", [["FG-SHAFT-EN8-40", 10, 1450]], InvoiceStatus.ISSUED, [], "Consumables & spares follow-up order");

  // Multi-invoice combined receipt across inv6 + inv15 (C-0005)
  paySeq += 1;
  const allocPayNo = `PAY-${YY}-${String(paySeq).padStart(5, "0")}`;
  const allocA = r2((Number(inv6.total) - Number(inv6.amountPaid)) * 0.5);
  const allocB = r2(Number(inv15.total) * 0.4);
  const allocTotal = r2(allocA + allocB);
  const allocPay = await prisma.payment.create({
    data: {
      number: allocPayNo,
      date: daysAgo(1),
      direction: "RECEIPT",
      partyId: partyIds["C-0005"],
      amount: allocTotal,
      mode: "BANK",
      accountId: accIds["1200"],
      reference: "UTR-88213-4471",
      notes: `Combined receipt across ${inv6.number} + ${inv15.number}`,
    },
  });
  for (const [inv, amt] of [[inv6, allocA], [inv15, allocB]] as const) {
    await prisma.paymentAllocation.create({ data: { paymentId: allocPay.id, invoiceId: inv.id, amount: amt } });
    await prisma.invoicePayment.create({ data: { invoiceId: inv.id, date: daysAgo(1), amount: amt, mode: "BANK", reference: "UTR-88213-4471" } });
    const paid = r2(Number(inv.amountPaid) + amt);
    await prisma.salesInvoice.update({
      where: { id: inv.id },
      data: { amountPaid: paid, status: paid >= Number(inv.total) - 0.01 ? InvoiceStatus.PAID : InvoiceStatus.PARTIALLY_PAID },
    });
  }
  await journal(daysAgo(1), `Receipt ${allocPayNo} — combined allocation`, [
    { code: "1200", dr: allocTotal },
    { code: "1100", cr: allocTotal },
  ]);

  /* ── manufacturing: BOMs, jobcards, production batches (run before dispatch stock OUT) ── */
  const boms: [string, string, string, [string, number][]][] = [
    ["BOM-FL-DN50", "Flange DN50 SS304 machining", "FG-FLANGE-DN50-SS304", [["RB-20-SS304", 1], ["HW-BOLT-M16", 4], ["HW-NUT-M16", 4]]],
    ["BOM-FL-DN80", "Flange DN80 SS316 machining", "FG-FLANGE-DN80-SS316", [["RB-40-SS316", 1], ["HW-BOLT-M16", 8], ["HW-NUT-M16", 8]]],
    ["BOM-SH-40", "Shaft EN8 40mm machining", "FG-SHAFT-EN8-40", [["RB-25-EN8", 1]]],
    ["BOM-GB-EN19", "Gear blank EN19", "FG-GEAR-BLANK-EN19", [["RB-30-EN19", 1]]],
    ["BOM-SB-KIT", "Stud bolt kit assembly", "FG-STUD-BOLT-KIT", [["RB-20-SS304", 1], ["HW-NUT-M16", 8]]],
    ["BOM-FL-BLK-DN50", "DN50 flange blank machining", "FL-BLK-DN50", [["RB-20-SS304", 1]]],
    ["BOM-PIPE-SPOOL-DN50", "DN50 pipe spool with machined flange blanks", "FG-PIPE-SPOOL-SS304", [["FL-BLK-DN50", 2], ["PP-50-SS304", 1], ["HW-BOLT-M16", 8]]],
  ];
  const bomIds: Record<string, number> = {};
  for (const [code, name, fg, comps] of boms) {
    const row = await prisma.bom.create({
      data: { code, name, finishedItemId: itemIds[fg], items: { create: comps.map(([it, qty]) => ({ itemId: itemIds[it], qty })) } },
    });
    bomIds[code] = row.id;
  }

  let jcSeq = 0;
  const OPS: Record<string, [string, string, string][]> = {
    flange: [["Facing & Drilling", "CNC-VMC-02", "S. Pawar"], ["Boring", "LATHE-04", "S. Pawar"], ["Grooving", "LATHE-05", "D. Salunkhe"], ["Deburr & Inspection", "BENCH-01", "R. Patil"]],
    shaft: [["OD Turning", "LATHE-01", "S. Pawar"], ["Keyway Milling", "MILL-03", "D. Salunkhe"], ["Surface Grinding", "GRIND-01", "K. More"], ["Final Inspection", "BENCH-01", "R. Patil"]],
    gear: [["Blanking", "PRESS-01", "V. Jadhav"], ["Hobbing", "HOBB-01", "V. Jadhav"], ["Heat Treatment", "HT-FURNACE", "M. Shaikh"], ["Hardness Check", "BENCH-01", "R. Patil"]],
  };
  async function createJobcard(
    date: string,
    customer: string | null,
    item: string | null,
    desc: string,
    qty: number,
    status: JobcardStatus,
    ops: [string, string, string][],
    opStatuses: OperationStatus[],
    qtyProduced = 0,
    priority: Priority = Priority.MEDIUM,
  ) {
    jcSeq += 1;
    const number = `JC-${YY}-${String(jcSeq).padStart(5, "0")}`;
    const row = await prisma.jobcard.create({
      data: {
        number,
        date: D(date),
        partyId: customer ? partyIds[customer] : null,
        itemId: item ? itemIds[item] : null,
        itemDescription: desc,
        qtyOrdered: qty,
        qtyProduced,
        qtyRejected: 0,
        status,
        priority,
      },
    });
    for (let i = 0; i < ops.length; i++) {
      const [processName, machineName, assignedTo] = ops[i];
      const st = opStatuses[i] ?? "NOT_STARTED";
      await prisma.jobcardOperation.create({
        data: {
          jobcardId: row.id,
          sequence: i + 1,
          processName,
          machineName,
          assignedTo,
          status: st,
          estimatedHours: 2 + i,
          startedAt: st !== "NOT_STARTED" ? D(date) : null,
          completedAt: st === "COMPLETED" ? D(date) : null,
        },
      });
    }
    return row;
  }

  const jc1 = await createJobcard("2026-10-07", "C-0001", "FG-FLANGE-DN50-SS304", "Flange DN50 SS304 lot 120", 120, JobcardStatus.COMPLETED, OPS.flange, ["COMPLETED", "COMPLETED", "COMPLETED", "COMPLETED"], 120);
  await createJobcard("2026-10-15", "C-0002", "FG-SHAFT-EN8-40", "Shaft EN8 40mm lot 40", 40, JobcardStatus.COMPLETED, OPS.shaft, ["COMPLETED", "COMPLETED", "COMPLETED", "COMPLETED"], 40);
  const jc3 = await createJobcard("2026-11-05", "C-0003", "FG-FLANGE-DN50-SS304", "Flange DN50 repeat order", 60, JobcardStatus.COMPLETED, OPS.flange, ["COMPLETED", "COMPLETED", "COMPLETED", "COMPLETED"], 60, Priority.HIGH);
  const jc4 = await createJobcard("2026-11-08", "C-0004", "FG-FLANGE-DN80-SS316", "Flange DN80 SS316 lot 25", 25, JobcardStatus.COMPLETED, OPS.flange, ["COMPLETED", "COMPLETED", "COMPLETED", "COMPLETED"], 25);
  await createJobcard("2026-11-13", "C-0005", "FG-SHAFT-EN8-40", "Shaft EN8 lot 25", 25, JobcardStatus.COMPLETED, OPS.shaft, ["COMPLETED", "COMPLETED", "COMPLETED", "COMPLETED"], 25);
  await createJobcard("2026-11-19", "C-0007", "FG-STUD-BOLT-KIT", "Stud bolt kits 30", 30, JobcardStatus.COMPLETED, [["Cutting", "SAW-01", "V. Jadhav"], ["Threading", "LATHE-07", "S. Pawar"], ["Assembly", "BENCH-02", "K. More"], ["Inspection", "BENCH-01", "R. Patil"]], ["COMPLETED", "COMPLETED", "COMPLETED", "COMPLETED"], 30);
  const jc7 = await createJobcard("2026-11-27", "C-0008", "FG-GEAR-BLANK-EN19", "Gear blanks EN19 x15", 15, JobcardStatus.IN_PROGRESS, OPS.gear, ["COMPLETED", "IN_PROGRESS", "NOT_STARTED", "NOT_STARTED"], 8, Priority.HIGH);
  const jc8 = await createJobcard("2026-12-03", "C-0011", "FG-FLANGE-DN50-SS304", "Flange DN50 lot 80", 80, JobcardStatus.IN_PROGRESS, OPS.flange, ["COMPLETED", "COMPLETED", "IN_PROGRESS", "NOT_STARTED"], 40);
  const jc9 = await createJobcard("2026-12-11", "C-0012", "FG-FLANGE-DN80-SS316", "Flange DN80 lot 10", 10, JobcardStatus.DRAFT, OPS.flange, ["NOT_STARTED", "NOT_STARTED", "NOT_STARTED", "NOT_STARTED"], 0, Priority.URGENT);

  await prisma.jobcard.update({
    where: { id: jc1.id },
    data: { projectEngineerId: rahul.id, assignedOperatorId: ganesh.id, projectNumber: "PRJ-2026-001", drawingNumber: "DRG-FL-450", startDate: daysAgo(70), endDate: daysAgo(58), workStatus: WorkStatus.COMPLETED, checklist: JSON.stringify(checklist(6)) },
  });
  await prisma.jobcard.update({
    where: { id: jc7.id },
    data: { projectEngineerId: rahul.id, assignedOperatorId: ganesh.id, projectNumber: "PRJ-2026-014", drawingNumber: "DRG-GB-114", assemblyNumber: "ASM-03", startDate: daysAgo(18), endDate: inDays(4), workStatus: WorkStatus.IN_PROGRESS, checklist: JSON.stringify(checklist(3)) },
  });
  await prisma.jobcard.update({
    where: { id: jc8.id },
    data: { projectEngineerId: rahul.id, assignedOperatorId: mahesh.id, projectNumber: "PRJ-2026-015", drawingNumber: "DRG-FL-450", assemblyNumber: "ASM-11", startDate: daysAgo(9), endDate: inDays(9), workStatus: WorkStatus.IN_PROGRESS, checklist: JSON.stringify(checklist(1)) },
  });
  await prisma.jobcard.update({
    where: { id: jc9.id },
    data: { projectEngineerId: rahul.id, projectNumber: "PRJ-2026-016", drawingNumber: "DRG-FL-455", endDate: inDays(20) },
  });

  // Structured operation work: one submitted task awaiting DH review and one
  // reopened task with its reason/history visible in My Work.
  const demoOperation = await prisma.jobcardOperation.findFirstOrThrow({ where: { jobcardId: jc7.id, sequence: 2 } });
  await prisma.jobcardOperation.update({
    where: { id: demoOperation.id },
    data: { departmentId: mch.id, instructions: "Machine the hub bore to H7; record the final gauge reading before submission." },
  });
  const submittedTask = await prisma.jobcardOperationAssignee.create({
    data: {
      operationId: demoOperation.id,
      userId: ganesh.id,
      instructions: "Complete the hub bore and attach the gauge reading in your remarks.",
      status: "SUBMITTED",
      submissionRemarks: "Bore completed at 60.012 mm; gauge reading recorded on the shop traveler.",
      startedAt: daysAgo(2),
      submittedAt: daysAgo(1),
    },
  });
  const reopenedTask = await prisma.jobcardOperationAssignee.create({
    data: {
      operationId: demoOperation.id,
      userId: kiran.id,
      instructions: "Deburr the keyway and verify the 12 mm slot width.",
      status: "REOPENED",
      revision: 2,
      reworkReason: "Slot width is 12.14 mm; re-machine to the drawing tolerance and resubmit.",
      reviewRemarks: "Drawing tolerance not met.",
      startedAt: daysAgo(3),
      submittedAt: daysAgo(2),
      reviewedAt: daysAgo(1),
    },
  });
  await prisma.jobcardOperationTaskEvent.createMany({
    data: [
      { taskId: submittedTask.id, actorId: suresh.id, action: "ASSIGN", toStatus: "NOT_STARTED" },
      { taskId: submittedTask.id, actorId: ganesh.id, action: "START", fromStatus: "NOT_STARTED", toStatus: "IN_PROGRESS", createdAt: daysAgo(2) },
      { taskId: submittedTask.id, actorId: ganesh.id, action: "SUBMIT", fromStatus: "IN_PROGRESS", toStatus: "SUBMITTED", remarks: "Gauge reading recorded.", createdAt: daysAgo(1) },
      { taskId: reopenedTask.id, actorId: suresh.id, action: "ASSIGN", toStatus: "NOT_STARTED" },
      { taskId: reopenedTask.id, actorId: kiran.id, action: "START", fromStatus: "NOT_STARTED", toStatus: "IN_PROGRESS", createdAt: daysAgo(3) },
      { taskId: reopenedTask.id, actorId: kiran.id, action: "SUBMIT", fromStatus: "IN_PROGRESS", toStatus: "SUBMITTED", createdAt: daysAgo(2) },
      { taskId: reopenedTask.id, actorId: suresh.id, action: "REWORK", fromStatus: "SUBMITTED", toStatus: "REOPENED", remarks: "Slot width is outside tolerance.", createdAt: daysAgo(1) },
    ],
  });

  let pbSeq = 0;
  async function createBatch(
    date: string,
    item: string,
    bom: string,
    jobcardId: number,
    shift: string,
    qty: number,
    status: BatchStatus,
    materials: [string, number][],
    consumed: boolean,
  ) {
    pbSeq += 1;
    const number = `PB-${YY}-${String(pbSeq).padStart(5, "0")}`;
    const row = await prisma.productionBatch.create({
      data: {
        number,
        date: D(date),
        jobcardId,
        itemId: itemIds[item],
        bomId: bomIds[bom],
        status,
        notes: `Shift: ${shift}`,
        qtyPlanned: qty,
        qtyProduced: status === "COMPLETED" ? qty : 0,
        qtyRejected: status === "COMPLETED" ? 1 : 0,
        machineName: "CNC-VMC-02",
        materials: { create: materials.map(([m, q]) => ({ itemId: itemIds[m], qtyPlanned: q, qtyConsumed: consumed ? q : 0 })) },
      },
    });
    if (status === "COMPLETED") {
      await move(itemIds[item], whIds["WH-FG"], D(date), "PRODUCTION_IN", row.id, number, qty, 0);
      for (const [m, q] of materials) await move(itemIds[m], whIds["WH-RM"], D(date), "PRODUCTION_CONSUME", row.id, number, 0, q);
    }
  }
  await createBatch("2026-10-07", "FG-FLANGE-DN50-SS304", "BOM-FL-DN50", jc1.id, "Morning", 120, "COMPLETED", [["RB-20-SS304", 122], ["HW-BOLT-M16", 480], ["HW-NUT-M16", 480]], true);
  await createBatch("2026-11-06", "FG-FLANGE-DN50-SS304", "BOM-FL-DN50", jc3.id, "General", 60, "COMPLETED", [["RB-20-SS304", 62], ["HW-BOLT-M16", 240], ["HW-NUT-M16", 240]], true);
  await createBatch("2026-11-09", "FG-FLANGE-DN80-SS316", "BOM-FL-DN80", jc4.id, "Morning", 25, "COMPLETED", [["RB-40-SS316", 26], ["HW-BOLT-M16", 200], ["HW-NUT-M16", 200]], true);
  await createBatch("2026-12-03", "FG-FLANGE-DN50-SS304", "BOM-FL-DN50", jc8.id, "Afternoon", 80, "IN_PROGRESS", [["RB-20-SS304", 82], ["HW-BOLT-M16", 320], ["HW-NUT-M16", 320]], false);

  /* ── dispatch challans + sales return ── */
  async function createDispatch(
    date: Date,
    customer: string,
    lines: [string, number][],
    status: DispatchStatus,
    soNum?: string,
    extra?: { driverName?: string; driverPhone?: string; ewayBillNo?: string; deliveredAt?: Date; vehicleNo?: string },
  ) {
    dcSeq += 1;
    const number = `DC-${YY}-${String(dcSeq).padStart(5, "0")}`;
    const row = await prisma.dispatchChallan.create({
      data: {
        number,
        date,
        partyId: partyIds[customer],
        salesOrderId: soNum ? soIds[soNum] : null,
        vehicleNo: extra?.vehicleNo ?? `MH12 TR ${1000 + dcSeq}`,
        driverName: extra?.driverName ?? null,
        driverPhone: extra?.driverPhone ?? null,
        ewayBillNo: extra?.ewayBillNo ?? null,
        deliveredAt: extra?.deliveredAt ?? null,
        status,
        lines: { create: lines.map(([it, qty]) => ({ itemId: itemIds[it], qty })) },
      },
    });
    if (status === "DISPATCHED" || status === "DELIVERED") {
      for (const [it, qty] of lines) {
        const src = it.startsWith("FG") ? "WH-FG" : "WH-MAIN";
        await move(itemIds[it], whIds[src], date, "DISPATCH", row.id, number, 0, qty);
      }
    }
    return number;
  }
  const dc1No = await createDispatch(D("2026-10-09"), "C-0001", [["FG-FLANGE-DN50-SS304", 120], ["FG-STUD-BOLT-KIT", 20]], "DELIVERED", so1);
  await createDispatch(D("2026-10-17"), "C-0002", [["FG-SHAFT-EN8-40", 40]], "DELIVERED", so2);
  await createDispatch(D("2026-11-07"), "C-0003", [["FG-FLANGE-DN50-SS304", 60]], "DELIVERED", so3);
  await createDispatch(D("2026-11-10"), "C-0004", [["FG-FLANGE-DN80-SS316", 25]], "DELIVERED", so4);
  await createDispatch(daysAgo(12), "C-0001", [["FG-FLANGE-DN50-SS304", 40], ["FG-FLANGE-DN80-SS316", 15]], "DELIVERED", undefined, {
    vehicleNo: "MH12 GH 4471",
    driverName: "Ramesh Yadav",
    driverPhone: "9822014471",
    ewayBillNo: "3810-8821-7703",
    deliveredAt: daysAgo(11),
  });

  const sr = await prisma.salesReturn.create({
    data: {
      number: `SR-${YY}-00001`,
      date: D("2026-11-15"),
      invoiceId: inv1.id,
      partyId: inv1.partyId,
      status: "PROCESSED",
      subtotal: 5750,
      cgst: 517.5,
      sgst: 517.5,
      igst: 0,
      total: 6785,
      reason: "5 kits returned damaged in transit",
      lines: { create: [{ itemId: itemIds["FG-STUD-BOLT-KIT"], qty: 5, rate: 1150, amount: 5750 }] },
    },
  });
  await move(itemIds["FG-STUD-BOLT-KIT"], whIds["WH-FG"], D("2026-11-15"), "SALES_RETURN", sr.id, sr.number, 5, 0);
  await journal(D("2026-11-15"), `Sales return ${sr.number}`, [
    { code: "4100", dr: 5750 },
    { code: "2210", dr: 517.5 },
    { code: "2220", dr: 517.5 },
    { code: "1100", cr: 6785 },
  ]);

  /* ── drawing PDF fixtures + attachments + assignment chain (with parentAssignmentId) ── */
  // The PDFs named in prisma/fixtures/uploads/pdf_manifest.json are copied into <app root>/uploads,
  // resolved from this file (no env var overrides it). That is the app's UPLOAD_DIR
  // (process.cwd()/uploads in src/lib/attachments.ts) when the app runs from its root; on the
  // server <app>/uploads is a symlink to the persistent uploads directory.
  const fixturesDir = path.resolve(__dirname, "fixtures", "uploads");
  const uploadsDir = path.resolve(__dirname, "..", "uploads");
  const manifestPath = path.join(fixturesDir, "pdf_manifest.json");
  let drawingsWarning: string | null = null;
  if (!fs.existsSync(manifestPath)) {
    // Not fatal (the rest of the demo data still loads), but never silent.
    drawingsWarning = `WARNING: drawing fixtures missing: ${manifestPath} not found. 0 drawing attachments and 0 drawing assignments were created; no PDFs were copied to ${uploadsDir}.`;
    console.warn(drawingsWarning);
  } else {
    fs.mkdirSync(uploadsDir, { recursive: true });
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as ManifestEntry[];
    for (const entry of manifest) {
      const src = path.join(fixturesDir, entry.storedName);
      const dst = path.join(uploadsDir, entry.storedName);
      if (fs.existsSync(src)) fs.copyFileSync(src, dst);
      else console.warn(`WARNING: drawing fixture ${src} not found; the ${entry.filename} attachment will have no file.`);
    }
    const attach = async (filename: string, refId: number, category: AttachmentCategory, createdAt: Date) => {
      const m = manifest.find((x) => x.filename === filename);
      if (!m) throw new Error(`Missing PDF fixture ${filename}`);
      return prisma.attachment.create({
        data: {
          refType: "JOBCARD",
          refId,
          category,
          filename: m.filename,
          storedName: m.storedName,
          mimeType: "application/pdf",
          size: m.size,
          // The manifest's page count, so no page view has to count (and write) it later.
          pageCount: m.pages,
          uploadedById: rahul.id,
          createdAt,
        },
      });
    };

    const jc1Asm = await attach("flange-DN50-assembly-rev-A.pdf", jc1.id, AttachmentCategory.ASSEMBLY, daysAgo(70));
    const jc7Asm = await attach("gear-blank-EN19-assembly-rev-C.pdf", jc7.id, AttachmentCategory.ASSEMBLY, daysAgo(20));
    const jc7Sub = await attach("gear-blank-hub-subassembly.pdf", jc7.id, AttachmentCategory.SUBASSEMBLY, daysAgo(20));
    const jc7Spt = await attach("gear-blank-keyway-subpart.pdf", jc7.id, AttachmentCategory.SUBPART, daysAgo(20));
    const jc7Gen = await attach("inspection-plan-GB114.pdf", jc7.id, AttachmentCategory.GENERAL, daysAgo(20));
    const jc8Asm = await attach("flange-DN50-assembly-rev-B.pdf", jc8.id, AttachmentCategory.ASSEMBLY, daysAgo(9));
    const jc8Spt = await attach("flange-DN50-gasket-subpart.pdf", jc8.id, AttachmentCategory.SUBPART, daysAgo(9));

    const jc1Parent = await prisma.assignment.create({
      data: { attachmentId: jc1Asm.id, departmentId: mch.id, assignedById: rahul.id, assignedToId: suresh.id, instructions: "Plan machining of the DN50 assembly on VTL-02.", priority: Priority.HIGH, status: AssignmentStatus.COMPLETED, assignedAt: daysAgo(70), startedAt: daysAgo(69), completedAt: daysAgo(66), completionRemarks: "Machining plan set — operations 1-4 sequenced on VTL-02.", createdAt: daysAgo(70) },
    });
    await prisma.assignment.create({
      data: { parentAssignmentId: jc1Parent.id, attachmentId: jc1Asm.id, departmentId: mch.id, assignedById: suresh.id, assignedToId: ganesh.id, pageNumbers: JSON.stringify([2]), instructions: "Sheet 2: raised-face turning per QAP.", priority: Priority.HIGH, status: AssignmentStatus.COMPLETED, assignedAt: daysAgo(69), startedAt: daysAgo(69), completedAt: daysAgo(60), completionRemarks: "120 pcs turned, QAP hold points cleared.", createdAt: daysAgo(69) },
    });
    await prisma.assignment.create({
      data: { attachmentId: jc7Asm.id, departmentId: mch.id, assignedById: rahul.id, assignedToId: suresh.id, instructions: "OD 220mm turning + bore ops — schedule on LATHE-01 and confirm tooling.", priority: Priority.URGENT, dueDate: inDays(3), status: AssignmentStatus.IN_PROGRESS, assignedAt: daysAgo(17), startedAt: daysAgo(16), createdAt: daysAgo(17) },
    });
    const jc7SubParent = await prisma.assignment.create({
      data: { attachmentId: jc7Sub.id, departmentId: mch.id, assignedById: rahul.id, assignedToId: suresh.id, instructions: "Delegate hub subassembly to the floor — 15 pcs.", priority: Priority.MEDIUM, dueDate: inDays(8), status: AssignmentStatus.IN_PROGRESS, assignedAt: daysAgo(16), startedAt: daysAgo(15), createdAt: daysAgo(16) },
    });
    await prisma.assignment.create({
      data: { parentAssignmentId: jc7SubParent.id, attachmentId: jc7Sub.id, departmentId: mch.id, assignedById: suresh.id, assignedToId: ganesh.id, pageNumbers: JSON.stringify([1, 2]), instructions: "Hub press-fit per sheet 2 — check H7/k6 gauges.", priority: Priority.MEDIUM, dueDate: inDays(6), status: AssignmentStatus.IN_PROGRESS, assignedAt: daysAgo(15), startedAt: daysAgo(14), createdAt: daysAgo(15) },
    });
    const jc7SptParent = await prisma.assignment.create({
      data: { attachmentId: jc7Spt.id, departmentId: mch.id, assignedById: rahul.id, assignedToId: suresh.id, instructions: "Allocate keyway slot machining.", priority: Priority.MEDIUM, dueDate: inDays(1), status: AssignmentStatus.IN_PROGRESS, assignedAt: daysAgo(6), startedAt: daysAgo(5), createdAt: daysAgo(6) },
    });
    await prisma.assignment.create({
      data: { parentAssignmentId: jc7SptParent.id, attachmentId: jc7Spt.id, departmentId: mch.id, assignedById: suresh.id, assignedToId: kiran.id, instructions: "Keyway slot 12x8 — width tolerance +0.0/-0.1.", priority: Priority.MEDIUM, dueDate: daysAgo(2), status: AssignmentStatus.ASSIGNED, assignedAt: daysAgo(5), createdAt: daysAgo(5) },
    });
    await prisma.assignment.create({
      data: { attachmentId: jc7Gen.id, departmentId: mch.id, assignedById: rahul.id, assignedToId: suresh.id, instructions: "Plan inspection hold points with QC.", priority: Priority.LOW, status: AssignmentStatus.COMPLETED, assignedAt: daysAgo(18), startedAt: daysAgo(18), completedAt: daysAgo(17), completionRemarks: "Hold points H1-H3 scheduled with QC.", createdAt: daysAgo(18) },
    });
    await prisma.assignment.create({
      data: { attachmentId: jc8Asm.id, departmentId: fab.id, assignedById: rahul.id, assignedToId: prakash.id, instructions: "Setup for 80 pcs DN50 — check plate stock first.", priority: Priority.HIGH, dueDate: inDays(5), status: AssignmentStatus.ASSIGNED, assignedAt: daysAgo(8), createdAt: daysAgo(8) },
    });
    const jc8SptParent = await prisma.assignment.create({
      data: { attachmentId: jc8Spt.id, departmentId: fab.id, assignedById: rahul.id, assignedToId: prakash.id, instructions: "Cut gasket subpart in fabrication bay.", priority: Priority.MEDIUM, dueDate: inDays(4), status: AssignmentStatus.IN_PROGRESS, assignedAt: daysAgo(8), startedAt: daysAgo(7), createdAt: daysAgo(8) },
    });
    await prisma.assignment.create({
      data: { parentAssignmentId: jc8SptParent.id, attachmentId: jc8Spt.id, departmentId: fab.id, assignedById: prakash.id, assignedToId: mahesh.id, instructions: "Gasket subpart cutting — spiral wound SS316L.", priority: Priority.MEDIUM, status: AssignmentStatus.REOPENED, assignedAt: daysAgo(7), startedAt: daysAgo(7), completedAt: daysAgo(3), createdAt: daysAgo(7), completionRemarks: "40 pcs cut." },
    });
  }

  await prisma.jobcardNote.createMany({
    data: [
      { jobcardId: jc7.id, kind: "WORK_UPDATE", body: "OD roughing done on 6 blanks — boring next.", authorId: ganesh.id, createdAt: daysAgo(2) },
      { jobcardId: jc7.id, kind: "COMMENT", body: "Keep bore gauge 60H7 calibrated before the finishing pass.", authorId: rahul.id, createdAt: daysAgo(1) },
      { jobcardId: jc1.id, kind: "WORK_UPDATE", body: `All 120 pcs dispatched with challan ${dc1No}.`, authorId: ganesh.id, createdAt: daysAgo(58) },
    ],
  });

  /* ── issue slip (WH-RM -> WH-BAY) ── */
  const isNo = `IS-${YY}-00001`;
  const slip = await prisma.issueSlip.create({
    data: {
      number: isNo,
      date: daysAgo(2),
      warehouseId: whIds["WH-RM"],
      bay: "BAY-02",
      equipment: "CNC LATHE-02",
      jobcardId: jc8.id,
      bomId: bomIds["BOM-FL-DN50"],
      issuedTo: "Operator S. Patil",
      status: "ISSUED",
      notes: "Flange DN50 lot 80 — material issued per BOM for PRJ-2026-015",
      lines: {
        create: [
          { itemId: itemIds["RB-20-SS304"], qty: 20, remarks: "Bar stock for 80 flanges" },
          { itemId: itemIds["HW-BOLT-M16"], qty: 80, remarks: "Bolting per BOM (4 per flange)" },
        ],
      },
    },
  });
  await move(itemIds["RB-20-SS304"], whIds["WH-RM"], daysAgo(2), "ISSUE_SLIP_OUT", slip.id, isNo, 0, 20, "Issued to BAY-02");
  await move(itemIds["RB-20-SS304"], whIds["WH-BAY"], daysAgo(2), "ISSUE_SLIP_IN", slip.id, isNo, 20, 0, "Issued to BAY-02 · CNC LATHE-02");
  await move(itemIds["HW-BOLT-M16"], whIds["WH-RM"], daysAgo(2), "ISSUE_SLIP_OUT", slip.id, isNo, 0, 80, "Issued to BAY-02");
  await move(itemIds["HW-BOLT-M16"], whIds["WH-BAY"], daysAgo(2), "ISSUE_SLIP_IN", slip.id, isNo, 80, 0, "Issued to BAY-02 · CNC LATHE-02");

  /* ── quality checks ── */
  let qcSeq = 0;
  async function createQc(date: string, refType: string, refNo: string, result: QcResult, inspector: string, params: [string, string, string, QcResult][]) {
    qcSeq += 1;
    await prisma.qualityCheck.create({
      data: {
        number: `QC-${YY}-${String(qcSeq).padStart(5, "0")}`,
        date: D(date),
        refType,
        refNo,
        result,
        inspector,
        lines: { create: params.map(([parameter, expected, actual, r]) => ({ parameter, expected, actual, result: r })) },
      },
    });
  }
  await createQc("2026-10-09", "JOBCARD", jc1.number, QcResult.PASS, "R. Patil", [["OD tolerance", "50.0 ±0.1 mm", "50.03 mm", QcResult.PASS], ["Bolt hole pitch", "±0.05 mm", "OK", QcResult.PASS], ["Surface finish", "Ra 3.2", "Ra 2.8", QcResult.PASS]]);
  await createQc("2026-11-07", "JOBCARD", jc3.number, QcResult.PASS, "R. Patil", [["OD tolerance", "50.0 ±0.1 mm", "50.02 mm", QcResult.PASS], ["Hardness", "HB 190-210", "HB 205", QcResult.PASS]]);
  await createQc("2026-11-10", "JOBCARD", jc4.number, QcResult.PASS, "R. Patil", [["OD tolerance", "80.0 ±0.1 mm", "80.04 mm", QcResult.PASS], ["Flange thickness", "±0.2 mm", "OK", QcResult.PASS]]);
  await createQc("2026-11-29", "JOBCARD", jc7.number, QcResult.FAIL, "R. Patil", [["Hardness HRC", "38-42 HRC", "35 HRC", QcResult.FAIL], ["Tooth profile", "DIN 8", "Out of spec", QcResult.FAIL]]);
  await createQc("2026-12-06", "GRN", `GRN-${YY}-00005`, QcResult.PENDING, "R. Patil", [["Material cert", "EN 10204 3.1", "—", QcResult.PASS], ["Dia check", "40 ±0.5 mm", "—", QcResult.PASS]]);

  /* ── jobwork challans + rejection credit note ── */
  async function createJobwork(
    number: string,
    date: Date,
    expectedReturnDate: Date,
    vendor: string,
    status: JobworkStatus,
    lines: { item: string; sent: number; received?: number; used?: number; rejected?: number; returned?: number; rate: number; rejectLocation?: string }[],
    notes: string,
    drawingRef?: string,
  ) {
    const row = await prisma.jobworkChallan.create({
      data: {
        number,
        date,
        expectedReturnDate,
        partyId: partyIds[vendor],
        status,
        drawingRef: drawingRef ?? null,
        notes,
        lines: {
          create: lines.map((l) => ({
            itemId: itemIds[l.item],
            qtySent: l.sent,
            qtyReceived: l.received ?? 0,
            qtyUsed: l.used ?? 0,
            qtyRejected: l.rejected ?? 0,
            qtyReturned: l.returned ?? 0,
            rejectLocation: l.rejectLocation ?? null,
            rate: l.rate,
          })),
        },
      },
    });
    for (const l of lines) await move(itemIds[l.item], whIds["WH-MAIN"], date, "JOBWORK_OUT", row.id, number, 0, l.sent);
    return row;
  }

  const jw1 = await createJobwork(`JW-${YY}-00001`, D("2026-12-04"), D("2026-12-20"), "S-0008", "PARTIAL_RECEIVED", [
    { item: "HW-BOLT-M16", sent: 100, received: 60, used: 30, rejected: 4, returned: 0, rate: 22, rejectLocation: "Vendor rack B2" },
  ], "HT + grinding outsourced");
  await move(itemIds["HW-BOLT-M16"], whIds["WH-MAIN"], D("2026-12-15"), "JOBWORK_IN", jw1.id, jw1.number, 60, 0);

  const cnNo = `CN-${YY}-00001`;
  await prisma.creditDebitNote.create({
    data: {
      number: cnNo,
      kind: "CREDIT",
      date: daysAgo(3),
      partyId: jw1.partyId,
      refType: "JOBWORK",
      refId: jw1.id,
      refNo: jw1.number,
      qty: 4,
      amount: 88,
      reason: `Rejected pieces on jobwork ${jw1.number}`,
      status: "POSTED",
    },
  });
  await journal(daysAgo(3), `Credit note ${cnNo} (JOBWORK ${jw1.number})`, [
    { code: "2100", dr: 88, notes: "Rejection credit from vendor" },
    { code: "5110", cr: 88, notes: "Jobwork charges reduced" },
  ]);

  await createJobwork(`JW-${YY}-00002`, daysAgo(16), daysAgo(8), "S-0004", "ISSUED", [
    { item: "HW-BOLT-M16", sent: 300, rate: 20 },
  ], "Galvanising lot — drawing-wise calculation awaited from vendor", "DRG-1087 / Rev C");

  /* ── linked VWO demo: issued stock, pending QC and quarantined rejection ── */
  let vwoSeq = 0;
  let vdcSeq = 0;
  let vrejSeq = 0;
  let jwSeq = 2;
  const demoAssignment = await prisma.assignment.findFirst({
    where: { attachment: { refType: "JOBCARD", refId: jc7.id }, assignedToId: suresh.id },
    orderBy: { id: "asc" },
    select: { id: true },
  });
  vwoSeq += 1;
  const demoVwoNumber = `VWO-${YY}-${String(vwoSeq).padStart(5, "0")}`;
  const demoVwo = await prisma.vendorWorkOrder.create({
    data: {
      number: demoVwoNumber,
      date: daysAgo(2),
      partyId: partyIds["S-0001"],
      jobcardId: jc7.id,
      assignmentId: demoAssignment?.id ?? null,
      departmentId: mch.id,
      status: VendorWorkOrderStatus.IN_PROGRESS,
      instructions: "Machine the gear-blank hub to the approved drawing; return material with the inspection slip.",
      expectedReturnDate: inDays(5),
      drawingRef: "DRG-GB-114 / Rev C",
      lines: {
        create: {
          itemId: itemIds["RB-20-SS304"],
          description: "Gear-blank hub machining — SS304 bar",
          drawingNumber: "DRG-GB-114",
          partNumber: "GB114-HUB",
          uom: "PCS",
          qtyOrdered: 20,
          qtySent: 10,
          qtyRejected: 2,
          rate: 125,
          gstRate: 18,
          warehouseId: whIds["WH-RM"],
        },
      },
    },
    include: { lines: true },
  });
  const demoVwoLine = demoVwo.lines[0]!;
  jwSeq += 1;
  const demoJwNumber = `JW-${YY}-${String(jwSeq).padStart(5, "0")}`;
  const demoJobwork = await prisma.jobworkChallan.create({
    data: {
      number: demoJwNumber,
      date: daysAgo(2),
      partyId: demoVwo.partyId,
      warehouseId: whIds["WH-RM"],
      vendorWorkOrderId: demoVwo.id,
      status: "PARTIAL_RECEIVED",
      expectedReturnDate: demoVwo.expectedReturnDate,
      drawingRef: demoVwo.drawingRef,
      notes: "Linked VWO issue; rejected pieces remain in vendor QC quarantine.",
      returnNotifiedAt: daysAgo(1),
      lines: {
        create: {
          itemId: itemIds["RB-20-SS304"],
          qtySent: 10,
          qtyRejected: 2,
          rejectLocation: "VENDOR_QC_QUARANTINE",
          rate: 125,
          vendorWorkOrderLineId: demoVwoLine.id,
        },
      },
    },
  });
  await move(itemIds["RB-20-SS304"], whIds["WH-RM"], daysAgo(2), "JOBWORK_OUT", demoJobwork.id, demoJwNumber, 0, 10, `Vendor work order ${demoVwoNumber}`);

  vdcSeq += 1;
  const outgoingNumber = `VDC-${YY}-${String(vdcSeq).padStart(5, "0")}`;
  await prisma.vendorDeliveryChallan.create({
    data: {
      number: outgoingNumber,
      date: daysAgo(2),
      workOrderId: demoVwo.id,
      partyId: demoVwo.partyId,
      jobworkChallanId: demoJobwork.id,
      direction: VendorDeliveryDirection.TO_VENDOR,
      status: VendorDeliveryStatus.SENT,
      vehicleNo: "MH12 AB 1206",
      lines: { create: { workOrderLineId: demoVwoLine.id, itemId: itemIds["RB-20-SS304"], qty: 10 } },
    },
  });

  vdcSeq += 1;
  const pendingDeliveryNumber = `VDC-${YY}-${String(vdcSeq).padStart(5, "0")}`;
  const pendingDelivery = await prisma.vendorDeliveryChallan.create({
    data: {
      number: pendingDeliveryNumber,
      date: daysAgo(1),
      workOrderId: demoVwo.id,
      partyId: demoVwo.partyId,
      direction: VendorDeliveryDirection.FROM_VENDOR,
      status: VendorDeliveryStatus.SUBMITTED,
      vehicleNo: "MH12 AB 1206",
      submittedAt: daysAgo(1),
      notes: "Eight machined hubs with inspection slip; QC pending.",
      lines: { create: { workOrderLineId: demoVwoLine.id, itemId: itemIds["RB-20-SS304"], qty: 8, notes: "Inspection slip enclosed" } },
    },
    include: { lines: true },
  });
  grnSeq += 1;
  const pendingGrnNumber = `GRN-${YY}-${String(grnSeq).padStart(5, "0")}`;
  const pendingGrn = await prisma.gRN.create({
    data: {
      number: pendingGrnNumber,
      date: daysAgo(1),
      partyId: demoVwo.partyId,
      vendorWorkOrderId: demoVwo.id,
      vendorDeliveryChallanId: pendingDelivery.id,
      status: "PENDING",
      vehicleNo: "MH12 AB 1206",
      notes: `Auto-created from vendor delivery ${pendingDeliveryNumber}; no stock until QC acceptance.`,
      lines: {
        create: {
          itemId: itemIds["RB-20-SS304"],
          qty: 8,
          rate: 125,
          vendorWorkOrderLineId: demoVwoLine.id,
          vendorDeliveryLineId: pendingDelivery.lines[0]!.id,
        },
      },
    },
  });

  vdcSeq += 1;
  const rejectedDeliveryNumber = `VDC-${YY}-${String(vdcSeq).padStart(5, "0")}`;
  const rejectedDelivery = await prisma.vendorDeliveryChallan.create({
    data: {
      number: rejectedDeliveryNumber,
      date: daysAgo(1),
      workOrderId: demoVwo.id,
      partyId: demoVwo.partyId,
      direction: VendorDeliveryDirection.FROM_VENDOR,
      status: VendorDeliveryStatus.RECEIVED,
      submittedAt: daysAgo(1),
      receivedAt: daysAgo(1),
      notes: "Two hubs rejected at incoming QC; held in quarantine.",
      lines: { create: { workOrderLineId: demoVwoLine.id, itemId: itemIds["RB-20-SS304"], qty: 2, qtyRejected: 2, notes: "Bore oversize" } },
    },
    include: { lines: true },
  });
  grnSeq += 1;
  const rejectedGrnNumber = `GRN-${YY}-${String(grnSeq).padStart(5, "0")}`;
  const rejectedGrn = await prisma.gRN.create({
    data: {
      number: rejectedGrnNumber,
      date: daysAgo(1),
      partyId: demoVwo.partyId,
      vendorWorkOrderId: demoVwo.id,
      vendorDeliveryChallanId: rejectedDelivery.id,
      status: "REJECTED",
      notes: "All two pieces rejected; no available-stock or accounting entry.",
      lines: {
        create: {
          itemId: itemIds["RB-20-SS304"],
          qty: 2,
          qtyAccepted: 0,
          qtyRejected: 2,
          rate: 125,
          vendorWorkOrderLineId: demoVwoLine.id,
          vendorDeliveryLineId: rejectedDelivery.lines[0]!.id,
          notes: "Bore oversize",
        },
      },
    },
    include: { lines: true },
  });
  vrejSeq += 1;
  const demoRejectionNumber = `VREJ-${YY}-${String(vrejSeq).padStart(5, "0")}`;
  await prisma.vendorRejection.create({
    data: {
      number: demoRejectionNumber,
      grnLineId: rejectedGrn.lines[0]!.id,
      workOrderLineId: demoVwoLine.id,
      itemId: itemIds["RB-20-SS304"],
      partyId: demoVwo.partyId,
      warehouseId: whIds["WH-RM"],
      qty: 2,
      status: VendorRejectionStatus.PENDING,
      reason: "Bore measures 60.08 mm against the 60H7 drawing tolerance.",
      createdAt: daysAgo(1),
    },
  });
  await prisma.notification.createMany({
    data: [
      { userId: admin.id, type: "APPROVAL", title: `Vendor delivery ${pendingGrnNumber} awaits GRN/QC`, body: "Accept good quantity only; record a reason for every rejected piece.", link: `/grn/${pendingGrn.id}` },
      { userId: admin.id, type: "APPROVAL", title: `${demoRejectionNumber} awaits disposition`, body: "Two rejected hubs are quarantined; choose rework, return or scrap.", link: "/vendor-rejections" },
      { userId: vendorS1.id, type: "ASSIGNMENT", title: `Material issued for ${demoVwoNumber}`, body: `Outgoing challan ${outgoingNumber}; return delivery and inspection slip are due.`, link: "/vendor-portal" },
    ],
  });

  /* ── customer material ledger ── */
  await prisma.customerMaterialMovement.createMany({
    data: [
      { partyId: partyIds["C-0001"], jobcardId: null, date: daysAgo(20), kind: "IN", itemDescription: "MS Sheet 12mm — lot A7", qty: 250, uom: "KG", refNo: "DC-1021", remarks: "Received with gate pass" },
      { partyId: partyIds["C-0001"], jobcardId: jc1.id, date: daysAgo(6), kind: "OUT", itemDescription: "MS Sheet 12mm — lot A7", qty: 120, uom: "KG", refNo: "MR-044", remarks: "Issued to machining" },
    ],
  });

  /* ── expenses (splits taxAmount to 1305 Input GST; CASH -> 1005) ── */
  const expenses = [
    { category: "Utility", ago: 24, description: "Compressor power unit 3 phase billing", amount: 18700, tax: 3366, mode: "BANK" },
    { category: "Material", ago: 18, description: "Cutting wheels & coolant drums (monthly store)", amount: 4350, tax: 783, mode: "CASH" },
    { category: "Travel", ago: 11, description: "Site visit — customer inspection at Vikrant Pumps", amount: 2860, tax: 0, mode: "BANK" },
    { category: "Office", ago: 6, description: "Printer toner + stationery restock", amount: 1450, tax: 0, mode: "UPI" },
    { category: "Tax", ago: 3, description: "Professional tax + PF admin charges", amount: 6200, tax: 0, mode: "BANK" },
  ];
  let expSeq = 0;
  for (const e of expenses) {
    expSeq += 1;
    const number = `EXP-${YY}-${String(expSeq).padStart(5, "0")}`;
    await prisma.expense.create({
      data: { number, date: daysAgo(e.ago), category: e.category, description: e.description, amount: e.amount, taxAmount: e.tax, paymentMode: e.mode },
    });
    const total = r2(e.amount + e.tax);
    await journal(daysAgo(e.ago), `Expense ${number} — ${e.description}`, [
      { code: EXPENSE_ACCOUNT[e.category] ?? "5700", dr: e.amount, notes: `${e.category} expense ${number}` },
      ...(e.tax > 0 ? [{ code: "1305", dr: e.tax, notes: `Input GST ${number}` }] : []),
      { code: e.mode === "CASH" ? "1005" : "1200", cr: total, notes: `${e.mode} ${number}` },
    ]);
  }

  /* ── CRM & notifications ── */
  // Leads, deals, contacts and CRM tasks are seeded by prisma/seeds/crm.ts.

  await prisma.notification.createMany({
    data: [
      { userId: admin.id, type: "APPROVAL", title: `Purchase order PO-${YY}-00004 awaits approval`, body: "Sunrise Hardware & Fasteners", link: "/purchase-orders" },
      { userId: admin.id, type: "APPROVAL", title: "Purchase return PR-26-00001 needs review", link: "/purchase-returns" },
      { userId: admin.id, type: "INFO", title: "Two HSN approval tasks are overdue", link: "/hsn-approvals" },
      { userId: rahul.id, type: "ASSIGNMENT", title: "Gear blank hub subassembly delegated to Machining", link: "/my-projects" },
      { userId: suresh.id, type: "APPROVAL", title: "Hub bore operation task awaits review", body: "Ganesh submitted a gauge reading; review it from Department Work.", link: "/department" },
      { userId: rahul.id, type: "INFO", title: "Welcome to the notifications feed", body: "Assignments, approvals and workflow events land here.", link: "/notifications" },
    ],
  });

  /* ── manual opening / overhead journals (plus cash float in 1005) ── */
  await journal(D("2026-10-01"), "Capital introduced FY26-27", [{ code: "1200", dr: 2450000 }, { code: "1005", dr: 50000 }, { code: "3100", cr: 2500000 }]);
  await journal(D("2026-11-30"), "November salaries provision", [{ code: "5200", dr: 455000 }, { code: "1200", cr: 455000 }]);
  await journal(D("2026-12-01"), "November rent — Chakan unit", [{ code: "5300", dr: 85000 }, { code: "1200", cr: 85000 }]);

  /* ── number sequences (synced with YY suffix to match nextNumber()) ── */
  const seqs: [string, number][] = [
    [`QTN-${YY}`, qtnSeq],
    [`SO-${YY}`, soSeq],
    [`INV-${YY}`, invSeq],
    [`PAY-${YY}`, paySeq],
    [`DC-${YY}`, dcSeq],
    [`SR-${YY}`, 1],
    [`PO-${YY}`, poSeq],
    [`GRN-${YY}`, grnSeq],
    [`PR-${YY}`, 1],
    [`VB-${YY}`, 2],
    [`JE-${YY}`, jeSeq],
    [`SE-${YY}`, 1],
    [`JC-${YY}`, jcSeq],
    [`PB-${YY}`, pbSeq],
    [`QC-${YY}`, qcSeq],
    [`JW-${YY}`, jwSeq],
    [`VWO-${YY}`, vwoSeq],
    [`VDC-${YY}`, vdcSeq],
    [`VREJ-${YY}`, vrejSeq],
    [`IS-${YY}`, 1],
    [`CN-${YY}`, 1],
    [`EXP-${YY}`, expSeq],
  ];
  for (const [key, current] of seqs) {
    await prisma.numberSequence.create({ data: { key, current } });
  }

  // move() above keeps running balances in posting order, but documents are posted out of date
  // order (a GRN dated 18 Oct before a production batch dated 7 Oct), so restate them in ledger
  // order before the module seeds post through lib/stock postMovement, and again after them.
  await rebalanceStockLedger();

  /* ── module seeds (prisma/seeds/*): masters extras, process master, BOM extras, CRM, requisitions, delivery challans ── */
  const users = Object.fromEntries((await prisma.user.findMany({ select: { id: true, email: true } })).map((u) => [u.email, u.id]));
  const deptIds = Object.fromEntries((await prisma.department.findMany({ select: { id: true, code: true } })).map((d) => [d.code, d.id]));
  const moduleCounts = await seedModules({ prisma, YY, D, daysAgo, users, partyIds, itemIds, whIds, deptIds });
  await rebalanceStockLedger();

  await prisma.auditLog.create({
    data: { userEmail: admin.email, action: "SEED", entity: "Database", entityId: null },
  });

  console.log("Seed complete:", {
    users: await prisma.user.count(),
    departments: await prisma.department.count(),
    accounts: await prisma.account.count(),
    warehouses: await prisma.warehouse.count(),
    parties: await prisma.party.count(),
    items: await prisma.item.count(),
    jobcards: await prisma.jobcard.count(),
    invoices: await prisma.salesInvoice.count(),
    journals: await prisma.journalEntry.count(),
    operationTasks: await prisma.jobcardOperationAssignee.count(),
    vendorWorkOrders: await prisma.vendorWorkOrder.count(),
    vendorRejections: await prisma.vendorRejection.count(),
    ...moduleCounts,
    // Last, so they survive a log that keeps only the tail of the output.
    attachments: await prisma.attachment.count(),
    assignments: await prisma.assignment.count(),
  });
  if (drawingsWarning) console.warn(drawingsWarning);
}

/**
 * Restates every StockLedger.balance as the running balance in ledger order (date, then id) per
 * item and warehouse: the order lib/stock postMovement keeps for live postings and currentBalance
 * reads, so the stock ledger report and later backdated postings start from consistent rows.
 * Fails the seed if any item would dip below zero on some day.
 */
async function rebalanceStockLedger(): Promise<void> {
  const rows = await prisma.stockLedger.findMany({
    orderBy: [{ itemId: "asc" }, { warehouseId: "asc" }, { date: "asc" }, { id: "asc" }],
    select: { id: true, itemId: true, warehouseId: true, refNo: true, qtyIn: true, qtyOut: true, balance: true },
  });
  const running = new Map<string, number>();
  for (const row of rows) {
    const key = `${row.itemId}:${row.warehouseId}`;
    const bal = r3((running.get(key) ?? 0) + Number(row.qtyIn) - Number(row.qtyOut));
    if (bal < -0.0005) {
      throw new Error(`Seed stock goes negative in date order for ${key} (${row.refNo ?? row.id}): ${bal}`);
    }
    running.set(key, bal);
    if (Math.abs(Number(row.balance) - bal) > 0.0005) {
      await prisma.stockLedger.update({ where: { id: row.id }, data: { balance: bal } });
    }
  }
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
