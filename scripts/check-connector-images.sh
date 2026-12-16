#!/usr/bin/env bash
# Fails when an image named in the connector manifest is not in its registry.
# Core installs connectors from this manifest, so a release that points at an
# unpublished image leaves every worker failing to pull it.
set -euo pipefail

manifest="${1:-core-api/resources/connectors/manifest.json}"

mapfile -t images < <(jq -r '[.. | objects | .image? | strings] | unique[]' "$manifest")
if [ "${#images[@]}" -eq 0 ]; then
  echo "no images found in $manifest" >&2
  exit 1
fi

# A transient registry error must not block a release, so retry before
# reporting an image missing.
inspect() {
  local attempt
  for attempt in 1 2 3; do
    if out=$(docker manifest inspect "$1" 2>&1 >/dev/null); then
      return 0
    fi
    [ "$attempt" -lt 3 ] && sleep $((attempt * 5))
  done
  return 1
}

missing=0
for image in "${images[@]}"; do
  if inspect "$image"; then
    echo "ok       $image"
  else
    echo "missing  $image: $out" >&2
    missing=1
  fi
done
exit "$missing"
