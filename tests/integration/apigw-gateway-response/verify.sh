#!/usr/bin/env bash

set -euo pipefail

# The `aws` first-arg guard stops a shell "command not found" from matching the not-found
# signature.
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

STACK="CdkdApigwGatewayResponseExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
API_NAME="cdkd-integ-gwresponse"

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

wait_403_origin() {
  local expected="$1" id origin
  id="$(api_id)"
  for _ in $(seq 1 12); do
    # `|| true`: without it, an absent header makes grep and pipefail kill the script on the first
    # iteration.
    origin="$(curl -si "https://${id}.execute-api.${REGION}.amazonaws.com/prod/nonexistent" 2>/dev/null \
      | tr -d '\r' | grep -i '^access-control-allow-origin:' | awk '{print $2}' || true)"
    if [ "${origin}" = "${expected}" ]; then
      return 0
    fi
    sleep 5
  done
  echo "FAIL: 403 access-control-allow-origin expected '${expected}', last saw '${origin:-<none>}'" >&2
  return 1
}

echo "==> Phase 1: deploy REST API with DEFAULT_4XX gateway response"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

API_ID_P1="$(api_id)"
if [ -z "${API_ID_P1}" ] || [ "${API_ID_P1}" = "None" ]; then
  echo "FAIL: REST API '${API_NAME}' not found after deploy" >&2
  exit 1
fi

wait_403_origin "*"
BODY="$(curl -s "https://${API_ID_P1}.execute-api.${REGION}.amazonaws.com/prod/nonexistent")"
if ! grep -q 'MISSING_AUTHENTICATION_TOKEN' <<<"${BODY}"; then
  echo "FAIL: 403 body does not carry the custom gateway response template: ${BODY}" >&2
  exit 1
fi
OK_BODY="$(curl -s "https://${API_ID_P1}.execute-api.${REGION}.amazonaws.com/prod/")"
if ! grep -q '"ok":true' <<<"${OK_BODY}"; then
  echo "FAIL: GET / did not return the mock integration body: ${OK_BODY}" >&2
  exit 1
fi
echo "    DEFAULT_4XX serves CORS wildcard + custom template; GET / returns mock body"

echo "==> Phase 2: re-deploy with changed origin + added DEFAULT_5XX (Deployment rotation)"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

API_ID_P2="$(api_id)"
if [ "${API_ID_P1}" != "${API_ID_P2}" ]; then
  echo "FAIL: REST API was REPLACED (id ${API_ID_P1} -> ${API_ID_P2})" >&2
  exit 1
fi

wait_403_origin "https://app.example.com"
echo "    served 403 origin flipped — Stage repointed to the new Deployment"

FIVEXX="$(aws apigateway get-gateway-responses --rest-api-id "${API_ID_P2}" --region "${REGION}" \
  --query "items[?responseType=='DEFAULT_5XX' && !defaultResponse] | length(@)" --output text)"
if [ "${FIVEXX}" != "1" ]; then
  echo "FAIL: DEFAULT_5XX gateway response not found after update" >&2
  exit 1
fi
echo "    DEFAULT_5XX gateway response added"

echo "==> Phase 3: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

API_ID_P3="$(api_id)"
if [ -n "${API_ID_P3}" ] && [ "${API_ID_P3}" != "None" ]; then
  echo "FAIL: REST API '${API_NAME}' still exists after destroy" >&2
  exit 1
fi
echo "    REST API deleted"

assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    cdkd state removed"

echo "[verify] PASS — API Gateway GatewayResponse deploy/update/destroy, all 3 phases passed"
