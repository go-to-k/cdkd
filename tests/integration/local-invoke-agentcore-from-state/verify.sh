#!/usr/bin/env bash

set -euo pipefail

REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"
STACK="CdkdLocalInvokeAgentcoreFromStateFixture"
TARGET="${STACK}/EchoEnvAgent"

REPO_ROOT="$(git rev-parse --show-toplevel)"
TEST_DIR="${REPO_ROOT}/tests/integration/local-invoke-agentcore-from-state"
CLI="node ${REPO_ROOT}/dist/cli.js"

ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
STATE_BUCKET="${STATE_BUCKET:-cdkd-state-${ACCOUNT_ID}}"
echo "[verify] region=${REGION} stack=${STACK} state-bucket=${STATE_BUCKET}"

echo "[verify] step 1a: install + build cdkd"
(cd "${REPO_ROOT}" && pnpm install)
(cd "${REPO_ROOT}" && vp run build)

cd "${TEST_DIR}"
if [ ! -d node_modules ]; then
  echo "[verify] step 1b: install fixture deps"
  vp install --prefer-offline
fi

CLI_ERR="$(mktemp)"

# The S3 auto-delete custom resource's Lambda log group is owned by no stack, so destroy leaves it
# behind.
. ../cr-log-groups.sh

cleanup() {
  rc=$?
  rm -f "${CLI_ERR}"
  if [ "${rc}" -ne 0 ]; then
    echo "[verify] FAIL (exit ${rc}) — attempting destroy to clean up"
    ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force || true
  fi
  sweep_stack_lambda_log_groups "${STACK}" "${REGION}"
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

echo "[verify] step 2: cdkd deploy ${STACK}"
${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --verbose

BUCKET=$(${CLI} state show "${STACK}" --state-bucket "${STATE_BUCKET}" --json |
  jq -r '.state.outputs.BucketName')
if [ -z "${BUCKET}" ] || [ "${BUCKET}" = "null" ]; then
  echo "FAIL: BucketName output missing from cdkd state (got: '${BUCKET}')"
  exit 1
fi
echo "[verify] deployed bucket: ${BUCKET}"

BUCKET_ARN="arn:aws:s3:::${BUCKET}"

# Match the `"env":` line, not just the last line: the CLI may print trailing log lines on stdout.

echo "[verify] step 3: baseline — cdkd local invoke-agentcore WITHOUT --from-state"
RESULT_BASELINE=$(${CLI} local invoke-agentcore "${TARGET}" --no-pull 2>"${CLI_ERR}" | grep '"env":' | tail -1) || {
  echo "FAIL: baseline invoke exited non-zero or printed no \"env\" line; stderr tail:"
  tail -20 "${CLI_ERR}"
  exit 1
}
echo "    response: ${RESULT_BASELINE}"
grep -q '"BUCKET_NAME":"unset"' <<<"${RESULT_BASELINE}" || {
  echo "FAIL: baseline (no --from-state) — expected BUCKET_NAME=\"unset\" (Ref intrinsic dropped); got: ${RESULT_BASELINE}"
  exit 1
}
grep -q '"BUCKET_ARN":"unset"' <<<"${RESULT_BASELINE}" || {
  echo "FAIL: baseline (no --from-state) — expected BUCKET_ARN=\"unset\" (Fn::GetAtt intrinsic dropped); got: ${RESULT_BASELINE}"
  exit 1
}
grep -q '"STATIC_VALUE":"cdkd-static"' <<<"${RESULT_BASELINE}" || {
  echo "FAIL: baseline — expected STATIC_VALUE=\"cdkd-static\" pass-through; got: ${RESULT_BASELINE}"
  exit 1
}

echo "[verify] step 4: G2 — cdkd local invoke-agentcore WITH --from-state"
RESULT_FROMSTATE=$(${CLI} local invoke-agentcore "${TARGET}" --from-state \
  --state-bucket "${STATE_BUCKET}" --no-pull 2>"${CLI_ERR}" | grep '"env":' | tail -1) || {
  echo "FAIL: --from-state invoke exited non-zero or printed no \"env\" line; stderr tail:"
  tail -20 "${CLI_ERR}"
  exit 1
}
echo "    response: ${RESULT_FROMSTATE}"
grep -q "\"BUCKET_NAME\":\"${BUCKET}\"" <<<"${RESULT_FROMSTATE}" || {
  echo "FAIL: --from-state — expected BUCKET_NAME=\"${BUCKET}\" (Ref resolved from state); got: ${RESULT_FROMSTATE}"
  exit 1
}
grep -q "\"BUCKET_ARN\":\"${BUCKET_ARN}\"" <<<"${RESULT_FROMSTATE}" || {
  echo "FAIL: --from-state — expected BUCKET_ARN=\"${BUCKET_ARN}\" (Fn::GetAtt Arn resolved from state); got: ${RESULT_FROMSTATE}"
  exit 1
}
grep -q '"STATIC_VALUE":"cdkd-static"' <<<"${RESULT_FROMSTATE}" || {
  echo "FAIL: --from-state — STATIC_VALUE pass-through broken; got: ${RESULT_FROMSTATE}"
  exit 1
}

UPPER_REGION="$(printf '%s' "${REGION}" | tr '[:lower:]' '[:upper:]')"
[ "${UPPER_REGION}" != "${REGION}" ] || { echo "FAIL: region-case arm is vacuous for '${REGION}'"; exit 1; }
echo "[verify] step 4b: AWS_REGION=${UPPER_REGION} --from-state (no --region)"
RESULT_ENV_UPPER=$(AWS_REGION="${UPPER_REGION}" AWS_DEFAULT_REGION="${UPPER_REGION}" \
  ${CLI} local invoke-agentcore "${TARGET}" --from-state \
  --state-bucket "${STATE_BUCKET}" --no-pull 2>"${CLI_ERR}" | grep '"env":' | tail -1) || {
  echo "FAIL: AWS_REGION=${UPPER_REGION} --from-state invoke exited non-zero or printed no \"env\" line; stderr tail:"
  tail -20 "${CLI_ERR}"
  exit 1
}
echo "    response: ${RESULT_ENV_UPPER}"
grep -q "\"BUCKET_NAME\":\"${BUCKET}\"" <<<"${RESULT_ENV_UPPER}" || {
  echo "FAIL: AWS_REGION=${UPPER_REGION} must still read the ${REGION} state record — expected BUCKET_NAME=\"${BUCKET}\"; got: ${RESULT_ENV_UPPER}"
  tail -20 "${CLI_ERR}"
  exit 1
}
grep -q "\"BUCKET_ARN\":\"${BUCKET_ARN}\"" <<<"${RESULT_ENV_UPPER}" || {
  echo "FAIL: AWS_REGION=${UPPER_REGION} — expected BUCKET_ARN=\"${BUCKET_ARN}\"; got: ${RESULT_ENV_UPPER}"
  exit 1
}

echo "[verify] step 5: cdkd destroy --force"
${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force

echo "[verify] All assertions passed — G2 closed: cdkd local invoke-agentcore --from-state substitutes intrinsic env vars"
