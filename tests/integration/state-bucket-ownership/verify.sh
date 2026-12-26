#!/usr/bin/env bash
# Uses state buckets of its own, named for this run; never touches STATE_BUCKET's contents. Creates
# one KMS key and schedules its deletion (7 days, the AWS minimum).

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

STACK="CdkdStateBucketOwnershipStack"
REGION="${AWS_REGION:-us-east-1}"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
# The last release before state-bucket ownership: its buckets are untagged.
OLD_CDKD_VERSION="0.388.0"
CUSTOM_PREFIX="sbo-team"
LEGACY_PREFIX="sbo-legacy"
FOREIGN_KEY="team-notes/keep-me.txt"
OWNER_TAG_KEY="cdkd:state-bucket"

ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
RUN_ID="$(date +%s)$$"
NEW_BUCKET="cdkd-sbo-new-${ACCOUNT_ID}-${RUN_ID}"
OLD_BUCKET="cdkd-sbo-old-${ACCOUNT_ID}-${RUN_ID}"
FOREIGN_BUCKET="cdkd-sbo-foreign-${ACCOUNT_ID}-${RUN_ID}"
MIGRATE_DEST_BUCKET="cdkd-sbo-dest-${ACCOUNT_ID}-${RUN_ID}"
LEGACY_BUCKET="cdkd-sbo-legacy-${ACCOUNT_ID}-${RUN_ID}"
KMS_KEY_ARN=""

if [ "${#FOREIGN_BUCKET}" -gt 63 ]; then
  echo "FAIL: computed bucket name '${FOREIGN_BUCKET}' exceeds 63 chars" >&2
  exit 1
fi

# Empties and deletes one of this run's buckets, every version included. The name guard keeps a
# widened argument from reaching any other bucket.
drop_run_bucket() { (
  set +eu
  local b="$1" out batch n pass
  case "${b}" in
    cdkd-sbo-new-?*-"${RUN_ID}" | cdkd-sbo-old-?*-"${RUN_ID}" | cdkd-sbo-foreign-?*-"${RUN_ID}" | cdkd-sbo-dest-?*-"${RUN_ID}" | cdkd-sbo-legacy-?*-"${RUN_ID}") ;;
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
  echo "==> Cleanup: this run's stacks, state buckets and KMS key"
  set +eu
  if [ -x "${LOCAL_DIST}" ]; then
    for b in "${OLD_BUCKET}" "${NEW_BUCKET}"; do
      for p in cdkd "${CUSTOM_PREFIX}" ""; do
        node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${b}" --state-prefix "${p}" \
          --region "${REGION}" --yes >/dev/null 2>&1
      done
    done
  fi
  for b in "${NEW_BUCKET}" "${OLD_BUCKET}" "${FOREIGN_BUCKET}" "${MIGRATE_DEST_BUCKET}" "${LEGACY_BUCKET}"; do
    drop_run_bucket "${b}"
  done
  if [ -n "${KMS_KEY_ARN}" ]; then
    aws kms schedule-key-deletion --key-id "${KMS_KEY_ARN}" --pending-window-in-days 7 \
      --region "${REGION}" >/dev/null 2>&1
    echo "    KMS key ${KMS_KEY_ARN##*/}: $(aws kms describe-key --key-id "${KMS_KEY_ARN}" \
      --region "${REGION}" --query 'KeyMetadata.KeyState' --output text 2>/dev/null || echo unreadable)"
  fi
  set -eu
}

trap cleanup EXIT
trap 'trap - EXIT; (exit 130); cleanup; exit 130' INT
trap 'trap - EXIT; (exit 143); cleanup; exit 143' TERM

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

# usage: run_refused "<substring>[|<substring>...]" <cdkd args...>: every substring must appear.
run_refused() {
  local wants="$1" out rc want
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
  # A reworded refusal fails here rather than passing: every match is required.
  IFS='|' read -r -a want_list <<<"${wants}"
  for want in "${want_list[@]}"; do
    if ! grep -qF -- "${want}" <<<"${out}"; then
      echo "FAIL: 'cdkd $*' failed without '${want}'. Output:" >&2
      printf '%s\n' "${out}" >&2
      exit 1
    fi
  done
}

make_versioned_bucket() { # usage: make_versioned_bucket <bucket>
  if [ "${REGION}" = "us-east-1" ]; then
    aws s3api create-bucket --bucket "$1" --region "${REGION}" >/dev/null
  else
    aws s3api create-bucket --bucket "$1" --region "${REGION}" \
      --create-bucket-configuration "LocationConstraint=${REGION}" >/dev/null
  fi
  aws s3api put-bucket-versioning --bucket "$1" --region "${REGION}" \
    --versioning-configuration Status=Enabled
}

deploy_and_destroy() { # usage: deploy_and_destroy <bucket> <state prefix>
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "$1" --state-prefix "$2" \
    --region "${REGION}" --no-auto-asset-storage --yes
  node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "$1" --state-prefix "$2" \
    --region "${REGION}" --yes
}

# The refusal shows the count per prefix, the key, and the command that lists them all.
FOREIGN_LISTED="team-notes/ |${FOREIGN_KEY}|aws s3api list-object-versions"

echo "==> N1: a state bucket cdkd creates is tagged; a custom prefix after state destroy stays cdkd's"
node "${LOCAL_DIST}" bootstrap --state-bucket "${NEW_BUCKET}" --region "${REGION}" --no-assets
expect_tag "${NEW_BUCKET}" "true"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${NEW_BUCKET}" --state-prefix "${CUSTOM_PREFIX}" \
  --region "${REGION}" --no-auto-asset-storage --yes
# state destroy keeps a retained.json tombstone, and state.json versions or delete markers can
# remain; each is a cdkd shape that proves the stack by itself. Remove them so deployment history
# alone must prove it.
node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${NEW_BUCKET}" \
  --state-prefix "${CUSTOM_PREFIX}" --region "${REGION}" --yes
N1_STACK_DIR="${CUSTOM_PREFIX}/${STACK}/"
n1_listing() {
  local out
  if ! out=$(aws s3api list-object-versions --bucket "${NEW_BUCKET}" --region "${REGION}" \
    --prefix "${N1_STACK_DIR}" --output json); then
    echo "FAIL: could not list ${NEW_BUCKET} under ${N1_STACK_DIR}" >&2
    exit 1
  fi
  [ -n "${out}" ] || out='{}'
  printf '%s' "${out}"
}
N1_LISTING=$(n1_listing)
N1_UNEXPECTED=$(jq -r '[.Versions[]? | select(.IsLatest) | .Key
  | select((test("/deployments/") or endswith("/retained.json")) | not)] | .[]' <<<"${N1_LISTING}")
if [ -n "${N1_UNEXPECTED}" ] ||
  ! jq -e '[.Versions[]? | select(.IsLatest) | .Key | select(test("/deployments/"))] | length > 0' <<<"${N1_LISTING}" >/dev/null ||
  ! jq -e '[.Versions[]? | select(.IsLatest) | .Key | select(endswith("/retained.json"))] | length == 1' <<<"${N1_LISTING}" >/dev/null; then
  echo "FAIL: expected exactly deployments/ keys and retained.json current under ${N1_STACK_DIR}, got:" >&2
  jq -r '[.Versions[]? | select(.IsLatest) | .Key] | .[]' <<<"${N1_LISTING}" >&2
  exit 1
fi
echo "    state.json / retained.json versions and delete markers left by state destroy:"
jq -r '(.Versions[]? | "      version " + .Key + (if .IsLatest then " (current)" else "" end)),
  (.DeleteMarkers[]? | "      delete marker " + .Key)
  | select(test("/(state|retained)\\.json"))' <<<"${N1_LISTING}"
N1_RETAINED_BATCH=$(jq -c '{Objects: ([.Versions[]?, .DeleteMarkers[]?]
  | map(select(.Key | endswith("/retained.json") or endswith("/state.json"))) | map({Key, VersionId})), Quiet: true}' <<<"${N1_LISTING}")
case "${NEW_BUCKET}" in
  cdkd-sbo-new-?*-"${RUN_ID}") ;;
  *)
    echo "FAIL: refusing to delete from '${NEW_BUCKET}': not this run's bucket" >&2
    exit 1
    ;;
esac
aws s3api delete-objects --bucket "${NEW_BUCKET}" --region "${REGION}" \
  --delete "${N1_RETAINED_BATCH}" >/dev/null
N1_LISTING=$(n1_listing)
N1_CURRENT=$(jq -r '[.Versions[]? | select(.IsLatest) | .Key] | .[]' <<<"${N1_LISTING}")
if [ -z "${N1_CURRENT}" ] || grep -qv '/deployments/' <<<"${N1_CURRENT}"; then
  echo "FAIL: expected only deployments/ keys current under ${N1_STACK_DIR}, got:" >&2
  printf '%s\n' "${N1_CURRENT}" >&2
  exit 1
fi
if jq -e '[.Versions[]?, .DeleteMarkers[]? | select(.Key | endswith("/state.json") or endswith("/retained.json"))] | length > 0' <<<"${N1_LISTING}" >/dev/null; then
  echo "FAIL: a state.json or retained.json version is left, so it, not the history, proves the stack" >&2
  exit 1
fi
node "${LOCAL_DIST}" bootstrap --destroy --include-state-bucket --state-bucket "${NEW_BUCKET}" \
  --region "${REGION}" --yes
assert_gone "the teardown left ${NEW_BUCKET}" \
  aws s3api head-bucket --bucket "${NEW_BUCKET}" --region "${REGION}"
echo "    OK: created tagged; proven by deployment history alone after state destroy, torn down with no flag"

echo "==> U1: a state bucket cdkd ${OLD_CDKD_VERSION} set up keeps working (grandfathered)"
old_cdkd bootstrap --state-bucket "${OLD_BUCKET}" --region "${REGION}" --no-assets
expect_tag "${OLD_BUCKET}" ""
# The default, a custom and an empty prefix leave only noncurrent versions once destroyed.
deploy_and_destroy "${OLD_BUCKET}" cdkd
deploy_and_destroy "${OLD_BUCKET}" "${CUSTOM_PREFIX}"
deploy_and_destroy "${OLD_BUCKET}" ""
node "${LOCAL_DIST}" bootstrap --force --state-bucket "${OLD_BUCKET}" --region "${REGION}" --no-assets
expect_tag "${OLD_BUCKET}" "true"
# A region-less legacy record under a custom prefix, left as an earlier version only: proven by
# the prefix the teardown is told the stacks use, and by nothing else in the bucket.
printf '{"version":1}\n' | aws s3 cp - "s3://${OLD_BUCKET}/${LEGACY_PREFIX}/App/state.json" --region "${REGION}"
aws s3 rm "s3://${OLD_BUCKET}/${LEGACY_PREFIX}/App/state.json" --region "${REGION}" >/dev/null
run_refused "Refusing --include-state-bucket|${LEGACY_PREFIX}/App/state.json|re-run with --state-prefix ${LEGACY_PREFIX}" \
  bootstrap --destroy --include-state-bucket --state-bucket "${OLD_BUCKET}" --region "${REGION}" --yes
node "${LOCAL_DIST}" bootstrap --destroy --include-state-bucket --state-bucket "${OLD_BUCKET}" \
  --state-prefix "${LEGACY_PREFIX}" --region "${REGION}" --yes
assert_gone "the teardown left ${OLD_BUCKET}" \
  aws s3api head-bucket --bucket "${OLD_BUCKET}" --region "${REGION}"
echo "    OK: deployed into (default, custom and empty prefix), reconfigured with no flag and tagged; a legacy-only prefix needs --state-prefix; torn down"

echo "==> F1: a bucket holding someone else's object"
make_versioned_bucket "${FOREIGN_BUCKET}"
printf 'not cdkd state\n' | aws s3 cp - "s3://${FOREIGN_BUCKET}/${FOREIGN_KEY}" --region "${REGION}"

# A plain re-run changes nothing, so it is not gated.
node "${LOCAL_DIST}" bootstrap --state-bucket "${FOREIGN_BUCKET}" --region "${REGION}" --no-assets
run_refused "Refusing --force on it|--adopt-existing-state-bucket|${FOREIGN_LISTED}" \
  bootstrap --force --state-bucket "${FOREIGN_BUCKET}" --region "${REGION}" --no-assets
# Tagged with the run id so a sweep can find it; the id (not the ARN: it carries the account) is
# logged, and cleanup logs its state after scheduling the deletion.
KMS_KEY_ARN=$(aws kms create-key --region "${REGION}" --description "cdkd state-bucket-ownership integ ${RUN_ID}" \
  --tags "TagKey=cdkd-integ,TagValue=state-bucket-ownership" "TagKey=cdkd-integ-run,TagValue=${RUN_ID}" \
  --query 'KeyMetadata.Arn' --output text)
echo "    created KMS key ${KMS_KEY_ARN##*/} (tag cdkd-integ-run=${RUN_ID})"
run_refused "Refusing --state-kms-key-id on it|${FOREIGN_LISTED}" \
  bootstrap --state-kms-key-id "${KMS_KEY_ARN}" --state-bucket "${FOREIGN_BUCKET}" \
  --region "${REGION}" --no-assets
if has_policy "${FOREIGN_BUCKET}"; then
  echo "FAIL: a refused bootstrap still replaced ${FOREIGN_BUCKET}'s policy" >&2
  exit 1
fi
if ! SSE_ALGORITHM=$(aws s3api get-bucket-encryption --bucket "${FOREIGN_BUCKET}" --region "${REGION}" \
  --query 'ServerSideEncryptionConfiguration.Rules[0].ApplyServerSideEncryptionByDefault.SSEAlgorithm' \
  --output text); then
  echo "FAIL: could not read ${FOREIGN_BUCKET}'s default encryption" >&2
  exit 1
fi
if [ "${SSE_ALGORITHM}" != "AES256" ]; then
  echo "FAIL: a refused --state-kms-key-id changed ${FOREIGN_BUCKET}'s encryption to ${SSE_ALGORITHM}" >&2
  exit 1
fi
expect_tag "${FOREIGN_BUCKET}" ""
echo "    OK: --force and --state-kms-key-id refused; the bucket left as it was"

run_refused "Refusing --include-state-bucket|--include-foreign-objects|${FOREIGN_LISTED}" \
  bootstrap --destroy --include-state-bucket --state-bucket "${FOREIGN_BUCKET}" --region "${REGION}" --yes
aws s3api head-object --bucket "${FOREIGN_BUCKET}" --key "${FOREIGN_KEY}" --region "${REGION}" >/dev/null
echo "    OK: the teardown refused; the object is intact"

run_refused "Refusing --remove-legacy|${FOREIGN_LISTED}" \
  state migrate --legacy-bucket "${FOREIGN_BUCKET}" --new-bucket "${MIGRATE_DEST_BUCKET}" \
  --region "${REGION}" --remove-legacy --yes
assert_gone "a refused state migrate created ${MIGRATE_DEST_BUCKET}" \
  aws s3api head-bucket --bucket "${MIGRATE_DEST_BUCKET}" --region "${REGION}"
aws s3api head-object --bucket "${FOREIGN_BUCKET}" --key "${FOREIGN_KEY}" --region "${REGION}" >/dev/null
echo "    OK: state migrate --remove-legacy refused before copying; the source is intact"

node "${LOCAL_DIST}" bootstrap --force --adopt-existing-state-bucket \
  --state-bucket "${FOREIGN_BUCKET}" --region "${REGION}" --no-assets
expect_tag "${FOREIGN_BUCKET}" "true"
if ! has_policy "${FOREIGN_BUCKET}"; then
  echo "FAIL: --adopt-existing-state-bucket did not reconfigure ${FOREIGN_BUCKET}" >&2
  exit 1
fi
echo "    OK: adopted with the flag, reconfigured and tagged"

# The tag never bypasses the teardown's check.
run_refused "Refusing --include-state-bucket|${FOREIGN_LISTED}" \
  bootstrap --destroy --include-state-bucket --state-bucket "${FOREIGN_BUCKET}" --region "${REGION}" --yes
# With only an earlier version left the object is still data the teardown would delete.
aws s3 rm "s3://${FOREIGN_BUCKET}/${FOREIGN_KEY}" --region "${REGION}" >/dev/null
run_refused "Refusing --include-state-bucket|${FOREIGN_LISTED}" \
  bootstrap --destroy --include-state-bucket --state-bucket "${FOREIGN_BUCKET}" --region "${REGION}" --yes
echo "    OK: a tagged bucket, and a noncurrent version alone, still refuse the teardown"

if ! OVERRIDE_OUT=$(node "${LOCAL_DIST}" bootstrap --destroy --include-state-bucket --include-foreign-objects \
  --state-bucket "${FOREIGN_BUCKET}" --region "${REGION}" --yes 2>&1); then
  echo "FAIL: --include-foreign-objects did not tear ${FOREIGN_BUCKET} down. Output:" >&2
  printf '%s\n' "${OVERRIDE_OUT}" >&2
  exit 1
fi
if ! grep -qF -- "--include-foreign-objects: deleting" <<<"${OVERRIDE_OUT}" ||
  ! grep -qF -- "${FOREIGN_KEY}" <<<"${OVERRIDE_OUT}"; then
  echo "FAIL: the deletion warning does not name ${FOREIGN_KEY}. Output:" >&2
  printf '%s\n' "${OVERRIDE_OUT}" >&2
  exit 1
fi
assert_gone "--include-foreign-objects left ${FOREIGN_BUCKET}" \
  aws s3api head-bucket --bucket "${FOREIGN_BUCKET}" --region "${REGION}"
echo "    OK: --include-foreign-objects deletes the bucket with the object it was told about"

echo "==> L1: a bucket holding only an older cdkd state file under a custom prefix"
make_versioned_bucket "${LEGACY_BUCKET}"
LEGACY_KEY="${LEGACY_PREFIX}/App/state.json"
printf '{"version":1}\n' | aws s3 cp - "s3://${LEGACY_BUCKET}/${LEGACY_KEY}" --region "${REGION}"
LEGACY_HINT="re-run with --state-prefix ${LEGACY_PREFIX}"
run_refused "Refusing --force on it|${LEGACY_KEY}|${LEGACY_HINT}" \
  bootstrap --force --state-bucket "${LEGACY_BUCKET}" --region "${REGION}" --no-assets
expect_tag "${LEGACY_BUCKET}" ""
node "${LOCAL_DIST}" bootstrap --force --state-bucket "${LEGACY_BUCKET}" \
  --state-prefix "${LEGACY_PREFIX}" --region "${REGION}" --no-assets
expect_tag "${LEGACY_BUCKET}" "true"
echo "    OK: --force refused, naming --state-prefix; applied and tagged with it"

run_refused "Refusing --remove-legacy|${LEGACY_KEY}|${LEGACY_HINT}" \
  state migrate --legacy-bucket "${LEGACY_BUCKET}" --new-bucket "${MIGRATE_DEST_BUCKET}" \
  --region "${REGION}" --remove-legacy --yes
assert_gone "a refused state migrate created ${MIGRATE_DEST_BUCKET}" \
  aws s3api head-bucket --bucket "${MIGRATE_DEST_BUCKET}" --region "${REGION}"
node "${LOCAL_DIST}" state migrate --legacy-bucket "${LEGACY_BUCKET}" --new-bucket "${MIGRATE_DEST_BUCKET}" \
  --state-prefix "${LEGACY_PREFIX}" --region "${REGION}" --remove-legacy --yes
aws s3api head-object --bucket "${MIGRATE_DEST_BUCKET}" --key "${LEGACY_KEY}" --region "${REGION}" >/dev/null
assert_gone "state migrate --remove-legacy left ${LEGACY_BUCKET}" \
  aws s3api head-bucket --bucket "${LEGACY_BUCKET}" --region "${REGION}"
echo "    OK: state migrate --remove-legacy refused, naming --state-prefix; copied and removed with it"

trap - EXIT INT TERM
cleanup
echo ""
echo "==> state-bucket-ownership test passed (created tagged, an earlier release's bucket grandfathered under default/custom/empty prefixes, a custom prefix after state destroy, a foreign bucket refused for --force / --state-kms-key-id / the teardown / state migrate, adopted by flag, deleted only with --include-foreign-objects; a legacy-only custom prefix needs --state-prefix for --force and state migrate)"
