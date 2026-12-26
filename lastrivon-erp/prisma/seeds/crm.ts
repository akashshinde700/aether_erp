import type { CrmActivityType, CrmTaskStatus, DealStage, LeadStatus, Priority } from "@prisma/client";
import { todayISO } from "../../src/lib/format";
import { setSequence, type SeedCtx } from "./types";

/**
 * CRM demo data (all fictional): leads in every status, contacts at the demo customers,
 * a pipeline of deals across every stage (won / lost with reasons, one lost to a
 * competitor, one from the converted lead), tasks that are overdue / due today /
 * upcoming / done for admin, manager and staff, and a call / meeting / note history.
 * Dates are relative to the day the seed runs, so the dashboard always has work for "today".
 */

const DAY = 86_400_000;
const HOUR = 3_600_000;

/** Date-only value (follow-up / due / close dates) `offset` days from today: UTC midnight of the IST day. */
const day = (offset: number) => new Date(`${todayISO(new Date(Date.now() + offset * DAY))}T00:00:00.000Z`);
/** An instant `days` (and `hours`) ago. */
const ago = (days: number, hours = 0) => new Date(Date.now() - days * DAY - hours * HOUR);

type Who = "admin" | "manager" | "staff";

type LeadSeed = {
  key: string; name: string; designation?: string; company: string; phone?: string; email?: string; source: string;
  status: LeadStatus; rating?: "HOT" | "WARM" | "COLD"; value: number; requirement: string; city: string; stateCode: number;
  industry?: string; owner: Who | null; created: number; followUp?: number; contacted?: number;
  lostReason?: string; party?: string; notes?: string; website?: string;
};

const LEADS: LeadSeed[] = [
  { key: "konkan", name: "Sanjay Mehta", designation: "Purchase Manager", company: "Konkan Valve Industries", phone: "9004011223", email: "sanjay.mehta@konkanvalves.example.com",
    source: "WEBSITE", status: "NOT_CONTACTED", rating: "WARM", value: 850000, requirement: "SS316 DN80 flanges — about 300 nos per quarter", city: "Ratnagiri", stateCode: 27,
    industry: "Valves", owner: "staff", created: 4 },
  { key: "mysuru", name: "Dr. Ashwin Rao", designation: "Director", company: "Mysuru Precision Gears", phone: "9845022334", email: "ashwin.rao@mysurugears.example.com",
    source: "REFERRAL", status: "CONTACTED", rating: "HOT", value: 1200000, requirement: "EN19 gear blanks — trial of 50 pcs, then a monthly schedule", city: "Mysuru", stateCode: 29,
    industry: "Gearboxes", owner: "manager", created: 9, followUp: 0, contacted: 3 },
  { key: "vadodara", name: "Pratik Shah", designation: "Head – Sourcing", company: "Vadodara Process Equipment", phone: "9825033445", email: "pratik.shah@vadodarape.example.com",
    source: "EXHIBITION", status: "QUALIFIED", rating: "HOT", value: 2400000, requirement: "Annual rate contract: weld-neck flanges + stud-bolt kits", city: "Vadodara", stateCode: 24,
    industry: "Process equipment", owner: "manager", created: 25, followUp: 2, contacted: 2, website: "www.vadodarape.example.com" },
  { key: "satara", name: "Nilesh Kulkarni", designation: "Maintenance Head", company: "Satara Sugar Co-operative", phone: "9890044556", email: "nilesh.k@satarasugar.example.com",
    source: "INDIAMART", status: "CONTACT_IN_FUTURE", rating: "COLD", value: 560000, requirement: "Pipe spools for the April shutdown", city: "Satara", stateCode: 27,
    industry: "Sugar", owner: "staff", created: 30, followUp: 25, contacted: 12 },
  { key: "coimbatore", name: "Rekha Iyer", designation: "Buyer", company: "Coimbatore Pump Castings", phone: "9894055667", email: "rekha.iyer@cbepumps.example.com",
    source: "COLD_CALL", status: "NOT_CONTACTED", value: 430000, requirement: "EN8 shafts, dia 40 — sample lot first", city: "Coimbatore", stateCode: 33,
    industry: "Pumps", owner: "staff", created: 1 },
  { key: "indore", name: "Amit Verma", designation: "Purchase Officer", company: "Indore Agro Implements", phone: "9826066778", email: "amit.verma@indoreagro.example.com",
    source: "TRADEINDIA", status: "CONTACTED", rating: "WARM", value: 980000, requirement: "Stud-bolt kits every quarter", city: "Indore", stateCode: 23,
    industry: "Agri equipment", owner: "staff", created: 12, followUp: -2, contacted: 5 },
  { key: "chakan", name: "Vikas Chaudhari", designation: "Plant Head", company: "Chakan Auto Stampings", phone: "9822077889", email: "vikas.c@chakanstampings.example.com",
    source: "EXHIBITION", status: "PRE_QUALIFIED", rating: "HOT", value: 1750000, requirement: "Forged blanks — trial lot, PPAP documents needed", city: "Pune", stateCode: 27,
    industry: "Automotive", owner: "manager", created: 15, followUp: 1, contacted: 1 },
  { key: "nashik", name: "Sameer Joshi", designation: "Director", company: "Nashik Gear Works", phone: "9850088990", email: "sameer@nashikgear.example.com",
    source: "JUSTDIAL", status: "NOT_CONTACTED", value: 210000, requirement: "Small batches of gear blanks", city: "Nashik", stateCode: 27,
    industry: "Gears", owner: null, created: 5 },
  { key: "rajkot", name: "Farhan Ali", designation: "Owner", company: "Rajkot Pump House", phone: "9824099001", email: "farhan@rajkotpumps.example.com",
    source: "COLD_CALL", status: "LOST", value: 300000, requirement: "Pump shafts", city: "Rajkot", stateCode: 24,
    owner: "staff", created: 40, contacted: 20, lostReason: "Chose a local vendor on price" },
  { key: "precision", name: "Girish Nair", designation: "Purchase Manager", company: "Precision Auto Components Pvt Ltd", phone: "9881010112", email: "girish.nair@precisionauto.example.com",
    source: "REFERRAL", status: "CONVERTED", rating: "HOT", value: 1450000, requirement: "Repeat DN50 flange and stud-bolt order", city: "Pune", stateCode: 27,
    industry: "Automotive", owner: "manager", created: 32, contacted: 21, party: "C-0001" },
  { key: "kolhapur", name: "Kavita Deshpande", designation: "Sr. Engineer – Projects", company: "Kolhapur Foundry Cluster", phone: "9767011213", email: "kavita.d@kolhapurfoundry.example.com",
    source: "SOCIAL", status: "NOT_QUALIFIED", rating: "COLD", value: 150000, requirement: "Grey-iron castings", city: "Kolhapur", stateCode: 27,
    owner: "staff", created: 18, contacted: 16, lostReason: "Needs castings only — we machine and forge" },
  { key: "ludhiana", name: "Harpreet Singh", designation: "Procurement Lead", company: "Ludhiana Tractor Parts", phone: "9815012324", email: "harpreet@ludhianatractor.example.com",
    source: "EMAIL", status: "CONTACTED", rating: "WARM", value: 1320000, requirement: "PTO shafts and gear blanks — annual rate contract", city: "Ludhiana", stateCode: 3,
    industry: "Tractors", owner: "admin", created: 7, followUp: 4, contacted: 2 },
  { key: "koyna", name: "Meenal Patil", designation: "Purchase Executive", company: "Koyna Hydraulics Ltd", phone: "9890113435", email: "meenal.patil@koynahyd.example.com",
    source: "EXISTING_CUSTOMER", status: "QUALIFIED", rating: "HOT", value: 690000, requirement: "New hydraulic manifold blocks — drawing received", city: "Pune", stateCode: 27,
    industry: "Hydraulics", owner: "manager", created: 6, followUp: 1, contacted: 4, party: "C-0002" },
  { key: "jaipur", name: "Rohit Agarwal", designation: "Managing Director", company: "Jaipur Valve Fittings", phone: "9829014546", email: "rohit@jaipurvalves.example.com",
    source: "INDIAMART", status: "NOT_CONTACTED", rating: "WARM", value: 520000, requirement: "Forged valve bodies, 2\" and 3\"", city: "Jaipur", stateCode: 8,
    industry: "Valves", owner: "staff", created: 0, followUp: 0 },
  { key: "kochi", name: "Anjali Menon", designation: "Buyer", company: "Kochi Marine Spares", phone: "9847015657", email: "anjali.menon@kochimarine.example.com",
    source: "WEBSITE", status: "CONTACTED", value: 380000, requirement: "SS316 marine shaft sleeves", city: "Kochi", stateCode: 32,
    industry: "Marine", owner: "admin", created: 3, followUp: 3, contacted: 1 },
  { key: "goa", name: "Deepak Rane", designation: "Purchase Head", company: "Goa Coastal Marine Ancillaries", phone: "9822116768", email: "deepak.rane@goacoastalmarine.example.com",
    source: "EXHIBITION", status: "LOST", value: 640000, requirement: "Rudder stock forgings", city: "Vasco da Gama", stateCode: 30,
    owner: "manager", created: 35, contacted: 15, lostReason: "Project postponed indefinitely" },
];

type ContactSeed = {
  key: string; party?: string; company?: string; name: string; designation: string; department?: string; phone: string; email: string;
  primary?: boolean; owner: Who; city?: string;
};

const CONTACTS: ContactSeed[] = [
  { key: "girish", party: "C-0001", name: "Girish Nair", designation: "Purchase Manager", department: "Purchase", phone: "9881010112", email: "girish.nair@precisionauto.example.com", primary: true, owner: "manager" },
  { key: "swati", party: "C-0001", name: "Swati Kale", designation: "Quality Engineer", department: "Quality", phone: "9881020223", email: "swati.kale@precisionauto.example.com", owner: "manager" },
  { key: "meenal", party: "C-0002", name: "Meenal Patil", designation: "Purchase Executive", department: "Purchase", phone: "9890113435", email: "meenal.patil@koynahyd.example.com", primary: true, owner: "manager" },
  { key: "arvind", party: "C-0002", name: "Arvind Kulkarni", designation: "GM – Projects", department: "Projects", phone: "9890124546", email: "arvind.k@koynahyd.example.com", owner: "admin" },
  { key: "nitin", party: "C-0003", name: "Nitin Gokhale", designation: "Sourcing Manager", department: "Purchase", phone: "9822135657", email: "nitin.gokhale@bavdhanforge.example.com", primary: true, owner: "manager" },
  { key: "hardik", party: "C-0004", name: "Hardik Patel", designation: "Purchase Head", department: "Purchase", phone: "9825146768", email: "hardik.patel@gujaratforge.example.com", primary: true, owner: "manager" },
  { key: "komal", party: "C-0004", name: "Komal Shah", designation: "Accounts Executive", department: "Accounts", phone: "9825157879", email: "accounts@gujaratforge.example.com", owner: "staff" },
  { key: "rajendra", party: "C-0005", name: "Rajendra Pawar", designation: "Director", phone: "9850168980", email: "rajendra@vikrantpumps.example.com", primary: true, owner: "staff" },
  { key: "prakash", party: "C-0006", name: "Prakash Hegde", designation: "Purchase Manager", department: "Purchase", phone: "9845179091", email: "prakash.hegde@kmt.example.com", primary: true, owner: "staff" },
  { key: "mahesh", party: "C-0007", name: "Mahesh Agrawal", designation: "Proprietor", phone: "9823180102", email: "mahesh@siddhisteel.example.com", primary: true, owner: "staff" },
  { key: "joseph", party: "C-0008", name: "Joseph D'Souza", designation: "Technical Manager", department: "Engineering", phone: "9820191213", email: "joseph.dsouza@anandmarine.example.com", primary: true, owner: "admin" },
  { key: "sachin", party: "C-0010", name: "Sachin Wagh", designation: "Purchase Manager", department: "Purchase", phone: "9850202324", email: "sachin.wagh@shaktigear.example.com", primary: true, owner: "manager" },
  { key: "pooja", party: "C-0010", name: "Pooja Bhide", designation: "Stores In-charge", department: "Stores", phone: "9850213435", email: "stores@shaktigear.example.com", owner: "manager" },
  { key: "manoj", party: "C-0011", name: "Manoj Kulkarni", designation: "Projects Head", department: "Projects", phone: "9822224546", email: "manoj.k@deccanthermal.example.com", primary: true, owner: "staff" },
  { key: "imran", party: "C-0012", name: "Imran Shaikh", designation: "Purchase Officer", department: "Purchase", phone: "9819235657", email: "imran.shaikh@mumbaiportfab.example.com", primary: true, owner: "staff" },
  { key: "rohan", company: "Mangaluru Plant Contractors", name: "Rohan Shetty", designation: "Site Engineer", phone: "9845246768", email: "rohan.shetty@mangaluruplant.example.com", owner: "staff", city: "Mangaluru" },
  { key: "neha", company: "Pune Design Consultants", name: "Neha Bapat", designation: "Design Consultant", phone: "9822257879", email: "neha@punedesign.example.com", owner: "admin", city: "Pune" },
];

type DealSeed = {
  key: string; name: string; party: string; lead?: string; contact?: string; stage: DealStage; type: string; value: number;
  /** n of QTN-YY-0000n from the core seed; the deal takes that quotation's total */
  quotation?: number;
  expected?: number; closed?: number; owner: Who; source?: string; lostReason?: string; competitor?: string; created: number; notes?: string;
  probability?: number;
};

const DEALS: DealSeed[] = [
  { key: "precision", name: "Precision Auto — DN50 flanges repeat order", party: "C-0001", lead: "precision", contact: "girish", stage: "WON", type: "EXISTING_BUSINESS",
    value: 1450000, quotation: 1, closed: 18, owner: "manager", source: "REFERRAL", created: 20 },
  { key: "koyna-shafts", name: "Koyna Hydraulics — EN8 shafts", party: "C-0002", contact: "meenal", stage: "WON", type: "REPEAT_ORDER",
    value: 77880, quotation: 2, closed: 55, owner: "admin", source: "EXISTING_CUSTOMER", created: 75 },
  { key: "gujarat", name: "Gujarat Forge — DN80 SS316 flanges", party: "C-0004", contact: "hardik", stage: "WON", type: "EXISTING_BUSINESS",
    value: 91450, quotation: 3, closed: 3, owner: "manager", source: "EXHIBITION", created: 50 },
  { key: "kmt", name: "Karnataka Machine Tools — EN19 gear blanks", party: "C-0006", contact: "prakash", stage: "LOST_TO_COMPETITION", type: "EXISTING_BUSINESS",
    value: 33984, quotation: 4, closed: 30, owner: "staff", source: "EMAIL", competitor: "Mysore Forgings Pvt Ltd",
    lostReason: "Competitor quoted 8% lower with a 2-week delivery", created: 45 },
  { key: "vikrant", name: "Vikrant Pumps — SS304 pipe spools", party: "C-0005", contact: "rajendra", stage: "PROPOSAL", type: "EXISTING_BUSINESS",
    value: 36816, quotation: 5, expected: 5, owner: "staff", source: "WEBSITE", created: 32 },
  { key: "shakti", name: "Shakti Gearboxes — 200 nos DN50 flanges", party: "C-0010", contact: "sachin", stage: "NEGOTIATION", type: "REPEAT_ORDER",
    value: 335120, quotation: 6, expected: 3, owner: "manager", source: "EXISTING_CUSTOMER", created: 22 },
  { key: "koyna-manifold", name: "Koyna Hydraulics — manifold blocks", party: "C-0002", lead: "koyna", contact: "meenal", stage: "NEEDS_ANALYSIS", type: "EXISTING_BUSINESS",
    value: 690000, expected: 30, owner: "manager", source: "EXISTING_CUSTOMER", created: 4 },
  { key: "deccan", name: "Deccan Thermal — heat-exchanger flanges", party: "C-0011", contact: "manoj", stage: "QUALIFIED", type: "EXISTING_BUSINESS",
    value: 560000, expected: 20, owner: "staff", source: "REFERRAL", created: 14 },
  { key: "anand", name: "Anand Marine — SS316 propeller shafts", party: "C-0008", contact: "joseph", stage: "FINAL_NEGOTIATION", type: "NEW_BUSINESS",
    value: 1180000, expected: -2, owner: "admin", source: "EXHIBITION", created: 40, probability: 85, notes: "Waiting for the final drawing revision before the PO" },
  { key: "mumbai", name: "Mumbai Port Fabricators — stud-bolt kits, annual", party: "C-0012", contact: "imran", stage: "NEW_LEAD", type: "REPEAT_ORDER",
    value: 420000, expected: 45, owner: "staff", source: "EXISTING_CUSTOMER", created: 2 },
  { key: "bavdhan", name: "Bavdhan Forge Equipment — machined rings", party: "C-0003", contact: "nitin", stage: "LOST", type: "EXISTING_BUSINESS",
    value: 260000, closed: 8, owner: "manager", source: "COLD_CALL", lostReason: "Budget frozen for this financial year", created: 38 },
  { key: "siddhi", name: "Siddhi Steel — bright bar trading lot", party: "C-0007", contact: "mahesh", stage: "WON", type: "REPEAT_ORDER",
    value: 125000, closed: 1, owner: "staff", source: "EXISTING_CUSTOMER", created: 12 },
];

const STAGE_PROBABILITY: Record<string, number> = { NEW_LEAD: 10, NEEDS_ANALYSIS: 20, QUALIFIED: 40, PROPOSAL: 60, NEGOTIATION: 75, FINAL_NEGOTIATION: 90 };

type TaskSeed = {
  subject: string; description?: string; lead?: string; deal?: string; contact?: string; assignee: Who; by?: Who;
  due: number | null; start?: number; priority: Priority; status: CrmTaskStatus; completed?: number;
};

const TASKS: TaskSeed[] = [
  { subject: "Call Amit Verma about the stud-bolt kit sample", lead: "indore", assignee: "staff", due: -2, priority: "HIGH", status: "NOT_STARTED" },
  { subject: "Send the drawing-revision query to Anand Marine", deal: "anand", contact: "joseph", assignee: "admin", due: -1, priority: "URGENT", status: "IN_PROGRESS",
    description: "Joseph asked for the revised shaft drawing with the new keyway before they release the PO." },
  { subject: "Follow-up call with Dr. Ashwin Rao", lead: "mysuru", assignee: "manager", due: 0, priority: "HIGH", status: "NOT_STARTED" },
  { subject: "Share the price list with Rohit Agarwal", lead: "jaipur", assignee: "staff", by: "manager", due: 0, priority: "MEDIUM", status: "NOT_STARTED" },
  { subject: "Confirm the delivery schedule with Shakti Gearboxes", deal: "shakti", contact: "sachin", assignee: "manager", due: 0, priority: "HIGH", status: "WAITING",
    description: "Waiting for Sachin to confirm the monthly call-off quantities." },
  { subject: "Plant visit — Chakan Auto Stampings", lead: "chakan", assignee: "manager", start: 1, due: 2, priority: "HIGH", status: "NOT_STARTED" },
  { subject: "Prepare the quotation for manifold blocks", deal: "koyna-manifold", assignee: "staff", by: "manager", due: 3, priority: "MEDIUM", status: "NOT_STARTED" },
  { subject: "Technical discussion with Deccan Thermal", deal: "deccan", contact: "manoj", assignee: "staff", due: 5, priority: "MEDIUM", status: "NOT_STARTED" },
  { subject: "Send the company profile to Harpreet Singh", lead: "ludhiana", assignee: "admin", due: 1, priority: "LOW", status: "NOT_STARTED" },
  { subject: "Negotiate payment terms with Vikrant Pumps", deal: "vikrant", contact: "rajendra", assignee: "staff", due: 4, priority: "HIGH", status: "IN_PROGRESS" },
  { subject: "Collect the GST certificate from Konkan Valve", lead: "konkan", assignee: "staff", due: null, priority: "LOW", status: "WAITING" },
  { subject: "Re-contact Satara Sugar after budget approval", lead: "satara", assignee: "staff", due: 25, priority: "LOW", status: "DEFERRED" },
  { subject: "Send the sample inspection report to Precision Auto", deal: "precision", contact: "swati", assignee: "manager", due: -20, priority: "HIGH", status: "COMPLETED", completed: 19 },
  { subject: "Quotation follow-up — Gujarat Forge", deal: "gujarat", contact: "hardik", assignee: "manager", due: -5, priority: "MEDIUM", status: "COMPLETED", completed: 4 },
  { subject: "Introduce Neha Bapat to the design team", contact: "neha", assignee: "admin", due: 7, priority: "LOW", status: "NOT_STARTED" },
];

type ActSeed = {
  type: CrmActivityType; subject: string; notes?: string; outcome?: string;
  /** [days ago, hours ago] */
  at: [number, number]; by: Who | null; lead?: string; deal?: string; contact?: string;
};

const ACTIVITIES: ActSeed[] = [
  { type: "CALL", subject: "Intro call with Dr. Ashwin Rao", notes: "Needs a 50-piece trial of EN19 blanks; will share the drawing this week.", outcome: "Drawing awaited", at: [3, 3], by: "manager", lead: "mysuru" },
  { type: "NOTE", subject: "Status: Not Contacted → Contacted", at: [3, 3], by: "manager", lead: "mysuru" },
  { type: "EMAIL", subject: "Sent the company profile and capability list", at: [10, 2], by: "manager", lead: "vadodara" },
  { type: "MEETING", subject: "Follow-up meeting after the machine-tool expo", notes: "Wants a rate contract for weld-neck flanges and stud bolts; volumes around ₹2 Cr a year.", outcome: "Qualified — prepare a proposal", at: [2, 3], by: "manager", lead: "vadodara" },
  { type: "NOTE", subject: "Status: Contacted → Qualified", at: [2, 3], by: "manager", lead: "vadodara" },
  { type: "CALL", subject: "Call with Nilesh Kulkarni", notes: "Budget opens only after April; call again in the last week of January.", outcome: "Contact in future", at: [12, 3], by: "staff", lead: "satara" },
  { type: "CALL", subject: "Call with Amit Verma", notes: "Asked for a sample stud-bolt kit and a price per kit for 500 kits.", outcome: "Sample requested", at: [6, 3], by: "staff", lead: "indore" },
  { type: "WHATSAPP", subject: "Shared the catalogue PDF on WhatsApp", at: [5, 3], by: "staff", lead: "indore" },
  { type: "VISIT", subject: "Visited the Chakan plant", notes: "Saw the press line; they need PPAP level 3 and a trial lot of 200 blanks.", outcome: "PPAP documents requested", at: [1, 3], by: "manager", lead: "chakan" },
  { type: "CALL", subject: "Call with Farhan Ali", notes: "Went with a local vendor about 12% cheaper.", at: [20, 3], by: "staff", lead: "rajkot" },
  { type: "NOTE", subject: "Status: Contacted → Lost Lead", notes: "Chose a local vendor on price", at: [20, 2], by: "staff", lead: "rajkot" },
  { type: "MEETING", subject: "Meeting with Girish Nair", notes: "Confirmed the repeat order of DN50 flanges with stud-bolt kits.", outcome: "Ready to convert", at: [21, 3], by: "manager", lead: "precision" },
  { type: "NOTE", subject: "Converted to customer Precision Auto Components Pvt Ltd", at: [20, 0], by: "manager", lead: "precision" },
  { type: "CALL", subject: "Call with Kavita Deshpande", notes: "Their need is grey-iron castings — outside our scope.", at: [16, 3], by: "staff", lead: "kolhapur" },
  { type: "EMAIL", subject: "Acknowledged the rate enquiry", at: [2, 3], by: "admin", lead: "ludhiana" },
  { type: "MEETING", subject: "Drawing review with Meenal Patil", notes: "12 manifold variants; material EN8 / SS304; ±0.02 mm on the bores.", outcome: "Costing in progress", at: [4, 3], by: "manager", lead: "koyna" },
  { type: "CALL", subject: "Call with Anjali Menon", outcome: "Wants samples of the shaft sleeves", at: [1, 3], by: "admin", lead: "kochi" },
  { type: "CALL", subject: "Call with Deepak Rane", notes: "The shipyard project is on hold.", at: [15, 3], by: "manager", lead: "goa" },
  { type: "NOTE", subject: "Status: Contacted → Lost Lead", notes: "Project postponed indefinitely", at: [15, 2], by: "manager", lead: "goa" },
  { type: "NOTE", subject: "Quotation QTN-26-00001 linked", at: [25, 0], by: "manager", deal: "precision" },
  { type: "NOTE", subject: "Stage: Negotiation / Review → Won", at: [18, 2], by: "manager", deal: "precision" },
  { type: "CALL", subject: "Price negotiation with Hardik Patel", notes: "Agreed a 2% discount for 30-day payment.", outcome: "Verbal confirmation", at: [6, 3], by: "manager", deal: "gujarat", contact: "hardik" },
  { type: "NOTE", subject: "Stage: Final Negotiation → Won", at: [3, 2], by: "manager", deal: "gujarat" },
  { type: "NOTE", subject: "Stage: Proposal / Price Quote → Lost To Competition", notes: "Competitor quoted 8% lower with a 2-week delivery", at: [30, 2], by: "staff", deal: "kmt" },
  { type: "EMAIL", subject: "Quotation sent to Vikrant Pumps", at: [7, 4], by: "staff", deal: "vikrant" },
  { type: "CALL", subject: "Call with Rajendra Pawar", notes: "Asks for 45-day credit instead of 30.", outcome: "Check with accounts", at: [2, 2], by: "staff", deal: "vikrant", contact: "rajendra" },
  { type: "MEETING", subject: "Negotiation meeting at Nashik", notes: "Price agreed; the schedule of monthly call-offs is pending.", outcome: "Awaiting schedule", at: [3, 6], by: "manager", deal: "shakti", contact: "sachin" },
  { type: "VISIT", subject: "Technical visit to Anand Marine", notes: "Reviewed the shaft drawings with their design team; a keyway change is expected.", outcome: "Revised drawing awaited", at: [5, 5], by: "admin", deal: "anand", contact: "joseph" },
  { type: "CALL", subject: "Call with Joseph D'Souza", outcome: "PO after drawing sign-off", at: [1, 4], by: "admin", deal: "anand", contact: "joseph" },
  { type: "CALL", subject: "Requirement call with Manoj Kulkarni", notes: "Needs ASME B16.5 flanges for 6 heat-exchanger shells.", at: [4, 2], by: "staff", deal: "deccan", contact: "manoj" },
  { type: "NOTE", subject: "Stage: Proposal / Price Quote → Lost", notes: "Budget frozen for this financial year", at: [8, 2], by: "manager", deal: "bavdhan" },
  { type: "NOTE", subject: "Stage: Negotiation / Review → Won", at: [1, 2], by: "staff", deal: "siddhi" },
  { type: "CALL", subject: "Feedback on the last delivery", notes: "Happy with the finish; asked about the lead time for DN65.", outcome: "Send DN65 lead time", at: [10, 3], by: "manager", contact: "girish" },
];

/** Round 6: demo task type from its subject (calls, visits / discussions, mails; the rest are tasks). */
function taskTypeOf(subject: string): "CALL" | "MEETING" | "EMAIL" | "TASK" {
  const sub = subject.toLowerCase();
  if (/\bcall\b/.test(sub)) return "CALL";
  if (/visit|discussion|negotiate|introduce/.test(sub)) return "MEETING";
  if (/^send|^share/.test(sub)) return "EMAIL";
  return "TASK";
}

export async function seedCrm(ctx: SeedCtx): Promise<void> {
  const { prisma } = ctx;
  const users: Record<Who, number | null> = {
    admin: ctx.users["admin@shreeforge.example.com"] ?? null,
    manager: ctx.users["manager@shreeforge.example.com"] ?? null,
    staff: ctx.users["staff@shreeforge.example.com"] ?? null,
  };
  const uid = (k: Who | null | undefined) => (k ? users[k] : null);
  const party = (code: string | undefined) => (code ? ctx.partyIds[code] ?? null : null);

  /* ── leads ── */
  const leadIds: Record<string, number> = {};
  // Round 6: leads are numbered LEAD-YY-nnnnn like the API does (sequence set after the loop).
  let leadSeq = await prisma.lead.count({ where: { number: { startsWith: `LEAD-${ctx.YY}-` } } });
  for (const l of LEADS) {
    const ownerId = uid(l.owner);
    leadSeq += 1;
    const row = await prisma.lead.create({
      data: {
        number: `LEAD-${ctx.YY}-${String(leadSeq).padStart(5, "0")}`,
        name: l.name, designation: l.designation ?? null, company: l.company, phone: l.phone ?? null, email: l.email ?? null, website: l.website ?? null,
        industry: l.industry ?? null, source: l.source, status: l.status, rating: l.rating ?? null, value: l.value, requirement: l.requirement,
        city: l.city, stateCode: l.stateCode, ownerId, createdById: ownerId ?? users.admin,
        nextFollowUpAt: l.followUp === undefined ? null : day(l.followUp),
        lastContactedAt: l.contacted === undefined ? null : ago(l.contacted, 3),
        lostReason: l.lostReason ?? null, partyId: party(l.party),
        convertedAt: l.status === "CONVERTED" ? ago(20) : null,
        notes: l.notes ?? null, createdAt: ago(l.created, l.created === 0 ? 2 : 6),
      },
    });
    leadIds[l.key] = row.id;
  }
  await setSequence(ctx, "LEAD", leadSeq);

  /* ── contacts at customers (+ two prospects) ── */
  const contactIds: Record<string, number> = {};
  const contactParty: Record<string, number | null> = {};
  for (const c of CONTACTS) {
    const partyId = party(c.party);
    if (c.party && !partyId) continue;
    // Another module seed may already have added people for this customer: reuse them, keep one primary.
    const existing = partyId ? await prisma.contact.findMany({ where: { partyId }, select: { id: true, name: true, isPrimary: true } }) : [];
    const same = existing.find((e) => e.name.trim().toLowerCase() === c.name.toLowerCase());
    if (same) { contactIds[c.key] = same.id; contactParty[c.key] = partyId; continue; }
    const row = await prisma.contact.create({
      data: {
        name: c.name, designation: c.designation, department: c.department ?? null, phone: c.phone, email: c.email, partyId,
        company: partyId ? null : c.company ?? null, city: c.city ?? null,
        isPrimary: !!c.primary && !existing.some((e) => e.isPrimary), ownerId: uid(c.owner), createdAt: ago(45),
      },
    });
    contactIds[c.key] = row.id;
    contactParty[c.key] = partyId;
  }

  /* ── deals across every stage ── */
  const quotation = async (n: number, partyId: number) => {
    const q = await prisma.quotation.findUnique({ where: { number: `QTN-${ctx.YY}-${String(n).padStart(5, "0")}` }, select: { id: true, partyId: true, total: true } });
    return q && q.partyId === partyId ? { id: q.id, total: Number(q.total) } : null;
  };
  const dealIds: Record<string, number> = {};
  const dealParty: Record<string, number> = {};
  // Continue after any deal another module seed already numbered this year.
  let dealSeq = await prisma.deal.count({ where: { number: { startsWith: `DEAL-${ctx.YY}-` } } });
  for (const d of DEALS) {
    const partyId = party(d.party);
    if (!partyId) continue;
    const q = d.quotation ? await quotation(d.quotation, partyId) : null;
    const closed = d.stage === "WON" || d.stage === "LOST" || d.stage === "LOST_TO_COMPETITION";
    const probability = d.stage === "WON" ? 100 : closed ? 0 : d.probability ?? STAGE_PROBABILITY[d.stage] ?? 10;
    dealSeq += 1;
    const row = await prisma.deal.create({
      data: {
        number: `DEAL-${ctx.YY}-${String(dealSeq).padStart(5, "0")}`, name: d.name, partyId,
        leadId: d.lead ? leadIds[d.lead] ?? null : null, contactId: d.contact ? contactIds[d.contact] ?? null : null,
        stage: d.stage, dealType: d.type, value: q ? q.total : d.value, probability,
        expectedCloseDate: d.expected !== undefined ? day(d.expected) : d.closed !== undefined ? day(-d.closed) : null,
        ownerId: uid(d.owner), source: d.source ?? null, quotationId: q?.id ?? null,
        competitor: d.competitor ?? null, lostReason: d.lostReason ?? null, closedAt: d.closed !== undefined ? ago(d.closed, 2) : null,
        notes: d.notes ?? null, createdById: uid(d.owner), createdAt: ago(d.created, 5),
      },
    });
    dealIds[d.key] = row.id;
    dealParty[d.key] = partyId;
  }
  await setSequence(ctx, "DEAL", dealSeq);

  /* ── tasks: overdue, today, upcoming, waiting, deferred, completed ── */
  for (const t of TASKS) {
    const created = Math.max(2, t.due !== null && t.due < 0 ? 2 - t.due : 2);
    await prisma.crmTask.create({
      data: {
        type: taskTypeOf(t.subject),
        subject: t.subject, description: t.description ?? null, startDate: t.start !== undefined ? day(t.start) : null,
        dueDate: t.due === null ? null : day(t.due), priority: t.priority, status: t.status, assignedToId: uid(t.assignee),
        leadId: t.lead ? leadIds[t.lead] ?? null : null, dealId: t.deal ? dealIds[t.deal] ?? null : null,
        contactId: t.contact ? contactIds[t.contact] ?? null : null,
        partyId: t.deal ? dealParty[t.deal] ?? null : t.contact ? contactParty[t.contact] ?? null : null,
        completedAt: t.completed !== undefined ? ago(t.completed, 1) : null, createdById: uid(t.by ?? t.assignee),
        createdAt: ago(created), updatedAt: t.completed !== undefined ? ago(t.completed, 1) : ago(created),
      },
    });
  }

  /* ── activity history ── */
  for (const a of ACTIVITIES) {
    const leadId = a.lead ? leadIds[a.lead] ?? null : null;
    const dealId = a.deal ? dealIds[a.deal] ?? null : null;
    const contactId = a.contact ? contactIds[a.contact] ?? null : null;
    if ((a.lead && !leadId) || (a.deal && !dealId) || (a.contact && !contactId)) continue;
    const partyId = a.deal ? dealParty[a.deal] ?? null : a.contact ? contactParty[a.contact] ?? null : null;
    await prisma.crmActivity.create({
      data: {
        type: a.type, subject: a.subject, notes: a.notes ?? null, outcome: a.outcome ?? null, at: ago(a.at[0], a.at[1]),
        leadId, dealId, contactId, partyId, userId: uid(a.by),
      },
    });
  }
}
