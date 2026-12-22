#!/usr/bin/env bash
#
# verify.sh - cdkd asset bucket SSE-KMS (go-to-k/cdkd#8831).
#
#   1. create a KMS key + alias
#   2. a missing key is refused before any bucket is created
#   3. `cdkd bootstrap` without the flag into a run-owned state bucket with
#      run-owned asset storage -> the asset bucket is AES256; then the
#      documented upgrade path, a re-run with `--bootstrap-kms-key-id <alias>`
#      and no --force -> aws:kms with the resolved KEY ARN and a Bucket Key;
#      the state bucket stays AES256
#   4. deploy a Lambda whose code is a file asset -> the asset object is
#      aws:kms with the key, and the function (created from that object) runs
#   5. `cdkd bootstrap --force` without the flag keeps the asset bucket's KMS default
#   6. destroy; then `cdkd bootstrap --destroy` removes the asset storage
# Teardown deletes the run's buckets (every version), ECR repository, role,
# function and log group, the alias, and schedules the key's deletion
# (7 days, the AWS minimum): a PendingDeletion key is the expected end state.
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

# 0 = exists, 1 = gone (a clear not-found), 2 = could not tell (AccessDenied,
# throttling): teardown keeps going on 2 but counts it as a failure.
probe_state() { # usage: probe_state aws <service> <read-verb> [args...]
  local out
  if out="$("$@" 2>&1)"; then
    return 0
  fi
  if grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${out}"; then
    return 1
  fi
  echo "[verify] WARN: could not tell whether it exists ($*): ${out}" >&2
  return 2
}
# A delete whose not-found answer means "already gone"; any other failure returns 1.
delete_or_gone() { # usage: delete_or_gone aws <service> <delete-verb> [args...]
  local out
  if out="$("$@" 2>&1)"; then
    return 0
  fi
  if grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${out}"; then
    return 0
  fi
  echo "[verify] WARN: delete failed ($*): ${out}" >&2
  return 1
}

cd "$(dirname "$0")"

STACK="CdkdAssetBucketKmsExample"
REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"
LOCAL_DIST="$(cd ../../../dist && pwd)/cli.js"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"

ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
# Run-unique names (48 random bits) so parallel or aborted runs never collide,
# and cleanup only ever touches what this run created.
RUN_ID="$(od -An -N6 -tx1 /dev/urandom | tr -d ' \n')"
[ "${#RUN_ID}" -eq 12 ] || { echo "[verify] FAIL: could not draw a run id" >&2; exit 1; }
export CDKD_KMS_IT_RUN_ID="${RUN_ID}"
FN_NAME="${STACK}-fn-${RUN_ID}"
ROLE_NAME="${STACK}-role-${RUN_ID}"
STATE_BUCKET="cdkd-akms-it-${ACCOUNT_ID}-${RUN_ID}"
ASSET_BUCKET="${STATE_BUCKET}-a"
CONTAINER_REPO="cdkd-akms-it-${RUN_ID}-r"
KEY_ALIAS="alias/${STACK}-${RUN_ID}"
KEY_ARN=""
ALIAS_CREATED=0
INVOKE_OUT_FILE="$(mktemp)"

# The run's own storage, never the region's default-named one.
BOOTSTRAP_ARGS=(--state-bucket "${STATE_BUCKET}" --region "${REGION}"
  --asset-bucket "${ASSET_BUCKET}" --container-repo "${CONTAINER_REPO}")

# Every version and delete marker, then the bucket. Returns 1 on any failure,
# including a delete-objects answer that lists per-object Errors (HTTP 200).
# The bucket name is checked against this run's own prefix first so an empty
# variable can never widen the sweep.
empty_and_delete_bucket() { (
  set +eu
  local b="$1" objs out rc=0
  case "${b}" in
    cdkd-akms-it-?*) ;;
    *) echo "[verify] WARN: teardown sweep refused for bucket '${b}'" >&2; return 1 ;;
  esac
  probe_state aws s3api head-bucket --bucket "${b}"
  case $? in
    1) return 0 ;;
    2) rc=1 ;;
  esac
  for field in Versions DeleteMarkers; do
    while :; do
      objs="$(aws s3api list-object-versions --bucket "${b}" --max-keys 500 \
        --query "${field}[0:500].{Key:Key,VersionId:VersionId}" --output json)" || { rc=1; break; }
      if [ -z "${objs}" ] || [ "${objs}" = "null" ] || [ "${objs}" = "[]" ]; then break; fi
      if ! out="$(aws s3api delete-objects --bucket "${b}" --output json \
        --delete "{\"Objects\": ${objs}, \"Quiet\": true}" 2>&1)"; then
        echo "[verify] WARN: delete-objects failed on ${b}: ${out}" >&2
        rc=1
        break
      fi
      case "${out}" in
        *'"Errors"'*)
          echo "[verify] WARN: delete-objects reported per-object errors on ${b}: ${out}" >&2
          rc=1
          break
          ;;
      esac
    done
  done
  aws s3api delete-bucket --bucket "${b}" || rc=1
  return "${rc}"
) }

# The run-unique role, if a deploy created it and no destroy removed it.
delete_role() { (
  set +eu
  local p rc=0
  probe_state aws iam get-role --role-name "${ROLE_NAME}"
  case $? in
    1) return 0 ;;
    2) rc=1 ;;
  esac
  for p in $(aws iam list-attached-role-policies --role-name "${ROLE_NAME}" \
    --query 'AttachedPolicies[].PolicyArn' --output text); do
    aws iam detach-role-policy --role-name "${ROLE_NAME}" --policy-arn "${p}" || rc=1
  done
  for p in $(aws iam list-role-policies --role-name "${ROLE_NAME}" --query 'PolicyNames[]' --output text); do
    aws iam delete-role-policy --role-name "${ROLE_NAME}" --policy-name "${p}" || rc=1
  done
  delete_or_gone aws iam delete-role --role-name "${ROLE_NAME}" || rc=1
  return "${rc}"
) }

# Attempts every step whatever the earlier ones did; returns 1 if any failed.
teardown() {
  local rc=0
  delete_or_gone aws lambda delete-function --function-name "${FN_NAME}" || rc=1
  delete_role || rc=1
  delete_or_gone aws logs delete-log-group --log-group-name "/aws/lambda/${FN_NAME}" || rc=1
  empty_and_delete_bucket "${ASSET_BUCKET}" || rc=1
  delete_or_gone aws ecr delete-repository --repository-name "${CONTAINER_REPO}" --force || rc=1
  empty_and_delete_bucket "${STATE_BUCKET}" || rc=1
  if [ "${ALIAS_CREATED}" -eq 1 ]; then
    delete_or_gone aws kms delete-alias --alias-name "${KEY_ALIAS}" || rc=1
  fi
  if [ -n "${KEY_ARN}" ]; then
    aws kms schedule-key-deletion --key-id "${KEY_ARN}" --pending-window-in-days 7 >/dev/null || rc=1
  fi
  rm -f "${INVOKE_OUT_FILE}"
  return "${rc}"
}

cleanup() {
  rc=$?
  set +eu
  if [ "${rc}" -ne 0 ]; then
    echo "[verify] FAIL (exit ${rc}) - cleaning up"
    if aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" >/dev/null 2>&1; then
      node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force
    fi
  fi
  teardown || echo "[verify] WARN: teardown left something behind (see above)" >&2
  ( gone_probe aws iam get-role --role-name "${ROLE_NAME}" ) || echo "[verify] WARN: role ${ROLE_NAME} still exists" >&2
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

fail() {
  echo "[verify] FAIL: $*" >&2
  exit 1
}

# "<algorithm> <key id or None>" of a bucket's default encryption.
bucket_sse() {
  aws s3api get-bucket-encryption --bucket "$1" \
    --query 'ServerSideEncryptionConfiguration.Rules[0].ApplyServerSideEncryptionByDefault.[SSEAlgorithm,KMSMasterKeyID]' \
    --output text
}
# "<algorithm> <key id or None>" of one object's encryption.
object_sse() {
  aws s3api head-object --bucket "$1" --key "$2" --query '[ServerSideEncryption,SSEKMSKeyId]' --output text
}

[ -f "${LOCAL_DIST}" ] || fail "build cdkd first: ${LOCAL_DIST} is missing"
[ -d node_modules ] || npm install

echo "==> Phase 1: KMS key + alias"
KEY_ARN="$(aws kms create-key --description "cdkd integ ${STACK} ${RUN_ID}" \
  --tags "TagKey=cdkd-integ,TagValue=${STACK}" --query KeyMetadata.Arn --output text)"
aws kms create-alias --alias-name "${KEY_ALIAS}" --target-key-id "${KEY_ARN}"
ALIAS_CREATED=1

echo "==> Phase 2: a key that does not exist is refused before any bucket is created"
if OUT="$(node "${LOCAL_DIST}" bootstrap "${BOOTSTRAP_ARGS[@]}" \
  --bootstrap-kms-key-id "alias/${STACK}-missing-${RUN_ID}" 2>&1)"; then
  printf '%s\n' "${OUT}"
  fail "bootstrap accepted a missing KMS key"
fi
grep -q "was not found in ${REGION}, the asset bucket's region" <<<"${OUT}" ||
  { printf '%s\n' "${OUT}"; fail "refusal did not name the missing key and the asset bucket"; }
assert_gone "refused bootstrap created ${ASSET_BUCKET}" aws s3api head-bucket --bucket "${ASSET_BUCKET}"
assert_gone "refused bootstrap created ${STATE_BUCKET}" aws s3api head-bucket --bucket "${STATE_BUCKET}"

echo "==> Phase 3a: plain bootstrap -> SSE-S3 asset bucket"
node "${LOCAL_DIST}" bootstrap "${BOOTSTRAP_ARGS[@]}"
SSE="$(bucket_sse "${ASSET_BUCKET}")"
[ "$(printf '%s' "${SSE}" | awk '{print $1}')" = "AES256" ] || fail "fresh asset bucket default is '${SSE}', want AES256"

echo "==> Phase 3b: re-run with --bootstrap-kms-key-id on the existing asset bucket (no --force)"
node "${LOCAL_DIST}" bootstrap "${BOOTSTRAP_ARGS[@]}" --bootstrap-kms-key-id "${KEY_ALIAS}"
SSE="$(bucket_sse "${ASSET_BUCKET}")"
[ "${SSE}" = "$(printf 'aws:kms\t%s' "${KEY_ARN}")" ] || fail "asset bucket default is '${SSE}', want aws:kms ${KEY_ARN} (the alias resolved to the key ARN)"
BUCKET_KEY="$(aws s3api get-bucket-encryption --bucket "${ASSET_BUCKET}" \
  --query 'ServerSideEncryptionConfiguration.Rules[0].BucketKeyEnabled' --output text)"
[ "${BUCKET_KEY}" = "True" ] || fail "asset bucket BucketKeyEnabled is '${BUCKET_KEY}', want True"
SSE="$(bucket_sse "${STATE_BUCKET}")"
[ "$(printf '%s' "${SSE}" | awk '{print $1}')" = "AES256" ] || fail "the flag changed the state bucket default to '${SSE}'"

echo "==> Phase 4: deploy a Lambda from a KMS-encrypted asset"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
KEYS="$(aws s3api list-objects-v2 --bucket "${ASSET_BUCKET}" --query 'Contents[].Key' --output text)"
[ -n "${KEYS}" ] && [ "${KEYS}" != "None" ] || fail "deploy published nothing to ${ASSET_BUCKET}"
ZIPS=0
for k in ${KEYS}; do
  OBJ="$(object_sse "${ASSET_BUCKET}" "${k}")"
  [ "${OBJ}" = "$(printf 'aws:kms\t%s' "${KEY_ARN}")" ] || fail "asset ${k} is '${OBJ}', want aws:kms ${KEY_ARN}"
  case "${k}" in *.zip) ZIPS=$((ZIPS + 1)) ;; esac
done
[ "${ZIPS}" -ge 1 ] || fail "no zip asset in ${ASSET_BUCKET}: the Lambda code did not come from it (${KEYS})"
CODE_SIZE="$(aws lambda get-function --function-name "${FN_NAME}" --query Configuration.CodeSize --output text)"
[ "${CODE_SIZE}" -gt 0 ] || fail "function ${FN_NAME} has no code"
aws lambda invoke --function-name "${FN_NAME}" --payload '{}' "${INVOKE_OUT_FILE}" >/dev/null
grep -q '"asset-bucket-kms"' "${INVOKE_OUT_FILE}" || fail "invoke returned $(cat "${INVOKE_OUT_FILE}")"

echo "==> Phase 5: bootstrap --force without the flag keeps the asset bucket's KMS default"
node "${LOCAL_DIST}" bootstrap "${BOOTSTRAP_ARGS[@]}" --force
SSE="$(bucket_sse "${ASSET_BUCKET}")"
[ "${SSE}" = "$(printf 'aws:kms\t%s' "${KEY_ARN}")" ] || fail "bootstrap --force changed the asset bucket default to '${SSE}'"

echo "==> Phase 6: destroy, then tear down the asset storage"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force
assert_gone "function ${FN_NAME} still exists after destroy" aws lambda get-function --function-name "${FN_NAME}"
assert_gone "role ${ROLE_NAME} still exists after destroy" aws iam get-role --role-name "${ROLE_NAME}"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
node "${LOCAL_DIST}" bootstrap --destroy --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_gone "asset bucket ${ASSET_BUCKET} still exists after bootstrap --destroy" aws s3api head-bucket --bucket "${ASSET_BUCKET}"
assert_gone "repository ${CONTAINER_REPO} still exists after bootstrap --destroy" aws ecr describe-repositories --repository-names "${CONTAINER_REPO}"

trap - EXIT INT TERM
teardown_rc=0
teardown || teardown_rc=1
assert_gone "state bucket ${STATE_BUCKET} still exists" aws s3api head-bucket --bucket "${STATE_BUCKET}"
LOG_GROUP="$(aws logs describe-log-groups --log-group-name-prefix "/aws/lambda/${FN_NAME}" \
  --query 'logGroups[0].logGroupName' --output text)"
[ "${LOG_GROUP}" = "None" ] || fail "log group ${LOG_GROUP} still exists"
[ "${teardown_rc}" -eq 0 ] || fail "teardown failed (see the warnings above)"
echo "[verify] PASS - asset bucket moved to the KMS key, Lambda deployed from it, kept under --force"
