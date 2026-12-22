#!/bin/bash
# HSN approval-gate + report endpoints end-to-end verification
BASE="${BASE:-http://localhost:3000}"
: "${ADMIN_PW:?Set ADMIN_PW}" "${MANAGER_PW:?Set MANAGER_PW}" "${STAFF_PW:?Set STAFF_PW}" "${HSN_PW:?Set HSN_PW}"
J1=/tmp/staff.jar; J2=/tmp/mgr.jar; J3=/tmp/admin.jar; J4=/tmp/hsnstaff.jar
rm -f $J1 $J2 $J3 $J4

login() { # email pw jar
  code=$(curl -s -o /dev/null -w "%{http_code}" -c "$3" -X POST $BASE/api/auth/login \
    -H 'content-type: application/json' -d "{\"email\":\"$1\",\"password\":\"$2\"}")
  echo "login $1 → $code"
}

login staff@shreeforge.example.com "$STAFF_PW" $J1
login manager@shreeforge.example.com "$MANAGER_PW" $J2
login admin@shreeforge.example.com "$ADMIN_PW" $J3

echo "── 1) STAFF proposes HSN via item edit (item 27, task 1 was PENDING)"
R=$(curl -s -b $J1 -X PUT $BASE/api/items/27 -H 'content-type: application/json' -d '{"hsnCode":"732619"}')
echo "response: $R"
echo "item now: $(curl -s -b $J1 $BASE/api/items | python3 -c 'import json,sys;d=json.load(sys.stdin);i=[x for x in d if x["id"]==27][0];print("hsnCode=",(i["hsnCode"] or "none"))')"

echo "── 2) MANAGER (no grant) tries to approve → expect 403"
curl -s -o /tmp/out.json -w "approve→%{http_code} " -b $J2 -X POST $BASE/api/hsn-approvals/1/approve
cat /tmp/out.json; echo

echo "── 3) ADMIN grants HSN access to a new user (Asha, STAFF)"
curl -s -b $J3 -X POST $BASE/api/users -H 'content-type: application/json' \
  -d '{"name":"Asha Kulkarni (HSN Approver)","email":"hsn.staff@shreeforge.example.com","role":"STAFF","password":"'"$HSN_PW"'","canApproveHsn":true}' ; echo

login hsn.staff@shreeforge.example.com "$HSN_PW" $J4

echo "── 4) GRANTED STAFF approves → item gets the code"
curl -s -b $J4 -X POST $BASE/api/hsn-approvals/1/approve; echo "  → approve done"
curl -s -b $J1 $BASE/api/items | python3 -c 'import json,sys;d=json.load(sys.stdin);i=[x for x in d if x["id"]==27][0];print("item 27 hsnCode =",i["hsnCode"])'

echo "── 5) ADMIN edits item 28 directly (approver path) → written immediately"
curl -s -b $J3 -X PUT $BASE/api/items/28 -H 'content-type: application/json' -d '{"hsnCode":"721810"}'; echo
curl -s -b $J1 $BASE/api/items | python3 -c 'import json,sys;d=json.load(sys.stdin);i=[x for x in d if x["id"]==28][0];print("item 28 hsnCode =",i["hsnCode"])'

echo "── 6) STAFF proposes a CHANGE on an item that already has an HSN (item 28) → item keeps old code"
R=$(curl -s -b $J1 -X PUT $BASE/api/items/28 -H 'content-type: application/json' -d '{"hsnCode":"732690"}')
echo "response: $R"
curl -s -b $J1 $BASE/api/items | python3 -c 'import json,sys;d=json.load(sys.stdin);i=[x for x in d if x["id"]==28][0];print("item 28 hsnCode still =",i["hsnCode"])'

echo "── 7) manager tries revoke-style edit of users → users PUT is manager-allowed, grant only via flag value"
curl -s -o /dev/null -w "mgr PUT users→%{http_code}\n" -b $J2 -X PUT $BASE/api/users/3 -H 'content-type: application/json' -d '{"name":"Sunil Pawar (Staff)"}'

echo "── 8) report endpoints (as admin)"
for ep in "reports/gstr-1?period=122026" "reports/gstr-3b?period=122026" "reports/receivables-aging" "reports/purchase-suggestions"; do
  curl -s -o /tmp/rep.json -w "$ep → %{http_code} " -b $J3 "$BASE/api/$ep"
  python3 -c "
import json
d = json.load(open('/tmp/rep.json'))
if 'filing' in d: print('fp', d['filing']['fp'], '| b2b', len(d['filing']['b2b']), '| hsn rows', len(d['filing']['hsn']), '| warnings', len(d['warnings']))
elif 'worksheet' in d: print('3B txval', d['worksheet']['sup_details']['osup_det']['txval'])
elif 'byParty' in d: print('aging parties', len(d['byParty']), '| grand', d['grand'])
elif 'rows' in d: print('suggestions', len(d['rows']))
" 2>/dev/null || echo "(parse)"
done
echo "tally-masters parties → $(curl -s -o /tmp/tm.xml -w '%{http_code}' -b $J3 "$BASE/api/reports/tally-masters?type=parties") bytes=$(wc -c < /tmp/tm.xml) head: $(head -c 120 /tmp/tm.xml | tr -d '\n')"
echo "tally-vouchers → $(curl -s -o /tmp/tv.xml -w '%{http_code}' -b $J3 "$BASE/api/reports/tally-vouchers?from=2026-11-01&to=2026-12-31") bytes=$(wc -c < /tmp/tv.xml) vouchers=$(grep -c '<VOUCHER ' /tmp/tv.xml)"
echo "e-invoice invoice 1 → $(curl -s -b $J3 "$BASE/api/invoices/1/e-invoice" | head -c 150)"

echo "── 9) page status codes"
for p in /gst-returns /reports/receivables-aging /purchase-suggestions /hsn-approvals /users /items/27 /items/28 /quality/1 /quality/1/print /invoices/1; do
  echo "$p → $(curl -s -o /dev/null -w '%{http_code}' -b $J3 $BASE$p)"
done
