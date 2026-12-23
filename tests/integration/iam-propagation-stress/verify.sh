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

STACK="CdkdIamPropagationStressExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

FN_NAME=""
SM_ARN=""
RULE_NAME=""
QUEUE_URL=""
TOPIC_ARN=""

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  destroy_rc=0
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" --yes >/dev/null 2>&1
    destroy_rc=$?
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    if [ "${destroy_rc}" -eq 0 ]; then
      aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    fi
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/deployments/" \
      --recursive >/dev/null 2>&1 || true
  fi
  set -eu
}

report_deploy_failure() {
  echo "" >&2
  echo "================ DEPLOY FAILED (possible IAM-propagation race) ================" >&2
  echo "This integ is a race detector: a deploy failure is a REAL cdkd finding." >&2
  echo "Below is the deploy output + per-resource state so triage is trivial." >&2
  echo "" >&2
  echo "---- IAM-propagation give-up summaries (issue #2018) ----" >&2
  grep 'IAM-propagation retr' "${DEPLOY_LOG:-/dev/null}" >&2 2>/dev/null \
    || echo "(none - no propagation sequence gave up; the failure is elsewhere)" >&2
  echo "" >&2
  echo "---- deploy output (tail) ----" >&2
  tail -n 60 "${DEPLOY_LOG:-/dev/null}" >&2 2>/dev/null || true
  echo "" >&2
  echo "---- per-resource events (newest run, if any) ----" >&2
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" events "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" --format json 2>/dev/null \
      | jq -r '
          if type == "object" and has("events") then .events else . end
          | (if type == "array" then . else [] end)
          | map(select(.type == "RESOURCE_FAILED" or (.error // null) != null))
          | .[]
          | "FAILED resource: logicalId=\(.logicalId // "?") type=\(.resourceType // "?") error=\(.error // "?")"
        ' 2>/dev/null || echo "(no structured events available)" >&2
  fi
  echo "" >&2
  echo "---- partial state resources (logicalId -> type) ----" >&2
  aws s3 cp "s3://${STATE_BUCKET:-}/${STATE_KEY}" - 2>/dev/null \
    | jq -r '.resources | to_entries[] | "\(.key)\t\(.value.resourceType)\tphysicalId=\(.value.physicalId // "<none>")"' \
    2>/dev/null || echo "(no state file written)" >&2
  echo "===============================================================================" >&2
}

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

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

echo "==> Phase 0: a request AWS refuses on its shape is not retried as IAM propagation (#9056)"
malformed_rc=0
MALFORMED_OUT="$(CDKD_TEST_MALFORMED=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --verbose --yes 2>&1)" || malformed_rc=$?
if [ "${malformed_rc}" -eq 0 ]; then
  echo "FAIL: PREMISE - Lambda accepted the one-character variable name" >&2
  exit 1
fi
if ! grep -q "at 'environment.variables' failed to satisfy constraint" <<<"${MALFORMED_OUT}"; then
  echo "FAIL: PREMISE - the deploy failed for another reason:" >&2
  tail -n 30 <<<"${MALFORMED_OUT}" >&2
  exit 1
fi
if grep -E 'MalformedFn[A-F0-9]*: gave up|MalformedFn[A-F0-9]*.*attempt [0-9]+/[0-9]+' <<<"${MALFORMED_OUT}" >&2; then
  echo "FAIL: the malformed request was retried as IAM propagation" >&2
  exit 1
fi
echo "    OK: the malformed create failed on the first answer"

echo "==> Phase 1: deploy with the local binary (race detector)"
DEPLOY_LOG="$(mktemp)"
trap 'rm -f "${DEPLOY_LOG}"; cleanup' EXIT
trap 'rm -f "${DEPLOY_LOG}"; (exit 130); cleanup; exit 130' INT
trap 'rm -f "${DEPLOY_LOG}"; (exit 143); cleanup; exit 143' TERM

deploy_rc=0
# `--verbose` is required: the retry attempt and backoff lines parsed below are debug-level.
DEPLOY_STARTED_AT=$(date +%s)
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --verbose \
  --yes 2>&1 | tee "${DEPLOY_LOG}" || deploy_rc=$?
if [ "${deploy_rc}" -eq 0 ]; then
  deploy_rc="${PIPESTATUS[0]}"
fi
DEPLOY_ELAPSED=$(( $(date +%s) - DEPLOY_STARTED_AT ))

# Counts are deploy-wide but the 26-attempt / 47.75s budget is per resource; compare only the
# deepest backoff to it.
RETRY_LINES=$(grep -c 'backoff through this attempt' "${DEPLOY_LOG}" 2>/dev/null || true)
RETRY_LINES=${RETRY_LINES:-0}
DEEPEST_BACKOFF=$(grep -o '[0-9.]*s backoff through this attempt' "${DEPLOY_LOG}" 2>/dev/null \
  | grep -o '^[0-9.]*' | sort -g | tail -1 || true)
GAVE_UP=$(grep -c 'IAM-propagation retr' "${DEPLOY_LOG}" 2>/dev/null || true)
GAVE_UP=${GAVE_UP:-0}
# Read exhaustion from its own summary line: a give-up can also be a non-retryable error before
# the budget runs out.
EXHAUSTED=$(grep -c 'the full propagation budget' "${DEPLOY_LOG}" 2>/dev/null || true)
EXHAUSTED=${EXHAUSTED:-0}

FORMAT_PROBE=$(grep -c 'attempt [0-9]*/26' "${DEPLOY_LOG}" 2>/dev/null || true)
FORMAT_PROBE=${FORMAT_PROBE:-0}
if [ "${FORMAT_PROBE}" -gt 0 ] && [ "${RETRY_LINES}" -eq 0 ]; then
  echo "FAIL: deploy log shows ${FORMAT_PROBE} propagation retry line(s) but none matched" >&2
  echo "      'backoff through this attempt' - the retry log format changed and this" >&2
  echo "      fixture's measurement is parsing nothing. Update verify.sh's greps." >&2
  exit 1
fi

echo "==> [measure] IAM-propagation race (issue #2018)"
echo "[measure] deploy wall clock:          ${DEPLOY_ELAPSED}s"
echo "[measure] propagation retries:        ${RETRY_LINES} (all resources combined)"
echo "[measure] deepest single-resource:    ${DEEPEST_BACKOFF:-0}s of the 47.75s per-resource budget"
echo "[measure] sequences that gave up:     ${GAVE_UP}"
echo "[measure] of those, budget exhausted: ${EXHAUSTED}"
if [ "${GAVE_UP}" -gt 0 ] && [ "${EXHAUSTED}" -eq 0 ]; then
  echo "[measure] NOTE: a sequence gave up WITHOUT exhausting its budget - it hit a"
  echo "[measure]       terminal or unclassifiable error mid-race. See the WARN line."
fi
if [ "${RETRY_LINES}" -eq 0 ]; then
  echo "[measure] NOTE: the race did not fire this run - IAM had already propagated."
  echo "[measure]       This is NOT evidence the bug is absent; it is one sample."
fi

if [ "${deploy_rc}" -ne 0 ]; then
  report_deploy_failure
  echo "FAIL: cdkd deploy exited ${deploy_rc} - a role-consuming resource likely raced IAM propagation (see triage above)" >&2
  echo "FAIL: measured ${RETRY_LINES} propagation retries; deepest reached ${DEEPEST_BACKOFF:-0}s of the 47.75s per-resource budget" >&2
  exit 1
fi

STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
if [ -z "${STATE}" ]; then
  echo "FAIL: no state file at s3://${STATE_BUCKET}/${STATE_KEY} after deploy" >&2
  exit 1
fi

FN_NAME=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::Lambda::Function") | select(.key | startswith("WorkerFn")) | .value.physicalId] | first')
SM_ARN=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::StepFunctions::StateMachine") | .value.physicalId] | first')
RULE_PHYSICAL_ID=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::Events::Rule") | .value.physicalId] | first')
# The rule's physical id is its ARN, but the `aws events` calls need the bare rule name.
RULE_NAME="${RULE_PHYSICAL_ID##*/}"
QUEUE_URL=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::SQS::Queue") | .value.physicalId] | first')
TOPIC_ARN=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::SNS::Topic") | .value.physicalId] | first')

for pair in "FN_NAME=${FN_NAME}" "SM_ARN=${SM_ARN}" "RULE_NAME=${RULE_NAME}" "QUEUE_URL=${QUEUE_URL}" "TOPIC_ARN=${TOPIC_ARN}"; do
  name="${pair%%=*}"
  val="${pair#*=}"
  if [ -z "${val}" ] || [ "${val}" = "null" ]; then
    echo "FAIL: could not resolve ${name} from state (a race-edge resource is missing)" >&2
    echo "${STATE}" | jq -r '.resources | to_entries[] | "\(.key)\t\(.value.resourceType)"' >&2
    exit 1
  fi
done
echo "    resolved: FN=${FN_NAME} SM=${SM_ARN} RULE=${RULE_NAME}"
echo "              QUEUE=${QUEUE_URL} TOPIC=${TOPIC_ARN}"
echo "    OK: deploy succeeded - all 4 fresh-role race edges created without an IAM-propagation failure"

echo "==> Phase 1b: assert role-consuming resources work"

OUT_FILE="$(mktemp)"
trap 'rm -f "${DEPLOY_LOG}" "${OUT_FILE}"; cleanup' EXIT
trap 'rm -f "${DEPLOY_LOG}" "${OUT_FILE}"; (exit 130); cleanup; exit 130' INT
trap 'rm -f "${DEPLOY_LOG}" "${OUT_FILE}"; (exit 143); cleanup; exit 143' TERM
aws lambda invoke \
  --function-name "${FN_NAME}" --region "${REGION}" \
  --cli-binary-format raw-in-base64-out \
  --payload '{"ping":"cdkd"}' \
  "${OUT_FILE}" >/dev/null 2>&1
MARKER=$(jq -r '.marker // empty' "${OUT_FILE}")
if [ "${MARKER}" != "cdkd-iam-propagation-stress-marker-v1" ]; then
  echo "FAIL: Lambda marker is '${MARKER}', expected 'cdkd-iam-propagation-stress-marker-v1' (fresh exec role invoke)" >&2
  cat "${OUT_FILE}" >&2
  exit 1
fi
echo "    OK: edge 1 - Lambda invoked on its fresh exec role"

# The fresh SFN role's grant can take ~30s to propagate: retry a new execution on an authz
# failure; any other FAILED execution is a real failure.
SM_STATUS=""
SM_LAST_CAUSE=""
for attempt in 1 2 3 4 5 6; do
  EXEC_ARN=$(aws stepfunctions start-execution \
    --state-machine-arn "${SM_ARN}" --region "${REGION}" \
    --input '{"hello":"cdkd"}' \
    --query 'executionArn' --output text 2>/dev/null)
  if [ -z "${EXEC_ARN}" ] || [ "${EXEC_ARN}" = "None" ]; then
    echo "FAIL: could not start an SFN execution (fresh SFN role may have failed)" >&2
    exit 1
  fi
  SM_STATUS="RUNNING"
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
    SM_STATUS=$(aws stepfunctions describe-execution \
      --execution-arn "${EXEC_ARN}" --region "${REGION}" \
      --query 'status' --output text 2>/dev/null)
    if [ "${SM_STATUS}" != "RUNNING" ]; then
      break
    fi
    sleep 2
  done
  if [ "${SM_STATUS}" = "SUCCEEDED" ]; then
    break
  fi
  # A still-RUNNING execution is slow, not failed (`cause` is `None`): retry rather than fail.
  if [ "${SM_STATUS}" = "RUNNING" ]; then
    echo "    edge 2 attempt ${attempt}: SFN execution still RUNNING after inner poll (slow, retrying a fresh execution)" >&2
    sleep $(( attempt * 5 ))
    continue
  fi
  SM_LAST_CAUSE=$(aws stepfunctions describe-execution \
    --execution-arn "${EXEC_ARN}" --region "${REGION}" \
    --query 'cause' --output text)
  case "${SM_LAST_CAUSE}" in
    *"lambda:InvokeFunction"*|*"no identity-based policy allows"*|*"AccessDeniedException"*|*"not authorized to perform"*)
      echo "    edge 2 attempt ${attempt}: SFN role grant not yet propagated (retrying a fresh execution)" >&2
      sleep $(( attempt * 5 ))
      continue
      ;;
    *)
      echo "FAIL: SFN execution status is '${SM_STATUS}', expected 'SUCCEEDED' (fresh SFN role / SFN->Lambda grant)" >&2
      aws stepfunctions describe-execution --execution-arn "${EXEC_ARN}" --region "${REGION}" >&2 2>/dev/null || true
      exit 1
      ;;
  esac
done
if [ "${SM_STATUS}" != "SUCCEEDED" ]; then
  echo "FAIL: SFN execution never SUCCEEDED after IAM-propagation retries (last status '${SM_STATUS}', cause: ${SM_LAST_CAUSE})" >&2
  exit 1
fi
echo "    OK: edge 2 - SFN execution SUCCEEDED on the fresh SFN role (and invoked the Lambda)"

TARGET_COUNT=$(aws events list-targets-by-rule \
  --rule "${RULE_NAME}" --region "${REGION}" \
  --query 'length(Targets)' --output text 2>/dev/null)
if [ -z "${TARGET_COUNT}" ] || [ "${TARGET_COUNT}" = "None" ] || [ "${TARGET_COUNT}" -lt 1 ]; then
  echo "FAIL: EventBridge rule ${RULE_NAME} has no targets (PutTargets may have failed on the fresh role)" >&2
  exit 1
fi
TARGET_ROLE=$(aws events list-targets-by-rule \
  --rule "${RULE_NAME}" --region "${REGION}" \
  --query 'Targets[0].RoleArn' --output text 2>/dev/null)
if [ -z "${TARGET_ROLE}" ] || [ "${TARGET_ROLE}" = "None" ]; then
  echo "FAIL: EventBridge rule target has no RoleArn (the fresh target role was not wired)" >&2
  exit 1
fi
echo "    OK: edge 3 - EventBridge rule has an SFN target bound to a fresh role (${TARGET_ROLE})"

Q_POLICY=$(aws sqs get-queue-attributes \
  --queue-url "${QUEUE_URL}" --attribute-names Policy --region "${REGION}" \
  --query 'Attributes.Policy' --output text 2>/dev/null)
if [ -z "${Q_POLICY}" ] || [ "${Q_POLICY}" = "None" ]; then
  echo "FAIL: SQS queue has no resource policy (QueuePolicy with the fresh principal may have failed)" >&2
  exit 1
fi
T_POLICY=$(aws sns get-topic-attributes \
  --topic-arn "${TOPIC_ARN}" --region "${REGION}" \
  --query 'Attributes.Policy' --output text 2>/dev/null)
if [ -z "${T_POLICY}" ] || [ "${T_POLICY}" = "None" ]; then
  echo "FAIL: SNS topic has no resource policy (TopicPolicy with the fresh principal may have failed)" >&2
  exit 1
fi
echo "    OK: edge 4 - SQS QueuePolicy + SNS TopicPolicy accepted the fresh principal"

echo "==> Phase 2: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

assert_gone "Lambda function ${FN_NAME} still exists after destroy" aws lambda get-function --function-name "${FN_NAME}" --region "${REGION}"
echo "    OK: Lambda function is gone"

# DeleteStateMachine is async: describe keeps returning DELETING for a while.
SM_GONE=""
for _ in $(seq 1 24); do
  SM_DESCRIBE_STATUS=$(aws stepfunctions describe-state-machine \
    --state-machine-arn "${SM_ARN}" --region "${REGION}" \
    --query 'status' --output text 2>/dev/null) || { SM_GONE="yes"; break; }
  if [ "${SM_DESCRIBE_STATUS}" != "DELETING" ]; then
    echo "FAIL: state machine ${SM_ARN} still ${SM_DESCRIBE_STATUS} after destroy (delete not issued)" >&2
    exit 1
  fi
  sleep 5
done
if [ "${SM_GONE}" != "yes" ]; then
  echo "FAIL: state machine ${SM_ARN} still exists (stuck in DELETING) after destroy" >&2
  exit 1
fi
echo "    OK: state machine is gone"

assert_gone "EventBridge rule ${RULE_NAME} still exists after destroy" aws events describe-rule --name "${RULE_NAME}" --region "${REGION}"
echo "    OK: EventBridge rule is gone"

assert_gone "SQS queue ${QUEUE_URL} still exists after destroy" aws sqs get-queue-attributes --queue-url "${QUEUE_URL}" --region "${REGION}"
echo "    OK: SQS queue is gone"

assert_gone "SNS topic ${TOPIC_ARN} still exists after destroy" aws sns get-topic-attributes --topic-arn "${TOPIC_ARN}" --region "${REGION}"
echo "    OK: SNS topic is gone"

assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state file is gone"

echo ""
echo "==> iam-propagation-stress test passed (4 fresh-role race edges deployed cleanly + all role consumers work + clean destroy)"
echo "[verify] PASS"
