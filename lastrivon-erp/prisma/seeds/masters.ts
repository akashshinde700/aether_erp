import type { PartyType, Prisma } from "@prisma/client";
import { gstinCheckChar } from "../../src/lib/partyMaster";
import type { SeedCtx } from "./types";

/*
 * Extended party / item master demo values: legal & nick names, categories, statutory IDs,
 * bank details, MSME / TDS, ship-to addresses, contact persons, item part / drawing numbers,
 * reorder policy, alternate units, racks and preferred vendors.
 *
 * Every person, phone number, e-mail, bank (name and IFSC), account number and registration
 * number below is fictional (e-mails use the reserved example.com domain). Bank details are only given to
 * parties with generic names. PANs are derived from each party's own GSTIN so a later edit
 * passes the "PAN must match the GSTIN" rule.
 */

type Who = "admin" | "manager" | "staff";
type Bank = {
  bankName: string; bankIfsc: string; bankBranch: string; bankAccountNo: string;
  bankAccountType: "CURRENT" | "SAVINGS" | "CC" | "OD"; bankAccountName?: string; upiId?: string;
};
type ContactSeed = { name: string; designation: string; department?: string; phone: string; email: string; primary?: boolean };
type PartySeed = {
  nickName: string;
  category: string;
  legalName?: string;
  contactPerson?: string;
  mobile?: string;
  phone?: string;
  email?: string;
  website?: string;
  addressLine?: string;
  addressLine2?: string;
  district?: string;
  pincode?: string;
  cinNo?: string;
  msme?: { type: "MICRO" | "SMALL" | "MEDIUM"; udyamNo: string };
  tdsSection?: string;
  paymentTerms?: string;
  transporterName?: string;
  discountPct?: number;
  salesperson?: Who;
  bank?: Bank;
  ship?: { shipName: string; shipAddressLine: string; shipAddressLine2?: string; shipCity: string; shipStateCode: number; shipPincode: string };
  tallyLedgerName?: string;
  remarks?: string;
  opening?: { amount: number; type: "DR" | "CR" };
  contacts?: ContactSeed[];
};

/** Fictional 10-digit mobile numbers from one obviously synthetic series. */
const mob = (n: number) => `90110${String(n).padStart(5, "0")}`;

/* ── two extra parties: an unregistered walk-in customer and a customer-cum-supplier (BOTH) ── */
const NEW_PARTIES: { code: string; name: string; type: PartyType; city: string; stateCode: number; gstRegType: string; pan?: string; creditLimit: number; creditDays: number }[] = [
  { code: "C-0017", name: "Om Sai Fabrication Works", type: "CUSTOMER", city: "Pune", stateCode: 27, gstRegType: "UNREGISTERED", creditLimit: 0, creditDays: 0 },
  { code: "B-0001", name: "Indrayani Precision Jobworks", type: "BOTH", city: "Chakan", stateCode: 27, gstRegType: "REGULAR", pan: "AAKFI5821M", creditLimit: 150000, creditDays: 30 },
];

const PARTIES: Record<string, PartySeed> = {
  /* ── customers (people at CRM-covered customers come from seeds/crm.ts) ── */
  "C-0001": {
    nickName: "Precision Auto", category: "OEM", legalName: "Precision Auto Components Private Limited", contactPerson: "Girish Nair",
    email: "purchase@precisionauto.example.com", phone: "020 2712 4410", website: "www.precisionauto.example.com",
    addressLine: "Plot No. T-82, MIDC Bhosari", addressLine2: "Telco Road", district: "Pune", pincode: "411026",
    cinNo: "U29299MH2009PTC134567", paymentTerms: "30 days from invoice", transporterName: "Shree Ganesh Roadlines", salesperson: "manager",
    tallyLedgerName: "Precision Auto Components Pvt Ltd - Pune",
  },
  "C-0002": { nickName: "Koyna Hyd", category: "OEM", contactPerson: "Meenal Patil", district: "Pune", paymentTerms: "45 days from invoice", salesperson: "manager" },
  "C-0003": { nickName: "BFE", category: "OEM", contactPerson: "Nitin Gokhale", district: "Pune", paymentTerms: "60 days from invoice", salesperson: "manager" },
  "C-0004": {
    nickName: "Gujarat Forge", category: "OEM", contactPerson: "Hardik Patel", email: "purchase@gujaratforge.example.com",
    addressLine: "Plot No. 118, Phase II, GIDC Vatva", district: "Ahmedabad", pincode: "382445",
    paymentTerms: "30 days from invoice", transporterName: "Deccan Road Carriers", salesperson: "manager",
  },
  "C-0005": {
    nickName: "Vikrant", category: "OEM", legalName: "Vikrant Pumps & Valves Private Limited", contactPerson: "Rajendra Pawar",
    email: "accounts@vikrantpumps.example.com", phone: "020 2747 3310", addressLine: "Plot No. J-14, MIDC Pimpri", district: "Pune", pincode: "411018",
    paymentTerms: "45 days, 1% cash discount within 10 days", salesperson: "staff",
    bank: { bankName: "Western Ghats Demo Bank", bankIfsc: "DMWG0001771", bankBranch: "Pimpri, Pune", bankAccountNo: "6812457930", bankAccountType: "CURRENT" },
    ship: { shipName: "Vikrant Pumps & Valves – Unit 2", shipAddressLine: "Gat No. 214, Chakan Industrial Area Phase II", shipAddressLine2: "Near Mahalunge Phata", shipCity: "Chakan", shipStateCode: 27, shipPincode: "410501" },
    remarks: "Delivery to Unit 2 only; gate closes at 6 pm.",
  },
  "C-0006": { nickName: "KMT", category: "OEM", contactPerson: "Prakash Hegde", addressLine: "No. 42, 2nd Phase, Peenya Industrial Area", district: "Bengaluru Urban", pincode: "560058", paymentTerms: "30 days from invoice", salesperson: "staff" },
  "C-0007": {
    nickName: "Siddhi Steel", category: "DEALER", legalName: "Mahesh Agrawal (Prop. Siddhi Steel Traders)", contactPerson: "Mahesh Agrawal",
    addressLine: "Shop No. 7, Steel Market, Bhosari", district: "Pune", pincode: "411039", paymentTerms: "15 days", discountPct: 2.5, salesperson: "staff",
  },
  "C-0008": {
    nickName: "Anand Marine", category: "PROJECT", contactPerson: "Joseph D'Souza", email: "projects@anandmarine.example.com",
    addressLine: "Gat No. 512, Chakan-Talegaon Road", district: "Pune", pincode: "410501", paymentTerms: "50% advance, balance before dispatch", salesperson: "admin",
    remarks: "Insists on mill test certificates and third-party inspection (TPI) for SS 316 orders.",
  },
  "C-0009": {
    nickName: "Rajkot Engg", category: "OEM", contactPerson: "Jignesh Patel", mobile: mob(101), email: "purchase@rajkotengg.example.com",
    addressLine: "Plot No. 33, Aji GIDC", district: "Rajkot", pincode: "360003", paymentTerms: "30 days from invoice", transporterName: "Deccan Road Carriers", salesperson: "staff",
    contacts: [{ name: "Jignesh Patel", designation: "Purchase Manager", department: "Purchase", phone: mob(101), email: "jignesh.patel@rajkotengg.example.com", primary: true }],
  },
  "C-0010": { nickName: "Shakti Gear", category: "OEM", contactPerson: "Sachin Wagh", addressLine: "Plot No. F-21, MIDC Satpur", district: "Nashik", pincode: "422007", paymentTerms: "45 days from invoice", salesperson: "manager" },
  "C-0011": { nickName: "Deccan Thermal", category: "PROJECT", contactPerson: "Manoj Kulkarni", addressLine: "Survey No. 45, Hadapsar Industrial Estate", district: "Pune", pincode: "411013", paymentTerms: "30 days from invoice", salesperson: "staff" },
  "C-0012": {
    nickName: "MPF", category: "PROJECT", contactPerson: "Imran Shaikh", email: "purchase@mumbaiportfab.example.com",
    addressLine: "Unit 12, Marol Industrial Estate, Andheri East", district: "Mumbai Suburban", pincode: "400093", paymentTerms: "30 days from invoice", salesperson: "staff",
    ship: { shipName: "Mumbai Port Fabricators – Fabrication Yard", shipAddressLine: "Plot No. 7, MIDC Taloja", shipCity: "Navi Mumbai", shipStateCode: 27, shipPincode: "410208" },
  },
  "C-0013": {
    nickName: "TN Agro", category: "OEM", contactPerson: "Senthil Kumar", mobile: mob(102), email: "purchase@tnagro.example.com", phone: "0422 266 4410",
    addressLine: "SF No. 118, SIDCO Industrial Estate, Kurichi", district: "Coimbatore", pincode: "641021", paymentTerms: "Advance 30%, balance 30 days", salesperson: "staff",
    opening: { amount: 42500, type: "DR" },
    remarks: "Opening balance: invoice SF/25-26/0412 carried over from the previous software.",
    contacts: [
      { name: "Senthil Kumar", designation: "Purchase Head", department: "Purchase", phone: mob(102), email: "senthil.k@tnagro.example.com", primary: true },
      { name: "Revathi Sundaram", designation: "Accounts Executive", department: "Accounts", phone: mob(103), email: "accounts@tnagro.example.com" },
    ],
  },
  "C-0014": {
    nickName: "Nagpur Foundry", category: "JOBWORK", contactPerson: "Ashwin Bhoyar", mobile: mob(104), email: "office@nagpurfoundry.example.com",
    addressLine: "Plot No. 9, MIDC Hingna", district: "Nagpur", pincode: "440016", paymentTerms: "30 days from invoice",
    remarks: "Sends castings for machining on a job-work basis (customer material).",
    contacts: [{ name: "Ashwin Bhoyar", designation: "Cluster Secretary", phone: mob(104), email: "ashwin.b@nagpurfoundry.example.com", primary: true }],
  },
  "C-0015": {
    nickName: "Hyd Pumps", category: "OEM", contactPerson: "Srikanth Varma", mobile: mob(105), email: "purchase@hydpumps.example.com",
    addressLine: "Plot No. 61, IDA Balanagar", district: "Medchal–Malkajgiri", pincode: "500037", paymentTerms: "45 days from invoice",
    contacts: [{ name: "Srikanth Varma", designation: "Purchase Manager", department: "Purchase", phone: mob(105), email: "srikanth.v@hydpumps.example.com", primary: true }],
  },
  "C-0016": {
    nickName: "Aurangabad Auto", category: "OEM", contactPerson: "Yogesh Kulkarni", mobile: mob(106), email: "materials@aurangabadauto.example.com",
    addressLine: "Plot No. M-44, MIDC Waluj", district: "Chhatrapati Sambhajinagar", pincode: "431136", paymentTerms: "30 days from invoice", salesperson: "staff",
    contacts: [
      { name: "Yogesh Kulkarni", designation: "Materials Manager", department: "Purchase", phone: mob(106), email: "yogesh.k@aurangabadauto.example.com", primary: true },
      { name: "Sneha Jadhav", designation: "Quality Engineer", department: "Quality", phone: mob(107), email: "quality@aurangabadauto.example.com" },
    ],
  },
  "C-0017": {
    nickName: "Om Sai Fab", category: "RETAIL", contactPerson: "Santosh More", mobile: mob(108),
    addressLine: "Shed No. 4, Nigdi Industrial Area", district: "Pune", pincode: "411044", paymentTerms: "Cash / advance only",
    remarks: "Unregistered walk-in fabricator — invoices go out as B2C.",
    contacts: [{ name: "Santosh More", designation: "Proprietor", phone: mob(108), email: "omsaifab@example.com", primary: true }],
  },

  /* ── suppliers ── */
  "S-0001": {
    nickName: "Mahavir", category: "DISTRIBUTOR", legalName: "Mahavir Metals & Alloys", contactPerson: "Nilesh Jain", mobile: mob(201),
    email: "sales@mahavirmetals.example.com", phone: "020 2711 8820", addressLine: "Plot No. 15, Sector 7, PCNTDA Bhosari", district: "Pune", pincode: "411026",
    msme: { type: "SMALL", udyamNo: "UDYAM-MH-26-0045123" }, paymentTerms: "30 days from GRN",
    bank: { bankName: "Pune Industrial Demo Bank", bankIfsc: "DMPI0000476", bankBranch: "Bhosari, Pune", bankAccountNo: "50200031457896", bankAccountType: "CURRENT", bankAccountName: "Mahavir Metals & Alloys", upiId: "mahavirmetals@demobank" },
    tallyLedgerName: "Mahavir Metals & Alloys (Creditor)",
    contacts: [
      { name: "Nilesh Jain", designation: "Partner – Sales", department: "Sales", phone: mob(201), email: "nilesh@mahavirmetals.example.com", primary: true },
      { name: "Kavita Jain", designation: "Accounts", department: "Accounts", phone: mob(202), email: "accounts@mahavirmetals.example.com" },
    ],
  },
  "S-0002": {
    nickName: "Jejuri Dist", category: "DISTRIBUTOR", contactPerson: "Ramesh Iyer", mobile: mob(203), district: "Pune", paymentTerms: "Against delivery", tdsSection: "194Q",
    contacts: [{ name: "Ramesh Iyer", designation: "Branch Sales Manager", department: "Sales", phone: mob(203), email: "ramesh.iyer@jejuristeel.example.com", primary: true }],
  },
  "S-0003": {
    nickName: "Sorath Alloys", category: "OEM", contactPerson: "Ketan Shah", mobile: mob(204), district: "Rajkot", paymentTerms: "30 days from GRN",
    remarks: "Road transit from Rajkot takes about 5 days — plan SS 316 orders accordingly.",
    contacts: [{ name: "Ketan Shah", designation: "Sales Head", department: "Sales", phone: mob(204), email: "ketan.shah@sorathalloys.example.com", primary: true }],
  },
  "S-0004": {
    nickName: "Venkateswara", category: "DEALER", contactPerson: "Srinivas Rao", mobile: mob(205), email: "sales@venkateswarasteels.example.com",
    addressLine: "Gat No. 88, Chakan MIDC Phase I", district: "Pune", pincode: "410501", paymentTerms: "21 days from GRN", tdsSection: "194Q",
    bank: { bankName: "Chakan Demo Co-operative Bank", bankIfsc: "DMCC0011452", bankBranch: "Chakan", bankAccountNo: "38214527096", bankAccountType: "CURRENT", bankAccountName: "Venkateswara Steels" },
    contacts: [
      { name: "Srinivas Rao", designation: "Partner", phone: mob(205), email: "srinivas@venkateswarasteels.example.com", primary: true },
      { name: "Lakshmi Rao", designation: "Dispatch In-charge", department: "Logistics", phone: mob(206), email: "dispatch@venkateswarasteels.example.com" },
    ],
  },
  "S-0005": {
    nickName: "Kundalika", category: "OEM", contactPerson: "Vivek Agarwal", mobile: mob(207), district: "Pune", paymentTerms: "Advance against proforma",
    contacts: [{ name: "Vivek Agarwal", designation: "Area Sales Manager", department: "Sales", phone: mob(207), email: "vivek.agarwal@kundalikaispat.example.com", primary: true }],
  },
  "S-0006": {
    nickName: "Sunrise Fasteners", category: "DEALER", legalName: "Sunrise Hardware & Fasteners", contactPerson: "Amol Shinde", mobile: mob(208),
    email: "orders@sunrisefasteners.example.com", addressLine: "Shop No. 21, Pimpri Market Yard", district: "Pune", pincode: "411018",
    msme: { type: "MICRO", udyamNo: "UDYAM-MH-26-0078412" }, paymentTerms: "15 days",
    bank: { bankName: "Bhima Valley Demo Bank", bankIfsc: "DMBV0000876", bankBranch: "Pimpri", bankAccountNo: "60289451237", bankAccountType: "CC", bankAccountName: "Sunrise Hardware & Fasteners" },
    contacts: [{ name: "Amol Shinde", designation: "Owner", phone: mob(208), email: "amol@sunrisefasteners.example.com", primary: true }],
  },
  "S-0007": {
    nickName: "Bhagwati Lube", category: "DISTRIBUTOR", legalName: "Bhagwati Lubricants", contactPerson: "Deepak Bhagwat", mobile: mob(209),
    email: "sales@bhagwatilube.example.com", addressLine: "Unit 3, Hadapsar Industrial Estate", district: "Pune", pincode: "411013",
    msme: { type: "MICRO", udyamNo: "UDYAM-MH-26-0102934" }, paymentTerms: "30 days from GRN",
    bank: { bankName: "Mula-Mutha Demo Bank", bankIfsc: "DMMM0001872", bankBranch: "Hadapsar, Pune", bankAccountNo: "187205004563", bankAccountType: "CURRENT", bankAccountName: "Bhagwati Lubricants", upiId: "bhagwatilube@demobank" },
    opening: { amount: 18750, type: "CR" },
    remarks: "Opening balance: coolant bill of March carried over from the previous software.",
    contacts: [{ name: "Deepak Bhagwat", designation: "Proprietor", phone: mob(209), email: "deepak@bhagwatilube.example.com", primary: true }],
  },
  "S-0008": {
    nickName: "PTRS", category: "JOBWORK", legalName: "Precision Tool Room Services", contactPerson: "Sandeep Kale", mobile: mob(210),
    email: "works@precisiontoolroom.example.com", addressLine: "Plot No. W-115, MIDC Bhosari", district: "Pune", pincode: "411026",
    msme: { type: "MICRO", udyamNo: "UDYAM-MH-26-0056781" }, tdsSection: "194C", paymentTerms: "30 days from bill",
    bank: { bankName: "Deccan Demo Bank", bankIfsc: "DEMO0000394", bankBranch: "Bhosari, Pune", bankAccountNo: "917020045123654", bankAccountType: "CURRENT", bankAccountName: "Precision Tool Room Services" },
    remarks: "Heat treatment and grinding job work; TDS 194C deducted on every bill.",
    contacts: [
      { name: "Sandeep Kale", designation: "Works Manager", department: "Production", phone: mob(210), email: "sandeep@precisiontoolroom.example.com", primary: true },
      { name: "Priya Kale", designation: "Accounts", department: "Accounts", phone: mob(211), email: "accounts@precisiontoolroom.example.com" },
    ],
  },
  "B-0001": {
    nickName: "Indrayani Jobworks", category: "JOBWORK", legalName: "Indrayani Precision Jobworks", contactPerson: "Vaibhav Lande", mobile: mob(212),
    email: "office@indrayanijobworks.example.com", addressLine: "Gat No. 301, Kharabwadi, Chakan", district: "Pune", pincode: "410501",
    msme: { type: "MICRO", udyamNo: "UDYAM-MH-26-0120456" }, tdsSection: "194C", paymentTerms: "30 days both ways", salesperson: "manager",
    bank: { bankName: "Bhima Valley Demo Bank", bankIfsc: "DMBV0001542", bankBranch: "Chakan", bankAccountNo: "60341287563", bankAccountType: "CURRENT", bankAccountName: "Indrayani Precision Jobworks" },
    remarks: "Buys machined spares from us and does CNC turning job work for us — one account for both sides.",
    contacts: [
      { name: "Vaibhav Lande", designation: "Partner", phone: mob(212), email: "vaibhav@indrayanijobworks.example.com", primary: true },
      { name: "Rohini Lande", designation: "Accounts", department: "Accounts", phone: mob(213), email: "accounts@indrayanijobworks.example.com" },
    ],
  },
};

/* ── item master extras (codes from the core seed) ── */
type ItemSeed = {
  vendor?: string; altUom?: string; altFactor?: number; rack?: string; reorderQty?: number; maxStock?: number; leadTimeDays?: number;
  standardCost?: number; mrp?: number; qcRequired?: boolean; partNo?: string; drawingNo?: string; brand?: string; barcode?: string;
  remarks?: string; description?: string;
};
const MTC = "Mill test certificate (EN 10204 3.1) required with every heat.";
const ITEMS: Record<string, ItemSeed> = {
  "RB-20-SS304": { vendor: "S-0001", altUom: "KG", altFactor: 2.47, rack: "RM-A1", reorderQty: 200, maxStock: 600, leadTimeDays: 7, standardCost: 214, qcRequired: true, barcode: "SFB0100101", remarks: MTC },
  "RB-25-EN8": { vendor: "S-0004", altUom: "KG", altFactor: 3.85, rack: "RM-A2", reorderQty: 300, maxStock: 800, leadTimeDays: 10, standardCost: 94, qcRequired: true, barcode: "SFB0100102" },
  "RB-30-EN19": { vendor: "S-0004", altUom: "KG", altFactor: 5.55, rack: "RM-A3", reorderQty: 150, maxStock: 450, leadTimeDays: 10, standardCost: 121, qcRequired: true, barcode: "SFB0100103" },
  "RB-40-SS316": { vendor: "S-0003", altUom: "KG", altFactor: 9.89, rack: "RM-A4", reorderQty: 80, maxStock: 250, leadTimeDays: 14, standardCost: 328, qcRequired: true, barcode: "SFB0100104", remarks: MTC },
  "RB-50-EN8": { vendor: "S-0004", altUom: "KG", altFactor: 15.41, rack: "RM-B1", reorderQty: 100, maxStock: 300, leadTimeDays: 10, standardCost: 90, barcode: "SFB0100105" },
  "RB-60-MS": { vendor: "S-0005", altUom: "KG", altFactor: 22.2, rack: "RM-B2", reorderQty: 60, maxStock: 200, leadTimeDays: 7, standardCost: 64, barcode: "SFB0100106" },
  "PP-50-SS304": { vendor: "S-0001", altUom: "KG", altFactor: 5.1, rack: "RM-C1", reorderQty: 100, maxStock: 240, leadTimeDays: 14, standardCost: 348, qcRequired: true, barcode: "SFB0100201", remarks: MTC },
  "PP-80-SS316": { vendor: "S-0003", altUom: "KG", altFactor: 9.2, rack: "RM-C2", reorderQty: 40, maxStock: 120, leadTimeDays: 21, standardCost: 492, qcRequired: true, barcode: "SFB0100202", remarks: MTC },
  "PP-100-MS": { vendor: "S-0005", altUom: "KG", altFactor: 11, rack: "RM-C3", reorderQty: 40, maxStock: 100, leadTimeDays: 7, standardCost: 80, barcode: "SFB0100203" },
  "PL-12-SS304": { vendor: "S-0002", altUom: "KG", altFactor: 94.2, rack: "RM-D1", reorderQty: 20, maxStock: 60, leadTimeDays: 14, standardCost: 302, qcRequired: true, barcode: "SFB0100301" },
  "PL-20-MS": { vendor: "S-0002", altUom: "KG", altFactor: 157, rack: "RM-D2", reorderQty: 15, maxStock: 40, leadTimeDays: 10, standardCost: 60, barcode: "SFB0100302" },
  "PL-25-SS316": { vendor: "S-0003", altUom: "KG", altFactor: 196.25, rack: "RM-D3", reorderQty: 12, maxStock: 30, leadTimeDays: 21, standardCost: 395, qcRequired: true, barcode: "SFB0100303", remarks: MTC },
  "FL-BLK-DN50": { partNo: "FLB-DN50", drawingNo: "SF-DRG-2050 Rev A", rack: "WIP-1", remarks: "Profile-cut blank, 3 mm machining allowance all over." },
  "FL-BLK-DN80": { partNo: "FLB-DN80", drawingNo: "SF-DRG-2080 Rev A", rack: "WIP-1" },
  "HW-BOLT-M16": { vendor: "S-0006", altUom: "KG", altFactor: 0.12, rack: "HW-01", reorderQty: 1000, maxStock: 3000, leadTimeDays: 3, barcode: "SFB0200101", remarks: "Property class 8.8, zinc plated (IS 1364)." },
  "HW-NUT-M16": { vendor: "S-0006", altUom: "KG", altFactor: 0.04, rack: "HW-02", reorderQty: 1000, maxStock: 3500, leadTimeDays: 3, barcode: "SFB0200102" },
  "CON-COOLANT": { vendor: "S-0007", altUom: "LTR", altFactor: 20, rack: "CON-01", reorderQty: 20, maxStock: 60, leadTimeDays: 5, barcode: "SFB0300101", remarks: "Water-soluble; dilute 1:20 before use." },
  "CON-GLOVES": { vendor: "S-0006", rack: "CON-02", reorderQty: 100, maxStock: 300, leadTimeDays: 5, barcode: "SFB0300102" },
  "FG-FLANGE-DN50-SS304": { partNo: "PAC-FL50-304", drawingNo: "SF-DRG-1050 Rev C", brand: "ShreeForge", rack: "FG-A1", reorderQty: 100, maxStock: 400, leadTimeDays: 6, standardCost: 1120, barcode: "SFB0900101" },
  "FG-FLANGE-DN80-SS316": { partNo: "GFW-FL80-316", drawingNo: "SF-DRG-1080 Rev B", brand: "ShreeForge", rack: "FG-A2", reorderQty: 40, maxStock: 150, leadTimeDays: 8, standardCost: 2380, barcode: "SFB0900102" },
  "FG-SHAFT-EN8-40": { partNo: "KH-SH40-EN8", drawingNo: "SF-DRG-3040 Rev D", brand: "ShreeForge", rack: "FG-B1", reorderQty: 50, maxStock: 150, leadTimeDays: 5, standardCost: 1240, barcode: "SFB0900103" },
  "FG-GEAR-BLANK-EN19": { partNo: "SG-GB32-EN19", drawingNo: "SF-DRG-4019 Rev A", brand: "ShreeForge", rack: "FG-B2", reorderQty: 20, maxStock: 60, leadTimeDays: 7, standardCost: 1790, barcode: "SFB0900104" },
  "FG-STUD-BOLT-KIT": { drawingNo: "SF-DRG-5001 Rev A", brand: "ShreeForge", rack: "FG-C1", reorderQty: 30, maxStock: 120, leadTimeDays: 3, standardCost: 860, barcode: "SFB0900105" },
  "FG-PIPE-SPOOL-SS304": { partNo: "VPV-SP50-304", drawingNo: "SF-DRG-6050 Rev B", brand: "ShreeForge", rack: "FG-YARD", reorderQty: 4, maxStock: 12, leadTimeDays: 12, standardCost: 5900, barcode: "SFB0900106" },
  "SF-SHAFT-ROUGH": { drawingNo: "SF-DRG-3040-R Rev D", rack: "WIP-2", remarks: "Rough turned, 1 mm grinding allowance on bearing seats." },
  "SRV-MACHINING": { remarks: "Billed per machine hour (SAC 998719); customer supplies the material." },
};

/** Sale-rate history for finished goods so the item page's "Rates & history" has a story. */
const FG_RATE_HISTORY: [code: string, saleRate: number, daysAgo: number, source: string][] = [
  ["FG-FLANGE-DN50-SS304", 1380, 75, "CREATE"], ["FG-FLANGE-DN50-SS304", 1450, 20, "MANUAL"],
  ["FG-FLANGE-DN80-SS316", 2950, 70, "CREATE"], ["FG-FLANGE-DN80-SS316", 3100, 18, "MANUAL"],
  ["FG-SHAFT-EN8-40", 1650, 60, "CREATE"],
  ["FG-GEAR-BLANK-EN19", 2250, 65, "CREATE"], ["FG-GEAR-BLANK-EN19", 2400, 9, "MANUAL"],
];

export async function seedMasters(ctx: SeedCtx): Promise<void> {
  const { prisma } = ctx;
  const userId = (w: Who | undefined) => (w ? ctx.users[`${w}@shreeforge.example.com`] ?? null : null);

  /* ── new parties ── */
  for (const np of NEW_PARTIES) {
    const existing = await prisma.party.findUnique({ where: { code: np.code }, select: { id: true } });
    if (existing) { ctx.partyIds[np.code] = existing.id; continue; }
    let gstin: string | null = null;
    if (np.pan) {
      const first14 = `${String(np.stateCode).padStart(2, "0")}${np.pan}1Z`;
      gstin = first14 + gstinCheckChar(first14);
    }
    const row = await prisma.party.create({
      data: {
        code: np.code, name: np.name, type: np.type, city: np.city, stateCode: np.stateCode, gstin, panNo: np.pan ?? null, gstRegType: np.gstRegType,
        creditLimit: np.creditLimit, creditDays: np.creditDays, openingBalanceType: np.type === "SUPPLIER" ? "CR" : "DR",
      },
    });
    ctx.partyIds[np.code] = row.id;
  }

  /* ── extend every party ── */
  const parties = await prisma.party.findMany({ select: { id: true, code: true, gstin: true, panNo: true } });
  let contacts = 0;
  for (const p of parties) {
    const s = PARTIES[p.code];
    const data: Prisma.PartyUncheckedUpdateInput = {};
    if (p.gstin && !p.panNo) data.panNo = p.gstin.slice(2, 12);
    if (s) {
      Object.assign(data, {
        nickName: s.nickName, category: s.category, legalName: s.legalName ?? null, contactPerson: s.contactPerson ?? null,
        mobile: s.mobile ?? null, phone: s.phone ?? null, email: s.email ?? null, website: s.website ?? null,
        district: s.district ?? null, cinNo: s.cinNo ?? null, paymentTerms: s.paymentTerms ?? null, transporterName: s.transporterName ?? null,
        tallyLedgerName: s.tallyLedgerName ?? null, remarks: s.remarks ?? null, salespersonId: userId(s.salesperson),
      } satisfies Prisma.PartyUncheckedUpdateInput);
      if (s.addressLine) data.addressLine = s.addressLine;
      if (s.addressLine2) data.addressLine2 = s.addressLine2;
      if (s.pincode) data.pincode = s.pincode;
      if (s.discountPct !== undefined) data.discountPct = s.discountPct;
      if (s.msme) { data.msmeType = s.msme.type; data.udyamNo = s.msme.udyamNo; }
      if (s.tdsSection) { data.tdsApplicable = true; data.tdsSection = s.tdsSection; }
      if (s.bank) Object.assign(data, { ...s.bank, bankAccountName: s.bank.bankAccountName ?? null, upiId: s.bank.upiId ?? null });
      if (s.ship) Object.assign(data, { shipSameAsBilling: false, ...s.ship, shipAddressLine2: s.ship.shipAddressLine2 ?? null });
      if (s.opening) { data.openingBalance = s.opening.amount; data.openingBalanceType = s.opening.type; }
    }
    if (Object.keys(data).length) await prisma.party.update({ where: { id: p.id }, data });

    for (const c of s?.contacts ?? []) {
      const existing = await prisma.contact.findMany({ where: { partyId: p.id }, select: { name: true, isPrimary: true } });
      if (existing.some((e) => e.name.trim().toLowerCase() === c.name.toLowerCase())) continue;
      await prisma.contact.create({
        data: {
          partyId: p.id, name: c.name, designation: c.designation, department: c.department ?? null, phone: c.phone, email: c.email,
          isPrimary: !!c.primary && !existing.some((e) => e.isPrimary), createdAt: ctx.daysAgo(60),
        },
      });
      contacts++;
    }
  }

  /* ── extend items ── */
  const admin = userId("admin");
  let items = 0;
  for (const [code, s] of Object.entries(ITEMS)) {
    const id = ctx.itemIds[code] ?? (await prisma.item.findUnique({ where: { code }, select: { id: true } }))?.id;
    if (!id) continue;
    const { vendor, ...fields } = s;
    const preferredVendorId = vendor ? ctx.partyIds[vendor] ?? null : undefined;
    await prisma.item.update({ where: { id }, data: { ...fields, ...(preferredVendorId !== undefined ? { preferredVendorId } : {}) } });
    items++;
  }
  const history: Prisma.ItemRateHistoryCreateManyInput[] = [];
  for (const [code, saleRate, ago, source] of FG_RATE_HISTORY) {
    const itemId = ctx.itemIds[code];
    if (itemId) history.push({ itemId, purchaseRate: null, saleRate, source, changedById: source === "MANUAL" ? admin : null, changedAt: ctx.daysAgo(ago) });
  }
  if (history.length) await prisma.itemRateHistory.createMany({ data: history });

  console.log(`  masters: ${Object.keys(PARTIES).length} parties extended (+${NEW_PARTIES.length} new), ${contacts} contacts, ${items} items extended`);
}
