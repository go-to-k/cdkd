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

STACK="CdkdStageAssets-Stack"
STACK_PATH="CdkdStageAssets/Stack"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

ECR_REPO=""
IMAGE_TAG=""

. ../cr-log-groups.sh

cleanup() {
  rc=$?
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -n "${STAGE_DIR:-}" ] && [ -f "${STAGE_DIR}/manifest.json.hidden" ]; then
    mv "${STAGE_DIR}/manifest.json.hidden" "${STAGE_DIR}/manifest.json"
  fi
  if [ -f cdk.out/manifest.json.orig ]; then
    mv cdk.out/manifest.json.orig cdk.out/manifest.json
  fi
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
  if [ -n "${ECR_REPO}" ] && [ -n "${IMAGE_TAG}" ]; then
    aws ecr batch-delete-image --repository-name "${ECR_REPO}" \
      --image-ids "imageTag=${IMAGE_TAG}" --region "${REGION}" >/dev/null 2>&1 || true
  fi
  sweep_stack_lambda_log_groups "${STACK}" "${REGION}"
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
  echo "[verify] SKIP: Docker daemon not available (docker info failed); the stage-assets integ requires a running Docker daemon to build + push the image."
  trap - EXIT INT TERM
  exit 0
fi
echo "    OK: Docker daemon is reachable"

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  pnpm install --ignore-workspace --prefer-offline
fi

echo "==> Pre-run cleanup"
# A run killed in Phase 2g leaves this, and cleanup would move it over the fresh manifest.
rm -f cdk.out/manifest.json.orig
node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
  --region "${REGION}" --yes >/dev/null 2>&1 || true

echo "==> Phase 0: synth and assert the Stage manifest points one level UP"
node "${LOCAL_DIST}" synth "${STACK_PATH}" --region "${REGION}" >/dev/null

# The asset manifest is named after the stack's artifact ID, not its stackName.
STAGE_DIR="cdk.out/assembly-CdkdStageAssets"
if [ ! -f "${STAGE_DIR}/manifest.json" ]; then
  echo "FAIL: no Stage assembly at ${STAGE_DIR} - the fixture is not producing a Stage" >&2
  find cdk.out -name 'manifest.json' >&2
  exit 1
fi
STAGE_ARTIFACTS=$(jq -r '[.artifacts | to_entries[] | select(.value.type == "aws:cloudformation:stack") | .key] | join(" ")' "${STAGE_DIR}/manifest.json")
if [ "$(printf '%s\n' "${STAGE_ARTIFACTS}" | wc -w | tr -d ' ')" != "1" ]; then
  echo "FAIL: expected exactly one stack artifact in ${STAGE_DIR}, got: '${STAGE_ARTIFACTS}'" >&2
  exit 1
fi
STAGE_MANIFEST="${STAGE_DIR}/${STAGE_ARTIFACTS}.assets.json"
if [ ! -f "${STAGE_MANIFEST}" ]; then
  echo "FAIL: no Stage asset manifest at ${STAGE_MANIFEST} - the Stage stack declares no assets" >&2
  find cdk.out -name '*.assets.json' >&2
  exit 1
fi
echo "    Stage asset manifest: ${STAGE_MANIFEST}"

UP_FILE=$(jq -r '[.files[]?.source.path | select(startswith("../"))] | length' "${STAGE_MANIFEST}")
UP_DOCKER=$(jq -r '[.dockerImages[]?.source.directory | select(startswith("../"))] | length' "${STAGE_MANIFEST}")
if [ "${UP_FILE}" -lt 1 ]; then
  echo "FAIL: Stage manifest has no file asset with a '../' source.path - this integ would be vacuous" >&2
  jq '.files' "${STAGE_MANIFEST}" >&2
  exit 1
fi
if [ "${UP_DOCKER}" -lt 1 ]; then
  echo "FAIL: Stage manifest has no docker asset with a '../' source.directory - this integ would be vacuous" >&2
  jq '.dockerImages' "${STAGE_MANIFEST}" >&2
  exit 1
fi
echo "    OK: ${UP_FILE} file asset(s) and ${UP_DOCKER} docker asset(s) point one level up"

echo "==> Phase 1: deploy the Stage stack (publishes 1 S3 zip + 1 ECR image)"
node "${LOCAL_DIST}" deploy "${STACK_PATH}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
if [ -z "${STATE}" ]; then
  echo "FAIL: no state file at s3://${STATE_BUCKET}/${STATE_KEY} after deploy" >&2
  exit 1
fi

ZIP_FN=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::Lambda::Function") | select((.value.properties.PackageType // "Zip") == "Zip") | .value.physicalId] | first')
IMAGE_FN=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::Lambda::Function") | select(.value.properties.PackageType == "Image") | .value.physicalId] | first')
for pair in "ZIP_FN:${ZIP_FN}" "IMAGE_FN:${IMAGE_FN}"; do
  name="${pair%%:*}"
  val="${pair#*:}"
  if [ -z "${val}" ] || [ "${val}" = "null" ]; then
    echo "FAIL: could not resolve ${name} from state" >&2
    echo "${STATE}" | jq '.resources' >&2
    exit 1
  fi
done
echo "    zip Lambda:   ${ZIP_FN}"
echo "    image Lambda: ${IMAGE_FN}"

IMAGE_URI=$(aws lambda get-function --function-name "${IMAGE_FN}" --region "${REGION}" \
  --query 'Code.ImageUri' --output text)
ECR_REPO=$(printf '%s' "${IMAGE_URI}" | sed -E 's#^[^/]+/##; s#:.*$##')
IMAGE_TAG=$(printf '%s' "${IMAGE_URI}" | sed -E 's#^.*:##')
echo "    pushed image: repo=${ECR_REPO} tag=${IMAGE_TAG}"

echo "==> Phase 2: invoke both Lambdas"
# Wait for Active: invoking a Pending function (slow for images) fails ResourceConflictException.
await_active() { # usage: await_active <fn-name>
  local state
  for _ in $(seq 1 60); do
    state=$(aws lambda get-function --function-name "$1" --region "${REGION}" \
      --query 'Configuration.State' --output text) || return 1
    case "${state}" in
      Active) return 0 ;;
      Failed) echo "FAIL: Lambda $1 settled in state Failed, so the invoke below would not test the asset wiring" >&2; return 1 ;;
      *) sleep 5 ;;
    esac
  done
  echo "FAIL: Lambda $1 was still '${state}' after 300s -- not an asset-wiring failure" >&2
  return 1
}
await_active "${ZIP_FN}"
await_active "${IMAGE_FN}"
echo "    OK: both Lambdas reached Active"

invoke_marker() { # usage: invoke_marker <fn-name>
  local out
  out=$(mktemp)
  aws lambda invoke --function-name "$1" --region "${REGION}" \
    --cli-binary-format raw-in-base64-out --payload '{}' "${out}" >/dev/null
  jq -r '.marker // empty' "${out}"
  rm -f "${out}"
}

ZIP_MARKER=$(invoke_marker "${ZIP_FN}")
if [ "${ZIP_MARKER}" != "stage-file-asset" ]; then
  echo "FAIL: zip Lambda returned marker '${ZIP_MARKER}', expected 'stage-file-asset'" >&2
  exit 1
fi
IMAGE_MARKER=$(invoke_marker "${IMAGE_FN}")
if [ "${IMAGE_MARKER}" != "stage-docker-asset" ]; then
  echo "FAIL: image Lambda returned marker '${IMAGE_MARKER}', expected 'stage-docker-asset'" >&2
  exit 1
fi
echo "    OK: both markers correct"

# `--app cdk.out` avoids re-synthesizing over the hidden file; `--dry-run` prevents writes.
echo "==> Phase 2b: every command fails when the Stage manifest is hidden"
set +e
SCRUB_OUT=$(node "${LOCAL_DIST}" scrub "${STACK_PATH}" --app cdk.out --dry-run \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)
SCRUB_RC=$?
set -e
printf '%s\n' "${SCRUB_OUT}"
if [ "${SCRUB_RC}" -ne 0 ]; then
  echo "FAIL: control scrub --dry-run over the intact assembly exited ${SCRUB_RC}, expected 0" >&2
  exit 1
fi
ETAG_BEFORE=$(aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" \
  --query ETag --output text)
if [ -z "${ETAG_BEFORE}" ]; then
  echo "FAIL: could not read the state object's ETag before Phase 2b" >&2
  exit 1
fi
mv "${STAGE_DIR}/manifest.json" "${STAGE_DIR}/manifest.json.hidden"
for verb in scrub import export destroy; do
  case "${verb}" in
    destroy) extra="--force" ;;
    scrub) extra="--dry-run" ;;
    import | export) extra="--dry-run --yes" ;;
  esac
  set +e
  # shellcheck disable=SC2086
  HIDDEN_OUT=$(AWS_REGION="${REGION}" node "${LOCAL_DIST}" "${verb}" "${STACK_PATH}" --app cdk.out \
    --state-bucket "${STATE_BUCKET}" ${extra} 2>&1)
  HIDDEN_RC=$?
  set -e
  printf '%s\n' "${HIDDEN_OUT}"
  if [ "${HIDDEN_RC}" -eq 0 ] || ! grep -qF "Stage CdkdStageAssets failed to load: ENOENT reading " <<<"${HIDDEN_OUT}" \
    || { [ "${verb}" = "scrub" ] && [ "${HIDDEN_RC}" -ne 2 ]; }; then
    mv "${STAGE_DIR}/manifest.json.hidden" "${STAGE_DIR}/manifest.json"
    echo "FAIL: ${verb} with the Stage hidden exited ${HIDDEN_RC} or did not name the Stage" >&2
    exit 1
  fi
  echo "    OK: ${verb} failed naming the Stage"
done
mv "${STAGE_DIR}/manifest.json.hidden" "${STAGE_DIR}/manifest.json"
ETAG_AFTER=$(aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" \
  --query ETag --output text)
if [ "${ETAG_AFTER}" != "${ETAG_BEFORE}" ]; then
  echo "FAIL: state object changed across the failed runs (${ETAG_BEFORE} -> ${ETAG_AFTER})" >&2
  exit 1
fi
echo "    OK: Stage named by every command, state untouched"

echo "==> Phase 2e: orphan --dry-run by a construct path under the Stage"
ETAG_BEFORE=$(aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" \
  --query ETag --output text)
if [ -z "${ETAG_BEFORE}" ]; then
  echo "FAIL: could not read the state object's ETag before Phase 2e" >&2
  exit 1
fi
set +e
ORPHAN_OUT=$(node "${LOCAL_DIST}" orphan "${STACK_PATH}/ZipFn" --app cdk.out --dry-run \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)
ORPHAN_RC=$?
set -e
printf '%s\n' "${ORPHAN_OUT}"
if [ "${ORPHAN_RC}" -ne 0 ]; then
  echo "FAIL: orphan --dry-run by a Stage construct path exited ${ORPHAN_RC}, expected 0" >&2
  exit 1
fi
if ! grep -qF "Target: ${STACK} (${REGION}); orphaning 2 resource(s)" <<<"${ORPHAN_OUT}"; then
  echo "FAIL: orphan did not resolve ${STACK_PATH}/ZipFn to ${STACK}'s two ZipFn resources" >&2
  exit 1
fi
ETAG_AFTER=$(aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" \
  --query ETag --output text)
if [ "${ETAG_AFTER}" != "${ETAG_BEFORE}" ]; then
  echo "FAIL: state object changed across orphan --dry-run (${ETAG_BEFORE} -> ${ETAG_AFTER})" >&2
  exit 1
fi
echo "    OK: Stage construct path resolved, state untouched"

echo "==> Phase 2g: every command fails on a never-synthesized Stage beside a loading one"
# `'**'`, not `--all`: `--all` selects top-level stacks only, and this stack is inside a Stage.
for control in "**" ""; do
  set +e
  CONTROL_OUT=$(node "${LOCAL_DIST}" diff ${control:+"${control}"} --app cdk.out \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)
  CONTROL_RC=$?
  set -e
  printf '%s\n' "${CONTROL_OUT}"
  if [ "${CONTROL_RC}" -ne 0 ]; then
    echo "FAIL: control diff ${control} over the intact assembly exited ${CONTROL_RC}" >&2
    exit 1
  fi
done
ETAG_BEFORE=$(aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" \
  --query ETag --output text)
if [ -z "${ETAG_BEFORE}" ]; then
  echo "FAIL: could not read the state object's ETag before Phase 2g" >&2
  exit 1
fi
cp cdk.out/manifest.json cdk.out/manifest.json.orig
jq '.artifacts["assembly-CdkdGhostStage"] = {"type": "cdk:cloud-assembly", "properties": {"directoryName": "assembly-CdkdGhostStage", "displayName": "CdkdGhostStage"}}' \
  cdk.out/manifest.json.orig > cdk.out/manifest.json
GHOST_NEEDLE="Stage CdkdGhostStage failed to load: ENOENT reading assembly-CdkdGhostStage/manifest.json"
for run in \
  "deploy all" "deploy bare" "deploy wild" "deploy exact" \
  "diff all" "diff bare" "diff wild" "diff exact" \
  "publish-assets all" "publish-assets bare" "publish-assets wild" "publish-assets exact" \
  "scrub all" "scrub bare" "scrub wild" "scrub exact" \
  "destroy all" "destroy bare" "destroy wild" "destroy exact" \
  "import bare" "import exact" "export bare" "export exact" \
  "orphan exact" "list bare" "synth bare"; do
  verb=${run%% *}
  sel=${run#* }
  case "${verb}" in
    deploy) extra="--yes" ;;
    scrub) extra="--dry-run --fail" ;;
    import | export) extra="--dry-run --yes" ;;
    destroy) extra="--force" ;;
    orphan) extra="--dry-run" ;;
    *) extra="" ;;
  esac
  pat=""
  case "${sel}" in
    all) extra="--all ${extra}" ;;
    wild) pat="*" ;;
    exact) pat="${STACK_PATH}" ;;
  esac
  if [ "${verb}" = "orphan" ]; then pat="${STACK_PATH}/ZipFn"; fi
  bucket="--state-bucket ${STATE_BUCKET}"
  case "${verb}" in list | synth) bucket="" ;; esac
  set +e
  # shellcheck disable=SC2086
  GHOST_OUT=$(AWS_REGION="${REGION}" node "${LOCAL_DIST}" "${verb}" ${pat:+"${pat}"} --app cdk.out \
    ${bucket} ${extra} 2>&1)
  GHOST_RC=$?
  set -e
  printf '%s\n' "${GHOST_OUT}"
  if [ "${GHOST_RC}" -eq 0 ] || ! grep -qF -- "${GHOST_NEEDLE}" <<<"${GHOST_OUT}"; then
    mv cdk.out/manifest.json.orig cdk.out/manifest.json
    echo "FAIL: ${verb} (${sel}) with a ghost Stage exited ${GHOST_RC} or did not name it" >&2
    exit 1
  fi
  if [ "${verb}" = "scrub" ] && [ "${GHOST_RC}" -ne 2 ]; then
    mv cdk.out/manifest.json.orig cdk.out/manifest.json
    echo "FAIL: scrub (${sel}) with a ghost Stage exited ${GHOST_RC}, expected 2 (a refusal)" >&2
    exit 1
  fi
  echo "    OK: ${verb} (${sel}) failed naming the ghost Stage"
done
mv cdk.out/manifest.json.orig cdk.out/manifest.json
ETAG_AFTER=$(aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" \
  --query ETag --output text)
if [ "${ETAG_AFTER}" != "${ETAG_BEFORE}" ]; then
  echo "FAIL: state object changed across the failed runs (${ETAG_BEFORE} -> ${ETAG_AFTER})" >&2
  exit 1
fi
if gone_probe aws lambda get-function --function-name "${ZIP_FN}" --region "${REGION}"; then
  echo "FAIL: zip Lambda ${ZIP_FN} is gone after a failed destroy" >&2
  exit 1
fi
echo "    OK: every command failed on the ghost Stage, state and stack untouched"

echo "==> Phase 2h: CDK-compatible stack selection"
ETAG_BEFORE=$(aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" \
  --query ETag --output text)
if [ -z "${ETAG_BEFORE}" ]; then
  echo "FAIL: could not read the state object's ETag before Phase 2h" >&2
  exit 1
fi
for pat in "**" "CdkdStageAssets/*" "${STACK_PATH}" "${STACK}"; do
  set +e
  SEL_OUT=$(node "${LOCAL_DIST}" diff "${pat}" --app cdk.out \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)
  SEL_RC=$?
  set -e
  printf '%s\n' "${SEL_OUT}"
  if [ "${SEL_RC}" -ne 0 ]; then
    echo "FAIL: diff '${pat}' exited ${SEL_RC}, expected it to select ${STACK_PATH}" >&2
    exit 1
  fi
  echo "    OK: '${pat}' selected the stack"
done
for pat in "*" "CdkdStageAssets-*" "CdkdStageAssets*"; do
  set +e
  SEL_OUT=$(node "${LOCAL_DIST}" diff "${pat}" --app cdk.out \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)
  SEL_RC=$?
  set -e
  printf '%s\n' "${SEL_OUT}"
  if [ "${SEL_RC}" -eq 0 ] || ! grep -qF -- "No stacks matching ${pat} found in assembly" <<<"${SEL_OUT}"; then
    echo "FAIL: diff '${pat}' exited ${SEL_RC} or did not report no match" >&2
    exit 1
  fi
  echo "    OK: '${pat}' selected nothing"
done
for verb in diff destroy; do
  extra=""
  if [ "${verb}" = "destroy" ]; then extra="--force"; fi
  set +e
  # shellcheck disable=SC2086
  ALL_OUT=$(node "${LOCAL_DIST}" "${verb}" --all --app cdk.out \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" ${extra} 2>&1)
  ALL_RC=$?
  set -e
  printf '%s\n' "${ALL_OUT}"
  if [ "${ALL_RC}" -eq 0 ] || ! grep -qF -- "--all selects top-level stacks only, and this app has none: every stack is inside a CDK Stage (${STACK} (${STACK_PATH}))" <<<"${ALL_OUT}"; then
    echo "FAIL: ${verb} --all over a stage-only app exited ${ALL_RC} or did not refuse" >&2
    exit 1
  fi
  echo "    OK: ${verb} --all refused"
done
ETAG_AFTER=$(aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" \
  --query ETag --output text)
if [ "${ETAG_AFTER}" != "${ETAG_BEFORE}" ]; then
  echo "FAIL: state object changed across Phase 2h (${ETAG_BEFORE} -> ${ETAG_AFTER})" >&2
  exit 1
fi
if gone_probe aws lambda get-function --function-name "${ZIP_FN}" --region "${REGION}"; then
  echo "FAIL: zip Lambda ${ZIP_FN} is gone after a refused destroy --all" >&2
  exit 1
fi
echo "    OK: selection matches the AWS CDK CLI, state and stack untouched"

echo "==> Phase 3: destroy"
node "${LOCAL_DIST}" destroy "${STACK_PATH}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force

assert_gone "zip Lambda ${ZIP_FN} still exists after destroy" \
  aws lambda get-function --function-name "${ZIP_FN}" --region "${REGION}"
assert_gone "image Lambda ${IMAGE_FN} still exists after destroy" \
  aws lambda get-function --function-name "${IMAGE_FN}" --region "${REGION}"

# Destroy leaves the image in the shared asset repo by design, so sweep our tag ourselves.
if aws ecr describe-images --repository-name "${ECR_REPO}" \
    --image-ids "imageTag=${IMAGE_TAG}" --region "${REGION}" >/dev/null 2>&1; then
  echo "==> sweeping our pushed image (shared-repo asset images are not auto-pruned)"
  aws ecr batch-delete-image --repository-name "${ECR_REPO}" \
    --image-ids "imageTag=${IMAGE_TAG}" --region "${REGION}" >/dev/null 2>&1 || true
fi
assert_gone "pushed image ${ECR_REPO}:${IMAGE_TAG} still present after destroy + sweep" \
  aws ecr describe-images --repository-name "${ECR_REPO}" \
  --image-ids "imageTag=${IMAGE_TAG}" --region "${REGION}"

assert_gone "state file still present after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

trap - EXIT INT TERM
aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/" --recursive >/dev/null 2>&1 || true
aws ecr batch-delete-image --repository-name "${ECR_REPO}" \
  --image-ids "imageTag=${IMAGE_TAG}" --region "${REGION}" >/dev/null 2>&1 || true
sweep_stack_lambda_log_groups "${STACK}" "${REGION}"

echo "[verify] PASS"
