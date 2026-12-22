#!/usr/bin/env bash

set -euo pipefail

# The `aws` first-arg guard stops a "command not found" error matching the not-found pattern and
# passing as gone.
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

cd "$(dirname "$0")"

STACK="CdkdDynamodbGlobalTableUnsettledReplicaCapacityExample"
REGION="${AWS_REGION:-us-east-1}"
export REPLICA_REGION="${REPLICA_REGION:-us-west-2}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
TABLE="cdkd-gt-unsettled-cap-test"
INDEX="byG"
LOCAL_DIST="${PWD}/../../../dist/cli.js"

BADTAG_LOG="${TMPDIR:-/tmp}/cdkd-7460-badtag.$$.log"
ROLLBACK_LOG="${TMPDIR:-/tmp}/cdkd-7460-rollback.$$.log"
FIXED_LOG="${TMPDIR:-/tmp}/cdkd-7460-fixed.$$.log"
NOOP_LOG="${TMPDIR:-/tmp}/cdkd-7460-noop.$$.log"
DRIFT_LOG="${TMPDIR:-/tmp}/cdkd-7462-drift.$$.log"
STATE_FILE="${TMPDIR:-/tmp}/cdkd-7462-state.$$.json"
CLEANED_UP=0

reap_table() { # usage: reap_table <table-name> <region>
  (
    set +eu
    case "${1:-}" in
      cdkd-gt-unsettled-cap-test) ;;
      *)
        echo "WARN: teardown sweep refused — '${1:-}' is not this fixture's table name" >&2
        exit 0
        ;;
    esac
    DELETE_DONE=""
    DELETE_ERR=""
    for _ in $(seq 1 40); do
      DELETE_ERR="$(aws dynamodb delete-table --table-name "$1" --region "$2" 2>&1 >/dev/null)" && { DELETE_DONE=1; break; }
      grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${DELETE_ERR}" && { DELETE_DONE=1; break; }
      sleep 15
    done
    if [ -z "${DELETE_DONE}" ]; then
      echo "WARN: cleanup could not delete $1 in $2 after 40 attempts (~10 min) — it may still exist and MUST be checked. Last AWS error: ${DELETE_ERR}" >&2
    fi
  )
}

cleanup() {
  if [ "${CLEANED_UP:-0}" = "1" ]; then
    return 0
  fi
  CLEANED_UP=1
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  rm -f "${BADTAG_LOG}" "${ROLLBACK_LOG}" "${FIXED_LOG}" "${FIXED_LOG}.settle" "${NOOP_LOG}" \
    "${DRIFT_LOG}" "${STATE_FILE}" "${STATE_FILE}.legacy"
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force >/dev/null 2>&1
  fi
  # Replica first: the local table refuses a delete while it has replicas.
  reap_table "${TABLE}" "${REPLICA_REGION}"
  reap_table "${TABLE}" "${REGION}"
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  set -eu
}

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET env var is required" >&2
  exit 1
fi
if [ "${REPLICA_REGION}" = "${REGION}" ]; then
  echo "FAIL: REPLICA_REGION must differ from ${REGION}" >&2
  exit 1
fi

if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: local binary not built at ${LOCAL_DIST} — run 'vp run build' from repo root first" >&2
  exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  npm install
fi

echo "==> Pre-run cleanup"
cleanup
CLEANED_UP=0

table_unsettled() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" \
    | jq -r --arg name "${TABLE}" '[.resources[]
        | select(.resourceType == "AWS::DynamoDB::GlobalTable" and .physicalId == $name)
        | (.unsettledProperties // [])[]] | join(",")'
}
table_record_count() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" \
    | jq -r --arg name "${TABLE}" '[.resources[]
        | select(.resourceType == "AWS::DynamoDB::GlobalTable" and .physicalId == $name)] | length'
}
live_capacity() {
  aws dynamodb describe-table --table-name "${TABLE}" --region "${REGION}" --output text \
    --query "[Table.GlobalSecondaryIndexes[?IndexName=='${INDEX}'].ProvisionedThroughput.ReadCapacityUnits | [0], Table.Replicas[?RegionName=='${REPLICA_REGION}'].ProvisionedThroughputOverride.ReadCapacityUnits | [0], Table.Replicas[?RegionName=='${REPLICA_REGION}'].GlobalSecondaryIndexes[] | [?IndexName=='${INDEX}'].ProvisionedThroughputOverride.ReadCapacityUnits | [0]]"
}
assert_capacity() { # usage: assert_capacity <phase>
  local capacity
  capacity="$(live_capacity | tr -s '[:space:]' ' ' | sed 's/ $//')"
  if [ "${capacity}" != "1 2 2" ]; then
    echo "FAIL: $1: live read capacity (index ${INDEX}, ${REPLICA_REGION} table override, ${REPLICA_REGION} index override) is '${capacity}', expected '1 2 2'" >&2
    exit 1
  fi
  echo "    $1: live read capacity ${capacity}"
}

echo "==> Phase 1: deploy baseline (PROVISIONED, GSI ${INDEX}, replica in ${REPLICA_REGION})"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

STATUS="$(aws dynamodb describe-table --table-name "${TABLE}" --region "${REGION}" \
  --query 'Table.TableStatus' --output text)"
if [ "${STATUS}" != "ACTIVE" ]; then
  echo "FAIL: table ${TABLE} is ${STATUS}, expected ACTIVE" >&2
  exit 1
fi
assert_capacity "Phase 1"
# Premise: DynamoDB reports no BillingModeSummary for a table created PROVISIONED. If it starts
# to, this fixture no longer exercises the capacity fix.
SUMMARY="$(aws dynamodb describe-table --table-name "${TABLE}" --region "${REGION}" \
  --query 'Table.BillingModeSummary' --output text)"
if [ "${SUMMARY}" != "None" ]; then
  echo "FAIL: premise gone (go-to-k/cdkd#7460) — DescribeTable now reports BillingModeSummary '${SUMMARY}' for a table created PROVISIONED" >&2
  exit 1
fi
if [ "$(table_record_count)" != "1" ]; then
  echo "FAIL: expected exactly one GlobalTable record named ${TABLE} in ${STATE_KEY}" >&2
  exit 1
fi

echo "==> Phase 2: CDKD_TEST_UPDATE=badtag --no-rollback (must FAIL)"
set +e
CDKD_TEST_UPDATE=badtag node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --no-rollback >"${BADTAG_LOG}" 2>&1
BADTAG_RC=$?
set -e
if [ "${BADTAG_RC}" = "0" ]; then
  echo "FAIL: the badtag deploy succeeded — DynamoDB accepted a 300-char tag value, the premise of this fixture is gone" >&2
  cat "${BADTAG_LOG}" >&2
  exit 1
fi
echo "    badtag deploy failed as expected (rc=${BADTAG_RC})"
UNSETTLED_P2="$(table_unsettled)"
case ",${UNSETTLED_P2}," in
  *,Replicas,*) echo "    record names unsettled: ${UNSETTLED_P2}" ;;
  *)
    echo "FAIL: after the failed update the table record's unsettledProperties is '${UNSETTLED_P2}', expected it to name Replicas (go-to-k/cdkd#7460 premise gone)" >&2
    cat "${BADTAG_LOG}" >&2
    exit 1
    ;;
esac

echo "==> Phase 2b: CDKD_TEST_UPDATE=badtag with automatic rollback (must FAIL, rollback must succeed)"
set +e
CDKD_TEST_UPDATE=badtag node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --verbose >"${ROLLBACK_LOG}" 2>&1
ROLLBACK_RC=$?
set -e
if [ "${ROLLBACK_RC}" = "0" ]; then
  echo "FAIL: the badtag deploy with rollback succeeded — DynamoDB accepted a 300-char tag value, the premise of this phase is gone" >&2
  cat "${ROLLBACK_LOG}" >&2
  exit 1
fi
if grep -q "will not change" <<<"$(cat "${ROLLBACK_LOG}")"; then
  echo "FAIL (go-to-k/cdkd#7460): the deploy or its rollback re-sent an unchanged index throughput ('will not change')" >&2
  cat "${ROLLBACK_LOG}" >&2
  exit 1
fi
if grep -q "Rollback failed for" <<<"$(cat "${ROLLBACK_LOG}")"; then
  echo "FAIL (go-to-k/cdkd#7460): the automatic rollback failed" >&2
  cat "${ROLLBACK_LOG}" >&2
  exit 1
fi
if ! grep -qE "Rollback: Table[0-9A-F]{8} reverted successfully" <<<"$(cat "${ROLLBACK_LOG}")"; then
  if grep -q "reverted successfully" <<<"$(cat "${ROLLBACK_LOG}")"; then
    echo "FAIL: the rollback line's wording drifted ('reverted successfully' present, 'Rollback: Table<hash> reverted successfully' absent) — update this fixture" >&2
  else
    echo "FAIL (go-to-k/cdkd#7460): the automatic rollback did not report reverting the table" >&2
  fi
  cat "${ROLLBACK_LOG}" >&2
  exit 1
fi
echo "    badtag deploy failed (rc=${ROLLBACK_RC}) and its automatic rollback reverted the table"
assert_capacity "Phase 2b"

# A successful rollback can settle the record, so fail again with --no-rollback to leave Replicas
# unsettled.
echo "==> Phase 2c: CDKD_TEST_UPDATE=badtag --no-rollback again (must FAIL, Replicas unsettled)"
set +e
CDKD_TEST_UPDATE=badtag node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --no-rollback >"${BADTAG_LOG}" 2>&1
BADTAG_RC=$?
set -e
if [ "${BADTAG_RC}" = "0" ]; then
  echo "FAIL: the second badtag deploy succeeded — the premise of Phase 3 is gone" >&2
  cat "${BADTAG_LOG}" >&2
  exit 1
fi
UNSETTLED_P2C="$(table_unsettled)"
case ",${UNSETTLED_P2C}," in
  *,Replicas,*) echo "    record names unsettled: ${UNSETTLED_P2C}" ;;
  *)
    echo "FAIL: before Phase 3 the table record's unsettledProperties is '${UNSETTLED_P2C}', expected it to name Replicas (go-to-k/cdkd#7460 premise gone)" >&2
    cat "${BADTAG_LOG}" >&2
    exit 1
    ;;
esac

# ListTagsOfResource can lag the tag write, so Replicas may stay unsettled until the second fixed
# deploy.
echo "==> Phase 3: CDKD_TEST_UPDATE=fixed (must succeed)"
CDKD_TEST_UPDATE=fixed node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${FIXED_LOG}" 2>&1 || {
  echo "FAIL (go-to-k/cdkd#7460): the fixed deploy failed" >&2
  cat "${FIXED_LOG}" >&2
  exit 1
}
if grep -q "will not change" <<<"$(cat "${FIXED_LOG}")"; then
  echo "FAIL (go-to-k/cdkd#7460): the fixed deploy logged DynamoDB's 'will not change' refusal" >&2
  cat "${FIXED_LOG}" >&2
  exit 1
fi
echo "==> Phase 3b: CDKD_TEST_UPDATE=fixed again (must settle Replicas)"
CDKD_TEST_UPDATE=fixed node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${FIXED_LOG}.settle" 2>&1 || {
  echo "FAIL (go-to-k/cdkd#7460): the settling fixed deploy failed" >&2
  cat "${FIXED_LOG}.settle" >&2
  exit 1
}
UNSETTLED_P3="$(table_unsettled)"
if [ -n "${UNSETTLED_P3}" ]; then
  echo "FAIL (go-to-k/cdkd#7460): two successful deploys later the record still names unsettled: '${UNSETTLED_P3}'" >&2
  cat "${FIXED_LOG}.settle" >&2
  exit 1
fi
if [ "$(table_record_count)" != "1" ]; then
  echo "FAIL: expected exactly one GlobalTable record named ${TABLE} after the fixed deploy" >&2
  exit 1
fi
echo "    record names nothing unsettled"

echo "==> Phase 4: CDKD_TEST_UPDATE=fixed again (must report no changes)"
CDKD_TEST_UPDATE=fixed node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${NOOP_LOG}" 2>&1 || {
  echo "FAIL: the third fixed deploy failed" >&2
  cat "${NOOP_LOG}" >&2
  exit 1
}
if grep -q "does not yet show the template's" <<<"$(cat "${NOOP_LOG}")"; then
  echo "FAIL (go-to-k/cdkd#7460): the unchanged deploy still warns that AWS does not yet show the template's properties" >&2
  cat "${NOOP_LOG}" >&2
  exit 1
fi
if grep -q "the update succeeded, but AWS does not yet show" <<<"$(cat "${NOOP_LOG}")"; then
  echo "FAIL: the unsettled warning's wording drifted (sentinel matched, parsed marker did not) — update this fixture" >&2
  cat "${NOOP_LOG}" >&2
  exit 1
fi
if ! grep -q "No changes detected" <<<"$(cat "${NOOP_LOG}")"; then
  if grep -q "Stack is up to date" <<<"$(cat "${NOOP_LOG}")"; then
    echo "FAIL: the no-change line's wording drifted ('Stack is up to date' present, 'No changes detected' absent) — update this fixture" >&2
  else
    echo "FAIL (go-to-k/cdkd#7460): the third fixed deploy did not report 'No changes detected' — it planned work" >&2
  fi
  cat "${NOOP_LOG}" >&2
  exit 1
fi
echo "    third fixed deploy: no changes, no unsettled warning"
assert_capacity "Phase 4"

run_drift() { # usage: run_drift [extra args...]
  set +e
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" "$@" >"${DRIFT_LOG}" 2>&1
  DRIFT_RC=$?
  set -e
}
assert_no_drift() { # usage: assert_no_drift <phase>
  run_drift
  if [ "${DRIFT_RC}" != "0" ]; then
    echo "FAIL (go-to-k/cdkd#7462): $1: cdkd drift exited ${DRIFT_RC} on an untouched table (1 = phantom drift, 2 = command error)" >&2
    cat "${DRIFT_LOG}" >&2
    exit 1
  fi
  if ! grep -q "no drift detected (1 resource checked, 0 unsupported)" "${DRIFT_LOG}"; then
    echo "FAIL: $1: cdkd drift exited 0 without 'no drift detected (1 resource checked, 0 unsupported)' — the table may not have been compared, or the wording drifted" >&2
    cat "${DRIFT_LOG}" >&2
    exit 1
  fi
  echo "    $1: no drift"
}
INDEX_OVERRIDE_RAISED="{\"IndexName\":\"${INDEX}\",\"ReadProvisionedThroughputSettings\":{\"ReadCapacityUnits\":3}}"
assert_capacity_drift() { # usage: assert_capacity_drift <phase>
  run_drift
  if [ "${DRIFT_RC}" != "1" ]; then
    echo "FAIL (go-to-k/cdkd#7462): $1: cdkd drift exited ${DRIFT_RC}, expected 1 (drift) for a capacity changed out of band" >&2
    cat "${DRIFT_LOG}" >&2
    exit 1
  fi
  local marker
  if ! grep -F -- '+ Replicas: [' "${DRIFT_LOG}" | grep -qF -- "${INDEX_OVERRIDE_RAISED}"; then
    echo "FAIL (go-to-k/cdkd#7462): $1: the reported live Replicas do not carry the raised index override ${INDEX_OVERRIDE_RAISED}" >&2
    cat "${DRIFT_LOG}" >&2
    exit 1
  fi
  if grep -F -- '- Replicas: [' "${DRIFT_LOG}" | grep -qF -- "${INDEX_OVERRIDE_RAISED}"; then
    echo "FAIL (go-to-k/cdkd#7462): $1: the baseline side of Replicas already carries the raised override — the report does not show the 2 -> 3 change" >&2
    cat "${DRIFT_LOG}" >&2
    exit 1
  fi
  for marker in "- WriteProvisionedThroughputSettings.WriteCapacityAutoScalingSettings.MaxCapacity: 2" "+ WriteProvisionedThroughputSettings.WriteCapacityAutoScalingSettings.MaxCapacity: 4"; do
    if ! grep -qF -- "${marker}" "${DRIFT_LOG}"; then
      echo "FAIL (go-to-k/cdkd#7462): $1: cdkd drift did not report '${marker}'" >&2
      cat "${DRIFT_LOG}" >&2
      exit 1
    fi
  done
  echo "    $1: drift reported on the replica index override and the write maximum"
}
wait_table_active() {
  local s=""
  for _ in $(seq 1 90); do
    s="$(aws dynamodb describe-table --table-name "${TABLE}" --region "${REGION}" \
      --query '[Table.TableStatus, length(Table.Replicas), length(Table.Replicas[?ReplicaStatus!=`ACTIVE`])]' \
      --output text)" || return 1
    [ "${s}" = "ACTIVE	1	0" ] && return 0
    sleep 10
  done
  echo "FAIL: table ${TABLE} did not return to ACTIVE (last: ${s})" >&2
  exit 1
}
change_capacity_out_of_band() {
  aws dynamodb update-table --table-name "${TABLE}" --region "${REGION}" \
    --replica-updates "[{\"Update\":{\"RegionName\":\"${REPLICA_REGION}\",\"GlobalSecondaryIndexes\":[{\"IndexName\":\"${INDEX}\",\"ProvisionedThroughputOverride\":{\"ReadCapacityUnits\":3}}]}}]" >/dev/null
  wait_table_active
  aws application-autoscaling register-scalable-target --region "${REGION}" \
    --service-namespace dynamodb --resource-id "table/${TABLE}" \
    --scalable-dimension dynamodb:table:WriteCapacityUnits --min-capacity 1 --max-capacity 4 >/dev/null
}
assert_reverted() { # usage: assert_reverted <phase>
  run_drift --revert --yes
  if [ "${DRIFT_RC}" != "0" ] || ! grep -q "Revert summary: 1 reverted." "${DRIFT_LOG}"; then
    echo "FAIL (go-to-k/cdkd#7462): $1: cdkd drift --revert exited ${DRIFT_RC} without 'Revert summary: 1 reverted.'" >&2
    cat "${DRIFT_LOG}" >&2
    exit 1
  fi
  wait_table_active
  assert_capacity "$1"
  local max
  max="$(aws application-autoscaling describe-scalable-targets --region "${REGION}" \
    --service-namespace dynamodb --resource-ids "table/${TABLE}" \
    --scalable-dimension dynamodb:table:WriteCapacityUnits \
    --query 'ScalableTargets[0].MaxCapacity' --output text)" || return 1
  if [ "${max}" != "2" ]; then
    echo "FAIL (go-to-k/cdkd#7462): $1: the write auto-scaling maximum is ${max} after --revert, expected 2" >&2
    exit 1
  fi
  assert_no_drift "$1 (after revert)"
}

echo "==> Phase 4b: cdkd drift on the current baseline"
assert_no_drift "Phase 4b untouched"
change_capacity_out_of_band
assert_capacity_drift "Phase 4b changed"
assert_reverted "Phase 4b revert"

echo "==> Phase 4c: cdkd drift on a baseline in the shape the earlier read captured"
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${STATE_FILE}" --region "${REGION}" >/dev/null
jq --arg name "${TABLE}" '(.resources[] | select(.resourceType == "AWS::DynamoDB::GlobalTable" and .physicalId == $name) | .observedProperties) |= (
    del(.BillingMode)
    | .WriteProvisionedThroughputSettings = {}
    | .GlobalSecondaryIndexes |= map(del(.WriteProvisionedThroughputSettings))
    | .Replicas |= map(del(.ReadProvisionedThroughputSettings, .GlobalSecondaryIndexes)))' \
  "${STATE_FILE}" >"${STATE_FILE}.legacy"
LEGACY_SHAPE="$(jq -c --arg name "${TABLE}" '[.resources[] | select(.resourceType == "AWS::DynamoDB::GlobalTable" and .physicalId == $name) | .observedProperties | [has("BillingMode"), .WriteProvisionedThroughputSettings, ([.Replicas[] | has("ReadProvisionedThroughputSettings")] | any), ([.GlobalSecondaryIndexes[] | has("WriteProvisionedThroughputSettings")] | any)]]' "${STATE_FILE}.legacy")"
if [ "${LEGACY_SHAPE}" != '[[false,{},false,false]]' ]; then
  echo "FAIL: the legacy-baseline rewrite produced ${LEGACY_SHAPE}, expected [[false,{},false,false]]" >&2
  exit 1
fi
aws s3 cp "${STATE_FILE}.legacy" "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" >/dev/null
rm -f "${STATE_FILE}" "${STATE_FILE}.legacy"
assert_no_drift "Phase 4c untouched"
change_capacity_out_of_band
assert_capacity_drift "Phase 4c changed"
assert_reverted "Phase 4c revert"
rm -f "${DRIFT_LOG}"

echo "==> Phase 5: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
aws dynamodb wait table-not-exists --table-name "${TABLE}" --region "${REGION}"
aws dynamodb wait table-not-exists --table-name "${TABLE}" --region "${REPLICA_REGION}"
assert_gone "table ${TABLE} still exists in ${REGION} after destroy" aws dynamodb describe-table --table-name "${TABLE}" --region "${REGION}"
assert_gone "table ${TABLE} still exists in ${REPLICA_REGION} after destroy" aws dynamodb describe-table --table-name "${TABLE}" --region "${REPLICA_REGION}"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

trap - EXIT INT TERM
rm -f "${BADTAG_LOG}" "${ROLLBACK_LOG}" "${FIXED_LOG}" "${FIXED_LOG}.settle" "${NOOP_LOG}"
echo "PASS: go-to-k/cdkd#7460 / #7462 — a PROVISIONED GlobalTable with a replica read override deploys and settles after a failed update, and cdkd drift reports and reverts its capacity"
