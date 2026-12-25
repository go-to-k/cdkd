#!/usr/bin/env bash
# Uses three state buckets of its own, named for this run; never touches STATE_BUCKET's contents.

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

STACK="CdkdStateBucketOwnershipStack"
REGION="${AWS_REGION:-us-east-1}"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
# The last release before state-bucket ownership: its buckets are untagged.
OLD_CDKD_VERSION="0.388.0"
CUSTOM_PREFIX="sbo-team"
FOREIGN_KEY="team-notes/keep-me.txt"
OWNER_TAG_KEY="cdkd:state-bucket"

ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
RUN_ID="$(date +%s)"
NEW_BUCKET="cdkd-sbo-new-${ACCOUNT_ID}-${RUN_ID}"
OLD_BUCKET="cdkd-sbo-old-${ACCOUNT_ID}-${RUN_ID}"
FOREIGN_BUCKET="cdkd-sbo-foreign-${ACCOUNT_ID}-${RUN_ID}"

# Empties and deletes one of this run's buckets, every version included. The name guard keeps a
# widened argument from reaching any other bucket.
drop_run_bucket() { (
  set +eu
  local b="$1" out batch n pass
  case "${b}" in
    cdkd-sbo-new-?*-"${RUN_ID}" | cdkd-sbo-old-?*-"${RUN_ID}" | cdkd-sbo-foreign-?*-"${RUN_ID}") ;;
    *)
      echo "WARN: teardown sweep refused: '${b}' is not one of this run's buckets" >&2
      return 0
      ;;
  esac
  for pass in 1 2 3 4 5 6 7 8 9 10; do
    out=$(aws s3api list-object-versions --bucket "${b}" --region "${REGION}" --output json 2>/dev/null) || break
    [ -n "${out}" ] || out='{}'
    batch=$(jq -c '{Objects: ([.Versions[]?, .DeleteMarkers[]?] | map({Key, VersionId}) | .[:1000]), Quiet: true}' <<<"${out}")
    n=$(jq '.Objects | length' <<<"${batch}")
    [ "${n}" -gt 0 ] || break
    aws s3api delete-objects --bucket "${b}" --region "${REGION}" --delete "${batch}" >/dev/null 2>&1
  done
  aws s3api delete-bucket --bucket "${b}" --region "${REGION}" >/dev/null 2>&1
  return 0
) }

cleanup() {
  echo "==> Cleanup: this run's stack records and state buckets"
  set +eu
  if [ -x "${LOCAL_DIST}" ]; then
    for b in "${OLD_BUCKET}" "${NEW_BUCKET}"; do
      for p in cdkd "${CUSTOM_PREFIX}"; do
        node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${b}" --state-prefix "${p}" \
          --region "${REGION}" --yes >/dev/null 2>&1
      done
    done
  fi
  for b in "${NEW_BUCKET}" "${OLD_BUCKET}" "${FOREIGN_BUCKET}"; do
    drop_run_bucket "${b}"
  done
  set -eu
}

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: local binary not built at ${LOCAL_DIST} - run 'vp run build' from repo root first" >&2
  exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  pnpm install --ignore-workspace --prefer-offline
fi

old_cdkd() {
  npx -y --package "@cdkd/cli@${OLD_CDKD_VERSION}" cdkd "$@"
}

# Prints the bucket's value for tag $2, empty when it has no such tag.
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

expect_tag() { # usage: expect_tag <bucket> <expected value or empty>
  local got
  got=$(bucket_tag "$1" "${OWNER_TAG_KEY}") || exit 1
  if [ "${got}" != "$2" ]; then
    echo "FAIL: bucket $1 tag ${OWNER_TAG_KEY} is '${got}', expected '$2'" >&2
    exit 1
  fi
}

# True when the bucket has a bucket policy; fails on any other read error.
has_policy() {
  local out
  if out=$(aws s3api get-bucket-policy --bucket "$1" --region "${REGION}" 2>&1); then
    return 0
  fi
  if grep -q 'NoSuchBucketPolicy' <<<"${out}"; then
    return 1
  fi
  echo "FAIL: get-bucket-policy $1 failed: ${out}" >&2
  exit 1
}

run_refused() { # usage: run_refused <expected substring> <cdkd args...>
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

deploy_and_destroy() { # usage: deploy_and_destroy <bucket> <state prefix>
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "$1" --state-prefix "$2" \
    --region "${REGION}" --no-auto-asset-storage --yes
  node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "$1" --state-prefix "$2" \
    --region "${REGION}" --yes
}

echo "==> N1: a state bucket cdkd creates is tagged, and its teardown deletes it"
node "${LOCAL_DIST}" bootstrap --state-bucket "${NEW_BUCKET}" --region "${REGION}" --no-assets
expect_tag "${NEW_BUCKET}" "true"
node "${LOCAL_DIST}" bootstrap --destroy --include-state-bucket --state-bucket "${NEW_BUCKET}" \
  --region "${REGION}" --yes
assert_gone "the teardown left ${NEW_BUCKET}" \
  aws s3api head-bucket --bucket "${NEW_BUCKET}" --region "${REGION}"
echo "    OK: created tagged, torn down"

echo "==> U1: a state bucket cdkd ${OLD_CDKD_VERSION} set up keeps working (grandfathered)"
old_cdkd bootstrap --state-bucket "${OLD_BUCKET}" --region "${REGION}" --no-assets
expect_tag "${OLD_BUCKET}" ""
# Stacks under the default and a custom prefix leave only noncurrent versions once destroyed.
deploy_and_destroy "${OLD_BUCKET}" cdkd
deploy_and_destroy "${OLD_BUCKET}" "${CUSTOM_PREFIX}"
node "${LOCAL_DIST}" bootstrap --force --state-bucket "${OLD_BUCKET}" --region "${REGION}" --no-assets
expect_tag "${OLD_BUCKET}" "true"
node "${LOCAL_DIST}" bootstrap --destroy --include-state-bucket --state-bucket "${OLD_BUCKET}" \
  --region "${REGION}" --yes
assert_gone "the teardown left ${OLD_BUCKET}" \
  aws s3api head-bucket --bucket "${OLD_BUCKET}" --region "${REGION}"
echo "    OK: deployed into, reconfigured with no flag and tagged, torn down"

echo "==> F1: a bucket holding someone else's object"
if [ "${REGION}" = "us-east-1" ]; then
  aws s3api create-bucket --bucket "${FOREIGN_BUCKET}" --region "${REGION}" >/dev/null
else
  aws s3api create-bucket --bucket "${FOREIGN_BUCKET}" --region "${REGION}" \
    --create-bucket-configuration "LocationConstraint=${REGION}" >/dev/null
fi
aws s3api put-bucket-versioning --bucket "${FOREIGN_BUCKET}" --region "${REGION}" \
  --versioning-configuration Status=Enabled
printf 'not cdkd state\n' | aws s3 cp - "s3://${FOREIGN_BUCKET}/${FOREIGN_KEY}" --region "${REGION}"

# A plain re-run changes nothing, so it is not gated.
node "${LOCAL_DIST}" bootstrap --state-bucket "${FOREIGN_BUCKET}" --region "${REGION}" --no-assets
run_refused "did not write" bootstrap --force --state-bucket "${FOREIGN_BUCKET}" \
  --region "${REGION}" --no-assets
if has_policy "${FOREIGN_BUCKET}"; then
  echo "FAIL: a refused --force still replaced ${FOREIGN_BUCKET}'s policy" >&2
  exit 1
fi
expect_tag "${FOREIGN_BUCKET}" ""
echo "    OK: --force refused, the bucket left as it was"

run_refused "did not write" bootstrap --destroy --include-state-bucket \
  --state-bucket "${FOREIGN_BUCKET}" --region "${REGION}" --yes
aws s3api head-object --bucket "${FOREIGN_BUCKET}" --key "${FOREIGN_KEY}" --region "${REGION}" >/dev/null
echo "    OK: the teardown refused; the object is intact"

# With only an earlier version left the object is still data the teardown would delete.
aws s3 rm "s3://${FOREIGN_BUCKET}/${FOREIGN_KEY}" --region "${REGION}" >/dev/null
run_refused "did not write" bootstrap --destroy --include-state-bucket \
  --state-bucket "${FOREIGN_BUCKET}" --region "${REGION}" --yes
echo "    OK: a noncurrent version alone still refuses the teardown"

node "${LOCAL_DIST}" bootstrap --force --adopt-existing-state-bucket \
  --state-bucket "${FOREIGN_BUCKET}" --region "${REGION}" --no-assets
expect_tag "${FOREIGN_BUCKET}" "true"
if ! has_policy "${FOREIGN_BUCKET}"; then
  echo "FAIL: --adopt-existing-state-bucket did not reconfigure ${FOREIGN_BUCKET}" >&2
  exit 1
fi
echo "    OK: adopted with the flag, reconfigured and tagged"

s3_purge_key_versions "${FOREIGN_BUCKET}" "${FOREIGN_KEY}" all
node "${LOCAL_DIST}" bootstrap --destroy --include-state-bucket --state-bucket "${FOREIGN_BUCKET}" \
  --region "${REGION}" --yes
assert_gone "the teardown left ${FOREIGN_BUCKET}" \
  aws s3api head-bucket --bucket "${FOREIGN_BUCKET}" --region "${REGION}"
echo "    OK: once only cdkd's objects remain, the teardown deletes it"

trap - EXIT INT TERM
cleanup
echo ""
echo "==> state-bucket-ownership test passed (created tagged, an earlier release's bucket grandfathered, a foreign bucket refused for --force and the teardown, adopted by flag)"
