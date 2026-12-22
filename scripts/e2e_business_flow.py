#!/usr/bin/env python3
"""End-to-end business-flow test for Lastrivon ERP against a running server.

Complements e2e_flow_test.sh (assignment/drawing flow) by covering the
quote-to-cash and procure-to-pay chains plus platform checks:

  selling     quotation -> convert (CONFIRMED SO) -> invoice -> issue -> payment
              + manual DRAFT SO -> confirm, and the over-billing guard
  purchasing  PO -> submit -> approve -> GRN accept -> linked vendor bill
  platform    global search, notifications, receivables aging,
              purchase suggestions, GSTR-1, e-invoice JSON, general ledger
  RBAC        operator login must be blocked from the users API

Usage (server must be running, database seeded with disposable accounts):
  BASE=http://localhost:3000 ADMIN_PW='<admin password>' OPERATOR_PW='<operator password>' \
    python3 scripts/e2e_business_flow.py

Passwords are never hardcoded: export ADMIN_PW and OPERATOR_PW from a local
secret manager or shell. Point this only at a disposable seeded database.
"""
import http.cookiejar
import json
import os
import sys
import urllib.error
import urllib.request

BASE = os.environ.get("BASE", "http://localhost:3000")
def require_env(name: str) -> str:
    value = os.environ.get(name, "").strip()
    if not value:
        sys.stderr.write(f"Set {name} to the disposable test account password.\n")
        raise SystemExit(2)
    return value

ADMIN_PW = require_env("ADMIN_PW")
OPERATOR_PW = require_env("OPERATOR_PW")
ADMIN_EMAIL = "admin@shreeforge.example.com"
OPERATOR_EMAIL = "op.ganesh@shreeforge.example.com"
PASS = 0
FAIL = 0
ERRORS = []

cj = http.cookiejar.CookieJar()
opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))


def api(method, path, body=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(f"{BASE}/api/{path}", data=data, method=method)
    req.add_header("Content-Type", "application/json")
    req.add_header("Origin", BASE)
    try:
        with opener.open(req) as res:
            return res.status, json.loads(res.read().decode() or "{}")
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read().decode() or "{}")
        except Exception:
            return e.code, {}


def ok(msg):
    global PASS
    PASS += 1
    print(f"  PASS: {msg}")


def err(msg):
    global FAIL
    FAIL += 1
    ERRORS.append(msg)
    print(f"  FAIL: {msg}")


def expect(cond, msg, detail=""):
    (ok if cond else err)(msg + (f" -> {str(detail)[:160]}" if not cond and detail else ""))


status, _ = api("POST", "auth/login", {"email": ADMIN_EMAIL, "password": ADMIN_PW})
expect(status == 200, "admin login")

# ---------- masters ----------
_, parties = api("GET", "parties")
_, items = api("GET", "items")
customer = next((p for p in parties if p["type"] in ("CUSTOMER", "BOTH")), None)
supplier = next((p for p in parties if p["type"] in ("SUPPLIER", "BOTH")), None)
fg_item = next((i for i in items if i["type"] == "FINISHED"), None)
rm_item = next((i for i in items if i["type"] == "RAW_MATERIAL"), None)
print(f"== masters: customer={customer['id'] if customer else None} supplier={supplier['id'] if supplier else None} fg={fg_item['id'] if fg_item else None} rm={rm_item['id'] if rm_item else None}")
expect(all([customer, supplier, fg_item, rm_item]), "masters available")

# ---------- SELLING FLOW ----------
print("== SELLING: quotation -> convert -> SO confirm -> invoice issue -> payment")
st, qt = api("POST", "quotations", {"partyId": customer["id"], "lines": [{"itemId": fg_item["id"], "qty": 10, "rate": 500}]})
qt_id = qt.get("id")
expect(st == 200 and qt_id, "quotation created", qt)

# convert must produce an already-CONFIRMED sales order
st, so = api("POST", f"quotations/{qt_id}/convert", {})
so_id = so.get("id") or so.get("salesOrderId")
expect(st == 200 and so_id, "converted to sales order", so)

st, so2 = api("POST", "sales-orders", {"partyId": customer["id"], "lines": [{"itemId": fg_item["id"], "qty": 5, "rate": 450}]})
so2_id = so2.get("id")
expect(st == 200 and so2_id, "manual draft sales order created", so2)
st, res = api("POST", f"sales-orders/{so2_id}/confirm", {})
expect(st == 200 and "error" not in res, "draft sales order confirmed", res)

st, inv = api("POST", "invoices", {"partyId": customer["id"], "salesOrderId": so_id,
                                   "lines": [{"itemId": fg_item["id"], "qty": 10, "rate": 500}]})
inv_id = inv.get("id")
expect(st == 200 and inv_id, "invoice created", inv)

st, res = api("POST", f"invoices/{inv_id}/issue", {})
expect(st == 200 and "error" not in res, "invoice issued (GST journal posted)", res)

st, res = api("POST", f"invoices/{inv_id}/payments", {"amount": 1000, "mode": "BANK"})
expect(st == 200 and "error" not in res, "invoice payment recorded", res)

# invoice over-billing must be blocked
st, inv2 = api("POST", "invoices", {"partyId": customer["id"], "salesOrderId": so_id,
                                    "lines": [{"itemId": fg_item["id"], "qty": 99, "rate": 500}]})
expect(st >= 400 or "error" in inv2, "over-billing guard blocks excess invoice qty", inv2)

# ---------- PURCHASING FLOW ----------
print("== PURCHASING: PO -> submit -> approve -> GRN accept -> vendor bill")
st, po = api("POST", "purchase-orders", {"partyId": supplier["id"], "lines": [{"itemId": rm_item["id"], "qty": 20, "rate": 100}]})
po_id = po.get("id")
expect(st == 200 and po_id, "purchase order created", po)

st, res = api("POST", f"purchase-orders/{po_id}/submit", {})
expect(st == 200 and "error" not in res, "PO submitted", res)
st, res = api("POST", f"purchase-orders/{po_id}/approve", {})
expect(st == 200 and "error" not in res, "PO approved", res)

st, grn = api("POST", "grn", {"partyId": supplier["id"], "purchaseOrderId": po_id,
                              "lines": [{"itemId": rm_item["id"], "qty": 20, "rate": 100}]})
grn_id = grn.get("id")
expect(st == 200 and grn_id, "GRN created", grn)

st, res = api("POST", f"grn/{grn_id}/accept", {})
expect(st == 200 and "error" not in res, "GRN accepted (stock IN + GRN clearing posted)", res)

st, vb = api("POST", "vendor-bills", {"partyId": supplier["id"], "grnId": grn_id,
                                      "lines": [{"description": "Material lot per GRN", "qty": 20, "rate": 100, "gstRate": 18}]})
vb_id = vb.get("id")
expect(st == 200 and vb_id, "vendor bill created and linked to GRN", vb)

# ---------- PLATFORM ----------
print("== PLATFORM: search, notifications, reports")
st, res = api("GET", "search?q=inv")
expect(st == 200 and res.get("groups"), "global search works", res)

st, res = api("GET", "notifications")
expect(st == 200 and isinstance(res, list), "notifications feed", res)

st, res = api("GET", "reports/receivables-aging")
expect(st == 200, "receivables aging report", res)

st, res = api("GET", "reports/purchase-suggestions")
expect(st == 200, "purchase suggestions (auto reorder)", res)

st, res = api("GET", "reports/gstr-1?fy=2026-27")
expect(st == 200, "GSTR-1 draft report", res)

st, res = api("GET", f"invoices/{inv_id}/e-invoice")
expect(st == 200, "e-invoice INV-01 JSON", res)

st, res = api("GET", "reports/general-ledger")
expect(st == 200, "general ledger report", res)

# ---------- RBAC ----------
print("== RBAC: operator cannot access admin API")
op = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
req = urllib.request.Request(f"{BASE}/api/auth/login",
                             data=json.dumps({"email": OPERATOR_EMAIL, "password": OPERATOR_PW}).encode(),
                             headers={"Content-Type": "application/json", "Origin": BASE}, method="POST")
op.open(req)
req = urllib.request.Request(f"{BASE}/api/users", headers={"Origin": BASE})
try:
    r = op.open(req)
    body = json.loads(r.read().decode())
    expect(False, "operator blocked from users API", body)
except urllib.error.HTTPError as e:
    expect(e.code in (401, 403), f"operator blocked from users API (HTTP {e.code})")

print(f"\n=== E2E RESULTS: PASS={PASS} FAIL={FAIL}")
for e in ERRORS:
    print(f"  ERROR: {e}")
sys.exit(1 if FAIL else 0)
