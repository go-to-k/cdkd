#!/usr/bin/env bash
# Remove an EC2 capacity reservation's EndDateType, then EndDate, through Cloud
# Control: each deploy completes, the second patch omits EndDate, and AWS keeps
# the end date, as CloudFormation does (#8040 batch 11).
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
BASE="CdkdCcCapacityReservationEndDateExample"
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
unset CDKD_TEST_PHASE
# One future end date for every phase of this run (a whole hour, two days out).
export CDKD_TEST_END_DATE="$(node -p "new Date(Math.ceil(Date.now() / 3600e3) * 3600e3 + 2 * 86400e3).toISOString().replace('.000Z', 'Z')")"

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

inspect() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - |
    jq -ce '.resources.Reservation | {id:.physicalId,route:.provisionedBy} |
      select(.id | type == "string" and startswith("cr-"))'
}

# State, end date type and end date (epoch seconds) of the reservation.
live() {
  aws ec2 describe-capacity-reservations --region "${REGION}" --capacity-reservation-ids "$1" --output json |
    jq -ce '.CapacityReservations | select(length == 1) | .[0] |
      {state:.State,type:.EndDateType,end:(.EndDate // null | if . == null then null else (sub("\\.[0-9]+";"") | sub("\\+00:00$";"Z") | fromdateiso8601) end)}'
}

STACK_PHASE=before
cleanup
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}"
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM
STACK_PHASE=active
WORK="$(mktemp -d)"
WANT_END="$(node -p "Math.floor(Date.parse(process.env.CDKD_TEST_END_DATE) / 1000)")"

echo "==> Phase 1: a limited reservation ending at ${CDKD_TEST_END_DATE}"
CDKD_TEST_PHASE=1 deploy
BEFORE="$(inspect)"
jq -e '.route == "cc-api"' <<<"${BEFORE}"
ID="$(jq -r .id <<<"${BEFORE}")"
LIVE1="$(live "${ID}")"
jq -e --argjson end "${WANT_END}" '.state == "active" and .type == "limited" and .end == $end' <<<"${LIVE1}" ||
  { echo "FAIL: phase 1 reservation is ${LIVE1}" >&2; exit 1; }

echo "==> Phase 2: remove EndDateType (kept by AWS, as under CloudFormation)"
CDKD_TEST_PHASE=2 deploy
test "$(jq -r .id <<<"$(inspect)")" = "${ID}" || { echo "FAIL: phase 2 replaced the reservation" >&2; exit 1; }
jq -e --argjson end "${WANT_END}" '.type == "limited" and .end == $end' <<<"$(live "${ID}")"

echo "==> Phase 3: remove EndDate with EndDateType undeclared (completes; AWS keeps it)"
if ! CDKD_TEST_PHASE=3 deploy --verbose >"${WORK}/removal.log" 2>&1; then
  cat "${WORK}/removal.log" >&2
  echo "FAIL: phase 3: the EndDate removal did not complete (#8040 batch 11)" >&2
  exit 1
fi
if grep -F 'patch operations for Reservation:' "${WORK}/removal.log" | grep -qF '/EndDate"'; then
  grep -F 'patch operations for Reservation:' "${WORK}/removal.log" >&2
  echo "FAIL: phase 3: the Cloud Control patch names EndDate; it must omit the key" >&2
  exit 1
fi
AFTER="$(inspect)"
test "$(jq -r .id <<<"${AFTER}")" = "${ID}" || { echo "FAIL: phase 3 replaced the reservation" >&2; exit 1; }
jq -e '.route == "cc-api"' <<<"${AFTER}"
LIVE3="$(live "${ID}")"
jq -e --argjson end "${WANT_END}" '.state == "active" and .type == "limited" and .end == $end' <<<"${LIVE3}" ||
  { echo "FAIL: phase 3 reservation is ${LIVE3}; AWS keeps the end date under CloudFormation" >&2; exit 1; }
echo "    OK: AWS keeps the end date"

# Cancel at once: the reservation bills while active.
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
STACK_PHASE=destroyed
assert_empty
STATE_AFTER="$(aws ec2 describe-capacity-reservations --region "${REGION}" --capacity-reservation-ids "${ID}" --query 'CapacityReservations[0].State' --output text)"
case "${STATE_AFTER}" in
  cancelled|expired) ;;
  *) echo "FAIL: reservation ${ID} is still ${STATE_AFTER} after destroy" >&2; exit 1 ;;
esac
trap - EXIT INT TERM
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}"
echo "[verify] PASS — removed EndDate completed and AWS kept it"
