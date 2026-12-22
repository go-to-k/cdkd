#!/usr/bin/env bash
# SAFETY NOTE: creates AND deletes the region's default-named asset storage; never run
# concurrently with anything that may create it in that region.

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

STACK="CdkdAssetBootstrapStack"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
MARKER_KEY="cdkd-bootstrap/${REGION}.json"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
ASSET_BUCKET="cdkd-assets-${ACCOUNT_ID}-${REGION}"
CONTAINER_REPO="cdkd-container-assets-${ACCOUNT_ID}-${REGION}"

XREGION_REGION=$([ "${REGION}" = "us-west-2" ] && echo "us-east-1" || echo "us-west-2")
XREGION_BUCKET=""

# Set to 1 only after the ownership guard passes: cleanup deletes asset storage only then.
STORAGE_OWNED=0

cleanup() {
  echo "==> Cleanup: dropping stack state/resources${1:+ (stack-scoped only)}"
  set +eu
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" --yes >/dev/null 2>&1
    node "${LOCAL_DIST}" events prune "${STACK}" --all --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" --yes >/dev/null 2>&1
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/" --recursive >/dev/null 2>&1 || true
  fi
  if [ "${1:-}" != "prerun" ] && [ "${STORAGE_OWNED}" = "1" ]; then
    if [ -n "${STATE_BUCKET:-}" ]; then
      aws s3 rm "s3://${STATE_BUCKET}/${MARKER_KEY}" >/dev/null 2>&1 || true
    fi
    aws s3 rb "s3://${ASSET_BUCKET}" --force >/dev/null 2>&1 || true
    aws ecr delete-repository --repository-name "${CONTAINER_REPO}" \
      --region "${REGION}" --force >/dev/null 2>&1 || true
  fi
  # Keep in this handler: a second `trap ... EXIT` would replace this one, not chain.
  if [ -n "${XREGION_BUCKET:-}" ]; then
    aws s3 rb "s3://${XREGION_BUCKET}" --force --region "${XREGION_REGION:-}" >/dev/null 2>&1 || true
  fi
  aws logs describe-log-groups --log-group-name-prefix "/aws/lambda/${STACK}" \
    --region "${REGION}" --query 'logGroups[].logGroupName' --output text 2>/dev/null |
    tr '\t' '\n' | while read -r lg; do
      [ -n "${lg}" ] && aws logs delete-log-group --log-group-name "${lg}" --region "${REGION}" >/dev/null 2>&1
    done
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

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  pnpm install --ignore-workspace --prefer-offline
fi

echo "==> Pre-run cleanup (stack-scoped only)"
cleanup prerun

if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${MARKER_KEY}"; then
  echo "FAIL: region ${REGION} already has a cdkd bootstrap marker (live asset storage)." >&2
  echo "      This fixture creates AND deletes the region's default-named storage;" >&2
  echo "      run it in a region without cdkd asset storage (e.g. AWS_REGION=us-west-2)." >&2
  echo "      If this is a leftover from a previous crashed run of this fixture, clean it" >&2
  echo "      up first: node dist/cli.js bootstrap --destroy --region ${REGION} --yes" >&2
  exit 1
fi
if ! gone_probe aws s3api head-bucket --bucket "${ASSET_BUCKET}" --region "${REGION}"; then
  echo "FAIL: asset bucket ${ASSET_BUCKET} already exists (no marker) — not this run's to delete." >&2
  echo "      Run in another region via AWS_REGION, or remove the bucket by hand once it is" >&2
  echo "      confirmed to be a leftover of this fixture." >&2
  exit 1
fi
if ! gone_probe aws ecr describe-repositories --repository-names "${CONTAINER_REPO}" --region "${REGION}"; then
  echo "FAIL: container repo ${CONTAINER_REPO} already exists (no marker) — not this run's to delete." >&2
  echo "      Run in another region via AWS_REGION, or remove the repo by hand once it is" >&2
  echo "      confirmed to be a leftover of this fixture." >&2
  exit 1
fi
STORAGE_OWNED=1

GC_NOTICE="may garbage-collect"

# --no-auto-asset-storage: otherwise a --yes deploy auto-creates the storage instead of using
# legacy mode.
echo "==> Phase 1: deploy without marker (legacy mode expected)"
DEPLOY_OUT=$(node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --no-auto-asset-storage \
  --yes 2>&1)
echo "${DEPLOY_OUT}" | tail -3

if ! grep -qF "${GC_NOTICE}" <<<"${DEPLOY_OUT}"; then
  echo "FAIL: legacy-mode deploy did not print the 'cdk gc' hazard info line" >&2
  exit 1
fi
NOTICE_COUNT=$(echo "${DEPLOY_OUT}" | grep -cF "${GC_NOTICE}")
if [ "${NOTICE_COUNT}" != "1" ]; then
  echo "FAIL: expected exactly 1 gc-hazard info line, got ${NOTICE_COUNT}" >&2
  exit 1
fi
echo "    OK: legacy mode printed the gc-hazard notice exactly once"

# Must run before phase 2: once REGION has a marker, a differing name fails before the bucket is
# probed.
echo "==> Phase 1b: --asset-bucket naming a bucket we own in ${XREGION_REGION}"
XREGION_BUCKET="cdkd-2240-xregion-${ACCOUNT_ID}-$(date +%s)"
# us-east-1 rejects a LocationConstraint (InvalidLocationConstraint), so omit it there.
if [ "${XREGION_REGION}" = "us-east-1" ]; then
  aws s3api create-bucket --bucket "${XREGION_BUCKET}" --region "${XREGION_REGION}" >/dev/null
else
  aws s3api create-bucket --bucket "${XREGION_BUCKET}" --region "${XREGION_REGION}" \
    --create-bucket-configuration "LocationConstraint=${XREGION_REGION}" >/dev/null
fi

# `--output text` renders the us-east-1 LocationConstraint (empty) as `None`.
XREGION_RAW=$(aws s3api get-bucket-location --bucket "${XREGION_BUCKET}" \
  --query 'LocationConstraint' --output text)
case "${XREGION_RAW}" in
  None | '' | null) XREGION_ACTUAL="us-east-1" ;;
  EU) XREGION_ACTUAL="eu-west-1" ;;
  *) XREGION_ACTUAL="${XREGION_RAW}" ;;
esac
if [ "${XREGION_ACTUAL}" != "${XREGION_REGION}" ]; then
  echo "FAIL: scratch bucket landed in '${XREGION_ACTUAL}' (raw '${XREGION_RAW}'), expected ${XREGION_REGION}" >&2
  exit 1
fi

set +e
XREGION_OUT=$(node "${LOCAL_DIST}" bootstrap --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --asset-bucket "${XREGION_BUCKET}" 2>&1)
XREGION_RC=$?
set -e

if [ "${XREGION_RC}" -eq 0 ]; then
  echo "FAIL: bootstrap ADOPTED a bucket in ${XREGION_REGION}; output:" >&2
  printf '%s\n' "${XREGION_OUT}" >&2
  exit 1
fi

if ! grep -q "resolves to a bucket in ${XREGION_REGION}" <<<"${XREGION_OUT}"; then
  echo "FAIL: refusal does not name the bucket's region (${XREGION_REGION}); output:" >&2
  printf '%s\n' "${XREGION_OUT}" >&2
  exit 1
fi
if ! grep -q "targets ${REGION}" <<<"${XREGION_OUT}"; then
  echo "FAIL: refusal does not name the target region (${REGION}); output:" >&2
  printf '%s\n' "${XREGION_OUT}" >&2
  exit 1
fi
if grep -q 'please report it' <<<"${XREGION_OUT}"; then
  echo "FAIL: still emitting the pre-fix 301 wording; output:" >&2
  printf '%s\n' "${XREGION_OUT}" >&2
  exit 1
fi

assert_gone "refused bootstrap still wrote marker ${MARKER_KEY}" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${MARKER_KEY}"
XREGION_POLICY_OUT=$(aws s3api get-bucket-policy --bucket "${XREGION_BUCKET}" \
  --region "${XREGION_REGION}" 2>&1) && {
  echo "FAIL: this region's bucket policy was applied to ${XREGION_BUCKET} in ${XREGION_REGION}" >&2
  printf '%s\n' "${XREGION_POLICY_OUT}" >&2
  exit 1
}
if ! grep -q 'NoSuchBucketPolicy' <<<"${XREGION_POLICY_OUT}"; then
  echo "FAIL: undetermined bucket-policy probe on ${XREGION_BUCKET}: ${XREGION_POLICY_OUT}" >&2
  exit 1
fi
echo "    OK: refused by naming both regions; no marker, no policy on the foreign bucket"

aws s3 rb "s3://${XREGION_BUCKET}" --force --region "${XREGION_REGION}" >/dev/null
XREGION_BUCKET=""

echo "==> Phase 2: cdkd bootstrap (creates asset bucket + ECR repo + marker)"
node "${LOCAL_DIST}" bootstrap --state-bucket "${STATE_BUCKET}" --region "${REGION}"

MARKER=$(aws s3 cp "s3://${STATE_BUCKET}/${MARKER_KEY}" - 2>/dev/null)
if [ -z "${MARKER}" ]; then
  echo "FAIL: bootstrap marker missing at s3://${STATE_BUCKET}/${MARKER_KEY}" >&2
  exit 1
fi
if [ "$(echo "${MARKER}" | jq -r '.assetBucket')" != "${ASSET_BUCKET}" ] ||
  [ "$(echo "${MARKER}" | jq -r '.containerRepo')" != "${CONTAINER_REPO}" ] ||
  [ "$(echo "${MARKER}" | jq -r '.assetSupportVersion')" != "1" ]; then
  echo "FAIL: marker body unexpected: ${MARKER}" >&2
  exit 1
fi
echo "    OK: marker present with expected assetBucket/containerRepo/version"

ENC=$(aws s3api get-bucket-encryption --bucket "${ASSET_BUCKET}" \
  --query 'ServerSideEncryptionConfiguration.Rules[0].ApplyServerSideEncryptionByDefault.SSEAlgorithm' --output text)
if [ "${ENC}" != "AES256" ]; then
  echo "FAIL: asset bucket encryption is '${ENC}', expected AES256" >&2
  exit 1
fi
VERSIONING=$(aws s3api get-bucket-versioning --bucket "${ASSET_BUCKET}" --query 'Status' --output text)
if [ "${VERSIONING}" != "None" ] && [ -n "${VERSIONING}" ] && [ "${VERSIONING}" != "null" ]; then
  echo "FAIL: asset bucket versioning is '${VERSIONING}', expected disabled" >&2
  exit 1
fi
if ! aws s3api get-bucket-policy --bucket "${ASSET_BUCKET}" --query 'Policy' --output text | grep -q 'DenyExternalAccess'; then
  echo "FAIL: asset bucket policy lacks DenyExternalAccess" >&2
  exit 1
fi
PAB=$(aws s3api get-public-access-block --bucket "${ASSET_BUCKET}" \
  --query 'PublicAccessBlockConfiguration.BlockPublicPolicy' --output text)
if [ "${PAB}" != "True" ]; then
  echo "FAIL: asset bucket public access block not enabled (BlockPublicPolicy=${PAB})" >&2
  exit 1
fi
MUTABILITY=$(aws ecr describe-repositories --repository-names "${CONTAINER_REPO}" \
  --region "${REGION}" --query 'repositories[0].imageTagMutability' --output text)
if [ "${MUTABILITY}" != "IMMUTABLE" ]; then
  echo "FAIL: container repo imageTagMutability is '${MUTABILITY}', expected IMMUTABLE" >&2
  exit 1
fi
echo "    OK: asset bucket (AES256, no versioning, PAB, deny-external) + repo (IMMUTABLE)"

INFO=$(node "${LOCAL_DIST}" state info --state-bucket "${STATE_BUCKET}" --json)
if [ "$(echo "${INFO}" | jq -r --arg r "${REGION}" '[.assetStorage[] | select(.region == $r)] | length')" != "1" ]; then
  echo "FAIL: state info --json does not list ${REGION} in assetStorage: ${INFO}" >&2
  exit 1
fi
echo "    OK: state info --json lists ${REGION} in assetStorage"

echo "==> Phase 2b: re-run bootstrap (idempotent)"
node "${LOCAL_DIST}" bootstrap --state-bucket "${STATE_BUCKET}" --region "${REGION}" >/dev/null
echo "    OK: re-run bootstrap succeeded"

echo "==> Phase 3: deploy with marker (cdkd-assets mode expected)"
DEPLOY_OUT=$(node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes 2>&1)
echo "${DEPLOY_OUT}" | tail -3

if grep -qF "${GC_NOTICE}" <<<"${DEPLOY_OUT}"; then
  echo "FAIL: cdkd-assets mode deploy still printed the legacy gc-hazard line" >&2
  exit 1
fi
echo "    OK: cdkd-assets mode deploy succeeded with no legacy notice"

echo "==> Phase 4: delete container repo, expect deploy hard error"
aws ecr delete-repository --repository-name "${CONTAINER_REPO}" --region "${REGION}" --force >/dev/null

set +e
DEPLOY_OUT=$(node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes 2>&1)
DEPLOY_RC=$?
set -e
if [ "${DEPLOY_RC}" -eq 0 ]; then
  echo "FAIL: deploy succeeded although the container repo named by the marker is deleted" >&2
  exit 1
fi
if ! grep -qF "${CONTAINER_REPO}" <<<"${DEPLOY_OUT}"; then
  echo "FAIL: hard error does not name the missing repo. Output tail:" >&2
  echo "${DEPLOY_OUT}" | tail -5 >&2
  exit 1
fi
if ! grep -qF "cdkd bootstrap" <<<"${DEPLOY_OUT}"; then
  echo "FAIL: hard error does not point at the 'cdkd bootstrap' fix" >&2
  exit 1
fi
echo "    OK: deploy hard-errored naming the missing repo + re-bootstrap fix"

echo "==> Phase 5: destroy (state-driven, unaffected by asset mode)"
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

assert_gone "state file still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state file is gone"

echo ""
echo "==> asset-bootstrap test passed (legacy notice, bootstrap resources+marker, cdkd-assets detection, deleted-resource hard error, clean destroy)"
