# Lastrivon / Aether ERP — complete Hindi course script (DRAFT)

> **REVIEW COPY — NOT APPROVED FOR RECORDING.** Generated from source routes, read-only UI captures and scoped disposable-DB evidence on 2026-12-18. Bracketed production directions are not spoken. Every action still requires explicit evidence review; a scoped pass does not certify unrelated controls. Target runtime is at least 60 minutes of real demonstration; the current outline has no measured duration.

## Narration style

Natural, simple conversational Hindi; common English ERP terms such as login, dashboard, stock, invoice, approval, GRN, jobcard and export remain in English. Do not read URLs, field metadata or evidence IDs aloud. Show cursor movement, zoom/highlight, validation, common errors, exports and print/PDF output. Never present a toast alone as proof of a data change.

## Voice and release gates

- Audition **brag**, **OmniVoice**, and **voicestudio** with the same Hindi passage; documentation is not proof of naturalness.
- `voice-00-erp-preview.mp3` is only an old draft sample and is not approved.
- User must approve this complete script and select a natural voice before final recording.
- No static-slide padding. Unavailable/incomplete functions must be labeled on screen and in narration.

## Module 01 — Landing, login, dashboard and offline boundary

**Status:** draft; action evidence and timing not complete.

### /

[SCREEN: /. No usable seeded observation; create disposable training data first.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 01; release blocker remains open.]
यह Lastrivon Aether ERP की प्रशिक्षण फ़िल्म है। हम वास्तविक स्क्रीन पर हर ज़रूरी काम देखेंगे, और जहाँ कोई सुविधा अधूरी है वहाँ साफ़ बताएँगे।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /login

[SCREEN: /login. No usable seeded observation; create disposable training data first.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 01; release blocker remains open.]
लॉगिन स्क्रीन पर ईमेल और पासवर्ड डालकर सही role से प्रवेश करें। गलत पासवर्ड का message भी दिखाएँगे; वास्तविक पासवर्ड वीडियो में नहीं दिखाएँगे।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /offline

[SCREEN: /offline. No usable seeded observation; create disposable training data first.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 01; release blocker remains open.]
Offline screen की सीमा समझें: private ERP pages अपने आप save नहीं होते और financial या inventory बदलाव offline queue में नहीं जाते। बदलाव तभी माना जाएगा जब server पुष्टि करे।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /home

[SCREEN: /home. Read-only capture observed: ShreeForge Industries.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 01; release blocker remains open.]
Dashboard पर आज का काम, लंबित approvals और ध्यान देने योग्य records देखें। ये संख्याएँ demo data हैं, हर कंपनी की नहीं।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

## Module 02 — Seven roles, users, settings, numbering and notifications

**Status:** draft; action evidence and timing not complete.

### /users

[SCREEN: /users. Read-only capture observed: Users & Roles.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 02; release blocker remains open.]
Users & Roles में user बनाते समय name, email, role और password चाहिए। VENDOR के लिए supplier party ज़रूरी है। access revoke करने के बाद उसी user से login करके effect दिखाएँगे।
[FORM WALKTHROUGH — verify on current UI: Name (required); Email (required); Role; Supplier party (required for Vendor); HSN approval access; Password (required).]
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /settings

[SCREEN: /settings. Read-only capture observed: Settings.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 02; release blocker remains open.]
Settings में company profile और users की जानकारी है। Required company name, GSTIN और address fields समझाएँगे; save के बाद profile दोबारा खोलकर जाँचेंगे।
[FORM WALKTHROUGH — verify on current UI: Company name (required); GSTIN; GST state code; Address; City; Pincode; Email; Phone.]
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /settings/numbering

[SCREEN: /settings/numbering. Read-only capture observed: Number Series.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 02; release blocker remains open.]
Numbering settings से document prefix और sequence समझें। नया number बनाने से पहले existing records पर असर जाँचेंगे।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /notifications

[SCREEN: /notifications. Read-only capture observed: Notifications.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 02; release blocker remains open.]
Notifications में latest activity देखें। notification दिखना ही underlying transaction पूरा होने का प्रमाण नहीं है; linked record भी खोलेंगे। Offline Mark read/all में पढ़ा हुआ दिखना server save का proof नहीं है; reload पर unread वापस आता है—यह incomplete-as-wired limitation है।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

## Module 03 — My Work, My Projects, Department and scheduling

**Status:** draft; action evidence and timing not complete.

### /my-work

[SCREEN: /my-work. Read-only capture observed: My Work.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 03; release blocker remains open.]
My Work से अपनी भूमिका के अनुसार pending tasks खोलें। दूसरे role के tasks यहाँ दिखने की उम्मीद नहीं है।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /my-projects

[SCREEN: /my-projects. Read-only capture observed: My Projects.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 03; release blocker remains open.]
My Projects में अपने assigned projects और उनकी स्थिति देखें। Assignment बदलने पर यहाँ क्या बदलता है, उसे demo record से जाँचेंगे।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /department

[SCREEN: /department. Read-only capture observed: Department.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 03; release blocker remains open.]
Department Head login से workload और delegation देखें। drawing pages सही operator को assign करें और disjoint-page validation दिखाएँगे।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /scheduling

[SCREEN: /scheduling. Read-only capture observed: Scheduling.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 03; release blocker remains open.]
Scheduling screen पर machine/jobcard load और dates देखें। change save करने के बाद same record दोबारा खोलकर पुष्टि करेंगे।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

## Module 04 — Party master and customer/supplier detail

**Status:** draft; action evidence and timing not complete.

### /parties

[SCREEN: /parties. Read-only capture observed: Customers & Suppliers.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 04; release blocker remains open.]
Parties list में customer और supplier खोजें। Search और CSV export दिखाएँगे; exported file खोलकर columns मिलाएँगे।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /parties/new

[SCREEN: /parties/new. Read-only capture observed: New Party.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 04; release blocker remains open.]
नया party बनाते समय name required है। Type, GSTIN, state code, contact, address, credit limit और credit days भरें। invalid GSTIN या duplicate data का validation भी जाँचेंगे।
[FORM WALKTHROUGH — verify on current UI: Name (required); Type; GSTIN; GST state code; Email; Phone; Address; City; Pincode; MSEB consumer no.; Credit limit (₹); Credit days.]
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /parties/[id]

[SCREEN: /parties/[id]. Read-only capture observed: Precision Auto Components Pvt Ltd.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 04; release blocker remains open.]
Party detail में contact, outstanding और linked documents देखें। list की totals को detail से मिलाएँगे।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

## Module 05 — Item master, item detail and metal calculator

**Status:** draft; action evidence and timing not complete.

### /items

[SCREEN: /items. Read-only capture observed: Items.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 05; release blocker remains open.]
Items list में item code, type, UOM और rates देखें। raw material, consumable और finished goods का अंतर उदाहरण से समझाएँगे।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /items/new

[SCREEN: /items/new. Read-only capture observed: New Item.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 05; release blocker remains open.]
Item बनाते समय name ज़रूरी है; code, type, category, UOM, HSN, GST, purchase/sale rate, minimum stock और weight भरें। negative या invalid quantity validation दिखाएँगे।
[FORM WALKTHROUGH — verify on current UI: Code; Name (required); Type; Category; UOM; HSN code; GST %; Purchase rate (₹); Sale rate (₹); Min stock; Weight per piece (kg); Metal; Shape; Size; HSN urgency (if HSN unknown); Description.]
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /items/[id]

[SCREEN: /items/[id]. Read-only capture observed: RB-20-SS304 · SS 304 Round Bar 20mm.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 05; release blocker remains open.]
Item detail में master data बदलकर save करें और दोबारा खोलकर पुष्टि करें। stock पर उसका असर अलग ledger में दिखाएँगे।
[FORM WALKTHROUGH — verify on current UI: Name (required); HSN code; Material; Size; Shape; Purchase rate; Sale rate; Min stock; Weight/pc (kg).]
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /tools/metal-calculator

[SCREEN: /tools/metal-calculator. Read-only capture observed: Metal Calculator.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 05; release blocker remains open.]
Metal Calculator में shape, metal, quantity और dimensions चुनकर weight तथा price calculate करें। input बदलने पर result बदलना स्क्रीन पर दिखाएँगे।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

## Module 06 — Warehouses, stock ledger and stock entries

**Status:** draft; action evidence and timing not complete.

### /warehouses

[SCREEN: /warehouses. Read-only capture observed: Warehouses.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 06; release blocker remains open.]
Warehouses physical stock locations हैं। हर warehouse का quantity on hand और movements देखें।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /warehouses/new

[SCREEN: /warehouses/new. Read-only capture observed: New Warehouse.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 06; release blocker remains open.]
नया warehouse बनाने के लिए unique code और name चाहिए। duplicate code का error दिखाकर valid record save करेंगे।
[FORM WALKTHROUGH — verify on current UI: Code (required); Name (required).]
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /stock

[SCREEN: /stock. Read-only capture observed: Stock Ledger.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 06; release blocker remains open.]
Stock Ledger में item और warehouse filter लगाएँ। हर movement के qty-in, qty-out और running balance को transaction से मिलाएँगे।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /stock-entries

[SCREEN: /stock-entries. Read-only capture observed: Stock Entries.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 06; release blocker remains open.]
Stock Entries list opening balance और manual adjustment दिखाती है। posted और draft status में अंतर समझाएँगे।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /stock-entries/new

[SCREEN: /stock-entries/new. Read-only capture observed: New Stock Entry.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 06; release blocker remains open.]
Stock Entry में warehouse, type, date और item lines भरें। positive quantity stock IN और negative quantity stock OUT है; पहले insufficient-stock error दिखाएँगे।
[FORM WALKTHROUGH — verify on current UI: Warehouse (required); Type; Date (required); Notes.]
[LINE ITEMS — verify on current UI: Item; Qty (+in / -out).]
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /stock-entries/[id]

[SCREEN: /stock-entries/[id]. Read-only capture observed: Stock Entry SE-26-00001.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 06; release blocker remains open.]
Draft stock entry खोलकर lines जाँचें, फिर Post to ledger दबाएँ। उसके बाद Stock Ledger में वही quantities और running balance दिखाएँगे।
[ROLE ACTION — demonstrate only with permitted role and capture before/after: Post to ledger.]
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

## Module 07 — Leads, quotations and quotation print

**Status:** draft; action evidence and timing not complete.

### /leads

[SCREEN: /leads. Read-only capture observed: Leads.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 07; release blocker remains open.]
Leads list से sales opportunity और source देखें। status change के बाद list update जाँचेंगे।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /leads/new

[SCREEN: /leads/new. Read-only capture observed: New Lead.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 07; release blocker remains open.]
Lead बनाते समय contact name required है। company, email, phone, source और opportunity value भरकर save के बाद record खोजेंगे।
[FORM WALKTHROUGH — verify on current UI: Contact name (required); Company; Email; Phone; Source; Opportunity value (₹); Notes.]
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /quotations

[SCREEN: /quotations. Read-only capture observed: Quotations.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 07; release blocker remains open.]
Quotations list में customer, value और status देखें। CSV export खोलकर data मिलाएँगे।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /quotations/new

[SCREEN: /quotations/new. Read-only capture observed: New Quotation.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 07; release blocker remains open.]
Quotation में customer, date, valid-till और item lines भरें। quantity/rate बदलने पर totals देखें; नया quotation SENT status से शुरू होता है, यह record में पुष्टि करेंगे।
[FORM WALKTHROUGH — verify on current UI: Customer (required); Date (required); Valid till; Notes.]
[LINE ITEMS — verify on current UI: Item; Description; Qty; Rate.]
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /quotations/[id]

[SCREEN: /quotations/[id]. Read-only capture observed: Quotation QTN-26-00001.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 07; release blocker remains open.]
Quotation detail में lines, tax और total जाँचें। Convert to Sales Order दबाने के बाद नया CONFIRMED sales order खोलकर link दिखाएँगे।
[ROLE ACTION — demonstrate only with permitted role and capture before/after: Convert to Sales Order.]
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /quotations/[id]/print

[SCREEN: /quotations/[id]/print. Read-only capture observed: /quotations/1/print.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 07; release blocker remains open.]
Quotation print preview खोलें। browser print dialog में Save as PDF चुनकर actual PDF बनाते और खोलते दिखाएँगे; केवल button click पर्याप्त नहीं।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

## Module 08 — Sales orders and back orders

**Status:** draft; action evidence and timing not complete.

### /sales-orders

[SCREEN: /sales-orders. Read-only capture observed: Sales Orders.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 08; release blocker remains open.]
Sales Orders list में direct DRAFT orders और quotation से बने CONFIRMED orders का अंतर समझाएँगे।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /sales-orders/new

[SCREEN: /sales-orders/new. Read-only capture observed: New Sales Order.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 08; release blocker remains open.]
Direct sales order बनाते समय customer, date और item lines भरें। save के बाद DRAFT status दिखाएँगे।
[FORM WALKTHROUGH — verify on current UI: Customer (required); Date (required); Notes.]
[LINE ITEMS — verify on current UI: Item; Description; Qty; Rate.]
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /sales-orders/[id]

[SCREEN: /sales-orders/[id]. Read-only capture observed: Sales Order SO-26-00001.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 08; release blocker remains open.]
Sales order detail में Confirm और Start Processing actions role के अनुसार दिखाएँगे। हर action के बाद status और linked records दोबारा खोलेंगे।
[ROLE ACTION — demonstrate only with permitted role and capture before/after: Confirm; Start Processing.]
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /back-orders

[SCREEN: /back-orders. Read-only capture observed: Back Orders.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 08; release blocker remains open.]
Back Orders under-dispatch से बने shortfall दिखाते हैं। quantity और source sales order मिलाएँगे। current Edit save limitation को source के अनुसार अधूरा बताएँगे, जब तक mutation test अलग result न दे।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

## Module 09 — Sales invoices, invoice print and e-invoice JSON

**Status:** draft; action evidence and timing not complete.

### /invoices

[SCREEN: /invoices. Read-only capture observed: Sales Invoices.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 09; release blocker remains open.]
Invoices list में DRAFT और ISSUED status, total और outstanding देखें। filters और export दिखाएँगे।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /invoices/new

[SCREEN: /invoices/new. Read-only capture observed: New Sales Invoice.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 09; release blocker remains open.]
Invoice में Bill To, transaction/Jobcard/Inward link, due date और item lines भरें। discount, GST और total की गणना स्क्रीन पर समझाएँगे।
[FORM WALKTHROUGH — verify on current UI: Jobwork Transaction (optional); Jobcard / Inward link (required with transaction); Bill To Party (latest confirmed) (required); Invoice date (required); Due date; Notes.]
[LINE ITEMS — verify on current UI: Item / Material ID; Description; Qty; Rate.]
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /invoices/[id]

[SCREEN: /invoices/[id]. Read-only capture observed: Invoice INV-26-00001.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 09; release blocker remains open.]
Draft invoice की lines जाँचकर Issue Invoice करें। उसके बाद invoice journal और status दिखाएँगे। payment amount outstanding से अधिक डालकर validation भी दिखाएँगे।
[ROLE ACTION — demonstrate only with permitted role and capture before/after: Issue Invoice.]
[FORM WALKTHROUGH — verify on current UI: Date (required); `Amount (balance ${fmtMoney(outstanding)})` (required); Mode; Reference.]
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /invoices/[id]/print

[SCREEN: /invoices/[id]/print. Read-only capture observed: /invoices/1/print.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 09; release blocker remains open.]
Invoice print preview में company, Bill To, GST और totals जाँचें। print dialog से PDF save करके file खोलेंगे। E-invoice JSON export government IRN generation नहीं है—यह सीमा स्पष्ट बताएँगे।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

## Module 10 — Dispatch challans and delivery

**Status:** draft; action evidence and timing not complete.

### /dispatch

[SCREEN: /dispatch. Read-only capture observed: Dispatch Challans.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 10; release blocker remains open.]
Dispatch list में vehicle, party और status देखें। stock OUT होने वाले और delivered records में अंतर समझाएँगे।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /dispatch/new

[SCREEN: /dispatch/new. Read-only capture observed: New Dispatch Challan.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 10; release blocker remains open.]
Dispatch challan में Outward Party, optional sales order/invoice, vehicle और item quantities भरें। Outward Party और Bill To अलग हो सकते हैं; linked transaction के लिए matching Jobcard/Inward ज़रूरी है।
[FORM WALKTHROUGH — verify on current UI: Jobwork Transaction (optional); Jobcard / Inward link (required with transaction); Outward Party (not necessarily Bill To) (required); Date (required); Sales order (optional); Invoice (optional; same transaction/Jobcard required when linked); Vehicle no; Driver name; Driver phone; E-way bill no; Notes.]
[LINE ITEMS — verify on current UI: Item / Material ID; Qty to dispatch.]
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /dispatch/[id]

[SCREEN: /dispatch/[id]. Read-only capture observed: Dispatch Challan DC-26-00001.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 10; release blocker remains open.]
Dispatch detail पर Dispatch (stock OUT), Mark delivered और Cancel actions role के अनुसार दिखाएँगे। stock ledger में एक ही बार OUT होने की पुष्टि करेंगे।
[ROLE ACTION — demonstrate only with permitted role and capture before/after: Dispatch (stock OUT); Mark delivered; Cancel.]
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

## Module 11 — Customer receipts and payment allocation

**Status:** draft; action evidence and timing not complete.

### /payments

[SCREEN: /payments. Read-only capture observed: Payments.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 11; release blocker remains open.]
Payments list में customer receipt, invoice allocation और outstanding effect देखें।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /payments/new

[SCREEN: /payments/new. Read-only capture observed: New Payment (Receipt).]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 11; release blocker remains open.]
Payment बनाते समय party, date, amount, mode और reference भरें। allocation और excess-payment validation दिखाएँगे; save के बाद invoice outstanding घटता दिखाएँगे।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

## Module 12 — Sales returns and credit/debit notes

**Status:** draft; action evidence and timing not complete.

### /sales-returns

[SCREEN: /sales-returns. Read-only capture observed: Sales Returns.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 12; release blocker remains open.]
Sales Returns list source invoice, returned quantity और processing status दिखाती है।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /sales-returns/new

[SCREEN: /sales-returns/new. Read-only capture observed: New Sales Return.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 12; release blocker remains open.]
Return source invoice से item, rate, GST और warehouse अपने आप लेते हैं। returned quantity cumulative limit से अधिक न हो—error दिखाकर valid return save करेंगे।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /sales-returns/[id]

[SCREEN: /sales-returns/[id]. Read-only capture observed: Sales Return SR-26-00001.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 12; release blocker remains open.]
Draft return जाँचकर Process (restore stock IN) करें। invoice outstanding, journal और stock ledger में resulting changes दिखाएँगे।
[ROLE ACTION — demonstrate only with permitted role and capture before/after: Process (restore stock IN).]
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /credit-notes

[SCREEN: /credit-notes. Read-only capture observed: Credit & Debit Notes.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 12; release blocker remains open.]
Credit & Debit Notes में party, amount, reference और reason भरें। manual note balanced journal post करता है; save के बाद journal और party ledger दिखाएँगे।
[FORM WALKTHROUGH — verify on current UI: Kind; Party (required); Qty involved; Amount (₹) (required); Reference no.; Reason.]
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

## Module 13 — Purchase suggestions, purchase orders and approvals

**Status:** draft; action evidence and timing not complete.

### /purchase-suggestions

[SCREEN: /purchase-suggestions. Read-only capture observed: Purchase Suggestions.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 13; release blocker remains open.]
Purchase Suggestions stock minimum और demand के आधार पर खरीद सुझाव दिखाते हैं। suggestion को PO में बदलने से पहले quantities जाँचेंगे।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /purchase-orders

[SCREEN: /purchase-orders. Read-only capture observed: Purchase Orders.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 13; release blocker remains open.]
Purchase Orders list supplier, value और approval status दिखाती है। pending, approved और rejected records में अंतर समझाएँगे।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /purchase-orders/new

[SCREEN: /purchase-orders/new. Read-only capture observed: New Purchase Order.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 13; release blocker remains open.]
PO में supplier, dates और item lines भरें। save के बाद Submit for approval करें; Approve या Reject का effect detail और Approvals screen पर दिखाएँगे।
[FORM WALKTHROUGH — verify on current UI: Supplier (required); PO date (required); Expected delivery; Notes.]
[LINE ITEMS — verify on current UI: Item; Description; Qty; Rate.]
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /purchase-orders/[id]

[SCREEN: /purchase-orders/[id]. Read-only capture observed: Purchase Order PO-26-00001.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 13; release blocker remains open.]
PO detail में lines और totals जाँचें। role के अनुसार Submit, Approve या Reject करें और हर बार resulting status दिखाएँगे।
[ROLE ACTION — demonstrate only with permitted role and capture before/after: Submit for approval; Approve; Reject.]
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /approvals

[SCREEN: /approvals. Read-only capture observed: Approvals.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 13; release blocker remains open.]
Approvals queue में pending documents खोलें। Approve/Reject दबाने के बाद queue से हटना और document status बदलना दोनों दिखाएँगे।
[ROLE ACTION — demonstrate only with permitted role and capture before/after: Approve; Reject.]
[ROLE ACTION — demonstrate only with permitted role and capture before/after: Approve; Reject.]
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

## Module 14 — GRN acceptance and vendor bills

**Status:** draft; action evidence and timing not complete.

### /grn

[SCREEN: /grn. Read-only capture observed: Goods Receipts (GRN).]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 14; release blocker remains open.]
GRN list supplier receipt और QC status दिखाती है। PO-linked और vendor-delivery GRN में अंतर समझाएँगे।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /grn/new

[SCREEN: /grn/new. Read-only capture observed: New Goods Receipt.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 14; release blocker remains open.]
GRN में supplier, receipt date, optional PO और received item lines भरें। receipt create होने के बाद acceptance अलग step है, यह दिखाएँगे।
[FORM WALKTHROUGH — verify on current UI: Supplier (required); Receipt date (required); Against PO (optional); Vehicle no; Notes.]
[LINE ITEMS — verify on current UI: Item; Qty received; Rate.]
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /grn/[id]

[SCREEN: /grn/[id]. Read-only capture observed: Goods Receipt GRN-26-00001.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 14; release blocker remains open.]
GRN acceptance line-wise होती है। accepted quantity stock/journal में जाती है; rejected quantity के लिए reason चाहिए और वह available stock में नहीं जाती। Fresh disposable उदाहरण में 4 received में से 1 accepted और 3 quarantined का related-data evidence है; over-quantity और missing-reason guards भी verified हैं। Current button Post line-wise QC दिखाएँगे; अन्य PO/role cases अभी review pending हैं।
[ROLE ACTION — demonstrate only with permitted role and capture before/after: Reject.]
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /vendor-bills

[SCREEN: /vendor-bills. Read-only capture observed: Vendor Bills.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 14; release blocker remains open.]
Vendor Bills list supplier invoice, returns और net outstanding दिखाती है।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /vendor-bills/new

[SCREEN: /vendor-bills/new. Read-only capture observed: New Vendor Bill.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 14; release blocker remains open.]
Vendor Bill में supplier, bill/due dates और charges भरें। Link GRN में केवल eligible accepted GRN options दिखेंगे; supplier और GRN match न होने का validation दिखाएँगे।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /vendor-bills/[id]

[SCREEN: /vendor-bills/[id]. Read-only capture observed: Vendor Bill VB-26-00001.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 14; release blocker remains open.]
Vendor Bill detail पर Post to ledger, Record payment और Cancel bill actions दिखाएँगे। हर action के बाद payable और journal जाँचेंगे।
[ROLE ACTION — demonstrate only with permitted role and capture before/after: Post to ledger; Record payment; Cancel bill.]
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

## Module 15 — Purchase returns

**Status:** draft; action evidence and timing not complete.

### /purchase-returns

[SCREEN: /purchase-returns. Read-only capture observed: Purchase Returns.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 15; release blocker remains open.]
Purchase Returns list vendor, source bill/GRN और status दिखाती है।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /purchase-returns/new

[SCREEN: /purchase-returns/new. Read-only capture observed: New Purchase Return.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 15; release blocker remains open.]
Purchase Return source document से rate, GST और warehouse derive करता है। cumulative return limit से अधिक quantity का error दिखाएँगे।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /purchase-returns/[id]

[SCREEN: /purchase-returns/[id]. Read-only capture observed: Purchase Return PR-26-00001.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 15; release blocker remains open.]
Draft purchase return Process करने पर stock OUT, payable और journal बदलाव दिखाएँगे।
[ROLE ACTION — demonstrate only with permitted role and capture before/after: Process (stock OUT).]
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

## Module 16 — BOM creation, detail and explosion

**Status:** draft; action evidence and timing not complete.

### /boms

[SCREEN: /boms. Read-only capture observed: Bills of Material.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 16; release blocker remains open.]
Bills of Material list finished item और components दिखाती है। CSV export खोलेंगे।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /boms/new

[SCREEN: /boms/new. Read-only capture observed: New BOM.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 16; release blocker remains open.]
BOM में finished item चुनकर हर component और qty per unit भरें। कम से कम एक valid component line चाहिए; validation दिखाएँगे।
[FORM WALKTHROUGH — verify on current UI: BOM code (required); Name (required); Finished item (required); Notes.]
[LINE ITEMS — verify on current UI: Component item; Qty per unit.]
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /boms/[id]

[SCREEN: /boms/[id]. Read-only capture observed: BOM BOM-FL-DN50 · Flange DN50 SS304 machining.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 16; release blocker remains open.]
BOM detail में component explosion समझाएँगे। production batch इसी BOM से material requirement लेता है।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

## Module 17 — Jobcards, progress and jobcard print

**Status:** draft; action evidence and timing not complete.

### /jobcards

[SCREEN: /jobcards. Read-only capture observed: Jobcards.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 17; release blocker remains open.]
Jobcards list project, description, quantity, operator और status दिखाती है।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /jobcards/new

[SCREEN: /jobcards/new. Read-only capture observed: New Jobcard.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 17; release blocker remains open.]
Jobcard में description, quantity, dates, operator, project engineer और operation rows भरें। linked jobwork transaction हो तो Inward ID और original party preserve होगी।
[FORM WALKTHROUGH — verify on current UI: Date (required); Jobwork Transaction (optional); Inward ID (required with transaction); Original Inward Party (preserved); Material / Item (optional); Lot / Batch ID; Job description (required); Qty ordered (required); Priority; Project number; Drawing number; Assembly number; Start date; Target end date; Assigned operator; Project engineer; Remarks.]
[LINE ITEMS — verify on current UI: Operation (process); Machine; Operator; Est. hours.]
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /jobcards/[id]

[SCREEN: /jobcards/[id]. Read-only capture observed: Jobcard JC-26-00001.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 17; release blocker remains open.]
Jobcard detail पर Start jobcard और project completion actions दिखाएँगे। operations, drawing assignments और status history भी खोलेंगे।
[ROLE ACTION — demonstrate only with permitted role and capture before/after: Start jobcard; Complete project.]
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /jobcards/[id]/print

[SCREEN: /jobcards/[id]/print. Read-only capture observed: /jobcards/1/print.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 17; release blocker remains open.]
Jobcard print preview से operations और instructions जाँचें, फिर actual PDF save करके खोलें।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

## Module 18 — Drawing attachments and assignment chain

**Status:** draft; action evidence and timing not complete.

**Related routes — cross-reference only; each primary demonstration remains in its assigned module:**

- `/jobcards/[id]` — primary module 17; this related reference is not a duplicate primary assignment or blanket action certification.
- `/my-projects` — primary module 03; this related reference is not a duplicate primary assignment or blanket action certification.
- `/my-work` — primary module 03; this related reference is not a duplicate primary assignment or blanket action certification.
- `/department` — primary module 03; this related reference is not a duplicate primary assignment or blanket action certification.

Scoped disposable evidence now covers jobcard attachment upload/view/exact download/delete and assignment/checklist/notes guards. Full PE → Department Head → Operator disjoint-page delegation, submission and independent review/rework remains unverified; do not claim the complete drawing chain.

[EVIDENCE GATE: this cross-module section requires its own recorded proof and measured timing.]

## Module 19 — Department delegation and operation tasks

**Status:** draft; action evidence and timing not complete.

**Related routes — cross-reference only; each primary demonstration remains in its assigned module:**

- `/department` — primary module 03; this related reference is not a duplicate primary assignment or blanket action certification.
- `/my-work` — primary module 03; this related reference is not a duplicate primary assignment or blanket action certification.
- `/my-projects` — primary module 03; this related reference is not a duplicate primary assignment or blanket action certification.
- `/jobcards/[id]` — primary module 17; this related reference is not a duplicate primary assignment or blanket action certification.

Assigned-operation submit/rework/approve and a fresh unassigned operation Skip have scoped evidence. The complete PE → Department Head → Operator disjoint-page delegation chain and assigned-task Skip guard remain release blockers; do not generalize one Skip result.

[EVIDENCE GATE: this cross-module section requires its own recorded proof and measured timing.]

## Module 20 — Issue slips and bay consumption

**Status:** draft; action evidence and timing not complete.

### /issue-slips

[SCREEN: /issue-slips. Read-only capture observed: Issue Slips.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 20; release blocker remains open.]
Issue Slips list warehouse, bay, jobcard और consumption status दिखाती है।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /issue-slips/new

[SCREEN: /issue-slips/new. Read-only capture observed: New Issue Slip.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 20; release blocker remains open.]
Issue Slip में source warehouse, bay, jobcard/BOM और material quantities भरें। available stock से अधिक issue करने का error दिखाएँगे।
[FORM WALKTHROUGH — verify on current UI: Date (required); Issue from (required); Bay (required); Equipment at bay; Jobcard (project); BOM; Issued to; Notes.]
[LINE ITEMS — verify on current UI: Material item; Qty issued; Remarks.]
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /issue-slips/[id]

[SCREEN: /issue-slips/[id]. Read-only capture observed: Issue Slip IS-26-00001.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 20; release blocker remains open.]
Mark consumed at bay दबाने से पहले issued और consumed quantities देखें। action के बाद stock ledger और jobcard consumption मिलाएँगे।
[ROLE ACTION — demonstrate only with permitted role and capture before/after: Mark consumed at bay.]
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

## Module 21 — Production planning and completion

**Status:** draft; action evidence and timing not complete.

### /production

[SCREEN: /production. Read-only capture observed: Production Batches.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 21; release blocker remains open.]
Production list planned, produced, good और scrap quantities दिखाती है।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /production/new

[SCREEN: /production/new. Read-only capture observed: New Production Batch.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 21; release blocker remains open.]
Production batch में finished item, BOM, jobcard, planned quantity और target warehouse चुनें। material lines actual consumption के लिए बाद में भरी जाती हैं।
[FORM WALKTHROUGH — verify on current UI: Date (required); Producing item (required); BOM; Jobcard (required); Qty planned (required); Machine; Produce into warehouse.]
[LINE ITEMS — verify on current UI: Material item; Qty planned.]
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /production/[id]

[SCREEN: /production/[id]. Read-only capture observed: Production Batch PB-26-00001.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 21; release blocker remains open.]
Completion पर actual leaf-material consumption और variance reason चाहिए। केवल Good output finished stock में जाएगा; rejected/scrap quantity और variance भी दिखाएँगे।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

## Module 22 — Quality checks and certificate print

**Status:** draft; action evidence and timing not complete.

### /quality

[SCREEN: /quality. Read-only capture observed: Quality Checks.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 22; release blocker remains open.]
Quality list source document, parameters और overall result दिखाती है।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /quality/new

[SCREEN: /quality/new. Read-only capture observed: New Quality Check.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 22; release blocker remains open.]
Quality check में valid production/GRN source चुनें। हर parameter के expected, actual और PASS/FAIL result भरें; overall result derived होता है।
[FORM WALKTHROUGH — verify on current UI: Date (required); Against type; Reference no (required); Inspector; Remarks.]
[LINE ITEMS — verify on current UI: Parameter; Expected; Actual; Result.]
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /quality/[id]

[SCREEN: /quality/[id]. Read-only capture observed: Quality Check QC-26-00001.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 22; release blocker remains open.]
Quality detail में हर parameter और overall PASS/FAIL देखें। failed result का linked production या GRN पर असर दिखाएँगे।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /quality/[id]/print

[SCREEN: /quality/[id]/print. Read-only capture observed: /quality/1/print.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 22; release blocker remains open.]
Quality certificate print preview खोलकर parameters और result जाँचें; Save as PDF से actual file बनाएँगे।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

## Module 23 — Legacy jobwork challans and returns

**Status:** draft; action evidence and timing not complete.

### /jobwork

[SCREEN: /jobwork. Read-only capture observed: Jobwork Challans.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 23; release blocker remains open.]
Legacy Jobwork challans vendor को भेजे material और return status दिखाते हैं। new Inward/Outward flow से अंतर समझाएँगे।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /jobwork/new

[SCREEN: /jobwork/new. Read-only capture observed: New Jobwork Challan.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 23; release blocker remains open.]
Legacy jobwork में vendor, source warehouse और item quantities भरें। available stock से अधिक भेजने पर insufficient-stock error दिखाएँगे।
[FORM WALKTHROUGH — verify on current UI: Vendor (processor) (required); Issue date (required); Send from warehouse (required); Expected return; Drawing ref; Instructions to vendor.]
[LINE ITEMS — verify on current UI: Item; Qty sent; Processing rate.]
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /jobwork/[id]

[SCREEN: /jobwork/[id]. Read-only capture observed: Jobwork Challan JW-26-00001.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 23; release blocker remains open.]
Jobwork detail में sent, returned और pending quantities देखें। return या rejection का stock और credit-note effect जाँचेंगे।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

## Module 24 — Inward/Outward jobwork transactions

**Status:** draft; action evidence and timing not complete.

### /jobwork-transactions

[SCREEN: /jobwork-transactions. Read-only capture observed: Inward / Outward Transactions.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 24; release blocker remains open.]
Inward/Outward transactions material owner, dispatch customer और Bill To customer को अलग रखते हैं। linked pending records filters से देखें।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /jobwork-transactions/new

[SCREEN: /jobwork-transactions/new. Read-only capture observed: New Inward / Outward Transaction.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 24; release blocker remains open.]
Transaction बनाते समय Inward Party, Outward Party और Bill To Party अलग-अलग चुनकर दिखाएँगे। three parties same होना ज़रूरी नहीं।
[FORM WALKTHROUGH — verify on current UI: Transaction Date (required); Inward Party (material owner) (required); Outward Party (dispatch customer) (required); Bill To Party (invoice customer) (required); Notes.]
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /jobwork-transactions/[id]

[SCREEN: /jobwork-transactions/[id]. Read-only capture observed: screen.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 24; release blocker remains open.]
Transaction detail में Inward, Jobcard, Dispatch और Invoice links खोलेंगे। Bill To Shift केवल future invoices पर असर करता है; existing finalized invoice नहीं बदलता।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

## Module 25 — Customer material and Bill To Shift

**Status:** draft; action evidence and timing not complete.

### /customer-material

[SCREEN: /customer-material. Read-only capture observed: Customer Material.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 25; release blocker remains open.]
Customer Material में IN, OUT और RETURN movements देखें। linked balance exact Inward ID, Jobcard, Material ID और Lot/Batch से track होता है, केवल party name से नहीं।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /customer-material/new

[SCREEN: /customer-material/new. Read-only capture observed: Record Customer Material Movement.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 25; release blocker remains open.]
Customer material IN record करें, फिर उसी exact Inward ID के विरुद्ध OUT/RETURN करें। wrong link या excess quantity validation दिखाएँगे।
[FORM WALKTHROUGH — verify on current UI: Jobwork Transaction (optional for legacy); Inward Party / material owner (required); Movement (required); Against exact Inward ID (required for linked OUT/RETURN); Date (required); Material ID (where available); Material description (required); Lot / Batch ID; Quantity (required); UoM; Against jobcard (for OUT); Challan / reference no.; Remarks.]
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

## Module 26 — Vendor work orders and company material issue

**Status:** draft; action evidence and timing not complete.

### /vendor-work-orders

[SCREEN: /vendor-work-orders. Read-only capture observed: Vendor Work Orders.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 26; release blocker remains open.]
Vendor Work Orders में ordered, sent, accepted, rejected और delivery quantities देखें।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /vendor-work-orders/new

[SCREEN: /vendor-work-orders/new. Read-only capture observed: New Vendor Work Order.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 26; release blocker remains open.]
Vendor Work Order में supplier, jobcard/drawing, responsible department और item lines भरें। partial material issue बाद में होगी।
[FORM WALKTHROUGH — verify on current UI: Date (required); Supplier (required); Jobcard; Drawing assignment; Responsible department (required); Purchase order (optional); Expected return; Drawing reference; Work instructions; Notes.]
[LINE ITEMS — verify on current UI: Item; Description; Drawing no.; Part no.; UOM; Qty ordered; Rate; GST %; Line notes.]
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /vendor-work-orders/[id]

[SCREEN: /vendor-work-orders/[id]. Read-only capture observed: Vendor Work Order VWO-26-00001.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 26; release blocker remains open.]
Vendor work order detail से company-material issue करें। Fresh 4 kg single-line उदाहरण में duplicate, over-issue और repeat guards तथा exactly one stock-out verify हुआ है। Vendor delivery पर pending GRN बनेगा; accepted quantity ही stock में जाएगी। Multi-line, concurrency और अन्य role cases अभी pending हैं।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

## Module 27 — Vendor portal and vendor rejections

**Status:** draft; action evidence and timing not complete.

### /vendor-portal

[SCREEN: /vendor-portal. Read-only capture observed: ShreeForge Industries.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 27; release blocker remains open.]
VENDOR login से portal खोलें और केवल अपने supplier party के records दिखाएँ। Fresh return delivery पर pending GRN बना लेकिन stock post नहीं हुआ; submit के बाद SUBMITTED persist हुआ। Selected VENDOR और PROJECT_ENGINEER denials verified हैं; हर role का review अभी pending है।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /vendor-rejections

[SCREEN: /vendor-rejections. Read-only capture observed: Vendor Rejections.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 27; release blocker remains open.]
Vendor Rejections में rejected quantity quarantine history में रहती है, available stock नहीं बनती। Fresh QC ने 3 kg का pending rejection बनाया; इस नए record पर disposition अभी pending है। पुराने scoped REWORK/RETURN/SCRAP evidence को हर record/role पर लागू नहीं मानेंगे।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

## Module 28 — Accounts and double-entry journals

**Status:** draft; action evidence and timing not complete.

### /accounts

[SCREEN: /accounts. Read-only capture observed: Chart of Accounts.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 28; release blocker remains open.]
Chart of Accounts में asset, liability, income, expense और equity groups देखें। journal posting इन्हीं accounts पर होती है।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /journals

[SCREEN: /journals. Read-only capture observed: Journal Entries.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 28; release blocker remains open.]
Journals list draft/posted status और balanced totals दिखाती है।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /journals/new

[SCREEN: /journals/new. Read-only capture observed: New Journal Entry.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 28; release blocker remains open.]
Journal में date, narration और debit/credit lines भरें। unequal debit-credit का validation दिखाकर balanced journal save करेंगे।
[FORM WALKTHROUGH — verify on current UI: Date (required); Narration.]
[LINE ITEMS — verify on current UI: Account; Debit; Credit; Notes.]
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /journals/[id]

[SCREEN: /journals/[id]. Read-only capture observed: Journal JE-26-00001.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 28; release blocker remains open.]
Draft journal की lines जाँचकर Post journal करें। General Ledger और Trial Balance में वही posting दिखाएँगे।
[ROLE ACTION — demonstrate only with permitted role and capture before/after: Post journal.]
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

## Module 29 — Expenses, employees, departments and leave

**Status:** draft; action evidence and timing not complete.

### /expenses

[SCREEN: /expenses. Read-only capture observed: Expenses.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 29; release blocker remains open.]
Expenses list category, party, amount और tax दिखाती है। export खोलकर totals मिलाएँगे।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /expenses/new

[SCREEN: /expenses/new. Read-only capture observed: New Expense.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 29; release blocker remains open.]
Expense में date, category, description, amount, tax और Paid by भरें। save के बाद expense account और cash/bank ledger में effect दिखाएँगे।
[FORM WALKTHROUGH — verify on current UI: Date (required); Category; Description (required); Amount (₹) (required); Tax amount (₹); Party (optional); Paid by; Reference; Notes.]
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /employees

[SCREEN: /employees. Read-only capture observed: Employees.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 29; release blocker remains open.]
Employees list department, designation और joining details दिखाती है।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /employees/new

[SCREEN: /employees/new. Read-only capture observed: New Employee.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 29; release blocker remains open.]
Employee बनाते समय name और join date required हैं। department, designation, contact और salary भरकर save के बाद record जाँचेंगे।
[FORM WALKTHROUGH — verify on current UI: Code; Name (required); Department; Designation; Email; Phone; Join date (required); Salary (₹/month).]
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /departments

[SCREEN: /departments. Read-only capture observed: Departments.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 29; release blocker remains open.]
Departments org structure और assignment chain का basis हैं। department head और members बदलने का असर अगले demos में दिखाएँगे।
[FORM WALKTHROUGH — verify on current UI: Name (required); Code (required); Description; Department head.]
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /leaves

[SCREEN: /leaves. Read-only capture observed: Leave Requests.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 29; release blocker remains open.]
Leave applications और approval status देखें।
[ROLE ACTION — demonstrate only with permitted role and capture before/after: Approve; Reject.]
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /leaves/new

[SCREEN: /leaves/new. Read-only capture observed: New Leave Request.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 29; release blocker remains open.]
Leave में employee, from/to dates और reason भरें। invalid date range दिखाकर valid application submit करेंगे; Approve/Reject के बाद status जाँचेंगे।
[FORM WALKTHROUGH — verify on current UI: Employee (required); From (required); To (required); Reason (required).]
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

## Module 30 — Machines and processes

**Status:** draft; action evidence and timing not complete.

### /machines

[SCREEN: /machines. Read-only capture observed: Machines.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 30; release blocker remains open.]
Machines list department और utilization दिखाती है। production analytics से link समझाएँगे।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /machines/new

[SCREEN: /machines/new. Read-only capture observed: New Machine.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 30; release blocker remains open.]
Machine बनाते समय code और name required हैं। department चुनकर save के बाद list में record दिखाएँगे।
[FORM WALKTHROUGH — verify on current UI: Code (required); Machine name (required); Department; Notes.]
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /processes

[SCREEN: /processes. Read-only capture observed: Processes.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 30; release blocker remains open.]
Processes list production operations का master है। jobcard operation rows इसी से चुनी जाती हैं।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /processes/new

[SCREEN: /processes/new. Read-only capture observed: New Process.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 30; release blocker remains open.]
Process code, name और description भरकर नया operation बनाएँ; duplicate code validation दिखाएँगे।
[FORM WALKTHROUGH — verify on current UI: Code (required); Process name (required); Description.]
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

## Module 31 — Projects and operational analytics

**Status:** draft; action evidence and timing not complete.

### /projects

[SCREEN: /projects. Read-only capture observed: Projects.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 31; release blocker remains open.]
Projects screen पर project number, jobcards, progress और completion status देखें। Complete project से पहले pending operations जाँचेंगे।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /analytics/production

[SCREEN: /analytics/production. Read-only capture observed: Production Analytics.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 31; release blocker remains open.]
Production Analytics में planned vs produced, scrap, WIP और machine/department load देखें। CSV export खोलेंगे।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /analytics/inventory

[SCREEN: /analytics/inventory. Read-only capture observed: Inventory Analytics.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 31; release blocker remains open.]
Inventory Analytics में stock value, ABC class, low/out-of-stock signals देखें। figures Stock Ledger से मिलाएँगे।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /analytics/sales

[SCREEN: /analytics/sales. Read-only capture observed: Sales Analytics.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 31; release blocker remains open.]
Sales Analytics में net invoiced revenue, outstanding और returns का असर देखें। taxable value और GST-inclusive revenue का अंतर बताएँगे।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

## Module 32 — Financial reports

**Status:** draft; action evidence and timing not complete.

### /reports/general-ledger

[SCREEN: /reports/general-ledger. Read-only capture observed: General Ledger.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 32; release blocker remains open.]
General Ledger report में account और date range चुनें। journal posting से opening, debit, credit और closing मिलाएँगे; CSV export खोलेंगे।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /reports/party-ledger

[SCREEN: /reports/party-ledger. Read-only capture observed: Party Ledger.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 32; release blocker remains open.]
Party Ledger में customer/supplier चुनकर invoices, receipts, returns और balance मिलाएँगे।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /reports/pnl

[SCREEN: /reports/pnl. Read-only capture observed: Profit & Loss.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 32; release blocker remains open.]
Profit & Loss report में income और expense accounts तथा period totals समझाएँगे। यह demo data पर आधारित है।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /reports/receivables-aging

[SCREEN: /reports/receivables-aging. Read-only capture observed: Receivables Aging.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 32; release blocker remains open.]
Receivables Aging में due date के अनुसार buckets देखें। invoice outstanding से total मिलाएँगे और export दिखाएँगे।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /reports/trial-balance

[SCREEN: /reports/trial-balance. Read-only capture observed: Trial Balance.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 32; release blocker remains open.]
Trial Balance में debit और credit totals बराबर होने चाहिए। imbalance हो तो journal posting जाँचने का तरीका दिखाएँगे।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

## Module 33 — GST returns, HSN approvals and Tally boundary

**Status:** draft; action evidence and timing not complete.

### /gst-returns

[SCREEN: /gst-returns. Read-only capture observed: GST Returns & Exports.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 33; release blocker remains open.]
GST Returns screen GSTR-3B draft worksheet है। unverified या zero ITC और accountant review warning साफ़ बताएँगे; इसे filed return नहीं कहेंगे।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

### /hsn-approvals

[SCREEN: /hsn-approvals. Read-only capture observed: HSN Approvals.]
[CURSOR/ZOOM: Open the screen, highlight the heading and relevant panel. Primary module 33; release blocker remains open.]
HSN Approvals में unknown HSN वाले items और approver action देखें। approval के बाद item master में बदलाव जाँचेंगे।
[EVIDENCE GATE: capture resulting status/data change, not only a toast. Replace this marker with verified evidence ID before recording.]

## Module 34 — Common list controls, CSV export and global search

**Status:** draft; action evidence and timing not complete.

**Related routes — cross-reference only; each primary demonstration remains in its assigned module:**

- `/home` — primary module 01; this related reference is not a duplicate primary assignment or blanket action certification.
- `/parties` — primary module 04; this related reference is not a duplicate primary assignment or blanket action certification.
- `/items` — primary module 05; this related reference is not a duplicate primary assignment or blanket action certification.
- `/quotations` — primary module 07; this related reference is not a duplicate primary assignment or blanket action certification.
- `/sales-orders` — primary module 08; this related reference is not a duplicate primary assignment or blanket action certification.
- `/invoices` — primary module 09; this related reference is not a duplicate primary assignment or blanket action certification.
- `/purchase-orders` — primary module 13; this related reference is not a duplicate primary assignment or blanket action certification.
- `/grn` — primary module 14; this related reference is not a duplicate primary assignment or blanket action certification.
- `/vendor-bills` — primary module 14; this related reference is not a duplicate primary assignment or blanket action certification.
- `/jobcards` — primary module 17; this related reference is not a duplicate primary assignment or blanket action certification.
- `/production` — primary module 21; this related reference is not a duplicate primary assignment or blanket action certification.
- `/quality` — primary module 22; this related reference is not a duplicate primary assignment or blanket action certification.
- `/journals` — primary module 28; this related reference is not a duplicate primary assignment or blanket action certification.
- `/reports/general-ledger` — primary module 32; this related reference is not a duplicate primary assignment or blanket action certification.
- `/gst-returns` — primary module 33; this related reference is not a duplicate primary assignment or blanket action certification.

Current-UI remote global search, result navigation and no-match behavior passed; export/form sweeps also exist. TopBar New renders only the first eight of 15 defined quick actions—label this limited-as-wired. Every list control still needs route-by-route review and opened CSV comparison.

[EVIDENCE GATE: this cross-module section requires its own recorded proof and measured timing.]

## Module 35 — Print and Save as PDF cross-check

**Status:** draft; action evidence and timing not complete.

**Related routes — cross-reference only; each primary demonstration remains in its assigned module:**

- `/quotations/[id]/print` — primary module 07; this related reference is not a duplicate primary assignment or blanket action certification.
- `/invoices/[id]/print` — primary module 09; this related reference is not a duplicate primary assignment or blanket action certification.
- `/jobcards/[id]/print` — primary module 17; this related reference is not a duplicate primary assignment or blanket action certification.
- `/quality/[id]/print` — primary module 22; this related reference is not a duplicate primary assignment or blanket action certification.

Result 37 clicked all four actual PrintBar buttons; each invoked window.print once, hid the bar in print CSS and produced a PDF. Eight generated PDFs opened with expected text. Native print-dialog completion still requires manual review. In the final demonstration use browser Print → Save as PDF, then open the resulting PDF; do not claim that manual step until it is captured. A button call or page.pdf() alone is insufficient.

[EVIDENCE GATE: this cross-module section requires its own recorded proof and measured timing.]

## Module 36 — Validation and common-error clinic

**Status:** draft; action evidence and timing not complete.

**Related routes — cross-reference only; each primary demonstration remains in its assigned module:**

- `/parties/new` — primary module 04; this related reference is not a duplicate primary assignment or blanket action certification.
- `/items/new` — primary module 05; this related reference is not a duplicate primary assignment or blanket action certification.
- `/quotations/new` — primary module 07; this related reference is not a duplicate primary assignment or blanket action certification.
- `/sales-orders/new` — primary module 08; this related reference is not a duplicate primary assignment or blanket action certification.
- `/invoices/new` — primary module 09; this related reference is not a duplicate primary assignment or blanket action certification.
- `/invoices/[id]` — primary module 09; this related reference is not a duplicate primary assignment or blanket action certification.
- `/vendor-bills/new` — primary module 14; this related reference is not a duplicate primary assignment or blanket action certification.
- `/vendor-bills/[id]` — primary module 14; this related reference is not a duplicate primary assignment or blanket action certification.
- `/jobcards/[id]` — primary module 17; this related reference is not a duplicate primary assignment or blanket action certification.
- `/stock-entries/new` — primary module 06; this related reference is not a duplicate primary assignment or blanket action certification.
- `/journals/new` — primary module 28; this related reference is not a duplicate primary assignment or blanket action certification.
- `/back-orders` — primary module 08; this related reference is not a duplicate primary assignment or blanket action certification.
- `/hsn-approvals` — primary module 33; this related reference is not a duplicate primary assignment or blanket action certification.

Many literal validation messages now have disposable evidence, but the 179-entry action matrix is not exhaustive. Capture required fields, invalid email/GSTIN, duplicates, negative quantities, unbalanced journal, excess payment/return, insufficient stock, wrong role and missing links only where actually tested; show the real message and a valid correction.

[EVIDENCE GATE: this cross-module section requires its own recorded proof and measured timing.]

## Module 37 — End-to-end role-based capstone

**Status:** draft; action evidence and timing not complete.

**Related routes — cross-reference only; each primary demonstration remains in its assigned module:**

- `/quotations/[id]` — primary module 07; this related reference is not a duplicate primary assignment or blanket action certification.
- `/sales-orders/[id]` — primary module 08; this related reference is not a duplicate primary assignment or blanket action certification.
- `/invoices/[id]` — primary module 09; this related reference is not a duplicate primary assignment or blanket action certification.
- `/dispatch/[id]` — primary module 10; this related reference is not a duplicate primary assignment or blanket action certification.
- `/payments` — primary module 11; this related reference is not a duplicate primary assignment or blanket action certification.
- `/production/[id]` — primary module 21; this related reference is not a duplicate primary assignment or blanket action certification.
- `/quality/[id]` — primary module 22; this related reference is not a duplicate primary assignment or blanket action certification.
- `/grn/[id]` — primary module 14; this related reference is not a duplicate primary assignment or blanket action certification.
- `/vendor-bills/[id]` — primary module 14; this related reference is not a duplicate primary assignment or blanket action certification.
- `/purchase-returns/[id]` — primary module 15; this related reference is not a duplicate primary assignment or blanket action certification.
- `/vendor-work-orders/[id]` — primary module 26; this related reference is not a duplicate primary assignment or blanket action certification.
- `/vendor-portal` — primary module 27; this related reference is not a duplicate primary assignment or blanket action certification.
- `/vendor-rejections` — primary module 27; this related reference is not a duplicate primary assignment or blanket action certification.
- `/jobcards/[id]` — primary module 17; this related reference is not a duplicate primary assignment or blanket action certification.

Upstream workflow evidence exists, but the integrated all-role capstone is not approved. Follow one disposable customer order from quotation to sales order, invoice, dispatch, receipt and return; follow purchase, production and vendor jobwork with all seven roles only after their scoped evidence and related-data reviews are complete.

[EVIDENCE GATE: this cross-module section requires its own recorded proof and measured timing.]

## Module 38 — Limitations, support checklist and recap

**Status:** draft; action evidence and timing not complete.

**Related routes — cross-reference only; each primary demonstration remains in its assigned module:**

- `/offline` — primary module 01; this related reference is not a duplicate primary assignment or blanket action certification.
- `/notifications` — primary module 02; this related reference is not a duplicate primary assignment or blanket action certification.
- `/back-orders` — primary module 08; this related reference is not a duplicate primary assignment or blanket action certification.
- `/gst-returns` — primary module 33; this related reference is not a duplicate primary assignment or blanket action certification.
- `/invoices/[id]` — primary module 09; this related reference is not a duplicate primary assignment or blanket action certification.
- `/vendor-bills/[id]` — primary module 14; this related reference is not a duplicate primary assignment or blanket action certification.

Recap honestly: Back Order Edit is incomplete-as-wired; offline notification page and TopBar bell can claim read without server confirmation and are incomplete-as-wired; TopBar quick create is limited to eight visible links; GSTR-3B is a draft worksheet; e-invoice is JSON, not IRN; Tally is limited XML/optional push, not bidirectional sync; offline ERP changes are not queued; native print-dialog review remains open. List every still-unverified screen instead of claiming completion.

[EVIDENCE GATE: this cross-module section requires its own recorded proof and measured timing.]

## Final human review checklist

- [ ] Every one of the 118 routes has current-screen evidence or an explicit unavailable label.
- [ ] Every form/action has before/after data evidence and validation coverage; all 179 inventory entries and scoped reviews are resolved.
- [ ] All seven roles are demonstrated, including direct-URL denial where appropriate.
- [ ] Every export is downloaded/opened; all four PrintBar handlers retain scoped evidence and every narrated native Save-as-PDF workflow is manually reviewed.
- [ ] Offline notification/bell, eight-link quick create, Back Order, GST, e-invoice and Tally limitations are accurate in narration and on screen.
- [ ] brag, OmniVoice and voicestudio Hindi auditions completed; natural voice selected by user.
- [ ] Complete script approved by user; no draft marker remains in spoken audio.
- [ ] Final continuous demonstration measures at least 60:00 without static-slide padding.
- [ ] Cursor, zoom/highlights, captions, chapter alignment and screen changes are synchronized in the final rendered-media review.
