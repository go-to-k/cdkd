#!/usr/bin/env bash
# Remove a DataSync object storage location's write-only Subdirectory through
# Cloud Control: the deploy completes, the patch omits the key, and AWS keeps
# the subdirectory, as CloudFormation does (#8040 batch 11).
set -euo pipefail

# --- issue #1097 pattern 2: strict gone-probe helpers -----------------------
# A destroy/leak assertion must distinguish "not found" from any other probe
# failure (throttle, auth, network); a blind `if aws ...; then` reads ANY
# failure as "gone" and silently passes the leak check.
# gone_probe returns 0 when the probe fails with a not-found error (resource
# confirmed gone), 1 when the probe succeeds (resource still exists), and
# hard-FAILs the run on any other probe failure (undetermined result).
# The first-arg guard catches a forgotten assert_gone description: without it,
# `assert_gone aws ...` would exec `lambda get-function ...` and the shell's
# "command not found" error would match the signature -- a silent pass.
gone_probe() { # usage: gone_probe aws <service> <read-verb> [args...]
  [ "${1:-}" = "aws" ] || { echo "FAIL: gone_probe: probe must start with aws (got: ${1:-<empty>})" >&2; exit 1; }
  local out
  if out="$("$@" 2>&1)"; then
    return 1
  fi
  if ! grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${out}"; then
    echo "FAIL: gone-probe undetermined ($*): ${out}" >&2
    exit 1
  fi
  return 0
}
assert_gone() { # usage: assert_gone "<leak description>" aws <service> <read-verb> [args...]
  local desc="$1"
  shift
  if ! gone_probe "$@"; then
    echo "FAIL: ${desc}" >&2
    exit 1
  fi
}
# ---------------------------------------------------------------------------

cd "$(dirname "$0")"
# shellcheck source=../s3-versions.sh
source ../s3-versions.sh
BASE="CdkdCcDatasyncObjectStorageSubdirectoryExample"
REGION="${AWS_REGION:-us-east-1}"
LOCAL_DIST="$(cd ../../../dist && pwd)/cli.js"
: "${STATE_BUCKET:?Set STATE_BUCKET to the integration state bucket}"
RUN="$(node -p "require('node:crypto').randomBytes(8).toString('hex')")"
export CDKD_INTEG_RUN_ID="${RUN}"
STACK="${BASE}-${RUN}"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
STATE_KEY="${STATE_PREFIX}state.json"
LOCK_KEY="${STATE_PREFIX}lock.json"

echo "==> Testing ${STACK} with state prefix ${STATE_PREFIX}"
test -f "${LOCAL_DIST}"
unset CDKD_TEST_REMOVAL CDKD_TEST_FAIL

assert_empty() {
  assert_gone "state still present" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
  assert_gone "lock still present" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${LOCK_KEY}"
  assert_gone "rollback journal still present" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_PREFIX}rollback-journal.json"
}

# Never tear down another run or purge the evidence from a failed recovery.
cleanup() {
  local destroy_rc=0
  trap - EXIT INT TERM
  if [ "${STACK_PHASE}" = before ]; then
    assert_empty
    return
  fi
  if ! (gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${LOCK_KEY}"); then
    echo "WARN: lock present or unreadable, preserving ${STATE_PREFIX}" >&2
    return 1
  fi
  if [ "${STACK_PHASE}" = active ]; then
    if ! (gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"); then
      set +e
      node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --stack-region "${REGION}" --yes
      destroy_rc=$?
      set -e
    fi
  fi
  if [ "${destroy_rc}" -eq 0 ]; then
    assert_empty
    s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" noncurrent
  else
    return "${destroy_rc}"
  fi
}

deploy() {
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes "$@"
}

# The location's identifiers from state, with its route.
inspect() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - |
    jq -ce '.resources.Loc | {arn:.physicalId,route:.provisionedBy} |
      select(.arn | type == "string" and startswith("arn:"))'
}

location_uri() {
  aws datasync describe-location-object-storage --region "${REGION}" --location-arn "$1" \
    --query LocationUri --output text
}

STACK_PHASE=before
cleanup
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}"
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM
STACK_PHASE=active
WORK="$(mktemp -d)"

echo "==> Phase 1: deploy the location with Subdirectory"
deploy
BEFORE="$(inspect)"
jq -e '.route == "cc-api"' <<<"${BEFORE}"
ARN="$(jq -r .arn <<<"${BEFORE}")"
URI1="$(location_uri "${ARN}")"
case "${URI1}" in
  */cdkd-integ-bucket/cdkd-sub/) echo "    OK: ${URI1}" ;;
  *) echo "FAIL: phase 1 LocationUri is '${URI1}', expected the subdirectory" >&2; exit 1 ;;
esac

echo "==> Phase 1b: remove Subdirectory beside a failing queue: the rollback reverts it"
if CDKD_TEST_REMOVAL=true CDKD_TEST_FAIL=true deploy >"${WORK}/rollback.log" 2>&1; then
  cat "${WORK}/rollback.log" >&2
  echo "FAIL: phase 1b: the deploy succeeded, but the failing queue should have failed it" >&2
  exit 1
fi
RB_PLAIN="$(sed 's/\x1b\[[0-9;]*m//g' "${WORK}/rollback.log")"
# Sentinel: the location's update must have run and been reverted, or the
# negative grep below proves nothing.
if ! grep -qE 'Rollback: .*Loc' <<<"${RB_PLAIN}"; then
  printf '%s\n' "${RB_PLAIN}" >&2
  echo "FAIL: phase 1b: no rollback line naming Loc; the arm did not run (or the wording drifted)" >&2
  exit 1
fi
if grep -qF 'Rollback failed for Loc' <<<"${RB_PLAIN}"; then
  printf '%s\n' "${RB_PLAIN}" >&2
  echo "FAIL: phase 1b: the rollback of the omitted Subdirectory removal failed" >&2
  exit 1
fi
if ! grep -qF 'Rollback: Loc restored successfully' <<<"${RB_PLAIN}"; then
  printf '%s\n' "${RB_PLAIN}" >&2
  echo "FAIL: phase 1b: the rollback did not report Loc restored" >&2
  exit 1
fi
RB="$(inspect)"
test "$(jq -r .arn <<<"${RB}")" = "${ARN}" || { echo "FAIL: phase 1b replaced the location" >&2; exit 1; }
test "$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '.resources.Loc.properties.Subdirectory')" = /cdkd-sub ||
  { echo "FAIL: phase 1b: the record does not hold Subdirectory /cdkd-sub after the rollback" >&2; exit 1; }
URI_RB="$(location_uri "${ARN}")"
test "${URI_RB}" = "${URI1}" || { echo "FAIL: phase 1b LocationUri is '${URI_RB}', expected '${URI1}'" >&2; exit 1; }
echo "    OK: rolled back; AWS and the record hold the subdirectory"

echo "==> Phase 2: remove Subdirectory (the write-only removal completes; AWS keeps it)"
if ! CDKD_TEST_REMOVAL=true deploy --verbose >"${WORK}/removal.log" 2>&1; then
  cat "${WORK}/removal.log" >&2
  echo "FAIL: phase 2: the Subdirectory removal did not complete (#8040 batch 11)" >&2
  exit 1
fi
if grep -F 'patch operations for Loc:' "${WORK}/removal.log" | grep -qF '/Subdirectory'; then
  grep -F 'patch operations for Loc:' "${WORK}/removal.log" >&2
  echo "FAIL: phase 2: the Cloud Control patch names Subdirectory; it must omit the key" >&2
  exit 1
fi
AFTER="$(inspect)"
test "$(jq -r .arn <<<"${AFTER}")" = "${ARN}" || { echo "FAIL: phase 2 replaced the location" >&2; exit 1; }
jq -e '.route == "cc-api"' <<<"${AFTER}"
URI2="$(location_uri "${ARN}")"
test "${URI2}" = "${URI1}" || { echo "FAIL: phase 2 LocationUri is '${URI2}', expected '${URI1}' (AWS keeps it under CloudFormation)" >&2; exit 1; }
echo "    OK: AWS keeps ${URI2}"

node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
STACK_PHASE=destroyed
assert_empty
assert_gone "location still present" aws datasync describe-location-object-storage --region "${REGION}" --location-arn "${ARN}"
trap - EXIT INT TERM
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}"
echo "[verify] PASS — removed Subdirectory completed and AWS kept it"
