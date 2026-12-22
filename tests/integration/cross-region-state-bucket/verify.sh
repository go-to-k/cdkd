#!/usr/bin/env bash
# Keep BSD/macOS-portable: no grep -P, no date -d.
set -euo pipefail

# The aws-first guard stops a forgotten description reading "command not found" as "gone" and
# passing.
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

BASE_REGION="${AWS_REGION:-us-east-1}"
BUCKET_REGION="${BUCKET_REGION:-us-west-2}"
if [ "${BASE_REGION}" = "${BUCKET_REGION}" ]; then
  BUCKET_REGION="us-east-1"
fi
export AWS_REGION="${BASE_REGION}"

STACK="CdkdCrossRegionStateBucketExample"
SSM_PARAM_NAME="${STACK}-marker"

REPO_ROOT="$(git rev-parse --show-toplevel)"
TEST_DIR="${REPO_ROOT}/tests/integration/cross-region-state-bucket"
CLI="node ${REPO_ROOT}/dist/cli.js"

ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
STATE_BUCKET="cdkd-crossregion-it-${ACCOUNT_ID}-$(date +%s)"
STATE_KEY="cdkd/${STACK}/${BASE_REGION}/state.json"
LOCK_KEY="cdkd/${STACK}/${BASE_REGION}/lock.json"
INDEX_KEY="cdkd/_index/${BASE_REGION}/exports.json"

assert_no_exports_index_301() {
  local label="$1"
  local out="$2"
  if echo "${out}" | grep -F -q "Exports index" \
    && echo "${out}" | grep -F -q "must be addressed using the specified endpoint"; then
    echo "[verify] FAIL: ${label} output carries the exports-index 301 PermanentRedirect warning (issue #819 regression):"
    echo "${out}" | grep -F "Exports index" | sed 's/^/  /'
    return 1
  fi
}

echo "[verify] base-region=${BASE_REGION} bucket-region=${BUCKET_REGION} stack=${STACK} state-bucket=${STATE_BUCKET}"

echo "[verify] step 1: install + build cdkd"
(cd "${REPO_ROOT}" && pnpm install)
(cd "${REPO_ROOT}" && vp run build)

cd "${TEST_DIR}"
if [ ! -d node_modules ]; then
  vp install
fi

cleanup() {
  rc=$?
  if [ "${rc}" -ne 0 ]; then
    echo "[verify] FAIL (exit ${rc}) — attempting cleanup"
    if aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" --region "${BUCKET_REGION}" >/dev/null 2>&1; then
      echo "[verify] cleanup: cdkd destroy ${STACK}"
      ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force || true
    fi
    echo "[verify] cleanup: delete SSM parameter ${SSM_PARAM_NAME} (ignore NotFound)"
    aws ssm delete-parameter --name "${SSM_PARAM_NAME}" --region "${BASE_REGION}" >/dev/null 2>&1 || true
  fi
  if aws s3api head-bucket --bucket "${STATE_BUCKET}" --region "${BUCKET_REGION}" >/dev/null 2>&1; then
    echo "[verify] cleanup: remove temporary state bucket ${STATE_BUCKET}"
    aws s3 rb "s3://${STATE_BUCKET}" --region "${BUCKET_REGION}" --force || true
  fi
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

echo "[verify] step 2: create temporary state bucket in ${BUCKET_REGION}"
if [ "${BUCKET_REGION}" = "us-east-1" ]; then
  # us-east-1 rejects an explicit LocationConstraint.
  aws s3api create-bucket --bucket "${STATE_BUCKET}" --region "${BUCKET_REGION}"
else
  aws s3api create-bucket --bucket "${STATE_BUCKET}" --region "${BUCKET_REGION}" \
    --create-bucket-configuration "LocationConstraint=${BUCKET_REGION}"
fi

echo "[verify] step 3: cdkd deploy (AWS_REGION=${BASE_REGION}, bucket in ${BUCKET_REGION})"
DEPLOY_OUT="$(${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --verbose 2>&1)"
echo "${DEPLOY_OUT}"

echo "[verify] step 4: assert state + exports index written, lock released, no 301 warning"
if ! aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" --region "${BUCKET_REGION}" >/dev/null 2>&1; then
  echo "[verify] FAIL: state.json not found at s3://${STATE_BUCKET}/${STATE_KEY}"
  exit 1
fi
assert_gone "lock.json still present at s3://${STATE_BUCKET}/${LOCK_KEY} — lock was not released" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${LOCK_KEY}" --region "${BUCKET_REGION}"
if ! aws s3api head-object --bucket "${STATE_BUCKET}" --key "${INDEX_KEY}" --region "${BUCKET_REGION}" >/dev/null 2>&1; then
  echo "[verify] FAIL: exports index not found at s3://${STATE_BUCKET}/${INDEX_KEY} (issue #819 — index write skipped on cross-region bucket?)"
  exit 1
fi
assert_no_exports_index_301 "deploy" "${DEPLOY_OUT}"
echo "[verify] step 4 ok: state + exports index present, lock released, no 301 warning"

echo "[verify] step 4b: assert the deployed SSM parameter exists in ${BASE_REGION}"
if ! aws ssm get-parameter --name "${SSM_PARAM_NAME}" --region "${BASE_REGION}" >/dev/null 2>&1; then
  echo "[verify] FAIL: SSM parameter ${SSM_PARAM_NAME} not found in ${BASE_REGION}"
  exit 1
fi
echo "[verify] step 4b ok"

echo "[verify] step 5: cdkd state ls lists the stack"
STATE_LS_OUT="$(${CLI} state ls --state-bucket "${STATE_BUCKET}" 2>&1)"
if ! echo "${STATE_LS_OUT}" | grep -F -q "${STACK}"; then
  echo "[verify] FAIL: 'cdkd state ls' did not list ${STACK}:"
  echo "${STATE_LS_OUT}" | sed 's/^/  /'
  exit 1
fi
echo "[verify] step 5 ok"

echo "[verify] step 6: cdkd destroy (exercises the lock path + exports index remove)"
DESTROY_OUT="$(${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force --verbose 2>&1)"
echo "${DESTROY_OUT}"

echo "[verify] step 7: assert state gone + SSM parameter gone + no 301 warning"
assert_gone "state.json still present after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" --region "${BUCKET_REGION}"
assert_gone "SSM parameter ${SSM_PARAM_NAME} still exists after destroy" aws ssm get-parameter --name "${SSM_PARAM_NAME}" --region "${BASE_REGION}"
assert_no_exports_index_301 "destroy" "${DESTROY_OUT}"
echo "[verify] step 7 ok"

echo "[verify] step 8: remove temporary state bucket"
aws s3 rb "s3://${STATE_BUCKET}" --region "${BUCKET_REGION}" --force

trap - EXIT INT TERM
echo "[verify] PASS"
