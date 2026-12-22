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

STACK="CdkdKinesisEsmFilterExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
FN="${STACK}-fn"
STREAM="${STACK}-stream"
LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup"
  set +eu
  [ -x "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  for uuid in $(aws lambda list-event-source-mappings --function-name "${FN}" --region "${REGION}" --query 'EventSourceMappings[].UUID' --output text 2>/dev/null); do
    aws lambda delete-event-source-mapping --uuid "${uuid}" --region "${REGION}" >/dev/null 2>&1 || true
  done
  aws lambda delete-function --function-name "${FN}" --region "${REGION}" >/dev/null 2>&1 || true
  aws logs delete-log-group --log-group-name "/aws/lambda/${FN}" --region "${REGION}" >/dev/null 2>&1 || true
  aws kinesis delete-stream --stream-name "${STREAM}" --region "${REGION}" --enforce-consumer-deletion >/dev/null 2>&1 || true
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup

esm_bisect() {
  aws lambda list-event-source-mappings --function-name "${FN}" --region "${REGION}" \
    --query 'EventSourceMappings[0].BisectBatchOnFunctionError' --output text
}

echo "==> Deploy (base: bisectBatchOnError set)"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

PATTERN=$(aws lambda list-event-source-mappings --function-name "${FN}" --region "${REGION}" \
  --query 'EventSourceMappings[0].FilterCriteria.Filters[0].Pattern' --output text 2>/dev/null)
if [ -z "${PATTERN}" ] || [ "${PATTERN}" = "None" ]; then
  echo "FAIL: ESM FilterCriteria.Filters[0].Pattern is empty (silent-drop?)" >&2
  exit 1
fi
if ! grep -q 'order' <<<"${PATTERN}"; then
  echo "FAIL: ESM FilterCriteria pattern does not contain the templated 'order' filter: ${PATTERN}" >&2
  exit 1
fi
echo "    OK: ESM FilterCriteria reached AWS (pattern: ${PATTERN})"

BISECT=$(esm_bisect)
if [ "${BISECT}" != "True" ]; then
  echo "FAIL: base BisectBatchOnFunctionError is '${BISECT}', expected True (silent-drop?)" >&2
  exit 1
fi
echo "    OK: base BisectBatchOnFunctionError == True on AWS"

# An update sent while the new mapping is still Creating can be refused as in use.
ESM_STATE=""
for _ in $(seq 1 30); do
  ESM_STATE=$(aws lambda list-event-source-mappings --function-name "${FN}" --region "${REGION}" \
    --query 'EventSourceMappings[0].State' --output text)
  [ "${ESM_STATE}" = "Enabled" ] && break
  sleep 2
done
[ "${ESM_STATE}" = "Enabled" ] || { echo "FAIL: mapping State is '${ESM_STATE}' 60 s after the deploy, expected Enabled" >&2; exit 1; }

echo "==> Deploy (UPDATE: bisectBatchOnError removed from template)"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

BISECT_AFTER=$(esm_bisect)
if [ "${BISECT_AFTER}" != "False" ]; then
  echo "FAIL: after removal, BisectBatchOnFunctionError is '${BISECT_AFTER}', expected False — removal silently dropped (issue #1160)" >&2
  exit 1
fi
echo "    OK: BisectBatchOnFunctionError RESET to False on AWS after removal"

PATTERN_AFTER=$(aws lambda list-event-source-mappings --function-name "${FN}" --region "${REGION}" \
  --query 'EventSourceMappings[0].FilterCriteria.Filters[0].Pattern' --output text)
if ! grep -q 'order' <<<"${PATTERN_AFTER}"; then
  echo "FAIL: after the update, the still-declared filter is gone: '${PATTERN_AFTER}'" >&2
  exit 1
fi
echo "    OK: still-declared FilterCriteria kept after the update"

echo "==> Destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

GONE=""
for _ in $(seq 1 18); do
  if gone_probe aws lambda get-function --function-name "${FN}" --region "${REGION}"; then GONE=1; break; fi
  sleep 5
done
[ -z "${GONE}" ] && { echo "FAIL: function ${FN} still exists after destroy" >&2; exit 1; }
echo "    OK: function gone"
SGONE=""
for _ in $(seq 1 18); do
  if gone_probe aws kinesis describe-stream-summary --stream-name "${STREAM}" --region "${REGION}"; then SGONE=1; break; fi
  sleep 5
done
[ -z "${SGONE}" ] && { echo "FAIL: kinesis stream ${STREAM} still exists after destroy" >&2; exit 1; }
echo "    OK: kinesis stream gone"
assert_gone "state remains" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state gone"
echo ""
echo "==> kinesis-esm-filter test passed"
