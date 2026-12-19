// WORK IN PROGRESS: current-UI course flow derived from the legacy diagnostic.
// It is not yet complete course coverage. Requires BASE_URL and TRAINING_USERS_JSON.
// Mutates only the explicitly configured disposable training server.
// Disposable user creation/login also requires local-only TRAINING_GENERATED_USER_PASSWORD.
import { expect } from "../../lastrivon-erp/node_modules/@playwright/test/index.mjs";
import { act, autoConfirm, choose, control, expectStatus, fill, go as baseGo, hooks, line, login, mini, save, select } from "../../lastrivon-erp/e2e/lib.mjs";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import { createCapstoneAddons } from "./course-capstone-addons.mjs";

const users = Object.fromEntries((JSON.parse(process.env.TRAINING_USERS_JSON || "[]")).map(([role, email, password]) => [role, { email, password }]));
for (const role of ["ADMIN", "MANAGER", "STAFF", "PROJECT_ENGINEER", "DEPARTMENT_HEAD", "OPERATOR", "VENDOR"]) {
  if (!users[role]) throw new Error(`TRAINING_USERS_JSON is missing ${role}`);
}
const drawingFixture = fileURLToPath(new URL("../../lastrivon-erp/e2e/fixtures/DRG-VB40-assembly.pdf", import.meta.url));

const U = process.env.FLOW_SUFFIX || Date.now().toString(36).slice(-4).toUpperCase(); // persisted between bounded segments
const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
const plus = (d) => new Date(Date.parse(today) + d * 86400000).toISOString().slice(0, 10);

export const ctx = {
  suffix: U,
  customer: `Sahyadri Valves ${U}`,
  supplier: `Deccan Metals ${U}`,
  raw: `RM-SS304-${U}`,
  fg: `FG-VALVE-${U}`,
  wh: `WH-${U}`,
  ids: {},
  numbers: {},
};

const backorderItemNames = {
  "FG-FLANGE-DN50-SS304": "Machined Flange DN50 SS304",
  "FG-STUD-BOLT-KIT": "Stud Bolt Kit ASTM",
};

async function go(p, path) {
  await baseGo(p, path);
  // Recording restores the caption in the new document and revalidates its font
  // after every full navigation. The default non-recording hook is a no-op.
  await hooks.pause("navigation");
}

async function readJsonBounded(response, milliseconds = 10000) {
  let timer;
  try {
    return await Promise.race([
      response.json(),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`Response body read exceeded ${milliseconds}ms`)), milliseconds); }),
    ]);
  } finally { clearTimeout(timer); }
}

async function rememberNumber(p, key, prefix) {
  const heading = await p.locator("main h1").first().innerText();
  ctx.numbers[key] = heading.replace(new RegExp(`^${prefix}\s*`, "i"), "").trim();
}

async function fillProductionCompletion(p, good, rejected) {
  await fill(p, "Good produced qty", good);
  await fill(p, "Rejected qty (no stock-in)", rejected);
  const actual = p.locator("main input[aria-label^='Actual consumed for']");
  const count = await actual.count();
  if (!count) throw new Error("Production completion has no leaf-material rows");
  for (let i = 0; i < count; i++) {
    const row = actual.nth(i).locator("xpath=ancestor::tr[1]");
    const planned = Number((await row.locator("td").nth(1).innerText()).replace(/[^0-9.-]/g, ""));
    await actual.nth(i).fill(String(planned));
  }
  await act(p, "Complete and post stock");
}

function sourceDocumentSelect(p, label) {
  return p.locator("main form label").filter({ hasText: new RegExp(`^${label}`) }).locator("select").first();
}

async function createSourceReturn(p, documentLabel, documentText, itemText, qty) {
  await choose(sourceDocumentSelect(p, documentLabel), documentText);
  const row = p.locator("main tbody tr").filter({ hasText: itemText }).first();
  await row.locator("input[aria-label^='Return quantity for line']").fill(String(qty));
  const reason = p.locator("main form label").filter({ hasText: /^Reason \/ notes/ }).locator("input").first();
  await reason.fill("Training return with source-derived rate, GST and warehouse");
  return save(p, /^create return/i);
}

async function actWithin(scope, name) {
  const button = scope.getByRole("button", { name, exact: true });
  const [response] = await Promise.all([
    scope.page().waitForResponse((r) => r.url().includes("/api/") && ["POST", "PUT"].includes(r.request().method()), { timeout: 20000 }),
    button.click(),
  ]);
  if (!response.ok()) {
    const body = await readJsonBounded(response, 5000).catch(() => ({}));
    throw new Error(`Action "${name}" -> HTTP ${response.status()}: ${body.error || ""}`);
  }
  await scope.page().waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});
  await scope.page().waitForTimeout(350);
}

function drawingRows(p) {
  return p.getByRole("link", { name: ctx.numbers.drawing, exact: true })
    .locator("xpath=ancestor::div[contains(@class, 'px-4') and contains(@class, 'py-3')][1]");
}

async function submitDrawing(p, row, remarks) {
  await row.getByRole("button", { name: "Submit for review", exact: true }).click();
  await row.locator("textarea").last().fill(remarks);
  await actWithin(row, "Confirm submission");
  await expect(row).toContainText(/submitted/i);
}

async function postJson(p, scope, buttonName, apiPath) {
 const button = typeof buttonName === "string" ? scope.getByRole("button", { name: buttonName, exact: true }) : scope.getByRole("button", { name: buttonName }).last();
 const [response] = await Promise.all([
  p.waitForResponse((r) => {
   const pathname = new URL(r.url()).pathname;
   const pathMatches = apiPath instanceof RegExp ? apiPath.test(pathname) : pathname === apiPath;
   return pathMatches && ["POST", "PUT", "PATCH"].includes(r.request().method());
  }, { timeout: 20000 }),
  button.click(),
 ]);
 if (!response.ok()) {
  const data = await readJsonBounded(response, 5000).catch(() => ({}));
  throw new Error(`${buttonName} -> HTTP ${response.status()}: ${data.error || "Action failed"}`);
 }
 const data = await readJsonBounded(response);
 await p.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});
 await p.waitForTimeout(350);
 return data;
}

async function saveJson(p, apiPath, buttonName = /^save$/i) {
 const before = p.url();
 const data = await postJson(p, p.locator("main"), buttonName, apiPath);
 await p.waitForURL((url) => url.toString() !== before, { timeout: 20000 });
 await p.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});
 return data;
}

async function setRole(p, role) {
 await p.context().clearCookies();
 await login(p, users[role].email, users[role].password);
}

function generatedTrainingUserPassword() {
 const password = process.env.TRAINING_GENERATED_USER_PASSWORD;
 if (!password) throw new Error("Set TRAINING_GENERATED_USER_PASSWORD from local-only configuration for disposable user steps; never commit it");
 return password;
}

async function getTrainingApi(p, apiPath) {
 const origin = new URL(p.url()).origin;
 const response = await p.request.get(`${origin}${apiPath}`, { timeout: 15000 });
 if (!response.ok()) {
  const body = await readJsonBounded(response, 5000).catch(() => ({}));
  throw new Error(`GET ${apiPath} -> HTTP ${response.status()}: ${body.error || "Request failed"}`);
 }
 return readJsonBounded(response);
}

async function trainingApiError(p, apiPath, data, expectedStatus, expectedError = null) {
 const origin = new URL(p.url()).origin;
 const response = await p.request.post(`${origin}${apiPath}`, { data, timeout: 15000 });
 const body = await readJsonBounded(response).catch(() => ({}));
 if (response.status() !== expectedStatus || !body.error || (expectedError && body.error !== expectedError)) {
  throw new Error(`Unexpected guard for POST ${apiPath}: expected ${expectedStatus} ${expectedError || "an error"}; received ${response.status()} ${JSON.stringify(body)}`);
 }
 return { status: response.status(), error: body.error };
}

async function actionAuditVwo(p, id, vendorPortal = false) {
 const rows = await getTrainingApi(p, vendorPortal ? "/api/vendor-portal" : "/api/vendor-work-orders");
 const order = rows.find((row) => row.id === id);
 if (!order) throw new Error(`Vendor work order ${id} is outside the current role's scoped API result`);
 return order;
}

function actionAuditVwoSnapshot(order) {
 return {
  id: order.id, number: order.number, status: order.status, submittedAt: order.submittedAt || null,
  lines: order.lines.map((line) => ({ id: line.id, qtyOrdered: Number(line.qtyOrdered), qtySent: Number(line.qtySent), qtyReceived: Number(line.qtyReceived), qtyRejected: Number(line.qtyRejected), warehouseId: line.warehouseId })),
  deliveries: order.deliveries.map((delivery) => ({ id: delivery.id, number: delivery.number, direction: delivery.direction, status: delivery.status, grn: delivery.grn ? { id: delivery.grn.id, number: delivery.grn.number, status: delivery.grn.status } : null, lines: delivery.lines.map((line) => ({ workOrderLineId: line.workOrderLineId, qty: Number(line.qty), qtyAccepted: Number(line.qtyAccepted ?? 0), qtyRejected: Number(line.qtyRejected ?? 0) })) })),
  jobworkChallans: order.jobworkChallans.map((challan) => ({ id: challan.id, number: challan.number, status: challan.status })),
 };
}

async function createBackorderSalesOrder(p, key, lines) {
 if (ctx.ids[key]) {
  await go(p, `/sales-orders/${ctx.ids[key]}`);
  await rememberNumber(p, key, "Sales Order");
  await expectStatus(p, /processing/i);
  return;
 }
 await go(p, "/sales-orders/new");
 await select(p, "Customer", ctx.customer);
 await fill(p, "Date", today);
 await fill(p, "Notes", `Back-order controlled training ${key} ${U}`);
 for (let i = 0; i < lines.length; i++) await line(p, i, lines[i].item, [lines[i].description, lines[i].qty, lines[i].rate]);
 const data = await saveJson(p, "/api/sales-orders", /^create/i);
 ctx.ids[key] = data.id;
 await rememberNumber(p, key, "Sales Order");
 if (await p.getByRole("button", { name: "Confirm", exact: true }).count()) await act(p, "Confirm");
 await act(p, "Start Processing");
 await expectStatus(p, /processing/i);
}

async function dispatchBackorder(p, soKey, dcKey, lines) {
 // A failed assertion must not submit an already-created training dispatch twice.
 if (ctx.ids[dcKey]) {
  await go(p, `/dispatch/${ctx.ids[dcKey]}`);
  await rememberNumber(p, dcKey, "Dispatch Challan");
  if (await p.getByRole("button", { name: "Dispatch (stock OUT)", exact: true }).count()) await act(p, "Dispatch (stock OUT)");
  await expectStatus(p, /dispatched/i);
  return;
 }
 await go(p, "/dispatch/new");
 await select(p, "Outward Party (not necessarily Bill To)", ctx.customer);
 await control(p, "Sales order (optional)").selectOption(String(ctx.ids[soKey]));
 await fill(p, "Vehicle no", `MH12BO${U}`);
 await fill(p, "Notes", `Partial dispatch for ${ctx.numbers[soKey]}`);
 for (let i = 0; i < lines.length; i++) await line(p, i, lines[i].item, [lines[i].qty]);
 const data = await saveJson(p, "/api/dispatch", /^create/i);
 ctx.ids[dcKey] = data.id;
 await rememberNumber(p, dcKey, "Dispatch Challan");
 await act(p, "Dispatch (stock OUT)");
 await expectStatus(p, /dispatched/i);
}

async function downloadClick(p, button) {
 const [download] = await Promise.all([p.waitForEvent("download", { timeout: 15000 }), button.click()]);
 const file = await download.path();
 if (!file) throw new Error(`Download ${download.suggestedFilename()} has no local file`);
 const buffer = fs.readFileSync(file);
 if (!buffer.length) throw new Error(`Download ${download.suggestedFilename()} is empty`);
 return { filename: download.suggestedFilename(), buffer, text: buffer.toString("utf8") };
}

function trainingRouteTemplates() {
  const inventory = JSON.parse(fs.readFileSync(fileURLToPath(new URL("../source-inventory.json", import.meta.url)), "utf8"));
  return inventory.routes.map((entry) => entry.route);
}

async function auditFormValidationAndCancel(p, route) {
  await go(p, route);
  if (new URL(p.url()).pathname !== route) return { route, skipped: `Redirected to ${new URL(p.url()).pathname}` };
  if (route === "/sales-returns/new") await choose(sourceDocumentSelect(p, "Invoice"), ctx.customer);
  if (route === "/purchase-returns/new") await choose(sourceDocumentSelect(p, "Accepted GRN"), ctx.supplier);
  const controls = p.locator("main form input:visible, main form select:visible, main form textarea:visible");
  const invalid = await controls.evaluateAll((elements) => elements.filter((element) => !element.checkValidity()).map((element) => ({
    label: (element.closest("label")?.querySelector("span")?.innerText || element.getAttribute("aria-label") || element.getAttribute("name") || element.getAttribute("placeholder") || element.tagName).trim().slice(0, 200),
    required: element.required,
    validationMessage: element.validationMessage,
  })));
  let emptySubmit = "not-attempted-no-native-invalid-control";
  let validationHttp = null;
  let activeValidationMessage = "";
  if (invalid.length) {
    const submit = p.locator("main").getByRole("button", { name: /^(Create|Save|Post receipt)/i }).first();
    if (!(await submit.count())) {
      emptySubmit = "not-attempted-no-submit-button";
    } else {
      const responsePromise = p.waitForResponse((response) => response.url().includes("/api/") && ["POST", "PUT", "PATCH", "DELETE"].includes(response.request().method()), { timeout: 1800 }).catch(() => null);
      await submit.click();
      const response = await responsePromise;
      if (response) {
        const body = await response.json().catch(() => ({}));
        if (response.ok()) throw new Error(`${route} empty/invalid form unexpectedly succeeded with HTTP ${response.status()}`);
        validationHttp = { status: response.status(), error: body.error || body.message || "" };
        emptySubmit = "server-rejected";
      } else {
        emptySubmit = "native-validation-blocked-no-api-mutation";
      }
      activeValidationMessage = await p.evaluate(() => document.activeElement?.validationMessage || "");
    }
  }
  const marker = `Cancel Must Not Save ${U}`;
  const markerControl = p.locator("main form input:visible[type='text'], main form input:visible:not([type]), main form textarea:visible").first();
  let markerFilled = false;
  if (await markerControl.count()) {
    await markerControl.fill(marker);
    markerFilled = true;
  }
  const cancel = p.locator("main").getByRole("button", { name: "Cancel", exact: true }).first();
  const cancelLink = p.locator("main").getByRole("link", { name: "Cancel", exact: true }).first();
  const cancelControl = (await cancel.count()) ? cancel : cancelLink;
  if (!(await cancelControl.count())) return { route, invalid, emptySubmit, validationHttp, activeValidationMessage, cancelFound: false, markerFilled };
  const mutations = [];
  const listener = (response) => {
    if (response.url().includes("/api/") && ["POST", "PUT", "PATCH", "DELETE"].includes(response.request().method())) mutations.push({ method: response.request().method(), path: new URL(response.url()).pathname, status: response.status() });
  };
  p.on("response", listener);
  await cancelControl.click();
  await p.waitForTimeout(600);
  p.off("response", listener);
  if (mutations.length) throw new Error(`${route} Cancel emitted a mutation: ${JSON.stringify(mutations)}`);
  const cancelFinalPath = new URL(p.url()).pathname;
  await go(p, route);
  const markerAbsent = !markerFilled || !(await p.locator("body").innerText()).includes(marker);
  if (!markerAbsent) throw new Error(`${route} unsaved Cancel marker remained after reopening the form`);
  return { route, invalid, emptySubmit, validationHttp, activeValidationMessage, cancelFound: true, cancelFinalPath, cancelMutations: mutations.length, markerFilled, markerAbsent };
}

async function auditNegativeReturn(p, mode) {
  const sales = mode === "sales";
  const route = sales ? "/sales-returns/new" : "/purchase-returns/new";
  const apiPath = sales ? "/api/sales-returns" : "/api/purchase-returns";
  await go(p, route);
  const origin = new URL(p.url()).origin;
  const before = await (await p.request.get(`${origin}${apiPath}`)).json();
  const documentSelect = sourceDocumentSelect(p, sales ? "Invoice" : "Accepted GRN");
  await choose(documentSelect, sales ? ctx.customer : ctx.supplier);
  const create = p.getByRole("button", { name: "Create Return", exact: true });
  await create.click();
  const emptyError = "Enter a positive return quantity for at least one source line. Every sales line also needs a dispatched source.";
  await expect(p.locator("main")).toContainText(emptyError);
  const row = p.locator("main tbody tr").first();
  const quantity = row.locator("input[aria-label^='Return quantity for line']");
  const ariaLabel = await quantity.getAttribute("aria-label");
  const lineId = Number(ariaLabel.match(/(\d+)$/)[1]);
  const itemId = Number((await row.innerText()).match(/Item ID\s+(\d+)/)?.[1]);
  const maximum = Number(await quantity.getAttribute("max"));
  const documentId = Number(await documentSelect.inputValue());
  if (!lineId || !itemId || !(maximum > 0) || !documentId) throw new Error(`${mode} return source metadata is incomplete`);
  let dispatchLineId = null;
  if (sales) {
    const dispatch = row.locator("select[aria-label^='Dispatch source for line']");
    if (!(await dispatch.count())) throw new Error("Sales return line has no dispatch source selector");
    let dispatchValue = await dispatch.inputValue();
    if (!dispatchValue) {
      await dispatch.selectOption({ index: 1 });
      dispatchValue = await dispatch.inputValue();
    }
    dispatchLineId = Number(dispatchValue);
    if (!dispatchLineId) throw new Error("Sales return dispatch source could not be resolved");
  }
  const excessive = maximum + 1;
  await quantity.fill(String(excessive));
  const nativeMessage = await quantity.evaluate((element) => element.validationMessage);
  const nativeResponsePromise = p.waitForResponse((response) => new URL(response.url()).pathname === apiPath && response.request().method() === "POST", { timeout: 1500 }).catch(() => null);
  await create.click();
  const nativeResponse = await nativeResponsePromise;
  if (nativeResponse) throw new Error(`${mode} over-limit return reached the server despite native range validation: HTTP ${nativeResponse.status()}`);
  if (!nativeMessage) throw new Error(`${mode} over-limit return had no native validation message`);
  const payload = sales ? {
    invoiceId: documentId, date: today, reason: `Excess sales return ${U}`, notes: `Excess sales return ${U}`,
    lines: [{ invoiceLineId: lineId, dispatchLineId, itemId, qty: excessive }],
  } : {
    grnId: documentId, date: today, reason: `Excess purchase return ${U}`, notes: `Excess purchase return ${U}`,
    lines: [{ grnLineId: lineId, itemId, qty: excessive }],
  };
  const response = await p.request.post(`${origin}${apiPath}`, { data: payload });
  const body = await response.json().catch(() => ({}));
  if (response.status() !== 422 || !String(body.error).startsWith("Return exceeds")) throw new Error(`Unexpected ${mode} over-return result: ${response.status()} ${JSON.stringify(body)}`);
  const after = await (await p.request.get(`${origin}${apiPath}`)).json();
  if (after.length !== before.length) throw new Error(`${mode} rejected return changed the record count`);
  return { mode, emptyError, sourceLineId: lineId, maximum, excessive, nativeMessage, nativeRequestSent: false, server: { status: response.status(), error: body.error }, recordsBefore: before.length, recordsAfter: after.length, rejectedReturnSaved: false };
}

async function checkRoute(p, path, expected) {
 await go(p, path);
 const main = p.locator("main");
 await expect(main).toBeVisible();
 if (expected) await expect(main).toContainText(expected);
 const text = await main.innerText();
 if (/this page could not be found|access denied|you are not authorized/i.test(text)) throw new Error(`Unexpected denial/not-found at ${path}`);
 return { path, finalPath: new URL(p.url()).pathname, heading: await p.locator("h1").first().innerText().catch(() => "") };
}

function operationContainer(p, processName) {
 return p.getByText(processName, { exact: true }).first()
  .locator("xpath=ancestor::div[contains(@class, 'space-y-3') and contains(@class, 'px-4')][1]");
}

function operationTaskRow(p) {
 return p.getByText(ctx.numbers.operationInstructions, { exact: true }).last()
  .locator("xpath=ancestor::div[contains(@class, 'space-y-2') and contains(@class, 'px-4')][1]");
}

/** Temporarily replace the runner's accept-all dialog handler for Cancel tests. */
async function withDialogs(p, handler, action) {
 p.removeAllListeners("dialog");
 let dialogError = null;
 const listener = (dialog) => { Promise.resolve(handler(dialog)).catch((error) => { dialogError = error; }); };
 p.on("dialog", listener);
 try {
  const value = await action();
  await p.waitForTimeout(100);
  if (dialogError) throw dialogError;
  return value;
 } finally {
  p.off("dialog", listener);
  autoConfirm(p);
 }
}

/** Exercise the shared non-jobcard attachment panel against one disposable ref. */
async function exerciseSimpleAttachmentPanel(p, { refType, refId, route, heading, filename, readOnlyRole }) {
 await setRole(p, "ADMIN");
 await go(p, route);
 const origin = new URL(p.url()).origin;
 const collectionPath = `/api/attachments/${refType}/${refId}`;
 const filePath = (id) => `/api/attachments/file/${id}`;
 const panel = () => p.getByText(heading, { exact: true }).locator("xpath=ancestor::div[contains(@class, 'rounded-xl')][1]");
 const card = () => panel().getByText(filename, { exact: true }).locator("xpath=ancestor::div[contains(@class, 'rounded-lg') and contains(@class, 'border')][1]");
 const list = async () => {
  const response = await p.request.get(`${origin}${collectionPath}`);
  if (!response.ok()) throw new Error(`${refType} attachment list HTTP ${response.status()}`);
  return response.json();
 };
 await expect(panel()).toBeVisible();
 const initiallyEmpty = (await list()).length === 0;
 if (!initiallyEmpty) throw new Error(`${refType} panel test requires a fresh record with no attachments`);

 const [invalidResponse] = await Promise.all([
  p.waitForResponse((response) => new URL(response.url()).pathname === collectionPath && response.request().method() === "POST"),
  panel().locator("input[type=file]").setInputFiles({ name: `invalid-${refType}-${U}.pdf`, mimeType: "application/pdf", buffer: Buffer.from("not a PDF") }),
 ]);
 const invalidBody = await invalidResponse.json().catch(() => ({}));
 if (invalidResponse.status() !== 400 || !String(invalidBody.error).includes("File contents do not match declared type")) throw new Error(`Unexpected invalid ${refType} upload: ${invalidResponse.status()} ${JSON.stringify(invalidBody)}`);
 await expect(panel()).toContainText("File contents do not match declared type");
 if ((await list()).length !== 0) throw new Error(`Rejected ${refType} upload created a row`);

 const [uploadResponse] = await Promise.all([
  p.waitForResponse((response) => new URL(response.url()).pathname === collectionPath && response.request().method() === "POST"),
  panel().locator("input[type=file]").setInputFiles({ name: filename, mimeType: "application/pdf", buffer: fs.readFileSync(drawingFixture) }),
 ]);
 const uploaded = await uploadResponse.json().catch(() => ([]));
 if (uploadResponse.status() !== 201 || !Array.isArray(uploaded) || !uploaded[0]?.id) throw new Error(`${refType} upload failed: ${uploadResponse.status()} ${JSON.stringify(uploaded)}`);
 const attachmentId = uploaded[0].id;
 await go(p, route);
 await expect(card()).toBeVisible();
 const [viewResponse] = await Promise.all([
  p.waitForResponse((response) => new URL(response.url()).pathname === filePath(attachmentId) && response.request().method() === "GET"),
  card().getByRole("button", { name: "View", exact: true }).click(),
 ]);
 if (!viewResponse.ok()) throw new Error(`${refType} attachment view HTTP ${viewResponse.status()}`);
 const viewer = p.locator("div.fixed").filter({ has: p.locator(`iframe[title='${filename}']`) }).last();
 await expect(viewer).toBeVisible();
 await viewer.getByRole("button", { name: "✕", exact: true }).click();
 const downloaded = await downloadClick(p, card().getByRole("link", { name: "Download", exact: true }));
 if (downloaded.filename !== filename || Buffer.compare(downloaded.buffer, fs.readFileSync(drawingFixture)) !== 0) throw new Error(`${refType} download differs from the uploaded PDF`);

 let cancelDialogs = 0;
 let cancelDeleteRequests = 0;
 const countDeletes = (request) => {
  if (request.method() === "DELETE" && new URL(request.url()).pathname === filePath(attachmentId)) cancelDeleteRequests += 1;
 };
 p.on("request", countDeletes);
 try {
  await withDialogs(p, async (dialog) => { cancelDialogs += 1; await dialog.dismiss(); }, async () => {
   await card().getByRole("button", { name: "Delete", exact: true }).click();
   await p.waitForTimeout(350);
  });
 } finally { p.off("request", countDeletes); }
 if (cancelDialogs !== 1 || cancelDeleteRequests !== 0) throw new Error(`${refType} delete Cancel sent a request or missed the dialog`);
 await go(p, route);
 await expect(card()).toBeVisible();
 if (!(await p.request.get(`${origin}${filePath(attachmentId)}`)).ok()) throw new Error(`${refType} cancel-delete removed the file`);

 await setRole(p, readOnlyRole);
 await go(p, route);
 const readOnlyPanel = panel();
 const readOnlyPageVisible = await readOnlyPanel.count() > 0 && await readOnlyPanel.isVisible().catch(() => false);
 const readOnlyUploadControls = readOnlyPageVisible ? await readOnlyPanel.locator("input[type=file]").count() : 0;
 const readOnlyDeleteControls = readOnlyPageVisible ? await readOnlyPanel.getByRole("button", { name: "Delete", exact: true }).count() : 0;
 if (readOnlyRole === "PROJECT_ENGINEER" && (!readOnlyPageVisible || readOnlyUploadControls || readOnlyDeleteControls)) throw new Error(`${refType} read-only role can see mutation controls`);
 if (readOnlyRole !== "PROJECT_ENGINEER" && readOnlyPageVisible) throw new Error(`${refType} denied role unexpectedly opened the detail panel`);
 const deniedUpload = await p.request.post(`${origin}${collectionPath}`, { multipart: { category: "GENERAL", files: { name: `denied-${refType}-${U}.pdf`, mimeType: "application/pdf", buffer: fs.readFileSync(drawingFixture) } } });
 const deniedUploadBody = await deniedUpload.json().catch(() => ({}));
 const deniedDelete = await p.request.delete(`${origin}${filePath(attachmentId)}`);
 const deniedDeleteBody = await deniedDelete.json().catch(() => ({}));
 if (deniedUpload.status() !== 403 || deniedDelete.status() !== 403) throw new Error(`${refType} read-only API guards failed: upload ${deniedUpload.status()}, delete ${deniedDelete.status()}`);

 await setRole(p, "ADMIN");
 await go(p, route);
 await expect(card()).toBeVisible();
 if ((await list()).length !== 1) throw new Error(`${refType} denied mutations changed attachment rows`);
 const [deleteResponse] = await Promise.all([
  p.waitForResponse((response) => new URL(response.url()).pathname === filePath(attachmentId) && response.request().method() === "DELETE"),
  card().getByRole("button", { name: "Delete", exact: true }).click(),
 ]);
 const deleteBody = await deleteResponse.json().catch(() => ({}));
 if (!deleteResponse.ok()) throw new Error(`${refType} delete failed: ${deleteResponse.status()} ${deleteBody.error || ""}`);
 await go(p, route);
 if (await p.getByText(filename, { exact: true }).count()) throw new Error(`${refType} deleted attachment remains visible`);
 const missing = await p.request.get(`${origin}${filePath(attachmentId)}`);
 if (missing.status() !== 404 || (await list()).length !== 0) throw new Error(`${refType} delete did not remove row/file`);
 return {
  refType, refId, attachmentId, heading,
  invalidUpload: { status: invalidResponse.status(), error: invalidBody.error, rowCreated: false },
  uploadStatus: uploadResponse.status(), viewStatus: viewResponse.status(),
  download: { filename: downloaded.filename, bytes: downloaded.buffer.length, exactFixtureMatch: true },
  cancelDelete: { dialogs: cancelDialogs, requests: cancelDeleteRequests, persistedAfterReopen: true },
  readOnly: { role: readOnlyRole, panelVisible: readOnlyPageVisible, uploadControls: readOnlyUploadControls, deleteControls: readOnlyDeleteControls, uploadStatus: deniedUpload.status(), uploadError: deniedUploadBody.error, deleteStatus: deniedDelete.status(), deleteError: deniedDeleteBody.error, rowsUnchanged: true },
  deleteStatus: deleteResponse.status(), missingAfterDelete: missing.status(), finalRows: 0,
 };
}

async function disposeVendorRejection(p, type, qty, reason) {
 const card = p.locator("main article").filter({ hasText: ctx.numbers.vendorRejection });
 const details = card.locator("details").filter({ hasText: /Dispose/ });
 if (!(await details.evaluate((element) => element.open))) await details.locator("summary").click();
 await choose(details.getByLabel("Disposition"), type);
 await details.getByLabel("Quantity").fill(String(qty));
 await details.getByLabel("Reason *").fill(reason);
 return postJson(p, details, "Save disposition", `/api/vendor-rejections/${ctx.ids.vendorRejection}/dispose`);
}

/** Each step: { id, module, title, run(page) }. Steps run in order and share ctx. */
export const steps = [
  // ───────────── Masters ─────────────
  { id: "login", module: "Login", title: "Admin login", run: async (p) => login(p, users.ADMIN.email, users.ADMIN.password) },
  { id: "home", module: "Dashboard", title: "Dashboard overview", run: async (p) => {
    await go(p, "/home");
    await expect(p.locator("main")).toContainText(/attention|recent|pending/i);
  } },
  { id: "customer", module: "Parties", title: "New customer", run: async (p) => {
    await go(p, "/parties/new");
    await fill(p, "Name", ctx.customer);
    await select(p, "Type", "Customer");
    await fill(p, "GSTIN", "27AAKCS4821M1Z3");
    await fill(p, "GST state code", 27);
    await fill(p, "Email", `purchase.${U.toLowerCase()}@sahyadri.example.com`);
    await fill(p, "Phone", "9822012345");
    await fill(p, "Address", "Plot 18, MIDC Chakan Phase 2");
    await fill(p, "City", "Pune");
    await fill(p, "Pincode", "410501");
    await fill(p, "MSEB consumer no.", "170019283746");
    await fill(p, "Credit limit (₹)", 800000);
    await fill(p, "Credit days", 30);
    ctx.ids.customer = (await saveJson(p, "/api/parties")).id;
  } },
  { id: "supplier", module: "Parties", title: "New supplier (Gujarat, IGST)", run: async (p) => {
    await go(p, "/parties/new");
    await fill(p, "Name", ctx.supplier);
    await select(p, "Type", "Supplier");
    await fill(p, "GSTIN", "24AAHFD7712Q1ZK");
    await fill(p, "GST state code", 24);
    await fill(p, "Email", `sales.${U.toLowerCase()}@deccanmetals.example.com`);
    await fill(p, "Phone", "9898011122");
    await fill(p, "Address", "GIDC Estate, Naroda");
    await fill(p, "City", "Ahmedabad");
    await fill(p, "Pincode", "382330");
    await fill(p, "MSEB consumer no.", "-");
    await fill(p, "Credit limit (₹)", 0);
    await fill(p, "Credit days", 45);
    ctx.ids.supplier = (await saveJson(p, "/api/parties")).id;
  } },
  { id: "warehouse", module: "Warehouses", title: "New warehouse", run: async (p) => {
    await go(p, "/warehouses/new");
    await fill(p, "Code", ctx.wh);
    await fill(p, "Name", `Valve Line Store ${U}`);
    ctx.ids.warehouse = (await saveJson(p, "/api/warehouses")).id;
  } },
  { id: "item-raw", module: "Items", title: "New raw material item", run: async (p) => {
    await go(p, "/items/new");
    await fill(p, "Code", ctx.raw);
    await fill(p, "Name", `SS304 Round Bar 40mm ${U}`);
    await select(p, "Type", "Raw material");
    await select(p, "Category", "Round Bar");
    await select(p, "UOM", "KG");
    await fill(p, "HSN code", "72221111");
    await fill(p, "GST %", 18);
    await fill(p, "Purchase rate (₹)", 240);
    await fill(p, "Sale rate (₹)", 0);
    await fill(p, "Min stock", 100);
    await fill(p, "Weight per piece (kg)", 0);
    await fill(p, "Metal", "SS304");
    await fill(p, "Shape", "Round");
    await fill(p, "Size", "40 mm");
    await select(p, "HSN urgency (if HSN unknown)", "Optional");
    await fill(p, "Description", "Bright bar, h9 tolerance, mill test certificate required");
    ctx.ids.raw = (await saveJson(p, "/api/items")).id;
  } },
  { id: "item-fg", module: "Items", title: "New finished good item", run: async (p) => {
    await go(p, "/items/new");
    await fill(p, "Code", ctx.fg);
    await fill(p, "Name", `Ball Valve Body DN40 ${U}`);
    await select(p, "Type", "Finished good");
    await select(p, "Category", "Flange");
    await select(p, "UOM", "PCS");
    await fill(p, "HSN code", "84819090");
    await fill(p, "GST %", 18);
    await fill(p, "Purchase rate (₹)", 0);
    await fill(p, "Sale rate (₹)", 1850);
    await fill(p, "Min stock", 10);
    await fill(p, "Weight per piece (kg)", 2.4);
    await fill(p, "Metal", "SS304");
    await fill(p, "Shape", "Machined body");
    await fill(p, "Size", "DN40");
    await select(p, "HSN urgency (if HSN unknown)", "Optional");
    await fill(p, "Description", "CNC machined valve body, hydro-tested at 40 bar");
    ctx.ids.fg = (await saveJson(p, "/api/items")).id;
  } },
  { id: "machine", module: "Machines", title: "New machine", run: async (p) => {
    await go(p, "/machines/new");
    await fill(p, "Code", `CNC-${U}`);
    await fill(p, "Machine name", `CNC Turning Centre LT-20 ${U}`);
    await select(p, "Department", "Machining");
    await fill(p, "Notes", "Installed Dec 2026, 8-station turret");
    await save(p);
  } },
  { id: "process", module: "Processes", title: "New process", run: async (p) => {
    await go(p, "/processes/new");
    await fill(p, "Code", `HYD-${U}`);
    await fill(p, "Process name", `Hydro Test ${U}`);
    await fill(p, "Description", "Pressure test at 1.5x rated pressure for 2 minutes");
    await save(p);
  } },

  // ───────────── Purchase cycle ─────────────
  { id: "po", module: "Purchase Orders", title: "Purchase order for raw material", run: async (p) => {
    await go(p, "/purchase-orders/new");
    await select(p, "Supplier", ctx.supplier);
    await fill(p, "Expected delivery", plus(5));
    await fill(p, "Notes", "Deliver with mill test certificate");
    await line(p, 0, ctx.raw, ["SS304 bright bar 40 mm, h9", 500, 240]);
    ctx.ids.po = await save(p);
    await expect(p.locator("main")).toContainText("21,600.00"); // 18% GST on 500 kg × ₹240
  } },
  { id: "po-approve", module: "Purchase Orders", title: "Submit and approve the PO", run: async (p) => {
    await act(p, "Submit for approval");
    await act(p, "Approve");
    await expectStatus(p, /^approved$/i);
  } },
  { id: "grn", module: "GRN", title: "Goods receipt against the PO", run: async (p) => {
    await go(p, "/grn/new");
    await select(p, "Supplier", ctx.supplier);
    await select(p, "Against PO (optional)", ctx.supplier);
    await fill(p, "Vehicle no", "GJ01AB4521");
    await fill(p, "Notes", "Received in good condition, MTC attached");
    await line(p, 0, ctx.raw, [500, 240]);
    ctx.ids.grn = await save(p);
  } },
  { id: "grn-accept", module: "GRN", title: "Post line-wise GRN QC (stock in + journal)", run: async (p) => {
    await rememberNumber(p, "grn", "Goods Receipt");
    await act(p, "Post line-wise QC");
    await expectStatus(p, /^accepted$/i);
  } },
  { id: "vendor-bill", module: "Vendor Bills", title: "Vendor bill linked to the GRN", run: async (p) => {
    await go(p, "/vendor-bills/new");
    await select(p, "Supplier", ctx.supplier);
    await fill(p, "Due date", plus(45));
    await select(p, "Link GRN (optional)", ctx.supplier);
    const r = p.locator("main table tbody tr").first();
    await r.locator("input").nth(0).fill(`SS304 round bar 40mm — ${U}`);
    await r.locator("input").nth(1).fill("500");
    await r.locator("input").nth(2).fill("240");
    await fill(p, "Notes", "Supplier invoice DM/2026/0912");
    ctx.ids.bill = await save(p, /save vendor bill/i);
  } },
  { id: "vendor-bill-post", module: "Vendor Bills", title: "Post bill and record payment", run: async (p) => {
    await act(p, "Post to ledger");
    await act(p, "Record payment");
    await expectStatus(p, /^paid$/i);
  } },

  // ───────────── Inventory ─────────────
  { id: "stock-entry", module: "Stock Entries", title: "Opening stock in the new warehouse", run: async (p) => {
    await go(p, "/stock-entries/new");
    await select(p, "Warehouse", `Valve Line Store ${U}`);
    await select(p, "Type", "Opening balance");
    await fill(p, "Notes", "Opening balance from physical count");
    await line(p, 0, ctx.raw, [120]);
    ctx.ids.se = await save(p);
    await act(p, "Post to ledger");
    await expectStatus(p, /^posted$/i);
  } },
  { id: "stock", module: "Stock", title: "Stock ledger shows the receipts", run: async (p) => {
    await go(p, "/stock");
    await choose(p.locator("main select[name=itemId]"), ctx.raw);
    await p.getByRole("button", { name: "Apply" }).click();
    await p.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});
    const rows = p.locator("main tbody tr");
    await expect(rows.filter({ hasText: "Raw Material Store" }).first()).toContainText("500"); // GRN
    await expect(rows.filter({ hasText: `Valve Line Store ${U}` }).first()).toContainText("120"); // opening
  } },
  { id: "customer-material", module: "Customer Material", title: "Customer material received", run: async (p) => {
    await go(p, "/customer-material/new");
    await select(p, "Inward Party / material owner", ctx.customer);
    await select(p, "Movement", "IN");
    await fill(p, "Material description", "Customer-supplied PTFE seats");
    await fill(p, "Quantity", 60);
    await select(p, "UoM", "NOS");
    await fill(p, "Challan / reference no.", `SV-DC-${U}`);
    await fill(p, "Remarks", "For valve assembly, return unused");
    await save(p, /^save/i);
  } },

  // ───────────── Manufacturing ─────────────
  { id: "bom", module: "BOMs", title: "Bill of materials for the valve body", run: async (p) => {
    await go(p, "/boms/new");
    await fill(p, "BOM code", `BOM-${ctx.fg}`);
    await fill(p, "Name", `Valve body DN40 ${U}`);
    await select(p, "Finished item", ctx.fg);
    await fill(p, "Notes", "2.6 kg bar per body incl. machining allowance");
    await line(p, 0, ctx.raw, [2.6]);
    ctx.ids.bom = await save(p);
  } },
  { id: "jobcard", module: "Jobcards", title: "Jobcard with operations", run: async (p) => {
    await go(p, "/jobcards/new");
    await select(p, "Original Inward Party (preserved)", ctx.customer);
    await select(p, "Material / Item (optional)", ctx.fg);
    await fill(p, "Job description", `Valve bodies DN40 for ${ctx.customer}`);
    await fill(p, "Qty ordered", 50);
    await select(p, "Priority", "High");
    await fill(p, "Project number", `PRJ-${U}`);
    await fill(p, "Drawing number", `DRG-VB40-${U}`);
    await fill(p, "Assembly number", `ASM-VB40-${U}`);
    await fill(p, "Start date", today);
    await fill(p, "Target end date", plus(7));
    await select(p, "Assigned operator", "Ganesh Patil");
    await select(p, "Project engineer", "Rahul Deshmukh");
    await fill(p, "Remarks", "Hydro test every piece");
    await line(p, 0, null, ["CNC Turning", `CNC Turning Centre LT-20 ${U}`, "Ganesh Patil", 6]);
    await line(p, 1, null, ["Drilling & Tapping", "Radial Drill RD-40", "Kiran Shinde", 3]);
    await line(p, 2, null, [`Hydro Test ${U}`, "Hydro Test Bench HT-1", "Ganesh Patil", 2]);
    ctx.ids.jobcard = await save(p);
    await rememberNumber(p, "jobcard", "Jobcard");
    await expect(p.locator("main")).toContainText("Drilling & Tapping");
    await act(p, "Start jobcard");
    await expect(p.locator("main").getByText("In Progress", { exact: true }).first()).toBeVisible();
  } },
  { id: "issue-slip", module: "Issue Slips", title: "Issue raw material to the bay", run: async (p) => {
    await go(p, "/issue-slips/new");
    await select(p, "Issue from", "Raw Material Store");
    await select(p, "Bay", "BAY-01");
    await fill(p, "Equipment at bay", "CNC LT-20");
    await select(p, "Jobcard (project)", `Valve bodies DN40`);
    await select(p, "BOM", `BOM-${ctx.fg}`);
    await fill(p, "Issued to", "Ganesh Patil");
    await fill(p, "Notes", "First lot for jobcard");
    await line(p, 0, ctx.raw, [130, "Cut to 95 mm blanks"]);
    ctx.ids.slip = await save(p);
    await act(p, "Mark consumed at bay");
  } },
  { id: "production", module: "Production", title: "Production batch completed", run: async (p) => {
    await go(p, "/production/new");
    await select(p, "Producing item", ctx.fg);
    await select(p, "BOM", `BOM-${ctx.fg}`);
    await select(p, "Jobcard", "Valve bodies DN40");
    await fill(p, "Qty planned", 50);
    await fill(p, "Machine", `CNC-${U}`);
    ctx.ids.batch = await save(p);
    await rememberNumber(p, "batch", "Production Batch");
    await expect(p.locator("main tbody").first()).toContainText("130"); // planned from BOM: 2.6 kg × 50
  } },
  { id: "production-complete", module: "Production", title: "Complete with actual leaf consumption and good-only output", run: async (p) => {
    await fillProductionCompletion(p, 48, 2);
    await expectStatus(p, /completed/i);
  } },
  { id: "quality", module: "Quality", title: "Quality check passed", run: async (p) => {
    await go(p, "/quality/new");
    await select(p, "Against type", "Production batch");
    await fill(p, "Reference no", ctx.numbers.batch);
    await fill(p, "Inspector", "Rahul Patil");
    await fill(p, "Remarks", "Dimensional + hydro test OK");
    const r = p.locator("main table tbody tr").first();
    await r.locator("input").nth(0).fill("Bore diameter");
    await r.locator("input").nth(1).fill("40.00 ±0.05 mm");
    await r.locator("input").nth(2).fill("40.02 mm");
    await choose(r.locator("select").first(), "PASS");
    ctx.ids.qc = await save(p);
    await act(p, "Save Quality Result");
    await expectStatus(p, /pass/i);
  } },
  { id: "jobwork", module: "Jobwork", title: "Send bodies for plating (jobwork)", run: async (p) => {
    await go(p, "/jobwork/new");
    await select(p, "Vendor (processor)", ctx.supplier);
    await select(p, "Send from warehouse", "Finished Goods Store");
    await fill(p, "Expected return", plus(4));
    await fill(p, "Drawing ref", `DRG-VB40-${U}`);
    await fill(p, "Instructions to vendor", "Electroless nickel plating, 25 micron");
    await line(p, 0, ctx.fg, [10, 85]);
    ctx.ids.jw = await save(p);
    await expect(p.locator("main")).toContainText("Finished Goods Store");
    await p.locator("main input[type=number]").first().fill("10"); // record the return: 10 good back
    await p.getByRole("button", { name: "Record return" }).click();
    await p.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});
    await expectStatus(p, /received/i);
  } },

  // ───────────── Sales cycle ─────────────
  { id: "quotation", module: "Quotations", title: "Quotation to the customer", run: async (p) => {
    await go(p, "/quotations/new");
    await select(p, "Customer", ctx.customer);
    await fill(p, "Valid till", plus(15));
    await fill(p, "Notes", "Prices ex-works Pune, delivery 2 weeks");
    await line(p, 0, ctx.fg, ["Ball valve body DN40, SS304, hydro-tested", 40, 1850]);
    ctx.ids.qt = await save(p);
    await expect(p.locator("main")).toContainText(/74,000/);
  } },
  { id: "quotation-convert", module: "Quotations", title: "Convert quotation to sales order", run: async (p) => {
    await act(p, "Convert to Sales Order");
    await expectStatus(p, /converted/i);
    await p.locator("main a[href^='/sales-orders/']").first().click();
    await p.waitForURL(/\/sales-orders\/\d+/);
    ctx.ids.so = Number(/sales-orders\/(\d+)/.exec(p.url())[1]);
  } },
  { id: "so-confirm", module: "Sales Orders", title: "Confirm and start the sales order", run: async (p) => {
    // An order converted from a quotation may already be CONFIRMED; a manual one starts as DRAFT.
    if (await p.getByRole("button", { name: "Confirm", exact: true }).count()) await act(p, "Confirm");
    await act(p, "Start Processing");
    await expectStatus(p, /processing/i);
  } },
  { id: "invoice", module: "Invoices", title: "GST invoice (CGST + SGST)", run: async (p) => {
    await go(p, "/invoices/new");
    await select(p, "Bill To Party (latest confirmed)", ctx.customer);
    await fill(p, "Due date", plus(30));
    await fill(p, "Notes", `Against PO SV/${U}/26`);
    await line(p, 0, ctx.fg, ["Ball valve body DN40, SS304, hydro-tested", 40, 1850]);
    ctx.ids.inv = await save(p);
    await rememberNumber(p, "invoice", "Invoice");
    await expect(p.locator("main")).toContainText(/CGST/);
    await act(p, "Issue Invoice");
    await expectStatus(p, /issued/i);
  } },
  { id: "dispatch", module: "Dispatch", title: "Dispatch challan, stock out, delivered", run: async (p) => {
    await go(p, "/dispatch/new");
    await select(p, "Outward Party (not necessarily Bill To)", ctx.customer);
    await select(p, "Sales order (optional)", ctx.customer);
    await select(p, "Invoice (optional; same transaction/Jobcard required when linked)", ctx.customer);
    await fill(p, "Vehicle no", "MH12QW7788");
    await fill(p, "Driver name", "Santosh Gaikwad");
    await fill(p, "Driver phone", "9881234567");
    await fill(p, "E-way bill no", "331009876543");
    await fill(p, "Notes", "Pack in wooden crates");
    await line(p, 0, ctx.fg, [40]);
    ctx.ids.dc = await save(p);
    await act(p, "Dispatch (stock OUT)");
    await act(p, "Mark delivered");
    await expectStatus(p, /delivered/i);
  } },
  { id: "payment", module: "Payments", title: "Customer payment received", run: async (p) => {
    await go(p, "/payments/new");
    await select(p, "Customer", ctx.customer);
    await select(p, "Mode", "BANK");
    await fill(p, "Reference (UTR / cheque)", `HDFCR${U}88231`);
    await fill(p, "Notes", "Full payment");
    const invoiceRow = p.locator("main tbody tr").filter({ has: p.locator(`a[href="/invoices/${ctx.ids.inv}"]`) });
    await invoiceRow.getByRole("button", { name: "Full", exact: true }).click();
    await p.getByRole("button", { name: /post receipt/i }).click();
    await p.waitForURL((u) => !u.pathname.endsWith("/new"), { timeout: 20000 });
    await go(p, `/invoices/${ctx.ids.inv}`);
    await expectStatus(p, /^paid$/i);
  } },
  { id: "sales-return", module: "Sales Returns", title: "Sales return for 2 damaged pieces", run: async (p) => {
    await go(p, "/sales-returns/new");
    ctx.ids.sr = await createSourceReturn(p, "Invoice", ctx.customer, ctx.fg, 2);
    await act(p, "Process (restore stock IN)");
  } },
  { id: "credit-note", module: "Credit Notes", title: "Credit note for the return", run: async (p) => {
    await go(p, "/credit-notes");
    await mini(p, "New Note", { Kind: "Credit note", Party: ctx.customer, "Qty involved": 2, "Amount (₹)": 4366, "Reference no.": `SR-${U}`, Reason: "Transit damage" });
    await expect(p.locator("main")).toContainText(ctx.customer);
  } },

  // ───────────── Accounts ─────────────
  { id: "expense", module: "Expenses", title: "Expense with input GST", run: async (p) => {
    await go(p, "/expenses/new");
    await select(p, "Category", "Utility");
    await fill(p, "Description", "MSEB electricity bill Dec 2026");
    await fill(p, "Amount (₹)", 48000);
    await fill(p, "Tax amount (₹)", 0);
    await select(p, "Paid by", "Bank");
    await fill(p, "Reference", `MSEB-${U}`);
    await fill(p, "Notes", "Factory connection");
    await save(p, /^save/i);
  } },
  { id: "journal", module: "Journals", title: "Manual journal, balanced and posted", run: async (p) => {
    await go(p, "/journals/new");
    await fill(p, "Narration", "Bank charges for December");
    await line(p, 0, "5700", [1180, 0, "NEFT/RTGS charges for December"]);
    await line(p, 1, "1200", [0, 1180, "Debited by HDFC bank"]);
    ctx.ids.je = await save(p);
    await act(p, "Post journal");
    await expectStatus(p, /posted/i);
  } },
  { id: "reports", module: "Reports", title: "Trial balance, P&L, ledgers, aging", run: async (p) => {
    for (const r of ["trial-balance", "pnl", "general-ledger", "party-ledger", "receivables-aging"]) {
      await go(p, `/reports/${r}`);
      await expect(p.locator("main h1")).toBeVisible();
    }
    await go(p, "/reports/trial-balance");
    await expect(p.locator("main")).toContainText(/balanced|difference|total/i);
  } },
  { id: "gst", module: "GST Returns", title: "GSTR-1 / 3B and Tally exports", run: async (p) => {
    await go(p, "/gst-returns");
    const [dl] = await Promise.all([p.waitForEvent("download"), p.getByRole("button", { name: "Download GSTR-1 JSON" }).click()]);
    if (!(await dl.suggestedFilename()).endsWith(".json")) throw new Error("GSTR-1 download is not JSON");
  } },

  // ───────────── CRM & HR ─────────────
  { id: "lead", module: "Leads", title: "New lead", run: async (p) => {
    await go(p, "/leads/new");
    await fill(p, "Contact name", "Pradeep Kulkarni");
    await fill(p, "Company", `Kolhapur Pumps ${U}`);
    await fill(p, "Email", `pradeep.${U.toLowerCase()}@kolhapurpumps.example.com`);
    await fill(p, "Phone", "9765012345");
    await select(p, "Source", "Exhibition");
    await fill(p, "Opportunity value (₹)", 450000);
    await fill(p, "Notes", "Met at Engimach 2026, needs 200 flanges per month");
    await save(p, /^save/i);
  } },
  { id: "employee", module: "Employees", title: "New employee", run: async (p) => {
    await go(p, "/employees/new");
    await fill(p, "Code", `EMP-${U}`);
    await fill(p, "Name", `Swati Jagtap ${U}`);
    await fill(p, "Department", "Quality");
    await fill(p, "Designation", "QC Engineer");
    await fill(p, "Email", `swati.${U.toLowerCase()}@shreeforge.example.com`);
    await fill(p, "Phone", "9922011223");
    await fill(p, "Salary (₹/month)", 42000);
    await save(p, /^save/i);
  } },
  { id: "leave", module: "Leaves", title: "Leave request and approval", run: async (p) => {
    await go(p, "/leaves/new");
    await select(p, "Employee", `Swati Jagtap ${U}`);
    await fill(p, "From", plus(10));
    await fill(p, "To", plus(11));
    await fill(p, "Reason", "Family function");
    await save(p, /^save/i);
    await go(p, "/leaves");
    const card = p.locator("main div", { hasText: `Swati Jagtap ${U} · Family function` }).filter({ has: p.getByRole("button", { name: "Approve" }) }).last();
    await card.getByRole("button", { name: "Approve" }).click();
    await expect(p.locator("main tr", { hasText: `Swati Jagtap ${U}` })).toContainText(/approved/i, { timeout: 10000 });
  } },

  // ───────────── More purchasing & inventory ─────────────
  { id: "purchase-return", module: "Purchase Returns", title: "Return 20 kg to the supplier", run: async (p) => {
    await go(p, "/purchase-returns/new");
    ctx.ids.pr = await createSourceReturn(p, "Accepted GRN", ctx.supplier, ctx.raw, 20);
    await act(p, "Process (stock OUT)");
    await expectStatus(p, /processed/i);
  } },
  { id: "suggestions", module: "Purchase Suggestions", title: "Reorder suggestions to a draft PO", run: async (p) => {
    await go(p, "/purchase-suggestions");
    const box = p.locator("main input[type=checkbox]").first();
    if (await box.count()) {
      await box.check();
      await p.getByRole("button", { name: /create draft po/i }).click();
      await expect(p.locator("main")).toContainText(/draft POs? created/i, { timeout: 15000 });
      await p.locator('main a[href^="/purchase-orders/"]').first().click();
      await expect(p.locator("main h1")).toContainText(/purchase order/i);
      await expectStatus(p, /draft/i);
    }
  } },
  { id: "hsn", module: "HSN Approvals", title: "HSN approval queue", run: async (p) => {
    await go(p, "/hsn-approvals");
    await expect(p.locator("main h1")).toContainText(/HSN/i);
  } },
  { id: "back-orders", module: "Back Orders", title: "Back orders list", run: async (p) => {
    await go(p, "/back-orders");
    await expect(p.locator("main h1")).toContainText(/back orders/i);
  } },

  // ───────────── Drawing assignment and independent review workflow ─────────────
  { id: "pe-upload", module: "Assignments", title: "Project engineer uploads and assigns drawing pages 1-2", run: async (p) => {
    await p.context().clearCookies();
    await login(p, users.PROJECT_ENGINEER.email, users.PROJECT_ENGINEER.password);
    await go(p, `/jobcards/${ctx.ids.jobcard}`);
    ctx.numbers.drawing = `DRG-VB40-${U}-assembly.pdf`;
    const [resp] = await Promise.all([
      p.waitForResponse((r) => r.url().includes("/api/attachments") && r.request().method() === "POST"),
      p.locator("main input[type=file]").first().setInputFiles({ name: ctx.numbers.drawing, mimeType: "application/pdf", buffer: fs.readFileSync(drawingFixture) }),
    ]);
    if (!resp.ok()) throw new Error(`upload failed: HTTP ${resp.status()}`);
    await p.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});
    await expect(p.locator("main")).toContainText(ctx.numbers.drawing);
  } },
  { id: "pe-assign", module: "Assignments", title: "Project engineer assigns drawing pages 1-2 to the department head", run: async (p) => {
    await p.getByRole("button", { name: "Assign", exact: true }).first().click();
    const dialog = p.locator("#assign-to").locator("xpath=ancestor::div[contains(@class, 'fixed')][1]");
    await choose(dialog.locator("#assign-to"), "Suresh");
    await dialog.locator("#assign-due").fill(plus(3));
    await choose(dialog.locator("#assign-priority"), "High");
    await dialog.locator("#assign-notes").fill("Machine and inspect only pages 1-2");
    await dialog.getByText("Assign selected pages only").click();
    await dialog.getByLabel("Pages to assign").fill("1-2");
    await actWithin(dialog, "Assign");
    await expect(p.locator("main")).toContainText(ctx.numbers.drawing);
    await expect(p.locator("main")).toContainText(/Suresh/);
  } },
  { id: "dh-delegate", module: "Assignments", title: "Department head delegates the allowed pages to an operator", run: async (p) => {
    await p.context().clearCookies();
    await login(p, users.DEPARTMENT_HEAD.email, users.DEPARTMENT_HEAD.password);
    await go(p, "/department");
    await p.getByText("Delegate disjoint drawing pages to an operator", { exact: true }).click();
    const panel = p.locator("main details").filter({ hasText: "Delegate disjoint drawing pages to an operator" }).last();
    await choose(panel.locator("select").nth(0), ctx.numbers.drawing);
    await choose(panel.locator("select").nth(1), "Ganesh");
    await panel.getByLabel("Pages (optional)").fill("1, 2");
    await choose(panel.getByLabel("Priority"), "High");
    await panel.getByLabel("Due date").fill(plus(2));
    await panel.getByLabel("Instructions").fill("Turning and drilling only, pages 1-2");
    await actWithin(panel, "Create operator task");
    await expect(panel).toContainText(/Operator task #\d+ created/);
    await expect(p.locator("main")).toContainText(/Ganesh/);
  } },
  { id: "op-submit", module: "Assignments", title: "Operator starts and submits work for independent review", run: async (p) => {
    await p.context().clearCookies();
    await login(p, users.OPERATOR.email, users.OPERATOR.password);
    await go(p, "/my-work");
    const row = drawingRows(p).filter({ hasText: "Ganesh Patil" }).last();
    await actWithin(row, "Start");
    await submitDrawing(p, row, "Pages 1-2 machined; measurements recorded for reviewer");
  } },
  { id: "dh-review", module: "Assignments", title: "Department head approves the operator child task", run: async (p) => {
    await p.context().clearCookies();
    await login(p, users.DEPARTMENT_HEAD.email, users.DEPARTMENT_HEAD.password);
    await go(p, "/department");
    const child = drawingRows(p).filter({ hasText: "department task" }).filter({ hasText: "Ganesh Patil" }).last();
    await actWithin(child, "Approve");
    await expect(child).toContainText(/completed/i);
  } },
  { id: "dh-submit", module: "Assignments", title: "Department head submits the covered root assignment", run: async (p) => {
    const root = drawingRows(p).filter({ hasText: "Rahul Deshmukh" }).last();
    if (await root.getByRole("button", { name: "Start", exact: true }).count()) await actWithin(root, "Start");
    await submitDrawing(p, root, "Operator child approved; pages 1-2 are covered");
  } },
  { id: "pe-review", module: "Assignments", title: "Project engineer independently approves the root assignment", run: async (p) => {
    await p.context().clearCookies();
    await login(p, users.PROJECT_ENGINEER.email, users.PROJECT_ENGINEER.password);
    await go(p, "/my-projects");
    await expect(p.locator("main")).toContainText(ctx.numbers.drawing);
    const root = drawingRows(p).filter({ hasText: "Suresh Mane" }).last();
    await actWithin(root, "Approve");
    await expect(root).toContainText(/completed/i);
  } },
  { id: "pe-history", module: "Assignments", title: "Review assignment history on the jobcard detail", run: async (p) => {
    await go(p, `/jobcards/${ctx.ids.jobcard}`);
    const instruction = p.getByText("Machine and inspect only pages 1-2", { exact: true });
    const root = instruction.locator("xpath=ancestor::div[contains(@class, 'px-4') and contains(@class, 'py-3')][1]");
    await root.getByRole("button", { name: "History", exact: true }).click();
    await expect(root).toContainText(/APPROVE|SUBMIT/);
  } },

  // ───────────── Setup & administration ─────────────
  { id: "admin-again", module: "Login", title: "Back to admin", run: async (p) => {
    await p.context().clearCookies();
    await login(p, users.ADMIN.email, users.ADMIN.password);
  } },
  { id: "department", module: "Departments", title: "New department", run: async (p) => {
    await go(p, "/departments");
    await mini(p, "New department", { Name: `Quality Assurance ${U}`, Code: `QA-${U}`, Description: "Incoming, in-process and final inspection", "Department head": "Meera Joshi" });
    await expect(p.locator("main")).toContainText(`Quality Assurance ${U}`);
  } },
  { id: "user", module: "Users", title: "New user with a role", run: async (p) => {
    await go(p, "/users");
    await mini(p, "New user", { Name: `Swati Jagtap ${U}`, Email: `swati.${U.toLowerCase()}@shreeforge.example.com`, Role: "Staff", "HSN approval access": "No", Password: generatedTrainingUserPassword() });
    await expect(p.locator("main")).toContainText(`swati.${U.toLowerCase()}@`);
  } },
  { id: "numbering", module: "Settings", title: "Company settings and number series", run: async (p) => {
    await go(p, "/settings");
    await expect(control(p, "Company name")).toHaveValue(/ShreeForge/);
    await fill(p, "Company name", "ShreeForge Industries");
    await fill(p, "GSTIN", "27ABCDE1234F1Z5");
    await fill(p, "GST state code", 27);
    await fill(p, "Address", "Plot 42, MIDC Bhosari");
    await fill(p, "City", "Pune");
    await fill(p, "Pincode", "411026");
    await fill(p, "Email", "works@shreeforge.example.com");
    await fill(p, "Phone", "+91 20 4567 8900");
    const [resp] = await Promise.all([
      p.waitForResponse((r) => r.url().includes("/api/") && ["POST", "PUT", "PATCH"].includes(r.request().method())),
      p.getByRole("button", { name: "Save", exact: true }).first().click(),
    ]);
    if (!resp.ok()) throw new Error(`company save HTTP ${resp.status()}`);
    await go(p, "/settings/numbering");
    await expect(p.locator("main")).toContainText(/INV/);
  } },
  { id: "approvals", module: "Approvals", title: "Unified approvals inbox", run: async (p) => {
    await go(p, "/approvals");
    await expect(p.locator("main h1")).toContainText(/approvals/i);
  } },
  { id: "analytics", module: "Analytics", title: "Sales, inventory and production analytics", run: async (p) => {
    for (const a of ["sales", "inventory", "production"]) {
      await go(p, `/analytics/${a}`);
      await expect(p.locator("main svg").first()).toBeVisible();
    }
  } },
  { id: "scheduling", module: "Scheduling", title: "Two-week scheduling board", run: async (p) => {
    await go(p, "/scheduling");
    await expect(p.locator("main")).toContainText(`Valve bodies DN40`);
  } },
  { id: "projects", module: "Projects", title: "Projects register", run: async (p) => {
    await go(p, "/projects");
    await p.locator("main input[placeholder^='Search']").first().fill(`PRJ-${U}`);
    await expect(p.locator("main tbody")).toContainText(`PRJ-${U}`);
    await expect(p.locator("main tbody")).toContainText("96%"); // 48 of 50 produced
  } },
  { id: "print", module: "Printing", title: "Printable GST invoice", run: async (p) => {
    await go(p, `/invoices/${ctx.ids.inv}/print`);
    await expect(p.locator("body")).toContainText(/tax invoice/i);
    await expect(p.locator("body")).toContainText(/rupees/i);
  } },
  { id: "calculator", module: "Tools", title: "Metal weight calculator", run: async (p) => {
    await go(p, "/tools/metal-calculator");
    await select(p, "Shape", "Round");
    await select(p, "Metal", "SS");
    await fill(p, "Quantity (pieces)", 50);
    await fill(p, "Rate (₹ per kg)", 240);
    await expect(p.locator("main")).toContainText(/kg/);
  } },
  { id: "search", module: "Search", title: "Global search (Ctrl+K)", run: async (p) => {
    await go(p, "/home");
    await p.keyboard.press("Control+k");
    const input = p.locator("input[placeholder^='Search parties']");
    await expect(input).toBeVisible({ timeout: 10000 });
    await input.fill(ctx.customer);
    await expect(p.getByText(ctx.customer).first()).toBeVisible({ timeout: 10000 });
    await p.keyboard.press("Escape");
  } },
  { id: "notifications", module: "Notifications", title: "Notifications feed", run: async (p) => {
    await go(p, "/notifications");
    await expect(p.locator("main h1")).toContainText(/notifications/i);
  } },

  // ───────────── Linked Inward / Outward / Bill To chain ─────────────
  { id: "transaction-create", module: "Inward Outward", title: "Create a transaction with three independent party roles", run: async (p) => {
    await go(p, "/jobwork-transactions/new");
    await fill(p, "Transaction Date", today);
    await select(p, "Inward Party (material owner)", ctx.customer);
    await select(p, "Outward Party (dispatch customer)", "Kirloskar Hydraulics");
    await select(p, "Bill To Party (invoice customer)", ctx.customer);
    await fill(p, "Notes", `Linked training transaction ${U}; party roles are intentionally different`);
    const data = await saveJson(p, "/api/jobwork-transactions");
    ctx.ids.transaction = data.id;
    ctx.numbers.transaction = data.number;
    await go(p, `/jobwork-transactions/${data.id}`);
    await expect(p.locator("main h1")).toContainText(data.number);
    await expect(p.locator("main")).toContainText("Kirloskar Hydraulics");
    await expect(p.locator("main")).toContainText(ctx.customer);
  } },
  { id: "transaction-inward", module: "Inward Outward", title: "Receive customer material against the exact transaction", run: async (p) => {
    await go(p, "/customer-material/new");
    await control(p, "Jobwork Transaction (optional for legacy)").selectOption(String(ctx.ids.transaction));
    await select(p, "Inward Party / material owner", ctx.customer);
    await select(p, "Movement", "IN");
    await fill(p, "Date", today);
    await select(p, "Material ID (where available)", ctx.fg);
    await fill(p, "Material description", `Customer-supplied valve bodies ${U}`);
    await fill(p, "Lot / Batch ID", `CUST-LOT-${U}`);
    await fill(p, "Quantity", 10);
    await select(p, "UoM", "NOS");
    await fill(p, "Challan / reference no.", `CUST-IN-${U}`);
    await fill(p, "Remarks", "Root IN row for linked jobcard, outward and billing");
    const data = await saveJson(p, "/api/customer-material");
    ctx.ids.linkedInward = data.id;
    await go(p, `/jobwork-transactions/${ctx.ids.transaction}`);
    await expect(p.locator("main")).toContainText(`#${data.id}`);
    await expect(p.locator("main")).toContainText(`CUST-LOT-${U}`);
  } },
  { id: "transaction-jobcard", module: "Inward Outward", title: "Link a jobcard to the transaction and exact Inward ID", run: async (p) => {
    await go(p, "/jobcards/new");
    await control(p, "Jobwork Transaction (optional)").selectOption(String(ctx.ids.transaction));
    await control(p, "Inward ID (required with transaction)").selectOption(String(ctx.ids.linkedInward));
    await select(p, "Original Inward Party (preserved)", ctx.customer);
    await select(p, "Material / Item (optional)", ctx.fg);
    await fill(p, "Lot / Batch ID", `CUST-LOT-${U}`);
    await fill(p, "Job description", `Customer-supplied valve bodies ${U}`);
    await fill(p, "Qty ordered", 5);
    await select(p, "Priority", "High");
    await fill(p, "Project number", `PRJ-LINK-${U}`);
    await fill(p, "Drawing number", `DRG-LINK-${U}`);
    await fill(p, "Start date", today);
    await fill(p, "Target end date", plus(7));
    await select(p, "Assigned operator", "Ganesh Patil");
    await select(p, "Project engineer", "Rahul Deshmukh");
    await fill(p, "Remarks", "Linked customer-material training jobcard");
    await line(p, 0, null, ["Linked inspection", "Hydro Test Bench HT-1", "Ganesh Patil", 1]);
    const data = await saveJson(p, "/api/jobcards", /^create/i);
    ctx.ids.linkedJobcard = data.id;
    await rememberNumber(p, "linkedJobcard", "Jobcard");
    await expect(p.locator("main")).toContainText(ctx.numbers.transaction);
    await expect(p.locator("main")).toContainText(`#${ctx.ids.linkedInward}`);
  } },
  { id: "transaction-outward-material", module: "Inward Outward", title: "Issue customer material against the same Inward ID and jobcard", run: async (p) => {
    await go(p, "/customer-material/new");
    await control(p, "Jobwork Transaction (optional for legacy)").selectOption(String(ctx.ids.transaction));
    await select(p, "Inward Party / material owner", ctx.customer);
    await select(p, "Movement", "OUT");
    await control(p, "Against exact Inward ID (required for linked OUT/RETURN)").selectOption(String(ctx.ids.linkedInward));
    await fill(p, "Date", today);
    await select(p, "Material ID (where available)", ctx.fg);
    await fill(p, "Material description", `Customer-supplied valve bodies ${U}`);
    await fill(p, "Lot / Batch ID", `CUST-LOT-${U}`);
    await fill(p, "Quantity", 5);
    await select(p, "UoM", "NOS");
    await control(p, "Against jobcard (for OUT)").selectOption(String(ctx.ids.linkedJobcard));
    await fill(p, "Challan / reference no.", `CUST-OUT-${U}`);
    await fill(p, "Remarks", "Exact Inward ID balance must remain non-negative");
    const data = await saveJson(p, "/api/customer-material");
    ctx.ids.linkedOutwardMaterial = data.id;
    await go(p, `/jobwork-transactions/${ctx.ids.transaction}`);
    await expect(p.locator("main")).toContainText(ctx.numbers.linkedJobcard);
    await expect(p.locator("main")).toContainText(/Inward Pending/);
  } },
  { id: "billto-request", module: "Inward Outward", title: "Staff requests a Bill To shift without changing the current party", run: async (p) => {
    await setRole(p, "STAFF");
    await go(p, `/jobwork-transactions/${ctx.ids.transaction}`);
    await p.getByRole("button", { name: "Shift Bill To Party", exact: true }).click();
    const form = p.locator("main form").filter({ hasText: "New Bill To Party" });
    await choose(form.getByLabel("New Bill To Party"), "Precision Auto Components");
    await form.getByLabel("Shift Reason").fill(`Bill future training invoices to Precision Auto ${U}`);
    const data = await postJson(p, form, "Request Shift", `/api/jobwork-transactions/${ctx.ids.transaction}/shift-request`);
    ctx.ids.billToShift = data.id;
    ctx.numbers.billToReason = `Bill future training invoices to Precision Auto ${U}`;
    const row = p.locator("main tbody tr").filter({ hasText: ctx.numbers.billToReason });
    await expect(row).toContainText(/pending/i);
    await expect(row).toContainText("Precision Auto Components");
  } },
  { id: "billto-confirm", module: "Inward Outward", title: "Admin confirms the shift for future invoices only", run: async (p) => {
    await setRole(p, "ADMIN");
    await go(p, `/jobwork-transactions/${ctx.ids.transaction}`);
    await p.getByRole("button", { name: /^View Shift History/ }).click();
    const row = p.locator("main tbody tr").filter({ hasText: ctx.numbers.billToReason });
    await postJson(p, row, "Confirm Shift", `/api/jobwork-transactions/${ctx.ids.transaction}/shift-confirm`);
    await expect(row).toContainText(/confirmed/i);
    await expect(p.locator("main")).toContainText(/Current:.*Precision Auto Components/);
  } },
  { id: "billto-reverse-request", module: "Inward Outward", title: "Request a reverse shift to demonstrate cancellation", run: async (p) => {
    await setRole(p, "STAFF");
    await go(p, `/jobwork-transactions/${ctx.ids.transaction}`);
    await p.getByRole("button", { name: "Shift Bill To Party", exact: true }).click();
    const form = p.locator("main form").filter({ hasText: "New Bill To Party" });
    await choose(form.getByLabel("New Bill To Party"), ctx.customer);
    ctx.numbers.reverseBillToReason = `Reverse shift cancellation training ${U}`;
    await form.getByLabel("Shift Reason").fill(ctx.numbers.reverseBillToReason);
    const data = await postJson(p, form, "Request Shift", `/api/jobwork-transactions/${ctx.ids.transaction}/shift-request`);
    ctx.ids.reverseBillToShift = data.id;
    await expect(p.locator("main")).toContainText(ctx.numbers.reverseBillToReason);
  } },
  { id: "billto-reverse-cancel", module: "Inward Outward", title: "Cancel the pending reverse shift and preserve the confirmed party", run: async (p) => {
    await go(p, `/jobwork-transactions/${ctx.ids.transaction}`);
    await p.getByRole("button", { name: /^View Shift History/ }).click();
    const row = p.locator("main tbody tr").filter({ hasText: ctx.numbers.reverseBillToReason });
    await postJson(p, row, "Cancel Shift", `/api/jobwork-transactions/${ctx.ids.transaction}/shift-cancel`);
    await expect(row).toContainText(/cancelled/i);
    await expect(p.locator("main")).toContainText(/Current:.*Precision Auto Components/);
  } },
  { id: "transaction-invoice", module: "Inward Outward", title: "Invoice the linked jobcard to the latest confirmed Bill To party", run: async (p) => {
    await setRole(p, "ADMIN");
    await go(p, "/invoices/new");
    await control(p, "Jobwork Transaction (optional)").selectOption(String(ctx.ids.transaction));
    await control(p, "Jobcard / Inward link (required with transaction)").selectOption(String(ctx.ids.linkedJobcard));
    await select(p, "Bill To Party (latest confirmed)", "Precision Auto Components");
    await fill(p, "Due date", plus(30));
    await fill(p, "Notes", `Future invoice after confirmed Bill To shift ${U}`);
    await line(p, 0, ctx.fg, [`Linked customer-material billing ${U}`, 5, 1850]);
    const data = await saveJson(p, "/api/invoices", /^create/i);
    ctx.ids.linkedInvoice = data.id;
    await rememberNumber(p, "linkedInvoice", "Invoice");
    await expect(p.locator("main")).toContainText("Precision Auto Components");
    await act(p, "Issue Invoice");
    await expectStatus(p, /issued/i);
  } },
  { id: "transaction-dispatch", module: "Inward Outward", title: "Dispatch to the Outward party using the same transaction and jobcard", run: async (p) => {
    await go(p, "/dispatch/new");
    await control(p, "Jobwork Transaction (optional)").selectOption(String(ctx.ids.transaction));
    await control(p, "Jobcard / Inward link (required with transaction)").selectOption(String(ctx.ids.linkedJobcard));
    await select(p, "Outward Party (not necessarily Bill To)", "Kirloskar Hydraulics");
    await control(p, "Invoice (optional; same transaction/Jobcard required when linked)").selectOption(String(ctx.ids.linkedInvoice));
    await fill(p, "Vehicle no", `MH12LINK${U}`);
    await fill(p, "Driver name", "Santosh Gaikwad");
    await fill(p, "Driver phone", "9881234567");
    await fill(p, "Notes", "Outward party differs from Bill To by explicit transaction design");
    await line(p, 0, ctx.fg, [5]);
    const data = await saveJson(p, "/api/dispatch", /^create/i);
    ctx.ids.linkedDispatch = data.id;
    await rememberNumber(p, "linkedDispatch", "Dispatch Challan");
    await act(p, "Dispatch (stock OUT)");
    await act(p, "Mark delivered");
    await expectStatus(p, /delivered/i);
    await go(p, `/jobwork-transactions/${ctx.ids.transaction}`);
    await expect(p.locator("main")).toContainText(ctx.numbers.linkedInvoice);
    await expect(p.locator("main")).toContainText(ctx.numbers.linkedDispatch);
  } },

  // ───────────── Vendor work order, delivery, QC and quarantine ─────────────
  { id: "vwo-create", module: "Vendor Work Orders", title: "Create a supplier-scoped vendor work order", run: async (p) => {
    await setRole(p, "ADMIN");
    await go(p, "/vendor-work-orders/new");
    await fill(p, "Date", today);
    await select(p, "Supplier", "Mahavir Metals & Alloys");
    await select(p, "Jobcard", "Valve bodies DN40");
    await select(p, "Drawing assignment", ctx.numbers.drawing);
    await select(p, "Responsible department", "Machining");
    await fill(p, "Expected return", plus(7));
    await fill(p, "Drawing reference", `DRG-VENDOR-${U}`);
    await fill(p, "Work instructions", "Machine six kilograms; return with measurement report");
    await fill(p, "Notes", `Vendor scope and quarantine training ${U}`);
    await line(p, 0, ctx.raw, [`Vendor machining ${U}`, `DRG-VENDOR-${U}`, `PART-${U}`, "KG", 6, 240, 18, "Six kg total"]);
    const data = await saveJson(p, "/api/vendor-work-orders", /^create/i);
    ctx.ids.vwo = data.id;
    ctx.numbers.vwo = data.number;
    await expect(p.locator("main h1")).toContainText(data.number);
    await expect(p.locator("main")).toContainText("Mahavir Metals & Alloys");
    await expect(p.locator("main")).toContainText(ctx.raw);
  } },
  { id: "vwo-issue", module: "Vendor Work Orders", title: "Issue company material once and post stock out", run: async (p) => {
    await go(p, `/vendor-work-orders/${ctx.ids.vwo}`);
    await choose(control(p, "Source warehouse"), "Raw Material Store");
    await fill(p, "Vehicle no.", `MH12VWO${U}`);
    await p.getByLabel(`Issue quantity for ${ctx.raw}`, { exact: true }).fill("6");
    await control(p, "Notes").fill("Outgoing vendor material; stock-out must post once");
    const data = await postJson(p, p.locator("main"), "Issue selected quantities", `/api/vendor-work-orders/${ctx.ids.vwo}/issue`);
    ctx.ids.vwoJobwork = data.jobworkId;
    await expect(p.locator("main")).toContainText(/material issued/i);
    await expect(p.locator("main")).toContainText(/issued/i);
  } },
  { id: "vendor-delivery", module: "Vendor Portal", title: "Vendor returns six kg and submits the work order", run: async (p) => {
    await setRole(p, "VENDOR");
    await go(p, "/vendor-portal");
    const card = p.locator("main article").filter({ hasText: ctx.numbers.vwo });
    await expect(card).toBeVisible();
    await expect(card.getByText("Source warehouse", { exact: true })).toHaveCount(0);
    await p.getByLabel(`Delivery quantity for ${ctx.raw}`, { exact: true }).fill("6");
    await fill(p, "Vehicle no.", `MH12RET${U}`);
    await control(p, "Notes").fill("Return delivery with measurement report");
    const data = await postJson(p, card, "Submit delivery for company GRN/QC", "/api/vendor-portal/deliveries");
    ctx.ids.vendorGrn = data.grnId;
    ctx.numbers.vendorGrn = data.grnNumber;
    await postJson(p, card, "Submit work order after delivery", `/api/vendor-work-orders/${ctx.ids.vwo}/submit`);
    await expect(card).toContainText(/submitted/i);
    await expect(p.locator("main")).toContainText(ctx.numbers.vendorGrn);
  } },
  { id: "vendor-grn-accept", module: "Vendor Work Orders", title: "Company accepts three kg and quarantines three kg", run: async (p) => {
    await setRole(p, "ADMIN");
    await go(p, `/grn/${ctx.ids.vendorGrn}`);
    await expect(p.locator("main")).toContainText(ctx.numbers.vwo);
    await p.getByLabel(`Accepted quantity for ${ctx.raw}`, { exact: true }).fill("3");
    ctx.numbers.vendorRejectionReason = `Vendor dimension outside tolerance ${U}`;
    await p.getByLabel(`Rejection reason for ${ctx.raw}`, { exact: true }).fill(ctx.numbers.vendorRejectionReason);
    await postJson(p, p.locator("main"), "Post line-wise QC", `/api/grn/${ctx.ids.vendorGrn}/accept`);
    await expectStatus(p, /accepted/i);
    await go(p, "/vendor-rejections");
    const card = p.locator("main article").filter({ hasText: ctx.numbers.vwo }).filter({ hasText: ctx.numbers.vendorRejectionReason });
    await expect(card).toBeVisible();
    const text = await card.innerText();
    ctx.numbers.vendorRejection = text.match(/VREJ-[A-Z0-9-]+/)?.[0];
    if (!ctx.numbers.vendorRejection) throw new Error("Could not read the new vendor rejection number");
    await expect(card).toContainText(/unresolved/i);
  } },
  { id: "vendor-scope", module: "Vendor Portal", title: "Vendor rejection is read-only and server denies disposition", run: async (p) => {
    await setRole(p, "VENDOR");
    await go(p, "/vendor-rejections");
    const card = p.locator("main article").filter({ hasText: ctx.numbers.vendorRejection });
    await expect(card).toBeVisible();
    await expect(card.getByRole("button", { name: "Save disposition", exact: true })).toHaveCount(0);
    const origin = new URL(p.url()).origin;
    const listResponse = await p.request.get(`${origin}/api/vendor-rejections`);
    if (!listResponse.ok()) throw new Error(`Vendor rejection list HTTP ${listResponse.status()}`);
    const rows = await listResponse.json();
    const rejection = rows.find((row) => row.number === ctx.numbers.vendorRejection);
    if (!rejection) throw new Error("New rejection is outside the vendor party scope");
    ctx.ids.vendorRejection = rejection.id;
    const denied = await p.request.post(`${origin}/api/vendor-rejections/${rejection.id}/dispose`, { data: { type: "SCRAP", qty: 1, reason: "Denied vendor mutation test" } });
    if (denied.status() !== 403) throw new Error(`Vendor disposition expected HTTP 403, received ${denied.status()}`);
    await go(p, `/grn/${ctx.ids.vendorGrn}`);
    await expect(p.locator("main")).not.toContainText("QC acceptance");
    await expect(p.getByRole("button", { name: "Post line-wise QC", exact: true })).toHaveCount(0);
  } },
  { id: "vendor-dispose-rework", module: "Vendor Rejections", title: "Record one kg REWORK and create a linked work order", run: async (p) => {
    await setRole(p, "ADMIN");
    await go(p, "/vendor-rejections");
    const data = await disposeVendorRejection(p, "REWORK", 1, `Rework one kg to drawing tolerance ${U}`);
    ctx.ids.vwoRework = data.reworkWorkOrderId;
    if (!ctx.ids.vwoRework) throw new Error("REWORK did not return a linked work-order ID");
    await go(p, `/vendor-work-orders/${ctx.ids.vwoRework}`);
    await rememberNumber(p, "vwoRework", "Vendor Work Order");
    await expect(p.locator("main")).toContainText(ctx.numbers.vwo);
    await expect(p.locator("main")).toContainText(/draft/i);
  } },
  { id: "vendor-dispose-return", module: "Vendor Rejections", title: "Record one kg RETURN in quarantine without available stock", run: async (p) => {
    await go(p, "/vendor-rejections");
    const data = await disposeVendorRejection(p, "RETURN", 1, `Return one kg to supplier in quarantine ${U}`);
    ctx.ids.vendorReturnDelivery = data.deliveryId;
    const card = p.locator("main article").filter({ hasText: ctx.numbers.vendorRejection });
    await expect(card).toContainText("RETURN");
    await expect(card).toContainText(/partial/i);
  } },
  { id: "vendor-dispose-scrap", module: "Vendor Rejections", title: "Record the final one kg SCRAP and resolve rejection", run: async (p) => {
    await go(p, "/vendor-rejections");
    await disposeVendorRejection(p, "SCRAP", 1, `Scrap one kg beyond economical repair ${U}`);
    const card = p.locator("main article").filter({ hasText: ctx.numbers.vendorRejection });
    await expect(card).toContainText(/resolved/i);
    await expect(card).toContainText("REWORK");
    await expect(card).toContainText("RETURN");
    await expect(card).toContainText("SCRAP");
    await go(p, `/vendor-work-orders/${ctx.ids.vwo}`);
    await expect(p.locator("main")).toContainText(/completed/i);
  } },

  // ───────────── Production rework and operation-level review ─────────────
  { id: "production-rework", module: "Production", title: "Create a linked batch for rejected output", run: async (p) => {
    await setRole(p, "ADMIN");
    await go(p, `/production/${ctx.ids.batch}`);
    const details = p.locator("main details").filter({ hasText: "Create linked rework batch" });
    if (!(await details.evaluate((element) => element.open))) await details.locator("summary").click();
    await details.getByLabel("Rework qty").fill("2");
    await details.getByLabel("Rework reason *").fill(`Re-machine the two rejected valve bodies ${U}`);
    await details.getByLabel("Notes", { exact: true }).fill("Linked rework must consume actual leaf material");
    const data = await postJson(p, details, "Create rework", `/api/production/${ctx.ids.batch}/rework`);
    ctx.ids.reworkBatch = data.id;
    await p.waitForURL(new RegExp(`/production/${data.id}$`), { timeout: 20000 });
    await rememberNumber(p, "reworkBatch", "Production Batch");
    await expect(p.locator("main")).toContainText(ctx.numbers.reworkBatch);
    await expect(p.locator("main")).toContainText(/planned/i);
  } },
  { id: "production-rework-complete", module: "Production", title: "Complete rework with actual material and good-only stock", run: async (p) => {
    await fillProductionCompletion(p, 2, 0);
    await expectStatus(p, /completed/i);
  } },
  { id: "operation-direct", module: "Operation Tasks", title: "Start and complete an operation without individual assignees", run: async (p) => {
    await go(p, `/jobcards/${ctx.ids.jobcard}`);
    const operation = operationContainer(p, `Hydro Test ${U}`);
    const path = new RegExp(`^/api/jobcards/${ctx.ids.jobcard}/operations/\\d+/status$`);
    const started = await postJson(p, operation, "Start", path);
    ctx.ids.directOperation = started.id;
    await postJson(p, operation, "Complete", path);
    await expect(operation).toContainText(/completed/i);
  } },
  { id: "operation-assign", module: "Operation Tasks", title: "Assign an operation to a department operator", run: async (p) => {
    await go(p, `/jobcards/${ctx.ids.jobcard}`);
    const operation = operationContainer(p, "Drilling & Tapping");
    const details = operation.locator("details").filter({ hasText: "Assign / add operators" });
    if (!(await details.evaluate((element) => element.open))) await details.locator("summary").click();
    await choose(details.getByLabel("Department"), "Machining");
    await choose(details.getByLabel("Operators (multiple selection)"), "Ganesh");
    ctx.numbers.operationInstructions = `Drill and record bore measurement ${U}`;
    await details.getByLabel("Instructions").fill(ctx.numbers.operationInstructions);
    const data = await postJson(p, details, "Assign selected operators", new RegExp(`^/api/jobcards/${ctx.ids.jobcard}/operations/\\d+/assignees$`));
    ctx.ids.operation = data.id;
    ctx.ids.operationTask = data.taskIds?.[0];
    if (!ctx.ids.operationTask) throw new Error("Operation assignment did not return a task ID");
    await expect(operation).toContainText("Ganesh Patil");
  } },
  { id: "operation-submit", module: "Operation Tasks", title: "Operator starts and submits measurements", run: async (p) => {
    await setRole(p, "OPERATOR");
    await go(p, "/my-work");
    const task = operationTaskRow(p);
    await postJson(p, task, "Start", `/api/operation-tasks/${ctx.ids.operationTask}/start`);
    await task.getByLabel(`Remarks for operation task ${ctx.ids.operationTask}`).fill(`First bore 40.08 mm; outside tolerance ${U}`);
    await postJson(p, task, "Submit for review", `/api/operation-tasks/${ctx.ids.operationTask}/submit`);
    await expect(task).toContainText(/submitted/i);
  } },
  { id: "operation-rework", module: "Operation Tasks", title: "Reviewer returns the submitted operation for correction", run: async (p) => {
    await setRole(p, "ADMIN");
    await go(p, `/jobcards/${ctx.ids.jobcard}`);
    const task = operationTaskRow(p);
    ctx.numbers.operationReworkReason = `Rebore to 40.00 plus or minus 0.05 mm ${U}`;
    await task.getByLabel(`Remarks for operation task ${ctx.ids.operationTask}`).fill(ctx.numbers.operationReworkReason);
    await postJson(p, task, "Rework", `/api/operation-tasks/${ctx.ids.operationTask}/rework`);
    await expect(task).toContainText(/reopened/i);
    await expect(task).toContainText(ctx.numbers.operationReworkReason);
  } },
  { id: "operation-resubmit", module: "Operation Tasks", title: "Operator corrects and resubmits revision two", run: async (p) => {
    await setRole(p, "OPERATOR");
    await go(p, "/my-work");
    const task = operationTaskRow(p);
    await postJson(p, task, "Start", `/api/operation-tasks/${ctx.ids.operationTask}/start`);
    await task.getByLabel(`Remarks for operation task ${ctx.ids.operationTask}`).fill(`Corrected bore 40.02 mm; gauge recorded ${U}`);
    await postJson(p, task, "Submit for review", `/api/operation-tasks/${ctx.ids.operationTask}/submit`);
    await expect(task).toContainText(/submitted/i);
    await expect(task).toContainText(/revision 2/i);
  } },
  { id: "operation-approve", module: "Operation Tasks", title: "Reviewer approves the corrected operation and opens history", run: async (p) => {
    await setRole(p, "ADMIN");
    await go(p, `/jobcards/${ctx.ids.jobcard}`);
    const task = operationTaskRow(p);
    await task.getByLabel(`Remarks for operation task ${ctx.ids.operationTask}`).fill("Corrected measurement approved");
    await postJson(p, task, "Approve", `/api/operation-tasks/${ctx.ids.operationTask}/approve`);
    await expect(task).toContainText(/completed/i);
    await task.getByRole("button", { name: "History", exact: true }).click();
    await expect(task).toContainText(/REWORK/);
    await expect(task).toContainText(/APPROVE/);
  } },

  // ───────────── Created-detail, list and print route evidence ─────────────
  { id: "recover-master-ids", module: "Route Coverage", title: "Resolve created master IDs from scoped list APIs", run: async (p) => {
    await setRole(p, "ADMIN");
    const origin = new URL(p.url()).origin;
    const get = async (path) => {
      const response = await p.request.get(`${origin}${path}`);
      if (!response.ok()) throw new Error(`${path} HTTP ${response.status()}`);
      return response.json();
    };
    const [parties, items, warehouses] = await Promise.all([get("/api/parties"), get("/api/items"), get("/api/warehouses")]);
    const customer = parties.find((row) => row.name === ctx.customer);
    const supplier = parties.find((row) => row.name === ctx.supplier);
    const raw = items.find((row) => row.code === ctx.raw);
    const fg = items.find((row) => row.code === ctx.fg);
    const warehouse = warehouses.find((row) => row.code === ctx.wh);
    if (!customer || !supplier || !raw || !fg || !warehouse) throw new Error("A created master record is missing from its scoped list");
    Object.assign(ctx.ids, { customer: customer.id, supplier: supplier.id, raw: raw.id, fg: fg.id, warehouse: warehouse.id });
    return { recovered: ["customer", "supplier", "raw", "fg", "warehouse"] };
  } },
  { id: "details-sales", module: "Route Coverage", title: "Open created sales and master detail routes", run: async (p) => {
    await setRole(p, "ADMIN");
    const checks = [];
    checks.push(await checkRoute(p, `/parties/${ctx.ids.customer}`, ctx.customer));
    checks.push(await checkRoute(p, `/parties/${ctx.ids.supplier}`, ctx.supplier));
    checks.push(await checkRoute(p, `/items/${ctx.ids.raw}`, ctx.raw));
    checks.push(await checkRoute(p, `/items/${ctx.ids.fg}`, ctx.fg));
    checks.push(await checkRoute(p, `/quotations/${ctx.ids.qt}`, /quotation/i));
    checks.push(await checkRoute(p, `/sales-orders/${ctx.ids.so}`, /sales order/i));
    checks.push(await checkRoute(p, `/invoices/${ctx.ids.inv}`, ctx.numbers.invoice));
    checks.push(await checkRoute(p, `/invoices/${ctx.ids.linkedInvoice}`, ctx.numbers.linkedInvoice));
    checks.push(await checkRoute(p, `/dispatch/${ctx.ids.dc}`, /dispatch challan/i));
    checks.push(await checkRoute(p, `/dispatch/${ctx.ids.linkedDispatch}`, ctx.numbers.linkedDispatch));
    checks.push(await checkRoute(p, `/sales-returns/${ctx.ids.sr}`, /sales return/i));
    return { checks };
  } },
  { id: "details-operations", module: "Route Coverage", title: "Open created manufacturing and linked-transaction details", run: async (p) => {
    const checks = [];
    checks.push(await checkRoute(p, `/boms/${ctx.ids.bom}`, `BOM-${ctx.fg}`));
    checks.push(await checkRoute(p, `/jobcards/${ctx.ids.jobcard}`, ctx.numbers.jobcard));
    checks.push(await checkRoute(p, `/jobcards/${ctx.ids.linkedJobcard}`, ctx.numbers.linkedJobcard));
    checks.push(await checkRoute(p, `/issue-slips/${ctx.ids.slip}`, /issue slip/i));
    checks.push(await checkRoute(p, `/production/${ctx.ids.batch}`, ctx.numbers.batch));
    checks.push(await checkRoute(p, `/production/${ctx.ids.reworkBatch}`, ctx.numbers.reworkBatch));
    checks.push(await checkRoute(p, `/quality/${ctx.ids.qc}`, /quality check/i));
    checks.push(await checkRoute(p, `/jobwork/${ctx.ids.jw}`, /jobwork challan/i));
    checks.push(await checkRoute(p, `/jobwork-transactions/${ctx.ids.transaction}`, ctx.numbers.transaction));
    return { checks };
  } },
  { id: "details-purchase-admin", module: "Route Coverage", title: "Open created purchase, stock, journal and vendor details", run: async (p) => {
    const checks = [];
    checks.push(await checkRoute(p, `/purchase-orders/${ctx.ids.po}`, /purchase order/i));
    checks.push(await checkRoute(p, `/grn/${ctx.ids.grn}`, ctx.numbers.grn));
    checks.push(await checkRoute(p, `/grn/${ctx.ids.vendorGrn}`, ctx.numbers.vendorGrn));
    checks.push(await checkRoute(p, `/vendor-bills/${ctx.ids.bill}`, /vendor bill/i));
    checks.push(await checkRoute(p, `/purchase-returns/${ctx.ids.pr}`, /purchase return/i));
    checks.push(await checkRoute(p, `/stock-entries/${ctx.ids.se}`, /stock entry/i));
    checks.push(await checkRoute(p, `/journals/${ctx.ids.je}`, /journal/i));
    checks.push(await checkRoute(p, `/vendor-work-orders/${ctx.ids.vwo}`, ctx.numbers.vwo));
    checks.push(await checkRoute(p, `/vendor-work-orders/${ctx.ids.vwoRework}`, ctx.numbers.vwoRework));
    return { checks };
  } },
  { id: "list-route-sweep", module: "Route Coverage", title: "Open remaining list, settings and analytics routes", run: async (p) => {
    const routes = [
      ["/accounts", /chart of accounts/i], ["/departments", /departments/i], ["/settings", /settings/i],
      ["/my-work", /my work/i], ["/my-projects", /my projects/i], ["/department", /department/i],
      ["/vendor-work-orders", /vendor work orders/i], ["/vendor-rejections", /vendor rejections/i],
      ["/jobwork-transactions", /inward\s*\/\s*outward/i], ["/credit-notes", /credit.*debit notes/i],
      ["/payments", /payments/i], ["/stock-entries", /stock entries/i], ["/issue-slips", /issue slips/i],
      ["/production", /production batches/i], ["/quality", /quality checks/i], ["/jobwork", /jobwork challans/i],
      ["/boms", /bills of material/i], ["/jobcards", /jobcards/i], ["/parties", /customers.*suppliers/i],
      ["/items", /items/i], ["/warehouses", /warehouses/i], ["/machines", /machines/i], ["/processes", /processes/i],
      ["/employees", /employees/i], ["/leaves", /leave requests/i], ["/expenses", /expenses/i], ["/leads", /leads/i],
      ["/purchase-suggestions", /purchase suggestions/i], ["/back-orders", /back orders/i], ["/approvals", /approvals/i],
      ["/hsn-approvals", /hsn approvals/i], ["/gst-returns", /gst returns.*exports/i], ["/projects", /projects/i],
      ["/scheduling", /scheduling/i], ["/analytics/sales", /sales analytics/i],
      ["/analytics/inventory", /inventory analytics/i], ["/analytics/production", /production analytics/i],
      ["/reports/general-ledger", /general ledger/i], ["/reports/party-ledger", /party ledger/i],
      ["/reports/pnl", /profit.*loss/i], ["/reports/receivables-aging", /receivables aging/i],
      ["/reports/trial-balance", /trial balance/i], ["/users", /users.*roles/i],
      ["/settings/numbering", /number series/i], ["/notifications", /notifications/i],
      ["/tools/metal-calculator", /metal calculator/i],
    ];
    const checks = [];
    for (const [path, expected] of routes) checks.push(await checkRoute(p, path, expected));
    return { checks };
  } },
  { id: "print-pdf", module: "Printing", title: "Render quotation, invoice, jobcard and quality PDFs", run: async (p) => {
    const documents = [
      ["quotation", `/quotations/${ctx.ids.qt}/print`, /quotation/i],
      ["invoice", `/invoices/${ctx.ids.inv}/print`, ctx.numbers.invoice],
      ["jobcard", `/jobcards/${ctx.ids.jobcard}/print`, ctx.numbers.jobcard],
      ["quality", `/quality/${ctx.ids.qc}/print`, /quality certificate/i],
    ];
    const checks = [];
    for (const [kind, path, expected] of documents) {
      await go(p, path);
      await expect(p.locator("body")).toContainText(expected);
      const file = `/tmp/aether-course-print-${kind}-${U}.pdf`;
      const pdf = await p.pdf({ path: file, format: "A4", printBackground: true });
      if (pdf.length < 1000) throw new Error(`${kind} PDF is unexpectedly small: ${pdf.length} bytes`);
      checks.push({ kind, path, bytes: pdf.length });
    }
    return { checks };
  } },
  { id: "list-controls", module: "List Controls", title: "Search, date filters, Clear filters and filtered CSV", run: async (p) => {
    await go(p, "/parties");
    const search = p.locator("main input[placeholder='Search…']").first();
    await search.fill(ctx.customer);
    await expect(p.locator("main tbody")).toContainText(ctx.customer);
    await expect(p.locator("main tbody")).not.toContainText("Precision Auto Components");
    const filtered = await downloadClick(p, p.getByRole("button", { name: "Export CSV", exact: true }).first());
    if (!filtered.text.includes(ctx.customer) || filtered.text.includes("Precision Auto Components")) throw new Error("Filtered party CSV does not match the visible filter");
    await search.fill("");
    await go(p, "/jobcards");
    await p.getByLabel("From date", { exact: true }).fill(today);
    await p.getByLabel("To date", { exact: true }).fill(today);
    const clear = p.getByRole("button", { name: /^Clear filters/ });
    await expect(clear).toBeVisible();
    await clear.click();
    await expect(p.getByLabel("From date", { exact: true })).toHaveValue("");
    await expect(p.getByLabel("To date", { exact: true })).toHaveValue("");
    return { filteredCsv: { filename: filtered.filename, bytes: filtered.buffer.length, matchesVisibleRows: true }, dateClear: true };
  } },
  { id: "csv-exports", module: "List Controls", title: "Check Export CSV presence and downloads across list routes", run: async (p) => {
    const routes = ["/parties", "/items", "/warehouses", "/quotations", "/sales-orders", "/invoices", "/dispatch", "/payments", "/sales-returns", "/credit-notes", "/purchase-suggestions", "/purchase-orders", "/grn", "/vendor-bills", "/purchase-returns", "/boms", "/jobcards", "/issue-slips", "/production", "/quality", "/jobwork", "/jobwork-transactions", "/customer-material", "/vendor-work-orders", "/vendor-rejections", "/journals", "/expenses", "/employees", "/leaves", "/leads", "/machines", "/processes", "/stock-entries", "/back-orders", "/users", "/departments"];
    const checks = [];
    for (const route of routes) {
      await go(p, route);
      const button = p.getByRole("button", { name: "Export CSV", exact: true }).first();
      if (!(await button.count())) {
        checks.push({ route, exposed: false });
        continue;
      }
      const download = await downloadClick(p, button);
      const lines = download.text.replace(/^\uFEFF/, "").split(/\r?\n/).filter(Boolean);
      if (lines.length < 2) throw new Error(`${route} CSV has no data row`);
      checks.push({ route, exposed: true, filename: download.filename, bytes: download.buffer.length, lines: lines.length });
    }
    return { checks };
  } },
  { id: "export-formats", module: "GST Exports", title: "Verify GSTR, e-invoice and Tally formats and disabled push", expectedResponses: [{ method: "POST", path: "/api/reports/tally-sync", status: 503 }], run: async (p) => {
    await setRole(p, "ADMIN");
    await go(p, "/gst-returns");
    const gstr1Button = p.getByRole("button", { name: "Download GSTR-1 JSON", exact: true });
    await expect(gstr1Button).toBeVisible({ timeout: 15000 });
    const g1 = await downloadClick(p, gstr1Button);
    const g1json = JSON.parse(g1.text);
    if (!Array.isArray(g1json.hsn) || !g1json.gstin) throw new Error("GSTR-1 JSON structure is invalid");
    const g3 = await downloadClick(p, p.getByRole("button", { name: "Download GSTR-3B JSON", exact: true }));
    const g3json = JSON.parse(g3.text);
    if (!g3json.sup_details || typeof g3json.note !== "string") throw new Error("GSTR-3B worksheet structure is invalid");
    const xml = [];
    for (const name of ["parties", "items", "vouchers"]) {
      const download = await downloadClick(p, p.getByRole("button", { name: `Download ${name} XML`, exact: true }));
      if (!download.text.includes("<ENVELOPE>")) throw new Error(`${name} Tally download is not an XML envelope`);
      xml.push({ name, filename: download.filename, bytes: download.buffer.length });
    }
    const [pushResponse] = await Promise.all([
      p.waitForResponse((r) => new URL(r.url()).pathname === "/api/reports/tally-sync" && r.request().method() === "POST"),
      p.getByRole("button", { name: "Push parties to Tally", exact: true }).click(),
    ]);
    const pushBody = await pushResponse.json().catch(() => ({}));
    if (pushResponse.status() !== 503 || !String(pushBody.error || "").includes("not configured")) throw new Error(`Tally push expected the endpoint-disabled HTTP 503, received ${pushResponse.status()}`);
    await expect(p.locator("main")).toContainText(pushBody.error || pushBody.message || "Tally");
    await go(p, `/invoices/${ctx.ids.inv}`);
    const einvoice = await downloadClick(p, p.getByRole("button", { name: "e-Invoice JSON", exact: true }));
    const ej = JSON.parse(einvoice.text);
    if (ej.DocDtls?.No !== ctx.numbers.invoice || "Irn" in ej || "IRN" in ej || ej.AckDtls) throw new Error("E-invoice JSON identity or no-IRN boundary check failed");
    return {
      gstr1: { filename: g1.filename, bytes: g1.buffer.length, hsnRows: g1json.hsn.length },
      gstr3b: { filename: g3.filename, bytes: g3.buffer.length, note: g3json.note, draftWorksheet: true },
      tallyXml: xml,
      tallyPush: { status: pushResponse.status(), error: pushBody.error || pushBody.message || "", endpointConfigured: false },
      einvoice: { filename: einvoice.filename, bytes: einvoice.buffer.length, document: ej.DocDtls.No, governmentIrn: false },
    };
  } },

  // ───────────── Back-order limitation and supported actions ─────────────
  { id: "backorder-so-a", module: "Back Orders", title: "Create a two-line order for partial dispatch", run: async (p) => {
    await setRole(p, "ADMIN");
    ctx.numbers.backorderItemA = "FG-FLANGE-DN50-SS304";
    ctx.numbers.backorderItemB = "FG-STUD-BOLT-KIT";
    await createBackorderSalesOrder(p, "backorderSoA", [
      { item: ctx.numbers.backorderItemA, description: `Back-order flange ${U}`, qty: 6, rate: 1200 },
      { item: ctx.numbers.backorderItemB, description: `Back-order studs ${U}`, qty: 2, rate: 500 },
    ]);
  } },
  { id: "backorder-dispatch-a1", module: "Back Orders", title: "Partially dispatch both lines and create shortfalls", run: async (p) => {
    await dispatchBackorder(p, "backorderSoA", "backorderDcA1", [{ item: ctx.numbers.backorderItemA, qty: 4 }, { item: ctx.numbers.backorderItemB, qty: 1 }]);
    await go(p, "/back-orders");
    const rows = p.locator("main tbody tr").filter({ hasText: ctx.numbers.backorderSoA });
    await expect(rows).toHaveCount(2);
    await expect(rows.filter({ hasText: backorderItemNames[ctx.numbers.backorderItemA] })).toContainText(/open/i);
    await expect(rows.filter({ hasText: backorderItemNames[ctx.numbers.backorderItemB] })).toContainText(/open/i);
  } },
  { id: "backorder-edit-rejected", module: "Back Orders", title: "Demonstrate that controlled-field Edit is rejected", run: async (p) => {
    await go(p, "/back-orders");
    const origin = new URL(p.url()).origin;
    const listResponse = await p.request.get(`${origin}/api/back-orders`);
    const rows = await listResponse.json();
    const backorder = rows.find((row) => row.salesOrder?.number === ctx.numbers.backorderSoA && row.item?.code === ctx.numbers.backorderItemA && row.status === "OPEN");
    if (!backorder) throw new Error("Flange back order is missing");
    ctx.ids.backorderA = backorder.id;
    const row = p.locator("main tbody tr").filter({ hasText: ctx.numbers.backorderSoA }).filter({ hasText: backorder.item.name });
    await row.getByRole("button", { name: "Edit", exact: true }).click();
    const dialog = p.getByRole("heading", { name: "Edit back order", exact: true }).locator("xpath=ancestor::div[contains(@class, 'fixed')][1]");
    await dialog.getByLabel("Qty ordered").fill("99");
    await dialog.getByLabel("Qty shipped so far").fill("88");
    await dialog.getByLabel("Notes (optional)").fill("This controlled-field edit must not save");
    const [response] = await Promise.all([
      p.waitForResponse((r) => new URL(r.url()).pathname === `/api/back-orders/${backorder.id}` && r.request().method() === "PUT"),
      dialog.getByRole("button", { name: "Save", exact: true }).click(),
    ]);
    const body = await response.json().catch(() => ({}));
    if (response.status() !== 409 || !String(body.error).includes("derived/controlled")) throw new Error(`Back-order Edit expected controlled-field HTTP 409, received ${response.status()}`);
    ctx.numbers.backorderEditError = body.error;
    await expect(dialog).toContainText(body.error);
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(row).toContainText("6");
    await expect(row).toContainText("4");
    await expect(row).toContainText("2");
    return { status: response.status(), error: body.error, quantitiesUnchanged: { ordered: 6, shipped: 4, short: 2 }, functionality: "incomplete-as-wired" };
  } },
  { id: "backorder-dispatch-a2", module: "Back Orders", title: "Deliver the finished-item balance and auto-fulfil its back order", run: async (p) => {
    await dispatchBackorder(p, "backorderSoA", "backorderDcA2", [{ item: ctx.numbers.backorderItemA, qty: 2 }]);
    await go(p, "/back-orders");
    const rows = p.locator("main tbody tr").filter({ hasText: ctx.numbers.backorderSoA });
    await expect(rows.filter({ hasText: backorderItemNames[ctx.numbers.backorderItemA] })).toContainText(/fulfilled/i);
    await expect(rows.filter({ hasText: backorderItemNames[ctx.numbers.backorderItemB] })).toContainText(/open/i);
  } },
  { id: "backorder-fulfil", module: "Back Orders", title: "Use the explicit Fulfil action on the remaining shortfall", run: async (p) => {
    await go(p, "/back-orders");
    const rows = await getTrainingApi(p, "/api/back-orders");
    const backorder = rows.find((row) => row.salesOrder?.number === ctx.numbers.backorderSoA && row.item?.code === ctx.numbers.backorderItemB);
    if (!backorder) throw new Error("Stud-kit back order is missing");
    ctx.ids.backorderFulfilled = backorder.id;
    const row = p.locator("main tbody tr").filter({ hasText: ctx.numbers.backorderSoA }).filter({ hasText: backorder.item.name });
    let action = "verified-existing-status";
    if (backorder.status === "OPEN") {
      const [response] = await Promise.all([
        p.waitForResponse((r) => new URL(r.url()).pathname === `/api/back-orders/${backorder.id}/fulfill` && r.request().method() === "POST", { timeout: 20000 }),
        row.getByRole("button", { name: "Fulfil", exact: true }).click(),
      ]);
      if (!response.ok()) {
        const data = await readJsonBounded(response, 5000).catch(() => ({}));
        throw new Error(`Fulfil -> HTTP ${response.status()}: ${data.error || "Action failed"}`);
      }
      action = "manual-status-fulfil";
    }
    // Let router.refresh() settle with a full navigation before using the
    // shared API request context. OK response bodies are not read unnecessarily.
    await go(p, "/back-orders");
    const refreshed = (await getTrainingApi(p, "/api/back-orders")).find((item) => item.id === backorder.id);
    if (!refreshed || refreshed.status !== "FULFILLED") throw new Error(`Fulfil did not persist FULFILLED status: ${JSON.stringify(refreshed?.status || null)}`);
    const refreshedRow = p.locator("main tbody tr").filter({ hasText: ctx.numbers.backorderSoA }).filter({ hasText: backorder.item.name });
    await expect(refreshedRow).toContainText(/fulfilled/i, { timeout: 15000 });
    return { previousShort: Number(backorder.qtyShort), previousStatus: backorder.status, action, persistedStatus: refreshed.status, note: "Fulfil changes status; it is not a substitute for dispatch stock movement" };
  } },
  { id: "backorder-so-b", module: "Back Orders", title: "Create a separate order for cancellation", run: async (p) => {
    ctx.numbers.backorderItemC = "FG-GEAR-BLANK-EN19";
    await createBackorderSalesOrder(p, "backorderSoB", [{ item: ctx.numbers.backorderItemC, description: `Back-order cancellation ${U}`, qty: 2, rate: 900 }]);
  } },
  { id: "backorder-dispatch-b", module: "Back Orders", title: "Create the cancellation example by partial dispatch", run: async (p) => {
    await dispatchBackorder(p, "backorderSoB", "backorderDcB", [{ item: ctx.numbers.backorderItemC, qty: 1 }]);
    await go(p, "/back-orders");
    await expect(p.locator("main tbody tr").filter({ hasText: ctx.numbers.backorderSoB })).toContainText(/open/i);
  } },
  { id: "backorder-cancel", module: "Back Orders", title: "Cancel the separate open back order", run: async (p) => {
    await go(p, "/back-orders");
    const rows = await getTrainingApi(p, "/api/back-orders");
    const backorder = rows.find((row) => row.salesOrder?.number === ctx.numbers.backorderSoB);
    if (!backorder) throw new Error("Cancellation back order is missing");
    ctx.ids.backorderCancelled = backorder.id;
    const row = p.locator("main tbody tr").filter({ hasText: ctx.numbers.backorderSoB });
    let action = "verified-existing-status";
    if (backorder.status === "OPEN") {
      const [response] = await Promise.all([
        p.waitForResponse((r) => new URL(r.url()).pathname === `/api/back-orders/${backorder.id}/cancel` && r.request().method() === "POST", { timeout: 20000 }),
        row.getByRole("button", { name: "Cancel", exact: true }).click(),
      ]);
      if (!response.ok()) {
        const data = await readJsonBounded(response, 5000).catch(() => ({}));
        throw new Error(`Cancel -> HTTP ${response.status()}: ${data.error || "Action failed"}`);
      }
      action = "manual-cancel";
    }
    await go(p, "/back-orders");
    const refreshed = (await getTrainingApi(p, "/api/back-orders")).find((item) => item.id === backorder.id);
    if (!refreshed || refreshed.status !== "CANCELLED") throw new Error(`Cancel did not persist CANCELLED status: ${JSON.stringify(refreshed?.status || null)}`);
    const refreshedRow = p.locator("main tbody tr").filter({ hasText: ctx.numbers.backorderSoB });
    await expect(refreshedRow).toContainText(/cancelled/i, { timeout: 15000 });
    return { previousStatus: backorder.status, action, persistedStatus: refreshed.status };
  } },

  // ───────────── Session and offline safety boundary ─────────────
  { id: "landing-logout", module: "Session", title: "Landing, authenticated redirect and logout", run: async (p) => {
    await setRole(p, "ADMIN");
    await go(p, "/");
    await p.waitForURL((url) => url.pathname === "/home", { timeout: 15000 });
    const authenticatedLandingPath = new URL(p.url()).pathname;
    await Promise.all([
      p.waitForURL((url) => url.pathname === "/login", { timeout: 15000 }),
      p.getByRole("button", { name: "Sign out", exact: true }).click(),
    ]);
    await go(p, "/");
    await expect(p.getByRole("heading", { name: /One ERP for the whole forge/i })).toBeVisible();
    await expect(p.getByRole("link", { name: "Sign in", exact: true }).first()).toBeVisible();
    return { authenticatedLandingPath, loggedOutLandingPath: new URL(p.url()).pathname, logoutDestination: "/login" };
  } },
  { id: "offline-boundary", module: "Offline", title: "Offline shell, private-data cache boundary and no queued mutation", run: async (p) => {
    await setRole(p, "ADMIN");
    await go(p, "/offline");
    await expect(p.getByRole("heading", { name: "You’re offline", exact: true })).toBeVisible();
    await go(p, "/home");
    await p.evaluate(() => navigator.serviceWorker.ready.then(() => true));
    if (!(await p.evaluate(() => Boolean(navigator.serviceWorker.controller)))) {
      await p.reload({ waitUntil: "load" });
      await p.evaluate(() => navigator.serviceWorker.ready.then(() => true));
    }
    const controlled = await p.evaluate(() => Boolean(navigator.serviceWorker.controller));
    if (!controlled) throw new Error("Service worker did not control the training page");
    const cachedPaths = await p.evaluate(async () => {
      const names = await caches.keys();
      const urls = [];
      for (const name of names) {
        const cache = await caches.open(name);
        for (const request of await cache.keys()) urls.push(new URL(request.url).pathname);
      }
      return [...new Set(urls)].sort();
    });
    const privateCached = cachedPaths.filter((path) => path.startsWith("/api/") || (!path.startsWith("/_next/static/") && !path.startsWith("/icons/") && !["/offline", "/manifest.webmanifest"].includes(path)));
    if (privateCached.length) throw new Error(`Private/API responses were cached: ${privateCached.join(", ")}`);
    const offlineName = `Offline Must Not Save ${U}`;
    let offlinePost;
    let offlineText = "";
    await p.context().setOffline(true);
    try {
      await p.goto(`${new URL(p.url()).origin}/home`, { waitUntil: "load", timeout: 15000 });
      offlineText = await p.locator("body").innerText();
      await expect(p.getByRole("heading", { name: "You’re offline", exact: true })).toBeVisible({ timeout: 10000 });
      await expect(p.getByText(/does not save private ERP pages or queue financial and inventory changes/i)).toBeVisible();
      offlinePost = await p.evaluate(async (name) => {
        try {
          const response = await fetch("/api/parties", {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ name, type: "Customer" }),
          });
          return { status: response.status, body: (await response.text()).slice(0, 500) };
        } catch (error) {
          return { error: String(error) };
        }
      }, offlineName);
      if (!offlinePost.error) throw new Error(`Offline POST was not rejected by the browser: ${JSON.stringify(offlinePost)}`);
    } finally {
      await p.context().setOffline(false);
    }
    await go(p, "/home");
    const origin = new URL(p.url()).origin;
    const parties = await (await p.request.get(`${origin}/api/parties`)).json();
    if (parties.some((party) => party.name === offlineName)) throw new Error("Offline POST was queued or saved after reconnect");
    return {
      serviceWorkerControlled: controlled,
      cachedPaths,
      privateOrApiCachedPaths: privateCached,
      offlineHeading: "You’re offline",
      offlineMessage: offlineText.match(/Reconnect to access dashboards[\s\S]*?while offline\./)?.[0] || "",
      offlinePost,
      reconnectedPartyCreated: false,
      queuedMutations: 0,
    };
  } },

  // ───────────── Exhaustive export and form-control verification ─────────────
  { id: "all-export-controls", module: "List Controls", title: "Download every exposed Export CSV button and link", run: async (p) => {
    await setRole(p, "ADMIN");
    const routes = trainingRouteTemplates().filter((route) => !route.includes("[") && !route.endsWith("/new") && !["/", "/login", "/offline"].includes(route));
    const controls = [];
    const withoutExport = [];
    const skipped = [];
    for (const route of routes) {
      await go(p, route);
      if (new URL(p.url()).pathname !== route) {
        skipped.push({ route, finalPath: new URL(p.url()).pathname });
        continue;
      }
      const buttons = p.locator("main").getByRole("button", { name: "Export CSV", exact: true });
      const links = p.locator("main").getByRole("link", { name: "Export CSV", exact: true });
      const count = await buttons.count() + await links.count();
      if (!count) {
        withoutExport.push(route);
        continue;
      }
      for (const [kind, locator] of [["button", buttons], ["link", links]]) {
        for (let index = 0; index < await locator.count(); index++) {
          const download = await downloadClick(p, locator.nth(index));
          const lines = download.text.replace(/^\uFEFF/, "").split(/\r?\n/).filter(Boolean);
          controls.push({ route, kind, index: index + 1, filename: download.filename, bytes: download.buffer.length, lines: lines.length, dataRows: Math.max(0, lines.length - 1) });
        }
      }
    }
    return { routesVisited: routes.length - skipped.length, controlCount: controls.length, emptyExports: controls.filter((control) => !control.dataRows).map((control) => `${control.route}#${control.kind}-${control.index}`), controls, withoutExport, skipped };
  } },
  ...Array.from({ length: 6 }, (_, group) => ({
    id: `form-sweep-${group + 1}`,
    module: "Validation and Cancel",
    title: `Required-field and Cancel sweep ${group + 1} of 6`,
    run: async (p) => {
      await setRole(p, "ADMIN");
      const routes = trainingRouteTemplates().filter((route) => route.endsWith("/new") || route === "/settings").filter((_, index) => index % 6 === group);
      const checks = [];
      for (const route of routes) checks.push(await auditFormValidationAndCancel(p, route));
      return { checks, nativeInvalidForms: checks.filter((check) => check.invalid?.length).length, cancelFound: checks.filter((check) => check.cancelFound).length, serverRejected: checks.filter((check) => check.emptySubmit === "server-rejected").length };
    },
  })),
  { id: "negative-journal", module: "Validation and Common Errors", title: "Empty journal rejection and unbalanced draft post rejection", run: async (p) => {
    await setRole(p, "ADMIN");
    await go(p, "/journals/new");
    const origin = new URL(p.url()).origin;
    const before = await (await p.request.get(`${origin}/api/journals`)).json();
    const [emptyResponse] = await Promise.all([
      p.waitForResponse((response) => new URL(response.url()).pathname === "/api/journals" && response.request().method() === "POST"),
      p.getByRole("button", { name: "Create", exact: true }).click(),
    ]);
    const emptyBody = await emptyResponse.json().catch(() => ({}));
    if (emptyResponse.status() !== 400 || emptyBody.error !== "A journal entry requires at least two lines") throw new Error(`Unexpected empty-journal result: ${emptyResponse.status()} ${JSON.stringify(emptyBody)}`);
    await expect(p.locator("main")).toContainText(emptyBody.error);
    await fill(p, "Narration", `Deliberately unbalanced training journal ${U}`);
    await line(p, 0, "5700", [100, 0, "Negative training debit"]);
    await line(p, 1, "1200", [0, 50, "Negative training credit"]);
    const created = await saveJson(p, "/api/journals", /^create$/i);
    ctx.ids.negativeJournal = created.id;
    const [postResponse] = await Promise.all([
      p.waitForResponse((response) => new URL(response.url()).pathname === `/api/journals/${created.id}/post` && response.request().method() === "POST"),
      p.getByRole("button", { name: "Post journal", exact: true }).click(),
    ]);
    const postBody = await postResponse.json().catch(() => ({}));
    if (postResponse.status() !== 400 || postBody.error !== "Journal is not balanced: Dr 100.00 vs Cr 50.00") throw new Error(`Unexpected unbalanced-post result: ${postResponse.status()} ${JSON.stringify(postBody)}`);
    await expect(p.locator("main")).toContainText(postBody.error);
    await expectStatus(p, /draft/i);
    const after = await (await p.request.get(`${origin}/api/journals`)).json();
    const draft = after.find((row) => row.id === created.id);
    if (!draft || draft.status !== "DRAFT" || after.length !== before.length + 1) throw new Error("Unbalanced journal did not remain exactly one unposted draft");
    return { emptyCreate: { status: emptyResponse.status(), error: emptyBody.error }, unbalancedPost: { status: postResponse.status(), error: postBody.error }, resultingStatus: draft.status, draftId: created.id, postedJournalCreated: false };
  } },
  { id: "settings-required-cancel", module: "Validation and Common Errors", title: "Company required name and Cancel restoration", run: async (p) => {
    await setRole(p, "ADMIN");
    await go(p, "/settings");
    const name = control(p, "Company name");
    const original = await name.inputValue();
    await name.fill("");
    const responsePromise = p.waitForResponse((response) => response.url().includes("/api/company") && ["PUT", "POST", "PATCH"].includes(response.request().method()), { timeout: 1800 }).catch(() => null);
    await p.getByRole("button", { name: "Save", exact: true }).first().click();
    const response = await responsePromise;
    if (response) throw new Error(`Empty company name reached the server instead of native validation: HTTP ${response.status()}`);
    const validationMessage = await name.evaluate((element) => element.validationMessage);
    if (!validationMessage) throw new Error("Empty company name had no native validation message");
    await p.getByRole("button", { name: "Cancel", exact: true }).first().click();
    await go(p, "/settings");
    await expect(control(p, "Company name")).toHaveValue(original);
    return { originalName: original, validationMessage, serverRequestSent: false, cancelRestoredValue: true };
  } },
  { id: "vendor-bill-validation-back", module: "Validation and Common Errors", title: "Vendor bill client validation, line removal and Back", run: async (p) => {
    await setRole(p, "ADMIN");
    await go(p, "/vendor-bills/new");
    const mutations = [];
    const listener = (response) => { if (response.url().includes("/api/vendor-bills") && ["POST", "PUT", "PATCH", "DELETE"].includes(response.request().method())) mutations.push(response.status()); };
    p.on("response", listener);
    await p.getByRole("button", { name: "Save Vendor Bill", exact: true }).click();
    await expect(p.locator("main")).toContainText("Select the supplier");
    await select(p, "Supplier", ctx.supplier);
    await p.getByRole("button", { name: "Save Vendor Bill", exact: true }).click();
    await expect(p.locator("main")).toContainText("Add at least one line with description, qty and rate");
    const rows = p.locator("main tbody tr");
    await p.getByRole("button", { name: "+ Add line", exact: true }).click();
    await expect(rows).toHaveCount(2);
    const marker = `Remove this vendor bill line ${U}`;
    await rows.nth(0).locator("input").nth(0).fill(marker);
    await rows.nth(0).getByRole("button", { name: "✕", exact: true }).click();
    await expect(rows).toHaveCount(1);
    if ((await rows.first().innerText()).includes(marker)) throw new Error("Vendor bill line removal left the removed marker behind");
    await p.getByRole("button", { name: "← Back", exact: true }).click();
    await p.waitForURL((url) => url.pathname === "/vendor-bills");
    await go(p, "/vendor-bills/new");
    if ((await p.locator("main").innerText()).includes(marker)) throw new Error("Vendor bill Back preserved unsaved line data");
    p.off("response", listener);
    if (mutations.length) throw new Error(`Vendor bill validation/Back emitted mutations: ${mutations.join(",")}`);
    return { missingSupplier: "Select the supplier", emptyLine: "Add at least one line with description, qty and rate", addLine: true, removeLine: true, backPath: "/vendor-bills", unsavedMarkerAbsent: true, mutations: mutations.length };
  } },
  { id: "negative-payment", module: "Validation and Common Errors", title: "Zero and excess customer receipt prevention", run: async (p) => {
    await setRole(p, "ADMIN");
    await go(p, "/payments/new");
    const origin = new URL(p.url()).origin;
    const before = await (await p.request.get(`${origin}/api/payments`)).json();
    const row = p.locator("main tbody tr").filter({ has: p.locator("a[href^='/invoices/']") }).first();
    await expect(row).toBeVisible();
    const invoiceLink = row.locator("a[href^='/invoices/']").first();
    const invoiceNumber = (await invoiceLink.innerText()).trim();
    const invoiceId = Number((await invoiceLink.getAttribute("href")).match(/(\d+)$/)[1]);
    const partyId = Number(await control(p, "Customer").inputValue());
    const outstanding = Number((await row.locator("td").nth(3).innerText()).replace(/[^0-9.-]/g, ""));
    if (!(outstanding > 0) || !partyId || !invoiceId) throw new Error("Payment negative test needs an outstanding invoice and party");
    const post = p.getByRole("button", { name: /^Post receipt of/ });
    await expect(post).toBeDisabled();
    const zeroUiDisabled = await post.isDisabled();
    const excess = Math.round((outstanding + 100) * 100) / 100;
    const allocation = row.locator("input[type=number]");
    await allocation.fill(String(excess));
    await expect(post).toBeDisabled();
    const excessUiDisabled = await post.isDisabled();
    const inputClass = await allocation.getAttribute("class");
    if (!String(inputClass).includes("ring-rose-400")) throw new Error("Excess allocation did not show the UI error highlight");
    const zeroResponse = await p.request.post(`${origin}/api/payments`, { data: { date: today, direction: "RECEIPT", partyId, mode: "BANK", reference: `ZERO-${U}`, notes: "Negative zero receipt", amount: 0, allocations: [] } });
    const zeroBody = await zeroResponse.json().catch(() => ({}));
    if (zeroResponse.status() !== 400 || zeroBody.error !== "Payment amount must be greater than 0") throw new Error(`Unexpected zero-payment result: ${zeroResponse.status()} ${JSON.stringify(zeroBody)}`);
    const excessResponse = await p.request.post(`${origin}/api/payments`, { data: { date: today, direction: "RECEIPT", partyId, mode: "BANK", reference: `EXCESS-${U}`, notes: "Negative excess receipt", amount: excess, allocations: [{ invoiceId, amount: excess }] } });
    const excessBody = await excessResponse.json().catch(() => ({}));
    if (excessResponse.status() !== 400 || !String(excessBody.error).startsWith(`Allocation exceeds outstanding on ${invoiceNumber}:`)) throw new Error(`Unexpected excess-payment result: ${excessResponse.status()} ${JSON.stringify(excessBody)}`);
    const after = await (await p.request.get(`${origin}/api/payments`)).json();
    if (after.length !== before.length || after.some((row) => [`ZERO-${U}`, `EXCESS-${U}`].includes(row.reference))) throw new Error("A rejected payment was saved");
    return { invoiceNumber, outstanding, excess, zeroUiDisabled, excessUiDisabled, excessHighlight: true, zeroServer: { status: zeroResponse.status(), error: zeroBody.error }, excessServer: { status: excessResponse.status(), error: excessBody.error }, paymentsBefore: before.length, paymentsAfter: after.length, rejectedPaymentsSaved: 0 };
  } },
  { id: "negative-returns", module: "Validation and Common Errors", title: "Empty and cumulative-over-limit sales/purchase returns", run: async (p) => {
    await setRole(p, "ADMIN");
    return { checks: [await auditNegativeReturn(p, "sales"), await auditNegativeReturn(p, "purchase")] };
  } },
  { id: "negative-stock", module: "Validation and Common Errors", title: "Stock overdraft rejected without ledger movement", run: async (p) => {
    await setRole(p, "ADMIN");
    await go(p, "/stock-entries/new");
    await select(p, "Warehouse", `Valve Line Store ${U}`);
    await select(p, "Type", "Adjustment");
    await fill(p, "Notes", `Deliberate overdraft must not post ${U}`);
    await line(p, 0, ctx.raw, [-121]);
    const created = await saveJson(p, "/api/stock-entries", /^create$/i);
    ctx.ids.negativeStock = created.id;
    await rememberNumber(p, "negativeStock", "Stock Entry");
    const readBalance = async () => {
      await go(p, "/stock");
      await choose(p.locator("main select[name=itemId]"), ctx.raw);
      await p.getByRole("button", { name: "Apply", exact: true }).click();
      await p.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});
      const row = p.locator("main tbody tr").filter({ hasText: ctx.raw }).filter({ hasText: `Valve Line Store ${U}` }).first();
      await expect(row).toBeVisible();
      return { balance: Number((await row.locator("td").last().innerText()).replace(/[^0-9.-]/g, "")), text: await row.innerText() };
    };
    const before = await readBalance();
    if (before.balance !== 120) throw new Error(`Expected the disposable opening balance 120, found ${before.balance}`);
    await go(p, `/stock-entries/${created.id}`);
    const [response] = await Promise.all([
      p.waitForResponse((resource) => new URL(resource.url()).pathname === `/api/stock-entries/${created.id}/post` && resource.request().method() === "POST"),
      p.getByRole("button", { name: "Post to ledger", exact: true }).click(),
    ]);
    const body = await response.json().catch(() => ({}));
    const expectedError = `Insufficient stock for ${ctx.raw}: available 120, requested out 121`;
    if (response.status() !== 409 || body.error !== expectedError) throw new Error(`Unexpected overdraft result: ${response.status()} ${JSON.stringify(body)}`);
    await expect(p.locator("main")).toContainText(expectedError);
    await expectStatus(p, /draft/i);
    const after = await readBalance();
    if (after.balance !== before.balance || after.text.includes(ctx.numbers.negativeStock)) throw new Error("Rejected overdraft changed the stock ledger");
    return { draftId: created.id, draftNumber: ctx.numbers.negativeStock, status: response.status(), error: body.error, resultingStatus: "DRAFT", balanceBefore: before.balance, balanceAfter: after.balance, ledgerMovementCreated: false };
  } },
  { id: "gst-remaining-actions", module: "GST Exports", title: "Rebuild, remaining Tally push buttons and STAFF denial", expectedResponses: [{ method: "POST", path: "/api/reports/tally-sync", status: 503 }], run: async (p) => {
    await setRole(p, "ADMIN");
    await go(p, "/gst-returns");
    await expect(p.getByRole("button", { name: "Download GSTR-1 JSON", exact: true })).toBeVisible({ timeout: 15000 });
    const rebuilt = ["/api/reports/gstr-1", "/api/reports/gstr-3b"].map((path) => p.waitForResponse((response) => new URL(response.url()).pathname === path && response.request().method() === "GET"));
    await p.getByRole("button", { name: "Rebuild", exact: true }).click();
    const rebuildResponses = await Promise.all(rebuilt);
    for (const response of rebuildResponses) if (!response.ok()) throw new Error(`GST Rebuild failed at ${new URL(response.url()).pathname}: HTTP ${response.status()}`);
    const pushes = [];
    for (const type of ["items", "vouchers"]) {
      const [response] = await Promise.all([
        p.waitForResponse((resource) => new URL(resource.url()).pathname === "/api/reports/tally-sync" && resource.request().method() === "POST"),
        p.getByRole("button", { name: `Push ${type} to Tally`, exact: true }).click(),
      ]);
      const body = await response.json().catch(() => ({}));
      if (response.status() !== 503 || !String(body.error).includes("not configured")) throw new Error(`Unexpected ${type} Tally push: ${response.status()} ${JSON.stringify(body)}`);
      await expect(p.locator("main")).toContainText(body.error);
      pushes.push({ type, status: response.status(), error: body.error });
    }
    await setRole(p, "STAFF");
    await go(p, "/gst-returns");
    await expect(p.getByRole("button", { name: "Download GSTR-1 JSON", exact: true })).toBeVisible({ timeout: 15000 });
    const visiblePushButtons = await p.getByRole("button", { name: /Push .* to Tally/ }).count();
    if (visiblePushButtons) throw new Error("STAFF can see Tally push buttons");
    const origin = new URL(p.url()).origin;
    const denied = await p.request.post(`${origin}/api/reports/tally-sync`, { data: { type: "parties", from: "2026-01-01", to: today } });
    const deniedBody = await denied.json().catch(() => ({}));
    if (denied.status() !== 403 || deniedBody.error !== "Your role (STAFF) cannot send data directly to Tally") throw new Error(`Unexpected STAFF Tally denial: ${denied.status()} ${JSON.stringify(deniedBody)}`);
    return { rebuild: rebuildResponses.map((response) => ({ path: new URL(response.url()).pathname, status: response.status() })), pushes, staffPushButtons: visiblePushButtons, staffDirectPush: { status: denied.status(), error: deniedBody.error } };
  } },
  { id: "numbering-actions", module: "Settings", title: "Advance a number series and reject rewind", run: async (p) => {
    await setRole(p, "ADMIN");
    await go(p, "/settings/numbering");
    const origin = new URL(p.url()).origin;
    const sequences = await (await p.request.get(`${origin}/api/numbering`)).json();
    const sequence = sequences.find((row) => row.key.startsWith("SE-"));
    if (!sequence) throw new Error("Stock-entry number series is missing");
    const next = Number(sequence.current) + 5;
    const row = p.locator("main tbody tr").filter({ hasText: sequence.key });
    const input = row.locator("input[type=number]");
    await input.fill(String(next));
    const [saved] = await Promise.all([
      p.waitForResponse((response) => new URL(response.url()).pathname === `/api/numbering/${encodeURIComponent(sequence.key)}` && response.request().method() === "PUT"),
      row.getByRole("button", { name: "Save", exact: true }).click(),
    ]);
    if (!saved.ok()) throw new Error(`Number series save failed: HTTP ${saved.status()}`);
    await expect(p.locator("main")).toContainText(`${sequence.key} next number set to ${next}`);
    let current = await (await p.request.get(`${origin}/api/numbering`)).json();
    if (Number(current.find((entry) => entry.key === sequence.key).current) !== next) throw new Error("Advanced number series did not persist");
    await input.fill(String(next - 1));
    const uiResponsePromise = p.waitForResponse((response) => new URL(response.url()).pathname === `/api/numbering/${encodeURIComponent(sequence.key)}` && response.request().method() === "PUT", { timeout: 1500 }).catch(() => null);
    await row.getByRole("button", { name: "Save", exact: true }).click();
    const uiResponse = await uiResponsePromise;
    if (uiResponse) throw new Error("Rewind reached the server from the UI despite the minimum");
    const rewind = await p.request.put(`${origin}/api/numbering/${encodeURIComponent(sequence.key)}`, { data: { current: next - 1 } });
    const rewindBody = await rewind.json().catch(() => ({}));
    const expectedError = `Next number cannot rewind below the current position (${next})`;
    if (rewind.status() !== 422 || rewindBody.error !== expectedError) throw new Error(`Unexpected numbering rewind: ${rewind.status()} ${JSON.stringify(rewindBody)}`);
    current = await (await p.request.get(`${origin}/api/numbering`)).json();
    if (Number(current.find((entry) => entry.key === sequence.key).current) !== next) throw new Error("Rejected rewind changed the number series");
    return { series: sequence.key, before: Number(sequence.current), after: next, saveStatus: saved.status(), uiRewindRequestSent: false, serverRewind: { status: rewind.status(), error: rewindBody.error }, finalCurrent: next };
  } },
  { id: "hsn-actions", module: "HSN Approvals", title: "Urgency, Send, Approve, Close and non-approver denial", run: async (p) => {
    await setRole(p, "ADMIN");
    await go(p, "/hsn-approvals");
    const origin = new URL(p.url()).origin;
    const getTasks = async () => (await p.request.get(`${origin}/api/hsn-approvals`)).json();
    const getItems = async () => (await p.request.get(`${origin}/api/items`)).json();
    const tasks = await getTasks();
    const first = tasks.find((task) => task.status === "PENDING" && task.urgency === "OPTIONAL" && !task.hsn);
    const closeTask = tasks.find((task) => task.id !== first?.id && task.status === "PENDING" && task.urgency === "URGENT" && !task.hsn);
    const staffTask = tasks.find((task) => ![first?.id, closeTask?.id].includes(task.id) && task.status === "PENDING" && !task.hsn);
    const grantTask = tasks.find((task) => ![first?.id, closeTask?.id, staffTask?.id].includes(task.id) && task.status === "SUBMITTED" && task.hsn);
    if (!first || !closeTask || !staffTask || !grantTask) throw new Error("Four distinct seeded HSN tasks are required");
    ctx.ids.hsnStaffTask = staffTask.id;
    ctx.ids.hsnGrantTask = grantTask.id;
    const rowFor = (task) => p.locator("main tbody tr").filter({ has: p.locator(`a[href='/items/${task.itemId}']`) }).first();
    const call = async (task, action, button) => {
      const [response] = await Promise.all([
        p.waitForResponse((resource) => new URL(resource.url()).pathname === `/api/hsn-approvals/${task.id}/${action}` && resource.request().method() === "POST"),
        button.click(),
      ]);
      const body = await response.json().catch(() => ({}));
      if (!response.ok()) throw new Error(`HSN ${action} failed for ${task.id}: ${response.status()} ${body.error || ""}`);
      await go(p, "/hsn-approvals");
      return { status: response.status(), body };
    };
    const urgency = [];
    await call(first, "urgency", rowFor(first).locator("td").nth(1).getByRole("button"));
    urgency.push((await getTasks()).find((task) => task.id === first.id).urgency);
    await call(first, "urgency", rowFor(first).locator("td").nth(1).getByRole("button"));
    urgency.push((await getTasks()).find((task) => task.id === first.id).urgency);
    if (urgency.join(",") !== "URGENT,OPTIONAL") throw new Error(`Urgency toggle did not round-trip: ${urgency}`);
    await rowFor(first).locator("select").selectOption("721420");
    await call(first, "submit", rowFor(first).getByRole("button", { name: "Send", exact: true }));
    const submitted = (await getTasks()).find((task) => task.id === first.id);
    if (submitted.status !== "SUBMITTED" || submitted.hsn !== "721420") throw new Error("HSN Send did not persist the proposal");
    await call(first, "approve", rowFor(first).getByRole("button", { name: "Approve", exact: true }));
    const approved = (await getTasks()).find((task) => task.id === first.id);
    const approvedItem = (await getItems()).find((item) => item.id === first.itemId);
    if (approved.status !== "APPROVED" || approvedItem.hsnCode !== "721420") throw new Error("HSN Approve did not update task and item");
    await call(closeTask, "close", rowFor(closeTask).getByRole("button", { name: "Close", exact: true }));
    const closed = (await getTasks()).find((task) => task.id === closeTask.id);
    const closedItem = (await getItems()).find((item) => item.id === closeTask.itemId);
    if (closed.status !== "CLOSED" || closedItem.hsnCode) throw new Error("HSN Close changed status incorrectly or wrote an unapproved code");
    await setRole(p, "STAFF");
    await go(p, "/hsn-approvals");
    const staffRow = rowFor(staffTask);
    if (await staffRow.getByRole("button", { name: "Approve", exact: true }).count() || await staffRow.getByRole("button", { name: "Close", exact: true }).count()) throw new Error("Non-approver STAFF sees HSN decision buttons");
    await staffRow.locator("select").selectOption("732690");
    await call(staffTask, "submit", staffRow.getByRole("button", { name: "Send", exact: true }));
    const approveDenied = await p.request.post(`${origin}/api/hsn-approvals/${staffTask.id}/approve`, { data: {} });
    const approveBody = await approveDenied.json().catch(() => ({}));
    const closeDenied = await p.request.post(`${origin}/api/hsn-approvals/${staffTask.id}/close`, { data: {} });
    const closeBody = await closeDenied.json().catch(() => ({}));
    if (approveDenied.status() !== 403 || approveBody.error !== "Only the Admin or a user granted HSN approval access can approve HSN codes") throw new Error(`Unexpected HSN approve denial: ${approveDenied.status()} ${JSON.stringify(approveBody)}`);
    if (closeDenied.status() !== 403 || closeBody.error !== "Only the Admin or a user granted HSN approval access can close HSN tasks") throw new Error(`Unexpected HSN close denial: ${closeDenied.status()} ${JSON.stringify(closeBody)}`);
    const staffAfter = (await getTasks()).find((task) => task.id === staffTask.id);
    const staffItem = (await getItems()).find((item) => item.id === staffTask.itemId);
    if (staffAfter.status !== "SUBMITTED" || staffItem.hsnCode) throw new Error("Denied HSN decisions changed task or item data");
    return { urgency, submitted: { id: first.id, status: submitted.status, hsn: submitted.hsn }, approved: { id: first.id, status: approved.status, itemHsn: approvedItem.hsnCode }, closed: { id: closeTask.id, status: closed.status, itemHsn: closedItem.hsnCode }, staff: { id: staffTask.id, status: staffAfter.status, itemHsn: staffItem.hsnCode, approveDenied: { status: approveDenied.status(), error: approveBody.error }, closeDenied: { status: closeDenied.status(), error: closeBody.error } }, grantTaskId: grantTask.id };
  } },
  { id: "user-grant-revoke", module: "Users and Permissions", title: "Grant and revoke HSN approval with login proof", run: async (p) => {
    await setRole(p, "ADMIN");
    await go(p, "/users");
    const origin = new URL(p.url()).origin;
    const email = `swati.${U.toLowerCase()}@shreeforge.example.com`;
    const password = generatedTrainingUserPassword();
    const getUsers = async () => (await p.request.get(`${origin}/api/users`)).json();
    const target = (await getUsers()).find((user) => user.email === email);
    if (!target) throw new Error("Created training user is missing");
    ctx.ids.hsnUser = target.id;
    const rowFor = () => p.locator("main tbody tr").filter({ hasText: email }).filter({ has: p.locator("button") }).first();
    const toggle = async (name) => {
      const [response] = await Promise.all([
        p.waitForResponse((resource) => new URL(resource.url()).pathname === `/api/users/${target.id}` && resource.request().method() === "PUT"),
        rowFor().getByRole("button", { name, exact: true }).click(),
      ]);
      const body = await response.json().catch(() => ({}));
      if (!response.ok()) throw new Error(`User ${name} failed: ${response.status()} ${body.error || ""}`);
      await go(p, "/users");
      return response.status();
    };
    if (target.canApproveHsn) throw new Error("Training user unexpectedly starts with HSN approval");
    const grantStatus = await toggle("Grant access");
    const granted = (await getUsers()).find((user) => user.id === target.id);
    if (!granted.canApproveHsn || !(await rowFor().getByRole("button", { name: "Revoke", exact: true }).count())) throw new Error("HSN grant did not persist and render");
    await p.context().clearCookies();
    await login(p, email, password);
    await go(p, "/hsn-approvals");
    const tasks = await (await p.request.get(`${origin}/api/hsn-approvals`)).json();
    const grantTask = tasks.find((task) => task.id === ctx.ids.hsnGrantTask);
    if (!grantTask || grantTask.status !== "SUBMITTED") throw new Error("Granted-approval HSN task is not awaiting decision");
    const grantRow = p.locator("main tbody tr").filter({ has: p.locator(`a[href='/items/${grantTask.itemId}']`) }).first();
    const approveButton = grantRow.getByRole("button", { name: "Approve", exact: true });
    await expect(approveButton).toBeVisible();
    const [approved] = await Promise.all([
      p.waitForResponse((resource) => new URL(resource.url()).pathname === `/api/hsn-approvals/${grantTask.id}/approve` && resource.request().method() === "POST"),
      approveButton.click(),
    ]);
    if (!approved.ok()) throw new Error(`Granted user could not approve: HTTP ${approved.status()}`);
    await go(p, "/hsn-approvals");
    const approvedTask = (await (await p.request.get(`${origin}/api/hsn-approvals`)).json()).find((task) => task.id === grantTask.id);
    if (approvedTask.status !== "APPROVED") throw new Error("Granted user's approval did not persist");
    await setRole(p, "ADMIN");
    await go(p, "/users");
    const revokeStatus = await toggle("Revoke");
    const revoked = (await getUsers()).find((user) => user.id === target.id);
    if (revoked.canApproveHsn || !(await rowFor().getByRole("button", { name: "Grant access", exact: true }).count())) throw new Error("HSN revoke did not persist and render");
    await p.context().clearCookies();
    await login(p, email, password);
    await go(p, "/hsn-approvals");
    const denied = await p.request.post(`${origin}/api/hsn-approvals/${ctx.ids.hsnStaffTask}/close`, { data: {} });
    const deniedBody = await denied.json().catch(() => ({}));
    if (denied.status() !== 403 || deniedBody.error !== "Only the Admin or a user granted HSN approval access can close HSN tasks") throw new Error(`Revoked user was not denied: ${denied.status()} ${JSON.stringify(deniedBody)}`);
    const finalTask = (await (await p.request.get(`${origin}/api/hsn-approvals`)).json()).find((task) => task.id === ctx.ids.hsnStaffTask);
    if (finalTask.status !== "SUBMITTED") throw new Error("Revoked user's denied close changed the task");
    return { userId: target.id, grantStatus, grantedCanApprove: granted.canApproveHsn, grantedApproveStatus: approved.status(), grantedTaskStatus: approvedTask.status, revokeStatus, revokedCanApprove: revoked.canApproveHsn, revokedClose: { status: denied.status(), error: deniedBody.error }, finalTaskStatus: finalTask.status };
  } },
  { id: "notification-actions-offline", module: "Notifications", title: "Mark one/all read and offline server-confirmation boundary", run: async (p) => {
    await setRole(p, "ADMIN");
    await go(p, "/notifications");
    const origin = new URL(p.url()).origin;
    const getRows = async () => (await p.request.get(`${origin}/api/notifications`)).json();
    const initial = await getRows();
    const renderedTitles = await p.locator("main a").allTextContents();
    const unread = initial.filter((row) => !row.isRead && renderedTitles.includes(row.title));
    if (unread.length < 3) throw new Error("At least three rendered unread admin notifications are required");
    const itemFor = (notification) => p.locator("main").getByRole("link", { name: notification.title, exact: true }).locator("xpath=ancestor::div[contains(@class, 'items-start')][1]");
    const onlineOne = unread[0];
    const [oneResponse] = await Promise.all([
      p.waitForResponse((response) => new URL(response.url()).pathname === `/api/notifications/${onlineOne.id}/read` && response.request().method() === "POST"),
      itemFor(onlineOne).getByRole("button", { name: "Mark read", exact: true }).click(),
    ]);
    if (!oneResponse.ok()) throw new Error(`Online Mark read failed: HTTP ${oneResponse.status()}`);
    if ((await getRows()).find((row) => row.id === onlineOne.id).isRead !== true) throw new Error("Online Mark read did not persist");
    const offlineOne = unread[1];
    let offlineOneUiClaimedRead = false;
    await p.context().setOffline(true);
    try {
      await itemFor(offlineOne).getByRole("button", { name: "Mark read", exact: true }).click();
      await p.waitForTimeout(400);
      offlineOneUiClaimedRead = !(await itemFor(offlineOne).getByRole("button", { name: "Mark read", exact: true }).count());
    } finally {
      await p.context().setOffline(false);
    }
    const afterOfflineOne = await getRows();
    const offlineOneServerRead = afterOfflineOne.find((row) => row.id === offlineOne.id).isRead;
    if (offlineOneServerRead) throw new Error("Offline Mark read unexpectedly reached the server");
    await go(p, "/notifications");
    await expect(itemFor(offlineOne).getByRole("button", { name: "Mark read", exact: true })).toBeVisible();
    const beforeOfflineAll = await getRows();
    let offlineAllUiRemainedUnread = false;
    await p.context().setOffline(true);
    try {
      await p.getByRole("button", { name: "Mark all read", exact: true }).click();
      await p.waitForTimeout(400);
      offlineAllUiRemainedUnread = Boolean(await itemFor(offlineOne).getByRole("button", { name: "Mark read", exact: true }).count());
    } finally {
      await p.context().setOffline(false);
    }
    const afterOfflineAll = await getRows();
    if (JSON.stringify(afterOfflineAll.map((row) => [row.id, row.isRead])) !== JSON.stringify(beforeOfflineAll.map((row) => [row.id, row.isRead]))) throw new Error("Offline Mark all changed server state");
    await go(p, "/notifications");
    const [allResponse] = await Promise.all([
      p.waitForResponse((response) => new URL(response.url()).pathname === "/api/notifications/read-all" && response.request().method() === "POST"),
      p.getByRole("button", { name: "Mark all read", exact: true }).click(),
    ]);
    if (!allResponse.ok()) throw new Error(`Online Mark all read failed: HTTP ${allResponse.status()}`);
    const finalRows = await getRows();
    if (finalRows.some((row) => !row.isRead)) throw new Error("Online Mark all read left unread server rows");
    await expect(p.getByRole("button", { name: "Mark all read", exact: true })).toBeDisabled();
    const misleadingOfflineOne = offlineOneUiClaimedRead && !offlineOneServerRead;
    const misleadingOfflineAll = !offlineAllUiRemainedUnread;
    return { unreadBefore: unread.length, onlineOne: { id: onlineOne.id, status: oneResponse.status(), serverRead: true }, offlineOne: { id: offlineOne.id, uiClaimedRead: offlineOneUiClaimedRead, serverRead: offlineOneServerRead, reopenedShowsUnread: true }, offlineAll: { serverChanges: 0, uiRemainedUnread: offlineAllUiRemainedUnread }, onlineAll: { status: allResponse.status(), finalUnread: finalRows.filter((row) => !row.isRead).length }, functionality: misleadingOfflineOne || misleadingOfflineAll ? "incomplete-as-wired" : "verified", limitation: misleadingOfflineOne || misleadingOfflineAll ? "An offline notification control visually claims a read that the server did not save; reload restores the truthful server state." : "Offline notification controls did not claim unsaved server changes." };
  } },
  { id: "jobcard-collaboration-actions", module: "Jobcards", title: "Assignment, checklist, notes and completion guards", run: async (p) => {
    await setRole(p, "ADMIN");
    const jobcardId = ctx.ids.linkedJobcard;
    if (!jobcardId) throw new Error("Linked draft jobcard is required for collaboration checks");
    await go(p, `/jobcards/${jobcardId}`);
    const origin = new URL(p.url()).origin;
    const getCard = async () => {
      const response = await p.request.get(`${origin}/api/jobcards`);
      if (!response.ok()) throw new Error(`Jobcard list HTTP ${response.status()}`);
      const cards = await response.json();
      const card = cards.find((row) => row.id === jobcardId);
      if (!card) throw new Error("Linked jobcard is missing from the admin list");
      return card;
    };
    const before = await getCard();
    const assignment = p.getByText("Assignment", { exact: true }).locator("xpath=ancestor::div[contains(@class, 'rounded-xl')][1]");
    const selects = assignment.locator("select");
    if (await selects.count() !== 2) throw new Error("Jobcard assignment panel does not expose two selectors");
    const alternateOperator = before.assignedOperatorId === 9 ? 8 : 9;
    await selects.nth(0).selectOption(String(alternateOperator));
    await selects.nth(1).selectOption(String(before.projectEngineerId || 5));
    const [assignResponse] = await Promise.all([
      p.waitForResponse((response) => new URL(response.url()).pathname === `/api/jobcards/${jobcardId}/assign` && response.request().method() === "POST"),
      assignment.getByRole("button", { name: "Save assignment", exact: true }).click(),
    ]);
    const assignBody = await assignResponse.json().catch(() => ({}));
    if (!assignResponse.ok()) throw new Error(`Assignment save failed: ${assignResponse.status()} ${assignBody.error || ""}`);
    await go(p, `/jobcards/${jobcardId}`);
    const assigned = await getCard();
    if (assigned.assignedOperatorId !== alternateOperator || assigned.projectEngineerId !== (before.projectEngineerId || 5)) throw new Error("Assignment save did not persist");
    const invalidAssign = await p.request.post(`${origin}/api/jobcards/${jobcardId}/assign`, { data: { assignedOperatorId: before.projectEngineerId || 5 } });
    const invalidAssignBody = await invalidAssign.json().catch(() => ({}));
    if (invalidAssign.status() !== 422 || invalidAssignBody.error !== "Choose an active Operator or Staff member") throw new Error(`Unexpected invalid assignment result: ${invalidAssign.status()} ${JSON.stringify(invalidAssignBody)}`);
    if ((await getCard()).assignedOperatorId !== alternateOperator) throw new Error("Rejected assignment changed the operator");

    const checklist = p.getByText("Shop-floor checklist", { exact: true }).locator("xpath=ancestor::div[contains(@class, 'rounded-xl')][1]");
    const firstCheck = checklist.locator("input[type=checkbox]").first();
    const wasChecked = await firstCheck.isChecked();
    const [progressResponse] = await Promise.all([
      p.waitForResponse((response) => new URL(response.url()).pathname === `/api/jobcards/${jobcardId}/progress` && response.request().method() === "POST"),
      firstCheck.click(),
    ]);
    const progressBody = await progressResponse.json().catch(() => ({}));
    if (!progressResponse.ok()) throw new Error(`Checklist save failed: ${progressResponse.status()} ${progressBody.error || ""}`);
    await go(p, `/jobcards/${jobcardId}`);
    const progressed = await getCard();
    const checklistAfter = JSON.parse(progressed.checklist || "[]");
    if (checklistAfter[0]?.done === wasChecked) throw new Error("Checklist toggle did not persist");
    const statusSelect = p.getByText("Shop-floor checklist", { exact: true }).locator("xpath=ancestor::div[contains(@class, 'rounded-xl')][1]").locator("select").first();
    const [completedGuard] = await Promise.all([
      p.waitForResponse((response) => new URL(response.url()).pathname === `/api/jobcards/${jobcardId}/progress` && response.request().method() === "POST"),
      statusSelect.selectOption("COMPLETED"),
    ]);
    const completedGuardBody = await completedGuard.json().catch(() => ({}));
    if (completedGuard.status() !== 400 || completedGuardBody.error !== "Use the Complete Jobcard action so quantity, operation and assignment gates run") throw new Error(`Unexpected checklist completion guard: ${completedGuard.status()} ${JSON.stringify(completedGuardBody)}`);
    await go(p, `/jobcards/${jobcardId}`);
    if ((await getCard()).workStatus === "COMPLETED") throw new Error("Rejected checklist status changed workStatus");

    const noteText = `Collaboration work update ${U}`;
    const notes = p.getByText("Activity & notes", { exact: true }).locator("xpath=ancestor::div[contains(@class, 'rounded-xl')][1]");
    const noteInput = notes.getByPlaceholder("Add a note or work update…");
    await noteInput.fill(noteText);
    await notes.locator("select").selectOption("WORK_UPDATE");
    const [noteResponse] = await Promise.all([
      p.waitForResponse((response) => new URL(response.url()).pathname === `/api/jobcards/${jobcardId}/notes` && response.request().method() === "POST"),
      notes.getByRole("button", { name: "Post", exact: true }).click(),
    ]);
    const noteBody = await noteResponse.json().catch(() => ({}));
    if (noteResponse.status() !== 201 || !noteBody.id) throw new Error(`Note save failed: ${noteResponse.status()} ${noteBody.error || ""}`);
    await go(p, `/jobcards/${jobcardId}`);
    await expect(p.locator("main")).toContainText(noteText);
    await expect(p.locator("main")).toContainText("work update");
    const emptyNote = await p.request.post(`${origin}/api/jobcards/${jobcardId}/notes`, { data: { kind: "COMMENT", body: "   " } });
    const emptyNoteBody = await emptyNote.json().catch(() => ({}));
    if (emptyNote.status() !== 400 || emptyNoteBody.error !== "Note body is required") throw new Error(`Unexpected empty-note result: ${emptyNote.status()} ${JSON.stringify(emptyNoteBody)}`);

    const [completeResponse] = await Promise.all([
      p.waitForResponse((response) => new URL(response.url()).pathname === `/api/jobcards/${jobcardId}/complete` && response.request().method() === "POST"),
      p.getByRole("button", { name: "Complete project", exact: true }).click(),
    ]);
    const completeBody = await completeResponse.json().catch(() => ({}));
    const expectedCompleteError = `Good quantity pending: ${Number(before.qtyOrdered) - Number(before.qtyProduced)}. Complete actual production before closing this jobcard; party mapping cannot close it.`;
    if (completeResponse.status() !== 409 || completeBody.error !== expectedCompleteError) throw new Error(`Unexpected completion gate: ${completeResponse.status()} ${JSON.stringify(completeBody)}`);
    await expect(p.locator("main")).toContainText(expectedCompleteError);
    await go(p, `/jobcards/${jobcardId}`);
    if ((await getCard()).status !== before.status) throw new Error("Rejected Complete Project changed jobcard status");

    await setRole(p, "STAFF");
    await go(p, `/jobcards/${jobcardId}`);
    if (await p.getByRole("button", { name: "Save assignment", exact: true }).count()) throw new Error("STAFF can see the jobcard assignment editor");
    const staffAssign = await p.request.post(`${origin}/api/jobcards/${jobcardId}/assign`, { data: { assignedOperatorId: 8 } });
    const staffAssignBody = await staffAssign.json().catch(() => ({}));
    if (staffAssign.status() !== 403 || staffAssignBody.error !== "Your role (STAFF) cannot assign jobcards") throw new Error(`Unexpected STAFF assignment denial: ${staffAssign.status()} ${JSON.stringify(staffAssignBody)}`);
    return { jobcardId, assignment: { before: before.assignedOperatorId, after: assigned.assignedOperatorId, status: assignResponse.status(), invalidStatus: invalidAssign.status(), invalidError: invalidAssignBody.error, staffStatus: staffAssign.status(), staffError: staffAssignBody.error }, checklist: { toggledFrom: wasChecked, toggledTo: checklistAfter[0]?.done, saveStatus: progressResponse.status(), completedGuard: { status: completedGuard.status(), error: completedGuardBody.error } }, note: { id: noteBody.id, status: noteResponse.status(), persistedAfterReopen: true, emptyStatus: emptyNote.status(), emptyError: emptyNoteBody.error }, completeGuard: { status: completeResponse.status(), error: completeBody.error, statusUnchanged: true } };
  } },
  { id: "attachment-actions", module: "Attachments", title: "Upload, view, download, delete and role guards", run: async (p) => {
    await setRole(p, "ADMIN");
    const jobcardId = ctx.ids.linkedJobcard;
    await go(p, `/jobcards/${jobcardId}`);
    const origin = new URL(p.url()).origin;
    const filename = `collaboration-${U}-assembly.pdf`;
    const fileInput = p.locator("main input[type=file]").first();
    const [uploadResponse] = await Promise.all([
      p.waitForResponse((response) => new URL(response.url()).pathname === `/api/attachments/JOBCARD/${jobcardId}` && response.request().method() === "POST"),
      fileInput.setInputFiles({ name: filename, mimeType: "application/pdf", buffer: fs.readFileSync(drawingFixture) }),
    ]);
    const uploaded = await uploadResponse.json().catch(() => ([]));
    if (uploadResponse.status() !== 201 || !Array.isArray(uploaded) || !uploaded[0]?.id) throw new Error(`Attachment upload failed: ${uploadResponse.status()} ${JSON.stringify(uploaded)}`);
    const attachmentId = uploaded[0].id;
    ctx.ids.collaborationAttachment = attachmentId;
    await go(p, `/jobcards/${jobcardId}`);
    const card = p.getByText(filename, { exact: true }).locator("xpath=ancestor::div[contains(@class, 'rounded-lg') and contains(@class, 'border')][1]");
    await expect(card).toBeVisible();
    const [viewResponse] = await Promise.all([
      p.waitForResponse((response) => new URL(response.url()).pathname === `/api/attachments/file/${attachmentId}` && response.request().method() === "GET"),
      card.getByRole("button", { name: "View", exact: true }).click(),
    ]);
    if (!viewResponse.ok()) throw new Error(`Attachment view failed: HTTP ${viewResponse.status()}`);
    const dialog = p.locator("div.fixed").filter({ has: p.locator(`iframe[title='${filename}']`) }).last();
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "✕", exact: true }).click();
    const downloaded = await downloadClick(p, card.getByRole("link", { name: "Download", exact: true }));
    if (downloaded.filename !== filename || downloaded.buffer.length < 1000 || downloaded.buffer.subarray(0, 4).toString() !== "%PDF") throw new Error("Attachment download did not return the original PDF");
    const inline = await p.request.get(`${origin}/api/attachments/file/${attachmentId}`);
    if (!inline.ok() || inline.headers()["content-disposition"]?.startsWith("attachment") || inline.headers()["cache-control"] !== "private, no-store, max-age=0") throw new Error("Inline attachment response headers are incorrect");
    const [deleteResponse] = await Promise.all([
      p.waitForResponse((response) => new URL(response.url()).pathname === `/api/attachments/file/${attachmentId}` && response.request().method() === "DELETE"),
      card.getByRole("button", { name: "Delete", exact: true }).click(),
    ]);
    const deleteBody = await deleteResponse.json().catch(() => ({}));
    if (!deleteResponse.ok()) throw new Error(`Attachment delete failed: ${deleteResponse.status()} ${deleteBody.error || ""}`);
    await go(p, `/jobcards/${jobcardId}`);
    if (await p.getByText(filename, { exact: true }).count()) throw new Error("Deleted attachment remains visible");
    const missing = await p.request.get(`${origin}/api/attachments/file/${attachmentId}`);
    if (missing.status() !== 404) throw new Error(`Deleted attachment download returned ${missing.status()}`);

    await setRole(p, "STAFF");
    await go(p, `/jobcards/${jobcardId}`);
    if (await p.locator("main input[type=file]").count()) throw new Error("STAFF can see jobcard attachment upload controls");
    const deniedUpload = await p.request.post(`${origin}/api/attachments/JOBCARD/${jobcardId}`, { multipart: { category: "GENERAL", files: { name: `denied-${U}.pdf`, mimeType: "application/pdf", buffer: fs.readFileSync(drawingFixture) } } });
    const deniedBody = await deniedUpload.json().catch(() => ({}));
    if (deniedUpload.status() !== 403 || deniedBody.error !== "Only Admin, Manager or the Project Engineer can modify project drawings") throw new Error(`Unexpected STAFF upload denial: ${deniedUpload.status()} ${JSON.stringify(deniedBody)}`);
    return { jobcardId, attachmentId, uploadStatus: uploadResponse.status(), viewStatus: viewResponse.status(), download: { filename: downloaded.filename, bytes: downloaded.buffer.length, pdfHeader: true }, inlineHeaders: { disposition: inline.headers()["content-disposition"], cacheControl: inline.headers()["cache-control"] }, deleteStatus: deleteResponse.status(), missingAfterDelete: missing.status(), staffUpload: { status: deniedUpload.status(), error: deniedBody.error }, deletedAttachmentAbsent: true };
  } },
  { id: "printbar-window-print", module: "Printing", title: "All four PrintBars invoke window.print and print CSS; native dialog remains manual", run: async (p) => {
    await setRole(p, "ADMIN");
    const documents = [
      { kind: "quotation", id: ctx.ids.qt, base: "/quotations" },
      { kind: "invoice", id: ctx.ids.inv, base: "/invoices" },
      { kind: "jobcard", id: ctx.ids.jobcard, base: "/jobcards" },
      { kind: "quality", id: ctx.ids.qc, base: "/quality" },
    ];
    for (const document of documents) if (!document.id) throw new Error(`A disposable ${document.kind} record is required for PrintBar verification`);
    await p.addInitScript(() => {
      const nativePrint = typeof window.print === "function" ? window.print.bind(window) : null;
      window.__aetherPrintCalls = 0;
      window.__aetherNativePrintCalls = 0;
      window.__aetherPrintError = null;
      window.print = (...args) => {
        window.__aetherPrintCalls += 1;
        if (!nativePrint) { window.__aetherPrintError = "window.print is unavailable"; return undefined; }
        window.__aetherNativePrintCalls += 1;
        try { return nativePrint(...args); } catch (error) { window.__aetherPrintError = String(error); return undefined; }
      };
    });
    const evidence = [];
    for (const document of documents) {
      const printPath = `${document.base}/${document.id}/print`;
      await go(p, printPath);
      const back = p.getByRole("link", { name: "Back to document", exact: true });
      await expect(back).toBeVisible();
      await back.click();
      await p.waitForURL(new RegExp(`${document.base}/${document.id}$`));
      await go(p, printPath);
      const printButton = p.getByRole("button", { name: "Print / Save as PDF", exact: true });
      await expect(printButton).toBeVisible();
      await printButton.click();
      await p.waitForFunction(() => window.__aetherPrintCalls === 1, null, { timeout: 5000 });
      const printCall = await p.evaluate(() => ({ wrapperCalls: window.__aetherPrintCalls, nativeCalls: window.__aetherNativePrintCalls, error: window.__aetherPrintError }));
      if (printCall.wrapperCalls !== 1 || printCall.nativeCalls !== 1 || printCall.error) throw new Error(`${document.kind} PrintBar did not cleanly invoke native window.print: ${JSON.stringify(printCall)}`);
      await p.emulateMedia({ media: "print" });
      await expect(printButton).toBeHidden();
      await expect(back).toBeHidden();
      const file = `/tmp/aether-course-printbar-${document.kind}-${U}.pdf`;
      await p.pdf({ path: file, format: "A4", printBackground: true });
      const pdf = fs.readFileSync(file);
      if (pdf.subarray(0, 4).toString() !== "%PDF" || pdf.length < 10000) throw new Error(`${document.kind} PrintBar print-media PDF was not generated`);
      await p.emulateMedia({ media: "screen" });
      evidence.push({ kind: document.kind, id: document.id, printPath, backToDocument: true, windowPrint: printCall, printBarHiddenInPrintCss: true, pdf: { path: file, bytes: pdf.length, header: "%PDF" } });
    }
    return { invoiceId: ctx.ids.inv, documents: evidence, nativePrintDialogAutomated: false, coverage: "all-four-handlers-and-print-css-verified-native-dialog-manual-required" };
  } },
  { id: "topbar-create-search-shortcuts", module: "Shared Navigation", title: "TopBar quick-create, remote search, Cancel and keyboard shortcuts", run: async (p) => {
    await setRole(p, "ADMIN");
    await go(p, "/home");
    const origin = new URL(p.url()).origin;
    const partyCount = async () => (await (await p.request.get(`${origin}/api/parties`)).json()).length;
    const newButton = p.getByRole("button", { name: "New", exact: true });
    await newButton.click();
    const quickMenu = newButton.locator("xpath=ancestor::div[contains(@class, 'relative')][1]");
    const quickLinks = quickMenu.getByRole("link");
    const quickHrefs = await quickLinks.evaluateAll((links) => links.map((link) => new URL(link.href).pathname));
    const expectedQuick = ["/parties/new", "/quotations/new", "/sales-orders/new", "/invoices/new", "/dispatch/new", "/purchase-orders/new", "/grn/new", "/vendor-bills/new"];
    if (JSON.stringify(quickHrefs) !== JSON.stringify(expectedQuick)) throw new Error(`Unexpected TopBar quick-create links: ${JSON.stringify(quickHrefs)}`);
    const beforeCancelCount = await partyCount();
    await quickMenu.getByRole("link", { name: "New Party", exact: true }).click();
    await p.waitForURL(/\/parties\/new$/);
    await p.getByRole("button", { name: "Cancel", exact: true }).click();
    await p.waitForURL(/\/parties$/);
    if (await partyCount() !== beforeCancelCount) throw new Error("Quick-create Cancel changed party rows");

    await p.getByRole("button", { name: "Keyboard shortcuts", exact: true }).click();
    await expect(p.getByText("Keyboard shortcuts", { exact: true }).last()).toBeVisible();
    await expect(p.locator("body")).toContainText("Open global search & command palette");
    await p.keyboard.press("Escape");
    await expect(p.getByText("Open global search & command palette", { exact: true })).toHaveCount(0);
    await p.evaluate(() => document.activeElement?.blur());
    await p.keyboard.press("g");
    await p.keyboard.press("h");
    await p.waitForURL(/\/home$/);

    await p.keyboard.press("Control+k");
    const search = p.getByPlaceholder("Search parties, items, invoices, jobcards, pages… (Ctrl+K)");
    await expect(search).toBeVisible();
    const invoiceNumber = ctx.numbers.invoice;
    const [searchResponse] = await Promise.all([
      p.waitForResponse((response) => new URL(response.url()).pathname === "/api/search" && new URL(response.url()).searchParams.get("q") === invoiceNumber),
      search.fill(invoiceNumber),
    ]);
    const searchBody = await searchResponse.json().catch(() => ({}));
    if (!searchResponse.ok() || !searchBody.groups?.some((group) => group.label === "Invoice" && group.results.some((row) => row.title === invoiceNumber))) throw new Error(`Global search did not find ${invoiceNumber}`);
    const result = p.getByRole("button", { name: new RegExp(`Invoice: ${invoiceNumber.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`) });
    await expect(result).toBeVisible();
    await result.click();
    await p.waitForURL(new RegExp(`/invoices/${ctx.ids.inv}$`));
    await expect(p.locator("main h1").first()).toContainText(invoiceNumber);
    await p.keyboard.press("Control+k");
    await search.fill("no-such-record-G6AM");
    await p.waitForResponse((response) => new URL(response.url()).pathname === "/api/search" && new URL(response.url()).searchParams.get("q") === "no-such-record-G6AM");
    await expect(p.getByText("No matches for “no-such-record-G6AM”", { exact: true })).toBeVisible();
    await search.press("Escape");
    await expect(search).toHaveCount(0);
    return { quickCreate: { rendered: quickHrefs, definedButNotRendered: ["/items/new", "/stock-entries/new", "/jobcards/new", "/jobwork-transactions/new", "/production/new", "/payments/new", "/expenses/new"], newPartyCancel: { before: beforeCancelCount, after: beforeCancelCount, mutation: false } }, shortcuts: { helpOpenEscape: true, gThenH: true, controlK: true, escapeClosesPalette: true }, remoteSearch: { query: invoiceNumber, status: searchResponse.status(), openedInvoiceId: ctx.ids.inv, noMatch: true } };
  } },
  { id: "topbar-bell-online-offline", module: "Shared Navigation", title: "TopBar notification bell online persistence and offline limitation", run: async (p) => {
    await setRole(p, "MANAGER");
    await go(p, "/home");
    const origin = new URL(p.url()).origin;
    const rows = async () => (await (await p.request.get(`${origin}/api/notifications`)).json());
    const count = async () => (await (await p.request.get(`${origin}/api/notifications/unread-count`)).json()).count;
    const bell = p.getByRole("button", { name: "Notifications", exact: true });
    const menu = () => p.getByRole("button", { name: "Mark all read", exact: true }).locator("xpath=ancestor::div[contains(@class, 'absolute')][1]");
    const beforeRows = await rows();
    const beforeCount = await count();
    if (beforeCount < 1) throw new Error("Manager bell test requires an unread disposable notification");
    const target = beforeRows.find((row) => !row.isRead);
    await bell.click();
    await expect(menu()).toBeVisible();
    await expect(menu().getByText(target.title, { exact: true })).toBeVisible();
    const targetLink = () => menu().getByText(target.title, { exact: true }).locator("xpath=ancestor::a[1]");
    let offlineUiClaimedRead = false;
    await p.context().setOffline(true);
    try {
      await menu().getByRole("button", { name: "Mark all read", exact: true }).click();
      await p.waitForTimeout(500);
      offlineUiClaimedRead = (await targetLink().getAttribute("class") || "").includes("opacity-60");
    } finally { await p.context().setOffline(false); }
    const afterOfflineRows = await rows();
    const offlineServerRead = afterOfflineRows.find((row) => row.id === target.id)?.isRead;
    if (offlineServerRead || JSON.stringify(afterOfflineRows.map((row) => [row.id, row.isRead])) !== JSON.stringify(beforeRows.map((row) => [row.id, row.isRead]))) throw new Error("Offline bell changed server notification state");
    await go(p, "/home");
    await bell.click();
    await expect(menu()).toBeVisible();
    const reopenedClass = await targetLink().getAttribute("class") || "";
    const reopenedShowsUnread = !reopenedClass.includes("opacity-60");
    if (!reopenedShowsUnread) throw new Error("Offline bell did not restore truthful unread rendering");
    const [onlineResponse] = await Promise.all([
      p.waitForResponse((response) => new URL(response.url()).pathname === "/api/notifications/read-all" && response.request().method() === "POST"),
      menu().getByRole("button", { name: "Mark all read", exact: true }).click(),
    ]);
    if (!onlineResponse.ok()) throw new Error(`Online bell Mark all read HTTP ${onlineResponse.status()}`);
    const finalRows = await rows();
    const finalCount = await count();
    if (finalCount !== 0 || finalRows.some((row) => !row.isRead)) throw new Error("Online bell Mark all read did not persist");
    await go(p, "/home");
    await bell.click();
    await expect(menu()).toBeVisible();
    const misleadingOffline = offlineUiClaimedRead && !offlineServerRead;
    return { beforeUnread: beforeCount, offline: { notificationId: target.id, uiClaimedRead: offlineUiClaimedRead, serverRead: offlineServerRead, serverChanges: 0, reopenedShowsUnread }, online: { status: onlineResponse.status(), finalUnread: finalCount, persistedAfterReopen: true }, functionality: misleadingOffline ? "incomplete-as-wired" : "verified", limitation: misleadingOffline ? "The TopBar bell also clears its unread styling offline without server confirmation; reload restores unread state." : "Offline bell did not claim an unsaved read." };
  } },
  { id: "operation-skip", module: "Operation Tasks", title: "Start, Cancel, reason guards and manager Skip for an operation", run: async (p) => {
    await setRole(p, "ADMIN");
    const jobcardId = ctx.ids.linkedJobcard;
    await go(p, `/jobcards/${jobcardId}`);
    const origin = new URL(p.url()).origin;
    const operation = () => operationContainer(p, "Linked inspection");
    await expect(operation()).toContainText(/not.started/i);
    const statusPath = (id) => `/api/jobcards/${jobcardId}/operations/${id}/status`;
    const started = await postJson(p, operation(), "Start", new RegExp(`^/api/jobcards/${jobcardId}/operations/\\d+/status$`));
    const operationId = started.id;
    ctx.ids.skipOperation = operationId;
    await go(p, `/jobcards/${jobcardId}`);
    await expect(operation()).toContainText(/in.progress/i);

    let cancelDialogs = 0;
    let cancelRequests = 0;
    const countStatus = (request) => { if (["POST", "PUT"].includes(request.method()) && new URL(request.url()).pathname === statusPath(operationId)) cancelRequests += 1; };
    p.on("request", countStatus);
    try {
      await withDialogs(p, async (dialog) => { cancelDialogs += 1; await dialog.dismiss(); }, async () => {
        await operation().getByRole("button", { name: "Skip", exact: true }).click();
        await p.waitForTimeout(300);
      });
    } finally { p.off("request", countStatus); }
    if (cancelDialogs !== 1 || cancelRequests !== 0) throw new Error("Operation Skip confirm-Cancel sent a mutation");
    await go(p, `/jobcards/${jobcardId}`);
    await expect(operation()).toContainText(/in.progress/i);

    let blankDialogs = [];
    let blankRequests = 0;
    const countBlank = (request) => { if (request.method() === "POST" && new URL(request.url()).pathname === statusPath(operationId)) blankRequests += 1; };
    p.on("request", countBlank);
    try {
      await withDialogs(p, async (dialog) => {
        blankDialogs.push(dialog.type());
        if (dialog.type() === "confirm") await dialog.accept(); else await dialog.dismiss();
      }, async () => {
        await operation().getByRole("button", { name: "Skip", exact: true }).click();
        await p.waitForTimeout(300);
      });
    } finally { p.off("request", countBlank); }
    if (blankDialogs.join(",") !== "confirm,prompt" || blankRequests !== 0) throw new Error(`Operation blank-reason Cancel was not client-blocked: ${JSON.stringify({ blankDialogs, blankRequests })}`);
    const missingReason = await p.request.post(`${origin}${statusPath(operationId)}`, { data: { status: "SKIPPED", reason: "   " } });
    const missingReasonBody = await missingReason.json().catch(() => ({}));
    if (missingReason.status() !== 422 || missingReasonBody.error !== "A reason is required when skipping an operation") throw new Error(`Unexpected missing-reason guard: ${missingReason.status()} ${JSON.stringify(missingReasonBody)}`);
    await go(p, `/jobcards/${jobcardId}`);
    await expect(operation()).toContainText(/in.progress/i);

    const reason = `Not required for this disposable linked inspection ${U}`;
    const [skipResponse] = await withDialogs(p, async (dialog) => {
      if (dialog.type() === "confirm") await dialog.accept();
      else if (dialog.type() === "prompt") await dialog.accept(reason);
      else throw new Error(`Unexpected dialog ${dialog.type()}`);
    }, async () => Promise.all([
      p.waitForResponse((response) => new URL(response.url()).pathname === statusPath(operationId) && response.request().method() === "POST"),
      operation().getByRole("button", { name: "Skip", exact: true }).click(),
    ]));
    const skipBody = await skipResponse.json().catch(() => ({}));
    if (!skipResponse.ok()) throw new Error(`Operation Skip failed: ${skipResponse.status()} ${skipBody.error || ""}`);
    await go(p, `/jobcards/${jobcardId}`);
    await expect(operation()).toContainText(/skipped/i);
    const cards = await (await p.request.get(`${origin}/api/jobcards`)).json();
    const card = cards.find((row) => row.id === jobcardId);
    if (!card || card.workStatus !== "TESTING") throw new Error(`Skip did not advance the all-operations-closed work status: ${card?.workStatus}`);

    await setRole(p, "STAFF");
    const staffSkip = await p.request.post(`${origin}${statusPath(operationId)}`, { data: { status: "SKIPPED", reason: "Unauthorized skip attempt" } });
    const staffSkipBody = await staffSkip.json().catch(() => ({}));
    if (staffSkip.status() !== 403 || staffSkipBody.error !== "Only Admin or Manager can skip an operation") throw new Error(`Unexpected STAFF Skip guard: ${staffSkip.status()} ${JSON.stringify(staffSkipBody)}`);
    return { jobcardId, operationId, startStatus: 200, confirmCancel: { dialogs: cancelDialogs, requests: cancelRequests, statusUnchanged: true }, blankReason: { dialogs: blankDialogs, requests: blankRequests, serverStatus: missingReason.status(), serverError: missingReasonBody.error, statusUnchanged: true }, skip: { status: skipResponse.status(), reason, renderedAfterReopen: "SKIPPED", jobcardWorkStatus: card.workStatus }, staffSkip: { status: staffSkip.status(), error: staffSkipBody.error } };
  } },
  { id: "invoice-attachment-panel", module: "Attachments", title: "Invoice customer payment-proof panel and read-only guards", run: async (p) => {
    const invoiceId = ctx.ids.inv;
    if (!invoiceId) throw new Error("Fresh disposable invoice is required");
    await setRole(p, "ADMIN");
    const origin = new URL(p.url()).origin;
    const status = async () => {
      const response = await p.request.get(`${origin}/api/invoices`);
      if (!response.ok()) throw new Error(`Invoice list HTTP ${response.status()}`);
      return (await response.json()).find((row) => row.id === invoiceId)?.status;
    };
    const before = await status();
    const evidence = await exerciseSimpleAttachmentPanel(p, { refType: "INVOICE", refId: invoiceId, route: `/invoices/${invoiceId}`, heading: "Customer payment proofs (UPI screenshot / cheque / bank advice)", filename: `invoice-payment-proof-${U}.pdf`, readOnlyRole: "PROJECT_ENGINEER" });
    const after = await status();
    if (!before || before !== after) throw new Error(`Attachment panel changed invoice status: ${before} -> ${after}`);
    return { ...evidence, invoiceStatus: { before, after } };
  } },
  { id: "vendor-bill-attachment-panel", module: "Attachments", title: "Fresh vendor-bill copy panel, Cancel dismissal and confirmed bill cancellation", run: async (p) => {
    await setRole(p, "ADMIN");
    await go(p, "/vendor-bills/new");
    await select(p, "Supplier", ctx.supplier);
    await fill(p, "Due date", plus(30));
    const row = p.locator("main table tbody tr").first();
    await row.locator("input").nth(0).fill(`Fresh attachment-panel bill ${U}`);
    await row.locator("input").nth(1).fill("1");
    await row.locator("input").nth(2).fill("100");
    await fill(p, "Notes", `Fresh disposable vendor bill for attachment and Cancel tests ${U}`);
    const billId = await save(p, /save vendor bill/i);
    if (!billId || billId === ctx.ids.bill) throw new Error("Vendor bill panel test did not create a fresh bill");
    ctx.ids.attachmentBill = billId;
    await rememberNumber(p, "attachmentBill", "Vendor Bill");
    const origin = new URL(p.url()).origin;
    const getBill = async () => {
      const response = await p.request.get(`${origin}/api/vendor-bills`);
      if (!response.ok()) throw new Error(`Vendor bill list HTTP ${response.status()}`);
      const bill = (await response.json()).find((row) => row.id === billId);
      if (!bill) throw new Error("Fresh vendor bill is missing");
      return bill;
    };
    if ((await getBill()).status !== "DRAFT") throw new Error("Fresh vendor bill is not DRAFT");
    const panel = await exerciseSimpleAttachmentPanel(p, { refType: "VENDOR_BILL", refId: billId, route: `/vendor-bills/${billId}`, heading: "Vendor's bill copy (PDF/photo)", filename: `vendor-bill-copy-${U}.pdf`, readOnlyRole: "PROJECT_ENGINEER" });

    await setRole(p, "ADMIN");
    await go(p, `/vendor-bills/${billId}`);
    let cancelDialogs = 0;
    let cancelRequests = 0;
    const countCancel = (request) => { if (request.method() === "POST" && new URL(request.url()).pathname === `/api/vendor-bills/${billId}/cancel`) cancelRequests += 1; };
    p.on("request", countCancel);
    try {
      await withDialogs(p, async (dialog) => { cancelDialogs += 1; await dialog.dismiss(); }, async () => {
        await p.getByRole("button", { name: "Cancel bill", exact: true }).click();
        await p.waitForTimeout(350);
      });
    } finally { p.off("request", countCancel); }
    if (cancelDialogs !== 1 || cancelRequests !== 0 || (await getBill()).status !== "DRAFT") throw new Error("Vendor bill Cancel dismissal changed state or sent a request");
    const journalsBefore = await (await p.request.get(`${origin}/api/journals`)).json();
    const [cancelResponse] = await Promise.all([
      p.waitForResponse((response) => new URL(response.url()).pathname === `/api/vendor-bills/${billId}/cancel` && response.request().method() === "POST"),
      p.getByRole("button", { name: "Cancel bill", exact: true }).click(),
    ]);
    const cancelBody = await cancelResponse.json().catch(() => ({}));
    if (!cancelResponse.ok()) throw new Error(`Fresh vendor bill cancel failed: ${cancelResponse.status()} ${cancelBody.error || ""}`);
    await go(p, `/vendor-bills/${billId}`);
    await expectStatus(p, /^cancelled$/i);
    const cancelled = await getBill();
    const journalsAfter = await (await p.request.get(`${origin}/api/journals`)).json();
    if (cancelled.status !== "CANCELLED" || journalsAfter.length !== journalsBefore.length) throw new Error("Vendor bill cancellation did not preserve draft/ledger invariants");
    return { billId, billNumber: ctx.numbers.attachmentBill, previousPaidBillId: ctx.ids.bill, panel, cancel: { dismiss: { dialogs: cancelDialogs, requests: cancelRequests, status: "DRAFT" }, confirmStatus: cancelResponse.status(), finalStatus: cancelled.status, journalCountBefore: journalsBefore.length, journalCountAfter: journalsAfter.length } };
  } },
  { id: "jobwork-attachment-panel", module: "Attachments", title: "Jobwork vendor calculation/drawing panel and denied-role guards", run: async (p) => {
    const jobworkId = ctx.ids.jw;
    if (!jobworkId) throw new Error("Fresh disposable jobwork challan is required");
    await setRole(p, "ADMIN");
    const origin = new URL(p.url()).origin;
    const status = async () => {
      const response = await p.request.get(`${origin}/api/jobwork`);
      if (!response.ok()) throw new Error(`Jobwork list HTTP ${response.status()}`);
      return (await response.json()).find((row) => row.id === jobworkId)?.status;
    };
    const before = await status();
    const evidence = await exerciseSimpleAttachmentPanel(p, { refType: "JOBWORK", refId: jobworkId, route: `/jobwork/${jobworkId}`, heading: "Vendor calculation sheets & drawings", filename: `jobwork-calculation-${U}.pdf`, readOnlyRole: "STAFF" });
    const after = await status();
    if (!before || before !== after) throw new Error(`Attachment panel changed jobwork status: ${before} -> ${after}`);
    return { ...evidence, jobworkStatus: { before, after } };
  } },

  // Fresh isolated vendor-action chain: each bounded result has an external DB snapshot.
  { id: "vwo-action-audit-create", module: "Vendor Work Orders", title: "Create an isolated four kg vendor-action audit order", run: async (p) => {
    await setRole(p, "ADMIN");
    await go(p, "/vendor-work-orders/new");
    await fill(p, "Date", today);
    await select(p, "Supplier", "Mahavir Metals & Alloys");
    await select(p, "Responsible department", "Machining");
    await fill(p, "Expected return", plus(7));
    await fill(p, "Drawing reference", `DRG-VWO-ACTION-${U}`);
    await fill(p, "Work instructions", `Isolated field-level vendor action audit ${U}`);
    await fill(p, "Notes", `Fresh four kg chain; no jobcard, assignment or PO linkage ${U}`);
    await line(p, 0, ctx.raw, [`Vendor action audit ${U}`, `DRG-VWO-ACTION-${U}`, `PART-ACTION-${U}`, "KG", 4, 240, 18, "Isolated action-audit quantity"]);
    const data = await saveJson(p, "/api/vendor-work-orders", /^create/i);
    ctx.ids.vwoActionAudit = data.id;
    ctx.numbers.vwoActionAudit = data.number;
    const order = await actionAuditVwo(p, data.id);
    if (order.status !== "DRAFT" || order.lines.length !== 1 || Number(order.lines[0].qtyOrdered) !== 4 || Number(order.lines[0].qtySent) !== 0 || order.jobcardId || order.assignmentId || order.poId) throw new Error(`Unexpected isolated VWO initial state: ${JSON.stringify(actionAuditVwoSnapshot(order))}`);
    ctx.ids.vwoActionLine = order.lines[0].id;
    await expect(p.locator("main h1")).toContainText(data.number);
    await expect(p.locator("main")).toContainText(/draft/i);
    return { vwoId: data.id, workOrderLineId: order.lines[0].id, initial: actionAuditVwoSnapshot(order), isolatedFromJobcardAssignmentAndPo: true };
  } },
  { id: "vwo-action-audit-issue", module: "Vendor Work Orders", title: "Guard duplicate/over-issue then issue four kg once", run: async (p) => {
    await setRole(p, "ADMIN");
    const id = ctx.ids.vwoActionAudit;
    await go(p, `/vendor-work-orders/${id}`);
    const before = await actionAuditVwo(p, id);
    const lineId = ctx.ids.vwoActionLine;
    const warehouses = await getTrainingApi(p, "/api/warehouses");
    const warehouse = warehouses.find((row) => row.code === "WH-RM");
    if (!warehouse) throw new Error("WH-RM is required for the isolated vendor issue");
    ctx.ids.vwoActionWarehouse = warehouse.id;
    const issuePath = `/api/vendor-work-orders/${id}/issue`;
    const duplicate = await trainingApiError(p, issuePath, { warehouseId: warehouse.id, lines: [{ workOrderLineId: lineId, qty: 1 }, { workOrderLineId: lineId, qty: 1 }] }, 422, "Combine duplicate work-order lines before issuing");
    const overIssue = await trainingApiError(p, issuePath, { warehouseId: warehouse.id, lines: [{ workOrderLineId: lineId, qty: 5 }] }, 422, `Issue exceeds remaining quantity 4 on line ${lineId}`);
    const afterRejected = await actionAuditVwo(p, id);
    if (afterRejected.status !== "DRAFT" || Number(afterRejected.lines[0].qtySent) !== 0 || afterRejected.jobworkChallans.length || afterRejected.deliveries.length) throw new Error("Rejected issue attempts changed the work order");
    await choose(control(p, "Source warehouse"), "Raw Material Store");
    await fill(p, "Vehicle no.", `MH12AUDIT${U}`);
    await p.getByLabel(`Issue quantity for ${ctx.raw}`, { exact: true }).fill("4");
    await control(p, "Notes").fill(`Isolated vendor issue ${U}`);
    const issued = await postJson(p, p.locator("main"), "Issue selected quantities", issuePath);
    ctx.ids.vwoActionJobwork = issued.jobworkId;
    ctx.ids.vwoActionOutgoingDelivery = issued.deliveryId;
    await go(p, `/vendor-work-orders/${id}`);
    await expect(p.locator("main")).toContainText(/issued/i);
    await expect(p.locator("main")).toContainText(/Issue balance 0; sent 4\/4/);
    const after = await actionAuditVwo(p, id);
    if (after.status !== "ISSUED" || Number(after.lines[0].qtySent) !== 4 || after.lines[0].warehouseId !== warehouse.id || after.jobworkChallans.length !== 1 || after.deliveries.length !== 1) throw new Error(`Issue snapshot mismatch: ${JSON.stringify(actionAuditVwoSnapshot(after))}`);
    const repeat = await trainingApiError(p, issuePath, { warehouseId: warehouse.id, lines: [{ workOrderLineId: lineId, qty: 1 }] }, 422, `Issue exceeds remaining quantity 0 on line ${lineId}`);
    return { vwoId: id, workOrderLineId: lineId, jobworkId: issued.jobworkId, outgoingDeliveryId: issued.deliveryId, before: actionAuditVwoSnapshot(before), afterRejectedAttempts: actionAuditVwoSnapshot(afterRejected), after: actionAuditVwoSnapshot(after), guards: { duplicate, overIssue, repeat } };
  } },
  { id: "vwo-action-audit-delivery", module: "Vendor Portal", title: "Guard early/over-delivery then return four kg and submit", run: async (p) => {
    await setRole(p, "VENDOR");
    const id = ctx.ids.vwoActionAudit;
    const lineId = ctx.ids.vwoActionLine;
    await go(p, "/vendor-portal");
    const card = p.locator("main article").filter({ hasText: ctx.numbers.vwoActionAudit });
    await expect(card).toBeVisible();
    const before = await actionAuditVwo(p, id, true);
    const submitPath = `/api/vendor-work-orders/${id}/submit`;
    const earlySubmit = await trainingApiError(p, submitPath, {}, 409, "Work order is not in your party scope or has no return delivery / is already submitted");
    const overDelivery = await trainingApiError(p, "/api/vendor-portal/deliveries", { workOrderId: id, date: today, lines: [{ workOrderLineId: lineId, qty: 5 }] }, 422, `Delivery exceeds returnable balance 4 on line ${lineId} (sent − used − delivered)`);
    const afterRejected = await actionAuditVwo(p, id, true);
    if (afterRejected.status !== "ISSUED" || afterRejected.deliveries.some((delivery) => delivery.direction === "FROM_VENDOR")) throw new Error("Rejected delivery/submit attempts changed the work order");
    await card.getByLabel(`Delivery quantity for ${ctx.raw}`, { exact: true }).fill("4");
    await card.getByLabel("Vehicle no.", { exact: true }).fill(`MH12AUDITRETURN${U}`);
    await card.getByLabel("Notes", { exact: true }).fill(`Isolated vendor return delivery ${U}`);
    const delivered = await postJson(p, card, "Submit delivery for company GRN/QC", "/api/vendor-portal/deliveries");
    ctx.ids.vwoActionDelivery = delivered.deliveryId;
    ctx.ids.vwoActionGrn = delivered.grnId;
    ctx.numbers.vwoActionGrn = delivered.grnNumber;
    const intermediate = await actionAuditVwo(p, id, true);
    const returnDelivery = intermediate.deliveries.find((delivery) => delivery.id === delivered.deliveryId);
    if (intermediate.status !== "IN_PROGRESS" || !returnDelivery || returnDelivery.direction !== "FROM_VENDOR" || returnDelivery.status !== "SUBMITTED" || Number(returnDelivery.lines[0].qty) !== 4 || returnDelivery.grn?.status !== "PENDING" || Number(intermediate.lines[0].qtyReceived) !== 0 || Number(intermediate.lines[0].qtyRejected) !== 0) throw new Error(`Delivery intermediate snapshot mismatch: ${JSON.stringify(actionAuditVwoSnapshot(intermediate))}`);
    await postJson(p, card, "Submit work order after delivery", submitPath);
    const after = await actionAuditVwo(p, id, true);
    if (after.status !== "SUBMITTED" || !after.submittedAt) throw new Error("Vendor submit did not persist SUBMITTED/submittedAt");
    const repeatSubmit = await trainingApiError(p, submitPath, {}, 409, "Work order is not in your party scope or has no return delivery / is already submitted");
    return { vwoId: id, deliveryId: delivered.deliveryId, grnId: delivered.grnId, grnNumber: delivered.grnNumber, before: actionAuditVwoSnapshot(before), afterRejectedAttempts: actionAuditVwoSnapshot(afterRejected), intermediate: actionAuditVwoSnapshot(intermediate), after: actionAuditVwoSnapshot(after), guards: { earlySubmit, overDelivery, repeatSubmit } };
  } },
  { id: "vwo-action-audit-grn", module: "Vendor Work Orders", title: "Reject invalid GRN input then accept one kg and quarantine three kg", run: async (p) => {
    await setRole(p, "ADMIN");
    const grnId = ctx.ids.vwoActionGrn;
    const vwoId = ctx.ids.vwoActionAudit;
    await go(p, `/grn/${grnId}`);
    const grnRows = await getTrainingApi(p, "/api/grn");
    if (grnRows.find((row) => row.id === grnId)?.status !== "PENDING") throw new Error("Isolated GRN is not PENDING before QC");
    const acceptPath = `/api/grn/${grnId}/accept`;
    const acceptedInput = p.getByLabel(`Accepted quantity for ${ctx.raw}`, { exact: true });
    await acceptedInput.fill("5");
    const [overResponse, overRequest] = await Promise.all([
      p.waitForResponse((response) => new URL(response.url()).pathname === acceptPath && response.request().method() === "POST"),
      p.waitForRequest((request) => new URL(request.url()).pathname === acceptPath && request.method() === "POST"),
      p.getByRole("button", { name: "Post line-wise QC", exact: true }).click(),
    ]);
    const overBody = await overResponse.json().catch(() => ({}));
    const overPayload = overRequest.postDataJSON();
    const grnLineId = Number(Object.keys(overPayload.accepted || {})[0]);
    if (overResponse.status() !== 422 || overBody.error !== "Accepted quantity (5) must be between 0 and received quantity (4)" || !grnLineId) throw new Error(`Unexpected over-quantity GRN guard: ${overResponse.status()} ${JSON.stringify(overBody)}`);
    const overQuantity = { status: overResponse.status(), error: overBody.error, grnLineId };
    const missingReason = await trainingApiError(p, acceptPath, { accepted: { [grnLineId]: 1 }, rejectionReasons: { [grnLineId]: "   " } }, 422, "A rejection reason is required for every rejected vendor GRN line");
    const pendingAfterRejected = await getTrainingApi(p, "/api/grn");
    if (pendingAfterRejected.find((row) => row.id === grnId)?.status !== "PENDING") throw new Error("Rejected GRN attempts did not roll back to PENDING");
    await go(p, `/grn/${grnId}`);
    await p.getByLabel(`Accepted quantity for ${ctx.raw}`, { exact: true }).fill("1");
    const acceptButton = p.getByRole("button", { name: "Post line-wise QC", exact: true });
    await expect(acceptButton).toBeDisabled();
    await expect(p.locator("main")).toContainText("Enter a reason for every rejected vendor line.");
    let disabledRequests = 0;
    const countDisabled = (request) => { if (request.method() === "POST" && new URL(request.url()).pathname === acceptPath) disabledRequests += 1; };
    p.on("request", countDisabled);
    try { await acceptButton.evaluate((button) => button.click()); await p.waitForTimeout(250); } finally { p.off("request", countDisabled); }
    if (disabledRequests !== 0) throw new Error("Disabled missing-reason GRN button sent a request");
    const reason = `Isolated vendor QC rejection ${U}`;
    await p.getByLabel(`Rejection reason for ${ctx.raw}`, { exact: true }).fill(reason);
    const [acceptResponse] = await Promise.all([
      p.waitForResponse((response) => new URL(response.url()).pathname === acceptPath && response.request().method() === "POST"),
      acceptButton.click(),
    ]);
    const acceptBody = await acceptResponse.json().catch(() => ({}));
    if (acceptResponse.status() !== 200) throw new Error(`Valid isolated GRN acceptance failed: ${acceptResponse.status()} ${JSON.stringify(acceptBody)}`);
    await p.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});
    await go(p, `/grn/${grnId}`);
    await expectStatus(p, /^accepted$/i);
    await expect(p.getByRole("button", { name: "Post line-wise QC", exact: true })).toHaveCount(0);
    const rejections = await getTrainingApi(p, "/api/vendor-rejections");
    const rejection = rejections.find((row) => row.grnLineId === grnLineId);
    if (!rejection || Number(rejection.qty) !== 3 || Number(rejection.qtyResolved) !== 0 || rejection.status !== "PENDING" || rejection.reason !== reason) throw new Error(`Vendor rejection snapshot mismatch: ${JSON.stringify(rejection)}`);
    ctx.ids.vwoActionRejection = rejection.id;
    ctx.numbers.vwoActionRejection = rejection.number;
    const order = await actionAuditVwo(p, vwoId);
    const line = order.lines[0];
    const delivery = order.deliveries.find((row) => row.id === ctx.ids.vwoActionDelivery);
    if (Number(line.qtyReceived) !== 1 || Number(line.qtyRejected) !== 3 || delivery?.status !== "RECEIVED" || delivery.grn?.status !== "ACCEPTED" || Number(delivery.lines[0].qtyAccepted) !== 1 || Number(delivery.lines[0].qtyRejected) !== 3) throw new Error(`Accepted related-data snapshot mismatch: ${JSON.stringify(actionAuditVwoSnapshot(order))}`);
    return { grnId, grnLineId, vwoId, acceptStatus: acceptResponse.status(), reason, rejection: { id: rejection.id, number: rejection.number, qty: Number(rejection.qty), qtyResolved: Number(rejection.qtyResolved), status: rejection.status }, related: actionAuditVwoSnapshot(order), guards: { overQuantity, missingReason, disabledMissingReasonRequests: disabledRequests, pendingAfterRejected: true } };
  } },
  { id: "vwo-action-audit-role-scope", module: "Vendor Portal", title: "Verify vendor read-only and project-scope denials without mutation", run: async (p) => {
    const id = ctx.ids.vwoActionAudit;
    const lineId = ctx.ids.vwoActionLine;
    await setRole(p, "VENDOR");
    await go(p, "/vendor-portal");
    const card = p.locator("main article").filter({ hasText: ctx.numbers.vwoActionAudit });
    await expect(card).toBeVisible();
    await expect(card).toContainText(/submitted/i);
    const visible = {
      issue: await card.getByRole("button", { name: "Issue selected quantities", exact: true }).count(),
      delivery: await card.getByRole("button", { name: "Submit delivery for company GRN/QC", exact: true }).count(),
      submit: await card.getByRole("button", { name: "Submit work order after delivery", exact: true }).count(),
      sourceWarehouse: await card.getByText("Source warehouse", { exact: true }).count(),
    };
    if (Object.values(visible).some((count) => count !== 0)) throw new Error(`Submitted vendor order unexpectedly exposes mutation controls: ${JSON.stringify(visible)}`);
    const vendorIssue = await trainingApiError(p, `/api/vendor-work-orders/${id}/issue`, { warehouseId: ctx.ids.vwoActionWarehouse, lines: [{ workOrderLineId: lineId, qty: 1 }] }, 403);
    const vendorGrn = await trainingApiError(p, `/api/grn/${ctx.ids.vwoActionGrn}/accept`, {}, 403);
    const vendorDisposition = await trainingApiError(p, `/api/vendor-rejections/${ctx.ids.vwoActionRejection}/dispose`, { type: "SCRAP", qty: 1, reason: "Denied vendor mutation" }, 403);
    const repeatDelivery = await trainingApiError(p, "/api/vendor-portal/deliveries", { workOrderId: id, lines: [{ workOrderLineId: lineId, qty: 1 }] }, 409, "Cannot submit delivery for a SUBMITTED work order");
    await setRole(p, "PROJECT_ENGINEER");
    const scopedRows = await getTrainingApi(p, "/api/vendor-work-orders");
    const outsideProjectScope = scopedRows.some((row) => row.id === id);
    if (outsideProjectScope) throw new Error("Unlinked isolated VWO leaked into the PROJECT_ENGINEER scoped list");
    const projectIssue = await trainingApiError(p, `/api/vendor-work-orders/${id}/issue`, { warehouseId: ctx.ids.vwoActionWarehouse, lines: [{ workOrderLineId: lineId, qty: 1 }] }, 403, "This work order is outside your department/project scope");
    return { vwoId: id, visibleVendorControls: visible, vendorIssue, vendorGrn, vendorDisposition, repeatDelivery, projectEngineer: { listedOutsideScope: outsideProjectScope, issue: projectIssue }, expectedBusinessMutation: false };
  } },
];

// Kept after the original 141 entries so existing result IDs and the active
// recording manifest remain stable. These add-ons run only when explicitly selected.
steps.push(...createCapstoneAddons({
  ctx, U, today, plus, expect, act, control, fill, go, line, save, select,
  saveJson, postJson, getTrainingApi, setRole, rememberNumber,
  fillProductionCompletion, downloadClick,
}));
