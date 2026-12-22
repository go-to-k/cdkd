#!/usr/bin/env bash

set -euo pipefail

# The `aws`-first guard matters: a forgotten assert_gone description would hit "command not found"
# and read as gone.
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

STACK="CdkdMultiAssetExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

ECR_REPO=""
IMAGE_TAG=""

cleanup() {
  # Pass the script's status as $1: a trap command run before cleanup clobbers $?.
  local rc="${1:-$?}"
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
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
  # Delete only OUR tag: the CDK asset repo is shared with other deployments.
  if [ -n "${ECR_REPO}" ] && [ -n "${IMAGE_TAG}" ]; then
    aws ecr batch-delete-image --repository-name "${ECR_REPO}" \
      --image-ids "imageTag=${IMAGE_TAG}" --region "${REGION}" >/dev/null 2>&1 || true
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
  echo "[verify] SKIP: Docker daemon not available (docker info failed); the multi-asset integ requires a running Docker daemon to build + push the Docker image asset."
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

echo "==> Phase 1: deploy with the local binary (publishes 1 Docker/ECR + 4 S3 assets)"
if ! node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" \
    --yes; then
  echo "FAIL: deploy failed. The asset-publishing layer (1 Docker image + 3 zip Lambda assets + 1 generic asset) could not publish all assets and/or wire the resources. Inspect the deploy log above for the failing asset/resource + error." >&2
  exit 1
fi

STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
if [ -z "${STATE}" ]; then
  echo "FAIL: no state file at s3://${STATE_BUCKET}/${STATE_KEY} after deploy" >&2
  exit 1
fi

resolve_fn() {
  local prefix="$1"
  echo "${STATE}" | jq -r --arg p "${prefix}" \
    '[.resources | to_entries[] | select(.value.resourceType == "AWS::Lambda::Function") | select(.key | startswith($p)) | .value.physicalId] | first'
}

DOCKER_FN=$(resolve_fn "DockerHandler")
ALPHA_FN=$(resolve_fn "AlphaHandler")
BETA_FN=$(resolve_fn "BetaHandler")
GAMMA_FN=$(resolve_fn "GammaHandler")

for pair in "DockerHandler:${DOCKER_FN}" "AlphaHandler:${ALPHA_FN}" "BetaHandler:${BETA_FN}" "GammaHandler:${GAMMA_FN}"; do
  name="${pair#*:}"
  label="${pair%%:*}"
  if [ -z "${name}" ] || [ "${name}" = "null" ]; then
    echo "FAIL: could not resolve ${label} Lambda function name from state" >&2
    echo "${STATE}" | jq .
    exit 1
  fi
done
echo "    resolved: docker=${DOCKER_FN} alpha=${ALPHA_FN} beta=${BETA_FN} gamma=${GAMMA_FN}"

echo "==> Phase 1a: assert the Docker Lambda is PackageType=Image with OUR pushed image in ECR"
PKG_TYPE=$(aws lambda get-function-configuration --function-name "${DOCKER_FN}" --region "${REGION}" \
  --query 'PackageType' --output text 2>/dev/null)
if [ "${PKG_TYPE}" != "Image" ]; then
  echo "FAIL: Docker Lambda PackageType is '${PKG_TYPE}', expected 'Image'" >&2
  exit 1
fi
echo "    OK: Docker Lambda PackageType == 'Image'"

IMAGE_URI=$(aws lambda get-function --function-name "${DOCKER_FN}" --region "${REGION}" \
  --query 'Code.ImageUri' --output text 2>/dev/null)
if [ -z "${IMAGE_URI}" ] || [ "${IMAGE_URI}" = "None" ]; then
  echo "FAIL: Docker Lambda Code.ImageUri is empty (expected an ECR image URI)" >&2
  exit 1
fi
echo "    OK: Docker Lambda Code.ImageUri == ${IMAGE_URI}"

ECR_REPO=$(echo "${IMAGE_URI}" | sed -E 's#^[^/]+/##; s#[@:].*$##')
if grep -q '@' <<<"${IMAGE_URI}"; then
  IMAGE_TAG=""
else
  IMAGE_TAG="${IMAGE_URI##*:}"
fi
if [ -z "${ECR_REPO}" ] || [ -z "${IMAGE_TAG}" ]; then
  echo "FAIL: could not parse ECR repo/tag from ImageUri '${IMAGE_URI}' (expected the {repo}:{assetHash} form)" >&2
  exit 1
fi
echo "    parsed ECR repo: ${ECR_REPO}  tag: ${IMAGE_TAG}"

if ! aws ecr describe-images --repository-name "${ECR_REPO}" \
    --image-ids "imageTag=${IMAGE_TAG}" --region "${REGION}" >/dev/null 2>&1; then
  echo "FAIL: the pushed image (tag ${IMAGE_TAG}) is not present in ECR repo '${ECR_REPO}' (DockerAssetPublisher should have built + pushed it)" >&2
  exit 1
fi
echo "    OK: OUR pushed image (tag ${IMAGE_TAG}) is present in ECR (Docker asset built + pushed)"

echo "==> Phase 1b: assert each zip Lambda's code came from an uploaded ZIP (not inline)"
assert_codesize() {
  local label="$1" name="$2"
  local size
  # `|| return 1` because errexit is cleared inside $( ).
  size=$(aws lambda get-function-configuration --function-name "${name}" --region "${REGION}" \
    --query 'CodeSize' --output text) || return 1
  if [ -z "${size}" ] || [ "${size}" = "None" ]; then
    echo "FAIL: could not read CodeSize for ${label} (${name})" >&2
    exit 1
  fi
  if [ "${size}" -le 500 ]; then
    echo "FAIL: ${label} CodeSize is ${size} bytes (<=500) - expected an uploaded multi-file asset ZIP, not inline code" >&2
    exit 1
  fi
  echo "    OK: ${label} CodeSize == ${size} bytes (uploaded asset ZIP, not inline)"
}
assert_codesize "alpha" "${ALPHA_FN}"
assert_codesize "beta" "${BETA_FN}"
assert_codesize "gamma" "${GAMMA_FN}"

echo "==> Phase 1c: invoke each Lambda + assert its DISTINCT marker (proves correct asset->Lambda wiring)"
INVOKE_OUT="$(mktemp)"
trap 'rc=$?; rm -f "${INVOKE_OUT}"; cleanup $rc' EXIT
trap 'rm -f "${INVOKE_OUT}"; (exit 130); cleanup; exit 130' INT
trap 'rm -f "${INVOKE_OUT}"; (exit 143); cleanup; exit 143' TERM

invoke_marker() {
  aws lambda invoke --function-name "$1" --region "${REGION}" \
    --cli-binary-format raw-in-base64-out \
    --payload '{"ping":"multi-asset"}' "${INVOKE_OUT}" >/dev/null 2>&1 || return 1
  jq -r '.marker // empty' "${INVOKE_OUT}"
}

assert_marker() {
  local label="$1" name="$2" expected="$3"
  local got
  got=$(invoke_marker "${name}") || {
    echo "FAIL: invoking the ${label} Lambda (${name}) failed" >&2
    cat "${INVOKE_OUT}" >&2 || true
    exit 1
  }
  if [ "${got}" != "${expected}" ]; then
    echo "FAIL: ${label} Lambda returned marker '${got}', expected '${expected}'. A wrong marker means the WRONG asset was wired to this Lambda (cross-wiring), or the asset did not upload correctly." >&2
    cat "${INVOKE_OUT}" >&2 || true
    exit 1
  fi
  echo "    OK: ${label} Lambda returned its distinct marker '${expected}' (correct asset wired)"
}

assert_marker "docker" "${DOCKER_FN}" "cdkd-multi-asset-marker-docker"
assert_marker "alpha" "${ALPHA_FN}" "cdkd-multi-asset-marker-alpha"
assert_marker "beta" "${BETA_FN}" "cdkd-multi-asset-marker-beta"
assert_marker "gamma" "${GAMMA_FN}" "cdkd-multi-asset-marker-gamma"

echo "==> Phase 1d: assert the generic s3_assets.Asset read-back (4th S3 upload + intrinsic wiring)"
aws lambda invoke --function-name "${ALPHA_FN}" --region "${REGION}" \
  --cli-binary-format raw-in-base64-out \
  --payload '{"ping":"multi-asset"}' "${INVOKE_OUT}" >/dev/null
ALPHA_BODY=$(cat "${INVOKE_OUT}")
CONFIG_ERROR=$(echo "${ALPHA_BODY}" | jq -r '.configError // empty')
if [ -n "${CONFIG_ERROR}" ] && [ "${CONFIG_ERROR}" != "null" ]; then
  echo "FAIL: alpha Lambda could not read the generic s3_assets.Asset: ${CONFIG_ERROR}" >&2
  exit 1
fi
CONFIG_BYTES=$(echo "${ALPHA_BODY}" | jq -r '.configBytes // 0')
if [ -z "${CONFIG_BYTES}" ] || [ "${CONFIG_BYTES}" -le 0 ]; then
  echo "FAIL: generic asset download returned configBytes=${CONFIG_BYTES} (expected > 0) - the 4th S3 upload may not have reached AWS or the CONFIG_BUCKET/CONFIG_KEY intrinsic did not resolve" >&2
  echo "${ALPHA_BODY}" | jq . >&2
  exit 1
fi
echo "    OK: generic s3_assets.Asset downloaded at runtime (configBytes=${CONFIG_BYTES}) - 4th upload reached AWS + bucket/key env wired"

rm -f "${INVOKE_OUT}"
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

echo "==> Phase 2: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

for pair in "docker:${DOCKER_FN}" "alpha:${ALPHA_FN}" "beta:${BETA_FN}" "gamma:${GAMMA_FN}"; do
  label="${pair%%:*}"
  name="${pair#*:}"
  assert_gone "${label} Lambda function ${name} still exists after destroy" aws lambda get-function --function-name "${name}" --region "${REGION}"
  echo "    OK: ${label} Lambda function is gone"
done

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

echo "    NOTE: bootstrap-bucket asset objects + shared container-assets ECR repo persist by design (cdkd does not delete CDK bootstrap infra)"

echo ""
echo "==> multi-asset test passed (1 Docker/ECR image + 3 distinct S3 zip assets + 1 generic S3 asset published in one deploy; each Lambda wired to its correct asset by distinct marker; clean destroy)"
echo "[verify] PASS"
