#!/usr/bin/env bash
# Tests for check-connector-proto.sh against local copies (no network).
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
check="$here/check-connector-proto.sh"
worker="$here/../worker/internal/proto/connector.proto"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

fail=0
expect() {
  local name="$1" want="$2" sdk="$3" out got
  set +e
  out=$(bash "$check" "$sdk" 2>&1)
  got=$?
  set -e
  if [ "$got" -eq "$want" ]; then
    echo "PASS $name (exit $got)"
  else
    echo "FAIL $name: want exit $want, got $got" >&2
    echo "$out" >&2
    fail=1
  fi
  last_out="$out"
}

expect "identical copy" 0 "$worker"

cp "$worker" "$tmp/comments.proto"
sed -i -e 's|^message Finding {|// moved comment\nmessage Finding { /* inline */|' \
  -e 's|string fingerprint = 33;|string   fingerprint=33; // dedupe key|' "$tmp/comments.proto"
expect "comment and whitespace change" 0 "$tmp/comments.proto"

# Top-level declarations in another order (the SDK puts Result after Finding).
perl -0777 -pe 's/(message Result \{.*?\}\n)(.*?)(message Done)/$2$1\n$3/s' "$worker" >"$tmp/moved.proto"
expect "top-level declaration order" 0 "$tmp/moved.proto"

sed 's/string fingerprint = 33;/string fingerprint = 35;/' "$worker" >"$tmp/renumbered.proto"
expect "field number change" 1 "$tmp/renumbered.proto"
if ! grep -q '^[-+].*fingerprint = 35' <<<"$last_out"; then
  echo "FAIL field number change: diff does not show the changed field" >&2
  echo "$last_out" >&2
  fail=1
fi

sed 's/string fingerprint = 33;/bytes fingerprint = 33;/' "$worker" >"$tmp/retyped.proto"
expect "field type change" 1 "$tmp/retyped.proto"

sed 's/string fingerprint = 33;/string finger_print = 33;/' "$worker" >"$tmp/renamed.proto"
expect "field name change" 1 "$tmp/renamed.proto"

grep -v 'string data = 34;' "$worker" >"$tmp/dropped.proto"
expect "missing field" 1 "$tmp/dropped.proto"

expect "missing SDK file" 2 "$tmp/does-not-exist.proto"

exit "$fail"
