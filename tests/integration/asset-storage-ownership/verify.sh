#!/usr/bin/env bash
# SAFETY NOTE: creates AND deletes the region's default-named asset storage; never run
# concurrently with anything that may create it in that region. Needs docker (one image push).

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

STACK="CdkdAssetStorageOwnershipStack"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
MARKER_KEY="cdkd-bootstrap/${REGION}.json"

LOCAL_DIST="${PWD}/../../../dist/cli.js"
# The last release before the ownership tag: it bootstraps untagged storage and markers without
# the *Tagged fields, the shape every existing user has.
OLD_CDKD_VERSION="0.386.2"

ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
ASSET_BUCKET="cdkd-assets-${ACCOUNT_ID}-${REGION}"
CONTAINER_REPO="cdkd-container-assets-${ACCOUNT_ID}-${REGION}"

RUN_ID="$(date +%s)"
CUSTOM_BUCKET="cdkd-own-integ-${ACCOUNT_ID}-${RUN_ID}"
CUSTOM_REPO="cdkd-own-integ/${RUN_ID}"
UNMANAGED_BUCKET="cdkd-own-integ-pre-${ACCOUNT_ID}-${RUN_ID}"
UNMANAGED_REPO="cdkd-own-integ-pre/${RUN_ID}"
# A CDK bootstrap shape under a qualifier no `cdk bootstrap` uses, so a regressed refusal cannot
# reach a real CDKToolkit bucket.
CDK_SHAPED_BUCKET="cdk-ownint9-assets-${ACCOUNT_ID}-${REGION}"
CDK_SHAPED_REPO="cdk-ownint9-container-assets-${ACCOUNT_ID}-${REGION}"
# The same shape under another unused qualifier, owned by this run's own CloudFormation stack.
CFN_STACK="CdkdOwnershipIntegCfnOwned${RUN_ID}"
CFN_BUCKET="cdk-ownint8-assets-${ACCOUNT_ID}-${REGION}"
GARBAGE_KEY="ownership-integ-garbage.bin"
KEEP_KEY="ownership-integ-keep-me.txt"
OWNER_TAG_KEY="cdkd:asset-storage"

ECR_HOST="${ACCOUNT_ID}.dkr.ecr.${REGION}.amazonaws.com"
SEED_IMAGE="public.ecr.aws/docker/library/busybox:uclibc"
GARBAGE_TAG="ownership-integ-garbage"
PUSHED_REFS=()

if [ "${#UNMANAGED_BUCKET}" -gt 63 ]; then
  echo "FAIL: computed bucket name '${UNMANAGED_BUCKET}' exceeds 63 chars" >&2
  exit 1
fi

# Set to 1 only after the ownership guard passes: cleanup deletes the default-named storage only
# then. The run-unique names are always this run's.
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
  for ref in "${PUSHED_REFS[@]+"${PUSHED_REFS[@]}"}"; do
    docker rmi "${ref}" >/dev/null 2>&1
  done
  # Everything this run creates is created after the guard.
  if [ "${1:-}" != "prerun" ] && [ "${STORAGE_OWNED}" = "1" ]; then
    # The CDK-shaped names are asserted absent before this run creates them.
    for b in "${CUSTOM_BUCKET}" "${UNMANAGED_BUCKET}" "${CDK_SHAPED_BUCKET}"; do
      aws s3 rb "s3://${b}" --force --region "${REGION}" >/dev/null 2>&1 || true
    done
    if [ "${CFN_STACK_CREATED:-0}" = "1" ]; then
      aws s3 rm "s3://${CFN_BUCKET}" --recursive --region "${REGION}" >/dev/null 2>&1
      aws cloudformation delete-stack --stack-name "${CFN_STACK}" --region "${REGION}" >/dev/null 2>&1
      aws cloudformation wait stack-delete-complete --stack-name "${CFN_STACK}" \
        --region "${REGION}" >/dev/null 2>&1
    fi
    for r in "${CUSTOM_REPO}" "${UNMANAGED_REPO}" "${CDK_SHAPED_REPO}"; do
      aws ecr delete-repository --repository-name "${r}" --region "${REGION}" --force >/dev/null 2>&1 || true
    done
    if [ -n "${STATE_BUCKET:-}" ]; then
      aws s3 rm "s3://${STATE_BUCKET}/${MARKER_KEY}" >/dev/null 2>&1 || true
    fi
    aws s3 rb "s3://${ASSET_BUCKET}" --force --region "${REGION}" >/dev/null 2>&1 || true
    aws ecr delete-repository --repository-name "${CONTAINER_REPO}" \
      --region "${REGION}" --force >/dev/null 2>&1 || true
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
  exit 1
fi
if ! gone_probe aws s3api head-bucket --bucket "${ASSET_BUCKET}" --region "${REGION}"; then
  echo "FAIL: asset bucket ${ASSET_BUCKET} already exists (no marker) — not this run's to delete." >&2
  exit 1
fi
if ! gone_probe aws ecr describe-repositories --repository-names "${CONTAINER_REPO}" --region "${REGION}"; then
  echo "FAIL: container repo ${CONTAINER_REPO} already exists (no marker) — not this run's to delete." >&2
  exit 1
fi
STORAGE_OWNED=1

if ! docker info >/dev/null 2>&1; then
  echo "FAIL: docker is required (one image is pushed for gc to collect) but unavailable" >&2
  exit 1
fi

old_cdkd() {
  npx -y --package "@cdkd/cli@${OLD_CDKD_VERSION}" cdkd "$@"
}

# Prints the bucket's value for tag $2, empty when the bucket has no such tag.
bucket_tag() {
  local out
  if out=$(aws s3api get-bucket-tagging --bucket "$1" --region "${REGION}" --output json 2>&1); then
    jq -r --arg k "$2" '(.TagSet // [])[] | select(.Key == $k) | .Value' <<<"${out}" || return 1
    return 0
  fi
  if grep -q 'NoSuchTagSet' <<<"${out}"; then
    return 0
  fi
  echo "FAIL: get-bucket-tagging $1 failed: ${out}" >&2
  return 1
}

repo_arn() {
  aws ecr describe-repositories --repository-names "$1" --region "${REGION}" \
    --query 'repositories[0].repositoryArn' --output text
}

# Prints the repository's value for tag $2, empty when it has no such tag.
repo_tag() {
  local arn out
  arn=$(repo_arn "$1") || return 1
  out=$(aws ecr list-tags-for-resource --resource-arn "${arn}" --region "${REGION}" --output json) || return 1
  [ -n "${out}" ] || out='{}'
  jq -r --arg k "$2" '(.tags // [])[] | select(.Key == $k) | .Value' <<<"${out}" || return 1
}

count_objects() { # usage: count_objects <bucket>
  local out
  out=$(aws s3api list-objects-v2 --bucket "$1" --region "${REGION}" --output json) || return 1
  [ -n "${out}" ] || out='{}'
  jq '(.Contents // []) | length' <<<"${out}" || return 1
}

expect_tag() { # usage: expect_tag <bucket|repo> <name> <key> <expected value or empty>
  local got
  if [ "$1" = "bucket" ]; then
    got=$(bucket_tag "$2" "$3") || exit 1
  else
    got=$(repo_tag "$2" "$3") || exit 1
  fi
  if [ "${got}" != "$4" ]; then
    echo "FAIL: $1 $2 tag $3 is '${got}', expected '$4'" >&2
    exit 1
  fi
}

read_marker() {
  aws s3 cp "s3://${STATE_BUCKET}/${MARKER_KEY}" - 2>/dev/null
}

expect_marker() { # usage: expect_marker <bucket> <repo> <both *Tagged fields: true|absent>
  local marker
  if ! marker=$(read_marker) || [ -z "${marker}" ]; then
    echo "FAIL: bootstrap marker missing at s3://${STATE_BUCKET}/${MARKER_KEY}" >&2
    exit 1
  fi
  if [ "$(jq -r '.assetBucket' <<<"${marker}")" != "$1" ] ||
    [ "$(jq -r '.containerRepo' <<<"${marker}")" != "$2" ] ||
    [ "$(jq -r '.assetBucketTagged // "absent"' <<<"${marker}")" != "$3" ] ||
    [ "$(jq -r '.containerRepoTagged // "absent"' <<<"${marker}")" != "$3" ]; then
    echo "FAIL: marker body unexpected (want $1 / $2 / *Tagged=$3): ${marker}" >&2
    exit 1
  fi
}

push_garbage_image() { # $1 = repository
  local ref="${ECR_HOST}/$1:${GARBAGE_TAG}"
  aws ecr get-login-password --region "${REGION}" |
    docker login --username AWS --password-stdin "${ECR_HOST}" >/dev/null 2>&1 || return 1
  docker pull -q "${SEED_IMAGE}" >/dev/null || return 1
  docker tag "${SEED_IMAGE}" "${ref}" || return 1
  PUSHED_REFS+=("${ref}")
  docker push -q "${ref}" >/dev/null || return 1
}

run_refused() { # usage: run_refused <expected substring> <cdkd args...>; prints the output
  local want="$1" out rc
  shift
  set +e
  out=$(node "${LOCAL_DIST}" "$@" 2>&1)
  rc=$?
  set -e
  if [ "${rc}" -eq 0 ]; then
    echo "FAIL: 'cdkd $*' succeeded; expected a refusal. Output:" >&2
    printf '%s\n' "${out}" >&2
    exit 1
  fi
  # A reworded refusal fails here rather than passing: the match is required, never optional.
  if ! grep -qF "${want}" <<<"${out}"; then
    echo "FAIL: 'cdkd $*' failed without '${want}'. Output:" >&2
    printf '%s\n' "${out}" >&2
    exit 1
  fi
}

# Storage bootstrapped by the previous release keeps working with this checkout: deploy, gc and
# bootstrap --destroy need no action, and the next bootstrap tags it.
upgrade_arm() { # usage: upgrade_arm <label> <bucket> <repo> [old bootstrap flags...]
  local label="$1" bucket="$2" repo="$3" objects
  shift 3

  echo "==> [${label}] U1: bootstrap with cdkd ${OLD_CDKD_VERSION}"
  old_cdkd bootstrap --state-bucket "${STATE_BUCKET}" --region "${REGION}" "$@"
  expect_marker "${bucket}" "${repo}" absent
  expect_tag bucket "${bucket}" "${OWNER_TAG_KEY}" ""
  expect_tag repo "${repo}" "${OWNER_TAG_KEY}" ""
  # A tag of the user's own, which the re-bootstrap in U4 must keep.
  aws s3api put-bucket-tagging --bucket "${bucket}" --region "${REGION}" \
    --tagging 'TagSet=[{Key=integ-owner,Value=kept}]'
  aws ecr tag-resource --resource-arn "$(repo_arn "${repo}")" --region "${REGION}" \
    --tags Key=integ-owner,Value=kept
  echo "    OK: legacy marker (no assetBucketTagged), untagged storage"

  echo "==> [${label}] U2: deploy with this checkout"
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
  objects=$(count_objects "${bucket}") || exit 1
  if [ "${objects}" -lt 1 ]; then
    echo "FAIL: the deploy published nothing into ${bucket}" >&2
    exit 1
  fi
  # The deploy path reads and writes no tag: the bucket still has only the user's.
  expect_tag bucket "${bucket}" "${OWNER_TAG_KEY}" ""
  echo "    OK: deploy published ${objects} object(s) into the legacy storage and tagged nothing"

  echo "==> [${label}] U3: gc collects the legacy storage as before"
  printf 'unreferenced garbage for the ownership integ\n' |
    aws s3 cp - "s3://${bucket}/${GARBAGE_KEY}" --region "${REGION}"
  push_garbage_image "${repo}"
  sleep 5
  node "${LOCAL_DIST}" gc --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
    --older-than 0.0002h --yes
  assert_gone "gc left the garbage object in ${bucket}" \
    aws s3api head-object --bucket "${bucket}" --key "${GARBAGE_KEY}" --region "${REGION}"
  assert_gone "gc left the garbage image in ${repo}" \
    aws ecr describe-images --repository-name "${repo}" --image-ids "imageTag=${GARBAGE_TAG}" --region "${REGION}"
  objects=$(count_objects "${bucket}") || exit 1
  if [ "${objects}" -lt 1 ]; then
    echo "FAIL: gc deleted the deployed stack's asset from ${bucket}" >&2
    exit 1
  fi
  echo "    OK: gc deleted the planted object and image, kept the deployed asset"

  echo "==> [${label}] U4: re-bootstrap with this checkout tags the storage"
  node "${LOCAL_DIST}" bootstrap --state-bucket "${STATE_BUCKET}" --region "${REGION}"
  expect_tag bucket "${bucket}" "${OWNER_TAG_KEY}" "true"
  expect_tag bucket "${bucket}" "integ-owner" "kept"
  expect_tag repo "${repo}" "${OWNER_TAG_KEY}" "true"
  expect_tag repo "${repo}" "integ-owner" "kept"
  # Still trusted by the record, so a gc role without s3:GetBucketTagging keeps working.
  expect_marker "${bucket}" "${repo}" absent
  echo "    OK: ownership tag added, the user's tags kept, marker still grandfathered"

  echo "==> [${label}] U5: destroy the stack, then bootstrap --destroy"
  node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
  node "${LOCAL_DIST}" bootstrap --destroy --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
  assert_gone "bootstrap --destroy left ${bucket}" aws s3api head-bucket --bucket "${bucket}" --region "${REGION}"
  assert_gone "bootstrap --destroy left ${repo}" aws ecr describe-repositories --repository-names "${repo}" --region "${REGION}"
  assert_gone "bootstrap --destroy left the marker" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${MARKER_KEY}"
  echo "    OK: legacy storage torn down"
}

upgrade_arm custom-names "${CUSTOM_BUCKET}" "${CUSTOM_REPO}" \
  --asset-bucket "${CUSTOM_BUCKET}" --container-repo "${CUSTOM_REPO}"
upgrade_arm default-names "${ASSET_BUCKET}" "${CONTAINER_REPO}"

echo "==> A1: an untagged bucket no marker names is refused"
if [ "${REGION}" = "us-east-1" ]; then
  aws s3api create-bucket --bucket "${UNMANAGED_BUCKET}" --region "${REGION}" >/dev/null
else
  aws s3api create-bucket --bucket "${UNMANAGED_BUCKET}" --region "${REGION}" \
    --create-bucket-configuration "LocationConstraint=${REGION}" >/dev/null
fi
printf 'not cdkd assets\n' | aws s3 cp - "s3://${UNMANAGED_BUCKET}/${KEEP_KEY}" --region "${REGION}"
run_refused "Refusing to adopt it" bootstrap --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --asset-bucket "${UNMANAGED_BUCKET}" --container-repo "${UNMANAGED_REPO}"
assert_gone "a refused bootstrap wrote the marker" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${MARKER_KEY}"
assert_gone "a refused bootstrap created ${UNMANAGED_REPO}" \
  aws ecr describe-repositories --repository-names "${UNMANAGED_REPO}" --region "${REGION}"
aws s3api head-object --bucket "${UNMANAGED_BUCKET}" --key "${KEEP_KEY}" --region "${REGION}" >/dev/null
expect_tag bucket "${UNMANAGED_BUCKET}" "${OWNER_TAG_KEY}" ""
echo "    OK: refused before any change; the bucket and its object are intact"

echo "==> A2: --adopt-existing-asset-storage adopts and tags it"
node "${LOCAL_DIST}" bootstrap --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --asset-bucket "${UNMANAGED_BUCKET}" --container-repo "${UNMANAGED_REPO}" \
  --adopt-existing-asset-storage
expect_tag bucket "${UNMANAGED_BUCKET}" "${OWNER_TAG_KEY}" "true"
expect_tag repo "${UNMANAGED_REPO}" "${OWNER_TAG_KEY}" "true"
expect_marker "${UNMANAGED_BUCKET}" "${UNMANAGED_REPO}" true
sleep 5
GC_PLAN=$(node "${LOCAL_DIST}" gc --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --older-than 0.0002h --dry-run 2>&1)
if ! grep -qF "${KEEP_KEY}" <<<"${GC_PLAN}"; then
  echo "FAIL: gc --dry-run on the tag-verified storage did not plan ${KEEP_KEY}. Output:" >&2
  printf '%s\n' "${GC_PLAN}" >&2
  exit 1
fi
echo "    OK: adopted and tagged; gc reads the tag and plans the bucket's objects"

echo "==> A3: once the tag is gone, gc and bootstrap --destroy refuse"
aws s3api delete-bucket-tagging --bucket "${UNMANAGED_BUCKET}" --region "${REGION}"
run_refused "no longer carries the cdkd:asset-storage=true tag" gc --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --older-than 0.0002h --yes
run_refused "no longer carries the cdkd:asset-storage=true tag" bootstrap --destroy \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
aws s3api head-object --bucket "${UNMANAGED_BUCKET}" --key "${KEEP_KEY}" --region "${REGION}" >/dev/null
# A plain re-bootstrap does not take it back either: the marker claims a tag that is gone.
run_refused "no longer carries the cdkd:asset-storage=true tag" bootstrap \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}"
echo "    OK: gc, bootstrap --destroy and a plain re-bootstrap refused; the object is intact"

echo "==> A3b: the same for a repository that lost its tag"
node "${LOCAL_DIST}" bootstrap --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --adopt-existing-asset-storage
aws ecr untag-resource --resource-arn "$(repo_arn "${UNMANAGED_REPO}")" --region "${REGION}" \
  --tag-keys "${OWNER_TAG_KEY}"
run_refused "no longer carries the cdkd:asset-storage=true tag" gc --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --older-than 0.0002h --yes
aws s3api head-object --bucket "${UNMANAGED_BUCKET}" --key "${KEEP_KEY}" --region "${REGION}" >/dev/null
echo "    OK: gc refused; nothing deleted"

echo "==> A4: re-adopt, then tear the adopted storage down"
node "${LOCAL_DIST}" bootstrap --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --adopt-existing-asset-storage
node "${LOCAL_DIST}" bootstrap --destroy --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_gone "bootstrap --destroy left ${UNMANAGED_BUCKET}" \
  aws s3api head-bucket --bucket "${UNMANAGED_BUCKET}" --region "${REGION}"
assert_gone "bootstrap --destroy left ${UNMANAGED_REPO}" \
  aws ecr describe-repositories --repository-names "${UNMANAGED_REPO}" --region "${REGION}"
assert_gone "bootstrap --destroy left the marker" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${MARKER_KEY}"
echo "    OK: adopted storage torn down"

echo "==> C1: CDK bootstrap names are refused, flag or not"
assert_gone "premise: ${CDK_SHAPED_BUCKET} must not exist" \
  aws s3api head-bucket --bucket "${CDK_SHAPED_BUCKET}" --region "${REGION}"
run_refused "has the shape of AWS CDK bootstrap storage" bootstrap --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --asset-bucket "${CDK_SHAPED_BUCKET}"
run_refused "has the shape of AWS CDK bootstrap storage" bootstrap --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --asset-bucket "${CDK_SHAPED_BUCKET}" --adopt-existing-asset-storage
assert_gone "a refused bootstrap wrote the marker" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${MARKER_KEY}"
assert_gone "a refused bootstrap created ${CDK_SHAPED_BUCKET}" \
  aws s3api head-bucket --bucket "${CDK_SHAPED_BUCKET}" --region "${REGION}"
echo "    OK: refused; no marker written, no bucket created"

# An earlier cdkd accepted a CDK-shaped custom name; such storage, which no CloudFormation stack
# owns, keeps working exactly as before.
echo "==> C2a: CDK-shaped storage an earlier cdkd created works as before"
assert_gone "premise: ${CDK_SHAPED_REPO} must not exist" \
  aws ecr describe-repositories --repository-names "${CDK_SHAPED_REPO}" --region "${REGION}"
upgrade_arm cdk-shaped-names "${CDK_SHAPED_BUCKET}" "${CDK_SHAPED_REPO}" \
  --asset-bucket "${CDK_SHAPED_BUCKET}" --container-repo "${CDK_SHAPED_REPO}"

echo "==> C2b: a legacy marker naming a CloudFormation-owned bucket is refused by gc and bootstrap --destroy"
assert_gone "premise: ${CFN_BUCKET} must not exist" \
  aws s3api head-bucket --bucket "${CFN_BUCKET}" --region "${REGION}"
CFN_STACK_CREATED=1
aws cloudformation deploy --stack-name "${CFN_STACK}" --region "${REGION}" \
  --template-file cfn-owned-bucket.yaml --parameter-overrides "BucketName=${CFN_BUCKET}" >/dev/null
printf 'a CloudFormation-owned object\n' | aws s3 cp - "s3://${CFN_BUCKET}/${KEEP_KEY}" --region "${REGION}"
printf '{"assetBucket":"%s","containerRepo":"%s","assetSupportVersion":1,"createdAt":""}\n' \
  "${CFN_BUCKET}" "${CUSTOM_REPO}" |
  aws s3 cp - "s3://${STATE_BUCKET}/${MARKER_KEY}"
sleep 5
run_refused "names storage a CloudFormation stack owns" gc --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --older-than 0.0002h --yes
run_refused "names storage a CloudFormation stack owns" bootstrap --destroy \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
run_refused "names storage a CloudFormation stack owns" bootstrap \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}"
aws s3api head-object --bucket "${CFN_BUCKET}" --key "${KEEP_KEY}" --region "${REGION}" >/dev/null
aws s3api head-object --bucket "${STATE_BUCKET}" --key "${MARKER_KEY}" >/dev/null
aws s3 rm "s3://${STATE_BUCKET}/${MARKER_KEY}" >/dev/null
aws s3 rm "s3://${CFN_BUCKET}" --recursive --region "${REGION}" >/dev/null
aws cloudformation delete-stack --stack-name "${CFN_STACK}" --region "${REGION}"
aws cloudformation wait stack-delete-complete --stack-name "${CFN_STACK}" --region "${REGION}"
CFN_STACK_CREATED=0
assert_gone "the CloudFormation-owned bucket survived its stack's delete" \
  aws s3api head-bucket --bucket "${CFN_BUCKET}" --region "${REGION}"
echo "    OK: gc, --destroy and bootstrap refused; the stack's bucket and object were left intact"

trap - EXIT INT TERM
cleanup
echo ""
echo "==> asset-storage-ownership test passed (legacy custom, default and CDK-shaped storage upgraded transparently, unowned bucket refused then adopted by flag, tag loss refused, new CDK names and CloudFormation-owned storage refused)"
