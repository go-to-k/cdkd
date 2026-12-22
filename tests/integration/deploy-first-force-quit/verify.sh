#!/usr/bin/env bash

set -euo pipefail

# The `aws` guard matters: a shifted arg would run a missing command, whose "command not found"
# reads as gone.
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
# shellcheck source=../cr-log-groups.sh
. ../cr-log-groups.sh

STACK="CdkdDeployFirstForceQuit"
REGION="${AWS_REGION:-us-east-1}"
PREFIX="cdkd/${STACK}/${REGION}"
STATE_KEY="${PREFIX}/state.json"
JOURNAL_KEY="${PREFIX}/rollback-journal.json"

MARKER_NAME="${STACK}-marker"
AFTER_NAME="${STACK}-after"
QUEUE_NAME="${STACK}-queue"

LOCAL_DIST="${PWD}/../../../dist/cli.js"
# Created after the pre-run cleanup, which would otherwise delete it.
LOG_DIR=""
DEPLOY_PID=""

# Epoch ms; BSD date has no %N.
now_ms() { echo $(($(date +%s) * 1000)); }

# Gate's handler logs after its 90 s sleep, re-creating a swept log group: wait it out before any
# sweep.
LAST_GATE_START_MS=0
wait_out_gate_handler() {
  local wait_s
  wait_s=$(((LAST_GATE_START_MS + 100000 - $(now_ms)) / 1000))
  if [ "${LAST_GATE_START_MS}" -gt 0 ] && [ "${wait_s}" -gt 0 ]; then
    echo "==> Waiting ${wait_s} s for the custom resource handler's last invocation to end"
    sleep "${wait_s}"
  fi
}

sweep_unrecorded_leftovers() {
  (
    set +eu
    case "${STACK}" in
      CdkdDeployFirstForceQuit?*|CdkdDeployFirstForceQuit) ;;
      *)
        echo "WARN: teardown sweep refused: unexpected stack name '${STACK}'" >&2
        exit 0
        ;;
    esac
    aws ssm delete-parameters --region "${REGION}" \
      --names "${MARKER_NAME}" "${AFTER_NAME}" >/dev/null 2>&1
    local url
    url="$(aws sqs get-queue-url --region "${REGION}" --queue-name "${QUEUE_NAME}" \
      --query QueueUrl --output text 2>/dev/null)"
    [ -n "${url}" ] && [ "${url}" != "None" ] \
      && aws sqs delete-queue --region "${REGION}" --queue-url "${url}" >/dev/null 2>&1
    local fn
    for fn in $(aws lambda list-functions --region "${REGION}" \
      --query "Functions[?starts_with(FunctionName, '${STACK}-')].FunctionName" --output text 2>/dev/null); do
      aws lambda delete-function --region "${REGION}" --function-name "${fn}" >/dev/null 2>&1
    done
    local role arn pol
    for role in $(aws iam list-roles \
      --query "Roles[?starts_with(RoleName, '${STACK}-')].RoleName" --output text 2>/dev/null); do
      for arn in $(aws iam list-attached-role-policies --role-name "${role}" \
        --query 'AttachedPolicies[].PolicyArn' --output text 2>/dev/null); do
        aws iam detach-role-policy --role-name "${role}" --policy-arn "${arn}" >/dev/null 2>&1
      done
      for pol in $(aws iam list-role-policies --role-name "${role}" \
        --query 'PolicyNames[]' --output text 2>/dev/null); do
        aws iam delete-role-policy --role-name "${role}" --policy-name "${pol}" >/dev/null 2>&1
      done
      aws iam delete-role --role-name "${role}" >/dev/null 2>&1
    done
  )
}

cleanup() {
  echo "==> Cleanup: dropping any leftover deploy, lock, stack and state"
  set +eu
  if [ -n "${DEPLOY_PID}" ] && kill -0 "${DEPLOY_PID}" 2>/dev/null; then
    kill -KILL "${DEPLOY_PID}" 2>/dev/null
    wait "${DEPLOY_PID}" 2>/dev/null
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
  fi
  sweep_unrecorded_leftovers
  wait_out_gate_handler
  sweep_stack_lambda_log_groups "${STACK}" "${REGION}"
  [ -n "${LOG_DIR}" ] && rm -rf "${LOG_DIR}"
  set -eu
}

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

state_body() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}"
}

state_physical_id() { # usage: state_physical_id <logical-id prefix> <type>
  state_body | jq -r --arg p "$1" --arg t "$2" \
    '[.resources | to_entries[] | select((.key | startswith($p)) and .value.resourceType == $t) | .value.physicalId] | first'
}

state_records_first_resources() {
  local body
  body="$(state_body)" || return 1
  jq -e '
    [.resources | to_entries[]] as $r
    | ([$r[] | select(.key | startswith("Marker"))] | length) >= 1
      and ([$r[] | select(.key | startswith("Queue"))] | length) >= 1
      and ([$r[] | select((.key | startswith("GateHandler")) and .value.resourceType == "AWS::Lambda::Function")] | length) >= 1
  ' <<<"${body}" >/dev/null
}

gate_create_started() { # usage: gate_create_started <since-ms>
  local n
  n="$(aws logs filter-log-events --log-group-name "/aws/lambda/${GATE_FN_NAME}" \
    --region "${REGION}" --start-time "$1" --filter-pattern '"GATE_CREATE_START"' \
    --query 'length(events)' --output text)" || return 1
  [ "${n}" != "0" ] && [ "${n}" != "None" ]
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

assert_gone "state.json present before the first deploy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: no prior state"

echo "==> Phase 1: first deploy in the background"
SINCE_MS="$(now_ms)"
LOG="${LOG_DIR}/deploy.log"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --yes >"${LOG}" 2>&1 &
DEPLOY_PID=$!

GATE_FN_NAME=""
waited=0
while true; do
  if [ -z "${GATE_FN_NAME}" ] || [ "${GATE_FN_NAME}" = "null" ]; then
    GATE_FN_NAME="$(state_physical_id GateHandler AWS::Lambda::Function 2>/dev/null || true)"
  fi
  if [ -n "${GATE_FN_NAME}" ] && [ "${GATE_FN_NAME}" != "null" ] \
    && state_records_first_resources && gate_create_started "${SINCE_MS}"; then
    break
  fi
  if ! kill -0 "${DEPLOY_PID}" 2>/dev/null; then
    echo "FAIL: the deploy exited before Gate's Create started" >&2
    cat "${LOG}" >&2
    exit 1
  fi
  if [ "${waited}" -ge 240 ]; then
    echo "FAIL: state.json with Marker/Queue and Gate's start were not seen within 240 s" >&2
    cat "${LOG}" >&2
    exit 1
  fi
  sleep 2
  waited=$((waited + 2))
done
LAST_GATE_START_MS="$(now_ms)"
if ! kill -0 "${DEPLOY_PID}" 2>/dev/null; then
  echo "FAIL: state.json recorded Marker/Queue/GateHandler only after the first deploy had finished, so it could not be interrupted (a first deploy saving no per-resource state, go-to-k/cdkd#7421)" >&2
  exit 1
fi
echo "    OK: state.json exists and records Marker, Queue and the Gate handler while the first deploy is still running"
ROLE_NAMES="$(state_body | jq -r '.resources | to_entries[] | select(.value.resourceType == "AWS::IAM::Role") | .value.physicalId')"
echo "    handler: ${GATE_FN_NAME}"

echo "==> Sending SIGINT twice to ${DEPLOY_PID}"
kill -INT "${DEPLOY_PID}"
sleep 0.2
kill -INT "${DEPLOY_PID}"
rc=0
wait "${DEPLOY_PID}" || rc=$?
DEPLOY_PID=""
echo "    deploy output (rc ${rc}):"
sed 's/^/      | /' "${LOG}"
if [ "${rc}" -ne 130 ]; then
  echo "FAIL: the deploy exited ${rc}, expected 130" >&2
  exit 1
fi
if ! grep -q "revert it with: cdkd rollback" "${LOG}"; then
  echo "FAIL: the force-quit did not print the cdkd rollback command" >&2
  exit 1
fi

if ! state_body | jq -e '
  [.resources | to_entries[]] as $r
  | ([$r[] | select(.key | startswith("Marker"))] | length) >= 1
    and ([$r[] | select(.key | startswith("Queue"))] | length) >= 1' >/dev/null; then
  echo "FAIL: state.json no longer records Marker and Queue after the force-quit" >&2
  exit 1
fi
if ! JOURNAL="$(aws s3 cp "s3://${STATE_BUCKET}/${JOURNAL_KEY}" - --region "${REGION}")"; then
  echo "FAIL: no rollback journal at ${JOURNAL_KEY} after the force-quit" >&2
  exit 1
fi
REASON="$(jq -r '.segments[-1].reason' <<<"${JOURNAL}")"
INITIAL="$(jq -r '.segments[-1].initialDeploy' <<<"${JOURNAL}")"
if [ "${REASON}" != "interrupted" ] || [ "${INITIAL}" != "true" ]; then
  echo "FAIL: newest journal segment reason='${REASON}' initialDeploy='${INITIAL}', expected interrupted / true" >&2
  exit 1
fi
echo "    OK: state.json records Marker and Queue; the journal's newest segment is interrupted + initialDeploy"

echo "==> Phase 2: force-unlock, then cdkd rollback --force"
node "${LOCAL_DIST}" force-unlock "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --stack-region "${REGION}" --yes
node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --stack-region "${REGION}" --force >"${LOG_DIR}/rollback.log" 2>&1 || {
  echo "FAIL: cdkd rollback failed:" >&2
  cat "${LOG_DIR}/rollback.log" >&2
  exit 1
}
sed 's/^/      | /' "${LOG_DIR}/rollback.log"

assert_gone "SSM parameter ${MARKER_NAME} still exists after rollback" \
  aws ssm get-parameter --name "${MARKER_NAME}" --region "${REGION}"
assert_gone "SSM parameter ${AFTER_NAME} exists after rollback" \
  aws ssm get-parameter --name "${AFTER_NAME}" --region "${REGION}"
assert_gone "SQS queue ${QUEUE_NAME} still exists after rollback" \
  aws sqs get-queue-url --queue-name "${QUEUE_NAME}" --region "${REGION}"
assert_gone "Lambda function ${GATE_FN_NAME} still exists after rollback" \
  aws lambda get-function --function-name "${GATE_FN_NAME}" --region "${REGION}"
while IFS= read -r role; do
  [ -z "${role}" ] && continue
  assert_gone "IAM role ${role} still exists after rollback" aws iam get-role --role-name "${role}"
done <<EOF
${ROLE_NAMES}
EOF
assert_gone "state.json still present after a first deploy was fully rolled back" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
assert_gone "the rollback journal is still present after a clean rollback" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"
echo "    OK: every resource, state.json and the journal are gone"

wait_out_gate_handler
sweep_stack_lambda_log_groups "${STACK}" "${REGION}"
LEFT_GROUPS="$(aws logs describe-log-groups --region "${REGION}" \
  --log-group-name-prefix "/aws/lambda/${STACK}-" --query 'length(logGroups)' --output text)"
if [ "${LEFT_GROUPS}" != "0" ]; then
  echo "FAIL: ${LEFT_GROUPS} Lambda log group(s) under /aws/lambda/${STACK}- left after the sweep" >&2
  exit 1
fi
echo "    OK: no Lambda log group left"

echo ""
echo "[verify] PASS"
