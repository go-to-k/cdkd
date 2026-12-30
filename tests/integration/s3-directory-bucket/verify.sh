#!/usr/bin/env bash

set -euo pipefail

export AWS_PAGER=""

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

# shellcheck source=../s3-versions.sh
. ../s3-versions.sh
# shellcheck source=../revert-identity.sh
. ../revert-identity.sh

STACK="CdkdS3DirectoryBucketExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

BUCKET=""
AUTO_BUCKET=""
ACCOUNT_ID=""
CONFIG_KEY_ARN=""
INV_DEST_ARN=""

PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
# SECRET_BASE must be unique per run and occur in nothing else the logs print.
SECRET_BASE="sdb2007-$(date +%s)$$"
S3DIR_SECRET_NAME="cdkd-integ-s3dir-2007-$(date +%s)-$$"
SECRET_CREATED=""
SECRET_BUCKET=""
PHASE5_LOG=""
PHASE5_RUNS_LOG=""
SECRET_FILE=""
IDS_BEFORE=""
IDS_AFTER=""
REVERT_LOG=""

hide() { sed "s/${SECRET_BASE}/<SECRET_BASE>/g"; }

cleanup_files() {
  rm -f "${PHASE5_LOG}" "${PHASE5_RUNS_LOG}" "${UPDATE_LOG:-}" "${SECRET_FILE}"
  rm -f "${IDS_BEFORE}" "${IDS_AFTER}" "${REVERT_LOG}"
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -n "${BUCKET}" ]; then
    aws s3api delete-object --bucket "${BUCKET}" --key "guard/keep-me.txt" --region "${REGION}" >/dev/null 2>&1
  fi
  if [ -n "${AUTO_BUCKET}" ]; then
    aws s3api delete-object --bucket "${AUTO_BUCKET}" --key "auto/emptied-by-cdkd.txt" --region "${REGION}" >/dev/null 2>&1
  fi
  if [ -n "${SECRET_BUCKET}" ]; then
    aws s3api delete-object --bucket "${SECRET_BUCKET}" --key "guard/keep-me.txt" --region "${REGION}" >/dev/null 2>&1
  fi
  destroy_rc=1
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" --yes >/dev/null 2>&1
    destroy_rc=$?
  fi
  if [ -n "${BUCKET}" ]; then
    aws s3api delete-bucket --bucket "${BUCKET}" --region "${REGION}" >/dev/null 2>&1
  fi
  if [ -n "${AUTO_BUCKET}" ]; then
    aws s3api delete-bucket --bucket "${AUTO_BUCKET}" --region "${REGION}" >/dev/null 2>&1
  fi
  if [ -n "${SECRET_BUCKET}" ]; then
    aws s3api delete-bucket --bucket "${SECRET_BUCKET}" --region "${REGION}" >/dev/null 2>&1
  fi
  if [ -n "${INV_DEST_ARN}" ]; then
    aws s3 rb "s3://${INV_DEST_ARN##*:}" --force --region "${REGION}" >/dev/null 2>&1
  fi
  if [ -n "${CONFIG_KEY_ARN}" ]; then
    aws kms schedule-key-deletion --key-id "${CONFIG_KEY_ARN}" --pending-window-in-days 7 \
      --region "${REGION}" >/dev/null 2>&1
  fi
  if [ -n "${SECRET_CREATED}" ]; then
    aws secretsmanager delete-secret --region "${REGION}" --secret-id "${S3DIR_SECRET_NAME}" \
      --force-delete-without-recovery >/dev/null 2>&1
  fi
  cleanup_files
  if [ -n "${STATE_BUCKET:-}" ]; then
    # No version under the prefix may keep the secret. After a failed destroy, sweep only
    # noncurrent versions: recovery needs state.json.
    if [ "${destroy_rc}" -eq 0 ]; then
      aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1
      aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
      s3_purge_prefix_versions "${STATE_BUCKET:-}" "${PREFIX}" all || true
    else
      s3_purge_prefix_versions "${STATE_BUCKET:-}" "${PREFIX}" noncurrent || true
    fi
  fi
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

echo "==> Pre-run cleanup"
cleanup

ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)

read_tag() {
  local bucket="$1" key="$2" tags_json
  tags_json="$(aws s3control list-tags-for-resource \
    --account-id "${ACCOUNT_ID}" \
    --resource-arn "arn:aws:s3express:${REGION}:${ACCOUNT_ID}:bucket/${bucket}" \
    --region "${REGION}" --output json)" || return 1
  printf '%s' "${tags_json}" | jq -r --arg k "${key}" '.Tags[] | select(.Key == $k) | .Value'
}

echo "==> Phase 1: deploy with the local binary"
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

STATE_JSON=$(node "${LOCAL_DIST}" state show "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --json 2>/dev/null)
BUCKET=$(printf '%s' "${STATE_JSON}" | jq -r '.state.outputs.BucketName // empty')
AUTO_BUCKET=$(printf '%s' "${STATE_JSON}" | jq -r '.state.outputs.AutoBucketName // empty')
if [ -z "${BUCKET}" ] || [ -z "${AUTO_BUCKET}" ]; then
  echo "FAIL: could not read BucketName/AutoBucketName outputs from cdkd state" >&2
  exit 1
fi
CONFIG_KEY_ARN=$(printf '%s' "${STATE_JSON}" | jq -r '.state.outputs.ConfigKeyArn // empty')
INV_DEST_ARN=$(printf '%s' "${STATE_JSON}" | jq -r '.state.outputs.InventoryDestinationArn // empty')
if [ -z "${CONFIG_KEY_ARN}" ] || [ -z "${INV_DEST_ARN}" ]; then
  echo "FAIL: could not read ConfigKeyArn/InventoryDestinationArn outputs from cdkd state" >&2
  exit 1
fi
echo "    Guard bucket:  ${BUCKET}"
echo "    Tagged bucket: ${AUTO_BUCKET}"

echo "==> Phase 1: asserting create-time tags landed (issue #609)"
V=$(read_tag "${AUTO_BUCKET}" "aws-cdk:auto-delete-objects")
if [ "${V}" != "true" ]; then
  echo "FAIL: aws-cdk:auto-delete-objects tag expected 'true', got '${V}'" >&2
  exit 1
fi
V=$(read_tag "${AUTO_BUCKET}" "cdkd-integ")
if [ "${V}" != "initial" ]; then
  echo "FAIL: cdkd-integ tag expected 'initial', got '${V}'" >&2
  exit 1
fi
V=$(read_tag "${AUTO_BUCKET}" "transient")
if [ "${V}" != "drop-me" ]; then
  echo "FAIL: transient tag expected 'drop-me', got '${V}'" >&2
  exit 1
fi
echo "    OK: create-time tags present on the directory bucket"

expect_json() {
  local what="$1" actual expected
  actual="$(printf '%s' "$2" | jq -S -c .)"
  expected="$(printf '%s' "$3" | jq -S -c .)"
  if [ "${actual}" != "${expected}" ]; then
    echo "FAIL: ${what}: expected ${expected}, got ${actual}" >&2
    exit 1
  fi
}
read_lifecycle_rules() { # usage: read_lifecycle_rules [bucket] (default: the tagged one)
  local out
  if out="$(aws s3api get-bucket-lifecycle-configuration --bucket "${1:-${AUTO_BUCKET}}" \
    --region "${REGION}" --output json 2>&1)"; then
    # An all-objects filter reads back as an empty prefix or as no member at all; both become
    # `{}`.
    printf '%s' "${out}" | jq -c '[.Rules[] | {ID, Status,
      Filter: ((.Filter // {}) | if . == {"Prefix": ""} then {} else . end),
      Expiration: (if .Expiration.Days then {Days: .Expiration.Days} else null end),
      AbortIncompleteMultipartUpload} | with_entries(select(.value != null))]'
  elif grep -q 'NoSuchLifecycleConfiguration' <<<"${out}"; then
    printf '[]'
  else
    echo "FAIL: get-bucket-lifecycle-configuration: ${out}" >&2
    return 1
  fi
}
read_metrics() {
  aws s3api list-bucket-metrics-configurations --bucket "${AUTO_BUCKET}" --region "${REGION}" \
    --output json | jq -c '[(.MetricsConfigurationList // [])[] | {Id, Filter} | with_entries(select(.value != null))] | sort_by(.Id)'
}
read_inventory() {
  aws s3api list-bucket-inventory-configurations --bucket "${AUTO_BUCKET}" --region "${REGION}" \
    --output json | jq -c '[(.InventoryConfigurationList // [])[] | {Id, IsEnabled, IncludedObjectVersions, Schedule, OptionalFields, Destination: .Destination.S3BucketDestination | {Bucket, Format, Prefix}}]'
}
assert_drift_clean() { # usage: assert_drift_clean <phase label> [VAR=value ...]
  local label="$1" rc=0
  shift
  env "$@" node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" || rc=$?
  if [ "${rc}" -ne 0 ]; then
    echo "FAIL: ${label}: cdkd drift is not clean (rc=${rc}; 1 = drift reported, 2 = error)" >&2
    exit 1
  fi
  echo "    OK: ${label}: cdkd drift is clean"
}

echo "==> Phase 1: asserting the bucket configurations reached AWS (go-to-k/cdkd#2762)"
AUTO_PROVISIONED_BY="$(printf '%s' "${STATE_JSON}" | jq -r '.state.resources.AutoDeleteBucket.provisionedBy // "<absent>"')"
if [ "${AUTO_PROVISIONED_BY}" != "sdk" ]; then
  echo "FAIL: AutoDeleteBucket provisionedBy expected 'sdk', got '${AUTO_PROVISIONED_BY}' (routed off the SDK provider)" >&2
  exit 1
fi
ENC="$(aws s3api get-bucket-encryption --bucket "${AUTO_BUCKET}" --region "${REGION}" --output json \
  | jq -c '.ServerSideEncryptionConfiguration.Rules[0] | {ApplyServerSideEncryptionByDefault, BucketKeyEnabled}')"
expect_json "default encryption (SSE-S3 means PutBucketEncryption never ran)" "${ENC}" \
  "{\"ApplyServerSideEncryptionByDefault\":{\"SSEAlgorithm\":\"aws:kms\",\"KMSMasterKeyID\":\"${CONFIG_KEY_ARN}\"},\"BucketKeyEnabled\":true}"
expect_json "lifecycle rules" "$(read_lifecycle_rules)" '[
  {"ID":"expire-logs","Status":"Enabled","Filter":{"And":{"Prefix":"logs/","ObjectSizeGreaterThan":1024}},"Expiration":{"Days":7}},
  {"ID":"abort-mpu","Status":"Enabled","Filter":{},"AbortIncompleteMultipartUpload":{"DaysAfterInitiation":3}}
]'
expect_json "metrics configurations" "$(read_metrics)" '[
  {"Id":"all-objects"},
  {"Id":"logs-prefix","Filter":{"Prefix":"[2024]"}}
]'
expect_json "inventory configurations" "$(read_inventory)" "[
  {\"Id\":\"daily-inventory\",\"IsEnabled\":true,\"IncludedObjectVersions\":\"Current\",\"Schedule\":{\"Frequency\":\"Daily\"},\"OptionalFields\":[\"Size\",\"LastModifiedDate\"],\"Destination\":{\"Bucket\":\"${INV_DEST_ARN}\",\"Format\":\"CSV\",\"Prefix\":\"[2024]\"}}
]"
expect_json "guard bucket lifecycle rules" "$(read_lifecycle_rules "${BUCKET}")" '[
  {"ID":"guard-expire","Status":"Enabled","Filter":{"Prefix":"[2024]"},"Expiration":{"Days":30}}
]'
echo "    OK: encryption, lifecycle, metrics and inventory configurations landed"
assert_drift_clean "Phase 1"

echo "==> Phase 1b: inventory field order and literal prefixes"
INVENTORY="$(aws s3api get-bucket-inventory-configuration --bucket "${AUTO_BUCKET}" \
  --region "${REGION}" --id daily-inventory --output json | jq -ce '.InventoryConfiguration')"
put_inventory() {
  aws s3api put-bucket-inventory-configuration --bucket "${AUTO_BUCKET}" --region "${REGION}" \
    --id daily-inventory --inventory-configuration "$(jq -ce "$1" <<<"${INVENTORY}")"
}
check_drift() {
  local rc=0 report property
  report="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)" || rc=$?
  for property in "$@"; do
    if [ "${rc}" -ne 1 ] || ! grep -qF "${property}" <<<"${report}"; then
      echo "FAIL: drift missed ${property} (exit ${rc}): ${report}" >&2
      MISSED=1
    fi
  done
}
MISSED=0
put_inventory '.OptionalFields |= reverse'
read_inventory | jq -e '.[0].OptionalFields == ["LastModifiedDate","Size"]' >/dev/null
check_drift InventoryConfigurations
put_inventory '.Destination.S3BucketDestination.Prefix = "[ 2024 ]"'
read_inventory | jq -e '.[0].OptionalFields == ["Size","LastModifiedDate"]' >/dev/null
aws s3api put-bucket-lifecycle-configuration --bucket "${BUCKET}" --region "${REGION}" \
  --lifecycle-configuration '{"Rules":[{"ID":"guard-expire","Status":"Enabled","Filter":{"Prefix":"[ 2024 ]"},"Expiration":{"Days":30}}]}'
aws s3api put-bucket-metrics-configuration --bucket "${AUTO_BUCKET}" --region "${REGION}" \
  --id logs-prefix --metrics-configuration '{"Id":"logs-prefix","Filter":{"Prefix":"[ 2024 ]"}}'
check_prefixes() {
  read_lifecycle_rules "${BUCKET}" | jq -e --arg prefix "$1" '[.[] | select(.ID == "guard-expire").Filter.Prefix] == [$prefix]' >/dev/null
  read_metrics | jq -e --arg prefix "$1" '[.[] | select(.Id == "logs-prefix").Filter.Prefix] == [$prefix]' >/dev/null
  read_inventory | jq -e --arg prefix "$1" '[.[] | select(.Id == "daily-inventory").Destination.Prefix] == [$prefix]' >/dev/null
}
check_prefixes '[ 2024 ]'
check_drift MetricsConfigurations InventoryConfigurations LifecycleConfiguration
[ "${MISSED}" -eq 0 ] || exit 1
IDS_BEFORE="$(mktemp)"
IDS_AFTER="$(mktemp)"
REVERT_LOG="$(mktemp)"
revert_identity_snapshot "${IDS_BEFORE}" "${STACK}" AutoDeleteBucket DirectoryBucket
REVERT_RC=0
node "${LOCAL_DIST}" drift "${STACK}" --revert --yes --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${REVERT_LOG}" 2>&1 || REVERT_RC=$?
revert_identity_verify "${IDS_BEFORE}" "${IDS_AFTER}" 2 "${REVERT_LOG}"
[ "${REVERT_RC}" -eq 0 ] || { cat "${REVERT_LOG}" >&2; exit 1; }
check_prefixes '[2024]'
assert_drift_clean "Phase 1b"

echo "==> Phase 1c: UPDATE-mode redeploy (tag value change + tag removal)"
# --verbose: removals are asserted from the log, since encryption reads SSE-S3 both before and
# after DeleteBucketEncryption.
UPDATE_LOG="$(mktemp -t s3-directory-bucket-update.XXXXXX)"
set +e
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --verbose \
  --yes > "${UPDATE_LOG}" 2>&1
UPDATE_RC=$?
set -e
if [ "${UPDATE_RC}" -ne 0 ]; then
  echo "FAIL: UPDATE-mode deploy exited ${UPDATE_RC}; its log tail:" >&2
  tail -60 "${UPDATE_LOG}" >&2
  rm -f "${UPDATE_LOG}"
  exit 1
fi

V=$(read_tag "${AUTO_BUCKET}" "cdkd-integ")
if [ "${V}" != "updated" ]; then
  echo "FAIL: cdkd-integ tag expected 'updated' after UPDATE deploy, got '${V}'" >&2
  exit 1
fi
V=$(read_tag "${AUTO_BUCKET}" "transient")
if [ -n "${V}" ]; then
  echo "FAIL: transient tag should have been removed by UntagResource, got '${V}'" >&2
  exit 1
fi
V=$(read_tag "${AUTO_BUCKET}" "aws-cdk:auto-delete-objects")
if [ "${V}" != "true" ]; then
  echo "FAIL: aws-cdk:auto-delete-objects tag lost across the UPDATE deploy (got '${V}')" >&2
  exit 1
fi
echo "    OK: tag update landed (value changed, removed key untagged, opt-in kept)"

echo "==> Phase 1c: asserting the configuration update landed (go-to-k/cdkd#2762)"
expect_json "lifecycle rules after UPDATE (one changed, one removed)" "$(read_lifecycle_rules)" '[
  {"ID":"expire-logs","Status":"Enabled","Filter":{"And":{"Prefix":"logs/","ObjectSizeGreaterThan":1024}},"Expiration":{"Days":14}}
]'
expect_json "metrics configurations after UPDATE (logs-prefix deleted, tmp-prefix put)" "$(read_metrics)" '[
  {"Id":"all-objects"},
  {"Id":"tmp-prefix","Filter":{"Prefix":"tmp/"}}
]'
expect_json "inventory configurations after UPDATE (removed from the template)" "$(read_inventory)" '[]'
ENC="$(aws s3api get-bucket-encryption --bucket "${AUTO_BUCKET}" --region "${REGION}" --output json \
  | jq -r '.ServerSideEncryptionConfiguration.Rules[0].ApplyServerSideEncryptionByDefault.SSEAlgorithm')"
if [ "${ENC}" != "aws:kms" ]; then
  echo "FAIL: the unchanged default encryption moved across the UPDATE deploy (got '${ENC}')" >&2
  exit 1
fi
expect_json "guard bucket lifecycle rules after UPDATE (LifecycleConfiguration removed: DeleteBucketLifecycle)" \
  "$(read_lifecycle_rules "${BUCKET}")" '[]'
for SENT in "Sent DeleteBucketEncryption" "Sent DeleteBucketLifecycle"; do
  if ! grep -qF -- "${SENT}" "${UPDATE_LOG}"; then
    echo "FAIL: the UPDATE deploy's --verbose log has no '${SENT}' line (the whole-configuration removal was not sent)" >&2
    rm -f "${UPDATE_LOG}"
    exit 1
  fi
done
rm -f "${UPDATE_LOG}"
ENC="$(aws s3api get-bucket-encryption --bucket "${BUCKET}" --region "${REGION}" --output json \
  | jq -r '.ServerSideEncryptionConfiguration.Rules[0].ApplyServerSideEncryptionByDefault.SSEAlgorithm')"
if [ "${ENC}" != "AES256" ]; then
  echo "FAIL: guard bucket default encryption after its removal expected AES256, got '${ENC}'" >&2
  exit 1
fi
echo "    OK: configuration update landed (Put, per-Id Delete of metrics and inventory, DeleteBucketLifecycle, DeleteBucketEncryption accepted)"
assert_drift_clean "Phase 1c" CDKD_TEST_UPDATE=true

echo "==> Phase 2: putting an object into BOTH directory buckets"
echo "guard-data" > /tmp/cdkd-ddbg-obj.txt
aws s3api put-object --bucket "${BUCKET}" --key "guard/keep-me.txt" \
  --body /tmp/cdkd-ddbg-obj.txt --region "${REGION}" >/dev/null
aws s3api put-object --bucket "${AUTO_BUCKET}" --key "auto/emptied-by-cdkd.txt" \
  --body /tmp/cdkd-ddbg-obj.txt --region "${REGION}" >/dev/null
rm -f /tmp/cdkd-ddbg-obj.txt

echo "==> Phase 3: destroy (guard bucket must FAIL; tagged bucket must auto-empty)"
set +e
DESTROY1_LOG=$(node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes 2>&1)
DESTROY1_RC=$?
set -e
printf '%s\n' "${DESTROY1_LOG}"

if [ "${DESTROY1_RC}" -eq 0 ]; then
  echo "FAIL: destroy SUCCEEDED — the directory-bucket data guard did not fire" >&2
  exit 1
fi
if ! grep -q "is not empty" <<<"${DESTROY1_LOG}"; then
  echo "FAIL: destroy output lacks the 'is not empty' guard error" >&2
  exit 1
fi
echo "    OK: destroy failed with the guard error (CFn DELETE_FAILED parity)"

if ! grep -qF "Delete all objects first" <<<"${DESTROY1_LOG}"; then
  echo "FAIL: guard error lacks its 'Delete all objects first' remedy" >&2
  exit 1
fi
if ! grep -qF "aws s3 rm s3://${BUCKET} --recursive" <<<"${DESTROY1_LOG}"; then
  echo "FAIL: guard remedy does not carry the bare 'aws s3 rm s3://${BUCKET} --recursive' command" >&2
  exit 1
fi
echo "    OK: guard remedy names the bucket in a bare pasteable command"

aws s3api head-object --bucket "${BUCKET}" --key "guard/keep-me.txt" --region "${REGION}" >/dev/null
aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" >/dev/null
echo "    OK: guarded object intact + state file survives the failed destroy"

assert_gone "tagged directory bucket '${AUTO_BUCKET}' survived the destroy despite the auto-delete opt-in" \
  aws s3api head-bucket --bucket "${AUTO_BUCKET}" --region "${REGION}"
echo "    OK: tagged bucket auto-emptied and deleted in the same destroy"

echo "==> Phase 4: delete the guarded object manually, destroy again"
aws s3api delete-object --bucket "${BUCKET}" --key "guard/keep-me.txt" --region "${REGION}" >/dev/null

node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

assert_gone "directory bucket '${BUCKET}' still exists after second destroy" \
  aws s3api head-bucket --bucket "${BUCKET}" --region "${REGION}"
assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: second destroy clean — buckets + state gone"

echo "==> Phase 5: delete a non-empty directory bucket named from a secret, three ways"
AZ_ID="$(aws ec2 describe-availability-zones --region "${REGION}" --zone-names "${REGION}c" \
  --query 'AvailabilityZones[0].ZoneId' --output text)"
if [ -z "${AZ_ID}" ] || [ "${AZ_ID}" = "None" ]; then
  echo "FAIL: premise: could not read the zone id of ${REGION}c" >&2
  exit 1
fi
SECRET_BUCKET="${SECRET_BASE}--${AZ_ID}--x-s3"
# The secret travels through a 0600 file, never argv.
SECRET_FILE="$(mktemp -t s3-directory-bucket-2007-secret.XXXXXX)"
chmod 600 "${SECRET_FILE}"
printf '%s' "${SECRET_BASE}" > "${SECRET_FILE}"
aws secretsmanager create-secret --region "${REGION}" --name "${S3DIR_SECRET_NAME}" \
  --secret-string "file://${SECRET_FILE}" >/dev/null
rm -f "${SECRET_FILE}"
SECRET_FILE=""
SECRET_CREATED=1
PHASE5_LOG="$(mktemp -t s3-directory-bucket-2007.XXXXXX)"
PHASE5_RUNS_LOG="$(mktemp -t s3-directory-bucket-2007-runs.XXXXXX)"
export S3DIR_SECRET_NAME S3DIR_AZ_ID="${AZ_ID}"


put_guard_object() {
  local body
  body="$(mktemp -t s3-directory-bucket-2007-obj.XXXXXX)"
  printf 'guard-data\n' > "${body}"
  aws s3api put-object --bucket "${SECRET_BUCKET}" --key "guard/keep-me.txt" \
    --body "${body}" --region "${REGION}" >/dev/null
  rm -f "${body}"
}

assert_refusal_withholds() {
  local what="$1" marker
  for marker in "is not empty" "Delete all objects first"; do
    if ! grep -qF -- "${marker}" "${PHASE5_LOG}"; then
      echo "FAIL: premise: the ${what} log has no '${marker}' line (the delete was not refused, or the wording drifted)" >&2
      tail -40 "${PHASE5_LOG}" | hide >&2
      exit 1
    fi
  done
  if ! grep -qF -- "the bucket name is derived from a secret, so cdkd does not print it" "${PHASE5_LOG}"; then
    echo "FAIL: the ${what} refusal does not say the bucket name is secret-derived (DeleteContext.maskSecrets did not reach the provider)" >&2
    grep -nF -- "is not empty" "${PHASE5_LOG}" | hide >&2
    exit 1
  fi
  if grep -qF -- "aws s3 rm" "${PHASE5_LOG}"; then
    echo "FAIL: the ${what} refusal prints an 'aws s3 rm' command for a secret-derived bucket name (go-to-k/cdkd#2007)" >&2
    grep -nF -- "aws s3 rm" "${PHASE5_LOG}" | hide >&2
    exit 1
  fi
  if grep -qF -- "${SECRET_BASE}" "${PHASE5_LOG}"; then
    echo "FAIL: the ${what} log names the secret in plaintext: \${SECRET_BASE}" >&2
    exit 1
  fi
  aws s3api head-object --bucket "${SECRET_BUCKET}" --key "guard/keep-me.txt" --region "${REGION}" >/dev/null
  echo "    OK: the ${what} refusal withholds the secret-derived name and prints no command"
}

p5run() {
  if ! "$@" >> "${PHASE5_RUNS_LOG}" 2>&1; then
    echo "FAIL: '$*' exited non-zero; its log tail:" | hide >&2
    tail -40 "${PHASE5_RUNS_LOG}" | hide >&2
    exit 1
  fi
}

empty_secret_bucket() {
  aws s3api delete-object --bucket "${SECRET_BUCKET}" --key "guard/keep-me.txt" --region "${REGION}" >/dev/null
}

# gone_probe echoes its argv, which names the secret-derived bucket: run it in a subshell and mask
# its output with `hide`.
assert_secret_bucket_gone() {
  local err rc=0
  err="$( (gone_probe aws s3api head-bucket --bucket "${SECRET_BUCKET}" --region "${REGION}") 2>&1)" || rc=$?
  if [ -n "${err}" ]; then
    printf '%s\n' "${err}" | hide >&2
    exit 1
  fi
  if [ "${rc}" -ne 0 ]; then
    echo "FAIL: the secret-named directory bucket still exists after $1" >&2
    exit 1
  fi
}

echo "==> Phase 5a: cdkd destroy of the non-empty secret-named bucket"
p5run node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
aws s3api head-bucket --bucket "${SECRET_BUCKET}" --region "${REGION}" >/dev/null
put_guard_object
set +e
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --verbose --yes > "${PHASE5_LOG}" 2>&1
P5_RC=$?
set -e
if [ "${P5_RC}" -eq 0 ]; then
  echo "FAIL: premise: the destroy of the non-empty secret-named bucket exited 0" >&2
  exit 1
fi
assert_refusal_withholds "destroy"
empty_secret_bucket
p5run node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_secret_bucket_gone "Phase 5a's second destroy"

echo "==> Phase 5b: cdkd rollback of the bucket a failed --no-rollback deploy created"
set +e
S3DIR_FAIL=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --yes --no-rollback > "${PHASE5_LOG}" 2>&1
P5_RC=$?
set -e
if [ "${P5_RC}" -eq 0 ]; then
  echo "FAIL: premise: the S3DIR_FAIL deploy exited 0 (RollbackBreaker was not refused)" >&2
  exit 1
fi
cat "${PHASE5_LOG}" >> "${PHASE5_RUNS_LOG}"
aws s3api head-bucket --bucket "${SECRET_BUCKET}" --region "${REGION}" >/dev/null
put_guard_object
set +e
node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --stack-region "${REGION}" --force --verbose > "${PHASE5_LOG}" 2>&1
P5_RC=$?
set -e
if [ "${P5_RC}" -eq 0 ]; then
  echo "FAIL: premise: the rollback that deletes the non-empty secret-named bucket exited 0" >&2
  exit 1
fi
assert_refusal_withholds "rollback"
empty_secret_bucket
p5run node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --stack-region "${REGION}" --force
assert_secret_bucket_gone "Phase 5b's second rollback"

echo "==> Phase 5c: a deploy that removed the non-empty secret-named bucket from its template"
p5run node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
put_guard_object
set +e
S3DIR_DROP=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --verbose --yes > "${PHASE5_LOG}" 2>&1
P5_RC=$?
set -e
if [ "${P5_RC}" -eq 0 ]; then
  echo "FAIL: premise: the deploy dropping the non-empty secret-named bucket exited 0" >&2
  exit 1
fi
assert_refusal_withholds "template-removal deploy"
empty_secret_bucket
S3DIR_DROP=true p5run node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --yes
assert_secret_bucket_gone "Phase 5c's second deploy"
S3DIR_DROP=true p5run node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --yes
if grep -qF -- "${SECRET_BASE}" "${PHASE5_RUNS_LOG}"; then
  echo "FAIL: a Phase 5 cdkd run names the secret in plaintext: \${SECRET_BASE}" >&2
  exit 1
fi
assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after Phase 5's destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

aws secretsmanager delete-secret --region "${REGION}" --secret-id "${S3DIR_SECRET_NAME}" \
  --force-delete-without-recovery >/dev/null
SECRET_CREATED=""

trap - EXIT INT TERM
cleanup_files
aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
s3_purge_prefix_versions "${STATE_BUCKET}" "${PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${PREFIX}" "stack state teardown"

echo ""
echo "==> s3-directory-bucket test passed (tags landed + updated, guard fired with data intact, tagged bucket auto-emptied, clean second destroy, secret-named bucket's refusal withholds the name on destroy, rollback and template removal)"
