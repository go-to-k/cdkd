#!/usr/bin/env bash
# BSD-portable (macOS): no `grep -P`, no `date -d`, no GNU-only flags.
#
# #9465: `cdkd rollback` reverses a delete-first replacement by deleting the new copy first. A reader
# whose revert fails stays on its new record, so while it still names that copy the reversal must
# not delete it; a re-run with --revert-failed reverts the failed Gate and the reader, then reverses
# the replacement.

set -euo pipefail

export AWS_PAGER=""
export AWS_CLI_AUTO_PROMPT=off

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

STACK="CdkdRollbackDeleteFirstReader"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
# Must match lib/rollback-delete-first-failed-reader-stack.ts.
SUB_ID="Sub"
READER_ID="Reader"
TOPIC_NAME="${STACK}-topic"
QUEUE_NAME="${STACK}-queue"
FN_ON_EVENT="${STACK}-on-event"
ROOT="/cdkd-integ/${STACK}"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

# Lambda creates `/aws/lambda/<function>` on first invoke and no stack resource owns it.
. ../cr-log-groups.sh

sweep_params() {
  (
    set +eu
    case "${ROOT}" in
      /cdkd-integ/CdkdRollbackDeleteFirstReader) ;;
      *)
        echo "    WARN: teardown sweep refused a parameter scope outside this fixture: '${ROOT:-<empty>}'" >&2
        exit 0
        ;;
    esac
    names=$(aws ssm get-parameters-by-path --path "${ROOT}" --recursive \
      --region "${REGION}" --query 'Parameters[].Name' --output text 2>/dev/null)
    for name in ${names}; do
      case "${name}" in
        "${ROOT}/"?*) ;;
        *) continue ;;
      esac
      aws ssm delete-parameter --name "${name}" --region "${REGION}" >/dev/null 2>&1
    done
  )
}

sweep_stack_roles() {
  (
    set +eu
    case "${STACK}" in
      CdkdRollbackDeleteFirstReader) ;;
      *)
        echo "    WARN: teardown sweep refused a stack scope outside this fixture: '${STACK:-<empty>}'" >&2
        exit 0
        ;;
    esac
    roles=$(aws iam list-roles \
      --query "Roles[?starts_with(RoleName, '${STACK}-')].RoleName" --output text 2>/dev/null) || exit 0
    for role in ${roles}; do
      case "${role}" in
        "${STACK}-"?*) ;;
        *) continue ;;
      esac
      for arn in $(aws iam list-attached-role-policies --role-name "${role}" \
        --query 'AttachedPolicies[].PolicyArn' --output text 2>/dev/null); do
        aws iam detach-role-policy --role-name "${role}" --policy-arn "${arn}" >/dev/null 2>&1
      done
      for name in $(aws iam list-role-policies --role-name "${role}" \
        --query 'PolicyNames[]' --output text 2>/dev/null); do
        aws iam delete-role-policy --role-name "${role}" --policy-name "${name}" >/dev/null 2>&1
      done
      aws iam delete-role --role-name "${role}" >/dev/null 2>&1
    done
  )
}

sweep_stack_functions() {
  (
    set +eu
    case "${STACK}" in
      CdkdRollbackDeleteFirstReader) ;;
      *)
        echo "    WARN: teardown sweep refused a stack scope outside this fixture: '${STACK:-<empty>}'" >&2
        exit 0
        ;;
    esac
    fns=$(aws lambda list-functions --region "${REGION}" \
      --query "Functions[?starts_with(FunctionName, '${STACK}-')].FunctionName" --output text 2>/dev/null) || exit 0
    for fn in ${fns}; do
      case "${fn}" in
        "${STACK}-"?*) ;;
        *) continue ;;
      esac
      aws lambda delete-function --function-name "${fn}" --region "${REGION}" >/dev/null 2>&1
    done
  )
}

# The topic (its subscriptions go with it) and the queue carry this stack's name.
sweep_topic_and_queue() {
  (
    set +eu
    case "${TOPIC_NAME}" in
      CdkdRollbackDeleteFirstReader-topic) ;;
      *)
        echo "    WARN: teardown sweep refused a topic scope outside this fixture: '${TOPIC_NAME:-<empty>}'" >&2
        exit 0
        ;;
    esac
    for arn in $(aws sns list-topics --region "${REGION}" \
      --query "Topics[?ends_with(TopicArn, ':${TOPIC_NAME}')].TopicArn" --output text 2>/dev/null); do
      case "${arn}" in
        arn:aws:sns:"${REGION}":*:"${TOPIC_NAME}") ;;
        *) continue ;;
      esac
      aws sns delete-topic --topic-arn "${arn}" --region "${REGION}" >/dev/null 2>&1
    done
    url=$(aws sqs get-queue-url --queue-name "${QUEUE_NAME}" --region "${REGION}" \
      --query QueueUrl --output text 2>/dev/null)
    case "${url}" in
      https://*/"${QUEUE_NAME}") aws sqs delete-queue --queue-url "${url}" --region "${REGION}" >/dev/null 2>&1 ;;
    esac
  )
}

# Also runs pre-run: every line must target something a phase re-creates.
cleanup() {
  echo "==> Cleanup: dropping any leftover stack resources, parameters and state"
  set +eu
  if [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" \
      --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" \
      --yes
  fi
  sweep_stack_functions
  sweep_params
  sweep_stack_roles
  sweep_topic_and_queue
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
  fi
  sweep_stack_lambda_log_groups "${STACK}" "${REGION}"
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

state_json() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null
}

strip_ansi() {
  sed $'s/\033\[[0-9;]*m//g'
}

reader_value() {
  aws ssm get-parameter --name "${ROOT}/reader" --region "${REGION}" \
    --query Parameter.Value --output text
}

topic_arn() {
  state_json | jq -r '.outputs.TopicArn // empty'
}

# One line per live subscription on the topic: `<arn>`.
live_subs() {
  aws sns list-subscriptions-by-topic --region "${REGION}" --topic-arn "$1" \
    --query 'Subscriptions[].SubscriptionArn' --output text | tr '\t' '\n' | sed '/^$/d'
}

filter_of() { # usage: filter_of <subscriptionArn>; compact JSON, or None
  local raw
  raw=$(aws sns get-subscription-attributes --region "${REGION}" --subscription-arn "$1" \
    --query 'Attributes.FilterPolicy' --output text) || return 1
  if [ "${raw}" = "None" ] || [ -z "${raw}" ]; then
    printf 'None\n'
  else
    printf '%s' "${raw}" | jq -c . || return 1
  fi
}

echo "==> Phase 1: deploy (Sub filters kind=b; Reader names nothing)"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

TOPIC_ARN=$(topic_arn)
if [ -z "${TOPIC_ARN}" ]; then
  echo "FAIL: PREMISE not met — no TopicArn output in state" >&2
  exit 1
fi
SUB_1=$(state_json | jq -r --arg id "${SUB_ID}" '.resources[$id].physicalId')
if [ "$(live_subs "${TOPIC_ARN}")" != "${SUB_1}" ]; then
  echo "FAIL: PREMISE not met — the topic's subscriptions are not exactly ${SUB_ID}'s ${SUB_1}" >&2
  exit 1
fi
if [ "$(reader_value)" != "none" ]; then
  echo "FAIL: PREMISE not met — ${READER_ID} names '$(reader_value)', expected none" >&2
  exit 1
fi
echo "    OK: ${SUB_ID} is ${SUB_1}; ${READER_ID} names nothing"

echo "==> Phase 2: replace ${SUB_ID} delete-first, move ${READER_ID} onto it, fail at Gate (--no-rollback)"
set +e
FAIL_OUT=$(CDKD_TEST_UPDATE=fail node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --no-rollback \
  --yes 2>&1)
FAIL_RC=$?
set -e
printf '%s\n' "${FAIL_OUT}"
FAIL_TXT=$(printf '%s' "${FAIL_OUT}" | strip_ansi)
if [ "${FAIL_RC}" -eq 0 ] || ! grep -qF 'cdkd-integ deliberate Gate failure' <<<"${FAIL_TXT}"; then
  echo "FAIL: PREMISE not met — the deploy did not fail at Gate (rc ${FAIL_RC})" >&2
  exit 1
fi
if ! grep -qF "Resource ${SUB_ID} was replaced" <<<"${FAIL_TXT}"; then
  echo "FAIL: PREMISE not met — no replacement line for ${SUB_ID} (wording drift?)" >&2
  exit 1
fi
SUB_2=$(state_json | jq -r --arg id "${SUB_ID}" '.resources[$id].physicalId')
if [ "${SUB_2}" = "${SUB_1}" ] || [ "$(live_subs "${TOPIC_ARN}")" != "${SUB_2}" ]; then
  echo "FAIL: PREMISE not met — ${SUB_ID} was not replaced by a single new subscription (${SUB_1} -> ${SUB_2})" >&2
  exit 1
fi
if [ "$(reader_value)" != "${SUB_2}" ]; then
  echo "FAIL: PREMISE not met — ${READER_ID} names '$(reader_value)', expected the new ${SUB_2}" >&2
  exit 1
fi
echo "    OK: ${SUB_ID} replaced (${SUB_2}); ${READER_ID} names it; Gate failed"

echo "==> Phase 3: cdkd rollback with ${READER_ID}'s revert failing"
aws ssm put-parameter --name "${ROOT}/block-reader" --value yes --type String \
  --overwrite --region "${REGION}" >/dev/null
set +e
RB1_OUT=$(node "${LOCAL_DIST}" rollback "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force 2>&1)
RB1_RC=$?
set -e
printf '%s\n' "${RB1_OUT}"
RB1_TXT=$(printf '%s' "${RB1_OUT}" | strip_ansi)
if [ "${RB1_RC}" -eq 0 ]; then
  echo "FAIL: PREMISE not met — the rollback succeeded although ${READER_ID}'s revert was blocked" >&2
  exit 1
fi
if ! grep -qF "cdkd-integ deliberate Reader update failure" <<<"${RB1_TXT}"; then
  echo "FAIL: PREMISE not met — ${READER_ID}'s revert did not fail on the block" >&2
  exit 1
fi
if ! live_subs "${TOPIC_ARN}" | grep -qxF "${SUB_2}"; then
  echo "FAIL (#9465): the rollback deleted ${SUB_ID}'s new subscription ${SUB_2} while ${READER_ID}, whose revert failed, still names it" >&2
  exit 1
fi
# The refusal and its reader are two markers: a reworded line fails on the first.
if ! grep -qF "Not reversing the replacement of ${SUB_ID} yet" <<<"${RB1_TXT}"; then
  echo "FAIL (#9465): the rollback never said it held ${SUB_ID}'s reversal for its reader" >&2
  exit 1
fi
if ! grep -F "Not reversing the replacement of ${SUB_ID} yet" <<<"${RB1_TXT}" | grep -qF "${READER_ID} did not revert"; then
  echo "FAIL (#9465): the held line for ${SUB_ID} does not name ${READER_ID}" >&2
  exit 1
fi
# Gate's unreverted update holds Sub too, so a plain re-run would keep it: the remedy names the flag.
if ! grep -F "Not reversing the replacement of ${SUB_ID} yet" <<<"${RB1_TXT}" | grep -F "The failed update of Gate" | grep -qF "cdkd rollback --revert-failed"; then
  echo "FAIL: the held line for ${SUB_ID} does not name Gate's unreverted update and --revert-failed" >&2
  exit 1
fi
SUB_3=$(state_json | jq -r --arg id "${SUB_ID}" '.resources[$id].physicalId')
if [ "${SUB_3}" != "${SUB_2}" ]; then
  echo "FAIL (#9465): state records ${SUB_ID} as '${SUB_3}', expected the kept ${SUB_2}" >&2
  exit 1
fi
if [ "$(reader_value)" != "${SUB_2}" ]; then
  echo "FAIL: ${READER_ID} names '$(reader_value)' after its failed revert, expected ${SUB_2}" >&2
  exit 1
fi
echo "    OK: ${SUB_2} kept, live and recorded while ${READER_ID} still names it"

echo "==> Phase 4: re-run cdkd rollback --revert-failed: Gate and ${READER_ID} revert, then ${SUB_ID} is reversed"
aws ssm delete-parameter --name "${ROOT}/block-reader" --region "${REGION}" >/dev/null
# Gate's failed update, left unreverted, would hold every resource it orders after, Sub included.
set +e
RB2_OUT=$(node "${LOCAL_DIST}" rollback "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --revert-failed \
  --force 2>&1)
RB2_RC=$?
set -e
printf '%s\n' "${RB2_OUT}"
RB2_TXT=$(printf '%s' "${RB2_OUT}" | strip_ansi)
if [ "${RB2_RC}" -ne 0 ]; then
  echo "FAIL: the re-run rollback exited ${RB2_RC}, expected 0" >&2
  exit 1
fi
if ! grep -qE "Reversing replacement of ${SUB_ID} .*deleting the new resource and re-creating the old one" <<<"${RB2_TXT}"; then
  echo "FAIL: the re-run did not reverse ${SUB_ID} delete-new-first" >&2
  exit 1
fi
if [ "$(reader_value)" != "none" ]; then
  echo "FAIL: ${READER_ID} names '$(reader_value)' after the re-run, expected none" >&2
  exit 1
fi
SUB_4=$(state_json | jq -r --arg id "${SUB_ID}" '.resources[$id].physicalId')
if [ "$(live_subs "${TOPIC_ARN}")" != "${SUB_4}" ] || [ "${SUB_4}" = "${SUB_2}" ]; then
  echo "FAIL: after the re-run the topic does not hold exactly ${SUB_ID}'s re-created subscription (state '${SUB_4}')" >&2
  exit 1
fi
if [ "$(filter_of "${SUB_4}")" != '{"kind":["b"]}' ]; then
  echo "FAIL: the re-created ${SUB_ID} filters '$(filter_of "${SUB_4}")', expected kind=b" >&2
  exit 1
fi
echo "    OK: ${READER_ID} back on none; ${SUB_ID} re-created as ${SUB_4} with kind=b"

echo "==> Phase 5: clean destroy (this is the run the integ-destroy gate reads)"
set +e
DESTROY_OUT=$(node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force 2>&1)
DESTROY_RC=$?
set -e
printf '%s\n' "${DESTROY_OUT}"
DESTROY_TXT=$(printf '%s' "${DESTROY_OUT}" | strip_ansi)
if [ "${DESTROY_RC}" -ne 0 ]; then
  echo "FAIL: the clean destroy exited ${DESTROY_RC}, expected 0" >&2
  exit 1
fi
if grep -q 'Destroy skipped ' <<<"${DESTROY_TXT}"; then
  echo "FAIL: the clean destroy still skipped something" >&2
  exit 1
fi
assert_gone "topic ${TOPIC_NAME} still exists after the clean destroy (orphan)" \
  aws sns get-topic-attributes --topic-arn "${TOPIC_ARN}" --region "${REGION}"
assert_gone "queue ${QUEUE_NAME} still exists after the clean destroy (orphan)" \
  aws sqs get-queue-url --queue-name "${QUEUE_NAME}" --region "${REGION}"
assert_gone "${READER_ID}'s ${ROOT}/reader still exists after the clean destroy (orphan)" \
  aws ssm get-parameter --name "${ROOT}/reader" --region "${REGION}"
assert_gone "Lambda ${FN_ON_EVENT} still exists after the clean destroy (orphan)" \
  aws lambda get-function --function-name "${FN_ON_EVENT}" --region "${REGION}"
LEFT_FNS=$(aws lambda list-functions --region "${REGION}" \
  --query "Functions[?starts_with(FunctionName, '${STACK}-')].FunctionName" --output text)
if [ -n "${LEFT_FNS}" ]; then
  echo "FAIL: functions still exist after the clean destroy (orphan): ${LEFT_FNS}" >&2
  exit 1
fi
LEFT_ROLES=$(aws iam list-roles \
  --query "Roles[?starts_with(RoleName, '${STACK}-')].RoleName" --output text)
if [ -n "${LEFT_ROLES}" ]; then
  echo "FAIL: IAM roles still exist after the clean destroy (orphan): ${LEFT_ROLES}" >&2
  exit 1
fi
assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after the clean destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: topic, queue, function, roles, parameter and the state file are gone"

trap - EXIT INT TERM
sweep_params
sweep_stack_lambda_log_groups "${STACK}" "${REGION}"
assert_gone "marker ${ROOT}/block-reader survived the sweep" \
  aws ssm get-parameter --name "${ROOT}/block-reader" --region "${REGION}"
LEFT_GROUPS=$(aws logs describe-log-groups --log-group-name-prefix "/aws/lambda/${STACK}-" \
  --region "${REGION}" --query 'logGroups[].logGroupName' --output text)
if [ -n "${LEFT_GROUPS}" ]; then
  echo "FAIL: log groups survived the sweep: ${LEFT_GROUPS}" >&2
  exit 1
fi

echo ""
echo "[verify] PASS — rollback-delete-first-failed-reader (#9465: cdkd rollback keeps a delete-first replacement's new copy while a reader whose revert failed still names it, and a re-run reverts the reader, then reverses the replacement)"
