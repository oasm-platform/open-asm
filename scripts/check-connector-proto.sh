#!/usr/bin/env bash
# Fails when the worker's connector.proto and the oasm-connectors SDK copy
# disagree on the wire contract: messages, fields, numbers, types, services.
# Connectors are built against the SDK copy, so a silent drift corrupts or
# drops fields between a connector and the worker.
#
# Usage: check-connector-proto.sh [SDK_PROTO_PATH]
#   SDK_PROTO_PATH  local SDK copy (default: fetch SDK_PROTO_URL)
#   WORKER_PROTO    worker copy (default: worker/internal/proto/connector.proto)
#   SDK_PROTO_URL   raw URL of the SDK copy on oasm-connectors main
#
# Exit: 0 in parity, 1 drift (unified diff on stdout), 2 usage/fetch error.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
worker="${WORKER_PROTO:-$root/worker/internal/proto/connector.proto}"
url="${SDK_PROTO_URL:-https://raw.githubusercontent.com/oasm-platform/oasm-connectors/main/sdk/proto/connector.proto}"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

if [ $# -ge 1 ]; then
  sdk="$1"
  if [ ! -f "$sdk" ]; then
    echo "SDK proto not found: $sdk" >&2
    exit 2
  fi
else
  sdk="$tmp/sdk.proto"
  if ! curl -fsSL --retry 3 --retry-all-errors --retry-delay 5 -o "$sdk" "$url"; then
    echo "failed to fetch SDK proto from $url" >&2
    exit 2
  fi
fi
if [ ! -f "$worker" ]; then
  echo "worker proto not found: $worker" >&2
  exit 2
fi

# Canonical form: comments dropped, one statement per line, top-level
# declarations sorted. Declaration order and the position of `option` lines
# differ between the two copies today and do not affect the wire format;
# field order inside a message is kept as written. String literals (either
# quote) are set aside first, so a `//` or spacing inside one is compared
# verbatim rather than stripped or re-spaced.
normalise() {
  perl -0777 -ne '
    my @strings;
    s{("(?:\\.|[^"\\\n])*"|\x27(?:\\.|[^\x27\\\n])*\x27)|//[^\n]*|/\*.*?\*/}{
      defined $1 ? do { push @strings, $1; "\0" . $#strings . "\0" } : " "
    }gse;
    s/\s+/ /g;
    s/\s*([{};=<>,()])\s*/$1/g;
    s/=/ = /g;
    s/,/, /g;
    s/\{/ {/g;
    s/([{};])/$1\n/g;
    my ($depth, $chunk, @chunks) = (0, "");
    for my $line (split /\n/) {
      $line =~ s/^ +| +$//g;
      next if $line eq "";
      my $indent = "  " x ($line eq "}" ? $depth - 1 : $depth);
      $depth++ if $line =~ /\{$/;
      $depth-- if $line eq "}";
      $line =~ s/\0(\d+)\0/$strings[$1]/g;
      $chunk .= $indent . $line . "\n";
      if ($depth == 0) { push @chunks, $chunk; $chunk = ""; }
    }
    push @chunks, $chunk if $chunk ne "";
    print sort @chunks;
  ' "$1"
}

if ! normalise "$worker" >"$tmp/worker.norm" || ! normalise "$sdk" >"$tmp/sdk.norm"; then
  echo "failed to read or normalise the proto files" >&2
  exit 2
fi

# diff exits 1 on a difference and 2 on its own failure; only 1 is drift.
set +e
diff -u --label "worker: ${worker#"$root"/}" --label "sdk: ${1:-$url}" \
  "$tmp/worker.norm" "$tmp/sdk.norm"
rc=$?
set -e
case "$rc" in
  0)
    echo "connector.proto in parity with the SDK"
    exit 0
    ;;
  1)
    echo "connector.proto drifted from the SDK copy; update both together" >&2
    exit 1
    ;;
  *)
    echo "diff failed (exit $rc); cannot tell whether the protos match" >&2
    exit 2
    ;;
esac
