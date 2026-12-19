// Additional real-UI capstone evidence. The factory is appended to course-flow only
// after the original 141 steps, so existing bounded manifests retain their identities.
// Mutations use visible controls; read-only requests verify resulting related data.
export function createCapstoneAddons(d) {
  const {
    ctx, U, today, plus, expect, act, control, fill, go, line, save, select,
    saveJson, postJson, getTrainingApi, setRole, rememberNumber,
    fillProductionCompletion, downloadClick,
  } = d;
  const project = `PRJ-CAP-${U}`;
  const description = `Capstone closed project ${U}`;
  const qcReason = `Capstone manual rework reason ${U}`;

  const rows = (p, path) => getTrainingApi(p, path).then((data) => {
    if (!Array.isArray(data)) throw new Error(`Expected a list from ${path}`);
    return data;
  });
  const productionRow = (all, id) => {
    const row = all.find((item) => item.id === id);
    if (!row) throw new Error(`Production batch ${id} is missing from the readable result`);
    return row;
  };
  const quantitySnapshot = (row) => ({
    id: row.id,
    number: row.number,
    status: row.status,
    qtyPlanned: Number(row.qtyPlanned),
    qtyProduced: Number(row.qtyProduced),
    qtyRejected: Number(row.qtyRejected),
    reworkOfId: row.reworkOfId ?? row.reworkOf?.id ?? null,
  });

  async function createBatch(p, key, qty, jobcardId = null) {
    if (ctx.ids[key]) {
      await go(p, `/production/${ctx.ids[key]}`);
      return ctx.ids[key];
    }
    await go(p, "/production/new");
    await select(p, "Producing item", ctx.fg);
    await select(p, "BOM", `BOM-${ctx.fg}`);
    if (jobcardId) await control(p, "Jobcard").selectOption(String(jobcardId));
    await fill(p, "Qty planned", qty);
    await fill(p, "Machine", `CAP-${key}-${U}`.slice(0, 80));
    await select(p, "Produce into warehouse", "Finished Goods Store");
    const data = await saveJson(p, "/api/production", /^create/i);
    if (!data.id) throw new Error(`Creation of ${key} returned no id`);
    ctx.ids[key] = data.id;
    await rememberNumber(p, key, "Production Batch");
    return data.id;
  }

  return [
    {
      id: "capstone-fresh-project",
      module: "Capstone Add-ons",
      title: "Create and start a fresh project without open operations or assignments",
      run: async (p) => {
        await setRole(p, "ADMIN");
        if (ctx.ids.capstoneJobcard) {
          await go(p, `/jobcards/${ctx.ids.capstoneJobcard}`);
          if (await p.getByRole("button", { name: "Start jobcard", exact: true }).count()) await act(p, "Start jobcard");
          return { resumed: true, jobcardId: ctx.ids.capstoneJobcard, project };
        }
        await go(p, "/jobcards/new");
        await select(p, "Original Inward Party (preserved)", ctx.customer);
        await select(p, "Material / Item (optional)", ctx.fg);
        await fill(p, "Job description", description);
        await fill(p, "Qty ordered", 1);
        await select(p, "Priority", "High");
        await fill(p, "Project number", project);
        await fill(p, "Drawing number", `DRG-CAP-${U}`);
        await fill(p, "Start date", today);
        await fill(p, "Target end date", plus(7));
        // Sunil is a STAFF user. This makes the same project visible in Staff My Work.
        await select(p, "Assigned operator", "Sunil Pawar");
        await select(p, "Project engineer", "Rahul Deshmukh");
        await fill(p, "Remarks", "Fresh closure capstone: deliberately no operation, drawing assignment or vendor order");
        // Do not add a line: this fresh closure must have no open operation/task.
        const data = await saveJson(p, "/api/jobcards", /^create/i);
        ctx.ids.capstoneJobcard = data.id;
        await rememberNumber(p, "capstoneJobcard", "Jobcard");
        await act(p, "Start jobcard");
        await expect(p.locator("main")).toContainText(project);
        await expect(p.locator("main")).toContainText("In Progress");
        return { jobcardId: data.id, number: ctx.numbers.capstoneJobcard, project, operationLinesAdded: 0, drawingAssignmentsAdded: 0, vendorOrdersAdded: 0, assignedStaffView: "Sunil Pawar" };
      },
    },
    {
      id: "capstone-production",
      module: "Capstone Add-ons",
      title: "Produce the full fresh-project quantity through actual consumption",
      run: async (p) => {
        await setRole(p, "ADMIN");
        if (!ctx.ids.capstoneJobcard) throw new Error("Fresh capstone jobcard is required");
        const id = await createBatch(p, "capstoneBatch", 1, ctx.ids.capstoneJobcard);
        const completed = await rows(p, "/api/production").then((all) => productionRow(all, id).status === "COMPLETED");
        if (!completed) {
          await go(p, `/production/${id}`);
          await fillProductionCompletion(p, 1, 0);
        }
        await expect(p.locator("main")).toContainText(/completed/i);
        await go(p, `/jobcards/${ctx.ids.capstoneJobcard}`);
        await expect(p.locator("main")).toContainText("Good qty produced");
        const card = (await rows(p, "/api/jobcards")).find((row) => row.id === ctx.ids.capstoneJobcard);
        if (!card || Number(card.qtyProduced) !== 1 || Number(card.qtyOrdered) !== 1) throw new Error("Fresh jobcard did not receive exactly one good unit");
        return { batchId: id, number: ctx.numbers.capstoneBatch, good: 1, rejected: 0, jobcardGood: Number(card.qtyProduced), jobcardOrdered: Number(card.qtyOrdered) };
      },
    },
    {
      id: "capstone-packing",
      module: "Capstone Add-ons",
      title: "Packing Done is a jobcard checklist item, not an automatic dispatch",
      run: async (p) => {
        await setRole(p, "ADMIN");
        const id = ctx.ids.capstoneJobcard;
        if (!id) throw new Error("Fresh capstone jobcard is required");
        await go(p, `/jobcards/${id}`);
        const beforeDispatch = (await rows(p, "/api/dispatch")).length;
        const packing = p.getByText("Packing Done", { exact: true }).locator("xpath=ancestor::label[1]").locator("input[type=checkbox]");
        await expect(packing).toBeVisible();
        if (!(await packing.isChecked()) && !ctx.ids.capstonePackingVerified) {
          const [response] = await Promise.all([
            p.waitForResponse((r) => new URL(r.url()).pathname === `/api/jobcards/${id}/progress` && r.request().method() === "POST"),
            packing.click(),
          ]);
          const body = await response.json().catch(() => ({}));
          if (!response.ok()) throw new Error(`Packing checklist failed: ${response.status()} ${body.error || ""}`);
        }
        await go(p, `/jobcards/${id}`);
        const refreshed = p.getByText("Packing Done", { exact: true }).locator("xpath=ancestor::label[1]").locator("input[type=checkbox]");
        await expect(refreshed).toBeChecked();
        const afterDispatch = (await rows(p, "/api/dispatch")).length;
        if (afterDispatch !== beforeDispatch) throw new Error("Packing checklist unexpectedly created a dispatch");
        await go(p, "/dispatch");
        await expect(p.locator("main h1").first()).toContainText(/dispatch/i);
        ctx.ids.capstonePackingVerified = true;
        return { jobcardId: id, packingDonePersisted: true, dispatchCountBefore: beforeDispatch, dispatchCountAfter: afterDispatch, automaticDispatchCreated: false, standalonePackingModuleDiscovered: false };
      },
    },
    {
      id: "capstone-close-project",
      module: "Capstone Add-ons",
      title: "Successfully close the fresh project and verify no automatic invoice",
      run: async (p) => {
        await setRole(p, "ADMIN");
        const id = ctx.ids.capstoneJobcard;
        if (!id) throw new Error("Fresh capstone jobcard is required");
        await go(p, `/jobcards/${id}`);
        if (!ctx.ids.capstoneClosed) {
          const before = await rows(p, "/api/invoices");
          if (before.some((row) => String(row.notes || "").includes(project))) throw new Error("An invoice already references the fresh project before closure");
          await act(p, "Complete project");
          ctx.ids.capstoneClosed = true;
        }
        await expect(p.locator("main")).toContainText(/completed/i);
        await expect(p.getByRole("button", { name: "Complete project", exact: true })).toHaveCount(0);
        const after = await rows(p, "/api/invoices");
        const automatic = after.filter((row) => String(row.notes || "").includes(project));
        if (automatic.length) throw new Error("Complete project unexpectedly created an invoice");
        await go(p, "/projects");
        const search = p.locator("main input[placeholder^='Search']").first();
        await search.fill(project);
        await expect(p.locator("main tbody")).toContainText(project);
        await expect(p.locator("main tbody")).toContainText("100%");
        await expect(p.locator("main tbody")).toContainText("1/1");
        return { jobcardId: id, project, status: "COMPLETED", registerProgress: "100%", registerCompleted: "1/1", invoicesReferencingProjectAfterClosure: automatic.length, automaticInvoiceCreated: false, automaticTallySyncClaimed: false };
      },
    },
    {
      id: "capstone-manager-staff",
      module: "Capstone Add-ons",
      title: "Same closed project in Manager Projects and Staff My Work",
      run: async (p) => {
        const id = ctx.ids.capstoneJobcard;
        if (!id || !ctx.ids.capstoneClosed) throw new Error("Closed capstone project is required");
        await setRole(p, "MANAGER");
        await go(p, "/projects");
        await p.locator("main input[placeholder^='Search']").first().fill(project);
        const managerRow = p.locator("main tbody tr").filter({ hasText: project });
        await expect(managerRow).toContainText("100%");
        await expect(managerRow).toContainText("1/1");
        const managerText = await managerRow.innerText();
        await go(p, `/jobcards/${id}`);
        await expect(p.locator("main")).toContainText(project);
        await expect(p.locator("main")).toContainText(/completed/i);
        const managerCompleteButtons = await p.getByRole("button", { name: "Complete project", exact: true }).count();

        await setRole(p, "STAFF");
        await go(p, "/my-work");
        const staffCard = p.locator("main a").filter({ hasText: ctx.numbers.capstoneJobcard }).filter({ hasText: description });
        await expect(staffCard).toBeVisible();
        await expect(staffCard).toContainText(/completed/i);
        const staffText = await staffCard.innerText();
        await go(p, `/jobcards/${id}`);
        const staffAssignmentEditors = await p.getByRole("button", { name: "Save assignment", exact: true }).count();
        if (staffAssignmentEditors) throw new Error("STAFF unexpectedly sees the jobcard assignment editor");
        return { project, managerRegister: managerText, managerCompleteButtons, staffMyWorkCard: staffText, staffAssignmentEditors, sameProjectId: id };
      },
    },
    {
      id: "capstone-qc-fail-setup",
      module: "Capstone Add-ons",
      title: "Create an independent completed batch with one rejected unit",
      run: async (p) => {
        await setRole(p, "ADMIN");
        const id = await createBatch(p, "capstoneQcBatch", 2);
        const current = productionRow(await rows(p, "/api/production"), id);
        if (current.status !== "COMPLETED") {
          await go(p, `/production/${id}`);
          await fillProductionCompletion(p, 1, 1);
        }
        await expect(p.locator("main")).toContainText(/completed/i);
        const all = await rows(p, "/api/production");
        const snapshot = quantitySnapshot(productionRow(all, id));
        ctx.ids.capstoneQcSetupSnapshot = { batch: snapshot, productionCount: all.length };
        return { batchId: id, number: ctx.numbers.capstoneQcBatch, ...snapshot, linkedJobcardId: null };
      },
    },
    {
      id: "capstone-qc-fail-boundary",
      module: "Capstone Add-ons",
      title: "QC FAIL does not change production rejection or create automatic rework",
      run: async (p) => {
        await setRole(p, "ADMIN");
        const id = ctx.ids.capstoneQcBatch;
        if (!id) throw new Error("QC boundary production batch is required");
        if (ctx.ids.capstoneQcBoundaryVerified) {
          await go(p, `/quality/${ctx.ids.capstoneQc}`);
          await expect(p.locator("main")).toContainText(/fail/i);
          return { resumed: true, ...ctx.ids.capstoneQcBoundaryVerified };
        }
        const setup = ctx.ids.capstoneQcSetupSnapshot;
        if (!setup?.batch || !Number.isInteger(setup.productionCount)) throw new Error("QC setup snapshot is required before recording FAIL");
        const before = setup.batch;
        if (ctx.ids.capstoneQc) {
          // A prior attempt may have saved QC and failed only a later screen
          // assertion. Reopen it; never create a duplicate quality check.
          await go(p, `/quality/${ctx.ids.capstoneQc}`);
          await expect(p.locator("main")).toContainText(/fail/i);
        } else {
          const beforeAll = await rows(p, "/api/production");
          if (beforeAll.length !== setup.productionCount || JSON.stringify(quantitySnapshot(productionRow(beforeAll, id))) !== JSON.stringify(before)) {
            throw new Error("Production changed between QC setup and FAIL recording");
          }
          await go(p, "/quality/new");
          await select(p, "Against type", "Production batch");
          await fill(p, "Reference no", ctx.numbers.capstoneQcBatch);
          await fill(p, "Inspector", "Capstone Inspector");
          await fill(p, "Remarks", "Deliberate FAIL: verify the manual production-rework boundary");
          const lineRow = p.locator("main table tbody tr").first();
          await lineRow.locator("input").nth(0).fill("Capstone dimension");
          await lineRow.locator("input").nth(1).fill("40.00 mm");
          await lineRow.locator("input").nth(2).fill("41.00 mm");
          await lineRow.locator("select").first().selectOption("FAIL");
          ctx.ids.capstoneQc = await save(p);
          if (!ctx.ids.capstoneQc) throw new Error("Quality check creation returned no id");
          await act(p, "Save Quality Result");
          await expect(p.locator("main")).toContainText(/fail/i);
        }
        const afterAll = await rows(p, "/api/production");
        const after = quantitySnapshot(productionRow(afterAll, id));
        if (afterAll.length !== setup.productionCount) throw new Error("QC FAIL automatically created a production/rework batch");
        if (JSON.stringify(after) !== JSON.stringify(before)) throw new Error(`QC FAIL changed production quantities: ${JSON.stringify({ before, after })}`);
        const automaticChildren = afterAll.filter((row) => (row.reworkOfId ?? row.reworkOf?.id) === id);
        if (automaticChildren.length) throw new Error("QC FAIL created a linked rework batch");
        await go(p, `/production/${id}`);
        await expect(p.locator("main")).toContainText(/rejected \(not stocked\)/i);
        ctx.ids.capstoneQcBoundaryVerified = { qualityId: ctx.ids.capstoneQc, batchId: id, beforeCount: setup.productionCount, afterCount: afterAll.length, before, after, automaticChildren: automaticChildren.length, qcFailCreatedRework: false, qcFailChangedProductionRejection: false };
        return ctx.ids.capstoneQcBoundaryVerified;
      },
    },
    {
      id: "capstone-manual-rework",
      module: "Capstone Add-ons",
      title: "Manually create PLANNED rework with zero consumption and no automatic routing",
      run: async (p) => {
        await setRole(p, "ADMIN");
        const sourceId = ctx.ids.capstoneQcBatch;
        if (!sourceId || !ctx.ids.capstoneQcBoundaryVerified) throw new Error("Verified QC-FAIL boundary is required");
        const assignmentsBefore = (await rows(p, "/api/assignments")).length;
        const tasksBefore = (await rows(p, "/api/operation-tasks")).length;
        if (!ctx.ids.capstoneRework) {
          await go(p, `/production/${sourceId}`);
          await p.getByText(/^Create linked rework batch/).click();
          await fill(p, "Rework qty", 1);
          await fill(p, "Rework reason", qcReason);
          await fill(p, "Notes", "Manual operator action after QC FAIL; no automatic department routing");
          const beforeUrl = p.url();
          const data = await postJson(p, p.locator("main"), "Create rework", `/api/production/${sourceId}/rework`);
          await p.waitForURL((url) => url.toString() !== beforeUrl, { timeout: 20000 });
          ctx.ids.capstoneRework = data.id;
          await rememberNumber(p, "capstoneRework", "Production Batch");
        }
        await go(p, `/production/${ctx.ids.capstoneRework}`);
        await expect(p.locator("main")).toContainText(/planned/i);
        const actual = p.locator("main input[aria-label^='Actual consumed for']");
        const count = await actual.count();
        if (!count) throw new Error("Manual rework has no planned material rows");
        const consumed = [];
        for (let i = 0; i < count; i++) consumed.push(await actual.nth(i).inputValue());
        if (consumed.some((value) => value !== "" && Number(value) !== 0)) throw new Error("Manual rework was automatically consumed/completed");
        const assignmentsAfter = (await rows(p, "/api/assignments")).length;
        const tasksAfter = (await rows(p, "/api/operation-tasks")).length;
        if (assignmentsAfter !== assignmentsBefore || tasksAfter !== tasksBefore) throw new Error("Manual rework automatically routed work to a department");
        await go(p, "/department");
        await expect(p.locator("main h1").first()).toContainText(/department/i);
        return { sourceBatchId: sourceId, reworkBatchId: ctx.ids.capstoneRework, number: ctx.numbers.capstoneRework, status: "PLANNED", actualConsumptionValues: consumed, assignmentsBefore, assignmentsAfter, tasksBefore, tasksAfter, automaticDepartmentRouting: false, manualNextDepartmentActionRequired: true };
      },
    },
    {
      id: "capstone-manual-invoice",
      module: "Capstone Add-ons",
      title: "Create and issue a separate manual post-closure invoice",
      run: async (p) => {
        await setRole(p, "ADMIN");
        if (!ctx.ids.capstoneClosed) throw new Error("Closed capstone project is required");
        if (ctx.ids.capstoneInvoice) {
          await go(p, `/invoices/${ctx.ids.capstoneInvoice}`);
          await expect(p.locator("main")).toContainText(/issued/i);
          return { resumed: true, invoiceId: ctx.ids.capstoneInvoice, number: ctx.numbers.capstoneInvoice };
        }
        await go(p, "/invoices/new");
        // Intentionally leave transaction and jobcard selectors blank: this is the
        // supported unlinked legacy invoice, explicitly referencing the closed project.
        await select(p, "Bill To Party (latest confirmed)", ctx.customer);
        await fill(p, "Due date", plus(30));
        const note = `Manual post-closure invoice for ${project}; separate user action ${U}`;
        await fill(p, "Notes", note);
        await line(p, 0, ctx.fg, [`Manual capstone billing ${U}`, 1, 1850]);
        const data = await saveJson(p, "/api/invoices", /^create/i);
        ctx.ids.capstoneInvoice = data.id;
        await rememberNumber(p, "capstoneInvoice", "Invoice");
        await act(p, "Issue Invoice");
        await expect(p.locator("main")).toContainText(/issued/i);
        const invoice = (await rows(p, "/api/invoices")).find((row) => row.id === data.id);
        if (!invoice || !String(invoice.notes || "").includes(project)) throw new Error("Manual invoice did not preserve the project reference");
        return { invoiceId: data.id, number: ctx.numbers.capstoneInvoice, projectReferenceInNotes: true, transactionId: invoice.transactionId ?? null, jobcardId: invoice.jobcardId ?? null, status: invoice.status, createdByCompleteProject: false, manualUserAction: true };
      },
    },
    {
      id: "capstone-tally-export",
      module: "Capstone Add-ons",
      title: "Download the manual invoice in Tally voucher XML without pushing",
      run: async (p) => {
        await setRole(p, "ADMIN");
        if (!ctx.ids.capstoneInvoice) throw new Error("Manual capstone invoice is required");
        await go(p, "/gst-returns");
        await expect(p.getByText("Tally XML exports", { exact: true })).toBeVisible({ timeout: 15000 });
        const dates = p.locator("main input[type=date]");
        if (await dates.count() >= 2) {
          await dates.nth(0).fill(today);
          await dates.nth(1).fill(today);
        }
        const downloaded = await downloadClick(p, p.getByRole("button", { name: "Download vouchers XML", exact: true }));
        const xml = downloaded.buffer.toString("utf8");
        if (!xml.includes(ctx.numbers.capstoneInvoice)) throw new Error("Tally voucher XML does not contain the manual capstone invoice");
        if (!xml.includes("<ENVELOPE>") || !xml.includes("<VOUCHERNUMBER>")) throw new Error("Tally voucher download is not the expected XML envelope");
        ctx.ids.capstoneTallyVerified = true;
        return { invoiceNumber: ctx.numbers.capstoneInvoice, filename: downloaded.filename, bytes: downloaded.buffer.length, invoicePresentInXml: true, manualDownload: true, directPushAttempted: false, automaticSyncClaimed: false, governmentReturnFiled: false };
      },
    },
    {
      id: "capstone-seven-roles",
      module: "Capstone Add-ons",
      title: "Walk through all seven actual role workspaces",
      run: async (p) => {
        const views = [
          ["ADMIN", "/settings", "Settings"],
          ["MANAGER", "/projects", "Projects"],
          ["STAFF", "/my-work", "My Work"],
          ["PROJECT_ENGINEER", "/my-projects", "My Projects"],
          ["DEPARTMENT_HEAD", "/department", "Department"],
          ["OPERATOR", "/my-work", "My Work"],
          ["VENDOR", "/vendor-portal", "Vendor"],
        ];
        const observations = [];
        for (const [role, path, heading] of views) {
          await setRole(p, role);
          await go(p, path);
          if (role === "DEPARTMENT_HEAD") {
            // The page H1 is the assigned department's dynamic name (for example
            // "Machining"), not the literal word "Department". Verify the actual
            // role workspace rather than rejecting that valid dynamic heading.
            await expect(p.locator("main")).toContainText("Department members", { timeout: 15000 });
            await expect(p.locator("main")).toContainText("Delegate disjoint drawing pages to an operator", { timeout: 15000 });
          } else {
            await expect(p.locator("main h1").first()).toContainText(heading, { timeout: 15000 });
          }
          const buttons = (await p.locator("main button:visible").allInnerTexts()).map((text) => text.trim().replace(/\s+/g, " ")).filter(Boolean).slice(0, 12);
          observations.push({ role, path: new URL(p.url()).pathname, heading: await p.locator("main h1").first().innerText(), visibleButtons: buttons });
        }
        await setRole(p, "ADMIN");
        return { roles: observations, roleCount: observations.length, sameProjectManagerStaffStep: "capstone-manager-staff", exhaustiveActionCertification: false, note: "Workspace walkthrough only; every action and record-scope boundary still requires its own review." };
      },
    },
  ];
}
