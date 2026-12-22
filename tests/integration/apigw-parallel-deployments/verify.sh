#!/usr/bin/env bash
# Keep one method: with 40 or more the concurrent-CreateDeployment conflict stops reproducing;
# even with one it is intermittent.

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
# `--query` with `--output text` runs per page, so count rows, not `length()` or `| [0]`.
count_rows() { # usage: count_rows "<text output of a projection>"
  local n=0 tok
  for tok in $1; do [ "${tok}" = "None" ] || n=$((n + 1)); done
  echo "${n}"
}
only_row() { # usage: only_row "<what>" "<text output>" -- the single row, or FAIL
  local n tok
  n="$(count_rows "$2")"
  if [ "${n}" != "1" ]; then
    echo "FAIL: expected exactly one ${1}, found ${n}: $2" >&2
    exit 1
  fi
  for tok in $2; do [ "${tok}" = "None" ] || { echo "${tok}"; return 0; }; done
}
cd "$(dirname "$0")"

STACK="CdkdApigwParallelDeploymentsExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
API_NAME="cdkd-parallel-deployments-api"
EXPECTED_DEPLOYMENTS=5 # lib: DEPLOYMENT_COUNT
LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup"
  set +eu
  [ -f "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  for api_id in $(aws apigateway get-rest-apis --region "${REGION}" \
    --query "items[?name=='${API_NAME}'].id" --output text 2>/dev/null); do
    aws apigateway delete-rest-api --region "${REGION}" --rest-api-id "${api_id}" >/dev/null 2>&1 || true
  done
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
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first (vp run build)" >&2; exit 1; }
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup

echo "==> Deploy (${EXPECTED_DEPLOYMENTS} deployments of one REST API, released together)"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes \
  || { echo "FAIL: issue #7793 — the deploy failed (a concurrent CreateDeployment refused with ConflictException and not retried?)" >&2; exit 1; }

API_ID="$(only_row "REST API named ${API_NAME}" "$(aws apigateway get-rest-apis --region "${REGION}" \
  --query "items[?name=='${API_NAME}'].id" --output text)")"
DEPLOYMENTS="$(count_rows "$(aws apigateway get-deployments --region "${REGION}" --rest-api-id "${API_ID}" \
  --query "items[?starts_with(description, 'cdkd-7793-parallel-')].id" --output text)")"
if [ "${DEPLOYMENTS}" != "${EXPECTED_DEPLOYMENTS}" ]; then
  echo "FAIL: issue #7793 — ${DEPLOYMENTS} of ${EXPECTED_DEPLOYMENTS} deployments exist on ${API_ID}" >&2
  exit 1
fi
echo "    OK: all ${EXPECTED_DEPLOYMENTS} deployments created"

echo "==> Destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

assert_gone "REST API ${API_ID} still exists after destroy" \
  aws apigateway get-rest-api --region "${REGION}" --rest-api-id "${API_ID}"
echo "    OK: REST API gone"
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state gone"

trap - EXIT INT TERM
echo "[verify] PASS — ${EXPECTED_DEPLOYMENTS} parallel deployments of one REST API created (issue #7793), destroyed clean"
