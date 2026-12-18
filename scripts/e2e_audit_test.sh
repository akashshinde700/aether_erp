#!/usr/bin/env bash
# E2E: deep-audit features — dispatch lifecycle, expenses GL, payment allocations, RBAC gates
set -e
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BASE="${BASE:-http://localhost:3000}"
DB_PATH="${DB_PATH:-$ROOT_DIR/lastrivon-erp/prisma/dev.db}"
: "${ADMIN_PW:?Set ADMIN_PW}" "${PE_PW:?Set PE_PW}" "${OP_PW:?Set OP_PW}" "${STAFF_PW:?Set STAFF_PW}"
J=/tmp/e2e2; rm -rf $J; mkdir -p $J
login() { curl -s -c "$J/$3" -X POST $BASE/api/auth/login -H 'content-type: application/json' -d "{\"email\":\"$1\",\"password\":\"$2\"}" >/dev/null; }

login admin@shreeforge.example.com "$ADMIN_PW" admin.jar
login pe.rahul@shreeforge.example.com "$PE_PW" pe.jar
login op.kiran@shreeforge.example.com "$OP_PW" op.jar
login staff@shreeforge.example.com "$STAFF_PW" staff.jar

echo "── 1. RBAC: operator blocked from invoices list (403)"
curl -s -b $J/op.jar $BASE/api/invoices | head -c 120; echo
echo "── 2. RBAC: operator blocked from creating an invoice (403)"
curl -s -b $J/op.jar -X POST $BASE/api/invoices -H 'content-type: application/json' -d '{"partyId":1,"date":"2026-12-17","lines":[]}' | head -c 120; echo
echo "── 3. RBAC: operator reads items (allowed per UTech operator item.read)"
curl -s -b $J/op.jar $BASE/api/items | head -c 60; echo
echo "── 4. RBAC: PE reads invoices (UTech invoice.read)"
curl -s -b $J/pe.jar $BASE/api/invoices | head -c 60; echo
echo "── 5. RBAC: staff cannot create users"
curl -s -b $J/staff.jar -X POST $BASE/api/users -H 'content-type: application/json' -d '{"email":"x@x.com","name":"X"}' | head -c 100; echo
echo "── 6. operator jobcard list is row-scoped"
curl -s -b $J/op.jar $BASE/api/jobcards | python3 -c "
import json,sys; d=json.load(sys.stdin)
print('   jobcards visible to operator kiran:', [j['number'] for j in d])"

echo "── 7. expense create (GL journal must follow)"
curl -s -b $J/admin.jar -X POST $BASE/api/expenses -H 'content-type: application/json' \
  -d '{"date":"2026-12-15","category":"Travel","description":"E2E audit test travel","amount":1500,"taxAmount":0,"paymentMode":"CASH","reference":"E2E"}' | head -c 80; echo
echo "── 8. expense list"
curl -s -b $J/admin.jar $BASE/api/expenses | python3 -c "
import json,sys; d=json.load(sys.stdin)
print('   expenses:', len(d), '| last:', d[0]['number'], d[0]['category'], d[0]['amount'])"

echo "── 9. payment with allocations across 2 invoices"
curl -s -b $J/admin.jar $BASE/api/payments -H 'content-type: application/json' -X POST \
  -d '{"date":"2026-12-16","direction":"RECEIPT","partyId":5,"mode":"BANK","reference":"E2E-ALLOC","allocations":[{"invoiceId":16,"amount":1000}]}' | head -c 120; echo
echo "── 9b. allocation exceeding outstanding must be rejected"
curl -s -b $J/admin.jar $BASE/api/payments -H 'content-type: application/json' -X POST \
  -d '{"date":"2026-12-16","direction":"RECEIPT","partyId":5,"mode":"BANK","allocations":[{"invoiceId":16,"amount":999999}]}' | head -c 160; echo

echo "── 10. dispatch: create → dispatch → deliver → cancel(restores stock)"
# pick a finished item + customer
ITEM=$(curl -s -b $J/admin.jar $BASE/api/items | python3 -c "
import json,sys
for i in json.load(sys.stdin):
  if i['type']=='FINISHED': print(i['id']); break")
echo "   item: $ITEM"
DC=$(curl -s -b $J/admin.jar -X POST $BASE/api/dispatch -H 'content-type: application/json' \
  -d "{\"date\":\"2026-12-17\",\"partyId\":1,\"invoiceId\":1,\"vehicleNo\":\"MH14 E2E\",\"driverName\":\"E2E Driver\",\"lines\":[{\"itemId\":$ITEM,\"qty\":1}]}")
echo "   create: $(echo $DC | head -c 60)"
DCID=$(echo $DC | python3 -c "import json,sys; print(json.load(sys.stdin)['id'])")
echo "── 10b. dispatch exceeds invoice → guard must reject"
curl -s -b $J/admin.jar -X POST $BASE/api/dispatch -H 'content-type: application/json' \
  -d "{\"date\":\"2026-12-17\",\"partyId\":1,\"invoiceId\":1,\"lines\":[{\"itemId\":$ITEM,\"qty\":9999}]}" | head -c 200; echo
echo "── 10c. dispatch the challan"
curl -s -b $J/admin.jar -X POST $BASE/api/dispatch/$DCID/dispatch -H 'content-type: application/json' -d '{}' | head -c 60; echo
echo "── 10d. mark delivered"
curl -s -b $J/admin.jar -X POST $BASE/api/dispatch/$DCID/deliver -H 'content-type: application/json' -d '{}' | head -c 60; echo
echo "── 10e. wrong transition delivered→delivered must fail"
curl -s -b $J/admin.jar -X POST $BASE/api/dispatch/$DCID/deliver -H 'content-type: application/json' -d '{}' | head -c 120; echo

echo "── 11. dispatch cancel restores stock (create+dispatch+cancel, then check balance math)"
DC2=$(curl -s -b $J/admin.jar -X POST $BASE/api/dispatch -H 'content-type: application/json' \
  -d "{\"date\":\"2026-12-17\",\"partyId\":1,\"lines\":[{\"itemId\":$ITEM,\"qty\":2}]}")
DC2ID=$(echo $DC2 | python3 -c "import json,sys; print(json.load(sys.stdin)['id'])")
curl -s -b $J/admin.jar -X POST $BASE/api/dispatch/$DC2ID/dispatch -H 'content-type: application/json' -d '{}' >/dev/null
BAL_BEFORE=$(python3 -c "
import sqlite3
c=sqlite3.connect('$DB_PATH')
print(c.execute('select coalesce(sum(qtyIn),0)-coalesce(sum(qtyOut),0) from StockLedger where itemId=?', ($ITEM,)).fetchone()[0])")
curl -s -b $J/admin.jar -X POST $BASE/api/dispatch/$DC2ID/cancel -H 'content-type: application/json' -d '{}' | head -c 40; echo
BAL_AFTER=$(python3 -c "
import sqlite3
c=sqlite3.connect('$DB_PATH')
print(c.execute('select coalesce(sum(qtyIn),0)-coalesce(sum(qtyOut),0) from StockLedger where itemId=?', ($ITEM,)).fetchone()[0])")
echo "   balance before-cancel=$BAL_BEFORE after-cancel=$BAL_AFTER (must be equal: cancel restores 2)"

echo "── 12. trial balance / pnl / party ledger / scheduling / approvals pages"
for p in /reports/trial-balance /reports/pnl /reports/party-ledger /scheduling /approvals /users /expenses; do
  echo " admin $p → $(curl -s -b $J/admin.jar -o /dev/null -w '%{http_code}' $BASE$p)"
done
echo " op /scheduling → $(curl -s -b $J/op.jar -o /dev/null -w '%{http_code}' $BASE/scheduling)"
echo " op /approvals → $(curl -s -b $J/op.jar -o /dev/null -w '%{http_code}' $BASE/approvals)"
echo "e2e2 done"
