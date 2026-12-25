import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

/**
 * Demo data stays fictional: no real bank, bank code (IFSC, UTR or cheque prefix), UPI handle,
 * logistics brand, steel / fastener make, OEM or e-mail provider in what builds or shows the demo:
 * the seed (prisma/), the browser flows (e2e/), the app's own placeholders and format examples
 * (src/, public/) and the test fixtures (tests/, this file excepted: it lists the real names it bans).
 * Fictional banks in use: the seed's Deccan, Western Ghats, Pune Industrial, Chakan, Bhima Valley and
 * Mula-Mutha Demo Banks (IFSC DEMO, DMWG, DMPI, DMCC, DMBV, DMMM, UPI @demobank) and, in placeholders,
 * e2e and fixtures, Sinhagad (SNHG), Visapur (VSPR), Torna (TRNA), Korigad (KRGD), Lohagad (LOHG) and
 * Rajmachi (RJMC) Bank; Vaitarna Road Lines as the transporter; Tansa Steel and Sunrise as makes.
 * Machining words stay allowed (3-axis, axis alarm, servo, shell).
 *
 * Set DEMO_NAMES_ROOT to scan another copy of the app (read only), e.g. to show the scan fails on
 * a tree that still has real names.
 */
const ROOT = path.resolve(process.env.DEMO_NAMES_ROOT || path.join(__dirname, ".."));
const DIRS = ["prisma", "e2e", "src", "public", "tests"];
const TEXT = /\.(?:[cm]?[jt]sx?|json|prisma|sql|md|txt|html|css|webmanifest)$/;
const SELF = path.join("tests", "demo-names.test.ts");

const DENY: { what: string; re: RegExp }[] = [
  {
    what: "real bank",
    re: /\b(?:HDFC|ICICI|Kotak|Axis Bank|State Bank|SBI|Bank of (?:Maharashtra|Baroda|India)|Punjab National|Canara|Union Bank|IndusInd|Yes Bank|IDFC|IDBI|Federal Bank|RBL Bank|Bandhan Bank|Indian Overseas|Central Bank of India|UCO Bank|Standard Chartered|HSBC|Citibank|Saraswat Bank|Cosmos Bank|Janata Sahakari|Karur Vysya)\b/gi,
  },
  // Real IFSC prefixes, also as the bank code at the start of a UTR or payment reference.
  { what: "real bank code", re: /\b(?:HDFC|ICIC|SBIN|UTIB|KKBK|MAHB|BARB|PUNB|CNRB|UBIN|INDB|YESB|IDFB|IBKL|FDRL|RATN|BKID|IOBA|CBIN|UCBA|SCBL|CITI|HSBC|SRCB|COSB|KVBL)[A-Z]?[0-9$]/g },
  // The same prefixes in a whole IFSC (4 letters, 0, 6 more) in any case: the lookup takes "hdfc0000476" too.
  { what: "real bank code", re: /\b(?:HDFC|ICIC|SBIN|UTIB|KKBK|MAHB|BARB|PUNB|CNRB|UBIN|INDB|YESB|IDFB|IBKL|FDRL|RATN|BKID|IOBA|CBIN|UCBA|SCBL|CITI|HSBC|SRCB|COSB|KVBL)0[A-Z0-9]{6}\b/gi },
  // "Axis" / "AXIS" the bank; not machining: 3-axis / 5-Axis, "axis alarm", "AXIS servo", AXIS_TEXT.
  { what: "real bank code", re: /(?<![0-9]-)\b(?:AXIS|Axis)\b(?! (?:[Aa]larm|[Ss]ervo|[Dd]rive|[Mm]otor|[Ll]imit|[Tt]ravel|[Hh]oming))/g },
  {
    what: "real UPI handle",
    re: /@(?:hdfcbank|okhdfcbank|wahdfcbank|icici|okicici|waicici|okaxis|axisbank|axisb|axl|oksbi|sbi|sbipay|ybl|ibl|apl|upi|paytm|kotak|kmbl|pnb|yesbank|idfcbank|mahb|cnrb|boi|unionbank|barodampay|aubank|federal|rbl|indus)\b/gi,
  },
  {
    what: "real logistics brand",
    re: /\b(?:VRL|Blue ?Dart|DTDC|Delhivery|Gati|Safexpress|TCI Express|Rivigo|Ecom Express|Xpressbees|Shadowfax|Mahindra Logistics|FedEx|DHL|Aramex|V-Trans|Patel Roadways|Shree Maruti Courier)\b/gi,
  },
  // Case-sensitive: "sail", "reliance" and "tata" are words too.
  { what: "real steel or fastener make", re: /\b(?:SAIL|Jindal|Outokumpu|Unbrako|Tata|JSW|Shah Alloys|Kamdhenu|Essar|Hindalco|Sunflag)\b/g },
  {
    what: "real company or OEM",
    re: /\b(?:Kirloskar|Bharat Forge|Engimach|Goa Shipyard|Mangalore Refinery|Reliance|Mahindra|Godrej|Larsen|L&T|Thermax|Cummins|Bosch|Siemens|SKF|Timken|Mitutoyo|Fanuc|Mazak|Sandvik|Kennametal|ESAB|Castrol|BHEL|ONGC)\b/g,
  },
  { what: "real e-mail provider", re: /\b(?:gmail|yahoo|ymail|hotmail|rediffmail)\b|\boutlook\.com\b/gi },
  // A real registered domain is no placeholder either: use example.com (RFC 2606), as PartyForm and the login page do.
  { what: "real domain", re: /\bcompany\.com\b/gi },
];

/** Every deny-list match in `text`, as "line: what "match"". */
function realNames(text: string): string[] {
  const out: string[] = [];
  text.split(/\r?\n/).forEach((line, i) => {
    for (const { what, re } of DENY) {
      for (const m of line.matchAll(re)) out.push(`${i + 1}: ${what} "${m[0]}"`);
    }
  });
  return out;
}

function textFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name !== "node_modules" && e.name !== ".next") walk(p);
      } else if (TEXT.test(e.name) && p !== path.join(root, SELF)) {
        out.push(p);
      }
    }
  };
  for (const d of DIRS) if (fs.existsSync(path.join(root, d))) walk(path.join(root, d));
  return out;
}

describe("demo data uses no real bank, logistics, make, OEM or e-mail provider names", () => {
  it("the deny-list catches real names and leaves the fictional ones and code words alone", () => {
    for (const real of [
      'bankName: "HDFC Bank", bankIfsc: "HDFC0000476"', 'bankName: "Kotak Mahindra Bank", bankIfsc: "KKBK0001771"',
      'bankIfsc: "ICIC0001872"', 'bankIfsc: "UTIB0000394"', 'bankIfsc: "MAHB0001542"', '"State Bank of India"', '"Bank of Maharashtra"',
      '["1200", "Bank — HDFC A/C 5021"]', '"NEFT SBIN226113000417"', '"RTGS UTIBR52026120400212"', '"RTGS KKBKR52026121600077"',
      '"NEFT HDFCN26121200871"', "`HDFCR${U}88231`", '"Debited by HDFC bank"', '"UTR AXIS 2611 0478"', 'upiId: "mahavirmetals@hdfcbank"',
      'upiId: "x@okaxis"', 'lrNo: "VRL-558812"', 'placeholder="e.g. VRL Logistics"', '"Blue Dart"', 'make: "SAIL"', 'make: "Jindal Stainless"',
      'make: "Outokumpu"', 'make: "Unbrako-equivalent"', '"e.g. 004512, HDFC Bank"', "(e.g. HDFC0001234)",
      // round 3 port: the names the owner listed, the review's gaps and fixture spellings
      'bankName: "Axis"', "x@apl", "a@upi", "x@ybl", "x@paytm", "x@oksbi", "x@okicici", "x@okhdfcbank", 'upiId: "indrayani@mahb"',
      '"Yes Bank"', '"Bank - HDFC"', 'const hdfc = 1', '"Kirloskar Ferrous"', '"Bharat Forge"', '"Shah Alloys"', '"Kamdhenu TMT"',
      '"Engimach expo"', '"Goa Shipyard"', '"Mangalore Refinery"', '"Tata Steel"', '"Reliance Industries"', '"Mahindra Rise"',
      '"Godrej & Boyce"', '"Larsen & Toubro"', '"L&T"', "buyer@gmail.com", "sales@yahoo.co.in", "a@outlook.com",
      '"http://localhost/api/lookup/ifsc/hdfc0000476"', 'bankIfsc: "icic0001872"', 'bankIfsc: "Utib0000394"',
      'placeholder="you@company.com"', 'placeholder: "name@company.com"',
    ]) {
      assert.notDeepEqual(realNames(real), [], real);
    }
    for (const fictional of [
      'bankName: "Sinhagad Bank", bankIfsc: "SNHG0000476"', 'bankName: "Torna Bank", bankIfsc: "TRNA0001771"', '"NEFT KRGD226113000417"',
      '"RTGS VSPRR52026120400212"', '"UTR VSPR 2611 0478"', "`SNHGR${U}88231`", 'upiId: "mahavirmetals@sinhagad"', 'lrNo: "LR-558812"',
      'transporterName: "Vaitarna Road Lines"', 'make: "Tansa Steel"', 'make: "Sunrise house brand"', "admin@shreeforge.example.com",
      "const AXIS_TEXT = \"#64748b\";", "TCS on sales", "Tally export", "Ratnagiri", "CITIES", "navigation", "taxis",
      // round 3: its own demo banks, and machining or plain words next to the banned names
      'bankName: "Deccan Demo Bank", bankIfsc: "DEMO0000394"', 'bankIfsc: "DMWG0001771"', '"NEFT DEMON26121200871"', "mahavirmetals@demobank",
      '"RTGS DEMOR52026120400212"', '"NEFT DMCC226113000417"', "3-axis VMC", "5-Axis machining centre", "Servo / drive alarm",
      "Reset the drive and cleared the axis alarm", "AXIS alarm on the VMC", "re-referenced the axes", "app shell", "reliance on manual entry",
      "sailing", "/usr/sbin", "Mobile", "Deepak Rane", '"http://localhost/api/lookup/ifsc/snhg0000476"', "citi0zen",
      'placeholder="you@example.com"', "www.example.com", "Company name", "mycompany.example.com",
    ]) {
      assert.deepEqual(realNames(fictional), [], fictional);
    }
  });

  it(`finds none in ${path.relative(path.join(__dirname, ".."), ROOT) || "this app"} (prisma/, e2e/, src/, public/, tests/)`, () => {
    const files = textFiles(ROOT);
    // The scan really ran over the app (guards against a wrong root silently passing).
    assert.ok(files.length >= 500, `text files scanned: ${files.length}`);
    for (const rel of ["prisma/seed.ts", "prisma/seeds/masters.ts", "prisma/seeds/advances.ts", "e2e/flow.mjs", "src/components/party/PartyForm.tsx", "tests/masters-party-item.test.ts"]) {
      assert.ok(files.includes(path.join(ROOT, ...rel.split("/"))), `${rel} is scanned`);
    }
    assert.ok(!files.includes(path.join(ROOT, SELF)), "the deny-list itself is not scanned");
    const hits = files.flatMap((f) => {
      const rel = path.relative(ROOT, f).split(path.sep).join("/");
      return realNames(fs.readFileSync(f, "utf8")).map((h) => `${rel}:${h}`);
    });
    assert.deepEqual(hits, [], "replace these with fictional names (see the list at the top of this test)");
  });
});
