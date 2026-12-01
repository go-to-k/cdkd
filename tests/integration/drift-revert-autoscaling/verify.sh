#!/usr/bin/env bash
# verify.sh — cdkd integ for go-to-k/cdkd#7510.
#
# A property an AWS::ApplicationAutoScaling::ScalableTarget of the same stack
# writes on another resource (a table's write capacity, a GSI's, a service's
# desired count) is that target's at runtime. `cdkd drift` reported it as the
# resource's drift, and `cdkd drift --revert -y` lowered it to the template's
# initial value (the table below the target's own MinCapacity).
#
# Phases:
#   1. Deploy. Registering the table's write target raises it to 2 WCU (its
#      MinCapacity) over the template's 1. `cdkd drift` exits 0.
#   2. Scale OUT OF BAND, with the calls a scaling activity makes: table WCU 4,
#      GSI `gsi` WCU 3, service desiredCount 3. `cdkd drift` exits 0 and prints
#      the info line naming each path and its target; `cdkd drift --revert -y`
#      writes nothing and every scaled value stays.
#   3. A GENUINE drift on the same table (deletion protection enabled out of
#      band): `cdkd drift` exits 1 naming DeletionProtectionEnabled and no
#      capacity; `cdkd drift --revert -y` disables it again, in place, and
#      leaves every scaled value as it was.
#   4. Destroy + gone-probes.
#
# Required env vars:
#   STATE_BUCKET — cdkd state bucket (e.g. cdkd-state-{accountId})
#   AWS_REGION   — defaults to us-east-1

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
. ../revert-identity.sh

STACK="CdkdDriftRevertAutoscalingExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
unset CDKD_TEST_UPDATE
DRIFT_LOG=""
TABLE=""
CLUSTER=""
SERVICE=""
REVERT_WORK=""

# We are in the fixture dir, three levels below repo root.
LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: destroying any leftover stack + state"
  set +eu
  rm -f "${DRIFT_LOG:-}"
  if [ -n "${REVERT_WORK:-}" ]; then
    rm -f "${REVERT_WORK}"/revert-ids-*
    rmdir "${REVERT_WORK}" 2>/dev/null
  fi
  # Phase 3 enables deletion protection out of band; a run stopped before its
  # revert would otherwise leave the table undeletable.
  if [ -n "${TABLE:-}" ]; then
    aws dynamodb update-table --region "${REGION}" --table-name "${TABLE}" \
      --no-deletion-protection-enabled >/dev/null 2>&1
    aws dynamodb wait table-exists --region "${REGION}" --table-name "${TABLE}" >/dev/null 2>&1
  fi
  if [ -x "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" \
      --region "${REGION}" --force >/dev/null 2>&1
  fi
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/rollback-journal.json" >/dev/null 2>&1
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

# Wait (up to 5 min) until the table and every index are ACTIVE.
wait_table_active() {
  local i status
  for i in $(seq 1 60); do
    if ! status="$(aws dynamodb describe-table --region "${REGION}" --table-name "${TABLE}" \
      --query 'join(`,`, [Table.TableStatus, Table.GlobalSecondaryIndexes[].IndexStatus][])' \
      --output text)"; then
      echo "FAIL: describe-table ${TABLE} failed" >&2
      exit 1
    fi
    if [ "${status}" = "ACTIVE,ACTIVE" ]; then
      return 0
    fi
    sleep 5
  done
  echo "FAIL: table ${TABLE} not ACTIVE after 5 min (${status})" >&2
  exit 1
}
# "<table WCU> <gsi WCU> <deletion protection>"
table_shape() {
  aws dynamodb describe-table --region "${REGION}" --table-name "${TABLE}" \
    --query "[Table.ProvisionedThroughput.WriteCapacityUnits, Table.GlobalSecondaryIndexes[?IndexName=='gsi'].ProvisionedThroughput.WriteCapacityUnits | [0], Table.DeletionProtectionEnabled]" \
    --output text | tr -s ' \t' ' '
}
expect_table() { # usage: expect_table <label> <want shape>
  local got
  if ! got="$(table_shape)"; then
    echo "FAIL: $1: describe-table ${TABLE} failed" >&2
    exit 1
  fi
  if [ "${got}" != "$2" ]; then
    echo "FAIL: $1: table WCU / gsi WCU / deletion protection: want [$2], got [${got}]" >&2
    exit 1
  fi
  echo "    ok: $1 table WCU / gsi WCU / deletion protection [${got}]"
}
expect_desired_count() { # usage: expect_desired_count <label> <want>
  local got
  if ! got="$(aws ecs describe-services --region "${REGION}" --cluster "${CLUSTER}" \
    --services "${SERVICE}" --query 'services[0].desiredCount' --output text)"; then
    echo "FAIL: $1: describe-services ${SERVICE} failed" >&2
    exit 1
  fi
  if [ "${got}" != "$2" ]; then
    echo "FAIL: $1: service desiredCount: want $2, got ${got}" >&2
    exit 1
  fi
  echo "    ok: $1 service desiredCount ${got}"
}
run_drift() { # usage: run_drift [extra drift flags...] -> sets DRIFT_RC; output in DRIFT_LOG
  rm -f "${DRIFT_LOG:-}"
  DRIFT_LOG="$(mktemp)"
  set +e
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" "$@" \
    >"${DRIFT_LOG}" 2>&1
  DRIFT_RC=$?
  set -e
  sed 's/^/    | /' "${DRIFT_LOG}"
}
expect_drift_rc() { # usage: expect_drift_rc <want> <phase label>
  if [ "${DRIFT_RC}" != "$1" ]; then
    echo "FAIL: $2: cdkd drift exited ${DRIFT_RC}, want $1" >&2
    exit 1
  fi
}
# The info line naming one scaled path: `<logicalId> (<type>): ... <path> (set by <target>, ...`.
# The sentinel is the resource's own `(<type>):` heading on the same line.
expect_info() { # usage: expect_info <phase label> <type> <path>
  local line
  line="$(grep -F "($2): " "${DRIFT_LOG}" | grep -F "set by" || true)"
  if [ -z "${line}" ]; then
    echo "FAIL: $1: no scaler info line for $2 — the wording drifted or the line is gone" >&2
    exit 1
  fi
  if ! grep -qF "$3 (set by " <<<"${line}"; then
    echo "FAIL: $1: the $2 info line does not name $3: ${line}" >&2
    exit 1
  fi
  echo "    ok: $1 info line names $3"
}

echo "==> Phase 1: deploy"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
TABLE="$(jq -r '.outputs.TableName // empty' <<<"${STATE_JSON}")"
CLUSTER="$(jq -r '.outputs.ClusterName // empty' <<<"${STATE_JSON}")"
SERVICE="$(jq -r '.outputs.ServiceName // empty' <<<"${STATE_JSON}")"
if [ -z "${TABLE}" ] || [ -z "${CLUSTER}" ] || [ -z "${SERVICE}" ]; then
  echo "FAIL: missing TableName / ClusterName / ServiceName output" >&2
  exit 1
fi
wait_table_active
# Premise: the write target's registration raises the table to its minimum,
# asynchronously; wait (up to 3 min) for it before asserting.
for _ in $(seq 1 36); do
  if ! P1_SHAPE="$(table_shape)"; then
    echo "FAIL: Phase 1: describe-table ${TABLE} failed" >&2
    exit 1
  fi
  [ "${P1_SHAPE}" = "2 1 False" ] && break
  sleep 5
done
wait_table_active
expect_table "Phase 1" "2 1 False"
expect_desired_count "Phase 1" "1"
run_drift
expect_drift_rc 0 "Phase 1"

echo "==> Phase 2: scale out of band (what a scaling activity does)"
aws dynamodb update-table --region "${REGION}" --table-name "${TABLE}" \
  --provisioned-throughput ReadCapacityUnits=1,WriteCapacityUnits=4 >/dev/null
wait_table_active
aws dynamodb update-table --region "${REGION}" --table-name "${TABLE}" \
  --global-secondary-index-updates \
  '[{"Update":{"IndexName":"gsi","ProvisionedThroughput":{"ReadCapacityUnits":1,"WriteCapacityUnits":3}}}]' \
  >/dev/null
wait_table_active
aws ecs update-service --region "${REGION}" --cluster "${CLUSTER}" --service "${SERVICE}" \
  --desired-count 3 >/dev/null
expect_table "Phase 2 (scaled)" "4 3 False"
expect_desired_count "Phase 2 (scaled)" "3"
run_drift
expect_drift_rc 0 "Phase 2"
expect_info "Phase 2" "AWS::DynamoDB::Table" "ProvisionedThroughput.WriteCapacityUnits"
expect_info "Phase 2" "AWS::DynamoDB::Table" \
  "GlobalSecondaryIndexes[IndexName=gsi].ProvisionedThroughput.WriteCapacityUnits"
expect_info "Phase 2" "AWS::ECS::Service" "DesiredCount"
run_drift --revert -y
expect_drift_rc 0 "Phase 2 (--revert)"
expect_table "Phase 2 (after --revert)" "4 3 False"
expect_desired_count "Phase 2 (after --revert)" "3"

echo "==> Phase 3: a genuine drift on the same table is still reported and reverted"
aws dynamodb update-table --region "${REGION}" --table-name "${TABLE}" \
  --deletion-protection-enabled >/dev/null
wait_table_active
expect_table "Phase 3 (out-of-band)" "4 3 True"
run_drift
expect_drift_rc 1 "Phase 3"
# Sentinel: the drifted block must be the table's, so a reworded report cannot
# pass the key greps below vacuously.
if ! grep -q "(AWS::DynamoDB::Table)" "${DRIFT_LOG}"; then
  echo "FAIL: Phase 3: no AWS::DynamoDB::Table drift block — the report wording drifted" >&2
  exit 1
fi
if ! grep -q "DeletionProtectionEnabled" "${DRIFT_LOG}"; then
  echo "FAIL: Phase 3: the drift report does not name DeletionProtectionEnabled" >&2
  exit 1
fi
# Every capacity mention must be the info line, never a drift row.
if grep -E "WriteCapacityUnits|DesiredCount" "${DRIFT_LOG}" | grep -vqF "set by"; then
  echo "FAIL: Phase 3: the drift report names a scaled value as drift" >&2
  exit 1
fi
REVERT_WORK="$(mktemp -d)"
revert_identity_snapshot "${REVERT_WORK}/revert-ids-3-before" "${STACK}" TableCD117FA1 || exit 1
run_drift --revert -y
revert_identity_verify "${REVERT_WORK}/revert-ids-3-before" "${REVERT_WORK}/revert-ids-3-after" 1 "${DRIFT_LOG}" || exit 1
expect_drift_rc 0 "Phase 3 (--revert)"
wait_table_active
expect_table "Phase 3 (after --revert)" "4 3 False"
expect_desired_count "Phase 3 (after --revert)" "3"

echo "==> Phase 4: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "table ${TABLE} leaked" aws dynamodb describe-table --region "${REGION}" --table-name "${TABLE}"
TARGETS="$(aws application-autoscaling describe-scalable-targets --region "${REGION}" \
  --service-namespace dynamodb --resource-ids "table/${TABLE}" "table/${TABLE}/index/gsi" \
  --query 'ScalableTargets[].ResourceId' --output text)"
if [ -n "${TARGETS}" ] && [ "${TARGETS}" != "None" ]; then
  echo "FAIL: DynamoDB scalable targets leaked: ${TARGETS}" >&2
  exit 1
fi
ECS_TARGETS="$(aws application-autoscaling describe-scalable-targets --region "${REGION}" \
  --service-namespace ecs --resource-ids "service/${CLUSTER}/${SERVICE}" \
  --query 'ScalableTargets[].ResourceId' --output text)"
if [ -n "${ECS_TARGETS}" ] && [ "${ECS_TARGETS}" != "None" ]; then
  echo "FAIL: ECS scalable target leaked: ${ECS_TARGETS}" >&2
  exit 1
fi
# A deleted cluster lists as INACTIVE for a while, so "gone" is its status.
STATUS="$(aws ecs describe-clusters --region "${REGION}" --clusters "${CLUSTER}" --query 'clusters[0].status' --output text)"
case "${STATUS}" in
  INACTIVE | None) echo "    ok: cluster ${CLUSTER} is ${STATUS}" ;;
  *) echo "FAIL: cluster ${CLUSTER} leaked (status ${STATUS})" >&2; exit 1 ;;
esac
assert_gone "state ${STATE_KEY} leaked" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

trap - EXIT INT TERM
rm -f "${DRIFT_LOG:-}"
echo "PASS: drift-revert-autoscaling"
