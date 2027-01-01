#!/usr/bin/env bash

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

assert_drift_clean() {
  local phase="$1" json
  if ! json="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json)"; then
    echo "FAIL: expected no drift ${phase}" >&2
    printf '%s\n' "${json}" >&2
    exit 1
  fi
  # A skipped bucket also exits zero.
  if ! jq -e '[.[].clean[].logicalId | select(. == "SourceBucket" or . == "LegacyBucket")] | sort == ["LegacyBucket", "SourceBucket"]' <<<"${json}" >/dev/null; then
    echo "FAIL: both source buckets must be checked and clean ${phase}" >&2
    printf '%s\n' "${json}" >&2
    exit 1
  fi
  echo "    both replication sources checked and clean ${phase}"
}

assert_legacy_rule() {
  local json
  json="$(aws s3api get-bucket-replication --bucket "${LEGACY_BUCKET}" --region "${REGION}" --output json)" || return 1
  if ! jq -e --arg status "$1" --arg prefix "$2" --arg dst "arn:aws:s3:::${DST_BUCKET}" '
      .ReplicationConfiguration.Rules | length == 1 and
      (.[0] | .Status == $status and .Destination.Bucket == $dst and .Prefix == $prefix and
        (has("Filter") | not) and ($status == "Enabled" or .ID == "test-rule"))
    ' <<<"${json}" >/dev/null; then
    echo "FAIL: expected a legacy $1 replication rule with prefix '$2'" >&2
    exit 1
  fi
  echo "    legacy $1 rule has prefix '$2' and no Filter"
}

cd "$(dirname "$0")"

CDKD_TEST_RUN_ID="$(node -p 'crypto.randomUUID()')"
export CDKD_TEST_RUN_ID
STACK="CdkdS3ReplicationAndFilterExample${CDKD_TEST_RUN_ID}"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
SRC_BUCKET="cdkd-repl-src-${CDKD_TEST_RUN_ID}"
LEGACY_BUCKET="cdkd-repl-legacy-${CDKD_TEST_RUN_ID}"
DST_BUCKET="cdkd-repl-dst-${CDKD_TEST_RUN_ID}"
LOG_BUCKET="cdkd-repl-log-${CDKD_TEST_RUN_ID}"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

source ../s3-versions.sh
MARKER_KEY=""
delete_marker_versions() {
  [ -n "${MARKER_KEY}" ] || return 0
  local remaining
  s3_purge_key_versions "${SRC_BUCKET}" "${MARKER_KEY}" || return 1
  remaining="$(s3_count_key_versions "${SRC_BUCKET}" "${MARKER_KEY}")" || return 1
  [ "${remaining}" = 0 ] || return 1
  MARKER_KEY=""
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if ! delete_marker_versions; then
    echo "FAIL: could not purge s3://${SRC_BUCKET}/${MARKER_KEY}, preserving ${STACK} state for cleanup" >&2
    exit 1
  fi
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  aws s3api delete-bucket-replication --bucket "${LEGACY_BUCKET}" --region "${REGION}" >/dev/null 2>&1 || true
  aws s3api delete-bucket --bucket "${LEGACY_BUCKET}" --region "${REGION}" >/dev/null 2>&1 || true
  aws s3api delete-bucket-replication --bucket "${SRC_BUCKET}" --region "${REGION}" >/dev/null 2>&1 || true
  aws s3api delete-bucket --bucket "${SRC_BUCKET}" --region "${REGION}" >/dev/null 2>&1 || true
  aws s3api delete-bucket --bucket "${DST_BUCKET}" --region "${REGION}" >/dev/null 2>&1 || true
  # Server-access logs can land at any time, so empty the log bucket right before deleting it.
  aws s3 rm "s3://${LOG_BUCKET}" --recursive --region "${REGION}" >/dev/null 2>&1 || true
  aws s3api delete-bucket --bucket "${LOG_BUCKET}" --region "${REGION}" >/dev/null 2>&1 || true
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  set -eu
}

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

for bucket in "${SRC_BUCKET}" "${LEGACY_BUCKET}" "${DST_BUCKET}" "${LOG_BUCKET}"; do
  assert_gone "bucket already exists: ${bucket}" aws s3api head-bucket --bucket "${bucket}" --region "${REGION}"
done
assert_gone "stack state already exists" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" --region "${REGION}"

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

assert_self_logging() { # usage: assert_self_logging "<expected prefix>" "<phase label>"
  local got
  got="$(aws s3api get-bucket-logging --bucket "${LOG_BUCKET}" --region "${REGION}" --output json)" || return 1
  if [ "$(printf '%s' "${got}" | jq -r '.LoggingEnabled.TargetBucket // "OFF"')" != "${LOG_BUCKET}" ] || \
     [ "$(printf '%s' "${got}" | jq -r '.LoggingEnabled.TargetPrefix // "none"')" != "$1" ]; then
    echo "FAIL ($2): expected the log bucket to log to itself with prefix '$1', got ${got:-<empty>}" >&2
    echo "      (pre-fix bug #7873: no DestinationBucketName -> logging skipped / turned OFF)" >&2
    exit 1
  fi
  echo "    log bucket logs to itself, prefix '$1' (issue #7873, $2)"
}

echo "==> Phase 1: deploy source+dest buckets with a combined And replication filter"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

AND_PREFIX_P1="$(aws s3api get-bucket-replication --bucket "${SRC_BUCKET}" --region "${REGION}" \
  --query "ReplicationConfiguration.Rules[0].Filter.And.Prefix" --output text)"
AND_TAG_KEY_P1="$(aws s3api get-bucket-replication --bucket "${SRC_BUCKET}" --region "${REGION}" \
  --query "ReplicationConfiguration.Rules[0].Filter.And.Tags[0].Key" --output text)"
AND_TAG_VAL_P1="$(aws s3api get-bucket-replication --bucket "${SRC_BUCKET}" --region "${REGION}" \
  --query "ReplicationConfiguration.Rules[0].Filter.And.Tags[0].Value" --output text)"
if [ "${AND_PREFIX_P1}" != "logs/" ] || [ "${AND_TAG_KEY_P1}" != "replicate" ] || [ "${AND_TAG_VAL_P1}" != "yes" ]; then
  echo "FAIL: expected Filter.And{Prefix=logs/, Tag replicate=yes}, got prefix=${AND_PREFIX_P1} tag=${AND_TAG_KEY_P1}=${AND_TAG_VAL_P1}" >&2
  echo "      (pre-fix bug: And filter dropped -> empty filter -> replicate-all)" >&2
  exit 1
fi
echo "    And filter reached AWS: prefix=logs/ + tag replicate=yes (NOT replicate-all)"

KEY_FORMAT="$(aws s3api get-bucket-logging --bucket "${SRC_BUCKET}" --region "${REGION}" \
  --query "LoggingEnabled.TargetObjectKeyFormat.PartitionedPrefix.PartitionDateSource" --output text)"
if [ "${KEY_FORMAT}" != "EventTime" ]; then
  echo "FAIL: expected LoggingEnabled.TargetObjectKeyFormat.PartitionedPrefix.PartitionDateSource=EventTime, got ${KEY_FORMAT}" >&2
  echo "      (pre-fix bug #1495: TargetObjectKeyFormat never built -> flat default key format)" >&2
  exit 1
fi
echo "    TargetObjectKeyFormat.PartitionedPrefix reached AWS (issue #1495)"

RTC_STATUS="$(aws s3api get-bucket-replication --bucket "${SRC_BUCKET}" --region "${REGION}" \
  --query "ReplicationConfiguration.Rules[0].Destination.ReplicationTime.Status" --output text)"
RTC_MINUTES="$(aws s3api get-bucket-replication --bucket "${SRC_BUCKET}" --region "${REGION}" \
  --query "ReplicationConfiguration.Rules[0].Destination.ReplicationTime.Time.Minutes" --output text)"
METRICS_STATUS="$(aws s3api get-bucket-replication --bucket "${SRC_BUCKET}" --region "${REGION}" \
  --query "ReplicationConfiguration.Rules[0].Destination.Metrics.Status" --output text)"
METRICS_MINUTES="$(aws s3api get-bucket-replication --bucket "${SRC_BUCKET}" --region "${REGION}" \
  --query "ReplicationConfiguration.Rules[0].Destination.Metrics.EventThreshold.Minutes" --output text)"
if [ "${RTC_STATUS}" != "Enabled" ] || [ "${RTC_MINUTES}" != "15" ] || \
   [ "${METRICS_STATUS}" != "Enabled" ] || [ "${METRICS_MINUTES}" != "15" ]; then
  echo "FAIL: expected Replication Time Control (ReplicationTime + Metrics, 15 min each), got rtc=${RTC_STATUS}/${RTC_MINUTES} metrics=${METRICS_STATUS}/${METRICS_MINUTES}" >&2
  echo "      (pre-fix bug #1495: both blocks dropped -> plain async replication, no RTC SLA)" >&2
  exit 1
fi
echo "    Destination.ReplicationTime + Metrics reached AWS — RTC is really on (issue #1495)"

SSC_STATUS="$(aws s3api get-bucket-replication --bucket "${SRC_BUCKET}" --region "${REGION}" \
  --query "ReplicationConfiguration.Rules[0].SourceSelectionCriteria.ReplicaModifications.Status" --output text)"
if [ "${SSC_STATUS}" != "Enabled" ]; then
  echo "FAIL: expected SourceSelectionCriteria.ReplicaModifications.Status=Enabled, got ${SSC_STATUS}" >&2
  echo "      (pre-fix bug #1495: the whole block dropped -> a different object set replicated)" >&2
  exit 1
fi
echo "    SourceSelectionCriteria.ReplicaModifications reached AWS (issue #1495)"

STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
if ! jq -e '.resources.LegacyBucket | .provisionedBy == "sdk" and
    (.properties.ReplicationConfiguration.Rules[0] | keys == ["Destination", "Status"])' <<<"${STATE_JSON}" >/dev/null; then
  echo "FAIL: expected an SDK-created legacy rule with only Destination and Status" >&2
  exit 1
fi
REPLICA_KEY_ARN="$(printf '%s' "${STATE_JSON}" | jq -r '.outputs.ReplicaKeyArn // ""')"
if [ -z "${REPLICA_KEY_ARN}" ] || [ "${REPLICA_KEY_ARN}" = "null" ]; then
  echo "FAIL: cdkd state did not emit a ReplicaKeyArn output" >&2
  printf '%s\n' "${STATE_JSON}" | jq .outputs >&2
  exit 1
fi

REPLICA_KMS="$(aws s3api get-bucket-replication --bucket "${SRC_BUCKET}" --region "${REGION}" \
  --query "ReplicationConfiguration.Rules[0].Destination.EncryptionConfiguration.ReplicaKmsKeyID" --output text)"
if [ "${REPLICA_KMS}" != "${REPLICA_KEY_ARN}" ]; then
  echo "FAIL: expected Destination.EncryptionConfiguration.ReplicaKmsKeyID=${REPLICA_KEY_ARN}, got ${REPLICA_KMS}" >&2
  echo "      (pre-fix bug #1495: the block was never built -> replicas encrypted with the bucket default, not the declared key)" >&2
  exit 1
fi
echo "    Destination.EncryptionConfiguration.ReplicaKmsKeyID reached AWS (issue #1523)"

SSE_KMS_STATUS="$(aws s3api get-bucket-replication --bucket "${SRC_BUCKET}" --region "${REGION}" \
  --query "ReplicationConfiguration.Rules[0].SourceSelectionCriteria.SseKmsEncryptedObjects.Status" --output text)"
if [ "${SSE_KMS_STATUS}" != "Enabled" ]; then
  echo "FAIL: expected SourceSelectionCriteria.SseKmsEncryptedObjects.Status=Enabled, got ${SSE_KMS_STATUS}" >&2
  echo "      (pre-fix bug #1495: dropped -> SSE-KMS source objects silently excluded from replication)" >&2
  exit 1
fi
echo "    SourceSelectionCriteria.SseKmsEncryptedObjects reached AWS (issue #1523)"

MIN_SIZE="$(aws s3api get-bucket-lifecycle-configuration --bucket "${SRC_BUCKET}" --region "${REGION}" \
  --query "TransitionDefaultMinimumObjectSize" --output text)"
# Keep the non-default value: new buckets default to all_storage_classes_128K, so asserting that
# passes even without the write.
if [ "${MIN_SIZE}" != "varies_by_storage_class" ]; then
  echo "FAIL: expected TransitionDefaultMinimumObjectSize=varies_by_storage_class, got ${MIN_SIZE}" >&2
  echo "      (pre-fix bug #1495: it lives on the PUT REQUEST, not inside LifecycleConfiguration, so the rules-only mapper never sent it)" >&2
  exit 1
fi
echo "    LifecycleConfiguration.TransitionDefaultMinimumObjectSize reached AWS (issue #1495)"

assert_legacy_rule Enabled ""
assert_self_logging "self/" "phase 1 create"
assert_drift_clean "after the phase-1 deploy"

# S3 can change CreationDate on an in-place update. This key matches neither replication filter.
MARKER_KEY="cdkd-identity-$(node -p 'crypto.randomUUID()')"
MARKER_VERSION="$(aws s3api put-object --bucket "${SRC_BUCKET}" --region "${REGION}" \
  --key "${MARKER_KEY}" --query VersionId --output text)"
case "${MARKER_VERSION}" in
  ""|None|null) echo "FAIL: source bucket returned no marker version" >&2; exit 1 ;;
esac

echo "==> Phase 2: re-deploy (And prefix logs/ -> data/, tag unchanged)"
CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=false node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

AND_PREFIX_P2="$(aws s3api get-bucket-replication --bucket "${SRC_BUCKET}" --region "${REGION}" \
  --query "ReplicationConfiguration.Rules[0].Filter.And.Prefix" --output text)"
AND_TAG_KEY_P2="$(aws s3api get-bucket-replication --bucket "${SRC_BUCKET}" --region "${REGION}" \
  --query "ReplicationConfiguration.Rules[0].Filter.And.Tags[0].Key" --output text)"
if [ "${AND_PREFIX_P2}" != "data/" ] || [ "${AND_TAG_KEY_P2}" != "replicate" ]; then
  echo "FAIL: expected And.Prefix=data/ + tag replicate after UPDATE, got prefix=${AND_PREFIX_P2} tag=${AND_TAG_KEY_P2}" >&2
  exit 1
fi
echo "    And filter updated in place: prefix=data/, tag replicate still present"

if ! aws s3api head-object --bucket "${SRC_BUCKET}" --region "${REGION}" \
  --key "${MARKER_KEY}" --version-id "${MARKER_VERSION}" >/dev/null; then
  echo "FAIL: could not read the original source bucket's marker version after update" >&2
  exit 1
fi
delete_marker_versions
echo "    the original source bucket's marker version survived the update"

# Test key presence with jq on raw output: the CLI's --query prints nothing for {}, same as for an
# absent key.
LOGGING_P2="$(aws s3api get-bucket-logging --bucket "${SRC_BUCKET}" --region "${REGION}" --output json)"
KEY_FORMAT_P2="$(printf '%s' "${LOGGING_P2}" | jq -c '.LoggingEnabled.TargetObjectKeyFormat')"
if ! printf '%s' "${LOGGING_P2}" | jq -e '.LoggingEnabled.TargetObjectKeyFormat // {} | has("PartitionedPrefix")' >/dev/null; then
  echo "FAIL: expected LoggingEnabled.TargetObjectKeyFormat.PartitionedPrefix after the {} update, got TargetObjectKeyFormat=${KEY_FORMAT_P2}" >&2
  echo "      (pre-fix bug #7774: PartitionedPrefix: {} dropped -> FLAT key format)" >&2
  exit 1
fi
echo "    PartitionedPrefix reached AWS (issue #7774): TargetObjectKeyFormat=${KEY_FORMAT_P2}"

assert_legacy_rule Disabled "archive/"
assert_self_logging "" "phase 2 update to {}"
assert_drift_clean "after the phase-2 update"

echo "==> Phase 2a: remove the disabled legacy rule's prefix"
CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --no-capture-observed-state
if ! aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -e '
    .resources.LegacyBucket | .provisionedBy == "sdk" and (has("observedProperties") | not) and
    (.properties.ReplicationConfiguration.Rules[0] | keys == ["Destination", "Id", "Status"])
  ' >/dev/null; then
  echo "FAIL: drift must compare the legacy rule to the template with Prefix removed" >&2
  exit 1
fi
assert_legacy_rule Disabled ""
assert_drift_clean "after removing the legacy prefix"

echo "==> Phase 2b: re-deploy with BlockedEncryptionTypes: {} on the log bucket (expect a refusal)"
set +e
REFUSE_OUT="$(CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true CDKD_TEST_BLOCKED_EMPTY=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)"
REFUSE_RC=$?
set -e
if [ "${REFUSE_RC}" -eq 0 ]; then
  echo "FAIL: deploy with BlockedEncryptionTypes: {} exited 0; CloudFormation refuses it" >&2
  echo "      (pre-fix bug #7775: cdkd omitted the block and reported success)" >&2
  printf '%s\n' "${REFUSE_OUT}" | tail -20 >&2
  exit 1
fi
if ! grep -qF "BlockedEncryptionTypes must contain at least one EncryptionType" <<<"${REFUSE_OUT}"; then
  echo "FAIL: deploy failed (rc=${REFUSE_RC}) but not with the BlockedEncryptionTypes refusal:" >&2
  printf '%s\n' "${REFUSE_OUT}" | tail -20 >&2
  exit 1
fi
echo "    BlockedEncryptionTypes: {} refused (rc=${REFUSE_RC}, issue #7775)"
STATE_2B="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
if [ "$(printf '%s' "${STATE_2B}" | jq -r '.resources.LogBucket.properties.BucketName // ""')" != "${LOG_BUCKET}" ]; then
  echo "FAIL: state has no LogBucket record with BucketName=${LOG_BUCKET}" >&2
  exit 1
fi
LOG_ENC_STATE="$(printf '%s' "${STATE_2B}" | jq -c '.resources.LogBucket.properties.BucketEncryption // "absent"')"
if [ "${LOG_ENC_STATE}" != '"absent"' ]; then
  echo "FAIL: the refused deploy recorded LogBucket BucketEncryption=${LOG_ENC_STATE}" >&2
  exit 1
fi
echo "    refused deploy left the log bucket's record without BucketEncryption"
assert_drift_clean "after the refused phase-2b deploy"

echo "==> Phase 2c: revert an out-of-band status change on a V2 rule with an empty Filter"
CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true CDKD_TEST_EMPTY_FILTER=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
if ! aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -e '
    .resources.LegacyBucket | .provisionedBy == "sdk" and
    (.properties.ReplicationConfiguration.Rules[0].Filter == {}) and
    (.observedProperties.ReplicationConfiguration.Rules[0] |
      .Status == "Disabled" and .Priority == 12 and .DeleteMarkerReplication.Status == "Disabled" and
      (has("Filter") | not) and (has("Prefix") | not))
  ' >/dev/null; then
  echo "FAIL: expected a declared empty Filter and an observed V2 rule with both selectors omitted" >&2
  exit 1
fi
read_v2() {
  aws s3api get-bucket-replication --bucket "${LEGACY_BUCKET}" --region "${REGION}" --output json |
    jq -ce '.ReplicationConfiguration'
}
V2_BASELINE="$(read_v2)"
if ! jq -e --arg dst "arn:aws:s3:::${DST_BUCKET}" '
    .Rules | length == 1 and (.[0] | .ID == "test-rule" and .Destination.Bucket == $dst and
      .Status == "Disabled" and .Priority == 12 and .DeleteMarkerReplication.Status == "Disabled" and
      .Filter == {} and (has("Prefix") | not))
  ' <<<"${V2_BASELINE}" >/dev/null; then
  echo "FAIL: S3 did not return the disabled V2 rule with an empty Filter" >&2
  exit 1
fi
assert_drift_clean "before changing the V2 rule"
V2_CHANGED="$(jq -c '.Rules[0].Status = "Enabled"' <<<"${V2_BASELINE}")"
aws s3api put-bucket-replication --bucket "${LEGACY_BUCKET}" --region "${REGION}" \
  --replication-configuration "${V2_CHANGED}"
if ! read_v2 | jq -e --argjson changed "${V2_CHANGED}" '. == $changed' >/dev/null; then
  echo "FAIL: S3 did not apply the out-of-band status change" >&2
  exit 1
fi
DRIFT_RC=0
DRIFT_JSON="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json)" || DRIFT_RC=$?
if [ "${DRIFT_RC}" != 1 ] || ! jq -e '
    [.[].drifted[]] | length == 1 and (.[0] | .logicalId == "LegacyBucket" and
      any(.changes[]; .path == "ReplicationConfiguration" or (.path | startswith("ReplicationConfiguration."))))
  ' <<<"${DRIFT_JSON}" >/dev/null; then
  echo "FAIL: expected drift on the V2 replication rule (rc=${DRIFT_RC})" >&2
  printf '%s\n' "${DRIFT_JSON}" >&2
  exit 1
fi
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --revert --yes
if ! read_v2 | jq -e --argjson baseline "${V2_BASELINE}" '. == $baseline' >/dev/null; then
  echo "FAIL: drift --revert did not restore the disabled V2 rule with an empty Filter" >&2
  exit 1
fi
assert_drift_clean "after reverting the V2 rule"

echo "==> Phase 3: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

for b in "${SRC_BUCKET}" "${LEGACY_BUCKET}" "${DST_BUCKET}" "${LOG_BUCKET}"; do
  assert_gone "bucket ${b} still exists after destroy" aws s3api head-bucket --bucket "${b}" --region "${REGION}"
done
echo "    all buckets deleted"

# A KMS key cannot be deleted synchronously: PendingDeletion is its terminal state. Only
# NotFoundException may also pass.
KEY_STATE="$(aws kms describe-key --key-id "${REPLICA_KEY_ARN}" --region "${REGION}" \
  --query 'KeyMetadata.KeyState' --output text 2>&1)" || {
  if grep -q "NotFoundException" <<<"${KEY_STATE}"; then
    KEY_STATE="GONE"
  else
    echo "FAIL: describe-key failed unexpectedly: ${KEY_STATE}" >&2
    exit 1
  fi
}
if [ "${KEY_STATE}" != "PendingDeletion" ] && [ "${KEY_STATE}" != "GONE" ]; then
  echo "FAIL: expected the replica KMS key to be PendingDeletion after destroy, got '${KEY_STATE}'" >&2
  exit 1
fi
echo "    replica KMS key state: ${KEY_STATE} (7-day pending window is AWS-mandated, not an orphan)"

assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    cdkd state removed"

echo "[verify] PASS — S3 replication legacy prefix and combined And filter, all phases passed"
