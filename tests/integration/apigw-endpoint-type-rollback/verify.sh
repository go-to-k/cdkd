#!/usr/bin/env bash
# API Gateway refuses a second endpoint type change for minutes. A rollback must restore the other
# settings at once and wait for the endpoint type.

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

STACK="CdkdApigwEndpointTypeRollbackExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
API_NAME="${STACK}-api"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

api_id() {
  aws apigateway get-rest-apis --region "${REGION}" \
    --query "items[?name=='${API_NAME}'].id | [0]" --output text
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  local id
  id="$(api_id)"
  if [ -n "${id}" ] && [ "${id}" != "None" ]; then
    aws apigateway delete-rest-api --rest-api-id "${id}" --region "${REGION}" >/dev/null 2>&1 || true
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/rollback-journal.json" >/dev/null 2>&1 || true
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
  echo "FAIL: local binary not built at ${LOCAL_DIST} — run 'vp run build' from repo root first" >&2
  exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  npm install
fi

echo "==> Pre-run cleanup"
cleanup

assert_eq() { # usage: assert_eq "<what>" "<expected>" "<actual>"
  if [ "$2" != "$3" ]; then
    echo "FAIL: $1 -- expected '$2', got '$3'" >&2
    exit 1
  fi
}
api_values() { # endpoint type|description|minimum compression size
  aws apigateway get-rest-api --rest-api-id "${API_ID}" --region "${REGION}" \
    --query "join('|', [endpointConfiguration.types[0], description, to_string(minimumCompressionSize)])" --output text
}
deploy_phase() { # usage: deploy_phase <phase>
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes -c "phase=$1" \
    --resource-timeout AWS::ApiGateway::RestApi=40m
}

echo "==> Phase 1: deploy a REGIONAL API"
deploy_phase base
API_ID="$(api_id)"
[ -n "${API_ID}" ] && [ "${API_ID}" != "None" ] || { echo "FAIL: no API after the deploy" >&2; exit 1; }
assert_eq "values after the deploy" "REGIONAL|base|100" "$(api_values)"

echo "==> Phase 2: a deploy to EDGE fails on another resource and rolls back"
LOG="$(mktemp)"
set +e
deploy_phase fail >"${LOG}" 2>&1
RC=$?
set -e
[ "${RC}" -ne 0 ] || { echo "FAIL: the deploy succeeded; the refused queue must fail it (premise)" >&2; exit 1; }
if ! grep -q 'still applying the previous endpoint type change' "${LOG}"; then
  tail -30 "${LOG}" >&2
  echo "FAIL: API Gateway did not refuse the endpoint type revert (premise)" >&2
  exit 1
fi
if grep -q 'Rollback failed' "${LOG}"; then
  grep 'Rollback failed' "${LOG}" >&2
  echo "FAIL: the rollback did not restore the API" >&2
  exit 1
fi
rm -f "${LOG}"
assert_eq "values after the rollback" "REGIONAL|base|100" "$(api_values)"

echo "==> Phase 3: the restored template deploys with no change, and drift is clean"
NOCHANGE="$(deploy_phase base 2>&1)"
grep -qi 'no changes' <<<"${NOCHANGE}" || { echo "${NOCHANGE}" >&2; echo "FAIL: the restored template is not a no-change deploy" >&2; exit 1; }
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}"

echo "==> Destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "REST API ${API_ID} still exists" aws apigateway get-rest-api --rest-api-id "${API_ID}" --region "${REGION}"
assert_gone "state file still exists" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
trap - EXIT INT TERM
echo "PASS: apigw-endpoint-type-rollback"
