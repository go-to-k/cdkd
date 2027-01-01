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

REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"
STACK="CdkdMacroExpansionExample"
PARAM_NAME="/cdkd-integ/macro-expansion/${REGION}/named"
JOINED_NAME="/cdkd-integ/macro-expansion/${REGION}/joined"

REPO_ROOT="$(git rev-parse --show-toplevel)"
TEST_DIR="${REPO_ROOT}/tests/integration/macro-expansion"
CLI="node ${REPO_ROOT}/dist/cli.js"

ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
STATE_BUCKET="${STATE_BUCKET:-cdkd-state-${ACCOUNT_ID}}"
echo "[verify] region=${REGION} stack=${STACK} state-bucket=${STATE_BUCKET}"

DEPLOY_LOG="$(mktemp -t cdkd-macro-deploy.XXXXXX.log)"
INVOKE_OUT="$(mktemp -t cdkd-macro-invoke.XXXXXX.json)"
INVOKE_META="$(mktemp -t cdkd-macro-invoke-meta.XXXXXX.json)"

echo "[verify] step 1: install + build cdkd"
(cd "${REPO_ROOT}" && pnpm install)
(cd "${REPO_ROOT}" && vp run build)

cd "${TEST_DIR}"
if [ ! -d node_modules ]; then
  pnpm install --ignore-workspace
fi

cleanup() {
  rc=$?
  set +eu
  if [ "${rc}" -ne 0 ]; then
    echo "[verify] FAIL (exit ${rc}) — attempting destroy to clean up"
    ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force || true
    # A leftover named parameter would fail the next run's first deploy with
    # ParameterAlreadyExists.
    aws ssm delete-parameter --name "${PARAM_NAME}" --region "${REGION}" || true
    aws ssm delete-parameter --name "${JOINED_NAME}" --region "${REGION}" || true
    for orphan in $(aws cloudformation list-stacks --region "${REGION}" \
        --stack-status-filter REVIEW_IN_PROGRESS \
        --query "StackSummaries[?starts_with(StackName,'cdkd-macro-expand-')].StackName" \
        --output text 2>/dev/null || true); do
      [ -n "${orphan}" ] && aws cloudformation delete-stack --stack-name "${orphan}" --region "${REGION}" || true
    done
  fi
  # The invoke makes Lambda create this group; no stack owns it.
  if [ -n "${FN_NAME:-}" ]; then
    aws logs delete-log-group --log-group-name "/aws/lambda/${FN_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  fi
  rm -f "${DEPLOY_LOG}" "${INVOKE_OUT}" "${INVOKE_META}" 2>/dev/null || true
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

echo "[verify] step 2: cdkd deploy ${STACK} (expect macro expansion log line)"
${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --verbose 2>&1 | tee "${DEPLOY_LOG}"
if ! grep -F "[macros] Expanding CloudFormation macros" "${DEPLOY_LOG}" > /dev/null; then
  echo "[verify] FAIL: expected '[macros] Expanding CloudFormation macros' line in deploy log"
  exit 1
fi
echo "[verify]   ✓ macro-expansion log line observed"

echo "[verify] step 3: read deployed Lambda function name from cdkd state"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)"
FN_NAME="$(echo "${STATE_JSON}" | jq -r '.resources | to_entries[] | select(.key == "HelloFunction") | .value.physicalId')"
if [ -z "${FN_NAME}" ] || [ "${FN_NAME}" = "null" ]; then
  echo "[verify] FAIL: no HelloFunction entry in cdkd state. Available types:"
  echo "${STATE_JSON}" | jq -r '.resources | to_entries[] | .value.resourceType' | sort -u
  exit 1
fi
echo "[verify]   ✓ deployed function name: ${FN_NAME}"

echo "[verify] step 4: assert function exists on AWS"
aws lambda get-function --function-name "${FN_NAME}" --region "${REGION}" --query 'Configuration.[FunctionName,Runtime,Handler]' --output table

echo "[verify] step 5: invoke function and assert statusCode=200"
aws lambda invoke --function-name "${FN_NAME}" --region "${REGION}" --payload '{}' --cli-binary-format raw-in-base64-out "${INVOKE_OUT}" > "${INVOKE_META}"
cat "${INVOKE_OUT}"
INVOKE_STATUS="$(jq -r '.statusCode' "${INVOKE_OUT}")"
if [ "${INVOKE_STATUS}" != "200" ]; then
  echo "[verify] FAIL: expected statusCode=200, got ${INVOKE_STATUS}"
  exit 1
fi
echo "[verify]   ✓ Lambda returned statusCode=200"

echo "[verify] step 5a: values joined with an empty delimiter are the ones CloudFormation writes"
QUEUE_URL="$(jq -r '.resources[] | select(.resourceType == "AWS::SQS::Queue") | .physicalId' <<<"${STATE_JSON}")"
QUEUE_NAME="${QUEUE_URL##*/}"
PARTITION="$(aws sts get-caller-identity --query Arn --output text | cut -d: -f2)"
JOINED_VALUE="$(aws ssm get-parameter --name "${JOINED_NAME}" --region "${REGION}" --query Parameter.Value --output text)"
if [ -z "${QUEUE_NAME}" ] || [ "${JOINED_VALUE}" != "name=${QUEUE_NAME};partition=${PARTITION}" ]; then
  echo "[verify] FAIL: ${JOINED_NAME} expected 'name=${QUEUE_NAME};partition=${PARTITION}', got '${JOINED_VALUE}'"
  exit 1
fi
JOINED_OUTPUT="$(jq -r '.outputs.JoinedOutput' <<<"${STATE_JSON}")"
if [ "${JOINED_OUTPUT}" != "queue/${QUEUE_NAME}" ]; then
  echo "[verify] FAIL: output JoinedOutput expected 'queue/${QUEUE_NAME}', got '${JOINED_OUTPUT}'"
  exit 1
fi
echo "[verify]   ✓ parameter and output hold the joined text"

JOINED_FN="$(jq -r '.resources[] | select(.resourceType == "AWS::Lambda::Function") | .physicalId' <<<"${STATE_JSON}" | grep -vxF "${FN_NAME}")"
JOINED_ROLE="$(aws lambda get-function-configuration --function-name "${JOINED_FN}" --region "${REGION}" --query Role --output text)"
JOINED_ROLE="${JOINED_ROLE##*/}"
JOINED_POLICY="$(aws iam list-attached-role-policies --role-name "${JOINED_ROLE}" --query 'AttachedPolicies[].PolicyArn' --output text)"
if [ "${JOINED_POLICY}" != "arn:${PARTITION}:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole" ]; then
  echo "[verify] FAIL: role ${JOINED_ROLE} has the managed policies '${JOINED_POLICY}'"
  exit 1
fi
echo "[verify]   ✓ L2 function's role holds its managed policy"

echo "[verify] step 5b: cdkd diff expands the selected macro stack (issue #1150 regression)"
DIFF_LOG="$(mktemp -t cdkd-macro-diff.XXXXXX.log)"
${CLI} diff "${STACK}" --state-bucket "${STATE_BUCKET}" --verbose 2>&1 | tee "${DIFF_LOG}"
if ! grep -F "[macros] Expanding CloudFormation macros" "${DIFF_LOG}" > /dev/null; then
  echo "[verify] FAIL: expected the macro-expansion log line in cdkd diff output (post-selection expansion in diff.ts)"
  rm -f "${DIFF_LOG}"
  exit 1
fi
# Report only: this path runs only while AWS EarlyValidation rejects the changeset.
if grep -F "reading the Processed template from the failed changeset" "${DIFF_LOG}" > /dev/null; then
  echo "[verify]   ✓ EarlyValidation rejected the changeset and cdkd read its Processed template (#6077 path)"
else
  echo "[verify]   NOTE: the EarlyValidation hook did not reject this run's changeset -- the #6077 path was not exercised"
fi
rm -f "${DIFF_LOG}"
echo "[verify]   ✓ diff ran macro expansion for the selected stack (named parameter already existed)"

echo "[verify] step 5c: UPDATE redeploy of the macro stack while its named parameter exists (issue #6077)"
PARAM_VALUE="$(aws ssm get-parameter --name "${PARAM_NAME}" --region "${REGION}" --query Parameter.Value --output text)"
if [ "${PARAM_VALUE}" != "initial" ]; then
  echo "[verify] FAIL: baseline ${PARAM_NAME} expected 'initial', got '${PARAM_VALUE}'"
  exit 1
fi
CDKD_TEST_UPDATE=true ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}"
PARAM_VALUE="$(aws ssm get-parameter --name "${PARAM_NAME}" --region "${REGION}" --query Parameter.Value --output text)"
if [ "${PARAM_VALUE}" != "updated" ]; then
  echo "[verify] FAIL: ${PARAM_NAME} expected 'updated' after the UPDATE redeploy, got '${PARAM_VALUE}'"
  exit 1
fi
echo "[verify]   ✓ redeploy expanded the macro and updated ${PARAM_NAME}"

echo "[verify] step 6: cdkd destroy (must NOT expand macros - state-driven)"
DESTROY_LOG="$(mktemp -t cdkd-macro-destroy.XXXXXX.log)"
${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force 2>&1 | tee "${DESTROY_LOG}"
if grep -F "[macros] Expanding CloudFormation macros" "${DESTROY_LOG}" > /dev/null; then
  echo "[verify] FAIL: cdkd destroy ran macro expansion; destroy must defer it (issue #1150/#1151)"
  rm -f "${DESTROY_LOG}"
  exit 1
fi
rm -f "${DESTROY_LOG}"
echo "[verify]   ✓ destroy skipped macro expansion"

echo "[verify] step 7: assert function is gone on AWS"
assert_gone "function ${FN_NAME} still exists post-destroy" aws lambda get-function --function-name "${FN_NAME}" --region "${REGION}"
assert_gone "function ${JOINED_FN} still exists post-destroy" aws lambda get-function --function-name "${JOINED_FN}" --region "${REGION}"
assert_gone "role ${JOINED_ROLE} still exists post-destroy" aws iam get-role --role-name "${JOINED_ROLE}"
echo "[verify]   ✓ functions and role deleted"

assert_gone "parameter ${PARAM_NAME} still exists post-destroy" aws ssm get-parameter --name "${PARAM_NAME}" --region "${REGION}"
assert_gone "parameter ${JOINED_NAME} still exists post-destroy" aws ssm get-parameter --name "${JOINED_NAME}" --region "${REGION}"
echo "[verify]   ✓ parameters deleted"
# SQS can answer for a deleted queue for up to 60s.
for _ in $(seq 1 10); do
  if gone_probe aws sqs get-queue-url --queue-name "${QUEUE_NAME}" --region "${REGION}"; then
    break
  fi
  sleep 10
done
assert_gone "queue ${QUEUE_NAME} still exists post-destroy" aws sqs get-queue-url --queue-name "${QUEUE_NAME}" --region "${REGION}"
echo "[verify]   ✓ queue deleted"

echo "[verify] step 7b: assert cdkd state is empty for ${STACK}"
assert_gone "cdkd state still present at s3://${STATE_BUCKET}/${STATE_KEY}" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "[verify]   ✓ cdkd state cleared"

echo "[verify] PASS"
