#!/usr/bin/env bash

set -euo pipefail

REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"
PRODUCER_STACK="CdkdLocalInvokeMultiStackProducer"
CONSUMER_STACK="CdkdLocalInvokeMultiStackConsumer"
EXPORT_NAME="cdkd-multi-stack-shared-value"
IMAGE="public.ecr.aws/lambda/nodejs:20"

REPO_ROOT="$(git rev-parse --show-toplevel)"
TEST_DIR="${REPO_ROOT}/tests/integration/local-invoke-from-cfn-stack-multi-stack"
CLI="node ${REPO_ROOT}/dist/cli.js"
# Without the fixture's own node_modules (the root pnpm install skips them), `cdk` falls through
# to a stale global CLI.
[ -x "${TEST_DIR}/node_modules/.bin/cdk" ] || (cd "${TEST_DIR}" && npm install)
export PATH="${TEST_DIR}/node_modules/.bin:${PATH}"

echo "[verify] region=${REGION} producer=${PRODUCER_STACK} consumer=${CONSUMER_STACK} export=${EXPORT_NAME}"

echo "[verify] step 1a: install + build cdkd"
(cd "${REPO_ROOT}" && pnpm install)
(cd "${REPO_ROOT}" && vp run build)

cd "${TEST_DIR}"

echo "[verify] step 1b: verifying Docker is available"
docker version --format '{{.Server.Version}}' >/dev/null

echo "[verify] step 1c: pulling ${IMAGE} (one-time, ~600MB if not cached)"
docker pull "${IMAGE}"

# Destroy only stacks this run created: a pre-existing same-named stack is the user's.
WE_CREATED_STACKS=0
cleanup() {
  rc=$?
  if [ "${rc}" -ne 0 ] && [ "${WE_CREATED_STACKS}" -eq 1 ]; then
    echo "[verify] FAIL (exit ${rc}) — attempting cdk destroy to clean up"
    # Consumer first: CloudFormation refuses to delete an export still in use.
    (cd "${TEST_DIR}" && cdk destroy "${CONSUMER_STACK}" "${PRODUCER_STACK}" --force \
      --region "${REGION}" \
      --no-version-reporting --no-asset-metadata --no-path-metadata) || true
  fi
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

echo "[verify] step 2: pre-flight orphan scan for BOTH stacks"
for stack in "${PRODUCER_STACK}" "${CONSUMER_STACK}"; do
  if aws cloudformation describe-stacks --stack-name "${stack}" --region "${REGION}" >/dev/null 2>&1; then
    echo "[verify] FAIL: ${stack} already exists in CloudFormation — clean up first via:"
    echo "          aws cloudformation delete-stack --stack-name ${stack} --region ${REGION}"
    exit 1
  fi
done

echo "[verify] step 3: cdk deploy producer + consumer (upstream CDK CLI, NOT cdkd)"
# Set before `cdk deploy` so a partial failure is still cleaned up; pre-flight proved the names
# free.
WE_CREATED_STACKS=1
cdk deploy "${PRODUCER_STACK}" "${CONSUMER_STACK}" \
  --require-approval never \
  --no-version-reporting \
  --no-asset-metadata \
  --no-path-metadata \
  --region "${REGION}"
echo "[verify] step 3 ok: cdk deploy completed"

echo "[verify] step 4: read the producer's exported value via list-exports"
DEPLOYED_VALUE=$(aws cloudformation list-exports \
  --region "${REGION}" \
  --query "Exports[?Name==\`${EXPORT_NAME}\`].Value | [0]" \
  --output text)
echo "[verify]   exported value: ${DEPLOYED_VALUE}"
if [ -z "${DEPLOYED_VALUE}" ] || [ "${DEPLOYED_VALUE}" = "None" ]; then
  echo "[verify] FAIL: could not read exported value '${EXPORT_NAME}' from CloudFormation"
  exit 1
fi

# On a cold start RIE can accept TCP before HTTP is ready (`fetch failed`), so retry.
invoke_with_retry() {
  local args=("$@")
  local attempts=3
  local i=1
  local err
  err="$(mktemp)"
  while [ $i -le $attempts ]; do
    if out=$(${CLI} local invoke "${args[@]}" 2>"${err}" | tail -1) && \
       grep -q '"sharedValue":' <<<"${out}"; then
      rm -f "${err}"
      printf '%s' "${out}"
      return 0
    fi
    if [ $i -lt $attempts ]; then
      echo "[verify]   invoke attempt ${i} failed (last stdout line: ${out}); stderr tail:" >&2
      tail -5 "${err}" >&2
      echo "[verify]   retrying..." >&2
      sleep 2
    fi
    i=$((i+1))
  done
  echo "[verify]   all ${attempts} invoke attempts failed (last stdout line: ${out}); last attempt's stderr below:" >&2
  tail -20 "${err}" >&2
  rm -f "${err}"
  return 1
}

echo "[verify] step 5: cdkd local invoke (no --from-cfn-stack) — expect SHARED_VALUE=unset"
RESULT_BASELINE=$(invoke_with_retry "${CONSUMER_STACK}/EchoSharedHandler" --no-pull)
echo "[verify]   response: ${RESULT_BASELINE}"
grep -q '"sharedValue":"unset"' <<<"${RESULT_BASELINE}" || {
  echo "[verify] FAIL: expected SHARED_VALUE to be dropped (default warn-and-drop), got: ${RESULT_BASELINE}"
  exit 1
}
grep -q '"staticValue":"always-the-same"' <<<"${RESULT_BASELINE}" || {
  echo "[verify] FAIL: expected STATIC_VALUE=always-the-same in baseline response, got: ${RESULT_BASELINE}"
  exit 1
}

echo "[verify] step 6: cdkd local invoke --from-cfn-stack — expect SHARED_VALUE=${DEPLOYED_VALUE}"
RESULT_FROM_CFN=$(invoke_with_retry "${CONSUMER_STACK}/EchoSharedHandler" --from-cfn-stack --no-pull)
echo "[verify]   response: ${RESULT_FROM_CFN}"
grep -q "\"sharedValue\":\"${DEPLOYED_VALUE}\"" <<<"${RESULT_FROM_CFN}" || {
  echo "[verify] FAIL: expected SHARED_VALUE=${DEPLOYED_VALUE}, got: ${RESULT_FROM_CFN}"
  exit 1
}
grep -q '"staticValue":"always-the-same"' <<<"${RESULT_FROM_CFN}" || {
  echo "[verify] FAIL: STATIC_VALUE regressed under --from-cfn-stack, got: ${RESULT_FROM_CFN}"
  exit 1
}

echo "[verify] step 7: cdk destroy --force (consumer FIRST, then producer)"
cdk destroy "${CONSUMER_STACK}" "${PRODUCER_STACK}" --force --region "${REGION}" \
  --no-version-reporting --no-asset-metadata --no-path-metadata

echo ""
echo "[verify] All checks passed: --from-cfn-stack substituted Fn::ImportValue with the producer's exported value."
