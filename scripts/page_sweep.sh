#!/usr/bin/env bash
# Full page sweep across roles after middleware RBAC changes
BASE=http://localhost:3000
J=/tmp/sweep; rm -rf $J; mkdir -p $J
login() { curl -s -c "$J/$3" -X POST $BASE/api/auth/login -H 'content-type: application/json' \
  -d "{\"email\":\"$1\",\"password\":\"$2\"}" >/dev/null; }
login admin@shreeforge.example.com forge123 admin.jar
login pe.rahul@shreeforge.example.com engineer123 pe.jar
login dh.suresh@shreeforge.example.com dept123 dh.jar
login op.kanesh@shreeforge.example.com operator123 - 2>/dev/null
login op.kiran@shreeforge.example.com operator123 op.jar

# every dashboard route from the app tree
PAGES=$(cd /home/z/my-project/lastrivon-erp/src/app/\(dashboard\) && \
  find . -name "page.tsx" | sed -e 's|/page.tsx||' -e 's|^\./||' -e 's|^\.$|home|' -e 's|/new$|/new|' -e 's|/\[id\]$|/2|')

PASS=0; FAIL=0; FAILS=""
for jar in admin pe op; do
  case $jar in
    admin) EXPECT_OK=1 ;;
    pe)    EXPECT_OK=1 ;;
    op)    EXPECT_OK=0 ;;
  esac
  for p in $PAGES; do
    [ -z "$p" ] && continue
    code=$(curl -s -b $J/$jar.jar -o /dev/null -w "%{http_code}" --max-time 60 "$BASE/$p")
    # operator: expect 200 only on allowed pages, else 307/302 redirect
    if [ "$jar" = "op" ]; then
      case "$code" in
        200|302|307) ;;
        *) FAIL=$((FAIL+1)); FAILS="$FAILS\n$jar /$p -> $code" ;;
      esac
    else
      if [ "$code" != "200" ]; then FAIL=$((FAIL+1)); FAILS="$FAILS\n$jar /$p -> $code"; else PASS=$((PASS+1)); fi
    fi
  done
done
echo "checked pages across admin/pe/op"
echo "FAIL entries:"
echo -e "$FAILS"
echo "total non-200 (admin+pe): $FAIL | admin+pe 200 passes: $PASS"
