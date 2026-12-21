#!/usr/bin/env bash
# Tests for check-connector-proto.sh against local copies (no network).
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
check="$here/check-connector-proto.sh"
real_worker="$here/../worker/internal/proto/connector.proto"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

fail=0
last_out=""

# expect NAME WANT_EXIT SDK [WORKER]: run the check and compare its exit code.
expect() {
  local name="$1" want="$2" sdk="$3" base="${4:-$real_worker}" out got
  set +e
  out=$(WORKER_PROTO="$base" bash "$check" "$sdk" 2>&1)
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

# A sed/perl edit that silently matches nothing would leave the fixture equal
# to its base and turn an "exit 1" case into a no-op: stop the suite instead.
changed() {
  local base="$1" fixture="$2"
  if cmp -s "$base" "$fixture"; then
    echo "BROKEN TEST: $fixture is identical to $base; the edit matched nothing" >&2
    exit 1
  fi
}

# mutate NAME BASE SED_SCRIPT: write $tmp/NAME.proto = BASE edited by sed.
mutate() {
  sed -e "$3" "$2" >"$tmp/$1.proto"
  changed "$2" "$tmp/$1.proto"
}

expect "identical copy" 0 "$real_worker"

cp "$real_worker" "$tmp/comments.proto"
sed -i -e 's|^message Finding {|// moved comment\nmessage Finding { /* inline */|' \
  -e 's|string fingerprint = 33;|string   fingerprint=33; // dedupe key|' "$tmp/comments.proto"
changed "$real_worker" "$tmp/comments.proto"
expect "comment and whitespace change" 0 "$tmp/comments.proto"

# Top-level declarations in another order (the SDK puts Result after Finding).
perl -0777 -pe 's/(message Result \{.*?\}\n)(.*?)(message Done)/$2$1\n$3/s' "$real_worker" >"$tmp/moved.proto"
changed "$real_worker" "$tmp/moved.proto"
expect "top-level declaration order" 0 "$tmp/moved.proto"

mutate renumbered "$real_worker" 's/string fingerprint = 33;/string fingerprint = 35;/'
expect "field number change" 1 "$tmp/renumbered.proto"
if ! grep -q '^[-+].*fingerprint = 35' <<<"$last_out"; then
  echo "FAIL field number change: diff does not show the changed field" >&2
  echo "$last_out" >&2
  fail=1
fi

mutate retyped "$real_worker" 's/string fingerprint = 33;/bytes fingerprint = 33;/'
expect "field type change" 1 "$tmp/retyped.proto"

mutate renamed "$real_worker" 's/string fingerprint = 33;/string finger_print = 33;/'
expect "field name change" 1 "$tmp/renamed.proto"

mutate dropped "$real_worker" '/string data = 34;/d'
expect "missing field" 1 "$tmp/dropped.proto"

# oneof: a member renumbered, and a member moved out of the oneof.
mutate oneof-number "$real_worker" 's/Cancel cancel = 3;/Cancel cancel = 4;/'
expect "oneof member number change" 1 "$tmp/oneof-number.proto"
perl -0777 -pe 's/(\n\s*Done done = 3;)(\n\s*\})/$2$1/' "$real_worker" >"$tmp/oneof-out.proto"
changed "$real_worker" "$tmp/oneof-out.proto"
expect "field moved out of a oneof" 1 "$tmp/oneof-out.proto"

# rpc: streaming dropped on one side, method renamed.
mutate rpc-stream "$real_worker" 's/returns (stream WorkerMessage)/returns (WorkerMessage)/'
expect "rpc streaming change" 1 "$tmp/rpc-stream.proto"
mutate rpc-name "$real_worker" 's/rpc Connect(/rpc Open(/'
expect "rpc name change" 1 "$tmp/rpc-name.proto"

# The real proto has no enum or nested message; check them on a synthetic base.
cat >"$tmp/synthetic.proto" <<'EOF'
syntax = "proto3";
package demo;
option go_package = 'demo//v1';

enum Severity {
  SEVERITY_UNSPECIFIED = 0;
  SEVERITY_LOW = 1;
  SEVERITY_HIGH = 2;
}

message Outer {
  message Inner {
    string name = 1;
    Severity severity = 2;
  }
  repeated Inner items = 1;
  string label = 2 [json_name = "a , b"];
}
EOF
synthetic="$tmp/synthetic.proto"

perl -0777 -pe 's/(enum Severity \{.*?\}\n)\n(message Outer \{.*\}\n)/$2\n$1/s' "$synthetic" >"$tmp/enum-moved.proto"
changed "$synthetic" "$tmp/enum-moved.proto"
expect "top-level enum order" 0 "$tmp/enum-moved.proto" "$synthetic"

mutate enum-value "$synthetic" 's/SEVERITY_HIGH = 2;/SEVERITY_HIGH = 3;/'
expect "enum value number change" 1 "$tmp/enum-value.proto" "$synthetic"

mutate enum-dropped "$synthetic" '/SEVERITY_LOW = 1;/d'
expect "enum value removed" 1 "$tmp/enum-dropped.proto" "$synthetic"

mutate nested-number "$synthetic" 's/Severity severity = 2;/Severity severity = 3;/'
expect "nested message field number change" 1 "$tmp/nested-number.proto" "$synthetic"

mutate nested-type "$synthetic" 's/    string name = 1;/    bytes name = 1;/'
expect "nested message field type change" 1 "$tmp/nested-type.proto" "$synthetic"

# String literals: a `//` inside single quotes is not a comment, and spacing
# inside a literal is part of its value.
mutate single-quoted "$synthetic" "s|'demo//v1'|'demo//v2'|"
expect "change after // in a single-quoted string" 1 "$tmp/single-quoted.proto" "$synthetic"

mutate string-spacing "$synthetic" 's/"a , b"/"a, b"/'
expect "spacing inside a string literal" 1 "$tmp/string-spacing.proto" "$synthetic"

expect "missing SDK file" 2 "$tmp/does-not-exist.proto"

# diff failing (exit 2) is an error, not drift.
mkdir "$tmp/bin"
printf '#!/bin/sh\nexit 2\n' >"$tmp/bin/diff"
chmod +x "$tmp/bin/diff"
set +e
out=$(PATH="$tmp/bin:$PATH" bash "$check" "$real_worker" 2>&1)
got=$?
set -e
if [ "$got" -eq 2 ] && ! grep -q drifted <<<"$out"; then
  echo "PASS diff failure is an error (exit $got)"
else
  echo "FAIL diff failure: want exit 2 without a drift message, got $got" >&2
  echo "$out" >&2
  fail=1
fi

exit "$fail"
