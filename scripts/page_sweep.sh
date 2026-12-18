#!/usr/bin/env bash
# Full page sweep across roles against a locally running Lastrivon ERP instance.
# Pass demo passwords via env vars (matching prisma/seed.ts) before running:
#   ADMIN_PW=... PE_PW=... DH_PW=... OP_PW=... ./scripts/page_sweep.sh
set -euo pipefail
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BASE="${BASE:-http://localhost:3000}"
: "${ADMIN_PW:?Set ADMIN_PW}"
: "${PE_PW:?Set PE_PW}"
: "${DH_PW:?Set DH_PW}"
: "${OP_PW:?Set OP_PW}"

J="$(mktemp -d /tmp/lastrivon-sweep.XXXXXX)"
trap 'rm -rf "$J"' EXIT
login() {
  curl -sf -c "$J/$3" -X POST "$BASE/api/auth/login" -H 'content-type: application/json' \
    -d "{\"email\":\"$1\",\"password\":\"$2\"}" >/dev/null
}
login admin@shreeforge.example.com "$ADMIN_PW" admin.jar
login pe.rahul@shreeforge.example.com "$PE_PW" pe.jar
login dh.suresh@shreeforge.example.com "$DH_PW" dh.jar
login op.ganesh@shreeforge.example.com "$OP_PW" op.jar

PAGES=$(cd "$ROOT_DIR/lastrivon-erp/src/app/(dashboard)" && \
  find . -name "page.tsx" | sed -e 's|/page.tsx||' -e 's|^\./||' -e 's|^\.$|home|' -e 's|/\[id\]$|/1|')

PASS=0
FAIL=0
FAILS=""
for jar in admin pe dh op; do
  for p in $PAGES; do
    [ -z "$p" ] && continue
    code=$(curl -s -b "$J/$jar.jar" -o /dev/null -w "%{http_code}" --max-time 60 "$BASE/$p")
    case "$jar" in
      admin)
        if [ "$code" = "200" ]; then PASS=$((PASS+1)); else FAIL=$((FAIL+1)); FAILS+="\n$jar /$p -> $code"; fi
        ;;
      pe|dh|op)
        case "$code" in
          200|302|307) PASS=$((PASS+1)) ;;
          *) FAIL=$((FAIL+1)); FAILS+="\n$jar /$p -> $code" ;;
        esac
        ;;
    esac
  done
done
echo "Checked dashboard pages across admin/pe/dh/op: $PASS ok, $FAIL unexpected"
if [ -n "$FAILS" ]; then
  echo -e "$FAILS"
  exit 1
fi
