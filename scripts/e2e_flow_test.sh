#!/usr/bin/env bash
# End-to-end test of the UTech assignment + PDF-upload flow in Lastrivon ERP
set -e
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BASE="${BASE:-http://localhost:3000}"
: "${ADMIN_PW:?Set ADMIN_PW}" "${PE_PW:?Set PE_PW}" "${DH_PW:?Set DH_PW}" "${OP_PW:?Set OP_PW}"
J=/tmp/e2e
rm -rf $J && mkdir -p $J

login() { # email password jarfile
  curl -s -c "$J/$3" -X POST $BASE/api/auth/login -H 'content-type: application/json' \
    -d "{\"email\":\"$1\",\"password\":\"$2\"}" | head -c 120; echo;
}

echo "── 1. logins"
login pe.rahul@shreeforge.example.com "$PE_PW" pe.jar
login dh.suresh@shreeforge.example.com "$DH_PW" dh.jar
login op.kiran@shreeforge.example.com "$OP_PW" op.jar
login admin@shreeforge.example.com "$ADMIN_PW" admin.jar

echo "── 2. PE uploads a PDF on jobcard 9 (multipart, category ASSEMBLY)"
PDF=$(ls "$ROOT_DIR/lastrivon-erp/prisma/fixtures/uploads"/*.pdf | head -1)
curl -s -b $J/pe.jar -X POST $BASE/api/attachments/JOBCARD/9 \
  -F "category=ASSEMBLY" -F "files=@$PDF" | head -c 300; echo

echo "── 3. list attachments for jobcard 9"
curl -s -b $J/pe.jar $BASE/api/attachments/JOBCARD/9 | python3 -c "
import json,sys
d=json.load(sys.stdin)
for a in d: print(' ATT', a['id'], a['filename'][:44], a['category'], 'assignments:', len(a['assignments']))
"

echo "── 4. PE assigns the new drawing to Department Head Suresh (id 5)"
ATTID=$(curl -s -b $J/pe.jar $BASE/api/attachments/JOBCARD/9 | python3 -c "import json,sys; print(json.load(sys.stdin)[0]['id'])")
curl -s -b $J/pe.jar -X POST $BASE/api/assignments -H 'content-type: application/json' \
  -d "{\"attachmentId\":$ATTID,\"assignedToId\":5,\"instructions\":\"Plan flange DN80 machining\",\"priority\":\"HIGH\",\"pageNumbers\":[1,2]}" | head -c 200; echo

echo "── 5. PE tries to assign to OPERATOR Kiran directly (must be 403)"
curl -s -b $J/pe.jar -X POST $BASE/api/assignments -H 'content-type: application/json' \
  -d "{\"attachmentId\":$ATTID,\"assignedToId\":8}" | head -c 160; echo

echo "── 6. DH Suresh delegates the same drawing to operator Ganesh (id 7, page 2)"
curl -s -b $J/dh.jar -X POST $BASE/api/assignments -H 'content-type: application/json' \
  -d "{\"attachmentId\":$ATTID,\"assignedToId\":7,\"instructions\":\"Sheet 2 face turning\",\"pageNumbers\":[2]}" | head -c 200; echo

echo "── 7. Operator Kiran tries to see jobcard 9 attachments (unassigned → 403)"
curl -s -b $J/op.jar $BASE/api/attachments/JOBCARD/9 | head -c 160; echo

echo "── 8. Ganesh starts + completes his assignment"
ASG=$(curl -s -b $J/dh.jar "$BASE/api/assignments" | python3 -c "
import json,sys
for a in json.load(sys.stdin):
  if a['assignedTo']['id']==7 and a['status']=='ASSIGNED': print(a['id']); break")
echo "   assignment id: $ASG"
curl -s -b $J/op.jar -X POST $BASE/api/assignments/$ASG/start -H 'content-type: application/json' -d '{}' | head -c 120; echo
login op.ganesh@shreeforge.example.com "$OP_PW" ganesh.jar
curl -s -b $J/ganesh.jar -X POST $BASE/api/assignments/$ASG/start -H 'content-type: application/json' -d '{}' | head -c 120; echo
curl -s -b $J/ganesh.jar -X POST $BASE/api/assignments/$ASG/complete -H 'content-type: application/json' -d '{"completionRemarks":"Sheet 2 done, 10 pcs"}' | head -c 160; echo

echo "── 9. download the PDF and verify bytes"
curl -s -b $J/ganesh.jar "$BASE/api/attachments/file/$ATTID?dl=1" -o /tmp/dl.pdf
head -c 8 /tmp/dl.pdf; echo " ($(stat -c%s /tmp/dl.pdf) bytes)"

echo "── 10. operator progress: checklist + workStatus on jobcard 7"
curl -s -b $J/ganesh.jar -X POST $BASE/api/jobcards/7/progress -H 'content-type: application/json' \
  -d '{"workStatus":"TESTING","checklist":[{"key":"material","label":"Material Ready","done":true},{"key":"drawing","label":"Drawing Approved","done":true},{"key":"production","label":"Production Started","done":true},{"key":"quality","label":"Quality Check Done","done":false},{"key":"packing","label":"Packing Done","done":false},{"key":"dispatch","label":"Dispatched","done":false}]}' | head -c 160; echo

echo "── 11. jobcard 7 complete must be blocked (open assignments)"
curl -s -b $J/pe.jar -X POST $BASE/api/jobcards/7/complete -H 'content-type: application/json' -d '{}' | head -c 300; echo

echo "── 12. delete blocked while assignments open"
curl -s -b $J/admin.jar -X DELETE $BASE/api/attachments/file/$ATTID | head -c 200; echo

echo "── 13. role dashboards render"
for p in /my-work /my-projects /department /departments /jobcards/7 /jobcards/9; do
  code=$(curl -s -b $J/pe.jar -o /dev/null -w "%{http_code}" $BASE$p)
  echo " PE $p → $code"
done
for p in /my-work /jobcards/7; do
  code=$(curl -s -b $J/ganesh.jar -o /dev/null -w "%{http_code}" $BASE$p)
  echo " OP $p → $code"
done
echo "e2e done"
