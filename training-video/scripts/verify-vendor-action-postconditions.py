#!/usr/bin/env python3
"""Verify the isolated results 38–42 vendor-action chain from disposable DB snapshots."""
import argparse
import hashlib
import json
import sqlite3
from pathlib import Path

EXPECTED_ORIGINAL_SHA256 = "63c776a2d491ecfdc9b1c8fd972da52bd4f902ce6b8867be0a6a76894ebedc79"
STEP_IDS = {
    38: "vwo-action-audit-create",
    39: "vwo-action-audit-issue",
    40: "vwo-action-audit-delivery",
    41: "vwo-action-audit-grn",
    42: "vwo-action-audit-role-scope",
}


def sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def connect(path: Path) -> sqlite3.Connection:
    connection = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    connection.row_factory = sqlite3.Row
    return connection


def rows(connection: sqlite3.Connection, sql: str, args=()):
    return [dict(row) for row in connection.execute(sql, args)]


def one(connection: sqlite3.Connection, table: str, record_id: int, columns: str):
    found = rows(connection, f'SELECT {columns} FROM "{table}" WHERE id = ?', (record_id,))
    if len(found) != 1:
        raise AssertionError(f"Expected one {table} row {record_id}, found {len(found)}")
    return found[0]


def table_diff(before: sqlite3.Connection, after: sqlite3.Connection, table: str):
    before_rows = {row["id"]: row for row in rows(before, f'SELECT * FROM "{table}" ORDER BY id')}
    after_rows = {row["id"]: row for row in rows(after, f'SELECT * FROM "{table}" ORDER BY id')}
    return {
        "added": sorted(set(after_rows) - set(before_rows)),
        "removed": sorted(set(before_rows) - set(after_rows)),
        "changed": sorted(record_id for record_id in set(before_rows) & set(after_rows) if before_rows[record_id] != after_rows[record_id]),
    }


def changed_tables(before: sqlite3.Connection, after: sqlite3.Connection):
    tables = [row[0] for row in after.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")]
    changed = []
    for table in tables:
        before_rows = [tuple(row) for row in before.execute(f'SELECT * FROM "{table}" ORDER BY rowid')]
        after_rows = [tuple(row) for row in after.execute(f'SELECT * FROM "{table}" ORDER BY rowid')]
        if before_rows != after_rows:
            changed.append(table)
    return changed


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--state", required=True, type=Path)
    parser.add_argument("--snapshots-dir", required=True, type=Path)
    parser.add_argument("--flow-evidence-dir", required=True, type=Path)
    parser.add_argument("--original-db", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()

    state = json.loads(args.state.read_text(encoding="utf-8"))
    ids = state["ctx"]["ids"]
    numbers = state["ctx"]["numbers"]
    reports = {
        number: json.loads((args.flow_evidence_dir / f"aether-course-flow-result-{number}.json").read_text(encoding="utf-8"))
        for number in STEP_IDS
    }
    connections = {}
    for number in STEP_IDS:
        for phase in ["before", "after"]:
            connections[number, phase] = connect(args.snapshots_dir / f"result-{number}-{phase}.db")
    before = {number: connections[number, "before"] for number in STEP_IDS}
    after = {number: connections[number, "after"] for number in STEP_IDS}
    evidence = {number: reports[number]["results"][0].get("evidence", {}) for number in STEP_IDS}
    checks = []

    def check(check_id: str, passed: bool, details=None):
        item = {"id": check_id, "passed": bool(passed)}
        if details is not None:
            item["details"] = details
        checks.append(item)

    def unchanged(number: int, table: str):
        diff = table_diff(before[number], after[number], table)
        check(f"result-{number}-{table}-unchanged", not any(diff.values()), diff)

    def added_only(number: int, table: str, expected_ids):
        diff = table_diff(before[number], after[number], table)
        expected = {"added": sorted(expected_ids), "removed": [], "changed": []}
        check(f"result-{number}-{table}-exact-additions", diff == expected, {"expected": expected, "actual": diff})

    # Result 38: isolated draft creation only.
    vwo_id = ids["vwoActionAudit"]
    line_id = ids["vwoActionLine"]
    created = one(after[38], "VendorWorkOrder", vwo_id, "id, number, status, partyId, departmentId, jobcardId, assignmentId, poId")
    created_line = one(after[38], "VendorWorkOrderLine", line_id, "id, workOrderId, itemId, qtyOrdered, qtySent, qtyReceived, qtyRejected, warehouseId")
    check("result-38-isolated-draft", created["status"] == "DRAFT" and created["partyId"] == 17 and created["departmentId"] == 1 and not any(created[key] for key in ["jobcardId", "assignmentId", "poId"]), created)
    check("result-38-initial-quantities", created_line["workOrderId"] == vwo_id and created_line["itemId"] == ids["raw"] and created_line["qtyOrdered"] == 4 and all(created_line[key] == 0 for key in ["qtySent", "qtyReceived", "qtyRejected"]) and created_line["warehouseId"] is None, created_line)
    added_only(38, "VendorWorkOrder", [vwo_id])
    added_only(38, "VendorWorkOrderLine", [line_id])
    for table in ["StockLedger", "JobworkChallan", "JobworkLine", "VendorDeliveryChallan", "VendorDeliveryLine", "GRN", "GRNLine", "JournalEntry", "JournalLine"]:
        unchanged(38, table)

    # Result 39: rejected issue attempts plus exactly one valid issue/stock-out.
    issue_evidence = evidence[39]
    check("result-39-issue-guards", issue_evidence["guards"]["duplicate"]["status"] == 422 and issue_evidence["guards"]["overIssue"]["status"] == 422 and issue_evidence["guards"]["repeat"]["status"] == 422 and issue_evidence["afterRejectedAttempts"]["status"] == "DRAFT" and issue_evidence["afterRejectedAttempts"]["lines"][0]["qtySent"] == 0, issue_evidence["guards"])
    issued = one(after[39], "VendorWorkOrder", vwo_id, "id, status")
    issued_line = one(after[39], "VendorWorkOrderLine", line_id, "id, qtyOrdered, qtySent, qtyReceived, qtyRejected, warehouseId")
    check("result-39-issued-quantities", issued["status"] == "ISSUED" and issued_line["qtyOrdered"] == 4 and issued_line["qtySent"] == 4 and issued_line["qtyReceived"] == 0 and issued_line["qtyRejected"] == 0 and issued_line["warehouseId"] == ids["vwoActionWarehouse"], {"workOrder": issued, "line": issued_line})
    jobwork_id = ids["vwoActionJobwork"]
    outgoing_id = ids["vwoActionOutgoingDelivery"]
    added_only(39, "JobworkChallan", [jobwork_id])
    added_only(39, "VendorDeliveryChallan", [outgoing_id])
    jobwork = one(after[39], "JobworkChallan", jobwork_id, "id, number, status, vendorWorkOrderId, warehouseId")
    jobwork_lines = rows(after[39], "SELECT id, challanId, itemId, qtySent, qtyReceived, qtyUsed, qtyRejected, qtyReturned FROM JobworkLine WHERE challanId = ?", (jobwork_id,))
    outgoing = one(after[39], "VendorDeliveryChallan", outgoing_id, "id, workOrderId, jobworkChallanId, direction, status")
    outgoing_lines = rows(after[39], "SELECT id, deliveryId, workOrderLineId, qty, qtyAccepted, qtyRejected FROM VendorDeliveryLine WHERE deliveryId = ?", (outgoing_id,))
    check("result-39-jobwork-fields", jobwork["status"] == "ISSUED" and jobwork["vendorWorkOrderId"] == vwo_id and jobwork["warehouseId"] == ids["vwoActionWarehouse"] and len(jobwork_lines) == 1 and jobwork_lines[0]["qtySent"] == 4 and all(jobwork_lines[0][key] == 0 for key in ["qtyReceived", "qtyUsed", "qtyRejected", "qtyReturned"]), {"jobwork": jobwork, "lines": jobwork_lines})
    check("result-39-outgoing-delivery-fields", outgoing["workOrderId"] == vwo_id and outgoing["jobworkChallanId"] == jobwork_id and outgoing["direction"] == "TO_VENDOR" and outgoing["status"] == "SENT" and len(outgoing_lines) == 1 and outgoing_lines[0]["workOrderLineId"] == line_id and outgoing_lines[0]["qty"] == 4, {"delivery": outgoing, "lines": outgoing_lines})
    added_only(39, "StockLedger", [row["id"] for row in rows(after[39], "SELECT id FROM StockLedger WHERE refType = 'JOBWORK_OUT' AND refId = ?", (jobwork_id,))])
    stock_diff = table_diff(before[39], after[39], "StockLedger")
    stock_rows = rows(after[39], "SELECT id, itemId, warehouseId, refType, refId, qtyIn, qtyOut FROM StockLedger WHERE id IN (%s)" % ",".join("?" * len(stock_diff["added"])), stock_diff["added"]) if stock_diff["added"] else []
    check("result-39-exactly-one-stock-out", len(stock_rows) == 1 and stock_rows[0]["itemId"] == ids["raw"] and stock_rows[0]["warehouseId"] == ids["vwoActionWarehouse"] and stock_rows[0]["refType"] == "JOBWORK_OUT" and stock_rows[0]["refId"] == jobwork_id and stock_rows[0]["qtyIn"] == 0 and stock_rows[0]["qtyOut"] == 4, stock_rows)
    for table in ["GRN", "GRNLine", "JournalEntry", "JournalLine"]:
        unchanged(39, table)

    # Result 40: return delivery and submit create no stock or acceptance quantities.
    delivery_evidence = evidence[40]
    check("result-40-delivery-submit-guards", delivery_evidence["guards"]["earlySubmit"]["status"] == 409 and delivery_evidence["guards"]["overDelivery"]["status"] == 422 and delivery_evidence["guards"]["repeatSubmit"]["status"] == 409 and delivery_evidence["afterRejectedAttempts"]["status"] == "ISSUED", delivery_evidence["guards"])
    delivery_id = ids["vwoActionDelivery"]
    grn_id = ids["vwoActionGrn"]
    added_only(40, "VendorDeliveryChallan", [delivery_id])
    added_only(40, "GRN", [grn_id])
    returned = one(after[40], "VendorDeliveryChallan", delivery_id, "id, workOrderId, direction, status, submittedAt, receivedAt")
    returned_lines = rows(after[40], "SELECT id, deliveryId, workOrderLineId, qty, qtyAccepted, qtyRejected FROM VendorDeliveryLine WHERE deliveryId = ?", (delivery_id,))
    grn = one(after[40], "GRN", grn_id, "id, number, status, vendorWorkOrderId, vendorDeliveryChallanId")
    grn_lines = rows(after[40], "SELECT id, grnId, qty, qtyAccepted, qtyRejected, vendorWorkOrderLineId, vendorDeliveryLineId FROM GRNLine WHERE grnId = ?", (grn_id,))
    check("result-40-pending-return-grn", returned["workOrderId"] == vwo_id and returned["direction"] == "FROM_VENDOR" and returned["status"] == "SUBMITTED" and returned["submittedAt"] and not returned["receivedAt"] and len(returned_lines) == 1 and returned_lines[0]["qty"] == 4 and returned_lines[0]["qtyAccepted"] == 0 and returned_lines[0]["qtyRejected"] == 0 and grn["status"] == "PENDING" and grn["vendorWorkOrderId"] == vwo_id and grn["vendorDeliveryChallanId"] == delivery_id and len(grn_lines) == 1 and grn_lines[0]["qty"] == 4 and grn_lines[0]["qtyAccepted"] == 0 and grn_lines[0]["qtyRejected"] == 0 and grn_lines[0]["vendorWorkOrderLineId"] == line_id and grn_lines[0]["vendorDeliveryLineId"] == returned_lines[0]["id"], {"delivery": returned, "deliveryLines": returned_lines, "grn": grn, "grnLines": grn_lines})
    submitted = one(after[40], "VendorWorkOrder", vwo_id, "id, status, submittedAt, completedAt")
    submitted_line = one(after[40], "VendorWorkOrderLine", line_id, "id, qtySent, qtyReceived, qtyRejected")
    check("result-40-submit-persisted", submitted["status"] == "SUBMITTED" and bool(submitted["submittedAt"]) and not submitted["completedAt"] and submitted_line["qtySent"] == 4 and submitted_line["qtyReceived"] == 0 and submitted_line["qtyRejected"] == 0, {"workOrder": submitted, "line": submitted_line})
    for table in ["StockLedger", "JobworkChallan", "JobworkLine", "JournalEntry", "JournalLine"]:
        unchanged(40, table)

    # Result 41: valid QC updates every related record and posts accepted value only.
    grn_evidence = evidence[41]
    check("result-41-grn-guards", grn_evidence["acceptStatus"] == 200 and grn_evidence["guards"]["overQuantity"]["status"] == 422 and grn_evidence["guards"]["missingReason"]["status"] == 422 and grn_evidence["guards"]["disabledMissingReasonRequests"] == 0 and grn_evidence["guards"]["pendingAfterRejected"], grn_evidence["guards"])
    grn_line_id = grn_evidence["grnLineId"]
    accepted_grn = one(after[41], "GRN", grn_id, "id, number, status")
    accepted_grn_line = one(after[41], "GRNLine", grn_line_id, "id, qty, qtyAccepted, qtyRejected, warehouseId")
    accepted_vwo = one(after[41], "VendorWorkOrder", vwo_id, "id, status, completedAt")
    accepted_vwo_line = one(after[41], "VendorWorkOrderLine", line_id, "id, qtyOrdered, qtySent, qtyReceived, qtyRejected, qtyReturned")
    check("result-41-accepted-and-quarantined-quantities", accepted_grn["status"] == "ACCEPTED" and accepted_grn_line["qty"] == 4 and accepted_grn_line["qtyAccepted"] == 1 and accepted_grn_line["qtyRejected"] == 3 and accepted_grn_line["warehouseId"] == ids["vwoActionWarehouse"] and accepted_vwo["status"] == "SUBMITTED" and not accepted_vwo["completedAt"] and accepted_vwo_line["qtyOrdered"] == 4 and accepted_vwo_line["qtySent"] == 4 and accepted_vwo_line["qtyReceived"] == 1 and accepted_vwo_line["qtyRejected"] == 3 and accepted_vwo_line["qtyReturned"] == 0, {"grn": accepted_grn, "grnLine": accepted_grn_line, "workOrder": accepted_vwo, "workOrderLine": accepted_vwo_line})
    received_delivery = one(after[41], "VendorDeliveryChallan", delivery_id, "id, status, receivedAt")
    received_delivery_line = one(after[41], "VendorDeliveryLine", returned_lines[0]["id"], "id, qty, qtyAccepted, qtyRejected")
    received_jobwork = one(after[41], "JobworkChallan", jobwork_id, "id, status")
    received_jobwork_line = one(after[41], "JobworkLine", jobwork_lines[0]["id"], "id, qtySent, qtyReceived, qtyUsed, qtyRejected, qtyReturned, rejectLocation")
    check("result-41-related-delivery-jobwork", received_delivery["status"] == "RECEIVED" and bool(received_delivery["receivedAt"]) and received_delivery_line["qty"] == 4 and received_delivery_line["qtyAccepted"] == 1 and received_delivery_line["qtyRejected"] == 3 and received_jobwork["status"] == "RECEIVED" and received_jobwork_line["qtySent"] == 4 and received_jobwork_line["qtyReceived"] == 1 and received_jobwork_line["qtyUsed"] == 0 and received_jobwork_line["qtyRejected"] == 3 and received_jobwork_line["qtyReturned"] == 0 and received_jobwork_line["rejectLocation"] == "VENDOR_QC_QUARANTINE", {"delivery": received_delivery, "deliveryLine": received_delivery_line, "jobwork": received_jobwork, "jobworkLine": received_jobwork_line})
    rejection_id = ids["vwoActionRejection"]
    added_only(41, "VendorRejection", [rejection_id])
    rejection = one(after[41], "VendorRejection", rejection_id, "id, number, grnLineId, workOrderLineId, qty, qtyResolved, status, reason")
    check("result-41-open-rejection", rejection["grnLineId"] == grn_line_id and rejection["workOrderLineId"] == line_id and rejection["qty"] == 3 and rejection["qtyResolved"] == 0 and rejection["status"] == "PENDING" and rejection["reason"] == grn_evidence["reason"], rejection)
    unchanged(41, "VendorRejectionDisposition")
    stock_diff = table_diff(before[41], after[41], "StockLedger")
    accepted_stock = rows(after[41], "SELECT id, itemId, warehouseId, refType, refId, qtyIn, qtyOut FROM StockLedger WHERE refType = 'GRN' AND refId = ?", (grn_id,))
    check("result-41-only-accepted-stock", stock_diff["removed"] == [] and stock_diff["changed"] == [] and stock_diff["added"] == [row["id"] for row in accepted_stock] and len(accepted_stock) == 1 and accepted_stock[0]["itemId"] == ids["raw"] and accepted_stock[0]["warehouseId"] == ids["vwoActionWarehouse"] and accepted_stock[0]["qtyIn"] == 1 and accepted_stock[0]["qtyOut"] == 0, {"diff": stock_diff, "acceptedStock": accepted_stock})
    journal_diff = table_diff(before[41], after[41], "JournalEntry")
    journal_rows = rows(after[41], "SELECT id, number, narration, status, totalDebit, totalCredit FROM JournalEntry WHERE id IN (%s)" % ",".join("?" * len(journal_diff["added"])), journal_diff["added"]) if journal_diff["added"] else []
    journal_ok = len(journal_rows) == 1 and journal_diff["removed"] == [] and journal_diff["changed"] == []
    journal_id = journal_rows[0]["id"] if journal_ok else -1
    journal_lines = rows(after[41], "SELECT jl.id, a.code, jl.debit, jl.credit FROM JournalLine jl JOIN Account a ON a.id = jl.accountId WHERE jl.journalEntryId = ? ORDER BY jl.id", (journal_id,)) if journal_id >= 0 else []
    journal_ok = journal_ok and journal_rows[0]["narration"] == f"Goods receipt {numbers['vwoActionGrn']} accepted" and journal_rows[0]["status"] == "POSTED" and journal_rows[0]["totalDebit"] == 240 and journal_rows[0]["totalCredit"] == 240 and len(journal_lines) == 2 and any(line["code"] == "1300" and line["debit"] == 240 and line["credit"] == 0 for line in journal_lines) and any(line["code"] == "2110" and line["debit"] == 0 and line["credit"] == 240 for line in journal_lines)
    check("result-41-balanced-accepted-value-journal", journal_ok, {"journal": journal_rows, "lines": journal_lines})
    unchanged(41, "Item")
    unchanged(41, "ItemRateHistory")

    # Result 42: denied/repeat actions may add login audits only.
    role_evidence = evidence[42]
    role_ok = all(role_evidence[key]["status"] == 403 for key in ["vendorIssue", "vendorGrn", "vendorDisposition"]) and role_evidence["repeatDelivery"]["status"] == 409 and role_evidence["projectEngineer"]["issue"]["status"] == 403 and not role_evidence["projectEngineer"]["listedOutsideScope"] and all(value == 0 for value in role_evidence["visibleVendorControls"].values())
    check("result-42-role-and-repeat-guards", role_ok, role_evidence)
    business_changes = [table for table in changed_tables(before[42], after[42]) if table != "AuditLog"]
    check("result-42-business-data-unchanged", not business_changes, {"changedTables": business_changes})
    audit_before = rows(before[42], "SELECT * FROM AuditLog ORDER BY id")
    audit_after = rows(after[42], "SELECT * FROM AuditLog ORDER BY id")
    prefix_unchanged = audit_after[:len(audit_before)] == audit_before
    audit_delta = audit_after[len(audit_before):] if prefix_unchanged else []
    login_only = prefix_unchanged and len(audit_delta) == 2 and all(event["action"] == "LOGIN" and event["entity"] == "User" for event in audit_delta)
    check("result-42-login-audit-only", login_only, {"newAuditEvents": [{key: event[key] for key in ["action", "entity", "entityId"]} for event in audit_delta]})

    # Cross-result integrity and source-fixture protection.
    for number in STEP_IDS:
        result = reports[number]["results"][0]
        check(f"result-{number}-report-and-hashes", result["id"] == STEP_IDS[number] and result["ok"] and not reports[number].get("serverErrors") and reports[number]["dbBefore"] == sha256(args.snapshots_dir / f"result-{number}-before.db") and reports[number]["dbAfter"] == sha256(args.snapshots_dir / f"result-{number}-after.db"), {"stepId": result["id"], "ok": result["ok"], "serverErrors": reports[number].get("serverErrors", [])})
    for number in range(38, 42):
        check(f"snapshot-chain-{number}-to-{number + 1}", sha256(args.snapshots_dir / f"result-{number}-after.db") == sha256(args.snapshots_dir / f"result-{number + 1}-before.db"))
    original_hash = sha256(args.original_db)
    check("original-db-unchanged", original_hash == EXPECTED_ORIGINAL_SHA256, {"sha256": original_hash})

    result_reviews = []
    for number in STEP_IDS:
        result_reviews.append({
            "result": number,
            "stepId": STEP_IDS[number],
            "beforeSha256": sha256(args.snapshots_dir / f"result-{number}-before.db"),
            "afterSha256": sha256(args.snapshots_dir / f"result-{number}-after.db"),
            "changedTables": changed_tables(before[number], after[number]),
        })
    output = {
        "generatedBy": "training-video/scripts/verify-vendor-action-postconditions.py",
        "scope": "One fresh isolated four kg VWO through results 38–42; not every vendor role, multi-line/concurrency boundary, disposition, or release gate.",
        "allPassed": all(item["passed"] for item in checks),
        "checks": checks,
        "resultReviews": result_reviews,
        "originalDbSha256": original_hash,
        "interpretation": "Scoped disposable before/after evidence for create/issue/delivery/submit/GRN and selected denials. It does not certify all 179 inventory entries, every role, native printing, Hindi approval, or final media.",
    }
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(output, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"output": str(args.output), "allPassed": output["allPassed"], "checkCount": len(checks), "failed": [item["id"] for item in checks if not item["passed"]]}, indent=2))
    if not output["allPassed"]:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
