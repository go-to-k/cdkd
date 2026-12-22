#!/usr/bin/env bash

set -euo pipefail

# First-arg guard: without it a forgotten description runs `lambda ...`, and "command not found"
# passes as not-found.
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

STACK="StepFunctionsStack"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
DEPLOY_LOG="$(mktemp -t stepfunctions.XXXXXX)"

export AWS_RETRY_MODE=adaptive
export AWS_MAX_ATTEMPTS=10

cleanup() {
  local rc=$?
  echo "==> Cleanup (errors tolerated)"
  set +e
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" destroy "${STACK}" --region "${REGION}" --state-bucket "${STATE_BUCKET}" --force >/dev/null 2>&1
    node "${LOCAL_DIST}" state destroy "${STACK}" --region "${REGION}" --state-bucket "${STATE_BUCKET:-}" --yes >/dev/null 2>&1
  fi
  rm -f "${DEPLOY_LOG}" 2>/dev/null || true
  set -e
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then echo "FAIL: STATE_BUCKET required" >&2; exit 1; fi
if [ ! -f "${LOCAL_DIST}" ]; then echo "FAIL: build dist first (vp run build)" >&2; exit 1; fi

echo "==> Installing fixture deps"
[ -d node_modules ] || pnpm install --ignore-workspace --prefer-offline

echo "==> Pre-flight orphan scan"
if aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" >/dev/null 2>&1; then
  echo "FAIL: state already exists at ${STATE_KEY} - clean up first." >&2
  exit 1
fi

echo "==> Step 1: deploy (Lambda + Step Functions state machine + auto IAM roles)"
set +e
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --verbose --yes > "${DEPLOY_LOG}" 2>&1
DEPLOY_RC=$?
set -e
if [ "${DEPLOY_RC}" -ne 0 ]; then
  echo "FAIL: deploy exited ${DEPLOY_RC}" >&2
  tail -60 "${DEPLOY_LOG}" >&2
  exit 1
fi
echo "    OK: deploy exited 0"

echo "==> Step 2: locate the state machine + Lambda"
# The AWS CLI applies --query per page, so `| [0]` yields `None` for non-matching pages; take the
# first line.
SM_ARN=$(aws stepfunctions list-state-machines --region "${REGION}" \
  --query "stateMachines[?contains(name, '${STACK}') && contains(name, 'ProcessorStateMachine')].stateMachineArn" \
  --output text | tr '\t' '\n' | awk 'NF{print; exit}')
if [ -z "${SM_ARN}" ]; then
  echo "FAIL: no state machine found for ${STACK}" >&2
  exit 1
fi
LONG_SM_ARN=$(aws stepfunctions list-state-machines --region "${REGION}" \
  --query "stateMachines[?contains(name, '${STACK}') && contains(name, 'LongRunStateMachine')].stateMachineArn" \
  --output text | tr '\t' '\n' | awk 'NF{print; exit}')
if [ -z "${LONG_SM_ARN}" ]; then
  echo "FAIL: no LongRunStateMachine found for ${STACK}" >&2
  exit 1
fi
FN_NAME=$(aws lambda list-functions --region "${REGION}" \
  --query "Functions[?contains(FunctionName, '${STACK}') && contains(FunctionName, 'ProcessorFunction')].FunctionName" \
  --output text | tr '\t' '\n' | awk 'NF{print; exit}')
if [ -z "${FN_NAME}" ]; then
  echo "FAIL: no ProcessorFunction Lambda found for ${STACK}" >&2
  exit 1
fi
echo "    OK: state-machine=${SM_ARN} lambda=${FN_NAME}"

echo "==> Step 3 (LOAD-BEARING): assert the state machine is ACTIVE with an auto-created role"
SM_STATUS=$(aws stepfunctions describe-state-machine --state-machine-arn "${SM_ARN}" \
  --region "${REGION}" --query 'status' --output text)
SM_ROLE=$(aws stepfunctions describe-state-machine --state-machine-arn "${SM_ARN}" \
  --region "${REGION}" --query 'roleArn' --output text)
echo "    status=${SM_STATUS} roleArn=${SM_ROLE}"
if [ "${SM_STATUS}" != "ACTIVE" ]; then
  echo "FAIL: state machine status is '${SM_STATUS}', expected ACTIVE" >&2
  exit 1
fi
case "${SM_ROLE}" in
  arn:aws:iam::*:role/*)
    echo "    OK: state machine ACTIVE with a real execution role ARN"
    ;;
  *)
    echo "FAIL: state machine roleArn is '${SM_ROLE}', not a real IAM role ARN" >&2
    exit 1
    ;;
esac

echo "==> Step 3b: start an execution that is still RUNNING when the destroy begins (issue #7420)"
aws stepfunctions start-execution --state-machine-arn "${LONG_SM_ARN}" \
  --region "${REGION}" --query executionArn --output text </dev/null
EXEC_STATUS=$(aws stepfunctions list-executions --state-machine-arn "${LONG_SM_ARN}" \
  --region "${REGION}" --status-filter RUNNING --query 'executions[].executionArn' --output text </dev/null \
  | tr '\t' '\n' | awk 'NF' | wc -l | tr -d ' ')
if [ "${EXEC_STATUS}" != "1" ]; then
  echo "FAIL: expected 1 RUNNING execution on ${LONG_SM_ARN}, got '${EXEC_STATUS}'" >&2
  exit 1
fi
echo "    OK: 1 RUNNING execution (a 90 s Wait)"

echo "==> Step 4: destroy"
set +e
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force --verbose > "${DEPLOY_LOG}" 2>&1
DESTROY_RC=$?
set -e
if [ "${DESTROY_RC}" -ne 0 ]; then
  echo "FAIL: destroy exited ${DESTROY_RC}" >&2
  tail -60 "${DEPLOY_LOG}" >&2
  exit 1
fi
echo "    OK: destroy exited 0"

# One probe, no polling, on purpose: destroy must already have waited for this machine to be gone.
if ! grep -q 'has running executions; waiting for it to be deleted' "${DEPLOY_LOG}"; then
  echo "FAIL: destroy did not report waiting out the running execution" >&2
  grep -n 'LongRunStateMachine' "${DEPLOY_LOG}" >&2 || true
  exit 1
fi
assert_gone "LongRunStateMachine ${LONG_SM_ARN} still present (DELETING) when destroy returned" \
  aws stepfunctions describe-state-machine --state-machine-arn "${LONG_SM_ARN}" --region "${REGION}"
echo "    OK: destroy waited for the running execution; the state machine was gone on return"

echo "==> Step 5: assert 0 orphans"
assert_gone "state file still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
assert_gone "Lambda ${FN_NAME} still exists after destroy" \
  aws lambda get-function --function-name "${FN_NAME}" --region "${REGION}"
sm_gone=0
for _ in $(seq 1 18); do
  if gone_probe aws stepfunctions describe-state-machine \
    --state-machine-arn "${SM_ARN}" --region "${REGION}"; then
    sm_gone=1
    break
  fi
  sleep 10
done
if [ "${sm_gone}" != "1" ]; then
  echo "FAIL: state machine ${SM_ARN} still present after 180s (destroy did not remove it)" >&2
  exit 1
fi
echo "    OK: 0 orphans (state + Lambda + state machine all gone)"

echo ""
echo "==> stepfunctions test passed: state machine ACTIVE with auto role, clean destroy 0 orphans"
trap - EXIT INT TERM
