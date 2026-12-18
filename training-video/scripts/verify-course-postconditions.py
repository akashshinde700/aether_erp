#!/usr/bin/env python3
"""Verify scoped postconditions without publishing credentials or session state."""
import argparse
import hashlib
import json
import re
import sqlite3
from pathlib import Path

EXPECTED_ORIGINAL_SHA256 = "63c776a2d491ecfdc9b1c8fd972da52bd4f902ce6b8867be0a6a76894ebedc79"


def sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def rows(connection: sqlite3.Connection, sql: str, args=()):
    connection.row_factory = sqlite3.Row
    return [dict(row) for row in connection.execute(sql, args).fetchall()]


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--db", required=True, type=Path)
    parser.add_argument("--state", required=True, type=Path)
    parser.add_argument("--original-db", required=True, type=Path)
    parser.add_argument("--pre-vendor-db", required=True, type=Path)
    parser.add_argument("--pre-print-db", required=True, type=Path)
    parser.add_argument("--flow-evidence-dir", required=True, type=Path)
    parser.add_argument("--uploads-before", required=True, type=Path)
    parser.add_argument("--uploads-dir", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()

    state = json.loads(args.state.read_text(encoding="utf-8"))
    ctx = state["ctx"]
    ids = ctx["ids"]
    suffix = ctx["suffix"]
    connection = sqlite3.connect(f"file:{args.db}?mode=ro", uri=True)
    before_vendor = sqlite3.connect(f"file:{args.pre_vendor_db}?mode=ro", uri=True)
    before_print = sqlite3.connect(f"file:{args.pre_print_db}?mode=ro", uri=True)
    evidence = {}
    for number in range(32, 38):
        evidence[number] = json.loads((args.flow_evidence_dir / f"aether-course-flow-result-{number}.json").read_text(encoding="utf-8"))
    result = lambda number, step: next(item for item in evidence[number]["results"] if item["id"] == step)

    operation = rows(connection, "SELECT id, jobcardId, processName, status, startedAt, completedAt, notes FROM JobcardOperation WHERE id = ?", (ids["skipOperation"],))[0]
    operation["notes"] = re.sub(r"[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}", "[email-redacted]", operation["notes"] or "", flags=re.I)
    jobcard = rows(connection, "SELECT id, status, workStatus FROM Jobcard WHERE id = ?", (ids["linkedJobcard"],))[0]
    bill = rows(connection, "SELECT id, number, status, amountPaid, amountReturned FROM VendorBill WHERE id = ?", (ids["attachmentBill"],))[0]
    paid_id = ids["bill"]
    paid_after = rows(connection, "SELECT id, number, status, amountPaid, amountReturned FROM VendorBill WHERE id = ?", (paid_id,))[0]
    paid_before = rows(before_vendor, "SELECT id, number, status, amountPaid, amountReturned FROM VendorBill WHERE id = ?", (paid_id,))[0]
    invoice = rows(connection, "SELECT id, number, status FROM SalesInvoice WHERE id = ?", (ids["inv"],))[0]
    jobwork = rows(connection, "SELECT id, number, status FROM JobworkChallan WHERE id = ?", (ids["jw"],))[0]
    journal_count = connection.execute("SELECT COUNT(*) FROM JournalEntry").fetchone()[0]
    attachment_counts = {
        ref: connection.execute("SELECT COUNT(*) FROM Attachment WHERE refType = ? AND refId = ?", (ref, ref_id)).fetchone()[0]
        for ref, ref_id in [["INVOICE", ids["inv"]], ["VENDOR_BILL", ids["attachmentBill"]], ["JOBWORK", ids["jw"]]]
    }
    unread = {
        role: connection.execute("SELECT COUNT(*) FROM Notification WHERE userId = ? AND isRead = 0", (user_id,)).fetchone()[0]
        for role, user_id in [["ADMIN", 1], ["MANAGER", 2]]
    }
    before_files = set(args.uploads_before.read_text(encoding="utf-8").splitlines())
    after_files = {path.name for path in args.uploads_dir.iterdir() if path.is_file()}
    original_hash = sha256(args.original_db)
    vendor_evidence = result(35, "vendor-bill-attachment-panel")["evidence"]
    unexpected_5xx = [
        {"result": number, **error}
        for number, report in evidence.items()
        for error in report.get("serverErrors", [])
    ]
    tables = [row[0] for row in connection.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")]
    business_tables = [table for table in tables if table != "AuditLog"]
    changed_business_tables = [
        table for table in business_tables
        if [tuple(row) for row in before_print.execute(f'SELECT * FROM "{table}" ORDER BY rowid')] != [tuple(row) for row in connection.execute(f'SELECT * FROM "{table}" ORDER BY rowid')]
    ]
    audit_before = rows(before_print, "SELECT * FROM AuditLog ORDER BY id")
    audit_after = rows(connection, "SELECT * FROM AuditLog ORDER BY id")
    audit_delta = audit_after[len(audit_before):] if audit_after[:len(audit_before)] == audit_before else []
    login_only = len(audit_delta) == 1 and all(audit_delta[0].get(key) == value for key, value in {"action": "LOGIN", "entity": "User"}.items())

    checks = [
        {"id": "original-db-unchanged", "passed": original_hash == EXPECTED_ORIGINAL_SHA256, "actualSha256": original_hash},
        {"id": "operation-skip-persisted", "passed": operation["status"] == "SKIPPED" and bool(operation["startedAt"]) and bool(operation["completedAt"]) and f"linked inspection {suffix}" in (operation["notes"] or ""), "operation": operation},
        {"id": "jobcard-post-skip-status", "passed": jobcard["status"] == "IN_PROGRESS" and jobcard["workStatus"] == "TESTING", "jobcard": jobcard},
        {"id": "fresh-vendor-bill-cancelled", "passed": bill["id"] != paid_id and bill["status"] == "CANCELLED", "bill": bill, "previousPaidBillId": paid_id},
        {"id": "paid-vendor-bill-untouched", "passed": paid_after == paid_before and paid_after["status"] == "PAID", "before": paid_before, "after": paid_after},
        {"id": "vendor-cancel-journal-count", "passed": journal_count == vendor_evidence["cancel"]["journalCountBefore"] == vendor_evidence["cancel"]["journalCountAfter"], "journalCount": journal_count},
        {"id": "attachment-rows-cleaned", "passed": all(count == 0 for count in attachment_counts.values()), "counts": attachment_counts},
        {"id": "attachment-parent-statuses-unchanged", "passed": invoice["status"] == "PAID" and jobwork["status"] == "RECEIVED", "invoice": invoice, "jobwork": jobwork},
        {"id": "online-bell-notifications-persisted", "passed": all(count == 0 for count in unread.values()), "unread": unread},
        {"id": "upload-directory-cleaned", "passed": before_files == after_files, "beforeFileCount": len(before_files), "afterFileCount": len(after_files), "added": sorted(after_files - before_files), "removed": sorted(before_files - after_files)},
        {"id": "no-unexpected-http-5xx", "passed": not unexpected_5xx, "errors": unexpected_5xx},
        {"id": "print-review-business-data-unchanged", "passed": not changed_business_tables, "changedTables": changed_business_tables},
        {"id": "print-review-login-audit-only", "passed": audit_after[:len(audit_before)] == audit_before and login_only, "newAuditEvents": [{key: event.get(key) for key in ["action", "entity", "entityId"]} for event in audit_delta]},
        {"id": "new-results-passed", "passed": all(item["ok"] for number in range(32, 38) for item in evidence[number]["results"]), "resultNumbers": list(range(32, 38))},
    ]
    output = {
        "generatedBy": "training-video/scripts/verify-course-postconditions.py",
        "suffix": suffix,
        "disposableDbSha256": sha256(args.db),
        "originalDbSha256": original_hash,
        "allPassed": all(check["passed"] for check in checks),
        "checks": checks,
        "interpretation": "Scoped disposable-postcondition evidence only. This is not every-action certification, native print-dialog proof, Hindi approval, or final-media release approval.",
    }
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(output, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"output": str(args.output), "allPassed": output["allPassed"], "checks": [{"id": check["id"], "passed": check["passed"]} for check in checks]}, indent=2))
    if not output["allPassed"]:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
