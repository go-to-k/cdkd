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

STACK="CdkdDockerImageAssetExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

ECR_REPO=""
IMAGE_TAG=""
DRIFT_JSON=""
DRIFT_ERR=""
RMC_OUT=""
# Lambda creates this log group on invoke, outside the stack, so destroy cannot remove it.
FN_LOG_GROUP=""

cleanup() {
  rc=$?
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  rm -f "${DRIFT_JSON}" "${DRIFT_ERR}" "${RMC_OUT}"
  destroy_rc=0
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" --yes >/dev/null 2>&1
    destroy_rc=$?
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    if [ "${destroy_rc}" -eq 0 ]; then
      aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    fi
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/" --recursive >/dev/null 2>&1 || true
  fi
  # The asset repo is shared: delete only the image this run pushed, by tag.
  if [ -n "${ECR_REPO}" ] && [ -n "${IMAGE_TAG}" ]; then
    aws ecr batch-delete-image --repository-name "${ECR_REPO}" \
      --image-ids "imageTag=${IMAGE_TAG}" --region "${REGION}" >/dev/null 2>&1 || true
  fi
  if [ -n "${FN_LOG_GROUP}" ]; then
    aws logs delete-log-group --log-group-name "${FN_LOG_GROUP}" --region "${REGION}" >/dev/null 2>&1 || true
  fi
  set -eu
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET env var is required" >&2
  exit 1
fi

if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: local binary not built at ${LOCAL_DIST} - run 'vp run build' from repo root first" >&2
  exit 1
fi

echo "==> Checking Docker is available"
if ! docker info >/dev/null 2>&1; then
  echo "[verify] SKIP: Docker daemon not available (docker info failed); the docker-image-asset integ requires a running Docker daemon to build + push the image."
  trap - EXIT INT TERM
  exit 0
fi
echo "    OK: Docker daemon is reachable"

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  pnpm install --ignore-workspace --prefer-offline
fi

echo "==> Pre-run cleanup"
node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
  --region "${REGION}" --yes >/dev/null 2>&1 || true

echo "==> Phase 1: deploy with the local binary (builds + pushes the Docker image asset)"
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
if [ -z "${STATE}" ]; then
  echo "FAIL: no state file at s3://${STATE_BUCKET}/${STATE_KEY} after deploy" >&2
  exit 1
fi

FN_NAME=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::Lambda::Function") | .value.physicalId] | first')
if [ -z "${FN_NAME}" ] || [ "${FN_NAME}" = "null" ]; then
  echo "FAIL: could not resolve Lambda function name from state" >&2
  echo "${STATE}" | jq .
  exit 1
fi
echo "    resolved Lambda function name: ${FN_NAME}"
FN_LOG_GROUP="/aws/lambda/${FN_NAME}"

FN_CFG=$(aws lambda get-function-configuration --function-name "${FN_NAME}" --region "${REGION}")
PKG_TYPE=$(echo "${FN_CFG}" | jq -r '.PackageType // empty')
if [ "${PKG_TYPE}" != "Image" ]; then
  echo "FAIL: Lambda PackageType is '${PKG_TYPE}', expected 'Image'" >&2
  echo "      raw get-function-configuration: ${FN_CFG}" >&2
  exit 1
fi
echo "    OK: Lambda PackageType == 'Image'"

IMAGE_URI=$(aws lambda get-function --function-name "${FN_NAME}" --region "${REGION}" \
  --query 'Code.ImageUri' --output text 2>/dev/null)
if [ -z "${IMAGE_URI}" ] || [ "${IMAGE_URI}" = "None" ]; then
  echo "FAIL: Lambda Code.ImageUri is empty (expected an ECR image URI)" >&2
  exit 1
fi
echo "    OK: Lambda Code.ImageUri == ${IMAGE_URI}"

ECR_REPO=$(echo "${IMAGE_URI}" | sed -E 's#^[^/]+/##; s#[@:].*$##')
if grep -q '@' <<<"${IMAGE_URI}"; then
  IMAGE_TAG=""
else
  IMAGE_TAG="${IMAGE_URI##*:}"
fi
if [ -z "${ECR_REPO}" ]; then
  echo "FAIL: could not parse ECR repo name from ImageUri '${IMAGE_URI}'" >&2
  exit 1
fi
if [ -z "${IMAGE_TAG}" ]; then
  echo "FAIL: could not parse an image TAG from ImageUri '${IMAGE_URI}' (expected the {repo}:{assetHash} form)" >&2
  exit 1
fi
echo "    parsed ECR repo: ${ECR_REPO}  tag: ${IMAGE_TAG}"

if ! aws ecr describe-repositories --repository-names "${ECR_REPO}" --region "${REGION}" >/dev/null 2>&1; then
  echo "FAIL: ECR repository '${ECR_REPO}' does not exist after deploy" >&2
  exit 1
fi
echo "    OK: ECR repository '${ECR_REPO}' exists"

if ! aws ecr describe-images --repository-name "${ECR_REPO}" \
    --image-ids "imageTag=${IMAGE_TAG}" --region "${REGION}" >/dev/null 2>&1; then
  echo "FAIL: the pushed image (tag ${IMAGE_TAG}) is not present in ECR repo '${ECR_REPO}' (cdkd should have built + pushed it)" >&2
  exit 1
fi
echo "    OK: the pushed image (tag ${IMAGE_TAG}) is present in ECR (cdkd built + pushed the Docker image asset)"

# cdkd does not wait for State=Active; invoking a Pending image function fails with
# ResourceConflictException.
echo "==> Phase 1a2: wait for the image function to become Active (issue 2403)"
aws lambda wait function-active-v2 --function-name "${FN_NAME}" --region "${REGION}"
echo "==> Phase 1b: invoke the Lambda (proves the pushed image actually runs)"
INVOKE_OUT=$(mktemp)
trap 'rm -f "${INVOKE_OUT}"' RETURN 2>/dev/null || true
aws lambda invoke --function-name "${FN_NAME}" --region "${REGION}" \
  --cli-binary-format raw-in-base64-out \
  --payload '{"ping":"pong"}' "${INVOKE_OUT}" >/dev/null
RESPONSE=$(cat "${INVOKE_OUT}")
rm -f "${INVOKE_OUT}"
echo "    response: ${RESPONSE}"
echo "${RESPONSE}" | jq -e '.message == "hello from cdkd docker image asset"' >/dev/null || {
  echo "FAIL: expected message 'hello from cdkd docker image asset' in invoke response, got: ${RESPONSE}" >&2
  exit 1
}
echo "${RESPONSE}" | jq -e '.deployedBy == "cdkd"' >/dev/null || {
  echo "FAIL: expected deployedBy 'cdkd' (env var) in invoke response, got: ${RESPONSE}" >&2
  exit 1
}
echo "${RESPONSE}" | jq -e '.echoed.ping == "pong"' >/dev/null || {
  echo "FAIL: expected echoed.ping 'pong' in invoke response, got: ${RESPONSE}" >&2
  exit 1
}
echo "    OK: Lambda invoke returned the expected payload (the pushed image runs)"

echo "==> Phase 1c: cdkd drift on the image function (clean, no ZIP-only read warnings)"
DRIFT_JSON=$(mktemp)
DRIFT_ERR=$(mktemp)
set +e
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --json >"${DRIFT_JSON}" 2>"${DRIFT_ERR}"
DRIFT_RC=$?
set -e
if [ "$(jq -r 'if type == "array" and length > 0 then "yes" else "no" end' "${DRIFT_JSON}" 2>/dev/null)" != "yes" ]; then
  echo "FAIL: cdkd drift --json produced no stack report (rc=${DRIFT_RC}):" >&2
  cat "${DRIFT_JSON}" "${DRIFT_ERR}" >&2
  exit 1
fi
FN_CLEAN=$(jq '[.[].clean[] | select(.type == "AWS::Lambda::Function")] | length' "${DRIFT_JSON}")
FN_DRIFTED=$(jq '[.[].drifted[] | select(.type == "AWS::Lambda::Function")] | length' "${DRIFT_JSON}")
if [ "${FN_CLEAN}" != "1" ] || [ "${FN_DRIFTED}" != "0" ] || [ "${DRIFT_RC}" != "0" ]; then
  echo "FAIL: expected the image function CLEAN (clean=${FN_CLEAN} drifted=${FN_DRIFTED} rc=${DRIFT_RC}):" >&2
  cat "${DRIFT_JSON}" "${DRIFT_ERR}" >&2
  exit 1
fi
if grep -qE 'GetRuntimeManagementConfig|GetFunctionCodeSigningConfig|omitted from the drift snapshot' "${DRIFT_ERR}"; then
  echo "FAIL (issue #1894): drift printed a readback warning -- a ZIP-only read on the image function if it names GetRuntimeManagementConfig / GetFunctionCodeSigningConfig, else another resource's:" >&2
  cat "${DRIFT_ERR}" >&2
  exit 1
fi
echo "    OK: image function reported CLEAN, no GetRuntimeManagementConfig / GetFunctionCodeSigningConfig warning"

echo "==> Phase 1d: redeploy adding RuntimeManagementConfig must be refused by cdkd"
for mode in Auto FunctionUpdate; do
  PUT_ERR=$(aws lambda put-runtime-management-config --function-name "${FN_NAME}" \
    --update-runtime-on "${mode}" --region "${REGION}" 2>&1 >/dev/null || true)
  if ! grep -q 'InvalidParameterValueException' <<<"${PUT_ERR}"; then
    echo "FAIL (issue #1894 premise): AWS did not reject PutRuntimeManagementConfig(${mode}) on the image function -- got: ${PUT_ERR:-success}" >&2
    exit 1
  fi
  echo "    premise: AWS rejects PutRuntimeManagementConfig(${mode}) on an image function: ${PUT_ERR}"
done
RMC_OUT=$(mktemp)
set +e
CDKD_TEST_IMAGE_RMC=1 node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes >"${RMC_OUT}" 2>&1
RMC_RC=$?
set -e
if [ "${RMC_RC}" = "0" ]; then
  echo "FAIL (issue #1894): the redeploy adding RuntimeManagementConfig to an image function succeeded:" >&2
  cat "${RMC_OUT}" >&2
  exit 1
fi
if ! grep -q 'is a container-image function (PackageType: Image)' "${RMC_OUT}"; then
  # AWS words its rejection "runtime management configuration", so match both spellings.
  if grep -qiE 'RuntimeManagementConfig|runtime management configuration' "${RMC_OUT}"; then
    echo "FAIL (issue #1894): the redeploy failed on RuntimeManagementConfig WITHOUT cdkd's refusal -- AWS's rejection reached the user, or the refusal was reworded:" >&2
  else
    echo "FAIL: the redeploy failed for a reason unrelated to RuntimeManagementConfig:" >&2
  fi
  tail -40 "${RMC_OUT}" >&2
  exit 1
fi
STATE_AFTER=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)
RECORDED_RMC=$(printf '%s' "${STATE_AFTER}" \
  | jq -r '[.resources[] | select(.resourceType == "AWS::Lambda::Function") | (.properties.RuntimeManagementConfig // "absent")] | first // "no-function"')
if [ "${RECORDED_RMC}" = "no-function" ]; then
  echo "FAIL: the state after the refused redeploy holds no AWS::Lambda::Function record" >&2
  exit 1
fi
if [ "${RECORDED_RMC}" != "absent" ]; then
  echo "FAIL (issue #1894): the refused redeploy recorded RuntimeManagementConfig in state: ${RECORDED_RMC}" >&2
  exit 1
fi
echo "    OK: cdkd refused the redeploy before any Lambda call; state unchanged"

echo "==> Phase 2: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

assert_gone "Lambda function ${FN_NAME} still exists after destroy" aws lambda get-function --function-name "${FN_NAME}" --region "${REGION}"
echo "    OK: Lambda function is gone"

if [ -n "${IMAGE_TAG}" ]; then
  if aws ecr describe-images --repository-name "${ECR_REPO}" \
      --image-ids "imageTag=${IMAGE_TAG}" --region "${REGION}" >/dev/null 2>&1; then
    echo "==> destroy left the pushed image behind; sweeping it (shared-repo asset images are not auto-pruned)"
    aws ecr batch-delete-image --repository-name "${ECR_REPO}" \
      --image-ids "imageTag=${IMAGE_TAG}" --region "${REGION}" >/dev/null 2>&1 || true
  fi
  assert_gone "pushed ECR image (tag ${IMAGE_TAG}) still present after destroy + sweep" aws ecr describe-images --repository-name "${ECR_REPO}" --image-ids "imageTag=${IMAGE_TAG}" --region "${REGION}"
  echo "    OK: pushed ECR image (tag ${IMAGE_TAG}) is gone (0 ECR orphans)"
  IMAGE_TAG=""
fi

assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state file is gone"

if ! gone_probe aws logs describe-log-streams --log-group-name "${FN_LOG_GROUP}" --region "${REGION}" --max-items 1; then
  aws logs delete-log-group --log-group-name "${FN_LOG_GROUP}" --region "${REGION}"
fi
assert_gone "log group ${FN_LOG_GROUP} still exists after destroy + sweep" aws logs describe-log-streams --log-group-name "${FN_LOG_GROUP}" --region "${REGION}" --max-items 1
echo "    OK: log group ${FN_LOG_GROUP} is gone"
FN_LOG_GROUP=""

echo ""
echo "==> docker-image-asset test passed (deploy-time Docker build + ECR push verified end-to-end + image runs + clean destroy)"
echo "[verify] PASS"
