#!/usr/bin/env bash
# verify.sh — cdkd: five AWS::ApiGateway::Deployment of ONE REST API created in
# parallel (go-to-k/cdkd#7793).
#
# API Gateway runs one deployment per REST API at a time and refuses a
# concurrent CreateDeployment with `ConflictException: Another Deployment is in
# progress for rest api with id <id> . Please try again later.` CloudFormation
# creates such a stack fine; cdkd retries that refusal on the exponential
# backoff. This fixture deploys five deployments that depend only on the
# method (so the DAG releases them together), asserts the deploy exits 0 and
# all five exist, then destroys clean.
#
# A PROBABILISTIC regression net, not a deterministic one: API Gateway's
# CreateDeployment rate limit and the SDK's own retries space the calls, so a
# binary without the retry went red in about half the runs (measured, #7793:
# 7 of 14 with one method; 0 of 9 with 40 or 80 methods). Run it more than once
# to probe a pre-fix binary.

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
# `--query` under `--output text` runs PER PAGE (testing.md): a `length(...)`
# prints one number per page and `| [0]` one id (or `None`) per page. Count, or
# pick from, the ROWS of a plain projection instead: the pages concatenate.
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
# Resolve the built CLI path without a `cd` into dist/ that fails cryptically
# (aborting under `set -e`) when dist/ is unbuilt -- the friendly guard below
# reports it instead. We are in the fixture dir, three levels below repo root.
LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup"
  set +eu
  [ -f "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  # The exact, literal API name: deleting the REST API takes its deployments.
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
