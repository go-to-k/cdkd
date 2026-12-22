#!/usr/bin/env bash

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${REPO_ROOT}"

log() {
  printf '[verify-bc] %s\n' "$*" >&2
}

fail() {
  printf '[verify-bc] FAIL: %s\n' "$*" >&2
  exit 1
}

assert_grep() {
  local desc="$1" file="$2" pattern="$3" mode="${4:--F}"
  log "  - ${desc}"
  if ! grep -q "${mode}" -- "${pattern}" "${file}"; then
    fail "${desc} (file: ${file}, pattern: ${pattern})"
  fi
}

refute_grep() {
  local desc="$1" file="$2" pattern="$3" mode="${4:--F}"
  log "  - ${desc}"
  if grep -q "${mode}" -- "${pattern}" "${file}"; then
    fail "${desc} (file: ${file}, pattern: ${pattern} should NOT be present)"
  fi
}

verify_pr4() {
  log "PR-4: default state bucket name (region-free)"

  local cfg="${REPO_ROOT}/src/cli/config-loader.ts"
  local boot="${REPO_ROOT}/src/cli/commands/bootstrap.ts"

  assert_grep \
    "getDefaultStateBucketName has region-free signature" \
    "${cfg}" \
    'export function getDefaultStateBucketName(accountId: string): string'

  assert_grep \
    "getDefaultStateBucketName returns the region-free template" \
    "${cfg}" \
    'return `cdkd-state-${accountId}`'

  # No file-wide refute_grep: the legacy helper validly uses the region-suffixed template.
  if ! awk '
    /export function getDefaultStateBucketName/ {found=NR; next}
    found && NR<=found+2 && /return `cdkd-state-\${accountId}`/ {print "ok"; exit}
  ' "${cfg}" | grep -q ok; then
    fail "getDefaultStateBucketName body is not the region-free template"
  fi
  log "  - getDefaultStateBucketName body is the region-free template"

  assert_grep \
    "getLegacyStateBucketName is exported with the pre-v0.8 signature" \
    "${cfg}" \
    'export function getLegacyStateBucketName(accountId: string, region: string): string'

  assert_grep \
    "getLegacyStateBucketName returns the legacy region-suffixed template" \
    "${cfg}" \
    'return `cdkd-state-${accountId}-${region}`'

  assert_grep \
    "config-loader carries the BC removal TODO marker" \
    "${cfg}" \
    'TODO(remove-bc-after-1.x)'

  assert_grep \
    "bootstrap help text references the region-free default" \
    "${boot}" \
    'cdkd-state-{accountId})'

  refute_grep \
    "bootstrap help text no longer advertises the legacy region-suffixed default" \
    "${boot}" \
    'cdkd-state-{accountId}-{region})'

  assert_grep \
    "bootstrap calls getDefaultStateBucketName with a single arg" \
    "${boot}" \
    'getDefaultStateBucketName(accountId);'

  log "PR-4: PASS"
}

main() {
  local target="${1:-}"
  if [ -z "${target}" ]; then
    fail "usage: scripts/verify-bc.sh <PR-4|all>"
  fi

  case "${target}" in
    PR-4)
      verify_pr4
      ;;
    all)
      verify_pr4
      ;;
    *)
      fail "unknown target '${target}' (expected: PR-4 | all)"
      ;;
  esac
}

main "$@"
