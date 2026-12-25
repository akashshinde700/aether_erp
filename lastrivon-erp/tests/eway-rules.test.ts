import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_THRESHOLDS, NIC_JSON_VERSION, buildNicBill, buildNicJson, cancelBlocker, cancelDeadline, ewbDisplayStatus,
  ewbRequirement, ewbThresholds, extendedValidUntil, extensionBlocker, extensionWindow, istDateTimeInput, jsonFileName,
  mainHsnOf, maxValidUntil, nicDate, normalizeEwbNo, normalizeVehicleNo, parseDay, parseIstDateTime, pinMatchesState,
  toUqc, totalsFromItems, validUntilFrom, validateEwb, validityDays, vehicleNoError,
  type EwbDocLike,
} from "../src/lib/ewayBill";

const IST = (s: string) => new Date(`${s}+05:30`);
const HOUR = 3_600_000;
const MIN = 60_000;

/** A clean outward tax-invoice bill (intra-state, Maharashtra). */
function doc(over: Partial<EwbDocLike> = {}): EwbDocLike {
  return {
    docType: "INV", docNo: "INV-26-00005", docDate: new Date("2026-12-02T00:00:00.000Z"),
    supplyType: "OUTWARD", subSupplyType: "SUPPLY", subSupplyDesc: null, transactionType: "REGULAR",
    fromGstin: "27AAPFU0939F1ZV", fromName: "ShreeForge Industries", fromAddress1: "Plot 42, MIDC Bhosari", fromAddress2: "",
    fromPlace: "Pune", fromPincode: "411026", fromStateCode: 27, actFromStateCode: null,
    toGstin: "27AAACR5055K1Z7", toName: "Deccan Thermal Systems", toAddress1: "MIDC Area", toAddress2: "",
    toPlace: "Chakan", toPincode: "410501", toStateCode: 27, actToStateCode: null,
    taxableValue: 58000, cgst: 5220, sgst: 5220, igst: 0, cess: 0, otherValue: 0, totalValue: 68440,
    transMode: "ROAD", vehicleNo: "MH12AB1234", vehicleType: "REGULAR", transporterId: "", transporterName: "Om Roadways",
    transDocNo: "", transDocDate: null, distanceKm: 32,
    items: [
      { productName: "Flange DN50 SS304", description: "Weld neck flange", hsnCode: "7307", qty: 40, uom: "PCS", taxableValue: 58000, cgstRate: 9, sgstRate: 9, igstRate: 0, cessRate: 0 },
    ],
    ...over,
  };
}
const now = IST("2026-12-24T12:00:00");
const fields = (issues: { field: string }[]) => issues.map((i) => i.field);

describe("validity (Rule 138(10))", () => {
  it("counts one day per 200 km or part for regular cargo, 20 km for ODC", () => {
    assert.equal(validityDays(1), 1);
    assert.equal(validityDays(200), 1);
    assert.equal(validityDays(201), 2);
    assert.equal(validityDays(400), 2);
    assert.equal(validityDays(401), 3);
    assert.equal(validityDays(0), 1, "at least one day");
    assert.equal(validityDays(20, 20), 1);
    assert.equal(validityDays(21, 20), 2);
    assert.equal(validityDays(45, 20), 3);
  });

  it("ends each day at midnight IST of the following day", () => {
    const end = (day: string) => IST(`${day}T23:59:59.999`).toISOString();
    assert.equal(validUntilFrom(IST("2026-12-24T14:00:00"), 150).toISOString(), end("2026-12-25"));
    assert.equal(validUntilFrom(IST("2026-12-24T23:50:00"), 150).toISOString(), end("2026-12-25"), "late evening still gets the whole next day");
    assert.equal(validUntilFrom(IST("2026-12-25T00:10:00"), 150).toISOString(), end("2026-12-26"), "just after midnight counts from the new day");
    // 19:00 UTC on the 24th is 00:30 IST on the 25th: the IST day decides
    assert.equal(validUntilFrom(new Date("2026-12-24T19:00:00.000Z"), 150).toISOString(), end("2026-12-26"));
    assert.equal(validUntilFrom(IST("2026-12-24T09:00:00"), 450).toISOString(), end("2026-12-27"), "450 km = 3 days");
    assert.equal(validUntilFrom(IST("2026-12-31T10:00:00"), 250).toISOString(), end("2027-01-02"), "crosses the year");
  });

  it("uses 20 km per day for over dimensional cargo and ship legs", () => {
    const end = (day: string) => IST(`${day}T23:59:59.999`).toISOString();
    assert.equal(validUntilFrom(IST("2026-12-24T10:00:00"), 45, { vehicleType: "ODC" }).toISOString(), end("2026-12-27"));
    assert.equal(validUntilFrom(IST("2026-12-24T10:00:00"), 30, { transMode: "SHIP" }).toISOString(), end("2026-12-26"));
    assert.equal(validUntilFrom(IST("2026-12-24T10:00:00"), 45, { vehicleType: "REGULAR" }).toISOString(), end("2026-12-25"));
  });
});

describe("when an e-way bill is needed (Rule 138(1))", () => {
  it("needs one only when the value exceeds the threshold", () => {
    const at = (value: number) => ewbRequirement({ value, fromStateCode: 27, toStateCode: 27 });
    assert.equal(at(50_000).required, false, "exactly ₹50,000 does not exceed the limit");
    assert.match(at(50_000).message, /Not required/);
    assert.equal(at(50_000.01).required, true);
    assert.equal(at(50_000.01).basis, "VALUE");
    assert.equal(at(68_440).threshold, 50_000);
  });

  it("reads thresholds from the environment, with a separate intra-state limit", () => {
    assert.deepEqual(ewbThresholds({}), DEFAULT_THRESHOLDS);
    assert.deepEqual(ewbThresholds({ EWAY_BILL_THRESHOLD: "", EWAY_BILL_INTRA_STATE_THRESHOLD: "abc" }), DEFAULT_THRESHOLDS);
    const t = ewbThresholds({ EWAY_BILL_THRESHOLD: "50000", EWAY_BILL_INTRA_STATE_THRESHOLD: "100000" });
    assert.deepEqual(t, { interState: 50_000, intraState: 100_000 });
    assert.equal(ewbRequirement({ value: 75_000, fromStateCode: 27, toStateCode: 27 }, t).required, false, "within Maharashtra under ₹1 lakh");
    assert.equal(ewbRequirement({ value: 75_000, fromStateCode: 27, toStateCode: 24 }, t).required, true, "to Gujarat over ₹50,000");
    assert.equal(ewbRequirement({ value: 75_000, fromStateCode: 27, toStateCode: 27, actToStateCode: 24 }, t).required, true, "ship-to state decides the movement");
    assert.deepEqual(ewbThresholds({ EWAY_BILL_THRESHOLD: "0" }), { interState: 0, intraState: 0 });
  });

  it("needs one for goods sent to a job worker in another state irrespective of value", () => {
    const inter = ewbRequirement({ value: 8_000, fromStateCode: 27, toStateCode: 24, subSupplyType: "JOB_WORK" });
    assert.equal(inter.required, true);
    assert.equal(inter.basis, "JOB_WORK");
    assert.match(inter.message, /irrespective of value/);
    assert.equal(ewbRequirement({ value: 8_000, fromStateCode: 27, toStateCode: 27, subSupplyType: "JOB_WORK" }).required, false, "within the state the value rule applies");
    assert.equal(ewbRequirement({ value: 8_000, fromStateCode: 27, toStateCode: 24, subSupplyType: "OTHERS" }).required, false);
  });
});

describe("cancel and extension windows", () => {
  const gen = IST("2026-12-20T10:00:00");

  it("allows cancelling only within 24 hours of generation", () => {
    assert.equal(cancelDeadline(gen).toISOString(), IST("2026-12-21T10:00:00").toISOString());
    assert.equal(cancelBlocker(gen, new Date(gen.getTime() + 23 * HOUR + 59 * MIN)), null);
    assert.equal(cancelBlocker(gen, new Date(gen.getTime() + 24 * HOUR)), null, "the 24th hour is still inside");
    assert.match(cancelBlocker(gen, new Date(gen.getTime() + 24 * HOUR + MIN)) ?? "", /within 24 hours/);
    assert.match(cancelBlocker(gen, new Date(gen.getTime() - MIN)) ?? "", /before/);
    assert.ok(cancelBlocker(null, now));
  });

  it("allows extending from 8 hours before until 8 hours after expiry", () => {
    const v = IST("2026-12-21T23:59:59.999");
    const w = extensionWindow(v);
    assert.equal(w.opensAt.getTime(), v.getTime() - 8 * HOUR);
    assert.equal(w.closesAt.getTime(), v.getTime() + 8 * HOUR);
    assert.equal(extensionBlocker(v, new Date(v.getTime() - 8 * HOUR)), null);
    assert.equal(extensionBlocker(v, new Date(v.getTime() + 8 * HOUR)), null);
    assert.equal(extensionBlocker(v, new Date(v.getTime() + 2 * HOUR)), null);
    assert.match(extensionBlocker(v, new Date(v.getTime() - 8 * HOUR - MIN)) ?? "", /8 hours before/);
    assert.match(extensionBlocker(v, new Date(v.getTime() + 8 * HOUR + MIN)) ?? "", /window closed/);
    assert.match(extensionBlocker(null, now) ?? "", /Part-B/);
  });

  it("computes the new validity from the extension time and the remaining distance, capped at 360 days", () => {
    const at = IST("2026-12-22T02:00:00"); // two hours after expiry
    assert.equal(extendedValidUntil(at, 250, {}).toISOString(), IST("2026-12-24T23:59:59.999").toISOString());
    assert.equal(extendedValidUntil(at, 150, {}).toISOString(), IST("2026-12-23T23:59:59.999").toISOString());
    assert.equal(extendedValidUntil(at, 30, { vehicleType: "ODC" }).toISOString(), IST("2026-12-24T23:59:59.999").toISOString());
    const longAgo = IST("2026-01-01T10:00:00");
    const cap = maxValidUntil(longAgo);
    assert.equal(cap.toISOString(), IST("2026-12-27T23:59:59.999").toISOString());
    assert.equal(extendedValidUntil(IST("2026-12-26T20:00:00"), 3000, {}, longAgo).toISOString(), cap.toISOString());
  });

  it("derives EXPIRED and Part-B pending", () => {
    assert.equal(ewbDisplayStatus({ status: "GENERATED", validUntil: new Date(now.getTime() - MIN) }, now), "EXPIRED");
    assert.equal(ewbDisplayStatus({ status: "GENERATED", validUntil: new Date(now.getTime() + MIN) }, now), "ACTIVE");
    assert.equal(ewbDisplayStatus({ status: "GENERATED", validUntil: null }, now), "PART_B_PENDING");
    assert.equal(ewbDisplayStatus({ status: "CANCELLED", validUntil: new Date(now.getTime() + HOUR) }, now), "CANCELLED");
    assert.equal(ewbDisplayStatus({ status: "DRAFT" }, now), "DRAFT");
  });
});

describe("formats", () => {
  it("accepts the vehicle number formats the portal takes", () => {
    for (const v of ["MH12AB1234", "mh 12 ab 1234", "MH-12-AB-1234", "MH121234", "DL1CAB1234", "MH12A1234", "ABC1234", "22BH1234AA", "TRMH12345678", "DF12345"]) {
      assert.equal(vehicleNoError(v), null, v);
    }
    for (const v of ["", "MH12AB123", "12AB1234", "MH12ABCD1234", "M12AB1234", "MH12AB12345"]) {
      assert.ok(vehicleNoError(v), `${v} should be rejected`);
    }
    assert.equal(normalizeVehicleNo(" mh 12-ab.1234 "), "MH12AB1234");
  });

  it("parses IST date-times and stores dates at UTC midnight of the IST day", () => {
    assert.equal(parseIstDateTime("2026-12-24T14:30")?.toISOString(), "2026-12-24T09:00:00.000Z");
    assert.equal(parseIstDateTime("2026-12-24 14:30:15")?.toISOString(), "2026-12-24T09:00:15.000Z");
    assert.equal(parseIstDateTime("2026-12-24T09:00:00.000Z")?.toISOString(), "2026-12-24T09:00:00.000Z");
    assert.equal(parseIstDateTime("2026-02-30T10:00"), null);
    assert.equal(parseIstDateTime("24/12/2026 10:00"), null);
    assert.equal(parseIstDateTime(""), null);
    assert.equal(istDateTimeInput(new Date("2026-12-24T19:00:00.000Z")), "2026-12-25T00:30");
    assert.equal(parseDay("2026-12-24")?.toISOString(), "2026-12-24T00:00:00.000Z");
    assert.equal(parseDay("2026-13-01"), null);
    assert.equal(parseDay(new Date("2026-12-24T19:00:00.000Z"))?.toISOString(), "2026-12-25T00:00:00.000Z");
    assert.equal(nicDate(new Date("2026-12-02T00:00:00.000Z")), "02/12/2026");
    assert.equal(nicDate(new Date("2026-12-24T19:00:00.000Z")), "25/12/2026", "dd/mm/yyyy in IST");
    assert.equal(normalizeEwbNo("3310 0987-6543"), "331009876543");
  });

  it("maps units, PIN zones and file names", () => {
    assert.deepEqual(toUqc("kg"), { code: "KGS", known: true });
    assert.deepEqual(toUqc("PCS"), { code: "PCS", known: true });
    assert.deepEqual(toUqc("Nos."), { code: "NOS", known: true });
    assert.deepEqual(toUqc("metre"), { code: "MTR", known: true });
    assert.deepEqual(toUqc("xyz"), { code: "OTH", known: false });
    assert.equal(pinMatchesState("411026", 27), true);
    assert.equal(pinMatchesState("411026", 24), false);
    assert.equal(pinMatchesState("360002", 24), true);
    assert.equal(jsonFileName("ewaybill-EWB-26-00001"), "ewaybill-EWB-26-00001.json");
    assert.equal(jsonFileName('../x"; rm -rf'), "x_rm_-rf.json");
  });
});

describe("validation", () => {
  it("passes a complete bill", () => {
    const c = validateEwb(doc(), { now, ownGstin: "27AAPFU0939F1ZV" });
    assert.deepEqual(c.errors, []);
    assert.equal(c.partB, true);
    assert.equal(c.requirement.required, true);
  });

  it("flags document, party and item problems", () => {
    const c = validateEwb(doc({
      docType: "CHL", toPincode: "41102", toGstin: "24AAACR5055K1Z7",
      items: [{ productName: "", hsnCode: "73", qty: 1, uom: "PCS", taxableValue: 58000, cgstRate: 9, sgstRate: 9, igstRate: 0, cessRate: 0 }],
    }), { now });
    const f = fields(c.errors);
    assert.ok(f.includes("docType"), "a challan is not a document for a supply");
    assert.ok(f.includes("toPincode"));
    assert.ok(f.includes("toStateCode"), "GSTIN state 24 vs state code 27");
    assert.ok(f.includes("items.0.productName"));
    assert.ok(f.includes("items.0.hsnCode"));
  });

  it("requires a reason text for Others, goods (not only services), a past document date", () => {
    const others = validateEwb(doc({ docType: "CHL", subSupplyType: "OTHERS", subSupplyDesc: "" }), { now });
    assert.ok(fields(others.errors).includes("subSupplyDesc"));
    const services = validateEwb(doc({ items: [{ ...doc().items[0], hsnCode: "998898" }] }), { now });
    assert.ok(services.errors.some((e) => /only services/.test(e.message)));
    const future = validateEwb(doc({ docDate: new Date("2026-12-26T00:00:00.000Z") }), { now });
    assert.ok(fields(future.errors).includes("docDate"));
    const wrongSupply = validateEwb(doc({ subSupplyType: "SALES_RETURN" }), { now });
    assert.ok(fields(wrongSupply.errors).includes("subSupplyType"), "sales return is an inward reason");
    const notOurs = validateEwb(doc(), { now, ownGstin: "27AAAAA0000A1Z5" });
    assert.ok(fields(notOurs.errors).includes("fromGstin"));
  });

  it("checks distance and Part-B", () => {
    assert.ok(fields(validateEwb(doc({ distanceKm: null }), { now }).errors).includes("distanceKm"));
    assert.ok(fields(validateEwb(doc({ distanceKm: 4001 }), { now }).errors).includes("distanceKm"));
    const samePin = validateEwb(doc({ toPincode: "411026", distanceKm: 120 }), { now });
    assert.ok(samePin.errors.some((e) => /at most 100 km/.test(e.message)));
    assert.ok(fields(validateEwb(doc({ vehicleNo: "MH12AB12" }), { now }).errors).includes("vehicleNo"));
    const noPartB = validateEwb(doc({ transMode: null, vehicleNo: "" }), { now });
    assert.ok(fields(noPartB.errors).includes("transporterId"), "without Part-B a transporter must be named");
    const withTransporter = validateEwb(doc({ transMode: null, vehicleNo: "", transporterId: "27AAACR5055K1Z7" }), { now });
    assert.deepEqual(withTransporter.errors, []);
    assert.equal(withTransporter.partB, false);
    assert.ok(fields(withTransporter.warnings).includes("transMode"));
    const rail = validateEwb(doc({ transMode: "RAIL", vehicleNo: "" }), { now });
    assert.ok(fields(rail.errors).includes("transDocNo"));
    assert.ok(fields(rail.errors).includes("transDocDate"));
    assert.ok(fields(validateEwb(doc({ transporterId: "ABC" }), { now }).errors).includes("transporterId"));
  });

  it("checks values and tax nature", () => {
    const off = validateEwb(doc({ taxableValue: 50000 }), { now });
    assert.ok(fields(off.errors).includes("taxableValue"));
    assert.ok(fields(off.errors).includes("totalValue"));
    const inter = validateEwb(doc({ toGstin: "24AAACR5055K1Z7", toStateCode: 24, toPincode: "380001" }), { now });
    assert.deepEqual(inter.errors, []);
    assert.ok(inter.warnings.some((w) => /IGST/.test(w.message)), "inter-state supply with CGST + SGST");
    const both = validateEwb(doc({ items: [{ ...doc().items[0], igstRate: 18 }] }), { now });
    assert.ok(fields(both.errors).includes("items.0.igstRate"));
  });
});

describe("NIC bulk-generation JSON", () => {
  it("maps a tax-invoice bill to the portal fields and codes", () => {
    const bill = buildNicBill(doc({ vehicleNo: "mh 12 ab 1234", items: [
      { productName: "Flange DN50 SS304", description: "Weld neck flange", hsnCode: "7307", qty: 40, uom: "PCS", taxableValue: 50000, cgstRate: 9, sgstRate: 9, igstRate: 0, cessRate: 0 },
      { productName: "Stud bolt kit", description: "", hsnCode: "7318", qty: 8.5, uom: "kg", taxableValue: 8000, cgstRate: 9, sgstRate: 9, igstRate: 0, cessRate: 0 },
    ] }));
    assert.equal(bill.userGstin, "27AAPFU0939F1ZV");
    assert.equal(bill.supplyType, "O");
    assert.equal(bill.subSupplyType, 1);
    assert.equal(bill.subSupplyDesc, "");
    assert.equal(bill.docType, "INV");
    assert.equal(bill.docNo, "INV-26-00005");
    assert.equal(bill.docDate, "02/12/2026");
    assert.equal(bill.transType, 1);
    assert.equal(bill.fromPincode, 411026);
    assert.equal(bill.fromStateCode, 27);
    assert.equal(bill.actualFromStateCode, 27);
    assert.equal(bill.toGstin, "27AAACR5055K1Z7");
    assert.equal(bill.toTrdName, "Deccan Thermal Systems");
    assert.equal(bill.toPincode, 410501);
    assert.equal(bill.actualToStateCode, 27);
    assert.equal(bill.totalValue, 58000, "assessable value");
    assert.equal(bill.cgstValue, 5220);
    assert.equal(bill.sgstValue, 5220);
    assert.equal(bill.igstValue, 0);
    assert.equal(bill.totInvValue, 68440);
    assert.equal(bill.transMode, 1);
    assert.equal(bill.transDistance, 32);
    assert.equal(bill.vehicleNo, "MH12AB1234");
    assert.equal(bill.vehicleType, "R");
    assert.equal(bill.mainHsnCode, 7307, "HSN with the largest value");
    assert.equal(bill.itemList.length, 2);
    assert.deepEqual(bill.itemList[1], {
      itemNo: 2, productName: "Stud bolt kit", productDesc: "Stud bolt kit", hsnCode: 7318, quantity: 8.5, qtyUnit: "KGS",
      taxableAmount: 8000, sgstRate: 9, cgstRate: 9, igstRate: 0, cessRate: 0, cessNonAdvol: 0,
    });
    const json = buildNicJson([doc(), doc({ docNo: "INV-26-00006" })]);
    assert.equal(json.version, NIC_JSON_VERSION);
    assert.equal(json.billLists.length, 2);
  });

  it("writes URP, Others text, ship-to states, ODC and blank Part-B", () => {
    const bill = buildNicBill(doc({
      docType: "CHL", subSupplyType: "OTHERS", subSupplyDesc: "Sent for repair work today", transactionType: "BILL_TO_SHIP_TO",
      toGstin: "", toName: "Walk-in “Café” Buyer", actToStateCode: 24, vehicleType: "ODC",
      transMode: null, vehicleNo: "", transporterId: "27aaacr5055k1z7",
    }));
    assert.equal(bill.toGstin, "URP");
    assert.equal(bill.subSupplyType, 8);
    assert.equal(bill.subSupplyDesc, "Sent for repair work", "cut to 20 characters");
    assert.equal(bill.transType, 2);
    assert.equal(bill.toStateCode, 27);
    assert.equal(bill.actualToStateCode, 24);
    assert.equal(bill.toTrdName, "Walk-in 'Cafe' Buyer", "ASCII only");
    assert.equal(bill.transMode, "");
    assert.equal(bill.vehicleNo, "");
    assert.equal(bill.vehicleType, "O");
    assert.equal(bill.transporterId, "27AAACR5055K1Z7");
    const inward = buildNicBill(doc({ supplyType: "INWARD", subSupplyType: "JOB_WORK_RETURNS", docType: "CHL", fromGstin: "24AAACR5055K1Z7", toGstin: "27AAPFU0939F1ZV" }));
    assert.equal(inward.supplyType, "I");
    assert.equal(inward.subSupplyType, 6);
    assert.equal(inward.userGstin, "27AAPFU0939F1ZV", "inward bills are filed by the recipient");
    const rail = buildNicBill(doc({ transMode: "RAIL", vehicleNo: "", transDocNo: "RR-55/12", transDocDate: new Date("2026-12-03T00:00:00.000Z") }));
    assert.equal(rail.transMode, 2);
    assert.equal(rail.transDocNo, "RR-55/12");
    assert.equal(rail.transDocDate, "03/12/2026");
  });

  it("totals items with tax rounded per line", () => {
    const t = totalsFromItems([
      { taxableValue: 333.33, cgstRate: 9, sgstRate: 9, igstRate: 0, cessRate: 0 },
      { taxableValue: 100, cgstRate: 2.5, sgstRate: 2.5, igstRate: 0, cessRate: 0 },
    ], -0.4);
    assert.deepEqual(t, { taxableValue: 433.33, cgst: 32.5, sgst: 32.5, igst: 0, cess: 0, otherValue: -0.4, totalValue: 497.93 });
    assert.equal(mainHsnOf([{ hsnCode: "998898", taxableValue: 900 }, { hsnCode: "7307", taxableValue: 100 }]), "7307", "services never become the main HSN");
  });
});
