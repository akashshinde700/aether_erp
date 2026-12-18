// Generate a reviewable Hindi narration/evidence skeleton from the source and crawls.
// It is NOT approved narration and MUST NOT be rendered before mutation evidence and
// human script/voice approval are recorded in the verification register.
import fs from "node:fs";
import path from "node:path";
const root = path.resolve(import.meta.dirname, "../..");
const dir = (p) => path.join(root, p);
const source = JSON.parse(fs.readFileSync(dir("training-video/source-inventory.json"), "utf8"));
const coverage = JSON.parse(fs.readFileSync(dir("training-video/plan/route-coverage.json"), "utf8"));
const map = JSON.parse(fs.readFileSync(dir("training-video/plan/route-map.json"), "utf8"));
const ui = JSON.parse(fs.readFileSync(dir("training-video/evidence/ui-inventory.readonly.json"), "utf8"));
const details = JSON.parse(fs.readFileSync(dir("training-video/evidence/detail-inventory.readonly.json"), "utf8"));
const roleMatrix = JSON.parse(fs.readFileSync(dir("training-video/evidence/role-matrix.source.json"), "utf8"));
const usageByRoute = new Map();
for (const u of source.componentUsage || []) {
  if (!usageByRoute.has(u.route)) usageByRoute.set(u.route, []);
  usageByRoute.get(u.route).push(u);
}
const detailByTemplate = new Map(details.results.map((r) => [r.template, r]));
const hindi = {
  "/": "यह Lastrivon Aether ERP की प्रशिक्षण फ़िल्म है। हम वास्तविक स्क्रीन पर हर ज़रूरी काम देखेंगे, और जहाँ कोई सुविधा अधूरी है वहाँ साफ़ बताएँगे।",
  "/login": "लॉगिन स्क्रीन पर ईमेल और पासवर्ड डालकर सही role से प्रवेश करें। गलत पासवर्ड का message भी दिखाएँगे; वास्तविक पासवर्ड वीडियो में नहीं दिखाएँगे।",
  "/home": "Dashboard पर आज का काम, लंबित approvals और ध्यान देने योग्य records देखें। ये संख्याएँ demo data हैं, हर कंपनी की नहीं।",
  "/offline": "Offline screen की सीमा समझें: private ERP pages अपने आप save नहीं होते और financial या inventory बदलाव offline queue में नहीं जाते। बदलाव तभी माना जाएगा जब server पुष्टि करे।",
  "/my-work": "My Work से अपनी भूमिका के अनुसार pending tasks खोलें। दूसरे role के tasks यहाँ दिखने की उम्मीद नहीं है।",
  "/my-projects": "My Projects में अपने assigned projects और उनकी स्थिति देखें। Assignment बदलने पर यहाँ क्या बदलता है, उसे demo record से जाँचेंगे।",
  "/notifications": "Notifications में latest activity देखें। notification दिखना ही underlying transaction पूरा होने का प्रमाण नहीं है; linked record भी खोलेंगे। Offline Mark read/all में पढ़ा हुआ दिखना server save का proof नहीं है; reload पर unread वापस आता है—यह incomplete-as-wired limitation है।",
  "/settings": "Settings में company profile और users की जानकारी है। Required company name, GSTIN और address fields समझाएँगे; save के बाद profile दोबारा खोलकर जाँचेंगे।",
  "/settings/numbering": "Numbering settings से document prefix और sequence समझें। नया number बनाने से पहले existing records पर असर जाँचेंगे।",
  "/users": "Users & Roles में user बनाते समय name, email, role और password चाहिए। VENDOR के लिए supplier party ज़रूरी है। access revoke करने के बाद उसी user से login करके effect दिखाएँगे।",
  "/parties": "Parties list में customer और supplier खोजें। Search और CSV export दिखाएँगे; exported file खोलकर columns मिलाएँगे।",
  "/parties/new": "नया party बनाते समय name required है। Type, GSTIN, state code, contact, address, credit limit और credit days भरें। invalid GSTIN या duplicate data का validation भी जाँचेंगे।",
  "/parties/[id]": "Party detail में contact, outstanding और linked documents देखें। list की totals को detail से मिलाएँगे।",
  "/items": "Items list में item code, type, UOM और rates देखें। raw material, consumable और finished goods का अंतर उदाहरण से समझाएँगे।",
  "/items/new": "Item बनाते समय name ज़रूरी है; code, type, category, UOM, HSN, GST, purchase/sale rate, minimum stock और weight भरें। negative या invalid quantity validation दिखाएँगे।",
  "/items/[id]": "Item detail में master data बदलकर save करें और दोबारा खोलकर पुष्टि करें। stock पर उसका असर अलग ledger में दिखाएँगे।",
  "/tools/metal-calculator": "Metal Calculator में shape, metal, quantity और dimensions चुनकर weight तथा price calculate करें। input बदलने पर result बदलना स्क्रीन पर दिखाएँगे।",
  "/warehouses": "Warehouses physical stock locations हैं। हर warehouse का quantity on hand और movements देखें।",
  "/warehouses/new": "नया warehouse बनाने के लिए unique code और name चाहिए। duplicate code का error दिखाकर valid record save करेंगे।",
  "/stock": "Stock Ledger में item और warehouse filter लगाएँ। हर movement के qty-in, qty-out और running balance को transaction से मिलाएँगे।",
  "/stock-entries": "Stock Entries list opening balance और manual adjustment दिखाती है। posted और draft status में अंतर समझाएँगे।",
  "/stock-entries/new": "Stock Entry में warehouse, type, date और item lines भरें। positive quantity stock IN और negative quantity stock OUT है; पहले insufficient-stock error दिखाएँगे।",
  "/stock-entries/[id]": "Draft stock entry खोलकर lines जाँचें, फिर Post to ledger दबाएँ। उसके बाद Stock Ledger में वही quantities और running balance दिखाएँगे।",
  "/leads": "Leads list से sales opportunity और source देखें। status change के बाद list update जाँचेंगे।",
  "/leads/new": "Lead बनाते समय contact name required है। company, email, phone, source और opportunity value भरकर save के बाद record खोजेंगे।",
  "/quotations": "Quotations list में customer, value और status देखें। CSV export खोलकर data मिलाएँगे।",
  "/quotations/new": "Quotation में customer, date, valid-till और item lines भरें। quantity/rate बदलने पर totals देखें; नया quotation SENT status से शुरू होता है, यह record में पुष्टि करेंगे।",
  "/quotations/[id]": "Quotation detail में lines, tax और total जाँचें। Convert to Sales Order दबाने के बाद नया CONFIRMED sales order खोलकर link दिखाएँगे।",
  "/quotations/[id]/print": "Quotation print preview खोलें। browser print dialog में Save as PDF चुनकर actual PDF बनाते और खोलते दिखाएँगे; केवल button click पर्याप्त नहीं।",
  "/sales-orders": "Sales Orders list में direct DRAFT orders और quotation से बने CONFIRMED orders का अंतर समझाएँगे।",
  "/sales-orders/new": "Direct sales order बनाते समय customer, date और item lines भरें। save के बाद DRAFT status दिखाएँगे।",
  "/sales-orders/[id]": "Sales order detail में Confirm और Start Processing actions role के अनुसार दिखाएँगे। हर action के बाद status और linked records दोबारा खोलेंगे।",
  "/back-orders": "Back Orders under-dispatch से बने shortfall दिखाते हैं। quantity और source sales order मिलाएँगे। current Edit save limitation को source के अनुसार अधूरा बताएँगे, जब तक mutation test अलग result न दे।",
  "/invoices": "Invoices list में DRAFT और ISSUED status, total और outstanding देखें। filters और export दिखाएँगे।",
  "/invoices/new": "Invoice में Bill To, transaction/Jobcard/Inward link, due date और item lines भरें। discount, GST और total की गणना स्क्रीन पर समझाएँगे।",
  "/invoices/[id]": "Draft invoice की lines जाँचकर Issue Invoice करें। उसके बाद invoice journal और status दिखाएँगे। payment amount outstanding से अधिक डालकर validation भी दिखाएँगे।",
  "/invoices/[id]/print": "Invoice print preview में company, Bill To, GST और totals जाँचें। print dialog से PDF save करके file खोलेंगे। E-invoice JSON export government IRN generation नहीं है—यह सीमा स्पष्ट बताएँगे।",
  "/dispatch": "Dispatch list में vehicle, party और status देखें। stock OUT होने वाले और delivered records में अंतर समझाएँगे।",
  "/dispatch/new": "Dispatch challan में Outward Party, optional sales order/invoice, vehicle और item quantities भरें। Outward Party और Bill To अलग हो सकते हैं; linked transaction के लिए matching Jobcard/Inward ज़रूरी है।",
  "/dispatch/[id]": "Dispatch detail पर Dispatch (stock OUT), Mark delivered और Cancel actions role के अनुसार दिखाएँगे। stock ledger में एक ही बार OUT होने की पुष्टि करेंगे।",
  "/payments": "Payments list में customer receipt, invoice allocation और outstanding effect देखें।",
  "/payments/new": "Payment बनाते समय party, date, amount, mode और reference भरें। allocation और excess-payment validation दिखाएँगे; save के बाद invoice outstanding घटता दिखाएँगे।",
  "/sales-returns": "Sales Returns list source invoice, returned quantity और processing status दिखाती है।",
  "/sales-returns/new": "Return source invoice से item, rate, GST और warehouse अपने आप लेते हैं। returned quantity cumulative limit से अधिक न हो—error दिखाकर valid return save करेंगे।",
  "/sales-returns/[id]": "Draft return जाँचकर Process (restore stock IN) करें। invoice outstanding, journal और stock ledger में resulting changes दिखाएँगे।",
  "/credit-notes": "Credit & Debit Notes में party, amount, reference और reason भरें। manual note balanced journal post करता है; save के बाद journal और party ledger दिखाएँगे।",
  "/purchase-suggestions": "Purchase Suggestions stock minimum और demand के आधार पर खरीद सुझाव दिखाते हैं। suggestion को PO में बदलने से पहले quantities जाँचेंगे।",
  "/purchase-orders": "Purchase Orders list supplier, value और approval status दिखाती है। pending, approved और rejected records में अंतर समझाएँगे।",
  "/purchase-orders/new": "PO में supplier, dates और item lines भरें। save के बाद Submit for approval करें; Approve या Reject का effect detail और Approvals screen पर दिखाएँगे।",
  "/purchase-orders/[id]": "PO detail में lines और totals जाँचें। role के अनुसार Submit, Approve या Reject करें और हर बार resulting status दिखाएँगे।",
  "/approvals": "Approvals queue में pending documents खोलें। Approve/Reject दबाने के बाद queue से हटना और document status बदलना दोनों दिखाएँगे।",
  "/grn": "GRN list supplier receipt और QC status दिखाती है। PO-linked और vendor-delivery GRN में अंतर समझाएँगे।",
  "/grn/new": "GRN में supplier, receipt date, optional PO और received item lines भरें। receipt create होने के बाद acceptance अलग step है, यह दिखाएँगे।",
  "/grn/[id]": "GRN acceptance line-wise होती है। accepted quantity stock/journal में जाती है; rejected quantity के लिए reason चाहिए और वह available stock में नहीं जाती। Fresh disposable उदाहरण में 4 received में से 1 accepted और 3 quarantined का related-data evidence है; over-quantity और missing-reason guards भी verified हैं। Current button Post line-wise QC दिखाएँगे; अन्य PO/role cases अभी review pending हैं।",
  "/vendor-bills": "Vendor Bills list supplier invoice, returns और net outstanding दिखाती है।",
  "/vendor-bills/new": "Vendor Bill में supplier, bill/due dates और charges भरें। Link GRN में केवल eligible accepted GRN options दिखेंगे; supplier और GRN match न होने का validation दिखाएँगे।",
  "/vendor-bills/[id]": "Vendor Bill detail पर Post to ledger, Record payment और Cancel bill actions दिखाएँगे। हर action के बाद payable और journal जाँचेंगे।",
  "/purchase-returns": "Purchase Returns list vendor, source bill/GRN और status दिखाती है।",
  "/purchase-returns/new": "Purchase Return source document से rate, GST और warehouse derive करता है। cumulative return limit से अधिक quantity का error दिखाएँगे।",
  "/purchase-returns/[id]": "Draft purchase return Process करने पर stock OUT, payable और journal बदलाव दिखाएँगे।",
  "/boms": "Bills of Material list finished item और components दिखाती है। CSV export खोलेंगे।",
  "/boms/new": "BOM में finished item चुनकर हर component और qty per unit भरें। कम से कम एक valid component line चाहिए; validation दिखाएँगे।",
  "/boms/[id]": "BOM detail में component explosion समझाएँगे। production batch इसी BOM से material requirement लेता है।",
  "/jobcards": "Jobcards list project, description, quantity, operator और status दिखाती है।",
  "/jobcards/new": "Jobcard में description, quantity, dates, operator, project engineer और operation rows भरें। linked jobwork transaction हो तो Inward ID और original party preserve होगी।",
  "/jobcards/[id]": "Jobcard detail पर Start jobcard और project completion actions दिखाएँगे। operations, drawing assignments और status history भी खोलेंगे।",
  "/jobcards/[id]/print": "Jobcard print preview से operations और instructions जाँचें, फिर actual PDF save करके खोलें।",
  "/issue-slips": "Issue Slips list warehouse, bay, jobcard और consumption status दिखाती है।",
  "/issue-slips/new": "Issue Slip में source warehouse, bay, jobcard/BOM और material quantities भरें। available stock से अधिक issue करने का error दिखाएँगे।",
  "/issue-slips/[id]": "Mark consumed at bay दबाने से पहले issued और consumed quantities देखें। action के बाद stock ledger और jobcard consumption मिलाएँगे।",
  "/production": "Production list planned, produced, good और scrap quantities दिखाती है।",
  "/production/new": "Production batch में finished item, BOM, jobcard, planned quantity और target warehouse चुनें। material lines actual consumption के लिए बाद में भरी जाती हैं।",
  "/production/[id]": "Completion पर actual leaf-material consumption और variance reason चाहिए। केवल Good output finished stock में जाएगा; rejected/scrap quantity और variance भी दिखाएँगे।",
  "/quality": "Quality list source document, parameters और overall result दिखाती है।",
  "/quality/new": "Quality check में valid production/GRN source चुनें। हर parameter के expected, actual और PASS/FAIL result भरें; overall result derived होता है।",
  "/quality/[id]": "Quality detail में हर parameter और overall PASS/FAIL देखें। failed result का linked production या GRN पर असर दिखाएँगे।",
  "/quality/[id]/print": "Quality certificate print preview खोलकर parameters और result जाँचें; Save as PDF से actual file बनाएँगे।",
  "/jobwork": "Legacy Jobwork challans vendor को भेजे material और return status दिखाते हैं। new Inward/Outward flow से अंतर समझाएँगे।",
  "/jobwork/new": "Legacy jobwork में vendor, source warehouse और item quantities भरें। available stock से अधिक भेजने पर insufficient-stock error दिखाएँगे।",
  "/jobwork/[id]": "Jobwork detail में sent, returned और pending quantities देखें। return या rejection का stock और credit-note effect जाँचेंगे।",
  "/jobwork-transactions": "Inward/Outward transactions material owner, dispatch customer और Bill To customer को अलग रखते हैं। linked pending records filters से देखें।",
  "/jobwork-transactions/new": "Transaction बनाते समय Inward Party, Outward Party और Bill To Party अलग-अलग चुनकर दिखाएँगे। three parties same होना ज़रूरी नहीं।",
  "/jobwork-transactions/[id]": "Transaction detail में Inward, Jobcard, Dispatch और Invoice links खोलेंगे। Bill To Shift केवल future invoices पर असर करता है; existing finalized invoice नहीं बदलता।",
  "/customer-material": "Customer Material में IN, OUT और RETURN movements देखें। linked balance exact Inward ID, Jobcard, Material ID और Lot/Batch से track होता है, केवल party name से नहीं।",
  "/customer-material/new": "Customer material IN record करें, फिर उसी exact Inward ID के विरुद्ध OUT/RETURN करें। wrong link या excess quantity validation दिखाएँगे।",
  "/vendor-work-orders": "Vendor Work Orders में ordered, sent, accepted, rejected और delivery quantities देखें।",
  "/vendor-work-orders/new": "Vendor Work Order में supplier, jobcard/drawing, responsible department और item lines भरें। partial material issue बाद में होगी।",
  "/vendor-work-orders/[id]": "Vendor work order detail से company-material issue करें। Fresh 4 kg single-line उदाहरण में duplicate, over-issue और repeat guards तथा exactly one stock-out verify हुआ है। Vendor delivery पर pending GRN बनेगा; accepted quantity ही stock में जाएगी। Multi-line, concurrency और अन्य role cases अभी pending हैं।",
  "/vendor-portal": "VENDOR login से portal खोलें और केवल अपने supplier party के records दिखाएँ। Fresh return delivery पर pending GRN बना लेकिन stock post नहीं हुआ; submit के बाद SUBMITTED persist हुआ। Selected VENDOR और PROJECT_ENGINEER denials verified हैं; हर role का review अभी pending है।",
  "/vendor-rejections": "Vendor Rejections में rejected quantity quarantine history में रहती है, available stock नहीं बनती। Fresh QC ने 3 kg का pending rejection बनाया; इस नए record पर disposition अभी pending है। पुराने scoped REWORK/RETURN/SCRAP evidence को हर record/role पर लागू नहीं मानेंगे।",
  "/accounts": "Chart of Accounts में asset, liability, income, expense और equity groups देखें। journal posting इन्हीं accounts पर होती है।",
  "/journals": "Journals list draft/posted status और balanced totals दिखाती है।",
  "/journals/new": "Journal में date, narration और debit/credit lines भरें। unequal debit-credit का validation दिखाकर balanced journal save करेंगे।",
  "/journals/[id]": "Draft journal की lines जाँचकर Post journal करें। General Ledger और Trial Balance में वही posting दिखाएँगे।",
  "/expenses": "Expenses list category, party, amount और tax दिखाती है। export खोलकर totals मिलाएँगे।",
  "/expenses/new": "Expense में date, category, description, amount, tax और Paid by भरें। save के बाद expense account और cash/bank ledger में effect दिखाएँगे।",
  "/employees": "Employees list department, designation और joining details दिखाती है।",
  "/employees/new": "Employee बनाते समय name और join date required हैं। department, designation, contact और salary भरकर save के बाद record जाँचेंगे।",
  "/departments": "Departments org structure और assignment chain का basis हैं। department head और members बदलने का असर अगले demos में दिखाएँगे।",
  "/leaves": "Leave applications और approval status देखें।",
  "/leaves/new": "Leave में employee, from/to dates और reason भरें। invalid date range दिखाकर valid application submit करेंगे; Approve/Reject के बाद status जाँचेंगे।",
  "/machines": "Machines list department और utilization दिखाती है। production analytics से link समझाएँगे।",
  "/machines/new": "Machine बनाते समय code और name required हैं। department चुनकर save के बाद list में record दिखाएँगे।",
  "/processes": "Processes list production operations का master है। jobcard operation rows इसी से चुनी जाती हैं।",
  "/processes/new": "Process code, name और description भरकर नया operation बनाएँ; duplicate code validation दिखाएँगे।",
  "/department": "Department Head login से workload और delegation देखें। drawing pages सही operator को assign करें और disjoint-page validation दिखाएँगे।",
  "/scheduling": "Scheduling screen पर machine/jobcard load और dates देखें। change save करने के बाद same record दोबारा खोलकर पुष्टि करेंगे।",
  "/projects": "Projects screen पर project number, jobcards, progress और completion status देखें। Complete project से पहले pending operations जाँचेंगे।",
  "/analytics/production": "Production Analytics में planned vs produced, scrap, WIP और machine/department load देखें। CSV export खोलेंगे।",
  "/analytics/inventory": "Inventory Analytics में stock value, ABC class, low/out-of-stock signals देखें। figures Stock Ledger से मिलाएँगे।",
  "/analytics/sales": "Sales Analytics में net invoiced revenue, outstanding और returns का असर देखें। taxable value और GST-inclusive revenue का अंतर बताएँगे।",
  "/reports/general-ledger": "General Ledger report में account और date range चुनें। journal posting से opening, debit, credit और closing मिलाएँगे; CSV export खोलेंगे।",
  "/reports/party-ledger": "Party Ledger में customer/supplier चुनकर invoices, receipts, returns और balance मिलाएँगे।",
  "/reports/pnl": "Profit & Loss report में income और expense accounts तथा period totals समझाएँगे। यह demo data पर आधारित है।",
  "/reports/receivables-aging": "Receivables Aging में due date के अनुसार buckets देखें। invoice outstanding से total मिलाएँगे और export दिखाएँगे।",
  "/reports/trial-balance": "Trial Balance में debit और credit totals बराबर होने चाहिए। imbalance हो तो journal posting जाँचने का तरीका दिखाएँगे।",
  "/gst-returns": "GST Returns screen GSTR-3B draft worksheet है। unverified या zero ITC और accountant review warning साफ़ बताएँगे; इसे filed return नहीं कहेंगे।",
  "/hsn-approvals": "HSN Approvals में unknown HSN वाले items और approver action देखें। approval के बाद item master में बदलाव जाँचेंगे।"
};
const generic = (route) => `${route} स्क्रीन खोलकर heading, filters, visible columns और उपलब्ध actions समझाएँगे। कोई mutating action दबाने से पहले और बाद का record दिखाएँगे; अभी यह narration draft है और action evidence pending है।`;
const lines = [];
lines.push("# Lastrivon / Aether ERP — complete Hindi course script (DRAFT)", "", "> **REVIEW COPY — NOT APPROVED FOR RECORDING.** Generated from source routes, read-only UI captures and scoped disposable-DB evidence on 2026-12-18. Bracketed production directions are not spoken. Every action still requires explicit evidence review; a scoped pass does not certify unrelated controls. Target runtime is at least 60 minutes of real demonstration; the current outline has no measured duration.", "", "## Narration style", "", "Natural, simple conversational Hindi; common English ERP terms such as login, dashboard, stock, invoice, approval, GRN, jobcard and export remain in English. Do not read URLs, field metadata or evidence IDs aloud. Show cursor movement, zoom/highlight, validation, common errors, exports and print/PDF output. Never present a toast alone as proof of a data change.", "", "## Voice and release gates", "", "- Audition **brag**, **OmniVoice**, and **voicestudio** with the same Hindi passage; documentation is not proof of naturalness.", "- `voice-00-erp-preview.mp3` is only an old draft sample and is not approved.", "- User must approve this complete script and select a natural voice before final recording.", "- No static-slide padding. Unavailable/incomplete functions must be labeled on screen and in narration.", "");
for (const module of map.modules) {
  lines.push(`## Module ${module.id} — ${module.title}`, "", "**Status:** draft; action evidence and timing not complete.", "");
  const routes = module.routes || [];
  const relatedRoutes = module.relatedRoutes || [];
  if (!routes.length && relatedRoutes.length) {
    lines.push("**Related routes — cross-reference only; each primary demonstration remains in its assigned module:**", "");
    for (const route of relatedRoutes) {
      const cov = coverage.routes.find((entry) => entry.route === route);
      lines.push(`- \`${route}\` — primary module ${cov?.moduleId || "UNASSIGNED"}; this related reference is not a duplicate primary assignment or blanket action certification.`);
    }
    lines.push("");
  }
  for (const route of routes) {
    const isMeta = route.startsWith("[");
    const cov = coverage.routes.find((r) => r.route === route);
    const admin = !isMeta && ui.roles.ADMIN.pages.find((p) => p.template === route || p.requested === route);
    const detail = !isMeta && detailByTemplate.get(route);
    const observed = admin || detail;
    const usages = usageByRoute.get(route) || [];
    lines.push(`### ${route}`, "", `[SCREEN: ${route}. ${observed ? `Read-only capture observed: ${observed.heading || observed.finalPath || "screen"}.` : "No usable seeded observation; create disposable training data first."}]`);
    lines.push(`[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. ${cov ? `Primary module ${cov.moduleId}; release blocker remains open.` : "Cross-module recap; link to the primary route demonstration."}]`);
    lines.push(hindi[route] || generic(route));
    if (usages.length) {
      for (const u of usages) {
        const fields = (u.fields || []).map((f) => `${f.label}${f.required ? " (required)" : ""}`).join("; ");
        const cols = (u.lineColumns || []).map((f) => f.label).join("; ");
        const acts = (u.actions || []).map((a) => a.label).filter(Boolean).join("; ");
        if (fields) lines.push(`[FORM WALKTHROUGH — verify on current UI: ${fields}.]`);
        if (cols) lines.push(`[LINE ITEMS — verify on current UI: ${cols}.]`);
        if (acts) lines.push(`[ROLE ACTION — demonstrate only with permitted role and capture before/after: ${acts}.]`);
      }
    }
    if (route.includes("[id]") && !observed) lines.push("[LIMITATION: no seeded detail record was available in the read-only crawl. Create a valid disposable record; do not claim this screen was demonstrated.]");
    lines.push("[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]", "");
  }
  if (["18", "19", "34", "35", "36", "37", "38"].includes(module.id)) {
    const extras = {
      "18": "Scoped disposable evidence now covers jobcard attachment upload/view/exact download/delete and assignment/checklist/notes guards. Full PE → Department Head → Operator disjoint-page delegation, submission and independent review/rework remains unverified; do not claim the complete drawing chain.",
      "19": "Assigned-operation submit/rework/approve and a fresh unassigned operation Skip have scoped evidence. The complete PE → Department Head → Operator disjoint-page delegation chain and assigned-task Skip guard remain release blockers; do not generalize one Skip result.",
      "34": "Current-UI remote global search, result navigation and no-match behavior passed; export/form sweeps also exist. TopBar New renders only the first eight of 15 defined quick actions—label this limited-as-wired. Every list control still needs route-by-route review and opened CSV comparison.",
      "35": "Result 37 clicked all four actual PrintBar buttons; each invoked window.print once, hid the bar in print CSS and produced a PDF. Eight generated PDFs opened with expected text. Native print-dialog completion still requires manual review. In the final demonstration use browser Print → Save as PDF, then open the resulting PDF; do not claim that manual step until it is captured. A button call or page.pdf() alone is insufficient.",
      "36": "Many literal validation messages now have disposable evidence, but the 179-entry action matrix is not exhaustive. Capture required fields, invalid email/GSTIN, duplicates, negative quantities, unbalanced journal, excess payment/return, insufficient stock, wrong role and missing links only where actually tested; show the real message and a valid correction.",
      "37": "Upstream workflow evidence exists, but the integrated all-role capstone is not approved. Follow one disposable customer order from quotation to sales order, invoice, dispatch, receipt and return; follow purchase, production and vendor jobwork with all seven roles only after their scoped evidence and related-data reviews are complete.",
      "38": "Recap honestly: Back Order Edit is incomplete-as-wired; offline notification page and TopBar bell can claim read without server confirmation and are incomplete-as-wired; TopBar quick create is limited to eight visible links; GSTR-3B is a draft worksheet; e-invoice is JSON, not IRN; Tally is limited XML/optional push, not bidirectional sync; offline ERP changes are not queued; native print-dialog review remains open. List every still-unverified screen instead of claiming completion."
    };
    lines.push(extras[module.id], "", "[EVIDENCE GATE: this cross-module section requires its own recorded proof and measured timing.]", "");
  }
}
lines.push("## Final human review checklist", "", "- [ ] Every one of the 118 routes has current-screen evidence or an explicit unavailable label.", "- [ ] Every form/action has before/after data evidence and validation coverage; all 179 inventory entries and scoped reviews are resolved.", "- [ ] All seven roles are demonstrated, including direct-URL denial where appropriate.", "- [ ] Every export is downloaded/opened; all four PrintBar handlers retain scoped evidence and every narrated native Save-as-PDF workflow is manually reviewed.", "- [ ] Offline notification/bell, eight-link quick create, Back Order, GST, e-invoice and Tally limitations are accurate in narration and on screen.", "- [ ] brag, OmniVoice and voicestudio Hindi auditions completed; natural voice selected by user.", "- [ ] Complete script approved by user; no draft marker remains in spoken audio.", "- [ ] Final continuous demonstration measures at least 60:00 without static-slide padding.", "- [ ] Cursor, zoom/highlights, captions, chapter alignment and screen changes are synchronized in the final rendered-media review.", "");
fs.mkdirSync(dir("training-video/scripts"), { recursive: true });
const out = dir("training-video/scripts/course-script.hi.DRAFT.md");
fs.writeFileSync(out, lines.join("\n"));
const narrationLines = lines.filter((line) => {
  const trimmed = line.trimStart();
  return /[\u0900-\u097F]/.test(line) && !["[", "#", ">", "|", "- ["].some((prefix) => trimmed.startsWith(prefix));
});
const narrationWhitespaceTokens = narrationLines.reduce((total, line) => total + line.split(/\s+/).filter(Boolean).length, 0);
const metrics = {
  generatedBy: "training-video/scripts/generate-script-draft.mjs",
  sourceDraft: "scripts/course-script.hi.DRAFT.md",
  draftLineCount: lines.length,
  narrationLineCount: narrationLines.length,
  narrationWhitespaceTokens,
  illustrativeMinutes: { at130TokensPerMinute: Number((narrationWhitespaceTokens / 130).toFixed(1)), at110TokensPerMinute: Number((narrationWhitespaceTokens / 110).toFixed(1)) },
  measuredAudioDurationSeconds: null,
  scriptApproved: false,
  voiceApproved: false,
  interpretation: "Whitespace tokens on Devanagari-containing narration lines only; bracketed directions, headings and markup are excluded. Illustrative rates are not a voice measurement, approved timing or final-media duration. The final continuous real-UI demonstration must still measure at least 60:00 without static-slide padding.",
};
fs.mkdirSync(dir("training-video/evidence"), { recursive: true });
fs.writeFileSync(dir("training-video/evidence/aether-course-script-metrics.json"), `${JSON.stringify(metrics, null, 2)}\n`);
console.log(`Wrote ${out}: ${map.modules.length} modules, ${lines.length} lines; DRAFT ONLY`);
console.log(`Draft metrics: ${narrationLines.length} narration lines, ${narrationWhitespaceTokens} spoken whitespace tokens; illustrative ${metrics.illustrativeMinutes.at130TokensPerMinute}–${metrics.illustrativeMinutes.at110TokensPerMinute} minutes; no measured/approved duration`);
