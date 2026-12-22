#!/usr/bin/env bash

set -euo pipefail

export AWS_PAGER=""

# The first-arg `aws` guard stops a missing assert_gone description from passing on the shell's
# "command not found".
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

# S3 propagates DeleteBucket to HeadBucket asynchronously, so retry the gone-probe.
assert_gone_eventually() { # usage: assert_gone_eventually "<desc>" aws s3api head-bucket ...
  local desc="$1"; shift
  local attempt
  for attempt in $(seq 1 10); do
    if gone_probe "$@"; then
      return 0
    fi
    sleep 3
  done
  echo "FAIL: ${desc} (still present after 10 probes over ~30s)" >&2
  exit 1
}

cd "$(dirname "$0")"

STACK="CdkdS3SubconfigRemovalExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
BUCKET_NAME="cdkd-subconfig-removal-${ACCOUNT_ID}"
METADATA_BUCKET="cdkd-2762-metadata-${ACCOUNT_ID}-${REGION}-an"
TABLE_BUCKET_ARN="arn:aws:s3tables:${REGION}:${ACCOUNT_ID}:bucket/aws-s3"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  aws s3api delete-bucket --bucket "${BUCKET_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  aws s3api delete-bucket --bucket "${METADATA_BUCKET}" --region "${REGION}" >/dev/null 2>&1 || true
  for table in journal inventory annotation; do
    aws s3tables delete-table --table-bucket-arn "${TABLE_BUCKET_ARN}" \
      --namespace "b_${METADATA_BUCKET}" --name "${table}" --region "${REGION}" >/dev/null 2>&1 || true
  done
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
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
  echo "FAIL: local binary not built at ${LOCAL_DIST} — run 'vp run build' from repo root first" >&2
  exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  npm install
fi

echo "==> Pre-run cleanup"
cleanup

echo "==> Phase 1: deploy bucket with versioning + ownership + encryption + PAB"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

BUCKET_ID_P1="$(node "${LOCAL_DIST}" state show "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --stack-region "${REGION}" --json | jq -r '.state.resources.SubconfigBucket.physicalId')"
if [ "${BUCKET_ID_P1}" != "${BUCKET_NAME}" ]; then
  echo "FAIL: expected physicalId ${BUCKET_NAME}, got ${BUCKET_ID_P1}" >&2
  exit 1
fi

VERSIONING_P1="$(aws s3api get-bucket-versioning --bucket "${BUCKET_NAME}" --region "${REGION}" \
  --query 'Status' --output text)"
OWNERSHIP_P1="$(aws s3api get-bucket-ownership-controls --bucket "${BUCKET_NAME}" --region "${REGION}" \
  --query 'OwnershipControls.Rules[0].ObjectOwnership' --output text)"
SSE_ALGO_P1="$(aws s3api get-bucket-encryption --bucket "${BUCKET_NAME}" --region "${REGION}" \
  --query 'ServerSideEncryptionConfiguration.Rules[0].ApplyServerSideEncryptionByDefault.SSEAlgorithm' \
  --output text)"
ACCEL_P1="$(aws s3api get-bucket-accelerate-configuration --bucket "${BUCKET_NAME}" --region "${REGION}" \
  --query 'Status' --output text)"
PAB_P1="$(aws s3api get-public-access-block --bucket "${BUCKET_NAME}" --region "${REGION}" \
  --query 'PublicAccessBlockConfiguration.BlockPublicAcls' --output text)"

if [ "${VERSIONING_P1}" != "Enabled" ]; then
  echo "FAIL: expected versioning Enabled after Phase 1, got ${VERSIONING_P1}" >&2
  exit 1
fi
if [ "${OWNERSHIP_P1}" != "BucketOwnerPreferred" ]; then
  echo "FAIL: expected ObjectOwnership BucketOwnerPreferred, got ${OWNERSHIP_P1}" >&2
  exit 1
fi
if [ "${SSE_ALGO_P1}" != "aws:kms" ]; then
  echo "FAIL: expected SSEAlgorithm aws:kms after Phase 1, got ${SSE_ALGO_P1}" >&2
  exit 1
fi
if [ "${PAB_P1}" != "True" ]; then
  echo "FAIL: expected BlockPublicAcls True after Phase 1, got ${PAB_P1}" >&2
  exit 1
fi
if [ "${ACCEL_P1}" != "Enabled" ]; then
  echo "FAIL: expected transfer acceleration Enabled after Phase 1, got ${ACCEL_P1}" >&2
  exit 1
fi
echo "    baseline applied: versioning=Enabled ownership=BucketOwnerPreferred sse=aws:kms pab=True accelerate=Enabled"

metadata_record() {
  node "${LOCAL_DIST}" state show "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --stack-region "${REGION}" --json | jq -r "$1"
}
assert_sdk_route() {
  local by
  by="$(metadata_record '.state.resources.MetadataBucket.provisionedBy // "<absent>"')"
  if [ "${by}" != "sdk" ]; then
    echo "FAIL: MetadataBucket is recorded as provisionedBy=${by}, not the SDK route ($1)" >&2
    exit 1
  fi
}
metadata_field() {
  aws s3api get-bucket-metadata-configuration --bucket "${METADATA_BUCKET}" --region "${REGION}" \
    --query "GetBucketMetadataConfigurationResult.MetadataConfigurationResult.$1" --output text
}
assert_equals() { # usage: assert_equals "<what>" <expected> <actual>
  if [ "$2" != "$3" ]; then
    echo "FAIL: $1: expected $2, got $3" >&2
    exit 1
  fi
}
# Assert the drifted paths, not only the exit code: a general failure also exits 1.
drift_paths() {
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --stack-region "${REGION}" --json 2>/dev/null \
    | jq -r '[.[].drifted[] | select(.type == "AWS::S3::Bucket") | .changes[].path] | join(" ")' \
    || true
}
assert_drift_path() { # usage: assert_drift_path "<what>" <path>
  local paths
  paths="$(drift_paths)"
  case " ${paths} " in
    *" $2 "*|*" $2."*) ;;
    *) echo "FAIL: $1: drift reports [${paths}], not $2" >&2; exit 1 ;;
  esac
}
assert_subconfig_sdk_route() {
  local by
  by="$(metadata_record '.state.resources.SubconfigBucket.provisionedBy // "<absent>"')"
  if [ "${by}" != "sdk" ]; then
    echo "FAIL: SubconfigBucket is recorded as provisionedBy=${by}, not the SDK route ($1)" >&2
    exit 1
  fi
}
storage_class() { # usage: storage_class get | storage_class put <class>
  node "${PWD}/storage-class.mjs" "$1" "${BUCKET_NAME}" "${REGION}" ${2:+"$2"}
}
abac_status() {
  aws s3api get-bucket-abac --bucket "${METADATA_BUCKET}" --region "${REGION}" \
    --query 'AbacStatus.Status' --output text
}

assert_sdk_route "Phase 1"
assert_subconfig_sdk_route "Phase 1"
SC_P1="$(storage_class get)"
assert_equals "DefaultStorageClass after Phase 1" INTELLIGENT_TIERING "${SC_P1}"
assert_equals "MetadataBucket physical id" "${METADATA_BUCKET}" \
  "$(metadata_record '.state.resources.MetadataBucket.physicalId')"
assert_equals "AbacStatus after create" Enabled "$(abac_status)"
assert_equals "journal retention after create" 7 "$(metadata_field 'JournalTableConfigurationResult.RecordExpiration.Days')"
assert_equals "inventory state after create" DISABLED "$(metadata_field 'InventoryTableConfigurationResult.ConfigurationState')"
JOURNAL_ARN="$(metadata_field 'JournalTableConfigurationResult.TableArn')"
case "${JOURNAL_ARN}" in
  arn:aws:s3tables:*) ;;
  *) echo "FAIL: the journal table has no ARN after create: ${JOURNAL_ARN}" >&2; exit 1 ;;
esac
assert_equals "the Fn::GetAtt journal table ARN output" "${JOURNAL_ARN}" \
  "$(metadata_record '.state.outputs.JournalTableArn')"
echo "    prefix-named bucket on the SDK route, ABAC on, journal table ${JOURNAL_ARN}"

echo "==> Phase 1a: enable the annotation table once its role has propagated"
sleep 20
CDKD_TEST_ANNOTATION=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_annotation_healthy() { # usage: assert_annotation_healthy <output key of the role>
  assert_equals "annotation role" "$(metadata_record ".state.outputs.$1")" \
    "$(metadata_field 'AnnotationTableConfigurationResult.Role')"
  local status
  status="$(metadata_field 'AnnotationTableConfigurationResult.TableStatus')"
  if [ "${status}" = "FAILED" ] || [ "${status}" = "None" ]; then
    echo "FAIL: annotation table status ${status}: $(metadata_field 'AnnotationTableConfigurationResult.Error')" >&2
    exit 1
  fi
}
assert_annotation_healthy AnnotationRoleAArn
echo "    annotation table enabled"

# Must run while state still declares OwnershipControls: drift only compares keys present in
# state, so after the removal phase this check is vacuous.
echo "==> Phase 1b: out-of-band ownership change must be detected as drift"
aws s3api put-bucket-ownership-controls --bucket "${BUCKET_NAME}" --region "${REGION}" \
  --ownership-controls 'Rules=[{ObjectOwnership=BucketOwnerEnforced}]'

DRIFT_RC=0
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --stack-region "${REGION}" || DRIFT_RC=$?
if [ "${DRIFT_RC}" -ne 1 ]; then
  echo "FAIL: expected drift exit 1 after an out-of-band OwnershipControls change, got ${DRIFT_RC}" >&2
  exit 1
fi
echo "    drift detected the console-side ownership change (exit 1)"

echo "==> Phase 1b: out-of-band ABAC change must be detected as drift"
aws s3api put-bucket-ownership-controls --bucket "${BUCKET_NAME}" --region "${REGION}" \
  --ownership-controls 'Rules=[{ObjectOwnership=BucketOwnerPreferred}]'
aws s3api put-bucket-abac --bucket "${METADATA_BUCKET}" --region "${REGION}" \
  --abac-status Status=Disabled
assert_drift_path "an out-of-band AbacStatus change" AbacStatus
aws s3api put-bucket-abac --bucket "${METADATA_BUCKET}" --region "${REGION}" \
  --abac-status Status=Enabled
echo "==> Phase 1b: out-of-band metadata change must be detected as drift"
aws s3api update-bucket-metadata-journal-table-configuration --bucket "${METADATA_BUCKET}" \
  --region "${REGION}" \
  --journal-table-configuration '{"RecordExpiration":{"Expiration":"ENABLED","Days":9}}'
assert_drift_path "an out-of-band journal change" MetadataConfiguration
aws s3api update-bucket-metadata-journal-table-configuration --bucket "${METADATA_BUCKET}" \
  --region "${REGION}" \
  --journal-table-configuration '{"RecordExpiration":{"Expiration":"ENABLED","Days":7}}'

echo "==> Phase 1b: out-of-band DefaultStorageClass change must be detected as drift"
storage_class put STANDARD
assert_drift_path "an out-of-band DefaultStorageClass change" DefaultStorageClass
storage_class put INTELLIGENT_TIERING

aws s3api put-bucket-ownership-controls --bucket "${BUCKET_NAME}" --region "${REGION}" \
  --ownership-controls 'Rules=[{ObjectOwnership=BucketOwnerPreferred}]'
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --stack-region "${REGION}"
echo "    restored; drift clean again"

echo "==> Phase 2: redeploy with all four sub-configs REMOVED from the template"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

BUCKET_ID_P2="$(node "${LOCAL_DIST}" state show "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --stack-region "${REGION}" --json | jq -r '.state.resources.SubconfigBucket.physicalId')"
if [ "${BUCKET_ID_P2}" != "${BUCKET_ID_P1}" ]; then
  echo "FAIL: bucket was REPLACED across the removal update (${BUCKET_ID_P1} -> ${BUCKET_ID_P2})" >&2
  exit 1
fi
echo "    bucket not replaced (in-place update)"

VERSIONING_P2="$(aws s3api get-bucket-versioning --bucket "${BUCKET_NAME}" --region "${REGION}" \
  --query 'Status' --output text)"
if [ "${VERSIONING_P2}" != "Suspended" ]; then
  echo "FAIL: removing VersioningConfiguration must suspend versioning (CFn parity), got ${VERSIONING_P2}" >&2
  exit 1
fi
echo "    VersioningConfiguration removed -> Suspended"

assert_gone "removing OwnershipControls must delete the block (CFn parity), but it is still present" \
  aws s3api get-bucket-ownership-controls --bucket "${BUCKET_NAME}" --region "${REGION}"
echo "    OwnershipControls removed -> deleted"

SSE_ALGO_P2="$(aws s3api get-bucket-encryption --bucket "${BUCKET_NAME}" --region "${REGION}" \
  --query 'ServerSideEncryptionConfiguration.Rules[0].ApplyServerSideEncryptionByDefault.SSEAlgorithm' \
  --output text)"
if [ "${SSE_ALGO_P2}" != "AES256" ]; then
  echo "FAIL: removing BucketEncryption must reset to the AES256 default (CFn parity), got ${SSE_ALGO_P2}" >&2
  exit 1
fi
echo "    BucketEncryption removed -> reset to AES256"

PAB_P2="$(aws s3api get-public-access-block --bucket "${BUCKET_NAME}" --region "${REGION}" \
  --query 'PublicAccessBlockConfiguration.BlockPublicAcls' --output text)"
if [ "${PAB_P2}" != "True" ]; then
  echo "FAIL: removing PublicAccessBlockConfiguration must NOT clear it (CFn parity), got ${PAB_P2}" >&2
  exit 1
fi
echo "    PublicAccessBlockConfiguration removed -> retained (CFn parity, not a bug)"

accelerate_status() {
  aws s3api get-bucket-accelerate-configuration --bucket "${BUCKET_NAME}" --region "${REGION}" \
    --query 'Status' --output text
}
assert_equals "removing AccelerateConfiguration must keep it (CFn parity, #7506)" Enabled \
  "$(accelerate_status)"
echo "    AccelerateConfiguration removed -> retained Enabled (CFn parity)"

assert_subconfig_sdk_route "Phase 2"
SC_P2="$(storage_class get)"
assert_equals "removing DefaultStorageClass must reset it (CFn parity)" STANDARD "${SC_P2}"
echo "    DefaultStorageClass removed -> reset to STANDARD"

assert_sdk_route "Phase 2"
assert_equals "MetadataBucket not replaced" "${METADATA_BUCKET}" \
  "$(metadata_record '.state.resources.MetadataBucket.physicalId')"
TAGS_P2="$(aws s3api get-bucket-tagging --bucket "${METADATA_BUCKET}" --region "${REGION}" \
  --query "TagSet[?starts_with(Key, 'cdkd-2762')].[Key,Value]" --output text | LC_ALL=C sort | tr '\t\n' '= ')"
assert_equals "tags updated with ABAC on" "cdkd-2762=updated cdkd-2762-added=added " "${TAGS_P2}"
assert_equals "journal retention after update" 8 "$(metadata_field 'JournalTableConfigurationResult.RecordExpiration.Days')"
assert_equals "inventory state after update" ENABLED "$(metadata_field 'InventoryTableConfigurationResult.ConfigurationState')"
assert_annotation_healthy AnnotationRoleBArn
case "$(metadata_field 'InventoryTableConfigurationResult.TableArn')" in
  arn:aws:s3tables:*) ;;
  *) echo "FAIL: the deploy returned before the inventory table had an ARN" >&2; exit 1 ;;
esac
echo "    ABAC bucket re-tagged, journal and inventory tables updated"

echo "==> Phase 2b: drift must be clean after the removal update"
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --stack-region "${REGION}"
echo "    drift clean"

echo "==> Phase 2r: add AccelerateConfiguration Suspended beside a queue SQS refuses (expect a rollback)"
DEPLOY_2R_LOG="$(mktemp)"
if CDKD_TEST_UPDATE=true CDKD_TEST_ACCEL_ROLLBACK=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --verbose >"${DEPLOY_2R_LOG}" 2>&1; then
  echo "FAIL: the deploy with the refused queue succeeded. Tail:" >&2
  tail -30 "${DEPLOY_2R_LOG}" >&2
  exit 1
fi
ACCEL_PUTS="$(grep -cF "Applied accelerate configuration to bucket" "${DEPLOY_2R_LOG}" || true)"
[ "${ACCEL_PUTS}" -ge 2 ] ||
  { echo "FAIL: expected the forward and the rollback accelerate write, saw ${ACCEL_PUTS}. Tail:" >&2; tail -30 "${DEPLOY_2R_LOG}" >&2; exit 1; }
grep -iE "DoomedQueue.*(fail|error)|(fail|error).*DoomedQueue" "${DEPLOY_2R_LOG}" >/dev/null ||
  { echo "FAIL: no failure line names DoomedQueue. Tail:" >&2; tail -30 "${DEPLOY_2R_LOG}" >&2; exit 1; }
grep -qiF "rollback completed" "${DEPLOY_2R_LOG}" ||
  { echo "FAIL: the failed deploy did not report a completed rollback. Tail:" >&2; tail -30 "${DEPLOY_2R_LOG}" >&2; exit 1; }
# "Rollback completed." prints even when a rollback op failed, so also refuse the failure
# messages.
if grep -qiE "Rollback completed with [0-9]+ failed|Rollback failed" "${DEPLOY_2R_LOG}"; then
  echo "FAIL: the rollback reported failed operations. Tail:" >&2; tail -30 "${DEPLOY_2R_LOG}" >&2; exit 1
fi
rm -f "${DEPLOY_2R_LOG}"
assert_equals "the rollback must put back the pre-deploy acceleration (#7506)" Enabled \
  "$(accelerate_status)"
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --stack-region "${REGION}"
echo "    rolled back to Enabled, drift clean"

echo "==> Phase 2c: redeploy with AbacStatus and MetadataConfiguration removed"
CDKD_TEST_UPDATE=true CDKD_TEST_METADATA_REMOVED=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_sdk_route "Phase 2c"
assert_equals "AbacStatus after removal" Disabled "$(abac_status)"
assert_equals "tag written as ABAC went off" abac-off "$(aws s3api get-bucket-tagging \
  --bucket "${METADATA_BUCKET}" --region "${REGION}" \
  --query "TagSet[?Key=='cdkd-2762'].Value | [0]" --output text)"
assert_gone_eventually "removing MetadataConfiguration must delete it" \
  aws s3api get-bucket-metadata-configuration --bucket "${METADATA_BUCKET}" --region "${REGION}"
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --stack-region "${REGION}"
echo "    both removed, drift clean"

echo "==> Phase 2d: an undeclared AbacStatus turned on out of band is drift"
aws s3api put-bucket-abac --bucket "${METADATA_BUCKET}" --region "${REGION}" \
  --abac-status Status=Enabled
assert_drift_path "an undeclared AbacStatus turned on" AbacStatus
aws s3api put-bucket-abac --bucket "${METADATA_BUCKET}" --region "${REGION}" \
  --abac-status Status=Disabled

echo "==> Phase 2d: an undeclared MetadataConfiguration created out of band is drift"
aws s3api create-bucket-metadata-configuration --bucket "${METADATA_BUCKET}" --region "${REGION}" \
  --metadata-configuration '{"JournalTableConfiguration":{"RecordExpiration":{"Expiration":"DISABLED"}}}'
assert_drift_path "an undeclared MetadataConfiguration created" MetadataConfiguration
aws s3api delete-bucket-metadata-configuration --bucket "${METADATA_BUCKET}" --region "${REGION}"
assert_gone_eventually "the out-of-band MetadataConfiguration is still there" \
  aws s3api get-bucket-metadata-configuration --bucket "${METADATA_BUCKET}" --region "${REGION}"

echo "==> Phase 2d: an undeclared DefaultStorageClass changed out of band is drift"
storage_class put INTELLIGENT_TIERING
assert_drift_path "an undeclared DefaultStorageClass changed" DefaultStorageClass
storage_class put STANDARD

echo "==> Phase 2e: re-adding MetadataConfiguration over its leftover tables"
DEPLOY_2E_LOG="$(mktemp)"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1 | tee "${DEPLOY_2E_LOG}"
if ! grep -q 'JournalTableAlreadyExists' "${DEPLOY_2E_LOG}"; then
  echo "FAIL: the deploy over a leftover journal table did not name JournalTableAlreadyExists" >&2
  exit 1
fi
rm -f "${DEPLOY_2E_LOG}"
assert_equals "journal table state over a leftover table" FAILED \
  "$(metadata_field 'JournalTableConfigurationResult.TableStatus')"
assert_equals "AbacStatus after the re-add" Enabled "$(abac_status)"
echo "    deploy continued and named the failed table"

echo "==> Phase 3: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

assert_gone_eventually "bucket ${BUCKET_NAME} still exists after destroy" \
  aws s3api head-bucket --bucket "${BUCKET_NAME}" --region "${REGION}"
assert_gone_eventually "bucket ${METADATA_BUCKET} still exists after destroy" \
  aws s3api head-bucket --bucket "${METADATA_BUCKET}" --region "${REGION}"
echo "    buckets deleted"

assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    state file removed"

# Destroy leaves S3 Metadata tables, as CloudFormation does; cleanup deletes them.
cleanup
for table in journal inventory annotation; do
  assert_gone "S3 Metadata table ${table} still exists after cleanup" \
    aws s3tables get-table --table-bucket-arn "${TABLE_BUCKET_ARN}" \
    --namespace "b_${METADATA_BUCKET}" --name "${table}" --region "${REGION}"
done

trap - EXIT INT TERM
echo "PASS: s3-subconfig-removal"
