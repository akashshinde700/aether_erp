/**
 * Idempotent upgrade seed for the round-2 feature set:
 * machines, processes, demo notifications, customer material ledger,
 * vendor bills (kept as DRAFT — post them through the UI/API to exercise GL).
 * Safe to run repeatedly on the existing ShreeForge database.
 */
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient({
  datasources: { db: { url: process.env.DATABASE_URL ?? "file:/home/z/my-project/db/custom.db" } },
});

async function main() {
  // ── machines ──
  const machining = await prisma.department.findFirst({ where: { name: { contains: "Machining" } } });
  const fabrication = await prisma.department.findFirst({ where: { name: { contains: "Fabrication" } } });
  const machines: [string, string, number | null, string][] = [
    ["MC-01", "CNC Vertical Mill VMC-850", machining?.id ?? null, "3-axis, 850mm travel"],
    ["MC-02", "CNC Turning Centre LC-250", machining?.id ?? null, "Bar capacity 52mm"],
    ["MC-03", "Surface Grinder 400x200", machining?.id ?? null, "Hydraulic, magnetic chuck"],
    ["MC-04", "Radial Drill RD-32", machining?.id ?? null, "32mm capacity"],
    ["FB-01", "MIG Welding Station A", fabrication?.id ?? null, "300A inverter"],
    ["FB-02", "Hydraulic Press 100T", fabrication?.id ?? null, "Bending + forming dies"],
  ];
  for (const [code, name, departmentId, notes] of machines) {
    await prisma.machine.upsert({ where: { code }, update: {}, create: { code, name, departmentId, notes } });
  }

  // ── processes ──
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
    await prisma.process.upsert({ where: { code }, update: {}, create: { code, name, description } });
  }

  // ── notifications (demo rows only if none exist) ──
  const notifCount = await prisma.notification.count();
  if (notifCount === 0) {
    const admin = await prisma.user.findFirst({ where: { role: "ADMIN" } });
    const pe = await prisma.user.findFirst({ where: { role: "PROJECT_ENGINEER" } });
    if (admin) {
      await prisma.notification.createMany({
        data: [
          { userId: admin.id, type: "APPROVAL", title: "Purchase order PO-26-00003 awaits approval", body: "Bharat Metals — 500 kg SS-316 rounds", link: "/purchase-orders" },
          { userId: admin.id, type: "APPROVAL", title: "Leave request from Ramesh Kumar needs review", link: "/leaves" },
          { userId: admin.id, type: "INFO", title: "Low stock: MS Sheet 12mm below minimum", link: "/items" },
        ],
      });
    }
    if (pe) {
      await prisma.notification.createMany({
        data: [
          { userId: pe.id, type: "ASSIGNMENT", title: "Drawing assigned to you: A7-cover-plate.pdf", body: "Complete the machining of all 4 pages", link: "/my-projects" },
          { userId: pe.id, type: "INFO", title: "Welcome to the notifications feed", body: "Assignments, approvals and workflow events land here.", link: "/notifications" },
        ],
      });
    }
  }

  // ── customer material ledger (UTech signature demo) ──
  const cmCount = await prisma.customerMaterialMovement.count();
  if (cmCount === 0) {
    const party = await prisma.party.findFirst({ where: { type: "CUSTOMER" }, orderBy: { id: "asc" } });
    const jobcard = await prisma.jobcard.findFirst({ where: { partyId: party?.id } });
    if (party) {
      const t = new Date();
      t.setDate(t.getDate() - 20);
      await prisma.customerMaterialMovement.create({
        data: { partyId: party.id, jobcardId: null, date: t, kind: "IN", itemDescription: "MS Sheet 12mm — lot A7", qty: 250, uom: "KG", refNo: "DC-1021", remarks: "Received with gate pass" },
      });
      const t2 = new Date();
      t2.setDate(t2.getDate() - 6);
      await prisma.customerMaterialMovement.create({
        data: { partyId: party.id, jobcardId: jobcard?.id ?? null, date: t2, kind: "OUT", itemDescription: "MS Sheet 12mm — lot A7", qty: 120, uom: "KG", refNo: "MR-044", remarks: "Issued to machining" },
      });
    }
  }

  // ── vendor bills (two drafts — post one through the UI/API to see the GL) ──
  const vbCount = await prisma.vendorBill.count();
  if (vbCount === 0) {
    const supplier = await prisma.party.findFirst({ where: { type: "SUPPLIER" }, orderBy: { id: "asc" } });
    if (supplier) {
      const today = new Date();
      const due = new Date(); due.setDate(due.getDate() + 30);
      await prisma.vendorBill.create({
        data: {
          number: "VB-26-00001", date: today, dueDate: due, partyId: supplier.id, status: "DRAFT",
          subtotal: 85000, gstTotal: 15300, total: 100300, notes: "Tooling regrind — 40 carbide inserts",
          lines: { create: [{ description: "Carbide insert regrind (40 nos)", qty: 40, rate: 2125, amount: 85000 }] },
        },
      });
      const due2 = new Date(); due2.setDate(due2.getDate() + 15);
      await prisma.vendorBill.create({
        data: {
          number: "VB-26-00002", date: today, dueDate: due2, partyId: supplier.id, status: "DRAFT",
          subtotal: 126000, gstTotal: 22680, total: 148680, notes: "SS-316L round bar 60mm — 200 kg",
          lines: { create: [{ description: "SS-316L round bar 60mm", qty: 200, rate: 630, amount: 126000 }] },
        },
      });
      // keep the race-free sequence ahead of the hardcoded demo numbers
      const yy = String(new Date().getFullYear()).slice(-2);
      await prisma.numberSequence.upsert({
        where: { key: `VB-${yy}` },
        update: { current: 3 },
        create: { key: `VB-${yy}`, current: 3 },
      });
    }
  }

  console.log("Upgrade seed complete:");
  console.log("  machines:", await prisma.machine.count());
  console.log("  processes:", await prisma.process.count());
  console.log("  notifications:", await prisma.notification.count());
  console.log("  customer material movements:", await prisma.customerMaterialMovement.count());
  console.log("  vendor bills:", await prisma.vendorBill.count());
}

main().catch((e) => { console.error(e); process.exit(1); }).finally(() => prisma.$disconnect());
