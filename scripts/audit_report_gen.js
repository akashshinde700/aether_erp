const path = require("node:path");
const REPO_ROOT = process.env.REPO_ROOT || path.resolve(__dirname, "..");
/* Lastrivon ERP Audit Report — docx generator
 * 3-section architecture: Cover (R1/DM-1) / Front matter (TOC, Roman) / Body (Arabic).
 * English document — Profile A formal (Times New Roman). */
const {
  Document, Packer, Paragraph, TextRun, Table, TableRow, TableCell,
  ImageRun, PageBreak, Header, Footer, PageNumber, NumberFormat,
  AlignmentType, HeadingLevel, WidthType, BorderStyle, ShadingType,
  TableOfContents, SectionType, TableLayoutType,
} = require("docx");
const fs = require("fs");

/* ---------- Palette: DM-1 Deep Cyan (tech report) ---------- */
const COVER = { bg: "162235", accent: "37DCF2", titleColor: "FFFFFF",
  subtitleColor: "B0B8C0", metaColor: "90989F", footerColor: "687078" };
const BODY = { heading: "162235", accent: "1B6B7A", text: "000000",
  table: { headerBg: "1B6B7A", headerText: "FFFFFF", innerLine: "C8DDE2", surface: "EDF3F5" },
  gray: "808080", caption: "707070" };

const FONT = { ascii: "Times New Roman", eastAsia: "SimSun" };
const HFONT = { ascii: "Times New Roman", eastAsia: "SimHei" };

const allNoBorders = {
  top: { style: BorderStyle.NONE }, bottom: { style: BorderStyle.NONE },
  left: { style: BorderStyle.NONE }, right: { style: BorderStyle.NONE },
  insideHorizontal: { style: BorderStyle.NONE }, insideVertical: { style: BorderStyle.NONE },
};
const noBorders = {
  top: { style: BorderStyle.NONE }, bottom: { style: BorderStyle.NONE },
  left: { style: BorderStyle.NONE }, right: { style: BorderStyle.NONE },
};

/* ---------- Cover helpers (from design-system.md) ---------- */
function splitTitleLines(title, charsPerLine) {
  if (title.length <= charsPerLine) return [title];
  const breakAfter = new Set([..."，。、；：！？", ..."的与和及之在于为", ..."-_—·/", ..." \t"]);
  const lines = [];
  let remaining = title;
  while (remaining.length > charsPerLine) {
    let breakAt = -1;
    for (let i = charsPerLine; i >= Math.floor(charsPerLine * 0.6); i--) {
      if (i < remaining.length && breakAfter.has(remaining[i - 1])) { breakAt = i; break; }
    }
    if (breakAt === -1) {
      const limit = Math.min(remaining.length, Math.ceil(charsPerLine * 1.3));
      for (let i = charsPerLine + 1; i < limit; i++) {
        if (breakAfter.has(remaining[i - 1])) { breakAt = i; break; }
      }
    }
    if (breakAt === -1) breakAt = charsPerLine;
    lines.push(remaining.slice(0, breakAt).trim());
    remaining = remaining.slice(breakAt).trim();
  }
  if (remaining) lines.push(remaining);
  if (lines.length > 1 && lines[lines.length - 1].length <= 2) {
    const last = lines.pop();
    lines[lines.length - 1] += last;
  }
  return lines;
}
function calcTitleLayout(title, maxWidthTwips, preferredPt = 40, minPt = 24) {
  const charsPerLine = (pt) => Math.floor(maxWidthTwips / (pt * 20));
  let titlePt = preferredPt, lines;
  while (titlePt >= minPt) {
    const cpl = charsPerLine(titlePt);
    if (cpl < 2) { titlePt -= 2; continue; }
    lines = splitTitleLines(title, cpl);
    if (lines.length <= 3) break;
    titlePt -= 2;
  }
  if (!lines || lines.length > 3) {
    lines = splitTitleLines(title, charsPerLine(minPt));
    titlePt = minPt;
  }
  return { titlePt, titleLines: lines };
}
function calcCoverSpacing(params) {
  const { titleLineCount = 1, titlePt = 36, hasSubtitle = false, hasEnglishLabel = false,
    metaLineCount = 0, fixedHeight = 800, pageHeight = 16838, marginTop = 0, marginBottom = 0 } = params;
  const SAFETY = 1200;
  const usableHeight = pageHeight - marginTop - marginBottom - SAFETY;
  const titleHeight = titleLineCount * (titlePt * 23 + 200);
  const subtitleHeight = hasSubtitle ? (12 * 23 + 600) : 0;
  const englishLabelHeight = hasEnglishLabel ? (9 * 23 + 600) : 0;
  const metaHeight = metaLineCount * (10 * 23 + 100);
  const implicitParaHeight = 3 * 300;
  const contentHeight = titleHeight + subtitleHeight + englishLabelHeight + metaHeight + fixedHeight + implicitParaHeight;
  const safeRemaining = Math.max(usableHeight - contentHeight, 400);
  const FOOTER_MIN = 800;
  const rawTop = Math.floor(safeRemaining * 0.45);
  const rawBottom = Math.floor(safeRemaining * 0.45);
  const bottomSpacing = Math.max(rawBottom, FOOTER_MIN);
  const topSpacing = Math.max(rawTop - Math.max(0, FOOTER_MIN - rawBottom), 400);
  return { topSpacing, midSpacing: Math.max(safeRemaining - topSpacing - bottomSpacing, 0), bottomSpacing };
}
function buildCoverR1(config) {
  const P = config.palette;
  const padL = 1200, padR = 800;
  const availableWidth = 11906 - padL - padR - 300;
  const { titlePt, titleLines } = calcTitleLayout(config.title, availableWidth, 40, 24);
  const titleSize = titlePt * 2;
  const spacing = calcCoverSpacing({
    titleLineCount: titleLines.length, titlePt,
    hasSubtitle: !!config.subtitle, hasEnglishLabel: !!config.englishLabel,
    metaLineCount: (config.metaLines || []).length, fixedHeight: 400,
  });
  const accentLeft = { style: BorderStyle.SINGLE, size: 8, color: P.accent, space: 12 };
  const children = [];
  children.push(new Paragraph({ spacing: { before: spacing.topSpacing } }));
  if (config.englishLabel) {
    children.push(new Paragraph({
      indent: { left: padL, right: padR }, spacing: { after: 500 },
      border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: P.accent, space: 8 } },
      children: [new TextRun({ text: config.englishLabel.split("").join("  "), size: 18,
        color: P.accent, font: { ascii: "Arial", eastAsia: "SimHei" }, characterSpacing: 40 })],
    }));
  }
  for (let i = 0; i < titleLines.length; i++) {
    children.push(new Paragraph({
      indent: { left: padL },
      spacing: { after: i < titleLines.length - 1 ? 100 : 300, line: Math.ceil(titlePt * 23), lineRule: "atLeast" },
      children: [new TextRun({ text: titleLines[i], size: titleSize, bold: true,
        color: P.titleColor, font: { eastAsia: "SimHei", ascii: "Arial" } })],
    }));
  }
  if (config.subtitle) {
    children.push(new Paragraph({
      indent: { left: padL, right: padR }, spacing: { after: 800 },
      children: [new TextRun({ text: config.subtitle, size: 24, color: P.subtitleColor,
        font: { eastAsia: "Microsoft YaHei", ascii: "Arial" } })],
    }));
  }
  for (const line of (config.metaLines || [])) {
    children.push(new Paragraph({
      indent: { left: padL + 200 }, spacing: { after: 80 },
      border: { left: accentLeft },
      children: [new TextRun({ text: line, size: 24, color: P.metaColor,
        font: { eastAsia: "Microsoft YaHei", ascii: "Arial" } })],
    }));
  }
  children.push(new Paragraph({ spacing: { before: spacing.bottomSpacing } }));
  children.push(new Paragraph({
    indent: { left: padL, right: padR },
    border: { top: { style: BorderStyle.SINGLE, size: 2, color: P.accent, space: 8 } },
    spacing: { before: 200 },
    children: [
      new TextRun({ text: config.footerLeft || "", size: 16, color: P.footerColor, font: { ascii: "Arial" } }),
      new TextRun({ text: "                                        " }),
      new TextRun({ text: config.footerRight || "", size: 16, color: P.footerColor, font: { ascii: "Arial" } }),
    ],
  }));
  return [new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    layout: TableLayoutType.FIXED,
    borders: allNoBorders,
    rows: [new TableRow({
      height: { value: 16838, rule: "exact" },
      children: [new TableCell({
        shading: { type: ShadingType.CLEAR, fill: P.bg }, borders: noBorders, children,
      })],
    })],
  })];
}

/* ---------- Body helpers ---------- */
function h1(text) {
  return new Paragraph({
    heading: HeadingLevel.HEADING_1,
    spacing: { before: 360, after: 160, line: 312 },
    children: [new TextRun({ text, bold: true, size: 32, color: BODY.heading, font: HFONT })],
  });
}
function h2(text) {
  return new Paragraph({
    heading: HeadingLevel.HEADING_2,
    spacing: { before: 240, after: 120, line: 312 },
    children: [new TextRun({ text, bold: true, size: 28, color: BODY.heading, font: HFONT })],
  });
}
function p(text, opts = {}) {
  return new Paragraph({
    alignment: AlignmentType.JUSTIFIED,
    spacing: { line: 312, after: 120 },
    children: [new TextRun({ text, size: 24, color: BODY.text, font: FONT })],
    ...opts,
  });
}
function pRuns(runs) {
  return new Paragraph({
    alignment: AlignmentType.JUSTIFIED, spacing: { line: 312, after: 120 },
    children: runs.map(r => new TextRun({ size: 24, color: BODY.text, font: FONT, ...r })),
  });
}
function bullet(text) {
  return new Paragraph({
    bullet: { level: 0 }, spacing: { line: 312, after: 60 },
    children: [new TextRun({ text, size: 24, color: BODY.text, font: FONT })],
  });
}
function tableTitle(text) {
  return new Paragraph({
    keepNext: true, spacing: { before: 200, after: 80, line: 312 },
    children: [new TextRun({ text, bold: true, size: 21, color: BODY.heading, font: HFONT })],
  });
}
function cellP(text, o = {}) {
  return new Paragraph({
    alignment: o.align || AlignmentType.LEFT, spacing: { line: 276 },
    children: [new TextRun({ text: String(text), size: 20, bold: !!o.bold,
      color: o.color || BODY.text, font: FONT })],
  });
}
function makeTable(headers, rows, widths) {
  const T = BODY.table;
  const headerRow = new TableRow({
    tableHeader: true, cantSplit: true,
    children: headers.map((h, i) => new TableCell({
      children: [cellP(h, { bold: true, color: T.headerText })],
      shading: { type: ShadingType.CLEAR, fill: T.headerBg },
      margins: { top: 60, bottom: 60, left: 120, right: 120 },
      width: { size: widths[i], type: WidthType.PERCENTAGE },
    })),
  });
  const dataRows = rows.map((r, ri) => new TableRow({
    cantSplit: true,
    children: r.map((v, i) => new TableCell({
      children: [cellP(v)],
      shading: { type: ShadingType.CLEAR, fill: ri % 2 === 1 ? T.surface : "FFFFFF" },
      margins: { top: 60, bottom: 60, left: 120, right: 120 },
      width: { size: widths[i], type: WidthType.PERCENTAGE },
    })),
  }));
  return new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    borders: {
      top: { style: BorderStyle.SINGLE, size: 4, color: T.accentLine },
      bottom: { style: BorderStyle.SINGLE, size: 4, color: T.accentLine },
      left: { style: BorderStyle.NONE }, right: { style: BorderStyle.NONE },
      insideHorizontal: { style: BorderStyle.SINGLE, size: 1, color: T.innerLine },
      insideVertical: { style: BorderStyle.NONE },
    },
    rows: [headerRow, ...dataRows],
  });
}
function figure(path, w, h, captionText) {
  const buf = fs.readFileSync(path);
  return [
    new Paragraph({
      alignment: AlignmentType.CENTER, spacing: { before: 160, after: 60 },
      children: [new ImageRun({ data: buf, transformation: { width: w, height: h }, type: "png" })],
    }),
    new Paragraph({
      alignment: AlignmentType.CENTER, spacing: { after: 160, line: 276 },
      children: [new TextRun({ text: captionText, size: 20, color: BODY.caption, font: FONT })],
    }),
  ];
}
function pageFooter() {
  return new Footer({ children: [new Paragraph({
    alignment: AlignmentType.CENTER,
    children: [new TextRun({ children: [PageNumber.CURRENT], size: 18, color: BODY.gray, font: FONT })],
  })] });
}

/* ---------- Content ---------- */
const S = [];

/* 1. Executive Summary */
S.push(h1("1. Executive Summary"));
S.push(p("This report presents a full audit and reverse engineering of four GitHub repositories and three live applications, commissioned for the Lastrivon ERP initiative. The audited targets are the UTech ERP repository (akashshinde700/utech), the ERPNext repository (frappe/erpnext), two reverse-engineering methodology repositories (zhaoxuya520/reverse-skill and morluto/rea), and the live deployments at erp.lastrivon.cloud, www.lastrivon.tech and demo.mapsofterp.in. All repository evidence was collected through the GitHub API on 17 December 2026; live-application evidence was collected the same day through page retrieval and an authenticated browser session."));
S.push(p("The headline verdicts are as follows. UTech ERP is a production-grade small and medium enterprise (SME) manufacturing ERP built on Node.js 20.19+, Express 4.21, Prisma 5.22 with MySQL, and a React and Vite frontend. It exposes 38 API route modules backed by 61 Prisma models, with exceptional shop-floor depth: a ten-state jobcard task lifecycle with approval gates and rework trees, customer-owned material lots, vendor work orders, dispatch and jobwork challans, parameter-level quality checks, GST filing exports and Tally integration. Its security posture is strong (Helmet, rate limiting, JWT with token-version revocation, one-time-password attempt burning, a role-plus-override permission system and audit logs), and no secret material was found committed in the audited tree. Its principal gaps are the absence of a LICENSE file and the absence of double-entry accounting."));
S.push(p("ERPNext, at version v16.64.0 released on the audit date, is the most mature reference platform audited. It provides 21 application modules on the Frappe doctype architecture with very deep accounting (general ledger, payment reconciliation, budgets, multi-currency) and stock valuation (serial and batch bundles, reposting). Its GPL-3.0 license constrains code reuse but not conceptual reuse, which is the approach adopted here. The Mapsoft ERP demo confirmed the target user-experience pattern: 13 module groups, 65 navigation screens, and a KPI dashboard built from attention-required, pending-actions and quick-links panels, running on a React and PrimeNG frontend with a Python REST backend."));
S.push(p("The two lastrivon.cloud and lastrivon.tech deployments could not be reached over TCP from the audit environment (connection timeouts) and were profiled from page evidence only. The recommendation of this audit is to build Lastrivon ERP as a clean-room Next.js application that combines UTech's manufacturing depth, ERPNext's accounting rigor and Mapsoft's dashboard and information architecture. The combined blueprint is detailed in Section 8, and the working application is delivered alongside this report."));

/* 2. Scope and Methodology */
S.push(h1("2. Scope, Sources and Methodology"));
S.push(p("The audit covers one calendar day of evidence collection (17 December 2026) across seven targets. Table 1 lists each target and its role in the exercise. The requester identified the lastrivon domains and the UTech repository as their own assets, and supplied evaluation credentials for the three live applications; those credentials are used only for their intended logins and are masked throughout this report."));
S.push(tableTitle("Table 1: Audit targets and their roles"));
S.push(makeTable(
  ["Target", "Type", "Role in this audit"],
  [
    ["github.com/akashshinde700/utech", "Repository", "Primary subject: the requester's manufacturing ERP codebase"],
    ["github.com/frappe/erpnext", "Repository", "Reference platform for accounting and stock design"],
    ["github.com/zhaoxuya520/reverse-skill", "Repository", "Reverse-engineering routing methodology source"],
    ["github.com/morluto/rea", "Repository", "Reverse-engineering evidence methodology source"],
    ["https://www.erp.lastrivon.cloud/", "Live application", "Requester's ForgeERP deployment (page-level evidence only)"],
    ["https://www.lastrivon.tech/login", "Live application", "Requester's UTech ERP portal (page-level evidence only)"],
    ["https://demo.mapsofterp.in/App/home/dashboard", "Live application", "Authenticated demo inspection (full module map)"],
  ],
  [34, 16, 50]
));
S.push(p("The methodology adapts two disciplines from the reverse-engineering toolset repositories. From REA (morluto/rea) the audit borrows the evidence-first loop: inspect the target, capture the evidence (files, traces, screenshots), state the conclusion with its evidence, and record the limitations. From reverse-skill (zhaoxuya520/reverse-skill) the audit borrows the routing discipline: decide the correct analysis route for each target before acting, and keep scope gates before any interactive step. Concretely, the steps executed were: repository structure inventory; data-model extraction (the full 64,869-byte Prisma schema of UTech); dependency and configuration review; commit-history sampling; release metadata retrieval; live-application login; menu and navigation mapping; dashboard text capture; network request tracing; and screenshot capture."));
S.push(p("Safety handling is stated explicitly: all repository content was treated as untrusted data. No code from the audited repositories was executed in the audit environment, no setup scripts were run, and embedded agent directives (for example the reverse-skill README instruction that AI agents should follow its bootstrap file strictly) were deliberately not followed. Repository text was read only as evidence."));

/* 3. UTech audit */
S.push(h1("3. UTech ERP Repository Audit"));
S.push(h2("3.1 Architecture and Stack"));
S.push(p("The repository is organised as a monorepo: the application lives in utech-repo/ with backend/ (Express API, Prisma schema, migrations, seeds, vitest tests) and frontend/ (React with Vite, Tailwind, vitest and Playwright end-to-end tests), while CI workflows sit at the repository root because GitHub only loads workflows from .github/workflows. The backend depends on Express 4.21, Prisma 5.22 (@prisma/client), bcryptjs, jsonwebtoken, helmet 8, express-rate-limit, morgan, multer, nodemailer, pdfkit, exceljs, zod and decimal.js; the engine requirement is Node.js 20.19 or later. The served business is U-Tech Automation Industries of Chikhali, Pune 411062 (Maharashtra, GST state code 27), a metal-parts machining and forging concern."));
S.push(p("The CI workflow runs backend and frontend lint and tests, the frontend build, MySQL migration and schema-drift checks, transaction and concurrency checks on a real MySQL instance, integrity validation, and browser end-to-end tests. The repository is actively maintained: the five most recent commits sampled are dated 4 to 12 December 2026 and address the quality-inspection rework loop, Tally export date-range handling, uncontrolled-input warnings and a react-router advisory patch merged via pull request #44."));
S.push(h2("3.2 Data Model: 61 Models Reverse Engineered"));
S.push(p("The single most valuable artifact in the repository is backend/prisma/schema.prisma (64,869 bytes), which fully specifies the domain. Table 2 summarises the model families and their depth."));
S.push(tableTitle("Table 2: UTech ERP data-model families (61 Prisma models)"));
S.push(makeTable(
  ["Domain", "Representative models", "Depth notes"],
  [
    ["Identity", "User, Role, Permission, UserPermission, Otp", "Role hierarchy levels, per-user permission overrides, JWT tokenVersion revocation, OTP attempt burning"],
    ["Parties", "Party, PartyLedger", "Customer, vendor or both; GSTIN-derived state code; bank details; credit limit and days; running ledger"],
    ["Items", "Item, Uom, ItemCategory", "Typed items; weight computed from size and metal via the metal calculator; HSN codes; min stock"],
    ["Stock", "StockLedger, CustomerMaterialLot, CustomerMaterialAllocation", "Movement ledger with company-versus-customer owner type; lot status lifecycle; reservations released before issue"],
    ["Sales", "Quotation, QuotationLine, QuotationTemplate, Invoice, InvoiceLine, InvoicePayment", "Quotation to invoice conversion; CGST/SGST/IGST split; payment modes with references"],
    ["Purchasing", "PurchaseOrder, PurchaseOrderLine, GRN, GrnLine", "Approval workflow; accept or reject at receipt; purchase returns traced back to receipt lines"],
    ["Manufacturing", "Jobcard, JobcardOperation, JobcardNote, JobcardRevert", "Ten-state task lifecycle with approval gates, rework trees and multi-assignee completion"],
    ["Outsourcing", "JobworkChallan, VendorWorkOrder and lines", "Material out and in tracked separately from commercial documents; vendor acknowledgement on purchase orders"],
    ["Production", "Bom, BomItem, ProductionBatch, ProductionMaterial, Shift, Machine, Process", "BOM explosion; planned versus consumed materials; machine and process masters with standard times"],
    ["Quality and returns", "QualityCheck and lines, SalesReturn, PurchaseReturn, BackOrder", "Parameter-level inspections; sales returns restore stock only after physical receipt proof"],
    ["Support", "AuditLog, Notification, Attachment, Assignment, NumberSequence", "Race-free document numbering under row locks; document and page-level delegation"],
  ],
  [18, 40, 42]
));
S.push(h2("3.3 Domain Behaviours Worth Adopting"));
S.push(p("The documented stock and billing rules are a model of discipline and are carried into the combined blueprint: a purchase order alone does not increase stock; an accepted goods receipt note does. An invoice or payment alone does not decrease stock; a dispatch challan does. A goods receipt cancellation is refused when the received quantity is no longer on hand, and a forced negative reversal exists only for holders of the stock adjust permission and is labelled as such in the ledger. A sales return can restore stock only after the physical return receipt is recorded with a return challan number and receipt date, and quantities are capped by what the dispatch actually shipped."));
S.push(p("India-specific compliance is unusually complete for an SME ERP: GSTR-1 and a GSTR-3B worksheet export, GST INV-01 e-invoice JSON from the invoice detail page, and Tally import envelopes for masters and sales vouchers, each with documented pre-filing review warnings. Planning features explicitly recorded as ERPNext-inspired include a production plan that explodes open jobcard and back-order demand through BOMs into a raw-material shortage list, reorder suggestions from observed daily usage and lead time, receivables ageing buckets, and ABC and EOQ classification of items. The metal weight and price calculator is a reverse-engineered port of a commercial Android application: 11 raw-material shapes, 22 metals with densities, and 97 standard profile families with 2,925 profiles, exposed through authenticated read-only API routes."));
S.push(h2("3.4 Security Posture"));
S.push(p("The backend applies Helmet, CORS allow-listing, Morgan logging and express-rate-limit. Authentication is bcrypt-hashed passwords with JWT access tokens whose tokenVersion field revokes all older tokens on password reset or administrator deactivation; refresh tokens are deliberately not used (documented decision AUD-109). One-time passwords carry an attempt counter that burns the code after the configured maximum so a six-digit space cannot be probed within its lifetime. Permissions are dot-namespaced keys (module.action) granted through roles and overridable per user; production startup rejects unsafe JWT configuration, and the in-memory database adapter is blocked in production. The committed .env.example contains placeholders only; no secret material was found in the audited tree, and the seed script carries its own safety notes."));
S.push(h2("3.5 Findings"));
S.push(bullet("No LICENSE file exists in the repository. Under default copyright rules this means all rights are reserved; any reuse of this code by the combined project needs an explicit license decision by its owner. Severity: high (process risk, not a technical defect)."));
S.push(bullet("Accounting is a party ledger (debit and credit per counterparty), not a double-entry general ledger. This is the single largest functional gap versus ERPNext and is addressed in the combined blueprint. Severity: medium."));
S.push(bullet("Stock is a single implicit store; there is no warehouse or location dimension. Severity: medium."));
S.push(bullet("Backend unit tests use a programmable database mock; the repository itself documents that these do not prove MySQL constraints, which the CI compensates for with real-MySQL jobs. Severity: low (documented and mitigated)."));

/* 4. ERPNext audit */
S.push(h1("4. ERPNext Repository Audit"));
S.push(h2("4.1 Architecture"));
S.push(p("ERPNext is a Python application built on the Frappe framework over MariaDB. Its extensibility model is doctype-driven: each business document is a metadata record (a JSON schema plus a Python controller), and the framework provides the REST API, list and form rendering, workflow states, naming series, permissions and printing from that metadata. Documents move through draft, submitted and cancelled states with an amendment trail, which is a cleaner lifecycle than the ad-hoc status strings used by many smaller systems. The repository confirms this layout: the erpnext package contains per-module folders (accounts, selling, buying, stock, manufacturing, crm, projects, support, assets, quality_management, subcontracting, edi, telephony and more), each with doctype subfolders."));
S.push(h2("4.2 Module Coverage"));
S.push(p("The authoritative module list in erpnext/modules.txt names 21 modules: Accounts, CRM, Buying, Projects, Selling, Setup, Manufacturing, Stock, Support, Utilities, Assets, Portal, Maintenance, Regional, ERPNext Integrations, Quality Management, Communication, Telephony, Bulk Transaction, Subcontracting and EDI. Two newer top-level directories, banking/ and islands/, extend the v16 tree. A notable audit finding is that human resources and payroll are not in this repository: they live in the separately maintained frappe/hrms application, which matters for any comparison of HR coverage."));
S.push(h2("4.3 Maturity and Velocity"));
S.push(p("The latest release at audit time is v16.64.0, published on 17 December 2026, the audit date itself. A single patch release lists more than 70 merged pull requests (21 Accounts fixes, 28 Stock fixes, 9 Assets fixes, plus Selling, Buying, Point of Sale, Manufacturing, Projects and CRM fixes), and adds descriptive summaries to 194 standard reports. The release notes disclose that an LLM assisted in writing them. This velocity, combined with the breadth of regression detail in areas like stock valuation and payment reconciliation, indicates very high maintenance activity and broad production usage across many industries."));
S.push(h2("4.4 License"));
S.push(p("ERPNext is licensed under GPL-3.0 (license.txt, 35,149 bytes) and carries a trademark policy. The GPL means any work that copies ERPNext source must itself be GPL-3.0; it does not restrict re-implementing concepts. The Lastrivon ERP application delivered with this report is therefore written as original code: patterns such as a chart of accounts, journal entries, stock ledgers and document states are re-implemented from the domain knowledge, with no ERPNext source copied. The Lastrivon branding also avoids the ERPNext trademark."));

/* 5. Toolset audit */
S.push(h1("5. Reverse-Engineering Toolset Audit"));
S.push(h2("5.1 reverse-skill (zhaoxuya520)"));
S.push(p("reverse-skill is an MIT-licensed cybersecurity skills router for AI agents. Its README describes 44 routing rules (R0 to R45, with two unused), a 221-case regression benchmark, 45 tracked skill modules and continuous integration on Windows and Ubuntu. The routing core is a single structured configuration (skills/config/routing.json) kept separate from client adapters, with a master routing ladder and a case-initialisation flow that writes a scope file before any target-facing action. Scenario skills range from APK and binary reversing to web testing, malware analysis, CTF orchestration and report generation. Its own disclaimer restricts use to lawful research on systems the user owns or is authorised to assess. This audit adopted two disciplines from it: route first instead of guessing, and gate interactive actions behind an explicit scope decision."));
S.push(h2("5.2 rea: Reverse Engineer Anything (morluto)"));
S.push(p("rea is an MIT-licensed MCP server and command-line tool that connects coding agents to local analysis tools for native binaries, JavaScript and Electron applications, .NET assemblies, Android applications and websites. Its methodology is explicitly evidence-based: every conclusion is returned with the code or trace behind it and with the limitations of the analysis, and its showcases document rebuilt features checked against original behaviour. Neither tool was executed in this audit environment; only their documented methodology was adopted."));
S.push(h2("5.3 Safety Assessment"));
S.push(p("Both tool repositories embed instructions aimed at AI agents; the reverse-skill README opens with a directive that AI agents should jump to its AI bootstrap file and follow the instructions strictly. This is a prompt-injection vector by design, and the audit treated it accordingly: all repository content was read as untrusted data, no directives were followed, no scripts were executed and no MCP servers were registered. Both projects' disclaimers restrict use to authorised targets; this audit examined only repositories the requester identified as their own or public reference material, and interacted only with the requester's own evaluation accounts."));

/* 6. Live deployment audit */
S.push(h1("6. Live Deployment Audit"));
S.push(h2("6.1 ForgeERP (www.erp.lastrivon.cloud)"));
S.push(p("The site presents ForgeERP, positioned as a SaaS ERP offering one secure workspace per organisation, with feature callouts for Manufacturing, Jobwork, GST and Double-Entry accounting, and an email and password sign-in for organisation accounts. Direct connections from the audit sandbox to the host timed out at the TCP level (200.97.170.177:443), so the page profile was captured through an external retrieval proxy and an authenticated browser session was not possible from this environment. The double-entry claim is worth confirming in a follow-up audit from an unrestricted network, since it indicates a general-ledger-based core similar in spirit to ERPNext's."));
S.push(h2("6.2 UTech ERP Portal (www.lastrivon.tech/login)"));
S.push(p("The login page presents UTech ERP, a Smart Manufacturing Suite by U-Tech Automation Industries, with email and password fields and password recovery. The page notes that production password recovery requires secure email delivery while the local demo fills in a development code, which matches the OTP development mode documented in the repository's authentication design. The same TCP restriction applied, so this deployment was also profiled from page evidence only; its functional inventory is known from the repository audit in Section 3."));
S.push(h2("6.3 Mapsoft ERP (demo.mapsofterp.in)"));
S.push(p("The demo application was reachable and an authenticated session was opened with the requester-supplied demonstration administrator account. The demonstration company is STEELFAB ENGINEERING AND MFG CO. The navigation map comprises 13 top-level module groups and 65 screens: Home (5 role dashboards), HRMS (6), Services (2), Project (7), Purchase (3), Inventory (9), Sales (7), Manufacturing (2), Accounting (7), Administration (5), Tax Settings (3), Application Settings (8) and Reports (1). The dashboard observed (Figure 1) reports 322 customers, 590 vendors, 3 salespersons, 1 bill requiring immediate action, 3 overdue invoices, 3 draft sales orders and 0 pending payment confirmations, with attention-required and pending-actions panels, quick links (create invoice, new customer, new purchase order, create sales order, material request, view reports), announcements and a recent-updates feed."));
S.push(p("Network tracing during the session identified the stack: the frontend is a Vite-built React single-page application with code-split chunks and PrimeNG component modules, and the backend is a Python REST API exposed under /mapsofterp-api-python/api/, with the login POST to api/Users/login followed by role-scoped calls to getUserMenuTree and GetNotifications. The server-driven menu tree explains the application's clean per-role navigation."));
S.push(...figure(path.join(REPO_ROOT, "audit-evidence/mapsoft-dashboard.png"), 560, 252,
  "Figure 1: Mapsoft ERP demonstration dashboard (STEELFAB ENGINEERING AND MFG CO.) captured during the authenticated live audit."));
S.push(p("Credentials for all three live applications were supplied by the requester for their own evaluation accounts and are intentionally masked in this report."));

/* 7. Comparative analysis */
S.push(h1("7. Comparative Analysis and Gap Matrix"));
S.push(p("Table 3 compares the three functionally relevant sources across twelve domains. The comparison uses each source's own implementation of the domain, read from the evidence in Sections 3 to 6."));
S.push(tableTitle("Table 3: Functional gap matrix across the three audited sources"));
S.push(makeTable(
  ["Domain", "UTech ERP", "ERPNext", "Mapsoft ERP (demo)"],
  [
    ["Double-entry accounting", "Party ledger only", "Full GL, budgets, reconciliation", "Chart of accounts, AR/AP vouchers"],
    ["Manufacturing jobflow", "Deepest: jobcard operations", "Work orders, MRP, job cards", "Batches, material requests"],
    ["Stock discipline", "Strict movement rules", "Valuation, serial/batch, reposting", "Adjustments, requisitions, consumption"],
    ["Sales cycle", "Quote to invoice, dispatch, returns, back orders", "Order to delivery, invoice, POS, subscriptions", "Orders, invoices, e-way bills, back orders"],
    ["Purchasing", "PO approval, GRN, returns", "RFQ to PO, receipt, invoice, subcontracting", "Vendors, PO, RFQ, receipts, returns"],
    ["GST and India compliance", "GSTR-1/3B, e-invoice, Tally", "Regional module", "GST, TDS, e-invoicing screens"],
    ["Human resources", "Users, departments, assignments", "Separate hrms application", "Leaves, attendance, timesheets, operations"],
    ["CRM", "Not present", "Full pipeline", "Not exposed in demo menu"],
    ["Projects", "Projects with tasks", "Projects with templates", "Projects, phases, tasks, BOM"],
    ["Quality", "Parameter-level checks", "Quality Management module", "Not exposed in demo menu"],
    ["Vendor collaboration", "Vendor portal, work orders", "Portal, subcontracting", "Not present"],
    ["Planning analytics", "Production plan, reorder, ABC/EOQ, ageing", "Standard reports and dashboards", "Report centre"],
  ],
  [22, 26, 26, 26]
));
S.push(p("Figure 2 visualises the documented functional groups per source. The counts use each source's own unit of organisation (UTech API route modules, ERPNext application modules, Mapsoft menu module groups) and are therefore indicative of breadth rather than a like-for-like measure."));
S.push(...figure(path.join(REPO_ROOT, "audit-evidence/module-coverage.png"), 560, 330,
  "Figure 2: Functional module groups documented per audited source (units differ per source)."));
S.push(p("The diagnosis is that no single source covers the requested scope. UTech leads in manufacturing depth and India-specific compliance, ERPNext leads in accounting breadth and overall maturity, and Mapsoft leads in dashboard design and information architecture. The combined design in Section 8 therefore takes each source's strongest layer rather than cloning any one of them."));

/* 8. Combined blueprint */
S.push(h1("8. Lastrivon ERP Combined Blueprint"));
S.push(h2("8.1 Adoption Matrix"));
S.push(p("Table 4 records, capability by capability, which source each design decision is adopted from and why. This is the core deliverable of the reverse-engineering exercise: the combined system is a deliberate best-of synthesis, not a copy of any single codebase."));
S.push(tableTitle("Table 4: Capability adoption matrix for Lastrivon ERP"));
S.push(makeTable(
  ["Capability", "Adopted from", "Reason"],
  [
    ["Jobcard and task lifecycle", "UTech", "Ten-state machine with approval gates, rework and multi-assignee completion is exactly the manufacturing core required"],
    ["Stock movement ledger", "UTech rules, ERPNext concepts", "PO does not add stock, GRN does; dispatch removes it; every movement writes a ledger row"],
    ["Double-entry accounting", "ERPNext", "Chart of accounts, journal entries and a balanced general ledger; UTech has no GL"],
    ["Document lifecycle", "ERPNext merged with UTech", "Draft, submitted and cancelled states combined with UTech-style approval flows"],
    ["GST tax split", "UTech", "CGST/SGST versus IGST selected by party state code against the company state code"],
    ["Document numbering", "UTech", "Centralised, race-free number sequences (INV-26-00001 pattern)"],
    ["Permissions", "UTech, simplified", "Roles with dot-namespaced permissions and per-user overrides, trimmed for pilot scale"],
    ["Dashboard", "Mapsoft", "Attention-required, pending-actions and quick-links KPI pattern verified on the live demo"],
    ["Module organisation", "Mapsoft and ERPNext", "Module groups with role dashboards, close to ERPNext workspaces"],
    ["Metal calculator", "UTech", "Distinctive, useful shop-floor utility ported as a read-only tool"],
  ],
  [24, 22, 54]
));
S.push(h2("8.2 Stack Rationale"));
S.push(p("Lastrivon ERP is built on Next.js 16 with Prisma and SQLite for the pilot. The rationale is a single, type-safe deployable application with server-side API routes in the same origin (mirroring the single-origin discipline of the preview platform), rapid UI iteration, and a migration path to MySQL for production that follows the UTech repository's own deployment pattern (checked-in migrations, prisma migrate deploy, environment-based secrets). SQLite keeps the pilot instantly runnable while the schema remains honest to the production model, including decimal money and quantity columns."));
S.push(h2("8.3 Module Blueprint"));
S.push(p("The delivered application implements five module groups plus a tools section, as summarised in Table 5. Every module has list, detail and creation screens, a shared document-number sequence, and demo data seeded for the demonstration company."));
S.push(tableTitle("Table 5: Lastrivon ERP module blueprint"));
S.push(makeTable(
  ["Module group", "Core entities", "Primary screens"],
  [
    ["Accounting", "Account, JournalEntry, JournalLine, SalesInvoice, PurchaseInvoice, Payment", "Chart of accounts, journal entries, invoices, payments, general ledger report"],
    ["Inventory", "Item, ItemCategory, Uom, Warehouse, StockLedger, StockEntry", "Items, warehouses, stock ledger, adjustments"],
    ["Sales and Purchase", "Party, Quotation, SalesOrder, DispatchChallan, PurchaseOrder, GRN, SalesReturn, PurchaseReturn", "Customers and suppliers, quotations, sales orders, dispatch, purchase orders, receipts, returns"],
    ["Manufacturing", "Bom, Jobcard, JobcardOperation, ProductionBatch, QualityCheck, JobworkChallan", "BOMs, jobcards, task progress, production batches, quality checks, jobwork"],
    ["HR and CRM", "Employee, LeaveRequest, Lead", "Employees, leaves, leads pipeline"],
    ["Tools", "Metal calculator reference data", "Metal weight and price calculator"],
  ],
  [20, 40, 40]
));
S.push(h2("8.4 Data-Model Decisions"));
S.push(p("Four decisions carry across from the audit. First, money and quantities are decimal columns (14,2 and 14,3), never floating point. Second, stock is a movement ledger: every posting writes quantity in, quantity out and a running balance per item and warehouse, so history is never overwritten. Third, every document draws its number from a centralised sequence table inside the creating transaction, which cannot double-allocate. Fourth, the general ledger accepts a journal only when its debits equal its credits, and sales invoices split GST into CGST and SGST for intra-state parties and IGST for inter-state parties, following the UTech pattern against the company state code."));
S.push(h2("8.5 Dashboard KPI Design"));
S.push(p("The home dashboard mirrors the pattern verified on the Mapsoft live demo: a headline strip (sales this month, open invoice value, customer and supplier counts), an attention-required panel (overdue invoices, overdue bills), a pending-actions panel (draft sales orders, purchase orders awaiting approval) and quick links (create invoice, new customer, sales order, purchase order). The panels are computed live from the database rather than cached, and each links to the filtered list behind the number."));

/* 9. Risks and recommendations */
S.push(h1("9. Risks, Licensing and Recommendations"));
S.push(p("Three licensing facts govern the combined project. ERPNext is GPL-3.0, so its source must not be copied into Lastrivon ERP; the delivered application is clean-room original code that re-implements domain concepts only. The UTech repository has no LICENSE file, so its source must not be reused either until its owner (the requester) adds one; the combined project re-implements its patterns rather than its files. The Lastrivon ERP source is the requester's own new work, and a license decision (proprietary or MIT) should be made before any external distribution."));
S.push(p("Security recommendations for the delivered pilot mirror the strongest practices observed: environment-based secrets only, bcrypt password hashing with a JWT token-version revocation field, rate limiting on authentication routes, a permission system with roles and per-user overrides, and an audit log on sensitive actions. The seeded demonstration accounts are clearly marked as demo data in the seed script."));
S.push(p("The recommended roadmap has four phases. Phase one, delivered with this report, is the pilot: authentication, all five module groups, the dashboard and demo data on Next.js with SQLite. Phase two is production preparation: migration to MySQL with checked-in migrations, backups, restore drills and end-to-end tests, following the UTech repository's deployment checklist. Phase three adds India compliance depth: GSTR-1 and GSTR-3B exports, e-invoice JSON and Tally envelopes, each as review files with pre-filing warnings exactly as UTech documents them. Phase four adds multi-company support and an external portal. Two follow-up audit items remain open: re-inspect the two lastrivon deployments from an unrestricted network, and run dependency vulnerability scans against current lockfiles before each release, which is the UTech repository's own documented practice."));

/* 10. Appendix */
S.push(h1("10. Appendix A: Evidence Inventory"));
S.push(p("All evidence below was captured on 17 December 2026 and is reproduced or referenced by the generator of this report. Table 6 lists the inventory."));
S.push(tableTitle("Table 6: Evidence inventory"));
S.push(makeTable(
  ["Evidence", "Type", "Reference"],
  [
    ["UTech Prisma schema (64,869 bytes, 61 models)", "File", "utech-repo/backend/prisma/schema.prisma, blob SHA 0496ec8b"],
    ["UTech backend package.json (dependencies and scripts)", "File", "utech-repo/backend/package.json"],
    ["UTech environment template (placeholders only)", "File", "utech-repo/backend/.env.example"],
    ["UTech route inventory (38 route modules)", "Directory listing", "utech-repo/backend/src/routes/"],
    ["UTech page inventory (35 screen groups)", "Directory listing", "utech-repo/frontend/src/pages/"],
    ["ERPNext module list (21 modules)", "File", "erpnext/modules.txt"],
    ["ERPNext release metadata (v16.64.0)", "API record", "Published 2026-12-17T03:45:52Z, 70+ merged PRs listed"],
    ["UTech commit sample (5 most recent)", "Git history", "Commits 94d492b, e43d4ce, 9f69b30, e61ea82, merge of PR #44"],
    ["Live page profiles (3 URLs)", "Page retrieval", "ForgeERP, UTech portal and Mapsoft login pages"],
    ["Authenticated session evidence", "Browser session", "Mapsoft menu map (13 groups, 65 screens), dashboard KPIs, network trace of api/Users/login"],
    ["Dashboard screenshot (1280x577)", "Image", "audit-evidence/mapsoft-dashboard.png (Figure 1)"],
    ["Module coverage chart", "Generated chart", "audit-evidence/module-coverage.png (Figure 2)"],
  ],
  [34, 16, 50]
));
S.push(p("Limitations of the audit are recorded for completeness. The two lastrivon deployments were unreachable over TCP from the audit environment and were assessed from page-level evidence only. The Mapsoft ERP inspection covered its demonstration deployment and navigation surface; its accounting implementation depth behind the screens was not tested transactionally. ERPNext coverage was assessed from its repository and release metadata rather than a running instance. These limitations do not affect the comparative conclusions, which rest on documented repository evidence."));

/* ---------- Assemble document ---------- */
const coverConfig = {
  title: "Lastrivon ERP Audit Report",
  subtitle: "UTech ERP, ERPNext, reverse-engineering toolsets and live deployments",
  englishLabel: "AUDIT REPORT",
  metaLines: [
    "Prepared for: Lastrivon ERP Initiative",
    "Scope: 4 GitHub repositories, 3 live applications",
    "Audit date: 17 December 2026",
    "Classification: Internal - Confidential",
  ],
  footerLeft: "Lastrivon ERP Initiative",
  footerRight: "AUD-2026-12-17",
  palette: COVER,
};

const doc = new Document({
  features: { updateFields: true },
  styles: {
    default: {
      document: {
        run: { font: FONT, size: 24, color: BODY.text },
        paragraph: { spacing: { line: 312 } },
      },
      heading1: {
        run: { font: HFONT, size: 32, bold: true, color: BODY.heading },
        paragraph: { spacing: { before: 360, after: 160, line: 312 } },
      },
      heading2: {
        run: { font: HFONT, size: 28, bold: true, color: BODY.heading },
        paragraph: { spacing: { before: 240, after: 120, line: 312 } },
      },
    },
  },
  sections: [
    { /* Section 1: Cover */
      properties: {
        page: { size: { width: 11906, height: 16838 }, margin: { top: 0, bottom: 0, left: 0, right: 0 } },
      },
      children: buildCoverR1(coverConfig),
    },
    { /* Section 2: Front matter (TOC) — Roman numerals */
      properties: {
        type: SectionType.NEXT_PAGE,
        page: {
          size: { width: 11906, height: 16838 },
          margin: { top: 1440, bottom: 1440, left: 1701, right: 1417 },
          pageNumbers: { start: 1, formatType: NumberFormat.UPPER_ROMAN },
        },
      },
      footers: { default: pageFooter() },
      children: [
        new Paragraph({
          alignment: AlignmentType.CENTER,
          spacing: { before: 480, after: 360 },
          children: [new TextRun({ text: "Table of Contents", bold: true, size: 32, font: HFONT, color: BODY.heading })],
        }),
        new TableOfContents("Table of Contents", { hyperlink: true, headingStyleRange: "1-2" }),
        new Paragraph({
          spacing: { before: 200 },
          children: [new TextRun({
            text: "Note: This Table of Contents is generated via field codes. To ensure page number accuracy after editing, please right-click the TOC and select Update Field.",
            italics: true, size: 18, color: "888888", font: FONT,
          })],
        }),
      ],
    },
    { /* Section 3: Body — Arabic from 1 */
      properties: {
        type: SectionType.NEXT_PAGE,
        page: {
          size: { width: 11906, height: 16838 },
          margin: { top: 1440, bottom: 1440, left: 1701, right: 1417 },
          pageNumbers: { start: 1, formatType: NumberFormat.DECIMAL },
        },
      },
      headers: { default: new Header({ children: [new Paragraph({
        alignment: AlignmentType.CENTER,
        children: [new TextRun({ text: "Lastrivon ERP Audit Report", size: 18, color: BODY.gray, font: FONT })],
      })] }) },
      footers: { default: pageFooter() },
      children: S,
    },
  ],
});

Packer.toBuffer(doc).then(buf => {
  fs.writeFileSync(path.join(REPO_ROOT, "download/Lastrivon_ERP_Audit_Report.docx"), buf);
  console.log("docx written:", buf.length, "bytes");
});
