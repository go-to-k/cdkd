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

# The in-update arm names a role from a secret: sweep the state's object versions too.
. "$(cd "$(dirname "$0")/.." && pwd)/s3-versions.sh"

cd "$(dirname "$0")"

export AWS_CLI_AUTO_PROMPT=off AWS_PAGER=

STACK="CdkdDestroyForceQuitInflight"
REGION="${AWS_REGION:-us-east-1}"
PREFIX="cdkd/${STACK}/${REGION}"
STATE_KEY="${PREFIX}/state.json"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
LOCK_KEY="${PREFIX}/lock.json"

TABLE_NAME="${STACK}-table"
# Per run: Kinesis applies a stream's KMS key at most 25 times a rolling day, per stream name.
STREAM_NAME="${STACK}-stream-$(date +%s)"
export CDKD_TEST_STREAM_NAME="${STREAM_NAME}"
QUEUE_NAME="${STACK}-queue"
ROLE_NAME="${STACK}-role"
GROUP_NAME="${STACK}-grp"
SCHED_NAME="${STACK}-sched"
RB_STREAM_NAME="${STACK}-rb-stream"
RB_BAD_NAME="${STACK}-rb-bad"
RA_V1_NAME="${STACK}-ra-stream-v1"
RA_V2_NAME="${STACK}-ra-stream-v2"
RA_BAD_NAME="${STACK}-ra-bad"
IU_V1_NAME="${STACK}-iu-role-v1"
IU_V2_NAME="${STACK}-iu-role-v2"
IU_ID="IuRole"
# Per run: a force-deleted secret's name can stay taken for a while.
IU_SECRET="cdkd-integ/${STACK}/iu-name-$(date +%s)"
export CDKD_TEST_IU_SECRET="${IU_SECRET}"
IU_SECRET_CREATED=""
Q_ID="Q63C6E3AB"

LOCAL_DIST="${PWD}/../../../dist/cli.js"
LOG_DIR=""
DESTROY_PID=""
DIFF_VERDICT=""

sweep_unrecorded_leftovers() {
  (
    set +eu
    case "${STACK}" in
      CdkdDestroyForceQuitInflight) ;;
      *)
        echo "WARN: teardown sweep refused: unexpected stack name '${STACK}'" >&2
        exit 0
        ;;
    esac
    aws scheduler delete-schedule --region "${REGION}" --name "${SCHED_NAME}" \
      --group-name "${GROUP_NAME}" >/dev/null 2>&1
    aws scheduler delete-schedule-group --region "${REGION}" --name "${GROUP_NAME}" >/dev/null 2>&1
    aws dynamodb delete-table --region "${REGION}" --table-name "${TABLE_NAME}" >/dev/null 2>&1
    aws kinesis delete-stream --region "${REGION}" --stream-name "${STREAM_NAME}" \
      --enforce-consumer-deletion >/dev/null 2>&1
    aws kinesis delete-stream --region "${REGION}" --stream-name "${RB_STREAM_NAME}" \
      --enforce-consumer-deletion >/dev/null 2>&1
    aws kinesis delete-stream --region "${REGION}" --stream-name "${RA_V1_NAME}" \
      --enforce-consumer-deletion >/dev/null 2>&1
    aws kinesis delete-stream --region "${REGION}" --stream-name "${RA_V2_NAME}" \
      --enforce-consumer-deletion >/dev/null 2>&1
    local url q
    for q in "${QUEUE_NAME}" "${RB_BAD_NAME}" "${RA_BAD_NAME}"; do
      url="$(aws sqs get-queue-url --region "${REGION}" --queue-name "${q}" \
        --query QueueUrl --output text 2>/dev/null)"
      [ -n "${url}" ] && [ "${url}" != "None" ] \
        && aws sqs delete-queue --region "${REGION}" --queue-url "${url}" >/dev/null 2>&1
    done
    local pol r
    for r in "${ROLE_NAME}" "${IU_V1_NAME}" "${IU_V2_NAME}"; do
      for pol in $(aws iam list-role-policies --role-name "${r}" \
        --query 'PolicyNames[]' --output text 2>/dev/null); do
        aws iam delete-role-policy --role-name "${r}" --policy-name "${pol}" >/dev/null 2>&1
      done
      aws iam delete-role --role-name "${r}" >/dev/null 2>&1
    done
    if [ -n "${IU_SECRET_CREATED}" ]; then
      aws secretsmanager delete-secret --region "${REGION}" --secret-id "${IU_SECRET}" \
        --force-delete-without-recovery >/dev/null 2>&1
    fi
    exit 0
  )
}

cleanup() {
  echo "==> Cleanup: dropping any leftover destroy, lock, stack and state"
  set +eu
  if [ -n "${DESTROY_PID}" ] && kill -0 "${DESTROY_PID}" 2>/dev/null; then
    kill -KILL "${DESTROY_PID}" 2>/dev/null
    wait "${DESTROY_PID}" 2>/dev/null
  fi
  if [ -f "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    node "${LOCAL_DIST}" force-unlock "${STACK}" --state-bucket "${STATE_BUCKET}" \
      --stack-region "${REGION}" --yes >/dev/null 2>&1
    if aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" >/dev/null 2>&1; then
      node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" \
        --region "${REGION}" --force >/dev/null 2>&1
    fi
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" --yes >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/${PREFIX}/" --recursive >/dev/null 2>&1
    s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" noncurrent
  fi
  sweep_unrecorded_leftovers
  [ -n "${LOG_DIR}" ] && rm -rf "${LOG_DIR}"
  set -eu
}

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

state_body() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}"
}

strip_ansi() {
  sed 's/\x1b\[[0-9;]*m//g' "$1"
}

# A resource still DELETING reads as present: let the deletes the destroy sent finish first. SQS
# refuses a deleted queue's name for 60 s.
wait_deletes_settle() {
  local waited=0 table stream
  if gone_probe aws sqs get-queue-url --region "${REGION}" --queue-name "${QUEUE_NAME}"; then
    echo "    queue deleted: waiting 65 s before its name is free again"
    sleep 65
  fi
  while true; do
    table="gone"
    if ! gone_probe aws dynamodb describe-table --region "${REGION}" --table-name "${TABLE_NAME}"; then
      # The delete can finish between the probe and this read: a second gone-probe settles it.
      table="$(aws dynamodb describe-table --region "${REGION}" --table-name "${TABLE_NAME}" \
        --query Table.TableStatus --output text)" \
        || { gone_probe aws dynamodb describe-table --region "${REGION}" --table-name "${TABLE_NAME}" || return 1; table="gone"; }
    fi
    stream="gone"
    if ! gone_probe aws kinesis describe-stream-summary --region "${REGION}" --stream-name "${STREAM_NAME}"; then
      stream="$(aws kinesis describe-stream-summary --region "${REGION}" --stream-name "${STREAM_NAME}" \
        --query StreamDescriptionSummary.StreamStatus --output text)" \
        || { gone_probe aws kinesis describe-stream-summary --region "${REGION}" --stream-name "${STREAM_NAME}" || return 1; stream="gone"; }
    fi
    if [ "${table}" != "DELETING" ] && [ "${stream}" != "DELETING" ]; then
      echo "    table: ${table}, stream: ${stream}"
      return 0
    fi
    if [ "${waited}" -ge 300 ]; then
      echo "FAIL: the table or stream was still DELETING after 300 s" >&2
      exit 1
    fi
    sleep 5
    waited=$((waited + 5))
  done
}

assert_all_live() { # usage: assert_all_live <phase>
  local phase="$1" status n body
  status="$(aws dynamodb describe-table --region "${REGION}" --table-name "${TABLE_NAME}" \
    --query Table.TableStatus --output text)" || return 1
  [ "${status}" = "ACTIVE" ] || { echo "FAIL: ${phase}: table status ${status}, expected ACTIVE" >&2; exit 1; }
  status="$(aws kinesis describe-stream-summary --region "${REGION}" --stream-name "${STREAM_NAME}" \
    --query StreamDescriptionSummary.StreamStatus --output text)" || return 1
  [ "${status}" = "ACTIVE" ] || { echo "FAIL: ${phase}: stream status ${status}, expected ACTIVE" >&2; exit 1; }
  aws sqs get-queue-url --region "${REGION}" --queue-name "${QUEUE_NAME}" >/dev/null \
    || { echo "FAIL: ${phase}: queue ${QUEUE_NAME} missing" >&2; exit 1; }
  aws iam get-role --role-name "${ROLE_NAME}" >/dev/null \
    || { echo "FAIL: ${phase}: role ${ROLE_NAME} missing" >&2; exit 1; }
  n="$(aws iam list-role-policies --role-name "${ROLE_NAME}" --query 'length(PolicyNames)' --output text)" || return 1
  [ "${n}" -ge 1 ] || { echo "FAIL: ${phase}: role ${ROLE_NAME} has no inline policy" >&2; exit 1; }
  aws scheduler get-schedule-group --region "${REGION}" --name "${GROUP_NAME}" >/dev/null \
    || { echo "FAIL: ${phase}: schedule group ${GROUP_NAME} missing" >&2; exit 1; }
  aws scheduler get-schedule --region "${REGION}" --name "${SCHED_NAME}" --group-name "${GROUP_NAME}" >/dev/null \
    || { echo "FAIL: ${phase}: schedule ${SCHED_NAME} missing" >&2; exit 1; }
  body="$(state_body)" || { echo "FAIL: ${phase}: state.json unreadable" >&2; exit 1; }
  if ! jq -e '
    [.resources[].resourceType] as $t
    | all("AWS::DynamoDB::Table", "AWS::Kinesis::Stream", "AWS::SQS::Queue", "AWS::IAM::Role",
          "AWS::IAM::Policy", "AWS::Scheduler::ScheduleGroup", "AWS::Scheduler::Schedule";
          . as $want | ($t | index($want)) != null)
  ' <<<"${body}" >/dev/null; then
    echo "FAIL: ${phase}: state.json lacks a record of a declared resource type" >&2
    exit 1
  fi
  # A suspect AWS still reports stays named for the next deploy; an all-records marker must not.
  if jq -e 'has("destroyUnsettled") and ((.destroyUnsettled.inFlight | type) != "array")' <<<"${body}" >/dev/null; then
    echo "FAIL: ${phase}: state.json still marks every record suspect after the deploy" >&2
    exit 1
  fi
  echo "    OK: ${phase}: every resource exists in AWS and in state, and no record is left unchecked"
}

run_interrupted_destroy() { # usage: run_interrupted_destroy kill|force-quit
  local mode="$1" log="${LOG_DIR}/destroy-$1.log" rc waited=0
  node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" --force >"${log}" 2>&1 &
  DESTROY_PID=$!
  while ! grep -qE '✓ .* deleted' <<<"$(strip_ansi "${log}")"; do
    if ! kill -0 "${DESTROY_PID}" 2>/dev/null; then
      echo "FAIL: ${mode}: the destroy exited before any resource printed deleted" >&2
      cat "${log}" >&2
      exit 1
    fi
    if [ "${waited}" -ge 300 ]; then
      echo "FAIL: ${mode}: no deleted line within 300 s" >&2
      cat "${log}" >&2
      exit 1
    fi
    sleep 0.5
    waited=$((waited + 1))
  done
  if ! kill -0 "${DESTROY_PID}" 2>/dev/null; then
    echo "FAIL: ${mode}: the destroy finished before it could be interrupted" >&2
    exit 1
  fi
  if [ "${mode}" = "kill" ]; then
    kill -KILL "${DESTROY_PID}"
  else
    kill -INT "${DESTROY_PID}"
    sleep 0.2
    kill -INT "${DESTROY_PID}"
  fi
  rc=0
  wait "${DESTROY_PID}" || rc=$?
  DESTROY_PID=""
  echo "    destroy output (rc ${rc}):"
  sed 's/^/      | /' "${log}"
  if [ "${mode}" = "kill" ] && [ "${rc}" -ne 137 ]; then
    echo "FAIL: kill: the destroy exited ${rc}, expected 137" >&2
    exit 1
  fi
  if [ "${mode}" = "force-quit" ]; then
    if [ "${rc}" -ne 130 ]; then
      echo "FAIL: force-quit: the destroy exited ${rc}, expected 130" >&2
      exit 1
    fi
    if ! grep -qF 'Force-quit: stack lock may not be released.' "${log}"; then
      echo "FAIL: force-quit: the destroy did not print the force-quit line" >&2
      exit 1
    fi
  fi
}

assert_marked() { # usage: assert_marked kill|force-quit
  local body
  body="$(state_body)" || { echo "FAIL: $1: no state.json after the interrupted destroy" >&2; exit 1; }
  if ! jq -e '.destroyUnsettled | type == "object"' <<<"${body}" >/dev/null; then
    echo "FAIL: $1: state.json carries no destroyUnsettled marker after the interrupted destroy" >&2
    exit 1
  fi
  if [ "$1" = "kill" ] && ! jq -e '.destroyUnsettled | has("inFlight") | not' <<<"${body}" >/dev/null; then
    echo "FAIL: kill: the marker names in-flight deletes, though a kill writes nothing" >&2
    exit 1
  fi
  if [ "$1" = "force-quit" ] && ! jq -e '(.destroyUnsettled.inFlight | type == "array") and (.destroyUnsettled.inFlight | length >= 1)' <<<"${body}" >/dev/null; then
    echo "FAIL: force-quit: the marker names no in-flight delete: $(jq -c '.destroyUnsettled' <<<"${body}")" >&2
    exit 1
  fi
  echo "    OK: $1: state.json carries $(jq -c '.destroyUnsettled | del(.since)' <<<"${body}")"
}

redeploy_and_assert() { # usage: redeploy_and_assert kill|force-quit
  local log="${LOG_DIR}/deploy-$1.log" n
  if aws s3api head-object --bucket "${STATE_BUCKET}" --key "${LOCK_KEY}" >/dev/null 2>&1; then
    node "${LOCAL_DIST}" force-unlock "${STACK}" --state-bucket "${STATE_BUCKET}" \
      --stack-region "${REGION}" --yes
  fi
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" --yes >"${log}" 2>&1 || {
    echo "FAIL: $1: the deploy after the interrupted destroy failed:" >&2
    cat "${log}" >&2
    exit 1
  }
  sed 's/^/      | /' "${log}"
  n="$(grep -cF 'was deleted by an interrupted cdkd destroy; re-creating it.' <<<"$(strip_ansi "${log}")" || true)"
  if [ "${n}" -lt 1 ]; then
    echo "FAIL: $1: the deploy re-created nothing the interrupted destroy deleted" >&2
    exit 1
  fi
  echo "    OK: $1: the deploy re-created ${n} resource(s) the interrupted destroy deleted"
  assert_all_live "$1" || { echo "FAIL: $1: an AWS read failed while checking the resources" >&2; exit 1; }
}

# A deploy removing the stream, stopped once AWS reports the stream DELETING while the deploy's
# cleanup still waits on that delete (#9207).
run_interrupted_removal() { # usage: run_interrupted_removal kill|force-quit
  local mode="$1" log="${LOG_DIR}/removal-$1.log" rc waited=0 status
  CDKD_TEST_DROP_STREAM=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" --yes >"${log}" 2>&1 &
  DESTROY_PID=$!
  while true; do
    if ! kill -0 "${DESTROY_PID}" 2>/dev/null; then
      echo "FAIL: removal-${mode}: the deploy exited before the stream's delete could be interrupted" >&2
      cat "${log}" >&2
      exit 1
    fi
    if grep -qF 'Deleting 1 resource(s)' <<<"$(strip_ansi "${log}")"; then
      status="gone"
      if ! gone_probe aws kinesis describe-stream-summary --region "${REGION}" --stream-name "${STREAM_NAME}"; then
        status="$(aws kinesis describe-stream-summary --region "${REGION}" --stream-name "${STREAM_NAME}" \
          --query StreamDescriptionSummary.StreamStatus --output text)" \
          || { gone_probe aws kinesis describe-stream-summary --region "${REGION}" --stream-name "${STREAM_NAME}" || return 1; status="gone"; }
      fi
      [ "${status}" = "ACTIVE" ] || break
    fi
    if [ "${waited}" -ge 600 ]; then
      echo "FAIL: removal-${mode}: the stream's delete did not start within 300 s" >&2
      cat "${log}" >&2
      exit 1
    fi
    sleep 0.5
    waited=$((waited + 1))
  done
  if [ "${mode}" = "kill" ]; then
    kill -KILL "${DESTROY_PID}"
  else
    kill -INT "${DESTROY_PID}"
    sleep 0.2
    kill -INT "${DESTROY_PID}"
  fi
  rc=0
  wait "${DESTROY_PID}" || rc=$?
  DESTROY_PID=""
  echo "    deploy output (rc ${rc}, stream ${status} at the stop):"
  sed 's/^/      | /' "${log}"
  if [ "${mode}" = "kill" ] && [ "${rc}" -ne 137 ]; then
    echo "FAIL: removal-kill: the deploy exited ${rc}, expected 137" >&2
    exit 1
  fi
  if [ "${mode}" = "force-quit" ] && [ "${rc}" -ne 130 ]; then
    echo "FAIL: removal-force-quit: the deploy exited ${rc}, expected 130" >&2
    exit 1
  fi
}

# Before the redeploy clears it: the stream's record kept, named by a deploy marker. Prints the
# verdict line; the arm fails on it after the symptom check, so a pre-fix run reaches the symptom.
removal_marker_verdict() { # usage: removal_marker_verdict kill|force-quit
  local body id
  body="$(state_body)" || { echo "FAIL: removal-$1: no state.json after the interrupted deploy"; return 0; }
  id="$(jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::Kinesis::Stream") | .key] | .[0] // ""' <<<"${body}")" \
    || { echo "FAIL: removal-$1: state.json is not readable JSON"; return 0; }
  if [ -z "${id}" ]; then
    echo "FAIL: removal-$1: the stream's record left state before the stop, so nothing was interrupted"
    return 0
  fi
  if ! jq -e --arg id "${id}" '.destroyUnsettled.by == "deploy" and ((.destroyUnsettled.inFlight // []) | index($id)) != null' <<<"${body}" >/dev/null; then
    echo "FAIL: removal-$1: state.json keeps ${id} with no deploy marker naming it: $(jq -c '.destroyUnsettled // null' <<<"${body}")"
    return 0
  fi
  if [ "$1" = "force-quit" ] && ! jq -e --arg id "${id}" '.destroyUnsettled.inFlight == [$id]' <<<"${body}" >/dev/null; then
    echo "FAIL: removal-force-quit: the force-quit did not narrow the marker to ${id}: $(jq -c '.destroyUnsettled' <<<"${body}")"
    return 0
  fi
  echo "OK: removal-$1: state.json keeps ${id}, marked $(jq -c '.destroyUnsettled | del(.since)' <<<"${body}")"
}

redeploy_after_removal() { # usage: redeploy_after_removal kill|force-quit
  local log="${LOG_DIR}/readd-$1.log" n
  if aws s3api head-object --bucket "${STATE_BUCKET}" --key "${LOCK_KEY}" >/dev/null 2>&1; then
    node "${LOCAL_DIST}" force-unlock "${STACK}" --state-bucket "${STATE_BUCKET}" \
      --stack-region "${REGION}" --yes
  fi
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" --yes >"${log}" 2>&1 || {
    echo "FAIL: removal-$1: the deploy adding the stream back failed:" >&2
    cat "${log}" >&2
    exit 1
  }
  sed 's/^/      | /' "${log}"
  if gone_probe aws kinesis describe-stream-summary --region "${REGION}" --stream-name "${STREAM_NAME}"; then
    echo "FAIL: removal-$1: the deploy adding the stream back left it missing from AWS" >&2
    exit 1
  fi
  n="$(grep -cF 'was deleted by an earlier cdkd deploy or rollback; re-creating it.' <<<"$(strip_ansi "${log}")" || true)"
  if [ "${n}" -ne 1 ]; then
    echo "FAIL: removal-$1: expected 1 re-created line naming the interrupted deploy, got ${n}" >&2
    exit 1
  fi
  echo "    OK: removal-$1: the deploy re-created the stream the interrupted deploy deleted"
  assert_all_live "removal-$1" || { echo "FAIL: removal-$1: an AWS read failed while checking the resources" >&2; exit 1; }
  if jq -e 'has("destroyUnsettled")' <<<"$(state_body)" >/dev/null; then
    echo "FAIL: removal-$1: state.json still carries a marker after the deploy settled it" >&2
    exit 1
  fi
}

# A deploy moving the table to partition key pk2 under --replace: its create-first attempt collides
# with the table's name, so the old table is deleted first. Stopped once AWS reports it DELETING,
# before the new table exists (#9227).
run_interrupted_replacement() { # usage: run_interrupted_replacement kill|force-quit
  local mode="$1" log="${LOG_DIR}/replace-$1.log" rc waited=0 status=""
  CDKD_TEST_TABLE_KEY=pk2 node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" --yes --replace --force-stateful-recreation >"${log}" 2>&1 &
  DESTROY_PID=$!
  while true; do
    if ! kill -0 "${DESTROY_PID}" 2>/dev/null; then
      echo "FAIL: replace-${mode}: the deploy exited before the old table's delete could be interrupted" >&2
      cat "${log}" >&2
      exit 1
    fi
    if grep -qF "Create-first collided with the existing resource's name" <<<"$(strip_ansi "${log}")"; then
      status="gone"
      if ! gone_probe aws dynamodb describe-table --region "${REGION}" --table-name "${TABLE_NAME}"; then
        status="$(aws dynamodb describe-table --region "${REGION}" --table-name "${TABLE_NAME}" \
          --query Table.TableStatus --output text)" \
          || { gone_probe aws dynamodb describe-table --region "${REGION}" --table-name "${TABLE_NAME}" || return 1; status="gone"; }
      fi
      [ "${status}" = "ACTIVE" ] || break
    fi
    if [ "${waited}" -ge 600 ]; then
      echo "FAIL: replace-${mode}: the old table's delete did not start within 600 polls" >&2
      cat "${log}" >&2
      exit 1
    fi
    sleep 0.5
    waited=$((waited + 1))
  done
  if [ "${mode}" = "kill" ]; then
    kill -KILL "${DESTROY_PID}"
  else
    kill -INT "${DESTROY_PID}"
    sleep 0.2
    kill -INT "${DESTROY_PID}"
  fi
  rc=0
  wait "${DESTROY_PID}" || rc=$?
  DESTROY_PID=""
  echo "    deploy output (rc ${rc}, table ${status} at the stop):"
  sed 's/^/      | /' "${log}"
  if [ "${mode}" = "kill" ] && [ "${rc}" -ne 137 ]; then
    echo "FAIL: replace-kill: the deploy exited ${rc}, expected 137" >&2
    exit 1
  fi
  if [ "${mode}" = "force-quit" ] && [ "${rc}" -ne 130 ]; then
    echo "FAIL: replace-force-quit: the deploy exited ${rc}, expected 130" >&2
    exit 1
  fi
}

# The stop must land before the new table exists: a table keyed pk2 means the window was missed.
assert_stopped_before_recreate() { # usage: assert_stopped_before_recreate kill|force-quit
  local key
  if gone_probe aws dynamodb describe-table --region "${REGION}" --table-name "${TABLE_NAME}"; then
    return 0
  fi
  key="$(aws dynamodb describe-table --region "${REGION}" --table-name "${TABLE_NAME}" \
    --query 'Table.KeySchema[?KeyType==`HASH`].AttributeName | [0]' --output text)" || return 1
  if [ "${key}" = "pk2" ]; then
    echo "FAIL: replace-$1: the stop landed after the new table was created, so nothing was interrupted" >&2
    exit 1
  fi
}

# Before the redeploy clears it: the table's record names the deleted table, under a deploy marker.
# Prints the verdict line; the arm fails on it after the symptom check.
replacement_marker_verdict() { # usage: replacement_marker_verdict kill|force-quit
  local body id
  body="$(state_body)" || { echo "FAIL: replace-$1: no state.json after the interrupted deploy"; return 0; }
  id="TableCD117FA1"
  if ! jq -e --arg id "${id}" '.resources | has($id)' <<<"${body}" >/dev/null; then
    echo "FAIL: replace-$1: state.json holds no record of ${id}"
    return 0
  fi
  if ! jq -e --arg id "${id}" '.destroyUnsettled.by == "deploy" and ((.destroyUnsettled.inFlight // []) | index($id)) != null' <<<"${body}" >/dev/null; then
    echo "FAIL: replace-$1: state.json keeps ${id} with no deploy marker naming it: $(jq -c '.destroyUnsettled // null' <<<"${body}")"
    return 0
  fi
  echo "OK: replace-$1: state.json keeps ${id}, marked $(jq -c '.destroyUnsettled | del(.since)' <<<"${body}")"
}

# The template change reverted (partition key pk again): the deploy must re-create the table.
redeploy_reverted_replacement() { # usage: redeploy_reverted_replacement kill|force-quit
  local log="${LOG_DIR}/revert-$1.log" n key body
  if aws s3api head-object --bucket "${STATE_BUCKET}" --key "${LOCK_KEY}" >/dev/null 2>&1; then
    node "${LOCAL_DIST}" force-unlock "${STACK}" --state-bucket "${STATE_BUCKET}" \
      --stack-region "${REGION}" --yes
  fi
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" --yes >"${log}" 2>&1 || {
    echo "FAIL: replace-$1: the deploy with the key change reverted failed:" >&2
    cat "${log}" >&2
    exit 1
  }
  sed 's/^/      | /' "${log}"
  if gone_probe aws dynamodb describe-table --region "${REGION}" --table-name "${TABLE_NAME}"; then
    echo "FAIL: replace-$1: the deploy with the key change reverted left the table missing from AWS" >&2
    exit 1
  fi
  key="$(aws dynamodb describe-table --region "${REGION}" --table-name "${TABLE_NAME}" \
    --query 'Table.KeySchema[?KeyType==`HASH`].AttributeName | [0]' --output text)" || return 1
  [ "${key}" = "pk" ] || { echo "FAIL: replace-$1: the table's partition key is ${key}, expected pk" >&2; exit 1; }
  n="$(grep -cF 'was deleted by an earlier cdkd deploy or rollback; re-creating it.' <<<"$(strip_ansi "${log}")" || true)"
  if [ "${n}" -ne 1 ]; then
    echo "FAIL: replace-$1: expected 1 re-created line naming the interrupted deploy, got ${n}" >&2
    exit 1
  fi
  echo "    OK: replace-$1: the deploy re-created the table the interrupted replacement deleted"
  assert_all_live "replace-$1" || { echo "FAIL: replace-$1: an AWS read failed while checking the resources" >&2; exit 1; }
  body="$(state_body)" || { echo "FAIL: replace-$1: state.json unreadable" >&2; exit 1; }
  if jq -e 'has("destroyUnsettled")' <<<"${body}" >/dev/null; then
    echo "FAIL: replace-$1: state.json still carries a marker after the deploy settled it" >&2
    exit 1
  fi
}

# The rollback stream's status, "gone" once AWS no longer lists it.
rb_stream_status() {
  if gone_probe aws kinesis describe-stream-summary --region "${REGION}" --stream-name "${RB_STREAM_NAME}"; then
    echo "gone"
    return 0
  fi
  aws kinesis describe-stream-summary --region "${REGION}" --stream-name "${RB_STREAM_NAME}" \
    --query StreamDescriptionSummary.StreamStatus --output text \
    || { gone_probe aws kinesis describe-stream-summary --region "${REGION}" --stream-name "${RB_STREAM_NAME}" || return 1; echo "gone"; }
}

# A deploy adding RbStream, changing the queue in place and adding RbBad, which AWS refuses: the
# automatic rollback reverts the queue first, then deletes RbStream. Killed once AWS reports
# RbStream no longer ACTIVE, before the rollback's step save drops its record (#9242).
run_interrupted_rollback() { # usage: run_interrupted_rollback kill
  local mode="$1" log="${LOG_DIR}/rollback-$1.log" rc waited=0 status=""
  CDKD_TEST_ROLLBACK=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" --yes >"${log}" 2>&1 &
  DESTROY_PID=$!
  while true; do
    if ! kill -0 "${DESTROY_PID}" 2>/dev/null; then
      echo "FAIL: rollback-${mode}: the deploy exited before its rollback's delete could be interrupted" >&2
      cat "${log}" >&2
      exit 1
    fi
    if grep -qF 'Rollback: Deleting created resource RbStream' <<<"$(strip_ansi "${log}")"; then
      status="$(rb_stream_status)" || return 1
      [ "${status}" = "ACTIVE" ] || break
    fi
    if [ "${waited}" -ge 600 ]; then
      echo "FAIL: rollback-${mode}: the rollback's delete of RbStream did not start within 600 polls" >&2
      cat "${log}" >&2
      exit 1
    fi
    sleep 0.5
    waited=$((waited + 1))
  done
  kill -KILL "${DESTROY_PID}"
  rc=0
  wait "${DESTROY_PID}" || rc=$?
  DESTROY_PID=""
  echo "    deploy output (rc ${rc}, RbStream ${status} at the stop):"
  sed 's/^/      | /' "${log}"
  if [ "${rc}" -ne 137 ]; then
    echo "FAIL: rollback-${mode}: the deploy exited ${rc}, expected 137" >&2
    exit 1
  fi
  if ! grep -qF "Rollback: ${Q_ID} restored successfully" <<<"$(strip_ansi "${log}")"; then
    echo "FAIL: rollback-${mode}: the rollback did not revert ${Q_ID} before the stop, so no revert was interrupted" >&2
    exit 1
  fi
}

# Before the redeploy: RbStream's record kept under a deploy marker, the queue's record reverted.
# Prints the verdict line; the arm fails on it after the symptom check.
rollback_marker_verdict() { # usage: rollback_marker_verdict kill
  local body
  body="$(state_body)" || { echo "FAIL: rollback-$1: no state.json after the interrupted rollback"; return 0; }
  if ! jq -e '.resources | has("RbStream")' <<<"${body}" >/dev/null; then
    echo "FAIL: rollback-$1: RbStream's record left state before the stop, so nothing was interrupted"
    return 0
  fi
  if ! jq -e '.destroyUnsettled.by == "deploy" and ((.destroyUnsettled.inFlight // []) | index("RbStream")) != null' <<<"${body}" >/dev/null; then
    echo "FAIL: rollback-$1: state.json keeps RbStream with no deploy marker naming it: $(jq -c '.destroyUnsettled // null' <<<"${body}")"
    return 0
  fi
  if ! jq -e --arg id "${Q_ID}" '.resources[$id].properties | has("VisibilityTimeout") | not' <<<"${body}" >/dev/null; then
    echo "FAIL: rollback-$1: state.json keeps ${Q_ID} at the failed deploy's VisibilityTimeout after its revert"
    return 0
  fi
  echo "OK: rollback-$1: state.json keeps RbStream, marked $(jq -c '.destroyUnsettled | del(.since)' <<<"${body}"), and ${Q_ID} reverted"
}

# Fix forward: the same change with RbBad valid. RbStream is re-created and the queue updated.
redeploy_fixed_forward() { # usage: redeploy_fixed_forward kill
  local log="${LOG_DIR}/forward-$1.log" n status vt url planned waited=0
  while true; do
    status="$(rb_stream_status)" || return 1
    [ "${status}" = "DELETING" ] || break
    if [ "${waited}" -ge 60 ]; then
      echo "FAIL: rollback-$1: RbStream was still DELETING after 300 s" >&2
      exit 1
    fi
    sleep 5
    waited=$((waited + 1))
  done
  if aws s3api head-object --bucket "${STATE_BUCKET}" --key "${LOCK_KEY}" >/dev/null 2>&1; then
    node "${LOCAL_DIST}" force-unlock "${STACK}" --state-bucket "${STATE_BUCKET}" \
      --stack-region "${REGION}" --yes
  fi
  # The preview must plan what the deploy does: RbStream created, the queue updated.
  DIFF_VERDICT="OK"
  if CDKD_TEST_ROLLBACK=true CDKD_TEST_ROLLBACK_FIXED=true node "${LOCAL_DIST}" diff "${STACK}" --json \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" </dev/null \
    >"${LOG_DIR}/diff-$1.json" 2>"${LOG_DIR}/diff-$1.err"; then
    planned="$(node -e '
      const nodes = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
      const of = (id) => nodes.flatMap((n) => n.changes).find((c) => c.logicalId === id)?.changeType ?? "NONE";
      console.log(`RbStream=${of("RbStream")} ${process.argv[2]}=${of(process.argv[2])}`);
    ' "${LOG_DIR}/diff-$1.json" "${Q_ID}")" || return 1
    [ "${planned}" = "RbStream=CREATE ${Q_ID}=UPDATE" ] \
      || DIFF_VERDICT="FAIL: rollback-$1: cdkd diff planned '${planned}', expected 'RbStream=CREATE ${Q_ID}=UPDATE'"
  else
    DIFF_VERDICT="FAIL: rollback-$1: cdkd diff failed: $(tail -5 "${LOG_DIR}/diff-$1.err")"
  fi
  echo "    diff: ${DIFF_VERDICT}"
  CDKD_TEST_ROLLBACK=true CDKD_TEST_ROLLBACK_FIXED=true node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${log}" 2>&1 || {
    echo "FAIL: rollback-$1: the fix-forward deploy failed:" >&2
    cat "${log}" >&2
    exit 1
  }
  sed 's/^/      | /' "${log}"
  status="$(rb_stream_status)" || return 1
  [ "${status}" = "ACTIVE" ] || { echo "FAIL: rollback-$1: the fix-forward deploy left RbStream ${status}" >&2; exit 1; }
  url="$(aws sqs get-queue-url --region "${REGION}" --queue-name "${QUEUE_NAME}" --query QueueUrl --output text)" || return 1
  vt="$(aws sqs get-queue-attributes --region "${REGION}" --queue-url "${url}" \
    --attribute-names VisibilityTimeout --query Attributes.VisibilityTimeout --output text)" || return 1
  [ "${vt}" = "60" ] || { echo "FAIL: rollback-$1: the queue's VisibilityTimeout is ${vt} after the fix-forward deploy, expected 60" >&2; exit 1; }
  n="$(grep -cF 'was deleted by an earlier cdkd deploy or rollback; re-creating it.' <<<"$(strip_ansi "${log}")" || true)"
  if [ "${n}" -ne 1 ]; then
    echo "FAIL: rollback-$1: expected 1 re-created line naming the interrupted rollback, got ${n}" >&2
    exit 1
  fi
  if jq -e 'has("destroyUnsettled")' <<<"$(state_body)" >/dev/null; then
    echo "FAIL: rollback-$1: state.json still carries a marker after the deploy settled it" >&2
    exit 1
  fi
  echo "    OK: rollback-$1: the fix-forward deploy re-created RbStream and updated the reverted queue"
}

# A stream's status, "gone" once AWS no longer lists it.
named_stream_status() { # usage: named_stream_status <stream-name>
  if gone_probe aws kinesis describe-stream-summary --region "${REGION}" --stream-name "$1"; then
    echo "gone"
    return 0
  fi
  aws kinesis describe-stream-summary --region "${REGION}" --stream-name "$1" \
    --query StreamDescriptionSummary.StreamStatus --output text \
    || { gone_probe aws kinesis describe-stream-summary --region "${REGION}" --stream-name "$1" || return 1; echo "gone"; }
}

ra_v1_created_at() {
  aws kinesis describe-stream-summary --region "${REGION}" --stream-name "${RA_V1_NAME}" \
    --query StreamDescriptionSummary.StreamCreationTimestamp --output text
}

# RaStream renamed (a create-first replacement; the old stream's delete waits for a success) and
# RaBad refused: the automatic rollback re-adopts the old stream and deletes the new one. Killed
# once AWS reports the new stream no longer ACTIVE, before the step's last save (#9331).
run_interrupted_readopt() { # usage: run_interrupted_readopt kill
  local mode="$1" log="${LOG_DIR}/readopt-$1.log" rc waited=0 status=""
  CDKD_TEST_READOPT=true CDKD_TEST_READOPT_RENAME=true node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force-stateful-recreation --yes \
    >"${log}" 2>&1 &
  DESTROY_PID=$!
  while true; do
    if ! kill -0 "${DESTROY_PID}" 2>/dev/null; then
      echo "FAIL: readopt-${mode}: the deploy exited before its rollback's delete could be interrupted" >&2
      cat "${log}" >&2
      exit 1
    fi
    if grep -qF 'Rollback: Reversing replacement of RaStream' <<<"$(strip_ansi "${log}")"; then
      status="$(named_stream_status "${RA_V2_NAME}")" || return 1
      [ "${status}" = "ACTIVE" ] || break
    fi
    if [ "${waited}" -ge 1200 ]; then
      echo "FAIL: readopt-${mode}: the rollback's delete of ${RA_V2_NAME} did not start within 1200 polls" >&2
      cat "${log}" >&2
      exit 1
    fi
    sleep 0.5
    waited=$((waited + 1))
  done
  kill -KILL "${DESTROY_PID}"
  rc=0
  wait "${DESTROY_PID}" || rc=$?
  DESTROY_PID=""
  echo "    deploy output (rc ${rc}, ${RA_V2_NAME} ${status} at the stop):"
  sed 's/^/      | /' "${log}"
  if [ "${rc}" -ne 137 ]; then
    echo "FAIL: readopt-${mode}: the deploy exited ${rc}, expected 137" >&2
    exit 1
  fi
  if ! grep -qF "re-adopting the surviving old one (${RA_V1_NAME})" <<<"$(strip_ansi "${log}")"; then
    echo "FAIL: readopt-${mode}: the rollback did not take the re-adopt arm for RaStream" >&2
    exit 1
  fi
  if grep -qF 'Rollback: RaStream restored to the surviving old resource' <<<"$(strip_ansi "${log}")"; then
    echo "FAIL: readopt-${mode}: the re-adopt finished before the stop, so nothing was interrupted" >&2
    exit 1
  fi
}

# Before the redeploy: the record names the old stream, and the new one is listed superseded.
# Prints the verdict line; the arm fails on it after the symptom check.
readopt_record_verdict() { # usage: readopt_record_verdict kill
  local body
  body="$(state_body)" || { echo "FAIL: readopt-$1: no state.json after the interrupted rollback"; return 0; }
  if ! jq -e --arg v1 "${RA_V1_NAME}" '.resources.RaStream.physicalId == $v1' <<<"${body}" >/dev/null; then
    echo "FAIL: readopt-$1: state.json records RaStream as $(jq -c '.resources.RaStream.physicalId // null' <<<"${body}"), not the re-adopted ${RA_V1_NAME}"
    return 0
  fi
  if ! jq -e --arg v2 "${RA_V2_NAME}" '[.supersededResources[]? | select(.logicalId == "RaStream") | .state.physicalId] == [$v2]' <<<"${body}" >/dev/null; then
    echo "FAIL: readopt-$1: state.json does not list ${RA_V2_NAME} superseded: $(jq -c '[.supersededResources[]? | .state.physicalId]' <<<"${body}")"
    return 0
  fi
  echo "OK: readopt-$1: state.json records RaStream as ${RA_V1_NAME} and lists ${RA_V2_NAME} superseded"
}

# The template before the rename: the re-adopted stream is kept as it is, never created again.
redeploy_after_readopt() { # usage: redeploy_after_readopt kill <v1 creation timestamp>
  local log="${LOG_DIR}/readopt-redeploy-$1.log" created="$2" status waited=0 body n
  while true; do
    status="$(named_stream_status "${RA_V2_NAME}")" || return 1
    [ "${status}" = "DELETING" ] || break
    if [ "${waited}" -ge 60 ]; then
      echo "FAIL: readopt-$1: ${RA_V2_NAME} was still DELETING after 300 s" >&2
      exit 1
    fi
    sleep 5
    waited=$((waited + 1))
  done
  [ "${status}" = "gone" ] || { echo "FAIL: readopt-$1: ${RA_V2_NAME} is ${status}, but the rollback had sent its delete" >&2; exit 1; }
  if aws s3api head-object --bucket "${STATE_BUCKET}" --key "${LOCK_KEY}" >/dev/null 2>&1; then
    node "${LOCAL_DIST}" force-unlock "${STACK}" --state-bucket "${STATE_BUCKET}" \
      --stack-region "${REGION}" --yes
  fi
  CDKD_TEST_READOPT=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" --yes >"${log}" 2>&1 || {
    echo "FAIL: readopt-$1: the deploy after the kill failed:" >&2
    cat "${log}" >&2
    exit 1
  }
  sed 's/^/      | /' "${log}"
  n="$(grep -cE 'RaStream .*re-creating it\.' <<<"$(strip_ansi "${log}")" || true)"
  if [ "${n}" -ne 0 ]; then
    echo "FAIL: readopt-$1: the deploy dropped RaStream's record and created it again" >&2
    exit 1
  fi
  status="$(named_stream_status "${RA_V1_NAME}")" || return 1
  [ "${status}" = "ACTIVE" ] || { echo "FAIL: readopt-$1: ${RA_V1_NAME} is ${status} after the deploy" >&2; exit 1; }
  [ "$(ra_v1_created_at)" = "${created}" ] \
    || { echo "FAIL: readopt-$1: ${RA_V1_NAME} was created again (${created} -> $(ra_v1_created_at))" >&2; exit 1; }
  assert_gone "readopt-$1: ${RA_V2_NAME} left after the deploy" \
    aws kinesis describe-stream-summary --region "${REGION}" --stream-name "${RA_V2_NAME}"
  assert_gone "readopt-$1: ${RA_BAD_NAME} left after the deploy" \
    aws sqs get-queue-url --region "${REGION}" --queue-name "${RA_BAD_NAME}"
  body="$(state_body)" || { echo "FAIL: readopt-$1: state.json unreadable" >&2; exit 1; }
  if ! jq -e --arg v1 "${RA_V1_NAME}" '.resources.RaStream.physicalId == $v1' <<<"${body}" >/dev/null; then
    echo "FAIL: readopt-$1: state.json records RaStream as $(jq -c '.resources.RaStream.physicalId // null' <<<"${body}") after the deploy" >&2
    exit 1
  fi
  if jq -e '(.supersededResources // []) | length > 0' <<<"${body}" >/dev/null; then
    echo "FAIL: readopt-$1: state.json still lists superseded copies: $(jq -c '[.supersededResources[] | .state.physicalId]' <<<"${body}")" >&2
    exit 1
  fi
  if jq -e 'has("destroyUnsettled")' <<<"${body}" >/dev/null; then
    echo "FAIL: readopt-$1: state.json still carries a marker after the deploy settled it" >&2
    exit 1
  fi
  echo "    OK: readopt-$1: the deploy kept ${RA_V1_NAME} as it was, ${RA_V2_NAME} is gone, no copy is untracked"
}

iu_role_id() { # usage: iu_role_id <role name>
  aws iam get-role --role-name "$1" --query Role.RoleId --output text
}

iu_name_is() { # usage: iu_name_is v1|v2
  if [ "$1" = "v1" ]; then
    aws secretsmanager create-secret --region "${REGION}" --name "${IU_SECRET}" \
      --secret-string v1 >/dev/null
    IU_SECRET_CREATED=1
  else
    aws secretsmanager put-secret-value --region "${REGION}" --secret-id "${IU_SECRET}" \
      --secret-string "$1" >/dev/null
  fi
}

# The secret naming IuRole moves to v2 and the template changes it in place: the plan does not
# resolve the secret, so it sees no rename, and the role's provider creates the v2 role, then
# strips and deletes the v1 role inside update().
# Killed once the save before that delete is in S3, before the row's own save (#9386).
run_interrupted_in_update() { # usage: run_interrupted_in_update kill
  local mode="$1" log="${LOG_DIR}/in-update-$1.log" rc waited=0 body
  iu_name_is v2
  CDKD_TEST_IN_UPDATE=true CDKD_TEST_IN_UPDATE_RENAME=true node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --verbose --yes >"${log}" 2>&1 &
  DESTROY_PID=$!
  while true; do
    if ! kill -0 "${DESTROY_PID}" 2>/dev/null; then
      echo "FAIL: in-update-${mode}: the deploy exited before the save ahead of the old role's delete was seen" >&2
      cat "${log}" >&2
      exit 1
    fi
    body="$(state_body 2>/dev/null || true)"
    if jq -e --arg id "${IU_ID}" --arg v1 "${IU_V1_NAME}" \
      '(((.destroyUnsettled.inFlight // []) | index($id)) != null)
        or (([.supersededResources[]? | select(.logicalId == $id) | .state.physicalId] | index($v1)) != null)' \
      <<<"${body}" >/dev/null 2>&1; then
      break
    fi
    if [ "${waited}" -ge 600 ]; then
      echo "FAIL: in-update-${mode}: no save ahead of the old role's delete within 600 polls" >&2
      cat "${log}" >&2
      exit 1
    fi
    sleep 0.2
    waited=$((waited + 1))
  done
  kill -KILL "${DESTROY_PID}"
  rc=0
  wait "${DESTROY_PID}" || rc=$?
  DESTROY_PID=""
  if gone_probe aws iam get-role --role-name "${IU_V1_NAME}"; then
    IU_STOP="after the old role's delete"
  else
    IU_STOP="before the old role's delete"
  fi
  echo "    deploy output (rc ${rc}, stopped ${IU_STOP}):"
  sed 's/^/      | /' "${log}"
  if [ "${rc}" -ne 137 ]; then
    echo "FAIL: in-update-${mode}: the deploy exited ${rc}, expected 137" >&2
    exit 1
  fi
  # The provider's own replacement, not the engine's: only it logs this line.
  if ! grep -qF 'RoleName changed, replacing role:' <<<"$(strip_ansi "${log}")"; then
    echo "FAIL: in-update-${mode}: IuRole was not replaced inside its provider's update(), so this arm proves nothing" >&2
    exit 1
  fi
}

# Before the redeploy: the record names the v2 role, and the v1 role is listed superseded. Prints
# the verdict line; the arm fails on it after the symptom check.
in_update_record_verdict() { # usage: in_update_record_verdict kill
  local body
  body="$(state_body)" || { echo "FAIL: in-update-$1: no state.json after the kill"; return 0; }
  if ! jq -e --arg id "${IU_ID}" --arg v2 "${IU_V2_NAME}" '.resources[$id].physicalId == $v2' <<<"${body}" >/dev/null; then
    echo "FAIL: in-update-$1: state.json records IuRole as $(jq -c --arg id "${IU_ID}" '.resources[$id].physicalId // null' <<<"${body}"), not the v2 role the update created"
    return 0
  fi
  if ! jq -e --arg id "${IU_ID}" --arg v1 "${IU_V1_NAME}" '[.supersededResources[]? | select(.logicalId == $id) | .state.physicalId] == [$v1]' <<<"${body}" >/dev/null; then
    echo "FAIL: in-update-$1: state.json does not list ${IU_V1_NAME} superseded, so the stop came after the row's own save: $(jq -c '[.supersededResources[]? | .state.physicalId]' <<<"${body}")"
    return 0
  fi
  echo "OK: in-update-$1: state.json records IuRole as ${IU_V2_NAME} and lists ${IU_V1_NAME} superseded"
}

# The renamed template again: the v2 role is kept as it is, never created again over its name.
redeploy_after_in_update() { # usage: redeploy_after_in_update kill
  local log="${LOG_DIR}/in-update-redeploy-$1.log" id_before id_after body n
  id_before="$(iu_role_id "${IU_V2_NAME}")" || { echo "FAIL: in-update-$1: ${IU_V2_NAME} unreadable after the kill" >&2; exit 1; }
  if aws s3api head-object --bucket "${STATE_BUCKET}" --key "${LOCK_KEY}" >/dev/null 2>&1; then
    node "${LOCAL_DIST}" force-unlock "${STACK}" --state-bucket "${STATE_BUCKET}" \
      --stack-region "${REGION}" --yes
  fi
  CDKD_TEST_IN_UPDATE=true CDKD_TEST_IN_UPDATE_RENAME=true node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${log}" 2>&1 || {
    echo "FAIL: in-update-$1: the deploy after the kill failed (a create over ${IU_V2_NAME}, which no record named):" >&2
    cat "${log}" >&2
    exit 1
  }
  sed 's/^/      | /' "${log}"
  n="$(grep -cE "${IU_ID} .*re-creating it\\." <<<"$(strip_ansi "${log}")" || true)"
  if [ "${n}" -ne 0 ]; then
    echo "FAIL: in-update-$1: the deploy dropped IuRole's record and created it again" >&2
    exit 1
  fi
  id_after="$(iu_role_id "${IU_V2_NAME}")" || { echo "FAIL: in-update-$1: ${IU_V2_NAME} unreadable after the deploy" >&2; exit 1; }
  [ "${id_after}" = "${id_before}" ] \
    || { echo "FAIL: in-update-$1: ${IU_V2_NAME} was created again (${id_before} -> ${id_after})" >&2; exit 1; }
  assert_gone "in-update-$1: ${IU_V1_NAME} left after the deploy" \
    aws iam get-role --role-name "${IU_V1_NAME}"
  body="$(state_body)" || { echo "FAIL: in-update-$1: state.json unreadable" >&2; exit 1; }
  if ! jq -e --arg id "${IU_ID}" --arg v2 "${IU_V2_NAME}" '.resources[$id].physicalId == $v2' <<<"${body}" >/dev/null; then
    echo "FAIL: in-update-$1: state.json records IuRole as $(jq -c --arg id "${IU_ID}" '.resources[$id].physicalId // null' <<<"${body}") after the deploy" >&2
    exit 1
  fi
  if jq -e '(.supersededResources // []) | length > 0' <<<"${body}" >/dev/null; then
    echo "FAIL: in-update-$1: state.json still lists superseded copies: $(jq -c '[.supersededResources[] | .state.physicalId]' <<<"${body}")" >&2
    exit 1
  fi
  if jq -e 'has("destroyUnsettled")' <<<"${body}" >/dev/null; then
    echo "FAIL: in-update-$1: state.json still carries a marker after the deploy" >&2
    exit 1
  fi
  echo "    OK: in-update-$1 (stopped ${IU_STOP}): the deploy kept ${IU_V2_NAME} as it was, ${IU_V1_NAME} is gone, no copy is untracked"
}

# The renamed template under UpdateReplacePolicy: Retain (#9397): the provider creates the v2 role
# and keeps the v1 role, which no record names after that, as CloudFormation leaves it. The v2
# secret is two characters, so the provider's own replacement line also proves #9403's masking.
run_in_update_retain() { # usage: run_in_update_retain retain
  local log="${LOG_DIR}/in-update-$1.log" body v1_before v1_after line
  v1_before="$(iu_role_id "${IU_V1_NAME}")" || { echo "FAIL: in-update-$1: ${IU_V1_NAME} unreadable before the rename" >&2; return 1; }
  iu_name_is v2
  CDKD_TEST_IN_UPDATE=true CDKD_TEST_IN_UPDATE_RENAME=true CDKD_TEST_IN_UPDATE_RETAIN=true \
    node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
    --verbose --yes >"${log}" 2>&1 || {
    echo "FAIL: in-update-$1: the renaming deploy under Retain failed:" >&2
    cat "${log}" >&2
    exit 1
  }
  strip_ansi "${log}" | sed 's/^/      | /'
  line="$(grep -F 'RoleName changed, replacing role:' <<<"$(strip_ansi "${log}")" || true)"
  if [ -z "${line}" ]; then
    echo "FAIL: in-update-$1: IuRole was not replaced inside its provider's update(), so this arm proves nothing" >&2
    exit 1
  fi
  # Every line of the deploy, the provider's and the engine's: both names come from a 2-char secret.
  if grep -nF -e "${IU_V2_NAME}" -e "${IU_V1_NAME}" <<<"$(strip_ansi "${log}")" >&2; then
    echo "FAIL: in-update-$1: the deploy prints a secret-derived role name (#9403), lines above" >&2
    exit 1
  fi
  line="$(grep -F "${IU_ID} has UpdateReplacePolicy: Retain" <<<"$(strip_ansi "${log}")" || true)"
  if [ -z "${line}" ]; then
    echo "FAIL: in-update-$1: the deploy did not report ${IU_ID}'s old role as retained" >&2
    exit 1
  fi
  if ! grep -qF 'is RETAINED and no longer tracked by cdkd' <<<"${line}"; then
    echo "FAIL: in-update-$1: the Retain line's wording changed, update this arm: ${line}" >&2
    exit 1
  fi
  if gone_probe aws iam get-role --role-name "${IU_V1_NAME}"; then
    echo "FAIL: in-update-$1: ${IU_V1_NAME} was deleted under UpdateReplacePolicy: Retain" >&2
    exit 1
  fi
  v1_after="$(iu_role_id "${IU_V1_NAME}")" || { echo "FAIL: in-update-$1: ${IU_V1_NAME} unreadable after the rename" >&2; return 1; }
  [ "${v1_after}" = "${v1_before}" ] \
    || { echo "FAIL: in-update-$1: ${IU_V1_NAME} was created again (${v1_before} -> ${v1_after})" >&2; exit 1; }
  iu_role_id "${IU_V2_NAME}" >/dev/null || { echo "FAIL: in-update-$1: ${IU_V2_NAME} unreadable after the rename" >&2; return 1; }
  body="$(state_body)" || { echo "FAIL: in-update-$1: state.json unreadable" >&2; exit 1; }
  if ! jq -e --arg id "${IU_ID}" --arg v2 "${IU_V2_NAME}" '.resources[$id].physicalId == $v2' <<<"${body}" >/dev/null; then
    echo "FAIL: in-update-$1: state.json records IuRole as $(jq -c --arg id "${IU_ID}" '.resources[$id].physicalId // null' <<<"${body}"), not ${IU_V2_NAME}" >&2
    exit 1
  fi
  if jq -e --arg v1 "${IU_V1_NAME}" '[.supersededResources[]? | .state.physicalId] | index($v1) != null' <<<"${body}" >/dev/null; then
    echo "FAIL: in-update-$1: state.json lists the retained ${IU_V1_NAME} for a later delete" >&2
    exit 1
  fi
  if jq -e 'has("destroyUnsettled")' <<<"${body}" >/dev/null; then
    echo "FAIL: in-update-$1: state.json carries a marker after the deploy" >&2
    exit 1
  fi
  echo "    OK: in-update-$1: ${IU_V2_NAME} recorded, ${IU_V1_NAME} kept (RoleId ${v1_after}) and named by no record"
}

# The retained v1 role outlives the stack, as CloudFormation leaves it; the fixture removes it.
remove_retained_iu_role() { # usage: remove_retained_iu_role retain
  local pol
  iu_role_id "${IU_V1_NAME}" >/dev/null \
    || { echo "FAIL: in-update-$1: the retained ${IU_V1_NAME} did not survive the stack's destroy" >&2; exit 1; }
  for pol in $(aws iam list-role-policies --role-name "${IU_V1_NAME}" --query 'PolicyNames[]' --output text); do
    aws iam delete-role-policy --role-name "${IU_V1_NAME}" --policy-name "${pol}"
  done
  aws iam delete-role --role-name "${IU_V1_NAME}"
  assert_gone "in-update-$1: ${IU_V1_NAME} left after the fixture removed it" \
    aws iam get-role --role-name "${IU_V1_NAME}"
  echo "    OK: in-update-$1: ${IU_V1_NAME} survived the destroy and was removed by the fixture"
}

# Back to the base template, so the final destroy meets the fixture's own resources only.
restore_after_rollback() { # usage: restore_after_rollback kill
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
  assert_gone "rollback-$1: RbStream left after the base template's deploy" \
    aws kinesis describe-stream-summary --region "${REGION}" --stream-name "${RB_STREAM_NAME}"
  assert_all_live "rollback-$1" || { echo "FAIL: rollback-$1: an AWS read failed while checking the resources" >&2; exit 1; }
}

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET env var is required" >&2
  exit 1
fi
if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: local binary not built at ${LOCAL_DIST} - run 'vp run build' from repo root first" >&2
  exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  pnpm install --ignore-workspace --prefer-offline
fi

echo "==> Pre-run cleanup"
cleanup
LOG_DIR="$(mktemp -d)"

echo "==> Phase 1: deploy"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_all_live "initial deploy" || { echo "FAIL: initial deploy: an AWS read failed while checking the resources" >&2; exit 1; }

# CDKD_INTEG_DESTROY_STOP_MODES runs one arm alone (a pre-fix probe reaches the second arm this way);
# `none` runs none of them.
for mode in ${CDKD_INTEG_DESTROY_STOP_MODES:-kill force-quit}; do
  [ "${mode}" = "none" ] && continue
  case "${mode}" in kill|force-quit) ;; *) echo "FAIL: unknown stop mode '${mode}'" >&2; exit 1 ;; esac
  echo "==> Phase: destroy interrupted by ${mode} after the first deleted line"
  run_interrupted_destroy "${mode}"
  assert_marked "${mode}"
  wait_deletes_settle
  echo "==> Phase: deploy after the ${mode}"
  redeploy_and_assert "${mode}"
done

# CDKD_INTEG_REMOVAL_STOP_MODES likewise for the removal-cleanup arms (#9207).
for mode in ${CDKD_INTEG_REMOVAL_STOP_MODES:-force-quit kill}; do
  [ "${mode}" = "none" ] && continue
  case "${mode}" in kill|force-quit) ;; *) echo "FAIL: unknown removal stop mode '${mode}'" >&2; exit 1 ;; esac
  echo "==> Phase: deploy removing the stream, interrupted by ${mode} while AWS deletes it"
  run_interrupted_removal "${mode}"
  verdict="$(removal_marker_verdict "${mode}")"
  echo "    ${verdict}"
  wait_deletes_settle
  echo "==> Phase: deploy adding the stream back after the ${mode}"
  redeploy_after_removal "${mode}"
  case "${verdict}" in FAIL:*) echo "${verdict}" >&2; exit 1 ;; esac
done

# CDKD_INTEG_REPLACE_STOP_MODES likewise for the delete-first replacement arms (#9227).
for mode in ${CDKD_INTEG_REPLACE_STOP_MODES:-kill force-quit}; do
  [ "${mode}" = "none" ] && continue
  case "${mode}" in kill|force-quit) ;; *) echo "FAIL: unknown replace stop mode '${mode}'" >&2; exit 1 ;; esac
  echo "==> Phase: deploy replacing the table delete-first, interrupted by ${mode} while AWS deletes it"
  run_interrupted_replacement "${mode}"
  assert_stopped_before_recreate "${mode}" || { echo "FAIL: replace-${mode}: an AWS read failed" >&2; exit 1; }
  verdict="$(replacement_marker_verdict "${mode}")"
  echo "    ${verdict}"
  wait_deletes_settle
  echo "==> Phase: deploy with the key change reverted after the ${mode}"
  redeploy_reverted_replacement "${mode}"
  case "${verdict}" in FAIL:*) echo "${verdict}" >&2; exit 1 ;; esac
done

# CDKD_INTEG_ROLLBACK_STOP_MODES likewise for the automatic-rollback arm (#9242).
for mode in ${CDKD_INTEG_ROLLBACK_STOP_MODES:-kill}; do
  [ "${mode}" = "none" ] && continue
  case "${mode}" in kill) ;; *) echo "FAIL: unknown rollback stop mode '${mode}'" >&2; exit 1 ;; esac
  echo "==> Phase: failed deploy whose automatic rollback is interrupted by ${mode} while AWS deletes RbStream"
  run_interrupted_rollback "${mode}" || { echo "FAIL: rollback-${mode}: an AWS read failed" >&2; exit 1; }
  verdict="$(rollback_marker_verdict "${mode}")"
  echo "    ${verdict}"
  echo "==> Phase: fix-forward deploy after the ${mode}"
  redeploy_fixed_forward "${mode}" || { echo "FAIL: rollback-${mode}: an AWS read failed" >&2; exit 1; }
  case "${verdict}" in FAIL:*) echo "${verdict}" >&2; exit 1 ;; esac
  case "${DIFF_VERDICT}" in FAIL:*) echo "${DIFF_VERDICT}" >&2; exit 1 ;; esac
  echo "==> Phase: deploy the base template after the rollback arm"
  restore_after_rollback "${mode}"
done

# CDKD_INTEG_READOPT_STOP_MODES likewise for the re-adopt arm (#9331).
for mode in ${CDKD_INTEG_READOPT_STOP_MODES:-kill}; do
  [ "${mode}" = "none" ] && continue
  case "${mode}" in kill) ;; *) echo "FAIL: unknown readopt stop mode '${mode}'" >&2; exit 1 ;; esac
  echo "==> Phase: deploy adding RaStream"
  CDKD_TEST_READOPT=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" --yes
  RA_CREATED="$(ra_v1_created_at)" || { echo "FAIL: readopt-${mode}: ${RA_V1_NAME} unreadable" >&2; exit 1; }
  echo "==> Phase: failed rename whose automatic rollback is interrupted by ${mode} while AWS deletes ${RA_V2_NAME}"
  run_interrupted_readopt "${mode}" || { echo "FAIL: readopt-${mode}: an AWS read failed" >&2; exit 1; }
  verdict="$(readopt_record_verdict "${mode}")"
  echo "    ${verdict}"
  echo "==> Phase: deploy the template before the rename after the ${mode}"
  redeploy_after_readopt "${mode}" "${RA_CREATED}" || { echo "FAIL: readopt-${mode}: an AWS read failed" >&2; exit 1; }
  case "${verdict}" in FAIL:*) echo "${verdict}" >&2; exit 1 ;; esac
  echo "==> Phase: deploy the base template after the re-adopt arm"
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
  assert_gone "readopt-${mode}: ${RA_V1_NAME} left after the base template's deploy" \
    aws kinesis describe-stream-summary --region "${REGION}" --stream-name "${RA_V1_NAME}"
done

# CDKD_INTEG_IN_UPDATE_STOP_MODES likewise for the in-update replacement arm (#9386).
for mode in ${CDKD_INTEG_IN_UPDATE_STOP_MODES:-kill}; do
  [ "${mode}" = "none" ] && continue
  case "${mode}" in kill) ;; *) echo "FAIL: unknown in-update stop mode '${mode}'" >&2; exit 1 ;; esac
  echo "==> Phase: deploy adding IuRole"
  iu_name_is v1
  CDKD_TEST_IN_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" --yes
  echo "==> Phase: deploy renaming IuRole, interrupted by ${mode} around the old role's delete"
  run_interrupted_in_update "${mode}" || { echo "FAIL: in-update-${mode}: an AWS read failed" >&2; exit 1; }
  verdict="$(in_update_record_verdict "${mode}")"
  echo "    ${verdict}"
  echo "==> Phase: deploy the renamed template again after the ${mode}"
  redeploy_after_in_update "${mode}" || { echo "FAIL: in-update-${mode}: an AWS read failed" >&2; exit 1; }
  case "${verdict}" in FAIL:*) echo "${verdict}" >&2; exit 1 ;; esac
  echo "==> Phase: deploy the base template after the in-update arm"
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
  assert_gone "in-update-${mode}: ${IU_V2_NAME} left after the base template's deploy" \
    aws iam get-role --role-name "${IU_V2_NAME}"
  aws secretsmanager delete-secret --region "${REGION}" --secret-id "${IU_SECRET}" \
    --force-delete-without-recovery >/dev/null
  IU_SECRET_CREATED=""
done

# CDKD_INTEG_IN_UPDATE_RETAIN_MODES likewise for the in-update replacement under Retain (#9397).
IU_RETAINED=""
for mode in ${CDKD_INTEG_IN_UPDATE_RETAIN_MODES:-retain}; do
  [ "${mode}" = "none" ] && continue
  case "${mode}" in retain) ;; *) echo "FAIL: unknown in-update retain mode '${mode}'" >&2; exit 1 ;; esac
  # Per run and per arm: the kill arm force-deleted its secret, whose name can stay taken.
  IU_SECRET="cdkd-integ/${STACK}/iu-retain-$(date +%s)"
  export CDKD_TEST_IU_SECRET="${IU_SECRET}"
  echo "==> Phase: deploy adding IuRole under UpdateReplacePolicy: Retain"
  iu_name_is v1
  CDKD_TEST_IN_UPDATE=true CDKD_TEST_IN_UPDATE_RETAIN=true node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
  echo "==> Phase: deploy renaming IuRole under Retain"
  run_in_update_retain "${mode}" || { echo "FAIL: in-update-${mode}: an AWS read failed" >&2; exit 1; }
  IU_RETAINED="${mode}"
done

echo "==> Final: destroy to completion"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "state.json still present after the final destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
assert_gone "table ${TABLE_NAME} left after destroy" \
  aws dynamodb describe-table --region "${REGION}" --table-name "${TABLE_NAME}"
assert_gone "stream ${STREAM_NAME} left after destroy" \
  aws kinesis describe-stream-summary --region "${REGION}" --stream-name "${STREAM_NAME}"
assert_gone "queue ${QUEUE_NAME} left after destroy" \
  aws sqs get-queue-url --region "${REGION}" --queue-name "${QUEUE_NAME}"
assert_gone "role ${ROLE_NAME} left after destroy" \
  aws iam get-role --role-name "${ROLE_NAME}"
assert_gone "schedule ${SCHED_NAME} left after destroy" \
  aws scheduler get-schedule --region "${REGION}" --name "${SCHED_NAME}" --group-name "${GROUP_NAME}"
assert_gone "schedule group ${GROUP_NAME} left after destroy" \
  aws scheduler get-schedule-group --region "${REGION}" --name "${GROUP_NAME}"
if [ -n "${IU_RETAINED}" ]; then
  assert_gone "in-update-${IU_RETAINED}: ${IU_V2_NAME} left after destroy" \
    aws iam get-role --role-name "${IU_V2_NAME}"
  remove_retained_iu_role "${IU_RETAINED}"
  aws secretsmanager delete-secret --region "${REGION}" --secret-id "${IU_SECRET}" \
    --force-delete-without-recovery >/dev/null
  IU_SECRET_CREATED=""
fi
assert_gone "stream ${RB_STREAM_NAME} left after destroy" \
  aws kinesis describe-stream-summary --region "${REGION}" --stream-name "${RB_STREAM_NAME}"
assert_gone "queue ${RB_BAD_NAME} left after destroy" \
  aws sqs get-queue-url --region "${REGION}" --queue-name "${RB_BAD_NAME}"
assert_gone "stream ${RA_V1_NAME} left after destroy" \
  aws kinesis describe-stream-summary --region "${REGION}" --stream-name "${RA_V1_NAME}"
assert_gone "stream ${RA_V2_NAME} left after destroy" \
  aws kinesis describe-stream-summary --region "${REGION}" --stream-name "${RA_V2_NAME}"
assert_gone "queue ${RA_BAD_NAME} left after destroy" \
  aws sqs get-queue-url --region "${REGION}" --queue-name "${RA_BAD_NAME}"
assert_gone "role ${IU_V1_NAME} left after destroy" \
  aws iam get-role --role-name "${IU_V1_NAME}"
assert_gone "role ${IU_V2_NAME} left after destroy" \
  aws iam get-role --role-name "${IU_V2_NAME}"
echo "    OK: every resource and state.json are gone"

trap - EXIT INT TERM
sweep_unrecorded_leftovers
[ -n "${LOG_DIR}" ] && rm -rf "${LOG_DIR}"
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "destroy-force-quit-inflight state teardown"

echo ""
echo "[verify] PASS"
