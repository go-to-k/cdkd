#!/usr/bin/env bash

set -euo pipefail

# The aws first-arg guard stops a shell "command not found" from matching the not-found signature
# and passing silently.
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

STACK="CdkdEsmRaceExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

FUNCTION_NAME=""
QUEUE_URL=""
QUEUE_ARN=""
ESM_UUID=""

# Keep `|| return 1`: errexit is cleared inside $( ), so a probe error would read as "no ESMs".
list_esms_for_function() {
  local fn="$1"
  # `contains(FunctionArn, '')` matches EVERY mapping and the caller deletes the results: refuse
  # an empty scope.
  if [ -z "${fn}" ]; then
    echo "    WARN: teardown sweep refused an empty function scope" >&2
    return 0
  fi
  local out
  out="$(aws lambda list-event-source-mappings \
    --region "${REGION}" \
    --query "EventSourceMappings[?contains(FunctionArn, \`${fn}\`)].UUID" \
    --output text)" || return 1
  printf '%s\n' "${out}" | tr '\t' '\n' | grep -v '^$' || true
}

cleanup() {
  echo "==> Cleanup: dropping any leftover ESM + state + AWS resources"
  set +eu
  if [ -n "${FUNCTION_NAME}" ]; then
    for uuid in $(list_esms_for_function "${FUNCTION_NAME}"); do
      aws lambda delete-event-source-mapping --uuid "${uuid}" --region "${REGION}" >/dev/null 2>&1 || true
    done
  fi
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  if [ -n "${QUEUE_URL}" ]; then
    aws sqs delete-queue --queue-url "${QUEUE_URL}" --region "${REGION}" >/dev/null 2>&1 || true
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

if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: local binary not built at ${LOCAL_DIST} - run 'vp run build' from repo root first" >&2
  exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  npm install
fi

echo "==> Pre-flight orphan scan (EventSourceMapping by stack name)"
PREFLIGHT_ESMS=$(list_esms_for_function "${STACK}")
if [ -n "${PREFLIGHT_ESMS}" ]; then
  echo "FAIL: pre-flight found orphan EventSourceMapping(s) bound to a '${STACK}' function:" >&2
  echo "${PREFLIGHT_ESMS}" >&2
  echo "  Clean them up first, e.g.:" >&2
  for uuid in ${PREFLIGHT_ESMS}; do
    echo "    aws lambda delete-event-source-mapping --uuid ${uuid} --region ${REGION}" >&2
  done
  echo "    node ${LOCAL_DIST} state destroy ${STACK} --state-bucket ${STATE_BUCKET} --region ${REGION} --yes" >&2
  exit 1
fi
echo "    OK: no orphan EventSourceMapping bound to '${STACK}'"

echo "==> Pre-run cleanup (state-only; orphan scan above already gates AWS)"
cleanup

echo "==> Phase 1: deploy with the local binary"
DEPLOY_LOG=$(mktemp)
if ! node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes >"${DEPLOY_LOG}" 2>&1; then
  echo "FAIL: cdkd deploy failed - possible EventSourceMapping fresh-source/role race." >&2
  echo "      Look for 'Failed to create event source mapping ...: InvalidParameterValueException'" >&2
  echo "      below; AWS's own text (e.g. 'Cannot access queue') is only in a --verbose run:" >&2
  echo "----- deploy output -----" >&2
  cat "${DEPLOY_LOG}" >&2
  echo "-------------------------" >&2
  grep -E -i "EventSourceMapping|event source mapping|InvalidParameterValue|ResourceConflict|AccessDenied" "${DEPLOY_LOG}" >&2 || true
  rm -f "${DEPLOY_LOG}"
  exit 1
fi
cat "${DEPLOY_LOG}"
rm -f "${DEPLOY_LOG}"
echo "    OK: deploy succeeded (ESM created without a fresh-source/role race)"

STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
if [ -z "${STATE}" ]; then
  echo "FAIL: no state file at s3://${STATE_BUCKET}/${STATE_KEY} after deploy" >&2
  exit 1
fi

FUNCTION_NAME=$(echo "${STATE}" | jq -r '.outputs.FunctionName // ""')
QUEUE_URL=$(echo "${STATE}" | jq -r '.outputs.QueueUrl // ""')
QUEUE_ARN=$(echo "${STATE}" | jq -r '.outputs.QueueArn // ""')
ESM_UUID=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::Lambda::EventSourceMapping") | .value.physicalId] | first // ""')

if [ -z "${FUNCTION_NAME}" ] || [ "${FUNCTION_NAME}" = "null" ]; then
  echo "FAIL: could not resolve FunctionName output from state" >&2
  echo "${STATE}" | jq '.outputs'
  exit 1
fi
if [ -z "${QUEUE_URL}" ] || [ "${QUEUE_URL}" = "null" ]; then
  echo "FAIL: could not resolve QueueUrl output from state" >&2
  echo "${STATE}" | jq '.outputs'
  exit 1
fi
if [ -z "${ESM_UUID}" ] || [ "${ESM_UUID}" = "null" ]; then
  echo "FAIL: could not resolve EventSourceMapping UUID from state" >&2
  echo "${STATE}" | jq '.resources'
  exit 1
fi
echo "    resolved function: ${FUNCTION_NAME}"
echo "    resolved queue:    ${QUEUE_URL}"
echo "    resolved ESM UUID: ${ESM_UUID}"

# One read, no polling: the deploy itself must wait for the mapping to leave `Creating`.
echo "==> Asserting ESM exists + reads Enabled right after the deploy"
ESM_JSON=$(aws lambda get-event-source-mapping --uuid "${ESM_UUID}" --region "${REGION}")
ESM_STATE=$(echo "${ESM_JSON}" | jq -r '.State // ""')
if [ "${ESM_STATE}" != "Enabled" ]; then
  echo "FAIL (issue go-to-k/cdkd#7132): ESM ${ESM_UUID} reads State='${ESM_STATE}' right after the deploy, expected Enabled" >&2
  echo "${ESM_JSON}" | jq . >&2 || true
  exit 1
fi
echo "    OK: ESM is Enabled on AWS"

LISTED_RAW=$(aws lambda list-event-source-mappings \
  --event-source-arn "${QUEUE_ARN}" \
  --region "${REGION}" \
  --query 'EventSourceMappings[].UUID' --output text)
LISTED=$(printf '%s\n' "${LISTED_RAW}" | tr '\t' '\n' | grep -v '^$' || true)
if ! grep -qx "${ESM_UUID}" <<<"${LISTED}"; then
  echo "FAIL: list-event-source-mappings by queue ARN did not return ${ESM_UUID}" >&2
  echo "      got: ${LISTED}" >&2
  exit 1
fi
echo "    OK: list-event-source-mappings by queue ARN returns the ESM"

PROBE="cdkd-esm-probe-$$-$(date -u +%Y%m%d%H%M%S)"
echo "==> Sending probe message to the queue: ${PROBE}"
aws sqs send-message --queue-url "${QUEUE_URL}" --message-body "${PROBE}" --region "${REGION}" >/dev/null

LOG_GROUP="/aws/lambda/${FUNCTION_NAME}"
echo "==> Polling CloudWatch logs for the processed marker"
PROCESSED=""
for _ in $(seq 1 36); do
  HITS=$(aws logs filter-log-events \
    --log-group-name "${LOG_GROUP}" \
    --region "${REGION}" \
    --filter-pattern "CDKD_ESM_PROCESSED" \
    --query 'events[].message' --output text 2>/dev/null || true)
  if grep -qF "${PROBE}" <<<"${HITS}"; then
    PROCESSED=1
    break
  fi
  sleep 5
done
if [ -z "${PROCESSED}" ]; then
  echo "FAIL: Lambda never logged 'CDKD_ESM_PROCESSED ${PROBE}' within ~3min" >&2
  echo "      (the ESM exists + is Enabled, but the queue -> ESM -> Lambda" >&2
  echo "       delivery is not working)" >&2
  exit 1
fi
echo "    OK: Lambda processed the probe message (wiring verified)"

echo "==> Phase 2: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force

echo "==> Asserting no orphan EventSourceMapping survives"
ESM_GONE=""
for _ in $(seq 1 24); do
  REMAINING=$(list_esms_for_function "${FUNCTION_NAME}")
  if [ -z "${REMAINING}" ]; then
    ESM_GONE=1
    break
  fi
  sleep 5
done
if [ -z "${ESM_GONE}" ]; then
  echo "FAIL: orphan EventSourceMapping(s) still bound to ${FUNCTION_NAME} ~2min after destroy:" >&2
  list_esms_for_function "${FUNCTION_NAME}" >&2
  exit 1
fi
echo "    OK: no orphan EventSourceMapping remains"

assert_gone "SQS queue ${QUEUE_URL} still exists after destroy" aws sqs get-queue-url --queue-name "$(basename "${QUEUE_URL}")" --region "${REGION}"
# get-queue-url by name can lag; the direct URL check is authoritative.
assert_gone "SQS queue ${QUEUE_URL} still reachable after destroy" aws sqs get-queue-attributes --queue-url "${QUEUE_URL}" --region "${REGION}"
QUEUE_URL=""
echo "    OK: SQS queue is gone"

assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state file is gone"

echo ""
echo "==> eventsourcemapping-race test PASSED (fresh-source/role ESM create + message processing + no-orphan-ESM destroy)"
