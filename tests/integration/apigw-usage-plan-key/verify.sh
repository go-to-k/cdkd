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

# ApiKey goes through Cloud Control, so its live Value lands in state.json; old S3 versions must
# be swept.
. ../s3-versions.sh

STACK="CdkdApigwUsagePlanKeyExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
API_NAME="${STACK}-api"
KEY_NAME="${STACK}-key"
PLAN_NAME="${STACK}-plan"
LOCAL_DIST="${PWD}/../../../dist/cli.js"

api_id() {
  aws apigateway get-rest-apis --region "${REGION}" \
    --query "items[?name=='${API_NAME}'].id | [0]" --output text 2>/dev/null
}

cleanup() {
  echo "==> Cleanup"
  set +eu
  [ -x "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  for pid in $(aws apigateway get-usage-plans --region "${REGION}" --query "items[?name=='${PLAN_NAME}'].id" --output text 2>/dev/null); do
    aws apigateway delete-usage-plan --usage-plan-id "${pid}" --region "${REGION}" >/dev/null 2>&1 || true
  done
  for kid in $(aws apigateway get-api-keys --name-query "${KEY_NAME}" --region "${REGION}" --query 'items[].id' --output text 2>/dev/null); do
    aws apigateway delete-api-key --api-key "${kid}" --region "${REGION}" >/dev/null 2>&1 || true
  done
  local aid; aid=$(api_id)
  [ -n "${aid}" ] && [ "${aid}" != "None" ] && aws apigateway delete-rest-api --rest-api-id "${aid}" --region "${REGION}" >/dev/null 2>&1 || true
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
    # Noncurrent only: this also runs pre-run and from failure traps, where a live state.json may
    # be the only record.
    s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX:-}" noncurrent || true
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

echo "==> Deploy"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

PLAN_ID=$(aws apigateway get-usage-plans --region "${REGION}" --query "items[?name=='${PLAN_NAME}'].id | [0]" --output text 2>/dev/null)
[ -z "${PLAN_ID}" ] || [ "${PLAN_ID}" = "None" ] && { echo "FAIL: usage plan '${PLAN_NAME}' not found" >&2; exit 1; }
echo "    OK: usage plan reached AWS (id: ${PLAN_ID})"

KEY_ID=$(aws apigateway get-api-keys --name-query "${KEY_NAME}" --region "${REGION}" --query 'items[0].id' --output text 2>/dev/null)
[ -z "${KEY_ID}" ] || [ "${KEY_ID}" = "None" ] && { echo "FAIL: api key '${KEY_NAME}' not found" >&2; exit 1; }
echo "    OK: api key reached AWS (id: ${KEY_ID})"

LINKED=$(aws apigateway get-usage-plan-keys --usage-plan-id "${PLAN_ID}" --region "${REGION}" \
  --query "items[?id=='${KEY_ID}'].id | [0]" --output text 2>/dev/null)
[ "${LINKED}" != "${KEY_ID}" ] && { echo "FAIL: api key ${KEY_ID} not linked to usage plan ${PLAN_ID} (UsagePlanKey)" >&2; exit 1; }
echo "    OK: UsagePlanKey links key ${KEY_ID} to plan ${PLAN_ID}"

echo "==> Destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

REMAIN=$(api_id)
[ -n "${REMAIN}" ] && [ "${REMAIN}" != "None" ] && { echo "FAIL: rest api '${API_NAME}' still exists after destroy" >&2; exit 1; }
echo "    OK: rest api gone"
PLAN_REMAIN=$(aws apigateway get-usage-plans --region "${REGION}" --query "items[?name=='${PLAN_NAME}'].id | [0]" --output text 2>/dev/null)
[ -n "${PLAN_REMAIN}" ] && [ "${PLAN_REMAIN}" != "None" ] && { echo "FAIL: usage plan still exists after destroy" >&2; exit 1; }
echo "    OK: usage plan gone"
assert_gone "state remains" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state gone"

echo "==> Final teardown + state-version sweep"
cleanup
trap - EXIT INT TERM
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "apigw-usage-plan-key state teardown"

echo ""
echo "==> apigw-usage-plan-key test passed"
