#!/usr/bin/env bash
# Fails when the TypeORM entities describe a different schema than the one the
# migrations build. Drift makes every `task migration:generate` emit unrelated
# DROP/ADD statements that a reviewer has to strip by hand (#980).
#
# Runs every migration against the database named by POSTGRES_HOST/PORT/
# USERNAME/PASSWORD/DB, then asks TypeORM for a migration. Any generated file
# is printed, deleted and reported as drift. Point it at a throwaway database:
# it applies all pending migrations.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
migrations="$root/core-api/src/database/migrations"
name="DriftCheck"

for var in POSTGRES_HOST POSTGRES_PORT POSTGRES_USERNAME POSTGRES_PASSWORD POSTGRES_DB; do
  if [ -z "${!var:-}" ]; then
    echo "$var must be set (throwaway database only)" >&2
    exit 2
  fi
done

cd "$root"

task migration:run

before="$(mktemp)"
trap 'rm -f "$before"' EXIT
ls "$migrations" >"$before"

# TypeORM exits non-zero when there is nothing to generate, so the exit code
# alone cannot tell drift from a clean schema: look at the files and output.
set +e
output="$(task migration:generate name="$name" 2>&1)"
set -e

generated="$(ls "$migrations" | grep -vxFf "$before" || true)"
if [ -n "$generated" ]; then
  echo "Entities drift from the migrated schema. TypeORM generated:" >&2
  while IFS= read -r file; do
    sed -n '/async up/,/async down/p' "$migrations/$file" >&2
    rm -f "$migrations/$file"
  done <<<"$generated"
  echo "Align the entity decorators with the migrations (names, nullability, defaults; synchronize: false for indexes TypeORM cannot express)." >&2
  exit 1
fi

if ! grep -q "No changes in database schema were found" <<<"$output"; then
  echo "$output" >&2
  echo "migration:generate failed without producing a file" >&2
  exit 1
fi

echo "No drift: entities match the migrated schema."
