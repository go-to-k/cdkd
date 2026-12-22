#!/usr/bin/env bash
#
# verify.sh - cdkd asset bucket SSE-KMS (go-to-k/cdkd#8831).
#
#   1. create a KMS key + alias
#   2. a missing key is refused before any bucket is created
#   3. `cdkd bootstrap --bootstrap-kms-key-id <alias>` into a run-owned state
#      bucket with run-owned asset storage -> the asset bucket's default is
#      aws:kms with the resolved KEY ARN; the state bucket stays AES256
#   4. deploy a Lambda whose code is a file asset -> the asset object is
#      aws:kms with the key, and the function (created from that object) runs
#   5. `cdkd bootstrap --force` without the flag keeps the asset bucket's KMS default
#   6. destroy; then `cdkd bootstrap --destroy` removes the asset storage
# Cleanup deletes the run's buckets (every version) and ECR repository, the
# alias, and schedules the key's deletion (7 days, the AWS minimum): a
# PendingDeletion key is the expected end state.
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

# Every version and delete marker, then the bucket. Best-effort: runs from
# cleanup too. The bucket name is checked against this run's own prefix first
# so an empty variable can never widen the sweep.
empty_and_delete_bucket() { (
  set +eu
  local b="$1" objs
  case "${b}" in
    cdkd-akms-it-?*) ;;
    *) echo "[verify] WARN: teardown sweep refused for bucket '${b}'" >&2; return 0 ;;
  esac
  aws s3api head-bucket --bucket "${b}" >/dev/null 2>&1 || return 0
  for field in Versions DeleteMarkers; do
    while :; do
      objs="$(aws s3api list-object-versions --bucket "${b}" --max-keys 500 \
        --query "${field}[0:500].{Key:Key,VersionId:VersionId}" --output json)"
      if [ -z "${objs}" ] || [ "${objs}" = "null" ] || [ "${objs}" = "[]" ]; then break; fi
      aws s3api delete-objects --bucket "${b}" \
        --delete "{\"Objects\": ${objs}, \"Quiet\": true}" >/dev/null || break
    done
  done
  aws s3api delete-bucket --bucket "${b}"
) }

cleanup() {
  rc=$?
  set +eu
  if [ "${rc}" -ne 0 ]; then
    echo "[verify] FAIL (exit ${rc}) - cleaning up"
    if aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" >/dev/null 2>&1; then
      node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force
    fi
    # Run-unique name: a deploy that created it but failed to write state
    # leaves it behind with no record for the destroy above.
    aws lambda delete-function --function-name "${FN_NAME}" >/dev/null 2>&1
  fi
  aws logs delete-log-group --log-group-name "/aws/lambda/${FN_NAME}" >/dev/null 2>&1
  empty_and_delete_bucket "${ASSET_BUCKET}"
  aws ecr delete-repository --repository-name "${CONTAINER_REPO}" --force >/dev/null 2>&1
  empty_and_delete_bucket "${STATE_BUCKET}"
  if [ "${ALIAS_CREATED}" -eq 1 ]; then
    aws kms delete-alias --alias-name "${KEY_ALIAS}" >/dev/null 2>&1
  fi
  if [ -n "${KEY_ARN}" ]; then
    aws kms schedule-key-deletion --key-id "${KEY_ARN}" --pending-window-in-days 7 >/dev/null
  fi
  rm -f "${INVOKE_OUT_FILE}"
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

echo "==> Phase 3: bootstrap --bootstrap-kms-key-id on fresh asset storage"
node "${LOCAL_DIST}" bootstrap "${BOOTSTRAP_ARGS[@]}" --bootstrap-kms-key-id "${KEY_ALIAS}"
SSE="$(bucket_sse "${ASSET_BUCKET}")"
[ "${SSE}" = "$(printf 'aws:kms\t%s' "${KEY_ARN}")" ] || fail "asset bucket default is '${SSE}', want aws:kms ${KEY_ARN} (the alias resolved to the key ARN)"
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
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
node "${LOCAL_DIST}" bootstrap --destroy --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_gone "asset bucket ${ASSET_BUCKET} still exists after bootstrap --destroy" aws s3api head-bucket --bucket "${ASSET_BUCKET}"
assert_gone "repository ${CONTAINER_REPO} still exists after bootstrap --destroy" aws ecr describe-repositories --repository-names "${CONTAINER_REPO}"

trap - EXIT INT TERM
cleanup_rc=0
aws logs delete-log-group --log-group-name "/aws/lambda/${FN_NAME}" >/dev/null 2>&1 || true
empty_and_delete_bucket "${STATE_BUCKET}" || cleanup_rc=1
aws kms delete-alias --alias-name "${KEY_ALIAS}"
aws kms schedule-key-deletion --key-id "${KEY_ARN}" --pending-window-in-days 7 >/dev/null
rm -f "${INVOKE_OUT_FILE}"
assert_gone "state bucket ${STATE_BUCKET} still exists" aws s3api head-bucket --bucket "${STATE_BUCKET}"
[ "${cleanup_rc}" -eq 0 ] || fail "bucket teardown failed"
echo "[verify] PASS - asset bucket encrypted with the KMS key, Lambda deployed from it, kept under --force"
