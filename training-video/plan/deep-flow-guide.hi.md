# Lastrivon ERP — पूरा कामकाजी फ्लो (गहराई से समझें)

> यह walkthrough guide है; यह rendered/recorded वीडियो नहीं है। पुरानी तेज़ demo recordings हटाई गई हैं। किसी भी action को production पर अभ्यास न करें—नीचे लिखे transactions केवल अलग, disposable और seeded test database में चलाएँ। रकम, tax, stock और ledger की अंतिम पुष्टि record detail/API/ledger में करें; केवल toast को प्रमाण न मानें।

## सीखने का लक्ष्य और तैयारी

इस ERP को modules की menu-list की तरह नहीं, जुड़े हुए कारोबार की तरह सीखें: **master data → खरीद → माल प्राप्ति/QC → stock/ledger → उत्पादन → बिक्री → dispatch → collection → reconciliation/reporting**। हर transaction में पाँच बातें देखें: (1) कौन-सा role action कर सकता है, (2) कौन-सा source record चुना, (3) required fields/validation, (4) submit/approve/post के बाद status और linked records, (5) गलती या duplicate पर सुरक्षित परिणाम।

Demo से पहले अलग database बनाकर migrations/seed चलाएँ; unique test names/number series इस्तेमाल करें। वास्तविक ग्राहक/कर्मचारी का data, वास्तविक credentials, JWT, cookies या निजी documents रिकॉर्ड न हों। Login को हर role से अलग-अलग करके दिखाएँ; passwords को screen/narration/captions में न दिखाएँ। Logout के बाद protected URL खोलकर login redirect verify करें। Role बदले/deactivate किए user को reload करके उसके नए access की पुष्टि करें।

## 1. Login, permissions और शुरुआत

Login page पर email/password दें। सफल login के बाद signed HttpOnly session बनता है; server हर protected request पर active account और live role जाँचता है। गलत password पर generic failure, inactive user पर access denial और logout पर session समाप्त होना दिखाएँ। Browser URL में protected `/home` खोलें—anonymous user को login पर भेजा जाना चाहिए।

Roles को user के काम से जोड़कर समझाएँ: **ADMIN** company-wide configuration/users; **MANAGER** supervisory/approval workflows; **STAFF** सामान्य clerical work; **PROJECT_ENGINEER** assigned project/jobcard scope; **DEPARTMENT_HEAD** विभागीय assignment/review; **OPERATOR** केवल अपना assigned work; **VENDOR** अपने supplier-portal data तक सीमित। Navigation छिपना सुविधा है, security boundary नहीं—API/server पर भी permission enforce होनी चाहिए। किसी दूसरे role से वही page/action खोलकर deny और data scope verify करें।

Dashboard पर pending approvals, recent activity और attention items पढ़ें। KPI को demo data और चुनी हुई अवधि के संदर्भ में समझें। Global search का उपयोग record खोजने के लिए करें; result खोलकर number/party/status मिलाएँ। Sidebar में group खोलें/बंद करें, current page पहचानें, और mobile drawer में Escape तथा बाहर navigation का व्यवहार जाँचें।

## 2. Master setup

पहले **Parties** बनाएँ: Customer/Supplier type, नाम, GSTIN/state code, संपर्क/address, credit limit/days। Duplicate name/GSTIN, गलत GSTIN/state और खाली required field का व्यवहार जाँचें। Supplier और customer को अलग-अलग रखें; आगे के PO/invoice/receipt उन्हीं से link होंगे। Party detail में outstanding और linked documents खोलकर source संबंध समझें।

फिर **Warehouses** में stock रखने की जगह/कोड तय करें। **Items** में unique code/name, Raw/Finished/Consumable type, UOM, category, HSN/GST, purchase/sale rates, minimum stock तथा dimensions/material भरें। Item की unit और stock movement की unit हमेशा समझें—KG और PCS को बिना conversion न मिलाएँ। HSN unknown हो तो urgency/approval route follow करें; approval के बिना tax-sensitive master को मान्य न समझें।

**Machines, Processes, Departments, BOMs** और user roles तैयार करें। BOM में finished product के विरुद्ध component और प्रति unit quantity स्पष्ट रखें; quantity बदलने पर requirement कैसे बदलती है दिखाएँ। User बनाते समय least privilege दें; VENDOR user को सही supplier party से bind करें। HSN approval access role से अलग explicit grant हो सकता है। Settings में company GST/address और document numbering को सावधानी से देखें—number series बदलना अगली documents को प्रभावित कर सकता है।

## 3. Procure-to-pay: Purchase Order से supplier payment तक

1. **Purchase Order** में supplier, expected date, line item, quantity, rate और tax भरें। Subtotal/tax/total को arithmetic से verify करें; दूसरे राज्य के supplier में IGST और उसी राज्य में CGST/SGST का व्यवहार जाँचें। Draft save करने के बाद document number और status खोलें।
2. PO को approval के लिए submit करें। Approver account से pending approval खोलें; source, amount और supplier जाँचकर approve/reject करें। Approval के पहले/बाद status तथा audit trail देखें। Reject होने पर कारण और सुधार का रास्ता स्पष्ट करें।
3. **GRN (Goods Receipt Note)** में supplier और PO link चुनें। Received quantity, vehicle/challan और notes मिलाएँ। कम/ज्यादा delivery को PO से तुलना करें; accepted quantity स्वतः पूरी received quantity मानकर न छोड़ें।
4. GRN पर line-wise QC करें: प्रत्येक line में accepted/rejected मात्रा, rejection reason और warehouse verify करें। Accepted quantity ही usable stock में जाए; rejected माल quarantine/return workflow में रहे। GRN status, Stock Ledger और linked journal खोलकर एक ही receipt का प्रभाव तीनों जगह reconcile करें।
5. **Vendor Bill** में supplier invoice number/reference, due date और GRN/source link दर्ज करें। Bill amount/Tax को receipt और supplier invoice से मिलाएँ। Post to ledger से पहले preview/validation पढ़ें। Post के बाद payable ledger/journal देखें; payment दर्ज करने पर mode/reference और amount चुनें, paid/outstanding पुनः जाँचें। Duplicate bill/payment और overpayment guard का व्यवहार test करें।

## 4. Inventory: opening, transfer, issue और traceability

Opening balance/adjustment केवल authorized role और documented reason के साथ बनाएँ। Stock Entry में source/destination warehouse, item, quantity, date और reason भरें; submit/post के बाद Stock Ledger में in/out, balance, warehouse तथा reference document मिलाएँ। Posting को “save” न समझें—posted transaction financial/quantity state बदलता है। Negative balance/over-issue रोकने वाला validation check करें।

**Issue Slip** से jobcard/work order को material जारी करें। Item, warehouse, lot/source, requested vs issued quantity जाँचें। Material वापस/unused हो तो documented return movement करें—पुराने posted record को चुपचाप बदलने के बजाय reversal/correction flow लें। Customer Material की inward/outward movement कंपनी-owned stock से अलग पहचानें; मालिक, challan, quantity/UOM और वापसी जिम्मेदारी स्पष्ट रखें। Stock report में item/warehouse filter लगाएँ, movement reference खोलें और physical count से discrepancy का सुरक्षित adjustment समझाएँ।

## 5. Plan-to-produce: BOM → jobcard → execution → QC

BOM से finished item की material requirement निकालें। Jobcard में source order/project, target item/quantity, operations और due date रखें। उपलब्ध stock के मुकाबले required material देखें; shortage हो तो purchase suggestion/PO route समझाएँ। Jobcard को जारी करने से पहले customer drawing/revision और attachment permissions जाँचें।

Operator को **केवल उसके assigned काम** की जानकारी दिखनी चाहिए। Department Head विभाग के अनुसार drawing/pages बाँटता है; overlapping page assignments/गलत department को रोकने वाली validation दिखाएँ। Operator अपने काम की शुरुआत/progress/completion दर्ज करे—वह अन्य ऑपरेटर का task न बदल सके। Department Head submitted work को review/approve या correction के लिए वापस करे। Assignment events में actor/time/status पढ़ें। Engineer `/my-projects` और jobcard details से assigned scope/progress देखता है।

Production batch/completion पर input, good output, scrap/rework और quantity reconciliation करें। QC result में source jobcard/batch, measured value, tolerance, pass/fail और rejection reason जोड़ें। Failed QC को pass stock में न जाने दें; rework/reinspection का नया trace रखें। Machine/process scheduling बदलने पर saved plan दोबारा खोलें। हर status transition से पहले/बाद jobcard, stock ledger, production batch और QC source links का मिलान करें।

## 6. Outsourced jobwork/vendor lifecycle

Vendor Work Order में supplier, item, issued quantity, due date, rate, drawing और line-level requirements तय करें। Issue करने पर stock company warehouse से vendor/jobwork account में जाए; challan/reference देखें। Vendor portal login से केवल अपने work orders/delivery submission दिखाएँ। Vendor को internal approvals, दूसरे supplier का data, या issue/QC disposition action उपलब्ध नहीं होना चाहिए।

Vendor delivery लौटे तो delivery quantity और challan मिलाएँ। GRN में line-wise accepted/rejected/returned quantity दें; accepted quantity stock में और rejected quantity quarantine में जाए। Jobwork/VWO/GRN/stock/journal सभी linked records में received-good quantity समान हो। Rejection disposition में rework, return या scrap का कारण, approver और quantity रखें; quantity original rejected limit से अधिक न हो। Repeat submit/receive/approve पर duplicate stock/journal न बने—concurrency और duplicate clicks भी disposable DB में जाँचें।

## 7. Quote-to-cash: quotation से collection तक

Quotation में customer, validity, line price/discount/tax और terms भरें; margin/total और expiry verify करें। Customer approval के बाद Sales Order बनाएँ या convert करें—source quotation से line/price lineage मिलाएँ। Order status और pending quantity की गणना जाँचें।

Invoice बनाने से पहले customer GST details, order/dispatch eligibility, line quantity/rate, tax, due date और outstanding credit देखें। Invoice post/issue के बाद number, taxable value, CGST/SGST/IGST, grand total और accounting journal verify करें। Print/PDF में seller/buyer, GSTIN, item/HSN, amounts और amount-in-words जाँचें। E-invoice IRN या GST portal filing को उपलब्ध integration के बिना “हो गया” न बताएं—यदि endpoint केवल draft/export बनाता है तो उसी सीमा को साफ़ कहें।

Dispatch challan में invoice/order, vehicle, driver और item-wise quantity दर्ज करें। Dispatch action stock घटाता है; delivery confirmation के बाद status बदलना चाहिए। Invoice quantity से अधिक dispatch reject होना चाहिए। Cancel/reverse पर stock ठीक उतना restore हो और history सुरक्षित रहे। Payment receipt में party, mode/reference, date और invoice allocations दें। Allocation total receipt से अधिक न हो; partial payment के बाद invoice balance और party ledger reconcile करें।

Sales return/credit note में original invoice line/source, accepted return quantity, reason, tax reversal और warehouse verify करें। Same invoice quantity दो बार return न हो। Return stock में तभी आए जब QC/return policy अनुमति दे। Credit note और journal को invoice, payment allocations और receivable aging के साथ मिलाएँ।

## 8. Accounting, reports और GST exports

Expenses में category, date, tax, mode और proof/reference रखें; post के बाद debit/credit account देखें। Journal entry में debit = credit और account mapping verify करें। Trial Balance balanced होना आवश्यक है; General Ledger में source document तक drill-through करें। P&L अवधि और revenue/return handling समझाएँ। Receivable/payable aging due-date के आधार पर invoice/payment net position दिखाए—party ledger से sample row मिलाएँ। GST return/export को filing प्रमाण न कहें: downloaded CSV/XML को inspect करें और स्पष्ट करें कि submission/IRN integration अलग उपलब्धता पर निर्भर है।

## 9. Lead, approval, analytics, notifications, offline और mobile

CRM lead में source, contact, stage, owner/follow-up रखें; stage बदलने पर next action track करें। Approvals inbox में केवल अपने role के योग्य requests खोलें; record details और audit log पढ़कर action लें। Notifications को source record से खोलें; notification badge को transaction completion का विकल्प न मानें। अगर Mark read/all save नहीं रहता तो उसे incomplete व्यवहार के रूप में बताएँ।

Sales/inventory/production analytics में date window, filter और source totals समझें। Dataset सीमाएँ और definitions बताए बिना chart को accounting source of truth न कहें। PWA install prompt browser-supported context में user action से खुलता है। Offline रहते हुए generic offline page और reconnect behavior दिखाएँ: **ERP data, forms, business mutations offline cache/queue नहीं होते**। Reconnect पर unsent action को server-confirmed status के बिना complete न मानें। Mobile drawer, safe-area, horizontal table scroll और touch targets दिखाएँ।

## 10. End-of-flow reconciliation और failure drills

एक test customer/supplier के लिए PO → GRN accepted/rejected → vendor bill/payment और quote/order → invoice → dispatch → receipt → return/credit note chain पूरा करें। हर document number को note करके source/child references खोलें। Stock opening + receipts + production receipts − issues − dispatch ± returns = closing balance; accounts mein journal debit/credit balanced; customer/vendor outstanding = invoices/bills − allocated receipts/payments ± notes होना चाहिए। Discrepancy पर source rows/filters/date range जाँचें; direct DB edits न करें।

Failure drills: invalid required field; duplicate number/source; wrong role; stale session; deactivated user; over-receipt/over-dispatch; duplicate payment allocation; rejected QC without reason; stock shortage; offline submit; bad date/tax; cancelled/repeated status transition. प्रत्येक में expected HTTP/UI validation, unchanged business records, audit trail और recovery path capture करें। Error में sensitive password/token/data expose नहीं होना चाहिए।

## Recording checklist

प्रत्येक screen पर: module का उद्देश्य → authorized role → real UI action → field/validation rationale → before/after status → linked ledger/source → common error → safe recovery। Cursor/zoom field के ऊपर रहे; 2–4 सेकंड पढ़ने का समय दें; final captions Hindi में sync करें; document/customer names test data हों। पूरी course duration वास्तविक demonstrated flow से मापें—मनमाने runtime के लिए खाली narration/slide padding न डालें। हर claimed button/action के लिए fresh test evidence रखें; incomplete integration/behavior को on-screen label और voice दोनों में साफ़ बताएँ।
