#!/usr/bin/env bash
# Issue #9512: a deploy updating a GlobalTable replica marked Replicas as not shown by the read
# after it, so drift --revert refused Replicas and, once marked, every deploy re-sent it.
# Issue #9661: drift compared neither the declared stream tags of a replica nor its replication mode.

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

STACK="CdkdGlobalTableReplicasSentShown"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
TABLE="${STACK}-table"
STREAM="${STACK}-stream"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
WORK_DIR=""

wait_settled() {
  local i status=""
  for i in $(seq 1 90); do
    status="$(aws dynamodb describe-table --table-name "${TABLE}" --region "${REGION}" --output json |
      jq -r '[.Table.TableStatus, (.Table.Replicas // [])[].ReplicaStatus] | unique | join(" ")')" || return 1
    if [ "${status}" = "ACTIVE" ]; then return 0; fi
    sleep 10
  done
  echo "FAIL: ${TABLE} did not settle (${status})" >&2
  exit 1
}

# DynamoDB refuses a protection change within 15 s of the last one, or while the table updates.
set_protection() { # usage: set_protection <--deletion-protection-enabled|--no-deletion-protection-enabled>
  local out i
  for i in $(seq 1 12); do
    if out="$(aws dynamodb update-table --table-name "${TABLE}" --region "${REGION}" "$1" 2>&1 >/dev/null)"; then
      return 0
    fi
    grep -qE "within the previous|ResourceInUseException" <<<"${out}" || { printf '%s\n' "${out}" >&2; return 1; }
    sleep 5
  done
  printf '%s\n' "${out}" >&2
  return 1
}

# The Kinesis arm proves something only once the destination is ACTIVE.
wait_stream_destination() {
  local i status=""
  for i in $(seq 1 60); do
    status="$(aws dynamodb describe-kinesis-streaming-destination --table-name "${TABLE}" --region "${REGION}" \
      --query 'KinesisDataStreamDestinations[0].DestinationStatus' --output text)" || return 1
    if [ "${status}" = "ACTIVE" ]; then return 0; fi
    sleep 10
  done
  echo "FAIL: the Kinesis destination of ${TABLE} is '${status}', expected ACTIVE (the Kinesis arm's premise)" >&2
  exit 1
}

protection() {
  aws dynamodb describe-table --table-name "${TABLE}" --region "${REGION}" \
    --query 'Table.DeletionProtectionEnabled' --output text
}

# The record's notes on Replicas: "<sentUnshownKeys has it>|<unsettledProperties has it>".
replica_notes() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '.resources.Table
    | if . == null then "no-record" else
      "\((.sentUnshownKeys // []) | index("Replicas") != null)|\((.unsettledProperties // []) | index("Replicas") != null)" end'
}

assert_notes() { # usage: assert_notes <expected> <phase>
  local notes
  notes="$(replica_notes)" || return 1
  if [ "${notes}" != "$1" ]; then
    echo "FAIL: $2: the record's Replicas notes (sentUnshownKeys|unsettledProperties) are '${notes}', expected '$1'" >&2
    aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq '.resources.Table | {sentUnshownKeys, unsettledProperties}' >&2
    exit 1
  fi
}

run_drift() { # usage: run_drift <log file> [flags...]
  local log="$1" rc
  shift
  set +e
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" "$@" >"${log}" 2>&1
  rc=$?
  set -e
  echo "${rc}"
}

assert_no_diff() { # usage: assert_no_diff <phase>
  local log="${WORK_DIR}/diff-$1.log"
  CDKD_TEST_UPDATE=tags node "${LOCAL_DIST}" diff "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${log}" 2>&1
  if grep -q "sent again" "${log}" || ! grep -q "No changes detected for stack ${STACK}" "${log}"; then
    echo "FAIL: $1: cdkd diff of the deployed template is not 'No changes' (or re-sends Replicas)" >&2
    cat "${log}" >&2
    exit 1
  fi
}

# Turns protection on out of band, expects drift on Replicas, and the revert to turn it off.
protect_and_revert() { # usage: protect_and_revert <phase> <expected revert exit>
  local rc
  set_protection --deletion-protection-enabled
  wait_settled
  rc="$(run_drift "${WORK_DIR}/drift-$1.log")"
  if [ "${rc}" != "1" ] || ! grep -q "Replicas" "${WORK_DIR}/drift-$1.log"; then
    echo "FAIL: $1: drift exited ${rc}; expected exit 1 naming Replicas" >&2
    cat "${WORK_DIR}/drift-$1.log" >&2
    exit 1
  fi
  rc="$(run_drift "${WORK_DIR}/revert-$1.log" --revert --yes)"
  if [ "${rc}" != "$2" ]; then
    echo "FAIL: $1: drift --revert exited ${rc}, expected $2" >&2
    cat "${WORK_DIR}/revert-$1.log" >&2
    exit 1
  fi
}

table_member() { # usage: table_member <member>
  aws dynamodb describe-table --table-name "${TABLE}" --region "${REGION}" --query "Table.$1" --output text
}

stream_tags() {
  local arn
  arn="$(table_member LatestStreamArn)" || return 1
  aws dynamodb list-tags-of-resource --region "${REGION}" --resource-arn "${arn}" --output json |
    jq -r '[.Tags[] | "\(.Key)=\(.Value)"] | sort | join(",")'
}

wait_stream_tags() { # usage: wait_stream_tags <expected> <phase>
  local i tags=""
  for i in $(seq 1 24); do
    tags="$(stream_tags)" || return 1
    if [ "${tags}" = "$1" ]; then return 0; fi
    sleep 5
  done
  echo "FAIL: $2: the stream's tags are '${tags}', expected '$1'" >&2
  exit 1
}

tag_stream_by_hand() { # usage: tag_stream_by_hand <expected tags after it> <phase> <Key=..,Value=..>...
  local arn expected="$1" phase="$2"
  shift 2
  arn="$(table_member LatestStreamArn)" || return 1
  aws dynamodb tag-resource --region "${REGION}" --resource-arn "${arn}" --tags "$@"
  wait_stream_tags "${expected}" "${phase} (premise)"
}

# An edit by hand is in place: drift names it, and the revert takes it back.
report_and_revert() { # usage: report_and_revert <phase> <text drift must name>
  local rc
  rc="$(run_drift "${WORK_DIR}/drift-$1.log")"
  if [ "${rc}" != "1" ] || ! grep -q "$2" "${WORK_DIR}/drift-$1.log"; then
    echo "FAIL: $1: drift exited ${rc}; expected exit 1 naming '$2' (issue #9661)" >&2
    cat "${WORK_DIR}/drift-$1.log" >&2
    exit 1
  fi
  rc="$(run_drift "${WORK_DIR}/revert-$1.log" --revert --yes)"
  if [ "${rc}" != "0" ]; then
    echo "FAIL: $1: drift --revert exited ${rc}, expected 0" >&2
    cat "${WORK_DIR}/revert-$1.log" >&2
    exit 1
  fi
  wait_settled
}

assert_no_drift() { # usage: assert_no_drift <phase>
  local rc
  rc="$(run_drift "${WORK_DIR}/clean-$1.log")"
  if [ "${rc}" != "0" ]; then
    echo "FAIL: $1: drift exited ${rc} on an untouched table, expected 0" >&2
    cat "${WORK_DIR}/clean-$1.log" >&2
    exit 1
  fi
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  set_protection --no-deletion-protection-enabled >/dev/null 2>&1
  if [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  if ! out="$(aws dynamodb delete-table --table-name "${TABLE}" --region "${REGION}" 2>&1)"; then
    if ! grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${out}"; then
      echo "WARN: cleanup could not delete ${TABLE} in ${REGION}; delete it by hand" >&2
    fi
  fi
  if ! out="$(aws kinesis delete-stream --stream-name "${STREAM}" --enforce-consumer-deletion --region "${REGION}" 2>&1)"; then
    if ! grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${out}"; then
      echo "WARN: cleanup could not delete ${STREAM} in ${REGION}; delete it by hand" >&2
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

echo "==> Phase 1: deploy (tag purpose=one)"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
wait_settled
wait_stream_destination
assert_notes "false|false" "Phase 1"

echo "==> Phase 2: update the replica's tag; the read after it must show what was sent"
CDKD_TEST_UPDATE=tags node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
wait_settled
TAG="$(aws dynamodb list-tags-of-resource --region "${REGION}" --output text --query "Tags[?Key=='purpose'].Value" \
  --resource-arn "$(aws dynamodb describe-table --table-name "${TABLE}" --region "${REGION}" --query Table.TableArn --output text)")"
[ "${TAG}" = "two" ] || { echo "FAIL: Phase 2: the tag is '${TAG}', expected two (the update premise)" >&2; exit 1; }
assert_notes "false|false" "Phase 2"
assert_no_diff "phase2"

echo "==> Phase 3: deletion protection on out of band; drift --revert turns it off"
protect_and_revert "phase3" 0
wait_settled
[ "$(protection)" = "False" ] || { echo "FAIL: Phase 3: deletion protection is still on after the revert" >&2; exit 1; }
assert_notes "false|false" "Phase 3"
assert_no_diff "phase3"

echo "==> Phase 4: the declared stream tags of the replica, edited and added to by hand (issue #9661)"
assert_no_drift "phase4"
tag_stream_by_hand "extra=x,team=hand" "Phase 4" Key=team,Value=hand Key=extra,Value=x
report_and_revert "phase4" "ReplicaStreamSpecification"
wait_stream_tags "team=core" "Phase 4"
assert_no_drift "phase4-reverted"

echo "==> Phase 5: a deploy that changes the replica's tag leaves a stream tag added by hand reported"
tag_stream_by_hand "extra=x,team=core" "Phase 5" Key=extra,Value=x
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
wait_settled
wait_stream_tags "extra=x,team=core" "Phase 5"
assert_notes "false|false" "Phase 5"
report_and_revert "phase5" "ReplicaStreamSpecification"
wait_stream_tags "team=core" "Phase 5"

echo "==> Phase 6: the declared replication mode, turned off by hand"
[ "$(table_member GlobalTableSettingsReplicationMode)" = "ENABLED" ] || { echo "FAIL: Phase 6: the mode is not ENABLED (premise)" >&2; exit 1; }
aws dynamodb update-table --table-name "${TABLE}" --region "${REGION}" --global-table-settings-replication-mode DISABLED >/dev/null
wait_settled
report_and_revert "phase6" "GlobalTableSettingsReplicationMode"
[ "$(table_member GlobalTableSettingsReplicationMode)" = "ENABLED" ] || { echo "FAIL: Phase 6: the revert did not turn the mode on again" >&2; exit 1; }
assert_no_drift "phase6-reverted"

echo "==> Phase 7: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "table ${TABLE} still exists in ${REGION} after destroy" aws dynamodb describe-table --table-name "${TABLE}" --region "${REGION}"
assert_gone "stream ${STREAM} still exists in ${REGION} after destroy" aws kinesis describe-stream-summary --stream-name "${STREAM}" --region "${REGION}"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    table, stream and state gone"

trap - EXIT INT TERM
rm -rf "${WORK_DIR}"
echo "[verify] PASS — a GlobalTable replica update leaves Replicas shown: drift --revert reverts it, diff shows no change (issue #9512), and its declared stream tags and replication mode are compared (issue #9661); all phases passed"
