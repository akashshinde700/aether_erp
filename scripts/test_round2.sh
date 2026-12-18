#!/bin/bash
# Round-2 feature test suite: machines, processes, notifications, search,
# customer material, vendor bills (post+pay GL), back orders (short dispatch),
# numbering, print pages, RBAC gates.
set -e
B="${BASE:-http://localhost:3000}/api"
: "${ADMIN_PW:?Set ADMIN_PW}" "${OP_PW:?Set OP_PW}"
J() { python3 -c "import sys,json; d=json.load(sys.stdin); print(d.get('$2', d) if isinstance(d,dict) else d)" 2>/dev/null; }
C="curl -s -b /tmp/cj2.txt"
LOGIN="{\"email\":\"admin@shreeforge.example.com\",\"password\":\"$ADMIN_PW\"}"

echo "== auth =="
curl -s -c /tmp/cj2.txt -X POST $B/auth/login -H 'content-type: application/json' -d "$LOGIN" | head -c 120; echo

echo "== machines =="
$C $B/machines | head -c 150; echo
curl -s -b /tmp/cj2.txt -X POST $B/machines -H 'content-type: application/json' -d '{"code":"MC-99","name":"Test Lathe TL-100","notes":"test"}' | head -c 80; echo
curl -s -b /tmp/cj2.txt -X POST $B/machines/1/retire | head -c 60; echo " <- retire #1"
curl -s -b /tmp/cj2.txt -X POST $B/machines/1/activate | head -c 60; echo " <- re-activate #1"

echo "== processes =="
$C $B/processes | head -c 120; echo

echo "== notifications =="
$C $B/notifications | head -c 150; echo
$C $B/notifications/unread-count; echo

echo "== global search =="
$C "$B/search?q=anand" | head -c 220; echo
$C "$B/search?q=INV" | head -c 150; echo

echo "== customer material =="
$C $B/customer-material | head -c 180; echo
curl -s -b /tmp/cj2.txt -X POST $B/customer-material -H 'content-type: application/json' -d '{"partyId":8,"kind":"IN","date":"2026-12-18","itemDescription":"SS-316 sheet lot B2","qty":80,"uom":"KG","refNo":"DC-1030"}' | head -c 80; echo " <- IN 80"
curl -s -b /tmp/cj2.txt -X POST $B/customer-material -H 'content-type: application/json' -d '{"partyId":8,"kind":"OUT","date":"2026-12-18","itemDescription":"SS-316 sheet lot B2","qty":99999,"uom":"KG"}' | head -c 160; echo " <- OUT 99999 (must reject: negative balance)"

echo "== vendor bill: create -> post -> pay =="
VBR=$(curl -s -b /tmp/cj2.txt -X POST $B/vendor-bills -H 'content-type: application/json' -d '{"partyId":23,"date":"2026-12-18","dueDate":"2027-01-15","notes":"test bill","lines":[{"description":"Hardening service","qty":10,"rate":1000}]}')
echo "$VBR" | head -c 80; echo
VBID=$(echo "$VBR" | python3 -c "import sys,json; print(json.load(sys.stdin)['id'])")
curl -s -b /tmp/cj2.txt -X POST $B/vendor-bills/$VBID/post | head -c 60; echo " <- post"
curl -s -b /tmp/cj2.txt -X POST $B/vendor-bills/$VBID/pay -H 'content-type: application/json' -d '{"amount":5000,"mode":"BANK","date":"2026-12-18"}' | head -c 60; echo " <- pay 5000"
$C $B/vendor-bills/$VBID 2>/dev/null | head -c 60; echo
echo "GL check (last journals mention vendor bill):"
$C $B/journals | python3 -c "import sys,json; js=json.load(sys.stdin); print([j['narration'] for j in js[:3]])"

echo "== back order via short dispatch =="
# find a SO with at least one line not fully dispatched
python3 - << 'EOF'
import json, subprocess, urllib.request
def api(path, method="GET", data=None):
    req = urllib.request.Request("http://localhost:3000/api" + path, method=method)
    req.add_header("cookie", open("/tmp/cj2.txt").read().split("lastrivon_session")[-1] and "")
    # simpler: use curl via subprocess with cookie jar
    cmd = ["curl", "-s", "-b", "/tmp/cj2.txt", "http://localhost:3000/api" + path]
    if method != "GET":
        cmd += ["-X", method, "-H", "content-type: application/json", "-d", json.dumps(data)]
    return json.loads(subprocess.check_output(cmd))

sos = api("/sales-orders")
target = None
for so in sos:
    if so.get("status") in ("CONFIRMED", "DRAFT", "PROCESSING"):
        lines = so.get("lines", [])
        if lines:
            target = so
            break
print("SO:", target["number"], "id", target["id"], "status", target["status"])
lines = target.get("lines", [])
item = lines[0]["itemId"]
so_id = target["id"]
# create dispatch for HALF the first line qty
qty = float(lines[0]["qty"]) / 2 if float(lines[0]["qty"]) > 0 else 1
if qty <= 0: qty = 1
party = target["party"]["id"] if "party" in target else target["partyId"]
d = api("/dispatch", "POST", {"partyId": party, "salesOrderId": so_id, "date": "2026-12-18", "lines": [{"itemId": item, "qty": qty}]})
print("dispatch id:", d["id"])
r = api(f"/dispatch/{d['id']}/dispatch", "POST", {})
print("dispatched:", r)
bos = api("/back-orders")
print("back orders:", [(b["description"], str(b["qtyShort"]), b["status"]) for b in bos[:4]])
EOF

echo "== numbering =="
$C $B/numbering | head -c 200; echo
KEY=$(curl -s -b /tmp/cj2.txt $B/numbering | python3 -c "import sys,json; print(json.load(sys.stdin)[0]['key'])")
curl -s -b /tmp/cj2.txt -X PUT $B/numbering/$KEY -H 'content-type: application/json' -d '{"current":9999}' | head -c 60; echo " <- set 9999 (reject)"
curl -s -b /tmp/cj2.txt -X PUT $B/numbering/$KEY -H 'content-type: application/json' -d '{"current":500}' | head -c 60; echo " <- set 500 (ok if >= current)"

echo "== print pages =="
for p in /invoices/1/print /quotations/1/print /jobcards/1/print; do
  code=$(curl -s -b /tmp/cj2.txt -o /dev/null -w "%{http_code}" "http://localhost:3000$p")
  echo "$p -> $code"
done

echo "== operator RBAC: machines read blocked =="
curl -s -c /tmp/cj_op.txt -X POST $B/auth/login -H 'content-type: application/json' -d "{\"email\":\"op.ganesh@shreeforge.example.com\",\"password\":\"$OP_PW\"}" > /dev/null
curl -s -b /tmp/cj_op.txt $B/machines | head -c 120; echo
curl -s -b /tmp/cj_op.txt $B/notifications/unread-count | head -c 80; echo " <- operator CAN read own notifications"
echo "== done =="
