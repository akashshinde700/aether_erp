/* Lastrivon ERP — ShreeForge Industries demo seed.
 * run: npx tsx prisma/seed.ts */
import { PrismaClient, Prisma } from "@prisma/client";
import bcrypt from "bcryptjs";

const prisma = new PrismaClient();
const P: any = prisma;
const companyState = 27;
const D = (s: string) => new Date(s);

type PartyRec = { id: number };
type ItemRec = { id: number };

let partyIds: Record<string, number> = {};
let itemIds: Record<string, number> = {};
let whIds: Record<string, number> = {};
let accIds: Record<string, number> = {};

const balances: Record<string, number> = {}; // "itemId:whId" -> qty

async function move(itemId: number, warehouseId: number, date: Date, refType: string, refId: number | null, refNo: string, qtyIn: number, qtyOut: number) {
  const key = `${itemId}:${warehouseId}`;
  const prev = balances[key] ?? 0;
  const bal = Math.round((prev + qtyIn - qtyOut) * 1000) / 1000;
  balances[key] = bal;
  await P.stockLedger.create({
    data: { itemId, warehouseId, date, refType, refId, refNo, qtyIn, qtyOut, balance: bal },
  });
}

let jeNo = 0;
async function journal(date: Date, narration: string, lines: { code: string; dr?: number; cr?: number }[]) {
  jeNo += 1;
  const number = `JE-26-${String(jeNo).padStart(5, "0")}`;
  const total = lines.reduce((s, l) => s + (l.dr ?? 0), 0);
  await P.journalEntry.create({
    data: {
      number, date, narration, status: "POSTED", totalDebit: total, totalCredit: total,
      lines: { create: lines.map((l) => ({ accountId: accIds[l.code], debit: l.dr ?? 0, credit: l.cr ?? 0 })) },
    },
  });
  return number;
}

function gstSplit(amount: number, partyState: number | null) {
  const rate = 0.18;
  const intra = (partyState ?? companyState) === companyState;
  const tax = Math.round(amount * rate * 100) / 100;
  return intra
    ? { cgst: Math.round((tax / 2) * 100) / 100, sgst: Math.round((tax / 2) * 100) / 100, igst: 0, total: Math.round((amount + tax) * 100) / 100 }
    : { cgst: 0, sgst: 0, igst: tax, total: Math.round((amount + tax) * 100) / 100 };
}

async function main() {
  /* ── wipe ── */
  const tables = ["AuditLog", "LeaveRequest", "Lead", "Employee", "JobworkLine", "JobworkChallan", "QualityCheckLine", "QualityCheck",
    "ProductionMaterial", "ProductionBatch", "JobcardOperation", "Jobcard", "BomItem", "Bom", "Payment", "JournalLine", "JournalEntry",
    "PurchaseReturnLine", "PurchaseReturn", "GrnLine", "GRN", "PurchaseOrderLine", "PurchaseOrder", "SalesReturnLine", "SalesReturn",
    "DispatchLine", "DispatchChallan", "InvoicePayment", "SalesInvoiceLine", "SalesInvoice", "SalesOrderLine", "SalesOrder",
    "QuotationLine", "Quotation", "StockEntryLine", "StockEntry", "StockLedger", "Item", "ItemCategory", "Uom", "Party",
    "Account", "Warehouse", "NumberSequence", "Company", "User"];
  for (const t of tables) await P[t].deleteMany();
  try { await P.$executeRawUnsafe("DELETE FROM sqlite_sequence"); } catch {}

  /* ── company + users ── */
  await P.company.create({
    data: { name: "ShreeForge Industries", gstin: "27ABCDE1234F1Z5", stateCode: 27, addressLine: "Plot 42, MIDC Bhosari", city: "Pune", pincode: "411026", email: "works@shreeforge.example.com", phone: "+91 20 4567 8900" },
  });
  const users = [
    { email: "admin@shreeforge.example.com", name: "Rajesh Forge (Admin)", role: "ADMIN", pw: "forge123", hsn: false },
    { email: "manager@shreeforge.example.com", name: "Meera Joshi (Manager)", role: "MANAGER", pw: "manager123", hsn: false },
    { email: "staff@shreeforge.example.com", name: "Sunil Pawar (Staff)", role: "STAFF", pw: "staff123", hsn: false },
    { email: "hsn.staff@shreeforge.example.com", name: "Asha Kulkarni (HSN Approver)", role: "STAFF", pw: "hsn123", hsn: true },
  ];
  for (const u of users) {
    await P.user.create({ data: { email: u.email, name: u.name, role: u.role, passwordHash: await bcrypt.hash(u.pw, 10), canApproveHsn: u.hsn } });
  }

  /* ── chart of accounts ── */
  const coa: [string, string, string, string | null, boolean][] = [
    ["1000", "Assets", "ASSET", null, true],
    ["1100", "Sundry Debtors", "ASSET", "1000", false],
    ["1200", "Bank — HDFC A/C 5021", "ASSET", "1000", false],
    ["1300", "Stock in Hand", "ASSET", "1000", false],
    ["1305", "Input GST Credit", "ASSET", "1000", false],
    ["2000", "Liabilities", "LIABILITY", null, true],
    ["2100", "Sundry Creditors", "LIABILITY", "2000", false],
    ["2210", "Output CGST Payable", "LIABILITY", "2000", false],
    ["2220", "Output SGST Payable", "LIABILITY", "2000", false],
    ["2230", "Output IGST Payable", "LIABILITY", "2000", false],
    ["3000", "Equity", "EQUITY", null, true],
    ["3100", "Share Capital", "EQUITY", "3000", false],
    ["4000", "Income", "INCOME", null, true],
    ["4100", "Sales — Forged Goods", "INCOME", "4000", false],
    ["4200", "Jobwork Income", "INCOME", "4000", false],
    ["5000", "Expenses", "EXPENSE", null, true],
    ["5100", "Purchases — Raw Material", "EXPENSE", "5000", false],
    ["5110", "Jobwork Charges", "EXPENSE", "5000", false],
    ["5200", "Salaries & Wages", "EXPENSE", "5000", false],
    ["5300", "Rent", "EXPENSE", "5000", false],
    ["5400", "Electricity & Fuel", "EXPENSE", "5000", false],
  ];
  for (const [code, name, type, parent, isGroup] of coa) {
    const row = await P.account.create({ data: { code, name, type, isGroup, parentId: parent ? undefined : null } });
    accIds[code] = row.id;
  }
  // link children (parentId by code)
  for (const [code, , , parent] of coa) {
    if (parent) await P.account.update({ where: { code }, data: { parentId: accIds[parent] } });
  }

  /* ── masters ── */
  for (const u of [["PCS", "Pieces"], ["KG", "Kilogram"], ["MTR", "Metre"], ["LTR", "Litre"]]) {
    await P.uom.create({ data: { code: u[0], name: u[1] } });
  }
  const uoms: Record<string, number> = {};
  for (const u of await P.uom.findMany()) uoms[u.code] = u.id;
  for (const c of ["Round Bar", "Pipe", "Plate", "Flange", "Fasteners", "Finished Goods", "Consumables", "Services"]) {
    await P.itemCategory.create({ data: { name: c } });
  }
  const cats: Record<string, number> = {};
  for (const c of await P.itemCategory.findMany()) cats[c.name] = c.id;

  for (const w of [["WH-MAIN", "Main Store"], ["WH-RM", "Raw Material Store"], ["WH-FG", "Finished Goods Store"], ["WH-DISP", "Dispatch Area"]]) {
    const row = await P.warehouse.create({ data: { code: w[0], name: w[1] } });
    whIds[w[0]] = row.id;
  }

  const parties: [string, string, string, number, string, string][] = [
    // code, name, type, state, gstin, city
    ["C-0001", "Precision Auto Components Pvt Ltd", "CUSTOMER", 27, "27AAFCP9876K1Z2", "Pune"],
    ["C-0002", "Kirloskar Hydraulics Ltd", "CUSTOMER", 27, "27AAACK5555M1Z7", "Pune"],
    ["C-0003", "Bharat Forge Equipment", "CUSTOMER", 27, "27AABCB1429P1ZQ", "Pune"],
    ["C-0004", "Gujarat Forge Works LLP", "CUSTOMER", 24, "24AAHFG1234R1ZK", "Ahmedabad"],
    ["C-0005", "Vikrant Pumps & Valves", "CUSTOMER", 27, "27AADCV2233L1Z9", "Pimpri"],
    ["C-0006", "Karnataka Machine Tools", "CUSTOMER", 29, "29AAGCK7788N1ZT", "Bangalore"],
    ["C-0007", "Siddhi Steel Traders", "CUSTOMER", 27, "27AAHPS4455Q1Z3", "Pune"],
    ["C-0008", "Anand Marine Engineering", "CUSTOMER", 27, "27AACFA3355G1ZL", "Chakan"],
    ["C-0009", "Rajkot Engineering Works", "CUSTOMER", 24, "24AAECR9911J1Z6", "Rajkot"],
    ["C-0010", "Shakti Gearboxes India", "CUSTOMER", 27, "27AABCS1122D1ZY", "Nashik"],
    ["C-0011", "Deccan Thermal Systems", "CUSTOMER", 27, "27AAFCD7789E1ZW", "Pune"],
    ["C-0012", "Mumbai Port Fabricators", "CUSTOMER", 27, "27AAFCM5566B1ZP", "Mumbai"],
    ["C-0013", "Tamil Nadu Agro Machinery", "CUSTOMER", 33, "33AAECA2244T1ZR", "Coimbatore"],
    ["C-0014", "Nagpur Foundry Cluster", "CUSTOMER", 27, "27AACFN8890H1ZV", "Nagpur"],
    ["C-0015", "Hyderabad Pumps Co", "CUSTOMER", 36, "36AAGCH6677S1ZB", "Hyderabad"],
    ["C-0016", "Aurangabad Auto Ancillaries", "CUSTOMER", 27, "27AAJCA9988F1ZM", "Aurangabad"],
    ["S-0001", "Mahavir Metals & Alloys", "SUPPLIER", 27, "27AAQCM3311J1ZU", "Pune"],
    ["S-0002", "Jindal Steel Distribution", "SUPPLIER", 27, "27AAACJ7788K1ZN", "Pune"],
    ["S-0003", "Shah Alloys Rajkot", "SUPPLIER", 24, "24AAACS4456F1ZG", "Rajkot"],
    ["S-0004", "Venkateswara Steels", "SUPPLIER", 27, "27AAFCV1234C1ZK", "Chakan"],
    ["S-0005", "Kamdhenu Ispat Ltd", "SUPPLIER", 27, "27AAKCK5678L1ZP", "Pune"],
    ["S-0006", "Sunrise Hardware & Fasteners", "SUPPLIER", 27, "27AABSS9012E1ZQ", "Pimpri"],
    ["S-0007", "Bhagwati Lubricants", "SUPPLIER", 27, "27AAHBB6677C1ZL", "Pune"],
    ["S-0008", "Precision Tool Room Services", "SUPPLIER", 27, "27AAFCT6789D1ZR", "Pune"],
  ];
  for (const [code, name, type, state, gstin, city] of parties) {
    const row = await P.party.create({
      data: { code, name, type, gstin, stateCode: state, city, addressLine: `MIDC Area`, pincode: "411026", creditLimit: type === "CUSTOMER" ? 500000 : 0, creditDays: 30 },
    });
    partyIds[code] = row.id;
  }

  const items: [string, string, string, string, string, number, number, number, number, string, number][] = [
    // code, name, type, category, metal, weightKg, purchaseRate, saleRate, minStock, hsn, gstRate
    ["RB-20-SS304", "SS 304 Round Bar 20mm", "RAW_MATERIAL", "Round Bar", "SS 304", 2.47, 210, 0, 100, "7218", 18],
    ["RB-25-EN8", "EN8 Round Bar 25mm", "RAW_MATERIAL", "Round Bar", "EN8", 3.85, 92, 0, 150, "7228", 18],
    ["RB-30-EN19", "EN19 Round Bar 30mm", "RAW_MATERIAL", "Round Bar", "EN19", 5.55, 118, 0, 80, "7228", 18],
    ["RB-40-SS316", "SS 316 Round Bar 40mm", "RAW_MATERIAL", "Round Bar", "SS 316", 9.89, 320, 0, 40, "7218", 18],
    ["RB-50-EN8", "EN8 Round Bar 50mm", "RAW_MATERIAL", "Round Bar", "EN8", 15.41, 88, 0, 60, "7228", 18],
    ["RB-60-MS", "MS Round Bar 60mm", "RAW_MATERIAL", "Round Bar", "MS", 22.2, 62, 0, 40, "7214", 18],
    ["PP-50-SS304", "SS 304 Pipe 50 NB Sch 40", "RAW_MATERIAL", "Pipe", "SS 304", 5.1, 340, 0, 60, "7306", 18],
    ["PP-80-SS316", "SS 316 Pipe 80 NB Sch 40", "RAW_MATERIAL", "Pipe", "SS 316", 9.2, 480, 0, 30, "7306", 18],
    ["PP-100-MS", "MS Pipe 100 NB", "RAW_MATERIAL", "Pipe", "MS", 11.0, 78, 0, 25, "7306", 18],
    ["PL-12-SS304", "SS 304 Plate 12mm", "RAW_MATERIAL", "Plate", "SS 304", 94.2, 295, 0, 12, "7219", 18],
    ["PL-20-MS", "MS Plate 20mm", "RAW_MATERIAL", "Plate", "MS", 157.0, 58, 0, 10, "7208", 18],
    ["PL-25-SS316", "SS 316 Plate 25mm", "RAW_MATERIAL", "Plate", "SS 316", 196.25, 385, 0, 8, "7219", 18],
    ["FL-BLK-DN50", "Flange Blank DN50", "SEMI_FINISHED", "Flange", "SS 304", 3.9, 0, 0, 0, "7307", 18],
    ["FL-BLK-DN80", "Flange Blank DN80", "SEMI_FINISHED", "Flange", "SS 316", 8.1, 0, 0, 0, "7307", 18],
    ["HW-BOLT-M16", "Hex Bolt M16 x 60", "CONSUMABLE", "Fasteners", "MS", 0.12, 18, 0, 800, "7318", 18],
    ["HW-NUT-M16", "Hex Nut M16", "CONSUMABLE", "Fasteners", "MS", 0.04, 7, 0, 900, "7318", 18],
    ["CON-COOLANT", "Cutting Coolant 20L", "CONSUMABLE", "Consumables", "", 0, 1400, 0, 15, "3403", 18],
    ["CON-GLOVES", "Safety Gloves (pair)", "CONSUMABLE", "Consumables", "", 0, 90, 0, 50, "6116", 12],
    ["FG-FLANGE-DN50-SS304", "Machined Flange DN50 SS304", "FINISHED", "Finished Goods", "SS 304", 3.7, 0, 1450, 20, "7307", 18],
    ["FG-FLANGE-DN80-SS316", "Machined Flange DN80 SS316", "FINISHED", "Finished Goods", "SS 316", 7.7, 0, 3100, 10, "7307", 18],
    ["FG-SHAFT-EN8-40", "Machined Shaft EN8 40mm", "FINISHED", "Finished Goods", "EN8", 9.8, 0, 1650, 15, "8483", 18],
    ["FG-GEAR-BLANK-EN19", "Gear Blank EN19", "FINISHED", "Finished Goods", "EN19", 11.2, 0, 2400, 8, "8483", 18],
    ["FG-STUD-BOLT-KIT", "Stud Bolt Kit ASTM", "FINISHED", "Finished Goods", "MS", 4.5, 0, 1150, 12, "7318", 18],
    ["FG-PIPE-SPOOL-SS304", "Pipe Spool SS304 machined", "FINISHED", "Finished Goods", "SS 304", 21.0, 0, 7800, 4, "7306", 18],
    ["SF-SHAFT-ROUGH", "Rough Turned Shaft", "SEMI_FINISHED", "Finished Goods", "EN8", 10.4, 0, 0, 0, "8483", 18],
    ["SRV-MACHINING", "CNC Machining Service", "SERVICE", "Services", "", 0, 0, 350, 0, "998719", 18],
  ];
  for (const [code, name, type, category, metal, weightKg, purchaseRate, saleRate, minStock, hsn, gstRate] of items) {
    const row = await P.item.create({
      data: { code, name, type, categoryId: cats[category], uomId: type === "SERVICE" ? uoms.PCS : (type === "CONSUMABLE" && code.startsWith("CON") ? uoms.PCS : uoms.PCS), hsnCode: hsn, gstRate, purchaseRate, saleRate, minStock, weightKg: weightKg || null, metal: metal || null, shape: code.startsWith("RB") ? "roundbar" : code.startsWith("PP") ? "pipe" : code.startsWith("PL") ? "plate" : null },
    });
    itemIds[code] = row.id;
  }

  /* ── opening stock (1 Oct 2026) ── */
  const opening: [string, string, number][] = [
    ["WH-RM", "RB-20-SS304", 500], ["WH-RM", "RB-25-EN8", 400], ["WH-RM", "RB-30-EN19", 300], ["WH-RM", "RB-40-SS316", 200],
    ["WH-RM", "RB-50-EN8", 150], ["WH-RM", "RB-60-MS", 100], ["WH-RM", "PP-50-SS304", 120], ["WH-RM", "PP-80-SS316", 80],
    ["WH-RM", "PP-100-MS", 60], ["WH-RM", "PL-12-SS304", 40], ["WH-RM", "PL-20-MS", 25], ["WH-RM", "PL-25-SS316", 18],
    ["WH-RM", "HW-BOLT-M16", 2000], ["WH-RM", "HW-NUT-M16", 2400], ["WH-RM", "CON-COOLANT", 40], ["WH-RM", "CON-GLOVES", 120],
    ["WH-FG", "FG-FLANGE-DN50-SS304", 120], ["WH-FG", "FG-FLANGE-DN80-SS316", 45], ["WH-FG", "FG-SHAFT-EN8-40", 60],
    ["WH-FG", "FG-GEAR-BLANK-EN19", 30], ["WH-FG", "FG-STUD-BOLT-KIT", 90], ["WH-MAIN", "HW-BOLT-M16", 500],
  ];
  for (const [wh, code, qty] of opening) {
    await move(itemIds[code], whIds[wh], D("2026-10-01"), "OPENING", null, "SE-26-00001", qty, 0);
  }
  await P.stockEntry.create({
    data: { number: "SE-26-00001", date: D("2026-10-01"), warehouseId: whIds["WH-RM"], type: "OPENING", status: "POSTED", notes: "Opening balances FY 2026-27",
      lines: { create: opening.filter((o) => o[0] === "WH-RM" || o[0] === "WH-FG" || o[0] === "WH-MAIN").map(([, code, qty]) => ({ itemId: itemIds[code], qty })) } },
  });

  /* ── purchasing flow ── */
  let poSeq = 0, grnSeq = 0, prSeq = 0;
  async function po(code: string, date: string, expected: string, lines: [string, number, number][], status: string, supplier: string) {
    poSeq += 1;
    const number = `PO-26-${String(poSeq).padStart(5, "0")}`;
    const ls = lines.map(([it, qty, rate]) => ({ itemId: itemIds[it], description: it, qty, rate, gstRate: 18, amount: Math.round(qty * rate * 100) / 100 }));
    const subtotal = ls.reduce((s, l) => s + l.amount, 0);
    const gst = Math.round(subtotal * 0.18 * 100) / 100;
    await P.purchaseOrder.create({ data: { number, date: D(date), expectedDate: D(expected), partyId: partyIds[supplier], status, subtotal, gstTotal: gst, total: Math.round((subtotal + gst) * 100) / 100, approvedById: status === "DRAFT" || status === "PENDING_APPROVAL" ? null : 1, approvedAt: ["APPROVED", "RECEIVED", "PARTIALLY_RECEIVED"].includes(status) ? D(date) : null, lines: { create: ls } } });
    return number;
  }
  const po1 = await po("PO1", "2026-10-05", "2026-10-20", [["RB-20-SS304", 300, 210], ["RB-25-EN8", 200, 92]], "RECEIVED", "S-0001");
  const po2 = await po("PO2", "2026-10-12", "2026-11-02", [["PL-12-SS304", 20, 295], ["PL-25-SS316", 10, 385]], "RECEIVED", "S-0003");
  const po3 = await po("PO3", "2026-11-10", "2026-11-25", [["PP-50-SS304", 100, 340], ["PP-80-SS316", 40, 480]], "PARTIALLY_RECEIVED", "S-0002");
  const po4 = await po("PO4", "2026-12-02", "2026-12-18", [["HW-BOLT-M16", 1000, 18], ["HW-NUT-M16", 1200, 7]], "PENDING_APPROVAL", "S-0006");
  const po5 = await po("PO5", "2026-12-05", "2026-12-22", [["CON-COOLANT", 30, 1400]], "PENDING_APPROVAL", "S-0007");
  const po6 = await po("PO6", "2026-12-08", "2026-12-28", [["RB-40-SS316", 80, 320]], "DRAFT", "S-0004");

  async function grn(poNum: string | null, date: string, supplier: string, lines: [string, number, number][], status: string) {
    grnSeq += 1;
    const number = `GRN-26-${String(grnSeq).padStart(5, "0")}`;
    const ls = lines.map(([it, qty, rate]) => ({ itemId: itemIds[it], qty, qtyAccepted: status === "ACCEPTED" ? qty : 0, rate }));
    const row = await P.gRN.create({ data: { number, date: D(date), poId: poNum ? undefined : null, partyId: partyIds[supplier], status, vehicleNo: "MH12 QR 4521", notes: null, lines: { create: ls } } });
    if (status === "ACCEPTED") {
      const subtotal = ls.reduce((s, l) => s + l.qty * (l.rate ?? 0), 0);
      const tax = Math.round(subtotal * 0.18 * 100) / 100;
      for (const l of ls) await move(l.itemId, whIds["WH-RM"], D(date), "GRN", row.id, number, l.qty, 0);
      await journal(D(date), `Goods receipt ${number} accepted`, [
        { code: "1300", dr: Math.round(subtotal * 100) / 100 },
        { code: "1305", dr: tax },
        { code: "2100", cr: Math.round((subtotal + tax) * 100) / 100 },
      ]);
    }
    return { id: row.id, number };
  }
  await grn(null, "2026-10-18", "S-0001", [["RB-20-SS304", 300, 210], ["RB-25-EN8", 200, 92]], "ACCEPTED");
  await grn(null, "2026-11-01", "S-0003", [["PL-12-SS304", 20, 295], ["PL-25-SS316", 10, 385]], "ACCEPTED");
  await grn(null, "2026-11-20", "S-0002", [["PP-50-SS304", 60, 340]], "ACCEPTED");
  await grn(null, "2026-11-28", "S-0005", [["CON-COOLANT", 10, 1400]], "ACCEPTED");
  await grn(null, "2026-12-09", "S-0004", [["RB-40-SS316", 40, 320]], "PENDING");

  prSeq = 1;
  await P.purchaseReturn.create({
    data: { number: "PR-26-00001", date: D("2026-11-25"), grnId: (await P.gRN.findFirst({ where: { number: "GRN-26-00002" } })).id, partyId: partyIds["S-0003"], status: "PROCESSED", subtotal: 2950, cgst: 265.5, sgst: 265.5, igst: 0, total: 3481, notes: "Plate thickness out of tolerance",
      lines: { create: [{ itemId: itemIds["PL-12-SS304"], qty: 10, rate: 295, amount: 2950 }] } },
  });
  await move(itemIds["PL-12-SS304"], whIds["WH-RM"], D("2026-11-25"), "GRN_RETURN", null, "PR-26-00001", 0, 10);

  /* ── quotations → sales orders → invoices ── */
  let qtnSeq = 0, soSeq = 0, invSeq = 0, paySeq = 0, dcSeq = 0, srSeq = 0;
  async function quotation(date: string, customer: string, lines: [string, number, number][], status: string) {
    qtnSeq += 1;
    const number = `QTN-26-${String(qtnSeq).padStart(5, "0")}`;
    const ls = lines.map(([it, qty, rate]) => ({ itemId: itemIds[it], description: it, qty, rate, amount: Math.round(qty * rate * 100) / 100 }));
    const subtotal = ls.reduce((s, l) => s + l.amount, 0);
    const partyState = parties.find((p) => p[0] === customer)![3];
    const t = gstSplit(subtotal, partyState);
    await P.quotation.create({ data: { number, date: D(date), validTill: D("2026-12-31"), partyId: partyIds[customer], status, subtotal, cgst: t.cgst, sgst: t.sgst, igst: t.igst, total: t.total, lines: { create: ls } } });
    return number;
  }
  const q1 = await quotation("2026-10-06", "C-0001", [["FG-FLANGE-DN50-SS304", 120, 1450], ["FG-STUD-BOLT-KIT", 20, 1150]], "CONVERTED");
  const q2 = await quotation("2026-10-14", "C-0002", [["FG-SHAFT-EN8-40", 40, 1650]], "CONVERTED");
  const q3 = await quotation("2026-11-05", "C-0004", [["FG-FLANGE-DN80-SS316", 25, 3100]], "CONVERTED");
  await quotation("2026-11-18", "C-0006", [["FG-GEAR-BLANK-EN19", 12, 2400]], "REJECTED");
  await quotation("2026-11-25", "C-0005", [["FG-PIPE-SPOOL-SS304", 4, 7800]], "SENT");
  await quotation("2026-12-05", "C-0010", [["FG-FLANGE-DN50-SS304", 200, 1420]], "APPROVED");

  async function salesOrder(date: string, customer: string, lines: [string, number, number][], status: string, qtn?: string) {
    soSeq += 1;
    const number = `SO-26-${String(soSeq).padStart(5, "0")}`;
    const ls = lines.map(([it, qty, rate]) => ({ itemId: itemIds[it], description: it, qty, qtyDispatched: status === "DISPATCHED" || status === "COMPLETED" ? qty : 0, rate, gstRate: 18, amount: Math.round(qty * rate * 100) / 100 }));
    const subtotal = ls.reduce((s, l) => s + l.amount, 0);
    const partyState = parties.find((p) => p[0] === customer)![3];
    const t = gstSplit(subtotal, partyState);
    await P.salesOrder.create({ data: { number, date: D(date), partyId: partyIds[customer], quotationId: qtn ? (await P.quotation.findUnique({ where: { number: qtn } })).id : undefined, status, subtotal, cgst: t.cgst, sgst: t.sgst, igst: t.igst, total: t.total, lines: { create: ls } } });
    return number;
  }
  await salesOrder("2026-10-08", "C-0001", [["FG-FLANGE-DN50-SS304", 120, 1450], ["FG-STUD-BOLT-KIT", 20, 1150]], "COMPLETED", q1);
  await salesOrder("2026-10-16", "C-0002", [["FG-SHAFT-EN8-40", 40, 1650]], "COMPLETED", q2);
  await salesOrder("2026-11-06", "C-0003", [["FG-FLANGE-DN50-SS304", 60, 1450]], "DISPATCHED");
  await salesOrder("2026-11-08", "C-0004", [["FG-FLANGE-DN80-SS316", 25, 3100]], "COMPLETED", q3);
  await salesOrder("2026-11-12", "C-0005", [["FG-SHAFT-EN8-40", 25, 1650]], "DISPATCHED");
  await salesOrder("2026-11-20", "C-0007", [["FG-STUD-BOLT-KIT", 30, 1150]], "PROCESSING");
  await salesOrder("2026-11-28", "C-0008", [["FG-GEAR-BLANK-EN19", 15, 2400]], "CONFIRMED");
  await salesOrder("2026-12-02", "C-0011", [["FG-FLANGE-DN50-SS304", 80, 1450]], "CONFIRMED");
  await salesOrder("2026-12-09", "C-0009", [["FG-PIPE-SPOOL-SS304", 3, 7800]], "DRAFT");
  await salesOrder("2026-12-12", "C-0012", [["FG-FLANGE-DN50-SS304", 50, 1460], ["FG-FLANGE-DN80-SS316", 10, 3100]], "DRAFT");

  async function invoice(date: string, dueDate: string, customer: string, lines: [string, number, number][], status: string, payments: [string, number, string][] = []) {
    invSeq += 1;
    const number = `INV-26-${String(invSeq).padStart(5, "0")}`;
    const ls = lines.map(([it, qty, rate]) => ({ itemId: itemIds[it], description: it, qty, rate, gstRate: 18, amount: Math.round(qty * rate * 100) / 100 }));
    const subtotal = ls.reduce((s, l) => s + l.amount, 0);
    const partyState = parties.find((p) => p[0] === customer)![3];
    const t = gstSplit(subtotal, partyState);
    const total = t.total;
    const paid = payments.reduce((s, p) => s + p[1], 0);
    const row = await P.salesInvoice.create({ data: { number, date: D(date), dueDate: D(dueDate), partyId: partyIds[customer], status, subtotal, cgst: t.cgst, sgst: t.sgst, igst: t.igst, total, amountPaid: paid, lines: { create: ls } } });
    for (const [pdate, amount, mode] of payments) {
      paySeq += 1;
      const pnum = `PAY-26-${String(paySeq).padStart(5, "0")}`;
      await P.payment.create({ data: { number: pnum, date: D(pdate), direction: "RECEIPT", partyId: partyIds[customer], invoiceId: row.id, amount, mode, reference: `UTR${9000 + paySeq}` } });
      await P.invoicePayment.create({ data: { invoiceId: row.id, date: D(pdate), amount, mode, reference: `UTR${9000 + paySeq}` } });
      await journal(D(pdate), `Payment ${pnum} (receipt)`, [{ code: "1200", dr: amount }, { code: "1100", cr: amount }]);
    }
    if (status !== "DRAFT") {
      await journal(D(date), `Sales invoice ${number} issued`, [
        { code: "1100", dr: total },
        { code: "4100", cr: subtotal },
        ...(t.cgst ? [{ code: "2210", cr: t.cgst }] : []),
        ...(t.sgst ? [{ code: "2220", cr: t.sgst }] : []),
        ...(t.igst ? [{ code: "2230", cr: t.igst }] : []),
      ]);
    }
    return { id: row.id, number };
  }
  // paid
  await invoice("2026-10-10", "2026-11-09", "C-0001", [["FG-FLANGE-DN50-SS304", 120, 1450], ["FG-STUD-BOLT-KIT", 20, 1150]], "PAID", [["2026-11-05", 232460, "BANK"]]);
  await invoice("2026-10-18", "2026-11-17", "C-0002", [["FG-SHAFT-EN8-40", 40, 1650]], "PAID", [["2026-10-28", 77880, "BANK"]]);
  await invoice("2026-11-06", "2026-12-05", "C-0003", [["FG-FLANGE-DN50-SS304", 60, 1450]], "PAID", [["2026-11-15", 102660, "UPI"]]);
  await invoice("2026-11-09", "2026-12-08", "C-0004", [["FG-FLANGE-DN80-SS316", 25, 3100]], "PAID", [["2026-11-20", 91450, "BANK"]]);
  await invoice("2026-12-02", "2026-12-17", "C-0011", [["FG-FLANGE-DN50-SS304", 40, 1450]], "PAID", [["2026-12-08", 68440, "BANK"]]);
  // partially paid
  await invoice("2026-11-13", "2026-12-12", "C-0005", [["FG-SHAFT-EN8-40", 25, 1650]], "PARTIALLY_PAID", [["2026-11-25", 24680, "BANK"]]);
  await invoice("2026-11-22", "2026-12-21", "C-0007", [["FG-STUD-BOLT-KIT", 30, 1150]], "PARTIALLY_PAID", [["2026-12-01", 20000, "UPI"]]);
  await invoice("2026-12-06", "2026-12-31", "C-0010", [["FG-FLANGE-DN50-SS304", 100, 1420]], "PARTIALLY_PAID", [["2026-12-10", 100000, "BANK"]]);
  // overdue
  await invoice("2026-11-01", "2026-11-30", "C-0006", [["FG-GEAR-BLANK-EN19", 8, 2400]], "OVERDUE", [["2026-11-18", 10000, "BANK"]]);
  await invoice("2026-11-04", "2026-11-20", "C-0008", [["FG-SHAFT-EN8-40", 18, 1650]], "OVERDUE", []);
  await invoice("2026-11-26", "2026-12-10", "C-0012", [["FG-FLANGE-DN50-SS304", 30, 1460]], "OVERDUE", []);
  await invoice("2026-11-29", "2026-12-14", "C-0013", [["FG-PIPE-SPOOL-SS304", 2, 7800]], "OVERDUE", []);
  // issued / draft
  await invoice("2026-12-10", "2027-01-09", "C-0014", [["FG-FLANGE-DN80-SS316", 8, 3100]], "ISSUED", []);
  await invoice("2026-12-14", "2027-01-13", "C-0015", [["FG-STUD-BOLT-KIT", 40, 1150]], "DRAFT", []);

  /* ── dispatch challans (stock OUT from FG/MAIN) ── */
  async function dispatch(date: string, customer: string, lines: [string, number][], status: string, so?: number) {
    dcSeq += 1;
    const number = `DC-26-${String(dcSeq).padStart(5, "0")}`;
    const row = await P.dispatchChallan.create({ data: { number, date: D(date), partyId: partyIds[customer], salesOrderId: so, vehicleNo: `MH12 TR ${1000 + dcSeq}`, status, notes: null, lines: { create: lines.map(([it, qty]) => ({ itemId: itemIds[it], qty })) } } });
    if (status === "DISPATCHED" || status === "DELIVERED") {
      for (const [it, qty] of lines) {
        const src = it.startsWith("FG") ? "WH-FG" : "WH-MAIN";
        await move(itemIds[it], whIds[src], D(date), "DISPATCH", row.id, number, 0, qty);
      }
    }
    return number;
  }
  await dispatch("2026-10-09", "C-0001", [["FG-FLANGE-DN50-SS304", 120], ["FG-STUD-BOLT-KIT", 20]], "DELIVERED", 1);
  await dispatch("2026-10-17", "C-0002", [["FG-SHAFT-EN8-40", 40]], "DELIVERED", 2);
  await dispatch("2026-11-07", "C-0003", [["FG-FLANGE-DN50-SS304", 60]], "DELIVERED", 3);
  await dispatch("2026-11-10", "C-0004", [["FG-FLANGE-DN80-SS316", 25]], "DELIVERED", 4);

  /* ── sales return (restock) ── */
  const inv1 = await P.salesInvoice.findFirst({ where: { number: "INV-26-00001" } });
  srSeq = 2;
  await P.salesReturn.create({
    data: { number: "SR-26-00001", date: D("2026-11-15"), invoiceId: inv1.id, partyId: inv1.partyId, status: "PROCESSED", subtotal: 5750, cgst: 517.5, sgst: 517.5, igst: 0, total: 6785, reason: "2 kits damaged in transit",
      lines: { create: [{ itemId: itemIds["FG-STUD-BOLT-KIT"], qty: 5, rate: 1150, amount: 5750 }] } },
  });
  await move(itemIds["FG-STUD-BOLT-KIT"], whIds["WH-FG"], D("2026-11-15"), "SALES_RETURN", null, "SR-26-00001", 5, 0);

  /* ── manufacturing: BOMs ── */
  const boms: [string, string, string, [string, number][]][] = [
    ["BOM-FL-DN50", "Flange DN50 SS304 machining", "FG-FLANGE-DN50-SS304", [["RB-20-SS304", 1], ["HW-BOLT-M16", 4], ["HW-NUT-M16", 4]]],
    ["BOM-FL-DN80", "Flange DN80 SS316 machining", "FG-FLANGE-DN80-SS316", [["RB-40-SS316", 1], ["HW-BOLT-M16", 8], ["HW-NUT-M16", 8]]],
    ["BOM-SH-40", "Shaft EN8 40mm machining", "FG-SHAFT-EN8-40", [["RB-25-EN8", 1]]],
    ["BOM-GB-EN19", "Gear blank EN19", "FG-GEAR-BLANK-EN19", [["RB-30-EN19", 1]]],
    ["BOM-SB-KIT", "Stud bolt kit assembly", "FG-STUD-BOLT-KIT", [["RB-20-SS304", 1], ["HW-NUT-M16", 8]]],
  ];
  const bomIds: Record<string, number> = {};
  for (const [code, name, fg, comps] of boms) {
    const row = await P.bom.create({ data: { code, name, finishedItemId: itemIds[fg], notes: null, items: { create: comps.map(([it, qty]) => ({ itemId: itemIds[it], qty })) } } });
    bomIds[code] = row.id;
  }

  /* ── jobcards with operations ── */
  let jcSeq = 0;
  const OPS: Record<string, [string, string, string][]> = {
    flange: [["Facing & Drilling", "CNC-VMC-02", "S. Pawar"], ["Boring", "LATHE-04", "S. Pawar"], ["Grooving", "LATHE-05", "D. Salunkhe"], ["Deburr & Inspection", "BENCH-01", "R. Patil"]],
    shaft: [["OD Turning", "LATHE-01", "S. Pawar"], ["Keyway Milling", "MILL-03", "D. Salunkhe"], ["Surface Grinding", "GRIND-01", "K. More"], ["Final Inspection", "BENCH-01", "R. Patil"]],
    gear: [["Blanking", "PRESS-01", "V. Jadhav"], ["Hobbing", "HOBB-01", "V. Jadhav"], ["Heat Treatment", "HT-FURNACE", "M. Shaikh"], ["Hardness Check", "BENCH-01", "R. Patil"]],
  };
  async function jobcard(date: string, customer: string | null, item: string | null, desc: string, qty: number, status: string, ops: [string, string, string][], opStatuses: string[], qtyProduced = 0, priority = "MEDIUM") {
    jcSeq += 1;
    const number = `JC-26-${String(jcSeq).padStart(5, "0")}`;
    const row = await P.jobcard.create({ data: { number, date: D(date), partyId: customer ? partyIds[customer] : null, itemId: item ? itemIds[item] : null, itemDescription: desc, qtyOrdered: qty, qtyProduced, qtyRejected: 0, status, priority, remarks: null } });
    for (let i = 0; i < ops.length; i++) {
      const [p, m, a] = ops[i];
      await P.jobcardOperation.create({
        data: { jobcardId: row.id, sequence: i + 1, processName: p, machineName: m, assignedTo: a, status: opStatuses[i] ?? "NOT_STARTED", estimatedHours: 2 + i, startedAt: opStatuses[i] !== "NOT_STARTED" ? D(date) : null, completedAt: opStatuses[i] === "COMPLETED" ? D(date) : null },
      });
    }
    return { id: row.id, number };
  }
  await jobcard("2026-10-07", "C-0001", "FG-FLANGE-DN50-SS304", "Flange DN50 SS304 lot 120", 120, "COMPLETED", OPS.flange, ["COMPLETED", "COMPLETED", "COMPLETED", "COMPLETED"], 120);
  await jobcard("2026-10-15", "C-0002", "FG-SHAFT-EN8-40", "Shaft EN8 40mm lot 40", 40, "COMPLETED", OPS.shaft, ["COMPLETED", "COMPLETED", "COMPLETED", "COMPLETED"], 40);
  await jobcard("2026-11-05", "C-0003", "FG-FLANGE-DN50-SS304", "Flange DN50 repeat order", 60, "COMPLETED", OPS.flange, ["COMPLETED", "COMPLETED", "COMPLETED", "COMPLETED"], 60, "HIGH");
  await jobcard("2026-11-08", "C-0004", "FG-FLANGE-DN80-SS316", "Flange DN80 SS316 lot 25", 25, "COMPLETED", OPS.flange, ["COMPLETED", "COMPLETED", "COMPLETED", "COMPLETED"], 25);
  await jobcard("2026-11-13", "C-0005", "FG-SHAFT-EN8-40", "Shaft EN8 lot 25", 25, "COMPLETED", OPS.shaft, ["COMPLETED", "COMPLETED", "COMPLETED", "COMPLETED"], 25);
  await jobcard("2026-11-19", "C-0007", "FG-STUD-BOLT-KIT", "Stud bolt kits 30", 30, "COMPLETED", [["Cutting", "SAW-01", "V. Jadhav"], ["Threading", "LATHE-07", "S. Pawar"], ["Assembly", "BENCH-02", "K. More"], ["Inspection", "BENCH-01", "R. Patil"]], ["COMPLETED", "COMPLETED", "COMPLETED", "COMPLETED"], 30);
  await jobcard("2026-11-27", "C-0008", "FG-GEAR-BLANK-EN19", "Gear blanks EN19 x15", 15, "IN_PROGRESS", OPS.gear, ["COMPLETED", "IN_PROGRESS", "NOT_STARTED", "NOT_STARTED"], 8, "HIGH");
  await jobcard("2026-12-03", "C-0011", "FG-FLANGE-DN50-SS304", "Flange DN50 lot 80", 80, "IN_PROGRESS", OPS.flange, ["COMPLETED", "COMPLETED", "IN_PROGRESS", "NOT_STARTED"], 40);
  await jobcard("2026-12-11", "C-0012", "FG-FLANGE-DN80-SS316", "Flange DN80 lot 10", 10, "DRAFT", OPS.flange, ["NOT_STARTED", "NOT_STARTED", "NOT_STARTED", "NOT_STARTED"], 0, "URGENT");

  /* ── production batches ── */
  let pbSeq = 0;
  async function batch(date: string, item: string, bom: string, jobcardId: number | null, shift: string, qty: number, status: string, materials: [string, number][], consumed = false) {
    pbSeq += 1;
    const number = `PB-26-${String(pbSeq).padStart(5, "0")}`;
    const row = await P.productionBatch.create({ data: { number, date: D(date), jobcardId, itemId: itemIds[item], bomId: bomIds[bom], shift, status, qtyPlanned: qty, qtyProduced: status === "COMPLETED" ? qty : 0, qtyRejected: status === "COMPLETED" ? 1 : 0, machineName: "CNC-VMC-02", notes: null, materials: { create: materials.map(([m, q]) => ({ itemId: itemIds[m], qtyPlanned: q, qtyConsumed: consumed ? q : 0 })) } } });
    if (status === "COMPLETED") {
      await move(itemIds[item], whIds["WH-FG"], D(date), "PRODUCTION_IN", row.id, number, qty, 0);
      for (const [m, q] of materials) await move(itemIds[m], whIds["WH-RM"], D(date), "PRODUCTION_CONSUME", row.id, number, 0, q);
    }
    return number;
  }
  await batch("2026-10-07", "FG-FLANGE-DN50-SS304", "BOM-FL-DN50", (await P.jobcard.findFirst({ where: { number: "JC-26-00001" } })).id, "Morning", 120, "COMPLETED", [["RB-20-SS304", 122], ["HW-BOLT-M16", 480], ["HW-NUT-M16", 480]], true);
  await batch("2026-11-06", "FG-FLANGE-DN50-SS304", "BOM-FL-DN50", (await P.jobcard.findFirst({ where: { number: "JC-26-00003" } })).id, "General", 60, "COMPLETED", [["RB-20-SS304", 62], ["HW-BOLT-M16", 240], ["HW-NUT-M16", 240]], true);
  await batch("2026-11-09", "FG-FLANGE-DN80-SS316", "BOM-FL-DN80", (await P.jobcard.findFirst({ where: { number: "JC-26-00004" } })).id, "Morning", 25, "COMPLETED", [["RB-40-SS316", 26], ["HW-BOLT-M16", 200], ["HW-NUT-M16", 200]], true);
  await batch("2026-12-03", "FG-FLANGE-DN50-SS304", "BOM-FL-DN50", (await P.jobcard.findFirst({ where: { number: "JC-26-00008" } })).id, "Afternoon", 80, "IN_PROGRESS", [["RB-20-SS304", 82], ["HW-BOLT-M16", 320], ["HW-NUT-M16", 320]], false);

  /* ── quality checks ── */
  let qcSeq = 0;
  async function qc(date: string, refType: string, refNo: string, result: string, inspector: string, params: [string, string, string, string][]) {
    qcSeq += 1;
    const number = `QC-26-${String(qcSeq).padStart(5, "0")}`;
    await P.qualityCheck.create({ data: { number, date: D(date), refType, refNo, result, inspector, remarks: null, lines: { create: params.map(([p, e, a, r]) => ({ parameter: p, expected: e, actual: a, result: r })) } } });
  }
  await qc("2026-10-09", "JOBCARD", "JC-26-00001", "PASS", "R. Patil", [["OD tolerance", "50.0 ±0.1 mm", "50.03 mm", "PASS"], ["Bolt hole pitch", "±0.05 mm", "OK", "PASS"], ["Surface finish", "Ra 3.2", "Ra 2.8", "PASS"]]);
  await qc("2026-11-07", "JOBCARD", "JC-26-00003", "PASS", "R. Patil", [["OD tolerance", "50.0 ±0.1 mm", "50.02 mm", "PASS"], ["Hardness", "HB 190-210", "HB 205", "PASS"]]);
  await qc("2026-11-10", "JOBCARD", "JC-26-00004", "PASS", "R. Patil", [["OD tolerance", "80.0 ±0.1 mm", "80.04 mm", "PASS"], ["Flange thickness", "±0.2 mm", "OK", "PASS"]]);
  await qc("2026-11-29", "JOBCARD", "JC-26-00007", "FAIL", "R. Patil", [["Hardness HRC", "38-42 HRC", "35 HRC", "FAIL"], ["Tooth profile", "DIN 8", "Out of spec", "FAIL"]]);
  await qc("2026-12-06", "GRN", "GRN-26-00005", "PENDING", "R. Patil", [["Material cert", "EN 10204 3.1", "—", "PASS"], ["Dia check", "40 ±0.5 mm", "—", "PASS"]]);

  /* ── jobwork challans (out on stock, partial back) ── */
  let jwSeq = 0;
  async function jobwork(date: string, vendor: string, lines: [string, number, number][], status: string, received: number[]) {
    jwSeq += 1;
    const number = `JW-26-${String(jwSeq).padStart(5, "0")}`;
    const row = await P.jobworkChallan.create({ data: { number, date: D(date), partyId: partyIds[vendor], status, expectedReturnDate: D("2026-12-20"), notes: "HT + grinding outsourced", lines: { create: lines.map(([it, qty, rate], i) => ({ itemId: itemIds[it], qtySent: qty, qtyReceived: received[i] ?? 0, rate })) } } });
    for (const [it, qty] of lines) await move(itemIds[it], whIds["WH-MAIN"], D(date), "JOBWORK_OUT", row.id, number, 0, qty);
    return row;
  }
  // NOTE: jobwork moves MAIN store stock; we only send HW-BOLT from MAIN (has 500) — send small quantities
  const jw1 = await jobwork("2026-12-04", "S-0008", [["HW-BOLT-M16", 100, 22]], "PARTIAL_RECEIVED", [60]);
  await move(itemIds["HW-BOLT-M16"], whIds["WH-MAIN"], D("2026-12-15"), "JOBWORK_IN", jw1.id, jw1.number, 60, 0);
  await P.jobworkChallan.update({ where: { id: jw1.id }, data: { status: "PARTIAL_RECEIVED" } });

  /* ── HR & CRM ── */
  const employees: [string, string, string, string, number][] = [
    ["EMP-001", "Sunil Pawar", "Production", "Senior Machine Operator", 42000],
    ["EMP-002", "Rahul Patil", "Quality", "QC Inspector", 38000],
    ["EMP-003", "Dattatray Salunkhe", "Production", "Machine Operator", 36000],
    ["EMP-004", "Kiran More", "Production", "Grinding Specialist", 40000],
    ["EMP-005", "Vaibhav Jadhav", "Production", "Machine Operator", 35000],
    ["EMP-006", "Meera Joshi", "Operations", "Production Manager", 68000],
    ["EMP-007", "Riyaz Shaikh", "Production", "Heat Treatment Operator", 39000],
    ["EMP-008", "Prakash Kamble", "Stores", "Store Keeper", 32000],
    ["EMP-009", "Anita Deshmukh", "Accounts", "Accounts Executive", 45000],
    ["EMP-010", "Mahesh Forge", "Management", "Proprietor", 120000],
  ];
  const empIds: Record<string, number> = {};
  for (const [code, name, dept, desig, salary] of employees) {
    const row = await P.employee.create({ data: { code, name, department: dept, designation: desig, joinDate: D("2023-04-01"), salary, email: `${name.split(" ")[0].toLowerCase()}@shreeforge.example.com`, phone: `+91 98${Math.floor(10000000 + Math.random() * 80000000)}` } });
    empIds[code] = row.id;
  }
  const leaves: [string, string, string, string, string][] = [
    ["EMP-001", "2026-12-22", "2026-12-24", "Family function", "PENDING"],
    ["EMP-002", "2026-12-18", "2026-12-19", "Medical", "APPROVED"],
    ["EMP-003", "2026-11-14", "2026-11-15", "Village visit", "APPROVED"],
    ["EMP-004", "2026-12-28", "2026-12-30", "Year-end leave", "PENDING"],
    ["EMP-005", "2026-11-20", "2026-11-21", "Personal", "REJECTED"],
    ["EMP-006", "2026-12-24", "2026-12-25", "Holiday travel", "APPROVED"],
    ["EMP-007", "2026-12-30", "2026-12-31", "Nikah ceremony", "PENDING"],
    ["EMP-008", "2026-11-08", "2026-11-09", "Sick leave", "APPROVED"],
  ];
  for (const [emp, from, to, reason, status] of leaves) {
    await P.leaveRequest.create({ data: { employeeId: empIds[emp], fromDate: D(from), toDate: D(to), reason, status } });
  }
  const leads: [string, string, string, string, number, string][] = [
    ["Sanjay Mehta", "Mumbai Port Fabricators", "WEBSITE", "NEW", 850000, "Wants DN80 flanges Q1"],
    ["Dr. Ashwin Rao", "Karnataka Machine Tools", "REFERRAL", "CONTACTED", 1200000, "Gear blank trial order"],
    ["Pratik Shah", "Gujarat Forge Works", "EXHIBITION", "QUALIFIED", 2400000, "Annual flange contract"],
    ["Nilesh Kulkarni", "Deccan Thermal Systems", "WEBSITE", "PROPOSAL", 560000, "Pipe spools + machining"],
    ["Rekha Iyer", "Tamil Nadu Agro Machinery", "COLD_CALL", "NEW", 430000, "Shaft enquiries"],
    ["Amit Verma", "Hyderabad Pumps Co", "REFERRAL", "CONTACTED", 980000, "Stud bolt kits quarterly"],
    ["Vikas Chaudhari", "Aurangabad Auto Ancillaries", "EXHIBITION", "QUALIFIED", 1750000, "Forged blanks trial"],
    ["Sameer Joshi", "Shakti Gearboxes India", "WEBSITE", "PROPOSAL", 2100000, "Gear blank framework"],
    ["Farhan Ali", "Rajkot Engineering Works", "COLD_CALL", "LOST", 300000, "Chose local vendor on price"],
    ["Girish Nair", "Precision Auto Components", "REFERRAL", "WON", 1450000, "Repeat customer — converted"],
  ];
  for (const [name, company, source, status, value, notes] of leads) {
    await P.lead.create({ data: { name, company, source, status, value, notes, email: `${name.split(" ")[0].toLowerCase()}@example.com` } });
  }

  /* ── manual journals (rent, salaries, capital) ── */
  await journal(D("2026-12-01"), "November rent — Chakan unit", [{ code: "5300", dr: 85000 }, { code: "1200", cr: 85000 }]);
  await journal(D("2026-11-30"), "November salaries provision", [{ code: "5200", dr: 455000 }, { code: "1200", cr: 455000 }]);
  await journal(D("2026-10-01"), "Capital introduced FY26-27", [{ code: "1200", dr: 2500000 }, { code: "3100", cr: 2500000 }]);

  /* ── number sequences (advance to match) ── */
  const seqs: [string, number][] = [
    ["QTN-26", 6], ["SO-26", 10], ["INV-26", 14], ["PAY-26", paySeq], ["DC-26", 4], ["SR-26", 1],
    ["PO-26", 6], ["GRN-26", 5], ["PR-26", 1], ["JE-26", jeNo], ["SE-26", 1], ["JC-26", 9],
    ["PB-26", 4], ["QC-26", 5], ["JW-26", 1],
  ];
  for (const [key, current] of seqs) await P.numberSequence.create({ data: { key, current } });

  await P.auditLog.create({ data: { userEmail: "admin@shreeforge.example.com", action: "SEED", entity: "Database", entityId: null } });

  const counts: Record<string, number> = {};
  for (const t of ["party", "item", "quotation", "salesOrder", "salesInvoice", "payment", "purchaseOrder", "gRN", "jobcard", "productionBatch", "journalEntry", "stockLedger", "employee", "lead"]) {
    counts[t] = await P[t].count();
  }
  console.log("Seed complete:", counts);
}

main()
  .catch((e) => { console.error(e); process.exit(1); })
  .finally(() => prisma.$disconnect());
