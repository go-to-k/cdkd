#!/usr/bin/env bash
#
# verify.sh - cdkd state bucket SSE-KMS (go-to-k/cdkd#8829) and the kept KMS
# default under `bootstrap --force` / `state migrate` (go-to-k/cdkd#8828).
#
# The subject is moving a state bucket that ALREADY HOLDS STATE to a KMS key:
#   1. create a KMS key + alias and a fresh state bucket (`cdkd bootstrap
#      --no-assets`, SSE-S3), deploy the stack -> state.json is AES256
#   2. a wrong key is refused before any bucket write (bucket stays AES256)
#   3. `cdkd bootstrap --state-kms-key <alias>` on the EXISTING bucket, no
#      --force -> default is aws:kms with the resolved KEY ARN (not the alias);
#      the old state.json object is still AES256 and still readable
#   4. UPDATE deploy -> it reads the old record and writes a new state.json
#      encrypted with the key; the parameter carries the new value
#   5. `cdkd bootstrap --force` without the flag KEEPS the KMS default (#8828)
#   6. `cdkd state migrate` to a second bucket carries the KMS default and the
#      copied records are readable there
#   7. destroy from the KMS bucket; parameter and state gone
# Cleanup deletes both temporary buckets (every version), the alias, and
# schedules the key's deletion (7 days, the AWS minimum).
set -euo pipefail

# --- issue #1097 pattern 2: strict gone-probe helpers -----------------------
# A destroy/leak assertion must distinguish "not found" from any other probe
# failure (throttle, auth, network); a blind `if aws ...; then` reads ANY
# failure as "gone" and silently passes the leak check.
# gone_probe returns 0 when the probe fails with a not-found error (resource
# confirmed gone), 1 when the probe succeeds (resource still exists), and
# hard-FAILs the run on any other probe failure (undetermined result).
# The first-arg guard catches a forgotten assert_gone description: without it,
# `assert_gone aws ...` would exec `lambda get-function ...` and the shell's
# "command not found" error would match the signature -- a silent pass.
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
# ---------------------------------------------------------------------------

cd "$(dirname "$0")"

STACK="CdkdStateBucketKmsExample"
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
PARAM_NAME="${STACK}-marker-${RUN_ID}"
BUCKET="cdkd-kms-it-${ACCOUNT_ID}-${RUN_ID}"
MIGRATED_BUCKET="${BUCKET}-m"
EXISTING_BUCKET="${BUCKET}-x"
KEY_ALIAS="alias/${STACK}-${RUN_ID}"
KEY_ARN=""
ALIAS_CREATED=0

# Every version and delete marker, then the bucket. Best-effort: runs from
# cleanup too. The bucket name is checked against this run's own prefix first
# so an empty variable can never widen the sweep.
empty_and_delete_bucket() { (
  set +eu
  local b="$1" objs
  case "${b}" in
    cdkd-kms-it-?*) ;;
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
    if aws s3api head-object --bucket "${BUCKET}" --key "${STATE_KEY}" >/dev/null 2>&1; then
      node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${BUCKET}" --force
    fi
    # Run-unique name: a deploy that created it but failed to write state
    # leaves it behind with no record for the destroy above.
    aws ssm delete-parameter --name "${PARAM_NAME}" >/dev/null 2>&1
  fi
  empty_and_delete_bucket "${BUCKET}"
  empty_and_delete_bucket "${MIGRATED_BUCKET}"
  empty_and_delete_bucket "${EXISTING_BUCKET}"
  if [ "${ALIAS_CREATED}" -eq 1 ]; then
    aws kms delete-alias --alias-name "${KEY_ALIAS}" >/dev/null 2>&1
  fi
  if [ -n "${KEY_ARN}" ]; then
    aws kms schedule-key-deletion --key-id "${KEY_ARN}" --pending-window-in-days 7 >/dev/null
  fi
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

echo "==> Phase 1: KMS key, fresh SSE-S3 state bucket, baseline deploy"
KEY_ARN="$(aws kms create-key --description "cdkd integ ${STACK} ${RUN_ID}" \
  --tags "TagKey=cdkd-integ,TagValue=${STACK}" --query KeyMetadata.Arn --output text)"
aws kms create-alias --alias-name "${KEY_ALIAS}" --target-key-id "${KEY_ARN}"
ALIAS_CREATED=1

node "${LOCAL_DIST}" bootstrap --state-bucket "${BUCKET}" --region "${REGION}" --no-assets
SSE="$(bucket_sse "${BUCKET}")"
[ "$(printf '%s' "${SSE}" | awk '{print $1}')" = "AES256" ] || fail "fresh bucket default is '${SSE}', want AES256"

env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${BUCKET}" --region "${REGION}" --yes
OBJ="$(object_sse "${BUCKET}" "${STATE_KEY}")"
[ "$(printf '%s' "${OBJ}" | awk '{print $1}')" = "AES256" ] || fail "baseline state.json is '${OBJ}', want AES256"
VALUE="$(aws ssm get-parameter --name "${PARAM_NAME}" --query Parameter.Value --output text)"
[ "${VALUE}" = "before-kms" ] || fail "baseline parameter is '${VALUE}'"

echo "==> Phase 2: a key that does not exist is refused before any bucket write"
if OUT="$(node "${LOCAL_DIST}" bootstrap --state-bucket "${BUCKET}" --region "${REGION}" --no-assets \
  --state-kms-key "alias/${STACK}-missing-${RUN_ID}" 2>&1)"; then
  printf '%s\n' "${OUT}"
  fail "bootstrap accepted a missing KMS key"
fi
grep -q 'was not found in' <<<"${OUT}" || { printf '%s\n' "${OUT}"; fail "refusal did not name the missing key"; }
SSE="$(bucket_sse "${BUCKET}")"
[ "$(printf '%s' "${SSE}" | awk '{print $1}')" = "AES256" ] || fail "refused run changed the default to '${SSE}'"

echo "==> Phase 3: --state-kms-key on the bucket that already holds state (no --force)"
node "${LOCAL_DIST}" bootstrap --state-bucket "${BUCKET}" --region "${REGION}" --no-assets --state-kms-key "${KEY_ALIAS}"
SSE="$(bucket_sse "${BUCKET}")"
[ "${SSE}" = "$(printf 'aws:kms\t%s' "${KEY_ARN}")" ] || fail "default after --state-kms-key is '${SSE}', want aws:kms ${KEY_ARN} (the alias resolved to the key ARN)"
OBJ="$(object_sse "${BUCKET}" "${STATE_KEY}")"
[ "$(printf '%s' "${OBJ}" | awk '{print $1}')" = "AES256" ] || fail "the existing state.json changed encryption without a write: '${OBJ}'"
LIST="$(node "${LOCAL_DIST}" state list --state-bucket "${BUCKET}" 2>&1)"
grep -q "${STACK}" <<<"${LIST}" || { printf '%s\n' "${LIST}"; fail "state list after the switch does not show ${STACK}"; }

echo "==> Phase 4: UPDATE deploy reads the SSE-S3 record and writes a KMS one"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${BUCKET}" --region "${REGION}" --yes
VALUE="$(aws ssm get-parameter --name "${PARAM_NAME}" --query Parameter.Value --output text)"
[ "${VALUE}" = "after-kms" ] || fail "updated parameter is '${VALUE}', want after-kms"
OBJ="$(object_sse "${BUCKET}" "${STATE_KEY}")"
[ "${OBJ}" = "$(printf 'aws:kms\t%s' "${KEY_ARN}")" ] || fail "state.json after the update is '${OBJ}', want aws:kms ${KEY_ARN}"

echo "==> Phase 5: bootstrap --force without the flag keeps the KMS default"
FORCE_OUT="$(node "${LOCAL_DIST}" bootstrap --state-bucket "${BUCKET}" --region "${REGION}" --no-assets --force 2>&1)"
printf '%s\n' "${FORCE_OUT}"
SSE="$(bucket_sse "${BUCKET}")"
[ "${SSE}" = "$(printf 'aws:kms\t%s' "${KEY_ARN}")" ] || fail "bootstrap --force changed the default to '${SSE}' (go-to-k/cdkd#8828)"
if ! grep -q "Left the bucket's default encryption unchanged" <<<"${FORCE_OUT}"; then
  # Sentinel: a reworded line must fail here, not read as "nothing said".
  grep -q 'encryption' <<<"${FORCE_OUT}" && fail "bootstrap --force reported encryption in words this fixture does not parse"
  fail "bootstrap --force did not say it left the default encryption unchanged"
fi

echo "==> Phase 6: state migrate carries the KMS default to the new bucket"
node "${LOCAL_DIST}" state migrate --legacy-bucket "${BUCKET}" --new-bucket "${MIGRATED_BUCKET}" --region "${REGION}" --yes
SSE="$(bucket_sse "${MIGRATED_BUCKET}")"
[ "${SSE}" = "$(printf 'aws:kms\t%s' "${KEY_ARN}")" ] || fail "migrated bucket default is '${SSE}', want aws:kms ${KEY_ARN}"
OBJ="$(object_sse "${MIGRATED_BUCKET}" "${STATE_KEY}")"
[ "${OBJ}" = "$(printf 'aws:kms\t%s' "${KEY_ARN}")" ] || fail "migrated state.json is '${OBJ}', want aws:kms ${KEY_ARN}"
# Reading the body needs kms:Decrypt on the key: proves the copy decrypts.
BODY="$(aws s3 cp "s3://${MIGRATED_BUCKET}/${STATE_KEY}" -)"
grep -q "${PARAM_NAME}" <<<"${BODY}" || fail "migrated state.json body does not name ${PARAM_NAME}"
LIST="$(node "${LOCAL_DIST}" state list --state-bucket "${MIGRATED_BUCKET}" 2>&1)"
grep -q "${STACK}" <<<"${LIST}" || { printf '%s\n' "${LIST}"; fail "state list on the migrated bucket does not show ${STACK}"; }

echo "==> Phase 6b: migrate refuses an existing SSE-S3 destination, copying nothing"
node "${LOCAL_DIST}" bootstrap --state-bucket "${EXISTING_BUCKET}" --region "${REGION}" --no-assets
if OUT="$(node "${LOCAL_DIST}" state migrate --legacy-bucket "${BUCKET}" --new-bucket "${EXISTING_BUCKET}" --region "${REGION}" --yes 2>&1)"; then
  printf '%s\n' "${OUT}"
  fail "state migrate copied KMS state into an SSE-S3 destination"
fi
grep -q 'does not use a KMS key' <<<"${OUT}" || { printf '%s\n' "${OUT}"; fail "migrate refusal did not name the destination's encryption"; }
assert_gone "refused migrate copied ${STATE_KEY}" aws s3api head-object --bucket "${EXISTING_BUCKET}" --key "${STATE_KEY}"

echo "==> Phase 6c: --state-kms-key on a DSSE-KMS bucket keeps DSSE-KMS; migrate then copies"
aws s3api put-bucket-encryption --bucket "${EXISTING_BUCKET}" --server-side-encryption-configuration \
  '{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"aws:kms:dsse"}}]}'
node "${LOCAL_DIST}" bootstrap --state-bucket "${EXISTING_BUCKET}" --region "${REGION}" --no-assets --state-kms-key "${KEY_ALIAS}"
SSE="$(bucket_sse "${EXISTING_BUCKET}")"
[ "${SSE}" = "$(printf 'aws:kms:dsse\t%s' "${KEY_ARN}")" ] || fail "DSSE bucket after --state-kms-key is '${SSE}', want aws:kms:dsse ${KEY_ARN}"
node "${LOCAL_DIST}" state migrate --legacy-bucket "${BUCKET}" --new-bucket "${EXISTING_BUCKET}" --region "${REGION}" --yes
OBJ="$(object_sse "${EXISTING_BUCKET}" "${STATE_KEY}")"
[ "${OBJ}" = "$(printf 'aws:kms:dsse\t%s' "${KEY_ARN}")" ] || fail "state.json in the DSSE destination is '${OBJ}'"

echo "==> Phase 7: destroy from the KMS-encrypted bucket"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${BUCKET}" --force
assert_gone "parameter ${PARAM_NAME} still exists after destroy" aws ssm get-parameter --name "${PARAM_NAME}"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${BUCKET}" --key "${STATE_KEY}"

trap - EXIT INT TERM
cleanup_rc=0
empty_and_delete_bucket "${BUCKET}" || cleanup_rc=1
empty_and_delete_bucket "${MIGRATED_BUCKET}" || cleanup_rc=1
empty_and_delete_bucket "${EXISTING_BUCKET}" || cleanup_rc=1
aws kms delete-alias --alias-name "${KEY_ALIAS}"
aws kms schedule-key-deletion --key-id "${KEY_ARN}" --pending-window-in-days 7 >/dev/null
assert_gone "state bucket ${BUCKET} still exists" aws s3api head-bucket --bucket "${BUCKET}"
assert_gone "migrated bucket ${MIGRATED_BUCKET} still exists" aws s3api head-bucket --bucket "${MIGRATED_BUCKET}"
assert_gone "bucket ${EXISTING_BUCKET} still exists" aws s3api head-bucket --bucket "${EXISTING_BUCKET}"
[ "${cleanup_rc}" -eq 0 ] || fail "bucket teardown failed"
echo "[verify] PASS - state bucket moved to SSE-KMS with state in place, kept under --force, carried by state migrate"
