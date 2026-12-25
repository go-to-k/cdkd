#!/usr/bin/env bash

set -euo pipefail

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

STACK="CdkdGlobalTableTemplateBaselineDrift"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
TABLE="${STACK}-table"
LOGICAL_ID="BaselineTable"
INDEXED="${STACK}-indexed"
INDEXED_ID="IndexedTable"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
WORK_DIR=""

wait_settled() {
  local i tbl reps
  for i in $(seq 1 90); do
    tbl="$(aws dynamodb describe-table --table-name "${TABLE}" --region "${REGION}" \
      --query 'Table.TableStatus' --output text)" || return 1
    reps="$(aws dynamodb describe-table --table-name "${TABLE}" --region "${REGION}" \
      --query "join(' ', Table.Replicas[].ReplicaStatus || \`[]\`)" --output text)" || return 1
    if [ "${tbl}" = "ACTIVE" ] && { [ "${reps}" = "ACTIVE" ] || [ -z "${reps}" ]; }; then
      echo "    settled (table=${tbl} replicas=${reps:-<none listed>})"
      return 0
    fi
    sleep 10
  done
  echo "FAIL: table did not settle (table='${tbl}' replicas='${reps}')" >&2
  exit 1
}

wait_index_insights() { # usage: wait_index_insights <ENABLED|DISABLED>
  local i status=""
  for i in $(seq 1 60); do
    status="$(aws dynamodb describe-contributor-insights --table-name "${INDEXED}" --index-name byG \
      --region "${REGION}" --query ContributorInsightsStatus --output text)" || return 1
    if [ "${status}" = "$1" ]; then return 0; fi
    sleep 5
  done
  echo "FAIL: Contributor Insights of ${INDEXED}/byG is '${status}', expected $1" >&2
  exit 1
}

rewrite_state() { # usage: rewrite_state <jq filter>, over the state on S3
  if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/${STACK}/${REGION}/lock.json"; then
    echo "FAIL: a lock is held on ${STACK}; the state rewrite needs none" >&2
    exit 1
  fi
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${WORK_DIR}/before.json" >/dev/null
  jq "$1" "${WORK_DIR}/before.json" >"${WORK_DIR}/after.json"
  aws s3 cp "${WORK_DIR}/after.json" "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null
}

assert_indexed_clean() { # usage: assert_indexed_clean <phase> <json file>
  local rc
  rc="$(run_drift "$2")"
  if [ "${rc}" != "0" ] || ! jq -e --arg lid "${INDEXED_ID}" \
    'length > 0 and any(.[]; any(.clean[]?; .logicalId == $lid))' "$2" >/dev/null; then
    echo "FAIL: $1: drift exited ${rc} and did not report ${INDEXED_ID} as compared and clean" >&2
    cat "$2" "$2.err" >&2
    exit 1
  fi
  if grep -q "was not read" "$2.err"; then
    echo "FAIL: $1: a member of ${INDEXED_ID} was not read" >&2
    cat "$2.err" >&2
    exit 1
  fi
}

assert_insights_drift() { # usage: assert_insights_drift <phase> <json file>
  local rc
  rc="$(run_drift "$2")"
  if [ "${rc}" != "1" ] || ! jq -e --arg lid "${INDEXED_ID}" \
    'any(.[]; any(.drifted[]?; .logicalId == $lid and (.changes | length == 1)
      and .changes[0].path == "Replicas" and .changes[0].awsValue[0].GlobalSecondaryIndexes
        == [{IndexName: "byG", ContributorInsightsSpecification: {Enabled: false}}]))' \
    "$2" >/dev/null; then
    echo "FAIL: $1: drift exited ${rc}; expected exit 1 with Replicas alone, naming the disabled insights of byG" >&2
    cat "$2" "$2.err" >&2
    exit 1
  fi
}

disable_and_revert() { # usage: disable_and_revert <phase> <json file>
  aws dynamodb update-contributor-insights --table-name "${INDEXED}" --index-name byG \
    --contributor-insights-action DISABLE --region "${REGION}" >/dev/null
  wait_index_insights DISABLED
  assert_insights_drift "$1" "$2"
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --revert --yes
  wait_index_insights ENABLED
}

drift_paths() { # usage: drift_paths <json file>
  jq -r '[.[] | .drifted[]? | .changes[]? | .path] | unique | .[]' "$1"
}

run_drift() { # usage: run_drift <json file>
  local rc
  set +e
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
    --json >"$1" 2>"$1.err"
  rc=$?
  set -e
  echo "${rc}"
}

# DynamoDB refuses a protection change within 15 s of the last one, or while the table is
# UPDATING.
protection_off() {
  local out i
  for i in $(seq 1 12); do
    if out="$(aws dynamodb update-table --table-name "${TABLE}" --region "${REGION}" \
      --no-deletion-protection-enabled 2>&1 >/dev/null)"; then
      return 0
    fi
    grep -qE "within the previous|ResourceInUseException" <<<"${out}" || { printf '%s\n' "${out}" >&2; return 1; }
    sleep 5
  done
  printf '%s\n' "${out}" >&2
  return 1
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  protection_off >/dev/null 2>&1
  if [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  if ! out="$(aws dynamodb delete-table --table-name "${TABLE}" --region "${REGION}" 2>&1)"; then
    if ! grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${out}"; then
      echo "WARN: cleanup could not delete ${TABLE} in ${REGION}; delete it by hand" >&2
    fi
  fi
  if ! out="$(aws dynamodb delete-table --table-name "${INDEXED}" --region "${REGION}" 2>&1)"; then
    if ! grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${out}"; then
      echo "WARN: cleanup could not delete ${INDEXED} in ${REGION}; delete it by hand" >&2
    fi
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  if [ -n "${WORK_DIR:-}" ]; then rm -rf "${WORK_DIR}"; fi
  set -eu
}

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET env var is required" >&2; exit 1
fi
if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: local binary not built at ${LOCAL_DIST} — run 'vp run build' from repo root first" >&2; exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then npm install; fi

echo "==> Pre-run cleanup"
cleanup
WORK_DIR="$(mktemp -d)"

echo "==> Phase 1: deploy (one replica, AWS managed key, nothing else declared)"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
wait_settled
SSE_TYPE="$(aws dynamodb describe-table --table-name "${TABLE}" --region "${REGION}" \
  --query 'Table.SSEDescription.SSEType' --output text)"
if [ "${SSE_TYPE}" != "KMS" ]; then
  echo "FAIL: Phase 1 premise: the table's SSE type is '${SSE_TYPE}', expected KMS (the AWS managed key)" >&2
  exit 1
fi
echo "    table on KMS SSE"

echo "==> Phase 1b: indexed table, snapshot of this cdkd: no computed member recorded, no drift"
wait_index_insights ENABLED
if ! aws dynamodb describe-table --table-name "${INDEXED}" --region "${REGION}" --output json |
  jq -e '.Table.LocalSecondaryIndexes | length == 2 and all(.[]; has("ItemCount") and has("IndexArn"))' >/dev/null; then
  echo "FAIL: Phase 1b premise: AWS does not answer the local indexes with their counters" >&2
  exit 1
fi
if ! aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -e --arg lid "${INDEXED_ID}" '
  .resources[$lid].observedProperties
  | (.LocalSecondaryIndexes | length == 2 and all(.[]; keys - ["IndexName", "KeySchema", "Projection"] == []))
    and .Replicas[0].GlobalSecondaryIndexes
      == [{IndexName: "byG", ContributorInsightsSpecification: {Enabled: true}}]' >/dev/null; then
  echo "FAIL: Phase 1b: the snapshot holds a computed index member, or lacks the replica index's insights" >&2
  exit 1
fi
assert_indexed_clean "Phase 1b" "${WORK_DIR}/drift1b.json"
echo "    snapshot holds declarable members only, drift clean"

echo "==> Phase 1c: indexed table, snapshot of an older cdkd: counters that moved, no index insights"
rewrite_state "(.resources.${INDEXED_ID}.observedProperties) |= (
  .LocalSecondaryIndexes |= map(. + {IndexSizeBytes: 700, ItemCount: 7, IndexArn: \"arn:old\"})
  | .Replicas |= map(del(.GlobalSecondaryIndexes)))"
assert_indexed_clean "Phase 1c" "${WORK_DIR}/drift1c.json"
echo "    drift clean"

echo "==> Phase 1d: older snapshot, insights turned off out of band: reported and reverted"
disable_and_revert "Phase 1d" "${WORK_DIR}/drift1d.json"
echo "    reported, and --revert turned them back on"

echo "==> Phase 1e: no snapshot: no drift, then the same change reported and reverted"
rewrite_state "del(.resources.${INDEXED_ID}.observedProperties)"
assert_indexed_clean "Phase 1e" "${WORK_DIR}/drift1e.json"
disable_and_revert "Phase 1e" "${WORK_DIR}/drift1e2.json"
echo "    drift clean; the change reported, and --revert turned them back on"

echo "==> Phase 2: strip the table's observedProperties (template-bag baseline)"
if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/${STACK}/${REGION}/lock.json"; then
  echo "FAIL: Phase 2: a lock is held on ${STACK}; the state rewrite needs none" >&2
  exit 1
fi
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${WORK_DIR}/state.json" >/dev/null
HAS_OBSERVED="$(jq -r --arg lid "${LOGICAL_ID}" '.resources[$lid] | has("observedProperties")' "${WORK_DIR}/state.json")"
if [ "${HAS_OBSERVED}" != "true" ]; then
  echo "FAIL: Phase 2 premise: the ${LOGICAL_ID} record has no observedProperties to strip ('${HAS_OBSERVED}')" >&2
  exit 1
fi
jq --arg lid "${LOGICAL_ID}" 'del(.resources[$lid].observedProperties)' "${WORK_DIR}/state.json" >"${WORK_DIR}/stripped.json"
aws s3 cp "${WORK_DIR}/stripped.json" "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null
STRIPPED="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r --arg lid "${LOGICAL_ID}" '.resources[$lid] | has("observedProperties")')"
if [ "${STRIPPED}" != "false" ]; then
  echo "FAIL: Phase 2: the rewritten record still has observedProperties ('${STRIPPED}')" >&2
  exit 1
fi
echo "    observedProperties stripped"

echo "==> Phase 3: cdkd drift on the template-bag baseline reports nothing"
RC="$(run_drift "${WORK_DIR}/drift3.json")"
PATHS="$(drift_paths "${WORK_DIR}/drift3.json")" || {
  echo "FAIL: Phase 3: drift --json is not readable (rc ${RC})" >&2
  cat "${WORK_DIR}/drift3.json" "${WORK_DIR}/drift3.json.err" >&2
  exit 1
}
if [ "${RC}" != "0" ] || [ -n "${PATHS}" ]; then
  echo "FAIL: Phase 3: drift exited ${RC} with drifted paths [${PATHS//$'\n'/, }] on an untouched table (issues #5789 / #5790)" >&2
  cat "${WORK_DIR}/drift3.json" "${WORK_DIR}/drift3.json.err" >&2
  exit 1
fi
if ! jq -e --arg lid "${LOGICAL_ID}" 'length > 0 and any(.[]; any(.clean[]?; .logicalId == $lid))' \
  "${WORK_DIR}/drift3.json" >/dev/null; then
  echo "FAIL: Phase 3: drift did not report ${LOGICAL_ID} as compared and clean" >&2
  cat "${WORK_DIR}/drift3.json" "${WORK_DIR}/drift3.json.err" >&2
  exit 1
fi
echo "    drift exit 0, ${LOGICAL_ID} compared and clean"

echo "==> Phase 4: deletion protection ON out of band must still drift"
aws dynamodb update-table --table-name "${TABLE}" --region "${REGION}" \
  --deletion-protection-enabled >/dev/null
wait_settled
RC="$(run_drift "${WORK_DIR}/drift4.json")"
PATHS="$(drift_paths "${WORK_DIR}/drift4.json")" || {
  echo "FAIL: Phase 4: drift --json is not readable (rc ${RC})" >&2
  cat "${WORK_DIR}/drift4.json" "${WORK_DIR}/drift4.json.err" >&2
  exit 1
}
if [ "${RC}" != "1" ] || ! grep -qx 'Replicas' <<<"${PATHS}"; then
  echo "FAIL: Phase 4: drift exited ${RC} with paths [${PATHS//$'\n'/, }]; expected exit 1 naming Replicas (a completed default hid a real change)" >&2
  cat "${WORK_DIR}/drift4.json" "${WORK_DIR}/drift4.json.err" >&2
  exit 1
fi
if ! jq -e --arg lid "${LOGICAL_ID}" \
  'any(.[]; any(.drifted[]?; .logicalId == $lid and any(.changes[]?; .path == "Replicas" and (.awsValue | tostring | test("\"DeletionProtectionEnabled\":true")))))' \
  "${WORK_DIR}/drift4.json" >/dev/null; then
  echo "FAIL: Phase 4: the Replicas drift does not carry the live DeletionProtectionEnabled: true" >&2
  cat "${WORK_DIR}/drift4.json" >&2
  exit 1
fi
echo "    drift exit 1, Replicas reported with the live protection"
protection_off || { echo "FAIL: Phase 4: could not turn deletion protection back off" >&2; exit 1; }
wait_settled

echo "==> Phase 5: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "table ${TABLE} still exists in ${REGION} after destroy" aws dynamodb describe-table --table-name "${TABLE}" --region "${REGION}"
assert_gone "table ${INDEXED} still exists in ${REGION} after destroy" aws dynamodb describe-table --table-name "${INDEXED}" --region "${REGION}"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    table and state gone"

trap - EXIT INT TERM
rm -rf "${WORK_DIR}"
echo "[verify] PASS — GlobalTable drift on a template-bag baseline: AWS defaults and the AWS managed key read as no drift, a real change still drifts (issues #5789, #5790); index counters and replica index insights likewise (issue #9238); all phases passed"
