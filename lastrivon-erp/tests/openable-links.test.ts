/**
 * Document pages linked their related records with a module check at most (lots/[id] through
 * visibleHref) and never checked the target's row scope, so jobcard-scoped roles were offered links
 * that answered 200 with the not-found page: an operator's lot to another work order's quality checks
 * and batches, a project engineer's GRN to checks outside his work orders, a PO or RFQ to someone
 * else's indent, a department head's NCR to a check, a challan to a work order outside the department
 * (and a GRN to a purchase return whose module the engineer cannot read at all).
 * openableHrefs (src/lib/openableLinks.ts) keeps a link only when the page opens for the viewer: the
 * module of its page and, for the row-scoped detail pages, the record inside the viewer's row scope,
 * through the same builders those pages use. Every other href follows canOpen. Row scopes unchanged.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import type { PrismaClient } from "@prisma/client";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb } from "./helpers/prismaTestDb";

const src = (rel: string) => fs.readFileSync(path.join(__dirname, "..", "src", ...rel.split("/")), "utf8");

describe("openable related-record links", () => {
  it("openableHrefs keeps a row-scoped link only inside the viewer's row scope", async () => {
    const db = await setupPrismaTestDb();
    const { prisma } = db;
    try {
      const { openableHrefs } = await import("../src/lib/openableLinks");
      const { can } = await import("../src/lib/permissions");
      const { canOpen } = await import("../src/lib/actionCenter");
      const {
        issueSlipWhereForUser, jobcardAccessError, jobcardWhereForUser, productionBatchAccessError,
      } = await import("../src/lib/scoping");
      const { ncrWhereForUser, qcAccessError } = await import("../src/server/api/qualityTemplates");
      const { requisitionScope } = await import("../src/server/api/requisitions");

      const dept = await prisma.department.create({ data: { code: "OL-MCH", name: "Machining" } });
      const as = (u: { id: number; email: string; name: string; role: string; departmentId: number | null }): SessionUser =>
        ({ id: u.id, email: u.email, name: u.name, role: u.role as SessionUser["role"], departmentId: u.departmentId });
      const mk = async (email: string, role: SessionUser["role"], departmentId: number | null = null) =>
        as(await prisma.user.create({ data: { email, name: email.split("@")[0], role, departmentId, passwordHash: "unused" } }));
      const admin = await mk("links-admin@test", "ADMIN");
      const operator = await mk("links-operator@test", "OPERATOR", dept.id);
      const engineer = await mk("links-engineer@test", "PROJECT_ENGINEER");
      const head = await mk("links-head@test", "DEPARTMENT_HEAD", dept.id);
      const signoff = await mk("links-signoff@test", "PROJECT_ENGINEER"); // no work orders, holds QC sign-off
      const vendor = await mk("links-vendor@test", "VENDOR");
      await prisma.userGrant.create({ data: { userId: signoff.id, grant: "QC_SIGNOFF" } });

      const date = new Date("2026-12-01T00:00:00.000Z");
      const party = await prisma.party.create({ data: { code: "OL-PTY", name: "Links Test Party", type: "BOTH" } });
      const item = await prisma.item.create({ data: { code: "OL-FLANGE", name: "Test flange", type: "FINISHED" } });
      const store = await prisma.warehouse.create({ data: { code: "OL-WH", name: "Links test store" } });
      const transaction = (number: string) => prisma.jobworkTransaction.create({
        data: { number, date, inwardPartyId: party.id, outwardPartyId: party.id, billToPartyId: party.id, originalBillToPartyId: party.id },
      });
      const txMine = await transaction("JWT-OL-1");
      const txOther = await transaction("JWT-OL-2");
      const card = (number: string, extra: Record<string, unknown>) =>
        prisma.jobcard.create({ data: { number, date, itemDescription: `Part ${number}`, qtyOrdered: 1, ...extra } });
      // The operator's (and the engineer's) work order, and one outside both scopes.
      const mine = await card("JC-OL-MINE", { assignedOperatorId: operator.id, projectEngineerId: engineer.id, transactionId: txMine.id });
      const other = await card("JC-OL-OTHER", { transactionId: txOther.id });
      // The department head sees the work order with a live drawing assignment in his department.
      const drawing = await prisma.attachment.create({ data: { refType: "JOBCARD", refId: mine.id, filename: "D-OL.pdf", storedName: "d-ol.pdf", mimeType: "application/pdf", size: 1 } });
      await prisma.assignment.create({ data: { attachmentId: drawing.id, assignedById: admin.id, assignedToId: head.id, departmentId: dept.id } });

      const batch = (number: string, jobcardId: number) =>
        prisma.productionBatch.create({ data: { number, date, itemId: item.id, qtyPlanned: 5, jobcardId }, include: { jobcard: true } });
      const pbMine = await batch("PB-OL-1", mine.id);
      const pbOther = await batch("PB-OL-2", other.id);
      const slip = (number: string, jobcardId: number) => prisma.issueSlip.create({ data: { number, date, warehouseId: store.id, bay: "BAY-01", jobcardId } });
      const isMine = await slip("IS-OL-1", mine.id);
      const isOther = await slip("IS-OL-2", other.id);
      const grn = await prisma.gRN.create({ data: { number: "GRN-OL-1", date, partyId: party.id } });
      const purchaseReturn = await prisma.purchaseReturn.create({ data: { number: "PR-OL-1", date, grnId: grn.id, partyId: party.id } });
      const check = (number: string, data: Record<string, unknown>) => prisma.qualityCheck.create({ data: { number, date, refType: "JOBCARD", refNo: "", ...data } });
      const qcMine = await check("QC-OL-1", { refNo: mine.number, jobcardId: mine.id });
      const qcOther = await check("QC-OL-2", { refNo: other.number, jobcardId: other.id });
      const qcBatch = await check("QC-OL-3", { refType: "PRODUCTION", refNo: pbMine.number, productionBatchId: pbMine.id });
      const qcGrn = await check("QC-OL-4", { refType: "GRN", refNo: grn.number, grnId: grn.id }); // a PO receipt: no work order scopes it
      const ncr = (number: string, data: Record<string, unknown>) => prisma.qualityNcr.create({ data: { number, date, description: "Bore oversize", ...data } });
      const ncrMine = await ncr("NCR-OL-1", { jobcardId: mine.id });
      const ncrOther = await ncr("NCR-OL-2", { jobcardId: other.id, checkId: qcOther.id });
      const ncrOwned = await ncr("NCR-OL-3", { jobcardId: other.id, ownerId: operator.id }); // the NCR rule also opens what he owns
      const indent = (number: string, data: Record<string, unknown>) => prisma.purchaseRequisition.create({ data: { number, date, ...data } });
      const reqEngineer = await indent("REQ-OL-1", { requestedById: engineer.id });
      const reqDept = await indent("REQ-OL-2", { departmentId: dept.id });
      const reqAdmin = await indent("REQ-OL-3", { requestedById: admin.id });
      const reqOperator = await indent("REQ-OL-4", { requestedById: operator.id }); // his own row, but no requisitions module

      const H = {
        jcMine: `/jobcards/${mine.id}`, jcOther: `/jobcards/${other.id}`,
        pbMine: `/production/${pbMine.id}`, pbOther: `/production/${pbOther.id}`,
        isMine: `/issue-slips/${isMine.id}`, isOther: `/issue-slips/${isOther.id}`,
        qcMine: `/quality/${qcMine.id}`, qcOther: `/quality/${qcOther.id}`, qcBatch: `/quality/${qcBatch.id}`, qcGrn: `/quality/${qcGrn.id}`,
        ncrMine: `/quality-templates/ncr/${ncrMine.id}`, ncrOther: `/quality-templates/ncr/${ncrOther.id}`, ncrOwned: `/quality-templates/ncr/${ncrOwned.id}`,
        reqEngineer: `/requisitions/${reqEngineer.id}`, reqDept: `/requisitions/${reqDept.id}`, reqAdmin: `/requisitions/${reqAdmin.id}`, reqOperator: `/requisitions/${reqOperator.id}`,
        txMine: `/jobwork-transactions/${txMine.id}`, txOther: `/jobwork-transactions/${txOther.id}`,
        grn: `/grn/${grn.id}`, purchaseReturn: `/purchase-returns/${purchaseReturn.id}`, item: `/items/${item.id}`,
      };
      type Key = keyof typeof H;
      const all = Object.values(H);
      const openFor = async (u: SessionUser, hrefs: string[] = all) => [...(await openableHrefs(u, hrefs, prisma))].sort();
      const pick = (...keys: Key[]) => keys.map((k) => H[k]).sort();

      // ADMIN: every record exists, so every link opens.
      assert.deepEqual(await openFor(admin), [...all].sort());
      // The operator: his own work order and what hangs off it; no indents or jobwork transactions
      // (modules he cannot read, even for his own indent), no GRN or purchase return.
      assert.deepEqual(await openFor(operator), pick("jcMine", "pbMine", "isMine", "qcMine", "qcBatch", "ncrMine", "ncrOwned", "item"));
      // The project engineer: the same work order, his own indent, its jobwork transaction and the GRN;
      // not the PO receipt's check (no work order of his) and not the purchase return (module none).
      assert.deepEqual(await openFor(engineer),
        pick("jcMine", "pbMine", "isMine", "qcMine", "qcBatch", "ncrMine", "reqEngineer", "txMine", "grn", "item"));
      // The department head: the work order assigned to his department and his department's indent.
      assert.deepEqual(await openFor(head), pick("jcMine", "pbMine", "isMine", "qcMine", "qcBatch", "ncrMine", "reqDept", "txMine", "item"));
      // A QC sign-off holder opens every check (the builder's own bypass), still no other work order.
      const withSignoff = await openFor(signoff);
      for (const k of ["qcMine", "qcOther", "qcBatch", "qcGrn"] as const) assert.ok(withSignoff.includes(H[k]), `sign-off opens ${k}`);
      for (const k of ["jcMine", "jcOther", "pbMine", "isMine", "reqAdmin", "purchaseReturn"] as const) assert.ok(!withSignoff.includes(H[k]), `sign-off does not open ${k}`);
      // None for a module the role cannot read.
      assert.deepEqual(await openFor(vendor), []);
      assert.deepEqual(await openFor(operator, [H.reqOperator, H.reqAdmin, H.txMine, H.grn]), []);

      // Each link opens exactly when its detail page does (the page's own access rule).
      const pageOpens = async (u: SessionUser, key: Key): Promise<boolean> => {
        const href = H[key];
        if (!canOpen(u.role, href)) return false;
        if (key.startsWith("jc")) return (await jobcardAccessError(u, key === "jcMine" ? mine : other, prisma)) === null;
        if (key.startsWith("pb")) return (await productionBatchAccessError(u, key === "pbMine" ? pbMine : pbOther, prisma)) === null;
        if (key.startsWith("qc")) {
          const qc = { qcMine, qcOther, qcBatch, qcGrn }[key as "qcMine" | "qcOther" | "qcBatch" | "qcGrn"];
          return (await qcAccessError(u, qc, prisma)) === null;
        }
        const id = Number(href.split("/").pop());
        if (key.startsWith("is")) return (await prisma.issueSlip.count({ where: { AND: [{ id }, await issueSlipWhereForUser(u, prisma)] } })) > 0;
        if (key.startsWith("ncr")) return (await prisma.qualityNcr.count({ where: { AND: [{ id }, await ncrWhereForUser(u, prisma)] } })) > 0;
        if (key.startsWith("req")) return (await prisma.purchaseRequisition.count({ where: { AND: [{ id }, requisitionScope(u)] } })) > 0;
        if (key.startsWith("tx")) {
          if (!["PROJECT_ENGINEER", "DEPARTMENT_HEAD", "OPERATOR"].includes(u.role)) return true;
          return (await prisma.jobcard.count({ where: { AND: [await jobcardWhereForUser(u, prisma), { transactionId: id }] } })) > 0;
        }
        return true;
      };
      for (const u of [admin, operator, engineer, head, signoff, vendor]) {
        const open = new Set(await openFor(u));
        for (const key of Object.keys(H) as Key[]) {
          assert.equal(open.has(H[key]), await pageOpens(u, key), `${u.role} ${u.email} ${H[key]}`);
        }
      }
      assert.ok(!can(operator.role, "requisitions", "read") && !can(engineer.role, "purchase-returns", "read"));

      // Hrefs come back exactly as given: sub-pages, query strings and fragments follow their record.
      const variants = [`${H.qcMine}/print`, `${H.pbMine}?tab=qc`, `${H.jcMine}#notes`, `${H.qcOther}/print`, `${H.pbOther}?tab=qc`];
      assert.deepEqual(await openFor(operator, variants), [`${H.jcMine}#notes`, `${H.pbMine}?tab=qc`, `${H.qcMine}/print`].sort());
      // Empty, null and repeated entries are ignored; a missing record or an id no Int column holds never opens.
      const odd = await openableHrefs(admin, [null, undefined, "", H.qcMine, H.qcMine, "/quality/999999", "/requisitions/0", "/production/99999999999"], prisma);
      assert.deepEqual([...odd], [H.qcMine]);
      assert.equal((await openableHrefs(admin, [], prisma)).size, 0);

      // An unparsed href follows canOpen: its page's module, no record lookup.
      assert.deepEqual(await openFor(engineer, ["/purchase-returns/1", "/grn/424242", "/no-such-page/1"]), ["/grn/424242"]);
      assert.deepEqual(await openFor(operator, ["/items/424242", "/parties/1", "/dispatch/1"]), ["/items/424242"]);

      // One id-IN query per row-scoped kind, however many links of that kind the page asks about.
      const targets = new Set(["Jobcard", "ProductionBatch", "IssueSlip", "QualityCheck", "QualityNcr", "PurchaseRequisition", "JobworkTransaction"]);
      const calls = new Map<string, number>();
      const counted = prisma.$extends({
        query: {
          $allModels: {
            async $allOperations({ model, args, query }) {
              if (targets.has(model)) calls.set(model, (calls.get(model) ?? 0) + 1);
              return query(args);
            },
          },
        },
      }) as unknown as PrismaClient;
      const many = await openableHrefs(admin, [...all, ...variants, `${H.qcOther}?x=1`, `${H.ncrMine}/print`], counted);
      assert.equal(many.size, all.length + variants.length + 2);
      assert.deepEqual(Object.fromEntries([...calls].sort()), Object.fromEntries([...targets].sort().map((m) => [m, 1])));

      // A material requirement follows its work order (the MR page's rule): another engineer's is
      // excluded for the project engineer; one without a work order, and every one for ADMIN, opens.
      const engineer2 = await mk("links-engineer2@test", "PROJECT_ENGINEER");
      const theirs = await card("JC-OL-ENG2", { projectEngineerId: engineer2.id });
      const requirement = (number: string, jobcardId: number | null) =>
        prisma.materialRequirement.create({ data: { number, date, source: "MANUAL", qty: 1, jobcardId } });
      const mrMine = `/material-requirements/${(await requirement("MR-OL-1", mine.id)).id}`;
      const mrTheirs = `/material-requirements/${(await requirement("MR-OL-2", theirs.id)).id}`;
      const mrFree = `/material-requirements/${(await requirement("MR-OL-3", null)).id}`;
      const mrs = [mrMine, mrTheirs, mrFree];
      assert.deepEqual(await openFor(engineer, mrs), [mrMine, mrFree].sort());
      assert.deepEqual(await openFor(engineer2, mrs), [mrTheirs, mrFree].sort());
      assert.deepEqual(await openFor(admin, mrs), [...mrs].sort());
      assert.deepEqual(await openFor(operator, mrs), [], "operators have no material-requirements module");
    } finally {
      await db.cleanup();
    }
  });

  it("document pages ask openableHrefs once and link a row-scoped record only when it opens", () => {
    const pages = [
      "app/(dashboard)/lots/[id]/page.tsx",
      "app/(dashboard)/boms/[id]/page.tsx",
      "app/(dashboard)/grn/[id]/page.tsx",
      "app/(dashboard)/grn/pending-qc/page.tsx",
      "app/(dashboard)/dispatch/[id]/page.tsx",
      "app/(dashboard)/purchase-orders/[id]/page.tsx",
      "app/(dashboard)/rfqs/[id]/page.tsx",
      "app/(dashboard)/delivery-challans/[id]/page.tsx",
      "app/(dashboard)/quality-templates/ncr/[id]/page.tsx",
    ];
    const scopedLink = /href=\{`\/(jobcards|production|issue-slips|quality|quality-templates\/ncr|requisitions|jobwork-transactions|purchase-returns)\/\$\{/;
    const guarded = (rel: string, source: string, guard: RegExp) => {
      const lines = source.split(/\r?\n/);
      lines.forEach((line, i) => {
        if (!scopedLink.test(line)) return;
        assert.match(lines.slice(Math.max(0, i - 2), i + 1).join("\n"), guard, `${rel}:${i + 1} links without the row-scope check: ${line.trim()}`);
      });
    };
    for (const rel of pages) {
      const page = src(rel);
      assert.match(page, /import \{ openableHrefs \} from "@\/lib\/openableLinks";/, rel);
      assert.equal(page.match(/openableHrefs\(/g)?.length, 1, `${rel} asks once`);
      guarded(rel, page, /\b(linkable|openBatches)\.has\(/);
    }

    // lots/[id]: every related link goes through open(), which needs the module (visibleHref) and the set.
    const lots = src("app/(dashboard)/lots/[id]/page.tsx");
    assert.match(lots, /const shown = visibleHref\(user\.role, href\);\s+return shown && linkable\.has\(shown\) \? shown : null;/);
    assert.equal(lots.match(/<MaybeLink href=\{/g)?.length, lots.match(/<MaybeLink href=\{open\(/g)?.length);
    assert.match(lots, /const href = open\(refHref\(m\.refType, m\.refId\)\);/, "movement documents (issue slips, batches ...) too");
    for (const ref of ["...qcOptions.map((q) => `/quality/${q.id}`)", "...lot.ncrs.map((n) => `/quality-templates/ncr/${n.id}`)", "...movements.map((m) => refHref(m.refType, m.refId))"]) {
      assert.ok(lots.includes(ref), `lots/[id] asks about ${ref}`);
    }

    // The GRN page hands the openable checks to its acceptance form (the form's only renderer).
    const grn = src("app/(dashboard)/grn/[id]/page.tsx");
    assert.match(grn, /openQcIds=\{qcIds\.filter\(\(qcId\) => linkable\.has\(`\/quality\/\$\{qcId\}`\)\)\}/);
    assert.doesNotMatch(grn, /canQuality/);
    const form = src("components/GrnAcceptanceForm.tsx");
    assert.match(form, /openQcIds: number\[\];/);
    guarded("components/GrnAcceptanceForm.tsx", form, /\bopenQc\.has\(ref\.id\)/);
    assert.ok(form.includes("<span className=\"text-[11px] text-slate-500\">{refText}</span>"), "an unopenable check stays visible as text");

    // Pending inward QC opens a waiting row's check only when it opens, else the GRN.
    assert.match(src("app/(dashboard)/grn/pending-qc/page.tsx"), /href: r\.qcId && !r\.ready && openQc\.has\(`\/quality\/\$\{r\.qcId\}`\) \? `\/quality\/\$\{r\.qcId\}` : `\/grn\/\$\{r\.grnId\}`/);

    // The PO's document trail links an indent only inside the requisition row scope.
    const po = src("app/(dashboard)/purchase-orders/[id]/page.tsx");
    assert.match(po, /allowed && \(!linkable \|\| linkable\.has\(`\$\{base\}\/\$\{d\.id\}`\)\)/);
    assert.match(po, /<TrailStep label="Requisition" docs=\{trail\.requisitions\} base="\/requisitions" allowed=\{can\(user\.role, "requisitions"\)\} linkable=\{linkable\}/);
  });
});
