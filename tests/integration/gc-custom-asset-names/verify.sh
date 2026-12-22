#!/usr/bin/env bash
# SAFETY NOTE: needs a region with no cdkd bootstrap marker; creates and deletes that region's marker.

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

. ../s3-versions.sh

STACK="CdkdGcCustomAssetNamesExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
MARKER_KEY="cdkd-bootstrap/${REGION}.json"
GC_MARKER_KEY="_cdkd-gc/${REGION}.json"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)

RUN_ID="$(date +%s)"
ASSET_BUCKET="cdkd-integ-gc-${ACCOUNT_ID}-${RUN_ID}"
CONTAINER_REPO="cdkd-integ-gc-repo-${ACCOUNT_ID}-${RUN_ID}"
if [ "${#ASSET_BUCKET}" -gt 63 ]; then
  echo "FAIL: computed asset bucket name '${ASSET_BUCKET}' exceeds 63 chars (${#ASSET_BUCKET})" >&2
  exit 1
fi

GARBAGE_KEY="integ-gc-seeded-garbage.bin"

# Bucket case folds only as a virtual-hosted DNS label, not in paths or s3://. Keys must not be
# `<sha256>.<ext>`-shaped, or gc keeps them anyway.
S3_CASE_SURVIVOR_KEYS=(
  "gc-integ-s3-virtual-upper.bin"
  "gc-integ-s3-virtual-mixed.bin"
  "gc-integ-s3-path-upper.bin"
  "gc-integ-s3-path-mixed.bin"
  "gc-integ-s3-uri-upper.bin"
  "gc-integ-s3-virtual-bucketcase.bin"
)
S3_BUCKETCASE_DELETED_KEYS=(
  "gc-integ-s3-path-bucketcase.bin"
  "gc-integ-s3-uri-bucketcase.bin"
)

ECR_HOST="${ACCOUNT_ID}.dkr.ecr.${REGION}.amazonaws.com"
# Three different busybox images: `docker tag` alone cannot produce distinct digests.
SEED_IMAGE_UPPER_REF="public.ecr.aws/docker/library/busybox:glibc"
SEED_IMAGE_FIPS_REF="public.ecr.aws/docker/library/busybox:musl"
SEED_IMAGE_GARBAGE="public.ecr.aws/docker/library/busybox:uclibc"
UPPER_REF_TAG="gc-integ-upper-digest-ref"
FIPS_REF_TAG="gc-integ-dualstack-fips-tag-ref"
GARBAGE_IMAGE_TAG="gc-integ-unreferenced-image"

cleanup() {
  echo "==> Cleanup: dropping stack state/resources + asset storage + marker"
  set +eu
  if [ -x "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" --yes >/dev/null 2>&1
    node "${LOCAL_DIST}" events prune "${STACK}" --all --state-bucket "${STATE_BUCKET}" \
      --region "${REGION}" --yes >/dev/null 2>&1
    # Auto-destroy only markers with this fixture's cdkd-integ-gc- bucket prefix; any other marker
    # may hold live assets.
    MARKER_LEFTOVER=$(aws s3 cp "s3://${STATE_BUCKET}/${MARKER_KEY}" - 2>/dev/null || true)
    if [ -n "${MARKER_LEFTOVER}" ]; then
      LEFTOVER_BUCKET=$(echo "${MARKER_LEFTOVER}" | jq -r '.assetBucket // empty' 2>/dev/null || true)
      echo "    pre-existing bootstrap marker for ${REGION} points at: ${MARKER_LEFTOVER}"
      case "${LEFTOVER_BUCKET}" in
        cdkd-integ-gc-*)
          echo "    destroying the marker's asset storage (leftover from a previous run of this fixture)"
          node "${LOCAL_DIST}" bootstrap --destroy --state-bucket "${STATE_BUCKET}" \
            --region "${REGION}" --force --yes >/dev/null 2>&1
          # Remove the marker only once its bucket is gone: it is the only record of the previous
          # run's unique names.
          if [ -n "${LEFTOVER_BUCKET}" ] &&
            ! aws s3api head-bucket --bucket "${LEFTOVER_BUCKET}" >/dev/null 2>&1; then
            aws s3 rm "s3://${STATE_BUCKET}/${MARKER_KEY}" >/dev/null 2>&1
          else
            echo "    WARNING: teardown incomplete; keeping the marker for the next cleanup attempt"
          fi
          ;;
        *)
          echo "    marker is NOT this fixture's (bucket '${LEFTOVER_BUCKET}') — leaving it untouched"
          ;;
      esac
    fi
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/" --recursive >/dev/null 2>&1 || true
  fi
  aws s3 rb "s3://${ASSET_BUCKET}" --force >/dev/null 2>&1 || true
  aws ecr delete-repository --repository-name "${CONTAINER_REPO}" \
    --region "${REGION}" --force >/dev/null 2>&1 || true
  for t in "${UPPER_REF_TAG}" "${FIPS_REF_TAG}" "${GARBAGE_IMAGE_TAG}"; do
    docker rmi "${ECR_HOST}/${CONTAINER_REPO}:${t}" >/dev/null 2>&1
  done
  aws logs describe-log-groups --log-group-name-prefix "/aws/lambda/${STACK}" \
    --region "${REGION}" --query 'logGroups[].logGroupName' --output text 2>/dev/null |
    tr '\t' '\n' | while read -r lg; do
      [ -n "${lg}" ] && aws logs delete-log-group --log-group-name "${lg}" --region "${REGION}" >/dev/null 2>&1
    done
  rm -f "${OUT_FILE:-}" "${SKIP_LOG:-}" "${GC_MARKER_BODY:-}"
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
  echo "FAIL: local binary not built at ${LOCAL_DIST} - run 'vp run build' from repo root first" >&2
  exit 1
fi

if ! docker info >/dev/null 2>&1; then
  echo "FAIL: docker is required (Phase 1b pushes images into the custom ECR repo) but unavailable" >&2
  exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  npm install
fi

echo "==> Pre-run cleanup"
cleanup

PRE_MARKER=$(aws s3 cp "s3://${STATE_BUCKET}/${MARKER_KEY}" - 2>/dev/null || true)
if [ -n "${PRE_MARKER}" ]; then
  echo "FAIL: region ${REGION} already has a bootstrap marker in use: ${PRE_MARKER}" >&2
  echo "      Run this test in a region without cdkd asset storage (e.g. AWS_REGION=us-west-2)." >&2
  exit 1
fi

echo "==> Phase 1: cdkd bootstrap --asset-bucket ${ASSET_BUCKET} --container-repo ${CONTAINER_REPO}"
node "${LOCAL_DIST}" bootstrap --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --asset-bucket "${ASSET_BUCKET}" --container-repo "${CONTAINER_REPO}"

MARKER=$(aws s3 cp "s3://${STATE_BUCKET}/${MARKER_KEY}" - 2>/dev/null || true)
if [ -z "${MARKER}" ]; then
  echo "FAIL: bootstrap marker missing at s3://${STATE_BUCKET}/${MARKER_KEY}" >&2
  exit 1
fi
if [ "$(echo "${MARKER}" | jq -r '.assetBucket')" != "${ASSET_BUCKET}" ] ||
  [ "$(echo "${MARKER}" | jq -r '.containerRepo')" != "${CONTAINER_REPO}" ]; then
  echo "FAIL: marker does not carry the CUSTOM names: ${MARKER}" >&2
  exit 1
fi
echo "    OK: marker carries the custom assetBucket + containerRepo"

if ! aws s3api head-bucket --bucket "${ASSET_BUCKET}" >/dev/null 2>&1; then
  echo "FAIL: custom asset bucket ${ASSET_BUCKET} was not created" >&2
  exit 1
fi
if ! aws ecr describe-repositories --repository-names "${CONTAINER_REPO}" \
  --region "${REGION}" >/dev/null 2>&1; then
  echo "FAIL: custom container repo ${CONTAINER_REPO} was not created" >&2
  exit 1
fi
echo "    OK: custom asset bucket + custom ECR repo exist"

echo "==> Phase 1b: pushing three images into ${CONTAINER_REPO}"
aws ecr get-login-password --region "${REGION}" |
  docker login --username AWS --password-stdin "${ECR_HOST}" >/dev/null 2>&1

# The digest comes from ECR, the string gc compares. errexit is cleared inside `$( )`, hence `||
# return 1`.
push_seed_image() { # $1 = public source image, $2 = ECR tag
  local src="$1" tag="$2" digest
  docker pull -q "${src}" >/dev/null || return 1
  docker tag "${src}" "${ECR_HOST}/${CONTAINER_REPO}:${tag}" || return 1
  docker push -q "${ECR_HOST}/${CONTAINER_REPO}:${tag}" >/dev/null || return 1
  digest="$(aws ecr describe-images --repository-name "${CONTAINER_REPO}" \
    --image-ids "imageTag=${tag}" --region "${REGION}" \
    --query 'imageDetails[0].imageDigest' --output text)" || return 1
  case "${digest}" in
    sha256:*) ;;
    *)
      echo "FAIL: unexpected imageDigest '${digest}' for tag ${tag}" >&2
      return 1
      ;;
  esac
  printf '%s' "${digest}"
}

UPPER_REF_DIGEST="$(push_seed_image "${SEED_IMAGE_UPPER_REF}" "${UPPER_REF_TAG}")"
FIPS_REF_DIGEST="$(push_seed_image "${SEED_IMAGE_FIPS_REF}" "${FIPS_REF_TAG}")"
GARBAGE_IMAGE_DIGEST="$(push_seed_image "${SEED_IMAGE_GARBAGE}" "${GARBAGE_IMAGE_TAG}")"

if [ "${UPPER_REF_DIGEST}" = "${FIPS_REF_DIGEST}" ] ||
  [ "${UPPER_REF_DIGEST}" = "${GARBAGE_IMAGE_DIGEST}" ] ||
  [ "${FIPS_REF_DIGEST}" = "${GARBAGE_IMAGE_DIGEST}" ]; then
  echo "FAIL: the three seeded images do not have distinct digests:" >&2
  echo "      ${UPPER_REF_TAG}=${UPPER_REF_DIGEST}" >&2
  echo "      ${FIPS_REF_TAG}=${FIPS_REF_DIGEST}" >&2
  echo "      ${GARBAGE_IMAGE_TAG}=${GARBAGE_IMAGE_DIGEST}" >&2
  echo "      Pick three SEED_IMAGE_* tags with genuinely different content." >&2
  exit 1
fi
echo "    OK: three distinct images pushed (${UPPER_REF_TAG} / ${FIPS_REF_TAG} / ${GARBAGE_IMAGE_TAG})"

REGION_UPPER="$(printf '%s' "${REGION}" | tr '[:lower:]' '[:upper:]')"
UPPER_REF_DIGEST_UPPER="$(printf '%s' "${UPPER_REF_DIGEST}" | tr '[:lower:]' '[:upper:]')"
export GC_INTEG_UPPER_DIGEST_REF="${ACCOUNT_ID}.DKR.ECR.${REGION_UPPER}.AMAZONAWS.COM/${CONTAINER_REPO}@${UPPER_REF_DIGEST_UPPER}"
export GC_INTEG_DUALSTACK_FIPS_TAG_REF="${ACCOUNT_ID}.dkr-ecr-fips.${REGION}.on.aws/${CONTAINER_REPO}:${FIPS_REF_TAG}"
echo "    widened refs: ${GC_INTEG_UPPER_DIGEST_REF}"
echo "                  ${GC_INTEG_DUALSTACK_FIPS_TAG_REF}"

BUCKET_UPPER="$(printf '%s' "${ASSET_BUCKET}" | tr '[:lower:]' '[:upper:]')"
export GC_INTEG_S3_VIRTUAL_UPPER_REF="https://${ASSET_BUCKET}.S3.${REGION_UPPER}.AMAZONAWS.COM/${S3_CASE_SURVIVOR_KEYS[0]}"
export GC_INTEG_S3_VIRTUAL_MIXED_REF="https://${ASSET_BUCKET}.S3.${REGION}.AmAzOnAwS.CoM/${S3_CASE_SURVIVOR_KEYS[1]}"
export GC_INTEG_S3_PATH_UPPER_REF="https://S3.${REGION_UPPER}.AMAZONAWS.COM/${ASSET_BUCKET}/${S3_CASE_SURVIVOR_KEYS[2]}"
export GC_INTEG_S3_PATH_MIXED_REF="https://s3.${REGION}.AmAzOnAwS.CoM/${ASSET_BUCKET}/${S3_CASE_SURVIVOR_KEYS[3]}"
export GC_INTEG_S3_URI_UPPER_REF="S3://${ASSET_BUCKET}/${S3_CASE_SURVIVOR_KEYS[4]}"
export GC_INTEG_S3_VIRTUAL_BUCKETCASE_REF="https://${BUCKET_UPPER}.s3.${REGION}.amazonaws.com/${S3_CASE_SURVIVOR_KEYS[5]}"
export GC_INTEG_S3_PATH_BUCKETCASE_REF="https://s3.${REGION}.amazonaws.com/${BUCKET_UPPER}/${S3_BUCKETCASE_DELETED_KEYS[0]}"
export GC_INTEG_S3_URI_BUCKETCASE_REF="s3://${BUCKET_UPPER}/${S3_BUCKETCASE_DELETED_KEYS[1]}"
echo "    S3 case refs (must SURVIVE): ${GC_INTEG_S3_VIRTUAL_UPPER_REF}"
echo "                                 ${GC_INTEG_S3_VIRTUAL_MIXED_REF}"
echo "                                 ${GC_INTEG_S3_PATH_UPPER_REF}"
echo "                                 ${GC_INTEG_S3_PATH_MIXED_REF}"
echo "                                 ${GC_INTEG_S3_URI_UPPER_REF}"
echo "                                 ${GC_INTEG_S3_VIRTUAL_BUCKETCASE_REF}"
echo "    S3 bucket-case controls (must be DELETED): ${GC_INTEG_S3_PATH_BUCKETCASE_REF}"
echo "                                               ${GC_INTEG_S3_URI_BUCKETCASE_REF}"

echo "==> Phase 2: deploy (file asset publish -> custom bucket)"
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null || true)
if [ -z "${STATE}" ]; then
  echo "FAIL: no state file at s3://${STATE_BUCKET}/${STATE_KEY} after deploy" >&2
  exit 1
fi

FN_NAME=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::Lambda::Function") | .value.physicalId] | first')
CODE_BUCKET=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::Lambda::Function") | .value.properties.Code.S3Bucket] | first')
CODE_KEY=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::Lambda::Function") | .value.properties.Code.S3Key] | first')
if [ -z "${FN_NAME}" ] || [ "${FN_NAME}" = "null" ]; then
  echo "FAIL: could not resolve the Lambda function name from state" >&2
  echo "${STATE}" | jq . >&2
  exit 1
fi
if [ "${CODE_BUCKET}" != "${ASSET_BUCKET}" ]; then
  echo "FAIL: state Code.S3Bucket is '${CODE_BUCKET}', expected the CUSTOM bucket '${ASSET_BUCKET}'" >&2
  exit 1
fi
if [ -z "${CODE_KEY}" ] || [ "${CODE_KEY}" = "null" ]; then
  echo "FAIL: state Code.S3Key is empty" >&2
  exit 1
fi
if ! aws s3api head-object --bucket "${ASSET_BUCKET}" --key "${CODE_KEY}" >/dev/null 2>&1; then
  echo "FAIL: referenced asset object s3://${ASSET_BUCKET}/${CODE_KEY} does not exist" >&2
  exit 1
fi
echo "    OK: state Code points at s3://${ASSET_BUCKET}/${CODE_KEY} and the object exists"

# The refs must be in state, or the survival assertions could pass vacuously.
for ref in "${GC_INTEG_UPPER_DIGEST_REF}" "${GC_INTEG_DUALSTACK_FIPS_TAG_REF}" \
  "${GC_INTEG_S3_VIRTUAL_UPPER_REF}" "${GC_INTEG_S3_VIRTUAL_MIXED_REF}" \
  "${GC_INTEG_S3_PATH_UPPER_REF}" "${GC_INTEG_S3_PATH_MIXED_REF}" \
  "${GC_INTEG_S3_URI_UPPER_REF}" "${GC_INTEG_S3_VIRTUAL_BUCKETCASE_REF}" \
  "${GC_INTEG_S3_PATH_BUCKETCASE_REF}" "${GC_INTEG_S3_URI_BUCKETCASE_REF}"; do
  if ! grep -qF "${ref}" <<<"${STATE}"; then
    echo "FAIL: widened reference is not in the deployed state: ${ref}" >&2
    printf '%s' "${STATE}" | jq '.resources' >&2
    exit 1
  fi
done
echo "    OK: both widened-form ECR references and all eight S3 case references are recorded in cdkd state"

OUT_FILE="$(mktemp)"
trap 'rm -f "${OUT_FILE}"; cleanup' EXIT
trap 'rm -f "${OUT_FILE}"; (exit 130); cleanup; exit 130' INT
trap 'rm -f "${OUT_FILE}"; (exit 143); cleanup; exit 143' TERM
aws lambda invoke \
  --function-name "${FN_NAME}" --region "${REGION}" \
  --cli-binary-format raw-in-base64-out \
  --payload '{}' \
  "${OUT_FILE}" >/dev/null
RESP_MARKER=$(jq -r '.marker // empty' "${OUT_FILE}")
if [ "${RESP_MARKER}" != "cdkd-gc-custom-asset-names-marker-v1" ]; then
  echo "FAIL: Lambda invoke marker is '${RESP_MARKER}', expected 'cdkd-gc-custom-asset-names-marker-v1'. Raw response:" >&2
  cat "${OUT_FILE}" >&2
  exit 1
fi
echo "    OK: Lambda invoke returned the asset marker (uploaded ZIP is the running code)"

echo "==> Phase 2b: failed --no-rollback update leaves the v1 code asset named only by the rollback journal"
if CDKD_TEST_UPDATE=journal node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --no-rollback --yes; then
  echo "FAIL: the journal-mode deploy succeeded; its FailingRole must fail after the code update" >&2
  exit 1
fi
JOURNAL_KEY="cdkd/${STACK}/${REGION}/rollback-journal.json"
JOURNAL=$(aws s3 cp "s3://${STATE_BUCKET}/${JOURNAL_KEY}" - || true)
STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)
V2_CODE_KEY=$(echo "${STATE}" | jq -r '.resources | to_entries[] | select(.value.resourceType == "AWS::Lambda::Function") | .value.properties.Code.S3Key')
if [ -z "${V2_CODE_KEY}" ] || [ "${V2_CODE_KEY}" = "null" ] || [ "${V2_CODE_KEY}" = "${CODE_KEY}" ]; then
  echo "FAIL: state Code.S3Key after the failed update is '${V2_CODE_KEY}', expected the v2 asset (not '${CODE_KEY}')" >&2
  exit 1
fi
if grep -qF "${CODE_KEY}" <<<"${STATE}"; then
  echo "FAIL: state still names the v1 asset ${CODE_KEY}; the arm needs it named only by the journal" >&2
  exit 1
fi
if ! grep -qF "${CODE_KEY}" <<<"${JOURNAL}"; then
  echo "FAIL: the rollback journal at ${JOURNAL_KEY} does not name the v1 asset ${CODE_KEY}" >&2
  exit 1
fi
echo "    OK: state names the v2 asset ${V2_CODE_KEY}; only the rollback journal names the v1 asset ${CODE_KEY}"

echo "==> Phase 3: seed unreferenced object + cdkd gc"
printf 'seeded unreferenced garbage for the cdkd gc integ\n' |
  aws s3 cp - "s3://${ASSET_BUCKET}/${GARBAGE_KEY}"
# Seed before the sleep: objects newer than the age cutoff are kept regardless of the matchers.
for key in "${S3_CASE_SURVIVOR_KEYS[@]}" "${S3_BUCKETCASE_DELETED_KEYS[@]}"; do
  printf 'seeded object for the cdkd gc S3 host-case arm (issue #1847)\n' |
    aws s3 cp - "s3://${ASSET_BUCKET}/${key}"
done
# 5s, well over the 0.72s cutoff, to absorb clock skew between local Date.now() and S3's
# LastModified.
sleep 5

if ! DRY_OUT=$(node "${LOCAL_DIST}" gc --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --older-than 0.0002h --dry-run 2>&1); then
  echo "FAIL: gc --dry-run exited non-zero. Output:" >&2
  echo "${DRY_OUT}" >&2
  exit 1
fi
echo "${DRY_OUT}" | tail -5

if ! grep -qF "s3://${ASSET_BUCKET}/${GARBAGE_KEY}" <<<"${DRY_OUT}"; then
  echo "FAIL: gc --dry-run plan does not list the seeded garbage object. Output:" >&2
  echo "${DRY_OUT}" >&2
  exit 1
fi
if grep -qF "${CODE_KEY}" <<<"${DRY_OUT}"; then
  echo "FAIL: gc --dry-run plan lists the deploy-referenced asset ${CODE_KEY} — it would delete a live asset. Output:" >&2
  echo "${DRY_OUT}" >&2
  exit 1
fi
if ! grep -qF "Total: 3 S3 object(s)" <<<"${DRY_OUT}"; then
  echo "FAIL: gc --dry-run plan should contain exactly 3 S3 candidates (the seeded garbage + the two bucket-case controls). Output:" >&2
  echo "${DRY_OUT}" >&2
  exit 1
fi
for key in "${S3_CASE_SURVIVOR_KEYS[@]}"; do
  if grep -qF "${key}" <<<"${DRY_OUT}"; then
    echo "FAIL: gc --dry-run plan lists ${key}, which IS referenced by a spelling that names the live object (issue #1847) — it would delete it. Output:" >&2
    echo "${DRY_OUT}" >&2
    exit 1
  fi
done
for key in "${S3_BUCKETCASE_DELETED_KEYS[@]}"; do
  if ! grep -qF "${key}" <<<"${DRY_OUT}"; then
    echo "FAIL: gc --dry-run plan does not list ${key}, whose only reference spells the BUCKET upper-cased where S3 compares it byte-for-byte — folding the bucket name there would pin any object forever (issue #1847). Output:" >&2
    echo "${DRY_OUT}" >&2
    exit 1
  fi
done
if ! grep -qF "1 ECR image(s)" <<<"${DRY_OUT}"; then
  echo "FAIL: gc --dry-run plan should contain exactly 1 ECR candidate (the unreferenced image). Output:" >&2
  echo "${DRY_OUT}" >&2
  exit 1
fi
if ! grep -qF "${GARBAGE_IMAGE_DIGEST}" <<<"${DRY_OUT}"; then
  echo "FAIL: gc --dry-run plan does not list the unreferenced image ${GARBAGE_IMAGE_DIGEST}. Output:" >&2
  echo "${DRY_OUT}" >&2
  exit 1
fi
# Pass digest and label as two args: a digest contains `:` (`sha256:<hex>`), so splitting a packed
# string breaks.
assert_widened_ref_not_a_candidate() { # usage: <digest> <what it exercises>
  if grep -qF "$1" <<<"${DRY_OUT}"; then
    echo "FAIL: gc --dry-run plan lists $1, which IS referenced through a widened host form ($2) — it would delete a live image. Output:" >&2
    echo "${DRY_OUT}" >&2
    exit 1
  fi
}
assert_widened_ref_not_a_candidate "${UPPER_REF_DIGEST}" \
  "UPPER-cased host + UPPER-cased digest, tag ${UPPER_REF_TAG} (issue #1792)"
assert_widened_ref_not_a_candidate "${FIPS_REF_DIGEST}" \
  "dual-stack FIPS on.aws host, tag ${FIPS_REF_TAG} (issue #1793)"
if ! aws s3api head-object --bucket "${ASSET_BUCKET}" --key "${GARBAGE_KEY}" >/dev/null 2>&1; then
  echo "FAIL: gc --dry-run DELETED the seeded object (dry run must not delete)" >&2
  exit 1
fi
echo "    OK: dry-run plan lists ONLY the unreferenced set (3 S3 objects, 1 ECR image) and deleted nothing"

echo "==> Phase 3b: cdkd gc --yes (real deletion)"
# Issue #8870: the marker before the run (a previous run of this fixture may have left one), so
# the assertion below proves THIS gc wrote it.
GC_MARKER_ETAG_BEFORE="absent"
if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${GC_MARKER_KEY}"; then
  if ! GC_MARKER_ETAG_BEFORE=$(aws s3api head-object --bucket "${STATE_BUCKET}" \
    --key "${GC_MARKER_KEY}" --query ETag --output text); then
    echo "FAIL: could not read the gc marker's ETag before gc --yes" >&2
    exit 1
  fi
fi
echo "    premise: gc marker before the run: ${GC_MARKER_ETAG_BEFORE}"

node "${LOCAL_DIST}" gc --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --older-than 0.0002h --yes

if ! GC_MARKER_AFTER=$(aws s3api head-object --bucket "${STATE_BUCKET}" --key "${GC_MARKER_KEY}" \
  --query '[ETag, Metadata."cdkd-gc-state"]' --output text); then
  echo "FAIL: gc --yes left no marker at s3://${STATE_BUCKET}/${GC_MARKER_KEY}" >&2
  exit 1
fi
GC_MARKER_ETAG_AFTER="${GC_MARKER_AFTER%%[[:space:]]*}"
GC_MARKER_STATE="${GC_MARKER_AFTER##*[[:space:]]}"
if [ "${GC_MARKER_ETAG_AFTER}" = "${GC_MARKER_ETAG_BEFORE}" ]; then
  echo "FAIL: gc --yes did not rewrite the gc marker (ETag ${GC_MARKER_ETAG_AFTER} unchanged)" >&2
  exit 1
fi
if [ "${GC_MARKER_STATE}" != "done" ]; then
  echo "FAIL: the gc marker reads '${GC_MARKER_STATE}' after gc --yes finished, expected 'done'" >&2
  exit 1
fi
echo "    OK: gc --yes opened and closed its deletion window (${GC_MARKER_KEY} rewritten, reads done)"

assert_gone "seeded garbage object still exists after gc --yes" aws s3api head-object --bucket "${ASSET_BUCKET}" --key "${GARBAGE_KEY}"
if ! aws s3api head-object --bucket "${ASSET_BUCKET}" --key "${CODE_KEY}" >/dev/null 2>&1; then
  echo "FAIL: gc deleted the deploy-referenced asset s3://${ASSET_BUCKET}/${CODE_KEY}" >&2
  exit 1
fi

assert_gone "unreferenced image ${GARBAGE_IMAGE_DIGEST} still exists after gc --yes" \
  aws ecr describe-images --repository-name "${CONTAINER_REPO}" \
  --image-ids "imageDigest=${GARBAGE_IMAGE_DIGEST}" --region "${REGION}"
assert_widened_ref_survived() { # usage: <digest> <what it exercises>
  if ! aws ecr describe-images --repository-name "${CONTAINER_REPO}" \
    --image-ids "imageDigest=$1" --region "${REGION}" >/dev/null 2>&1; then
    echo "FAIL: gc DELETED a live image referenced via $2: $1" >&2
    exit 1
  fi
}
assert_widened_ref_survived "${UPPER_REF_DIGEST}" \
  "UPPER-cased host + UPPER-cased digest (issue #1792)"
assert_widened_ref_survived "${FIPS_REF_DIGEST}" \
  "dual-stack FIPS on.aws host + tag (issue #1793)"

for key in "${S3_CASE_SURVIVOR_KEYS[@]}"; do
  if ! aws s3api head-object --bucket "${ASSET_BUCKET}" --key "${key}" >/dev/null 2>&1; then
    echo "FAIL: gc DELETED a live object whose reference really names it (issue #1847): s3://${ASSET_BUCKET}/${key}" >&2
    exit 1
  fi
done
for key in "${S3_BUCKETCASE_DELETED_KEYS[@]}"; do
  assert_gone "object ${key} still exists after gc --yes — its only reference spells the BUCKET upper-cased where S3 compares it byte-for-byte, so folding the bucket name there has turned gc into a no-op for it (issue #1847)" \
    aws s3api head-object --bucket "${ASSET_BUCKET}" --key "${key}"
done
echo "    OK: gc deleted the unreferenced object + image + both bucket-case controls, and KEPT both widened-form images and all six really-referenced objects"

if ! aws s3api head-object --bucket "${ASSET_BUCKET}" --key "${V2_CODE_KEY}" >/dev/null 2>&1; then
  echo "FAIL: gc deleted the v2 asset s3://${ASSET_BUCKET}/${V2_CODE_KEY} that state references" >&2
  exit 1
fi

echo "==> Phase 3c: cdkd rollback restores the v1 code from the asset gc kept"
node "${LOCAL_DIST}" rollback "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes
assert_gone "rollback journal ${JOURNAL_KEY} still exists after a clean rollback" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"
aws lambda invoke \
  --function-name "${FN_NAME}" --region "${REGION}" \
  --cli-binary-format raw-in-base64-out \
  --payload '{}' \
  "${OUT_FILE}" >/dev/null
RESP_MARKER=$(jq -r '.marker // empty' "${OUT_FILE}")
if [ "${RESP_MARKER}" != "cdkd-gc-custom-asset-names-marker-v1" ]; then
  echo "FAIL: after rollback the Lambda returns marker '${RESP_MARKER}', expected the v1 marker. Raw response:" >&2
  cat "${OUT_FILE}" >&2
  exit 1
fi
echo "    OK: rollback restored the v1 code from s3://${ASSET_BUCKET}/${CODE_KEY}"

echo "==> Phase 3d: a deploy reusing an asset a gc deleted meanwhile refuses before provisioning (issue #8870)"
if ! CODE_SHA_BEFORE=$(aws lambda get-function-configuration --function-name "${FN_NAME}" \
  --region "${REGION}" --query CodeSha256 --output text); then
  echo "FAIL: could not read the function's CodeSha256 before the refused deploy" >&2
  exit 1
fi
if ! STATE_ETAG_BEFORE=$(aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" \
  --query ETag --output text); then
  echo "FAIL: could not read the state file's ETag before the refused deploy" >&2
  exit 1
fi
# As a gc that ran while a deploy published would leave things: the asset gone, the marker done.
aws s3api delete-object --bucket "${ASSET_BUCKET}" --key "${CODE_KEY}" >/dev/null
assert_gone "premise: the code asset ${CODE_KEY} still exists after its delete" \
  aws s3api head-object --bucket "${ASSET_BUCKET}" --key "${CODE_KEY}"
# Conditional, as cdkd's own writes are: replace only the version read, or create only when absent.
GC_MARKER_CONDITION=(--if-none-match '*')
if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${GC_MARKER_KEY}"; then
  if ! GC_MARKER_READ_ETAG=$(aws s3api head-object --bucket "${STATE_BUCKET}" \
    --key "${GC_MARKER_KEY}" --query ETag --output text); then
    echo "FAIL: could not read the gc marker's ETag before writing it" >&2
    exit 1
  fi
  GC_MARKER_CONDITION=(--if-match "${GC_MARKER_READ_ETAG}")
fi
GC_MARKER_BODY="$(mktemp)"
printf '{"state":"done","runId":"integ-8870"}' >"${GC_MARKER_BODY}"
if ! GC_MARKER_OWN_ETAG=$(aws s3api put-object --bucket "${STATE_BUCKET}" --key "${GC_MARKER_KEY}" \
  --body "${GC_MARKER_BODY}" "${GC_MARKER_CONDITION[@]}" \
  --metadata "cdkd-gc-state=done,cdkd-gc-run-id=integ-8870,cdkd-gc-heartbeat=$(date +%s)000" \
  --query ETag --output text); then
  echo "FAIL: the conditional write of the gc marker failed (another run wrote it meanwhile?)" >&2
  exit 1
fi
rm -f "${GC_MARKER_BODY}"
GC_MARKER_BODY=""

SKIP_LOG="$(mktemp)"
if node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --skip-assets --yes >"${SKIP_LOG}" 2>&1; then
  echo "FAIL: deploy --skip-assets succeeded although the code asset it reuses was deleted. Output:" >&2
  cat "${SKIP_LOG}" >&2
  exit 1
fi
# Two independent markers on the refusal: the cause, and the asset it names.
HAS_CAUSE=0
HAS_ASSET=0
grep -qF "were deleted by a gc or asset storage teardown" "${SKIP_LOG}" && HAS_CAUSE=1
grep -qF "s3://${ASSET_BUCKET}/${CODE_KEY}" "${SKIP_LOG}" && HAS_ASSET=1
if [ "${HAS_CAUSE}" -ne 1 ] || [ "${HAS_ASSET}" -ne 1 ]; then
  echo "FAIL: the refusal does not name the cause (${HAS_CAUSE}) and the deleted asset (${HAS_ASSET}). Output:" >&2
  cat "${SKIP_LOG}" >&2
  exit 1
fi
if ! grep -qF 'Re-run the deploy without --skip-assets' "${SKIP_LOG}"; then
  echo "FAIL: the refusal does not give the --skip-assets remedy. Output:" >&2
  cat "${SKIP_LOG}" >&2
  exit 1
fi
rm -f "${SKIP_LOG}"
SKIP_LOG=""
if ! CODE_SHA_AFTER=$(aws lambda get-function-configuration --function-name "${FN_NAME}" \
  --region "${REGION}" --query CodeSha256 --output text); then
  echo "FAIL: could not read the function's CodeSha256 after the refused deploy" >&2
  exit 1
fi
if [ "${CODE_SHA_AFTER}" != "${CODE_SHA_BEFORE}" ]; then
  echo "FAIL: the refused deploy changed the function's code (${CODE_SHA_BEFORE} -> ${CODE_SHA_AFTER})" >&2
  exit 1
fi
if ! STATE_ETAG_AFTER=$(aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" \
  --query ETag --output text); then
  echo "FAIL: could not read the state file's ETag after the refused deploy" >&2
  exit 1
fi
if [ "${STATE_ETAG_AFTER}" != "${STATE_ETAG_BEFORE}" ]; then
  echo "FAIL: the refused deploy rewrote ${STATE_KEY}" >&2
  exit 1
fi
assert_gone "the refused deploy left its lock" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/${STACK}/${REGION}/lock.json"
echo "    OK: deploy --skip-assets refused with the remedy; function, state and lock untouched"

node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
if ! aws s3api head-object --bucket "${ASSET_BUCKET}" --key "${CODE_KEY}" >/dev/null 2>&1; then
  echo "FAIL: a plain deploy did not upload the deleted asset s3://${ASSET_BUCKET}/${CODE_KEY} again" >&2
  exit 1
fi
echo "    OK: the plain deploy uploaded the asset again and succeeded"
# Remove the marker this phase wrote, and only that version: IfMatch on the ETag of our own write.
# Where S3 refuses the condition, leave the done marker: it only makes deploys check again.
if GC_MARKER_DELETE_OUT=$(aws s3api delete-object --bucket "${STATE_BUCKET}" --key "${GC_MARKER_KEY}" \
  --if-match "${GC_MARKER_OWN_ETAG}" 2>&1); then
  echo "    removed the gc marker this phase wrote"
else
  echo "    left the gc marker in place (not ours any more, or no conditional delete): $(tail -1 <<<"${GC_MARKER_DELETE_OUT}")"
fi

echo "==> Phase 4: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

assert_gone "Lambda function ${FN_NAME} still exists after destroy" aws lambda get-function --function-name "${FN_NAME}" --region "${REGION}"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
if ! aws s3api head-object --bucket "${ASSET_BUCKET}" --key "${CODE_KEY}" >/dev/null 2>&1; then
  echo "FAIL: asset object s3://${ASSET_BUCKET}/${CODE_KEY} vanished on destroy (content-addressed storage must persist)" >&2
  exit 1
fi
echo "    OK: stack + state gone; content-addressed asset object persists (by design)"
LEFT_ROLES=$(aws iam list-roles --query "Roles[?contains(RoleName, '${STACK}')].RoleName" --output text)
if [ -n "${LEFT_ROLES}" ] && [ "${LEFT_ROLES}" != "None" ]; then
  echo "FAIL: a role of the stack (the failed FailingRole create or the function's role) survived destroy: ${LEFT_ROLES}" >&2
  exit 1
fi

echo "==> Phase 4b: cdkd bootstrap --destroy (names read from the marker, no --force)"
if ! MARKER_ROWS_BEFORE="$(s3_count_key_versions "${STATE_BUCKET}" "${MARKER_KEY}" all)"; then
  echo "FAIL: could not list object versions for s3://${STATE_BUCKET}/${MARKER_KEY}." >&2
  echo "      The post-teardown version assertion would be unverifiable, so failing here instead." >&2
  exit 1
fi
if [ "${MARKER_ROWS_BEFORE}" -lt 1 ]; then
  echo "FAIL: the bootstrap marker key holds ${MARKER_ROWS_BEFORE} version row(s) before the teardown," >&2
  echo "      so the assertion after it would certify a purge that had nothing to purge." >&2
  exit 1
fi
echo "    premise: marker key holds ${MARKER_ROWS_BEFORE} version row(s) before the teardown"

node "${LOCAL_DIST}" bootstrap --destroy --state-bucket "${STATE_BUCKET}" \
  --region "${REGION_UPPER}" --yes

assert_gone "custom asset bucket ${ASSET_BUCKET} still exists after bootstrap --destroy" aws s3api head-bucket --bucket "${ASSET_BUCKET}"
assert_gone "custom container repo ${CONTAINER_REPO} still exists after bootstrap --destroy" aws ecr describe-repositories --repository-names "${CONTAINER_REPO}" --region "${REGION}"
assert_gone "bootstrap marker ${MARKER_KEY} still exists after bootstrap --destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${MARKER_KEY}"

# head-object 404s on a delete marker alone. Expect all==1 (that marker); 0 rows would also mean
# never bootstrapped.
if ! MARKER_ROWS_AFTER="$(s3_count_key_versions "${STATE_BUCKET}" "${MARKER_KEY}" all)"; then
  echo "FAIL: could not list object versions for s3://${STATE_BUCKET}/${MARKER_KEY} after the teardown." >&2
  echo "      An unverified purge is not a verified purge - failing rather than assuming." >&2
  exit 1
fi
if ! MARKER_NONCURRENT_AFTER="$(s3_count_key_versions "${STATE_BUCKET}" "${MARKER_KEY}" noncurrent)"; then
  echo "FAIL: could not list noncurrent versions for s3://${STATE_BUCKET}/${MARKER_KEY}." >&2
  exit 1
fi
if [ "${MARKER_ROWS_AFTER}" -ne 1 ] || [ "${MARKER_NONCURRENT_AFTER}" -ne 0 ]; then
  echo "FAIL: after bootstrap --destroy the marker key holds ${MARKER_ROWS_AFTER} row(s)" >&2
  echo "      (${MARKER_NONCURRENT_AFTER} noncurrent); expected exactly 1 row, the current delete marker," >&2
  echo "      and 0 noncurrent. ${MARKER_ROWS_BEFORE} row(s) existed before the teardown, so the marker" >&2
  echo "      body was really there to be removed. Inspect with:" >&2
  echo "        aws s3api list-object-versions --bucket ${STATE_BUCKET} --prefix ${MARKER_KEY}" >&2
  exit 1
fi
echo "    OK: marker key down to 1 row (the current delete marker), 0 noncurrent (issue #2346 site 6)"

# Negative control: state.json history is never purged. Do not use lock.json, which is purged on
# release.
if ! STATE_NONCURRENT="$(s3_count_key_versions "${STATE_BUCKET}" "${STATE_KEY}" noncurrent)"; then
  echo "FAIL: could not list noncurrent versions for s3://${STATE_BUCKET}/${STATE_KEY}." >&2
  echo "      Without this count the marker assertion cannot be told apart from a purge-everything bug." >&2
  exit 1
fi
if [ "${STATE_NONCURRENT}" -lt 1 ]; then
  echo "FAIL: state.json has ${STATE_NONCURRENT} noncurrent version(s) after this fixture's deploy +" >&2
  echo "      destroy cycle. Either a purge is running on keys issue #2346 sites 1-3 exclude - which" >&2
  echo "      would destroy the state-recovery capability - or state is no longer written per deploy." >&2
  echo "      Both make the marker assertion meaningless." >&2
  exit 1
fi
echo "    OK: ${STATE_NONCURRENT} noncurrent state.json version(s) survive, as sites 1-3 intend"

# Expect exactly 1 row, the release's delete marker; 0 would also mean no lock was ever taken.
LOCK_KEY="cdkd/${STACK}/${REGION}/lock.json"
if ! LOCK_ALL="$(s3_count_key_versions "${STATE_BUCKET}" "${LOCK_KEY}" all)"; then
  echo "FAIL: could not list object versions for s3://${STATE_BUCKET}/${LOCK_KEY}." >&2
  echo "      An unverified purge is not a verified purge - failing rather than assuming." >&2
  exit 1
fi
if ! LOCK_NONCURRENT="$(s3_count_key_versions "${STATE_BUCKET}" "${LOCK_KEY}" noncurrent)"; then
  echo "FAIL: could not list noncurrent versions for s3://${STATE_BUCKET}/${LOCK_KEY}." >&2
  exit 1
fi
if [ "${LOCK_ALL}" -ne 1 ] || [ "${LOCK_NONCURRENT}" -ne 0 ]; then
  echo "FAIL: after this fixture's deploy + destroy cycle the lock key holds ${LOCK_ALL} row(s)" >&2
  echo "      (${LOCK_NONCURRENT} noncurrent); expected exactly 1 row, the current delete marker the" >&2
  echo "      last release wrote, and 0 noncurrent. Before issue #2346 site 5 this key was the" >&2
  echo "      fastest-growing object in the bucket (452 versions measured on one key). Inspect with:" >&2
  echo "        aws s3api list-object-versions --bucket ${STATE_BUCKET} --prefix ${LOCK_KEY}" >&2
  exit 1
fi
echo "    OK: lock key down to 1 row (the current delete marker), 0 noncurrent (issue #2346 site 5)"
echo "    OK: custom bucket gone, custom repo gone, marker gone — zero residue (teardown driven by an UPPER-cased --region, issue #1995)"

echo "[verify] PASS — custom-named asset storage bootstrap, publish-to-custom-bucket, gc dry-run/delete precision (incl. the ECR and S3 case-varied host arms and the bucket-name-exactness control), and marker-driven teardown all verified"
