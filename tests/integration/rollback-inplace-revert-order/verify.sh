#!/usr/bin/env bash
# verify.sh -- a rollback reverts an in-place update after the in-place reverts
# of what its old record depends on (go-to-k/cdkd#7377).
#
# Phase 1 deploys v1: a DynamoDB stream mapping with an OnFailure SQS
# destination, an INSERT filter, bisect and 2 retries; the function role's
# default policy grants sqs:SendMessage on the destination. Phase 2 deploys v2,
# which drops those settings (the policy loses its SQS statement, then the
# mapping updates), plus a queue that fails last. The rollback must restore the
# policy before the mapping. Before the fix the mapping was restored first, AWS
# refused its destination, and it was left on v2's settings.
#
# go-to-k/cdkd#7535: a second function names a layer v2 replaces and sends
# failed async invocations to SQS (v1) or SNS (v2). The layer's reversal walls
# the function's revert off from its policy's, so the policy reverted last and
# the event invoke config's SQS destination was refused. Phase 3 repeats the
# failure with --no-rollback and reverts it with `cdkd rollback`.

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
. ../s3-versions.sh

STACK="CdkdRollbackInPlaceRevertOrder"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
QUEUE_NAME="${STACK}-failing"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
LOG_DIR="$(mktemp -d)"
FN_NAME=""
DLQ_ARN=""
ASYNC_FN=""
ASYNC_QUEUE_ARN=""
LAYER_V1=""

expect_eq() { # expect_eq <description> <actual> <expected>
  if [ "$2" != "$3" ]; then echo "FAIL: $1: expected '$3', got '$2'" >&2; exit 1; fi
  echo "    OK: $1 = '$3'"
}
state_output() { # state_output <output name>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const v=JSON.parse(s).outputs?.[process.argv[1]];process.stdout.write(v===undefined?"":String(v))})' "$1"
}
mapping() { # mapping <JMESPath under the function's only mapping>
  aws lambda list-event-source-mappings --function-name "${FN_NAME}" --region "${REGION}" \
    --query "EventSourceMappings[0].$1" --output text
}
assert_v1_mapping() { # assert_v1_mapping <phase label>
  expect_eq "$1 mapping count" "$(aws lambda list-event-source-mappings --function-name "${FN_NAME}" \
    --region "${REGION}" --query 'length(EventSourceMappings)' --output text)" "1"
  expect_eq "$1 OnFailure destination" "$(mapping 'DestinationConfig.OnFailure.Destination')" "${DLQ_ARN}"
  expect_eq "$1 filter" "$(mapping 'FilterCriteria.Filters[0].Pattern')" '{"eventName":["INSERT"]}'
  expect_eq "$1 bisect" "$(mapping 'BisectBatchOnFunctionError')" "True"
  expect_eq "$1 retries" "$(mapping 'MaximumRetryAttempts')" "2"
}
async_config() { # async_config <JMESPath under the async function's event invoke config>
  aws lambda get-function-event-invoke-config --function-name "${ASYNC_FN}" --region "${REGION}" \
    --query "$1" --output text
}
assert_v1_async() { # assert_v1_async <phase label>
  expect_eq "$1 async OnFailure destination" "$(async_config 'DestinationConfig.OnFailure.Destination')" "${ASYNC_QUEUE_ARN}"
  expect_eq "$1 async retries" "$(async_config 'MaximumRetryAttempts')" "2"
  expect_eq "$1 async function layer" "$(aws lambda get-function-configuration --function-name "${ASYNC_FN}" \
    --region "${REGION}" --query 'Layers[0].Arn' --output text)" "${LAYER_V1}"
}
assert_v2_rolled_back() { # assert_v2_rolled_back <log file> <phase label>
  if grep -qF "Rollback failed for" "$1"; then
    echo "FAIL: $2: a rollback op failed (go-to-k/cdkd#7377 / #7535)" >&2
    exit 1
  fi
  # The premise: v2 updated the policies, the mapping and the event invoke
  # config and replaced the layer before the queue failed. A reworded line
  # fails here instead of passing on any binary.
  for id in FnServiceRoleDefaultPolicy FnDynamoDBEventSource AsyncFnServiceRoleDefaultPolicy AsyncFnEventInvokeConfig; do
    if ! grep -qE "Rollback: ${id}[A-Za-z0-9]* restored successfully" "$1"; then
      echo "FAIL: $2: no 'Rollback: ${id}... restored successfully' line (premise not reproduced, or the wording drifted)" >&2
      exit 1
    fi
  done
  for id in Layer SharedRoleFn; do
    if ! grep -qE "Reversing replacement of ${id}[A-Za-z0-9]* " "$1"; then
      echo "FAIL: $2: no 'Reversing replacement of ${id}...' line (not replaced, so nothing walled the policy in)" >&2
      exit 1
    fi
  done
  echo "    OK: $2: the rollback restored the policies, the mapping and the event invoke config, and reversed the layer and the shared-role function"
  assert_v1_mapping "$2"
  assert_v1_async "$2"
  if ! gone_probe aws sqs get-queue-url --queue-name "${QUEUE_NAME}" --region "${REGION}"; then
    echo "FAIL: $2: failing queue ${QUEUE_NAME} exists -- the invalid CreateQueue should have been rejected" >&2
    exit 1
  fi
  echo "    OK: $2: no failing queue left behind"
}
assert_no_drift() { # assert_no_drift <phase label>
  set +e
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
    >"${LOG_DIR}/drift.log" 2>&1
  local rc=$?
  set -e
  sed 's/^/  /' "${LOG_DIR}/drift.log" || true
  if [ "${rc}" -ne 0 ]; then
    echo "FAIL: $1: cdkd drift exited ${rc}" >&2
    exit 1
  fi
  echo "    OK: $1: no drift"
}

cleanup() {
  echo "==> Cleanup"
  set +eu
  [ -f "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force >/dev/null 2>&1
  [ -f "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  local url
  url="$(aws sqs get-queue-url --queue-name "${QUEUE_NAME}" --region "${REGION}" --query QueueUrl --output text 2>/dev/null)"
  [ -n "${url}" ] && aws sqs delete-queue --queue-url "${url}" --region "${REGION}" >/dev/null 2>&1
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/rollback-journal.json" >/dev/null 2>&1 || true
    s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX:-}" noncurrent || true
  fi
  rm -rf "${LOG_DIR}"
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup
LOG_DIR="$(mktemp -d)"

echo "==> Phase 1: deploy v1 (mapping with OnFailure destination, filter, bisect, retries)"
env -u ROLLBACK_ORDER_FAIL node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

FN_NAME="$(state_output FunctionName)"
DLQ_ARN="$(state_output DlqArn)"
ASYNC_FN="$(state_output AsyncFunctionName)"
ASYNC_QUEUE_ARN="$(state_output AsyncQueueArn)"
[ -n "${FN_NAME}" ] && [ -n "${DLQ_ARN}" ] && [ -n "${ASYNC_FN}" ] && [ -n "${ASYNC_QUEUE_ARN}" ] \
  || { echo "FAIL: stack outputs missing" >&2; exit 1; }
LAYER_V1="$(aws lambda get-function-configuration --function-name "${ASYNC_FN}" --region "${REGION}" \
  --query 'Layers[0].Arn' --output text)"
case "${LAYER_V1}" in arn:aws*:lambda:*:layer:*) ;; *) echo "FAIL: v1 layer ARN unreadable: '${LAYER_V1}'" >&2; exit 1 ;; esac
assert_v1_mapping "v1"
assert_v1_async "v1"

echo "==> Phase 2: deploy v2 (settings dropped, layer replaced, failing queue last) -- expect FAILURE"
set +e
ROLLBACK_ORDER_FAIL=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${LOG_DIR}/deploy-v2.log" 2>&1
DEPLOY_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/deploy-v2.log" || true
if [ "${DEPLOY_RC}" -eq 0 ]; then
  echo "FAIL: the v2 deploy unexpectedly SUCCEEDED (the failing queue did not fail)" >&2
  exit 1
fi
echo "    OK: v2 deploy failed (rc=${DEPLOY_RC})"
assert_v2_rolled_back "${LOG_DIR}/deploy-v2.log" "rolled-back"
assert_no_drift "after the automatic rollback"

echo "==> Phase 3: deploy v2 with --no-rollback -- expect FAILURE, then cdkd rollback"
set +e
ROLLBACK_ORDER_FAIL=true node "${LOCAL_DIST}" deploy "${STACK}" --no-rollback \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${LOG_DIR}/deploy-v2-norollback.log" 2>&1
DEPLOY_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/deploy-v2-norollback.log" || true
if [ "${DEPLOY_RC}" -eq 0 ]; then
  echo "FAIL: the --no-rollback v2 deploy unexpectedly SUCCEEDED" >&2
  exit 1
fi
expect_eq "--no-rollback left v2's async destination" \
  "$(async_config 'DestinationConfig.OnFailure.Destination' | grep -c ':sns:' || true)" "1"
set +e
node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force \
  >"${LOG_DIR}/rollback.log" 2>&1
ROLLBACK_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/rollback.log" || true
expect_eq "cdkd rollback exit code" "${ROLLBACK_RC}" "0"
assert_v2_rolled_back "${LOG_DIR}/rollback.log" "cdkd-rollback"
assert_no_drift "after cdkd rollback"

echo "==> Destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "function ${FN_NAME} still exists after destroy" \
  aws lambda get-function --function-name "${FN_NAME}" --region "${REGION}"
echo "    OK: function gone"
assert_gone "state remains" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

echo "==> Final teardown + state-version sweep"
cleanup
trap - EXIT INT TERM
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "rollback-inplace-revert-order state teardown"

echo ""
echo "==> rollback-inplace-revert-order test passed"
