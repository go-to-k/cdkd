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

cd "$(dirname "$0")"

STACK="S3TablesStack"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"

EXPECTED_ENV_TAG="cdkd-integ"
EXPECTED_TEAM_TAG="platform"
EXPECTED_BUCKET_ENV_TAG="cdkd-integ"
EXPECTED_BUCKET_TEAM_TAG="platform"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

TABLE_ARN=""
TABLE_BUCKET_ARN=""
LOG_BUCKET=""

. ../cr-log-groups.sh

OOB_NS="cdkd_oob_ns_6749"
OOB_TABLE="cdkd_oob_table_6749"
OOB_BUCKET_ARN=""

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  # Delete the out-of-stack table and namespace before destroying, or the destroy is refused.
  if [ -n "${OOB_BUCKET_ARN}" ]; then
    aws s3tables delete-table --table-bucket-arn "${OOB_BUCKET_ARN}" --namespace "${OOB_NS}" \
      --name "${OOB_TABLE}" --region "${REGION}" >/dev/null 2>&1 || true
    aws s3tables delete-namespace --table-bucket-arn "${OOB_BUCKET_ARN}" --namespace "${OOB_NS}" \
      --region "${REGION}" >/dev/null 2>&1 || true
  fi
  # Pass --state-bucket explicitly (cdk.json's placeholder poisons state destroy); keep stderr so
  # partial failures that orphan show.
  set +eu
  rm -f "${SEED_STATE:-}"
  if [ -x "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" \
      --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" \
      --yes
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  aws ssm delete-parameter --region "${REGION}" --name "/${STACK}/iceberg-table-ref" >/dev/null 2>&1 || true
  aws ssm delete-parameter --region "${REGION}" --name "/${STACK}/table-ref" >/dev/null 2>&1 || true
  sweep_stack_lambda_log_groups "${STACK}" "${REGION}"
  case "${LOG_BUCKET:-}" in
    s3tablesstack-logbucket?*) aws s3 rb "s3://${LOG_BUCKET}" --force --region "${REGION}" >/dev/null 2>&1 || true ;;
    "") ;;
    *) echo "WARN: teardown sweep refused for log bucket '${LOG_BUCKET}' (outside this stack's prefix)" >&2 ;;
  esac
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

echo "==> Phase 1: deploy with the local binary"
env -u CDKD_S3T_TEAM -u CDKD_S3T_TABLE_NAME -u CDKD_S3T_TABLE_NS node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
if [ -z "${STATE}" ]; then
  echo "FAIL: no state file at s3://${STATE_BUCKET}/${STATE_KEY} after deploy" >&2
  exit 1
fi

# Take the ARN from outputs: the Table's physicalId is `<bucketArn>|<namespace>|<name>`, not the
# table ARN.
TABLE_ARN=$(echo "${STATE}" | jq -r '.outputs.TableArn // ""')
if [ -z "${TABLE_ARN}" ] || [ "${TABLE_ARN}" = "null" ]; then
  echo "FAIL: could not resolve TableArn from state outputs" >&2
  echo "${STATE}" | jq .outputs
  exit 1
fi
echo "    resolved Table ARN: ${TABLE_ARN}"

TABLE_BUCKET_ARN=$(echo "${STATE}" | jq -r '.outputs.TableBucketArn // ""')
echo "    resolved TableBucket ARN: ${TABLE_BUCKET_ARN}"

PROVISIONED_BY=$(echo "${STATE}" | jq -r '.resources.Table.provisionedBy // "MISSING"')
if [ "${PROVISIONED_BY}" != "sdk" ]; then
  echo "FAIL: AWS::S3Tables::Table routed via '${PROVISIONED_BY}', expected 'sdk' (SDK-unwired routing flip — backfill is on the wrong path)" >&2
  exit 1
fi
echo "    OK: AWS::S3Tables::Table routed via SDK provider (provisionedBy=sdk)"

TABLE_REF=$(echo "${STATE}" | jq -r '.outputs.TableRef // ""')
if [ "${TABLE_REF}" != "${TABLE_ARN}" ]; then
  echo "FAIL: Ref(Table) output is '${TABLE_REF}', expected the TableARN '${TABLE_ARN}' (issue #5316: CloudFormation's Ref of an S3 Tables table is its ARN)" >&2
  exit 1
fi
TABLE_REF_PARAM_P1="$(aws ssm get-parameter --region "${REGION}" --name "/${STACK}/table-ref" --query 'Parameter.Value' --output text)"
if [ "${TABLE_REF_PARAM_P1}" != "${TABLE_ARN}" ]; then
  echo "FAIL: SSM parameter /${STACK}/table-ref is '${TABLE_REF_PARAM_P1}', expected the TableARN '${TABLE_ARN}' (issue #5316: Ref(Table) reached a consuming resource as something else)" >&2
  exit 1
fi
echo "    OK: Ref(Table) == TableARN in the output and in the consuming SSM parameter (issue #5316)"

set +e
TAGS_JSON=$(aws s3tables list-tags-for-resource \
  --region "${REGION}" \
  --resource-arn "${TABLE_ARN}" \
  --output json 2>/tmp/s3tables-tags-err)
TAGS_RC=$?
set -e
if [ "${TAGS_RC}" -ne 0 ] || [ -z "${TAGS_JSON}" ]; then
  echo "FAIL: ListTagsForResource exited ${TAGS_RC} for ${TABLE_ARN}" >&2
  echo "stdout: ${TAGS_JSON}" >&2
  echo "stderr:" >&2
  cat /tmp/s3tables-tags-err >&2 || true
  exit 1
fi

# S3 Tables returns tags as a flat `{key: value}` map, not CFn's `[{Key, Value}]`.
ACTUAL_ENV=$(echo "${TAGS_JSON}" | jq -r '.tags.env // "MISSING"')
ACTUAL_TEAM=$(echo "${TAGS_JSON}" | jq -r '.tags.team // "MISSING"')

if [ "${ACTUAL_ENV}" != "${EXPECTED_ENV_TAG}" ]; then
  echo "FAIL: env tag is '${ACTUAL_ENV}', expected '${EXPECTED_ENV_TAG}' (Tags silent-drop NOT closed)" >&2
  echo "${TAGS_JSON}" | jq .
  exit 1
fi
echo "    OK: env tag == '${EXPECTED_ENV_TAG}' on AWS (Tags silent-drop CLOSED by #609)"

if [ "${ACTUAL_TEAM}" != "${EXPECTED_TEAM_TAG}" ]; then
  echo "FAIL: team tag is '${ACTUAL_TEAM}', expected '${EXPECTED_TEAM_TAG}'" >&2
  exit 1
fi
echo "    OK: team tag == '${EXPECTED_TEAM_TAG}' on AWS"

if [ -z "${TABLE_BUCKET_ARN}" ] || [ "${TABLE_BUCKET_ARN}" = "null" ]; then
  echo "FAIL: TableBucketArn output is empty/null — cannot run TableBucket tag assertion" >&2
  exit 1
fi

set +e
BUCKET_TAGS_JSON=$(aws s3tables list-tags-for-resource \
  --region "${REGION}" \
  --resource-arn "${TABLE_BUCKET_ARN}" \
  --output json 2>/tmp/s3tables-bucket-tags-err)
BUCKET_TAGS_RC=$?
set -e
if [ "${BUCKET_TAGS_RC}" -ne 0 ] || [ -z "${BUCKET_TAGS_JSON}" ]; then
  echo "FAIL: ListTagsForResource exited ${BUCKET_TAGS_RC} for ${TABLE_BUCKET_ARN}" >&2
  echo "stdout: ${BUCKET_TAGS_JSON}" >&2
  echo "stderr:" >&2
  cat /tmp/s3tables-bucket-tags-err >&2 || true
  exit 1
fi

ACTUAL_BUCKET_ENV=$(echo "${BUCKET_TAGS_JSON}" | jq -r '.tags["bucket-env"] // "MISSING"')
ACTUAL_BUCKET_TEAM=$(echo "${BUCKET_TAGS_JSON}" | jq -r '.tags["bucket-team"] // "MISSING"')

if [ "${ACTUAL_BUCKET_ENV}" != "${EXPECTED_BUCKET_ENV_TAG}" ]; then
  echo "FAIL: bucket-env tag is '${ACTUAL_BUCKET_ENV}', expected '${EXPECTED_BUCKET_ENV_TAG}' (TableBucket Tags silent-drop NOT closed)" >&2
  echo "${BUCKET_TAGS_JSON}" | jq .
  exit 1
fi
echo "    OK: bucket-env tag == '${EXPECTED_BUCKET_ENV_TAG}' on AWS (TableBucket Tags silent-drop CLOSED by #609 / U)"

if [ "${ACTUAL_BUCKET_TEAM}" != "${EXPECTED_BUCKET_TEAM_TAG}" ]; then
  echo "FAIL: bucket-team tag is '${ACTUAL_BUCKET_TEAM}', expected '${EXPECTED_BUCKET_TEAM_TAG}'" >&2
  exit 1
fi
echo "    OK: bucket-team tag == '${EXPECTED_BUCKET_TEAM_TAG}' on AWS"

BUCKET_PROVISIONED_BY=$(echo "${STATE}" | jq -r '.resources.TableBucket.provisionedBy // "MISSING"')
if [ "${BUCKET_PROVISIONED_BY}" != "sdk" ]; then
  echo "FAIL: AWS::S3Tables::TableBucket routed via '${BUCKET_PROVISIONED_BY}', expected 'sdk' (SDK-unwired routing flip)" >&2
  exit 1
fi
echo "    OK: AWS::S3Tables::TableBucket routed via SDK provider (provisionedBy=sdk)"

ICEBERG_TABLE_NAME="cdkd_integ_cc_tbl"

ICEBERG_PROVISIONED_BY=$(echo "${STATE}" | jq -r '.resources.IcebergTable.provisionedBy // "MISSING"')
ICEBERG_PHYSICAL_ID=$(echo "${STATE}" | jq -r '.resources.IcebergTable.physicalId // ""')
if [ "${ICEBERG_PROVISIONED_BY}" != "sdk" ] || [ "${ICEBERG_PHYSICAL_ID}" != "${TABLE_BUCKET_ARN}|cdkd_integ_ns|${ICEBERG_TABLE_NAME}" ]; then
  echo "FAIL: IcebergTable routed via '${ICEBERG_PROVISIONED_BY}' with physicalId '${ICEBERG_PHYSICAL_ID}', expected 'sdk' with '${TABLE_BUCKET_ARN}|cdkd_integ_ns|${ICEBERG_TABLE_NAME}' (issue #2762: its configuration properties must not route it to Cloud Control)" >&2
  exit 1
fi
echo "    OK: IcebergTable routed via the SDK provider (provisionedBy=sdk, composite physicalId; issue #2762)"

EXPECTED_ICEBERG_ARN=$(echo "${STATE}" | jq -r '.outputs.IcebergTableArn // ""')
case "${EXPECTED_ICEBERG_ARN}" in
  arn:*:s3tables:*/table/*) ;;
  *)
    echo "FAIL: IcebergTableArn output is '${EXPECTED_ICEBERG_ARN}', expected an S3 Tables table ARN" >&2
    echo "${STATE}" | jq .outputs
    exit 1
    ;;
esac

ICEBERG_REF=$(echo "${STATE}" | jq -r '.outputs.IcebergTableRef // ""')
if [ "${ICEBERG_REF}" != "${EXPECTED_ICEBERG_ARN}" ] || [ "${ICEBERG_REF}" = "${ICEBERG_TABLE_NAME}" ]; then
  echo "FAIL: Ref(IcebergTable) output is '${ICEBERG_REF}', expected the TableARN '${EXPECTED_ICEBERG_ARN}' (issue #5316)" >&2
  echo "${STATE}" | jq .outputs
  exit 1
fi
echo "    OK: Ref(IcebergTable) output == TableARN '${EXPECTED_ICEBERG_ARN}' (issue #5316)"

REF_PARAM_NAME=$(echo "${STATE}" | jq -r '.outputs.IcebergTableRefParamName // ""')
if [ -z "${REF_PARAM_NAME}" ] || [ "${REF_PARAM_NAME}" = "null" ]; then
  echo "FAIL: could not resolve IcebergTableRefParamName from state outputs" >&2
  exit 1
fi
set +e
SSM_VALUE=$(aws ssm get-parameter \
  --region "${REGION}" \
  --name "${REF_PARAM_NAME}" \
  --query 'Parameter.Value' \
  --output text 2>/tmp/s3tables-ssm-err)
SSM_RC=$?
set -e
if [ "${SSM_RC}" -ne 0 ]; then
  echo "FAIL: ssm get-parameter exited ${SSM_RC} for ${REF_PARAM_NAME}" >&2
  cat /tmp/s3tables-ssm-err >&2 || true
  exit 1
fi
if [ "${SSM_VALUE}" != "${EXPECTED_ICEBERG_ARN}" ]; then
  echo "FAIL: SSM parameter '${REF_PARAM_NAME}' value is '${SSM_VALUE}', expected the TableARN '${EXPECTED_ICEBERG_ARN}' (Ref(IcebergTable) reached a consuming resource as something else)" >&2
  exit 1
fi
echo "    OK: consuming SSM parameter value == TableARN (Ref reached AWS correctly)"

bucket_ufr() { # usage: bucket_ufr -> "<status> <unreferencedDays> <nonCurrentDays>"
  aws s3tables get-table-bucket-maintenance-configuration --region "${REGION}" \
    --table-bucket-arn "${TABLE_BUCKET_ARN}" --output json \
    | jq -r '.configuration.icebergUnreferencedFileRemoval | "\(.status) \(.settings.icebergUnreferencedFileRemoval.unreferencedDays) \(.settings.icebergUnreferencedFileRemoval.nonCurrentDays)"'
}
table_maintenance() { # usage: table_maintenance -> "<compaction status> <target MB> <snapshot status> <min> <max age>"
  aws s3tables get-table-maintenance-configuration --region "${REGION}" \
    --table-bucket-arn "${TABLE_BUCKET_ARN}" --namespace cdkd_integ_ns --name "${ICEBERG_TABLE_NAME}" --output json \
    | jq -r '.configuration | "\(.icebergCompaction.status) \(.icebergCompaction.settings.icebergCompaction.targetFileSizeMB) \(.icebergSnapshotManagement.status) \(.icebergSnapshotManagement.settings.icebergSnapshotManagement.minSnapshotsToKeep) \(.icebergSnapshotManagement.settings.icebergSnapshotManagement.maxSnapshotAgeHours)"'
}
BUCKET_STORAGE_CLASS="$(aws s3tables get-table-bucket-storage-class --region "${REGION}" --table-bucket-arn "${TABLE_BUCKET_ARN}" --query 'storageClassConfiguration.storageClass' --output text)"
if [ "${BUCKET_STORAGE_CLASS}" != "INTELLIGENT_TIERING" ]; then
  echo "FAIL: TableBucket storage class is '${BUCKET_STORAGE_CLASS}', expected 'INTELLIGENT_TIERING' (issue #2762: StorageClassConfiguration did not reach CreateTableBucket)" >&2
  exit 1
fi
# The metrics Get answers NotFound unless metrics are configured.
if ! aws s3tables get-table-bucket-metrics-configuration --region "${REGION}" --table-bucket-arn "${TABLE_BUCKET_ARN}" >/dev/null; then
  echo "FAIL: TableBucket has no metrics configuration (issue #2762: MetricsConfiguration Enabled did not reach PutTableBucketMetricsConfiguration)" >&2
  exit 1
fi
BUCKET_UFR="$(bucket_ufr)"
if [ "${BUCKET_UFR}" != "enabled 5 7" ]; then
  echo "FAIL: TableBucket unreferenced file removal is '${BUCKET_UFR}', expected 'enabled 5 7' (issue #2762: UnreferencedFileRemoval did not reach PutTableBucketMaintenanceConfiguration)" >&2
  exit 1
fi
echo "    OK: TableBucket storage class, metrics and unreferenced file removal on AWS (issue #2762)"

# The AWS CLI has no get-table-bucket-logging verb, so read it with the SDK resolved from the repo
# root.
REPO_ROOT="$(cd "${PWD}/../../.." && pwd)"
LOG_BUCKET="$(echo "${STATE}" | jq -r '.outputs.LogBucketName // ""')"
case "${LOG_BUCKET}" in
  ""|null) echo "FAIL: LogBucketName output is empty (issue #6167)" >&2; exit 1 ;;
esac
bucket_logging() { # usage: bucket_logging -> "<target bucket> <prefix> <date source>" | "off"
  TABLE_BUCKET_ARN="${TABLE_BUCKET_ARN}" REGION="${REGION}" REPO_ROOT="${REPO_ROOT}" node -e '
    const sdk = require(require.resolve("@aws-sdk/client-s3tables", { paths: [process.env.REPO_ROOT] }));
    new sdk.S3TablesClient({ region: process.env.REGION })
      .send(new sdk.GetTableBucketLoggingCommand({ tableBucketARN: process.env.TABLE_BUCKET_ARN }))
      .then((r) => {
        const l = r.tableBucketLoggingStatus?.loggingEnabled;
        console.log(l === undefined ? "off"
          : `${l.targetBucket} ${l.targetPrefix} ${l.targetObjectKeyFormat?.partitionedPrefix?.partitionDateSource ?? "<no date source>"}`);
      })
      .catch((e) => {
        console.error(`FAIL: GetTableBucketLogging ${process.env.TABLE_BUCKET_ARN}: ${e.name}: ${e.message}`);
        process.exit(1);
      });
  ' || return 1
}
# GetTableBucketLogging read-after-write consistency is unverified: wait for the expected value
# before running drift.
await_bucket_logging() { # usage: await_bucket_logging "<expected>"
  local seen="" i
  for i in 1 2 3 4 5 6 7 8 9 10 11 12; do
    seen="$(bucket_logging)" || return 1
    [ "${seen}" = "$1" ] && break
    sleep 5
  done
  printf '%s\n' "${seen}"
}
BUCKET_LOGGING="$(bucket_logging)"
if [ "${BUCKET_LOGGING}" != "${LOG_BUCKET} cdkd-logs-v1/ EventTime" ]; then
  echo "FAIL: TableBucket logging is '${BUCKET_LOGGING}', expected '${LOG_BUCKET} cdkd-logs-v1/ EventTime' (issue #6167: LoggingConfiguration did not reach PutTableBucketLogging)" >&2
  exit 1
fi
echo "    OK: TableBucket logging to ${LOG_BUCKET} on AWS (issue #6167)"

TABLE_STORAGE_CLASS="$(aws s3tables get-table-storage-class --region "${REGION}" --table-bucket-arn "${TABLE_BUCKET_ARN}" --namespace cdkd_integ_ns --name "${ICEBERG_TABLE_NAME}" --query 'storageClassConfiguration.storageClass' --output text)"
if [ "${TABLE_STORAGE_CLASS}" != "INTELLIGENT_TIERING" ]; then
  echo "FAIL: IcebergTable storage class is '${TABLE_STORAGE_CLASS}', expected 'INTELLIGENT_TIERING' (issue #2762: StorageClassConfiguration did not reach CreateTable)" >&2
  exit 1
fi
METADATA_LOCATION="$(aws s3tables get-table-metadata-location --region "${REGION}" --table-bucket-arn "${TABLE_BUCKET_ARN}" --namespace cdkd_integ_ns --name "${ICEBERG_TABLE_NAME}" --query 'metadataLocation' --output text)"
case "${METADATA_LOCATION}" in
  s3://*) ;;
  *)
    echo "FAIL: IcebergTable metadata location is '${METADATA_LOCATION}', expected an s3:// URI (issue #2762: IcebergMetadata did not reach CreateTable)" >&2
    exit 1
    ;;
esac
ICEBERG_MAINTENANCE="$(table_maintenance)"
# The template sets no target file size, so AWS may report a default or none.
case "${ICEBERG_MAINTENANCE}" in
  "disabled "*" enabled 2 200") ;;
  *)
    echo "FAIL: IcebergTable maintenance is '${ICEBERG_MAINTENANCE}', expected 'disabled <any> enabled 2 200' (issue #2762: Compaction / SnapshotManagement did not reach PutTableMaintenanceConfiguration)" >&2
    exit 1
    ;;
esac
echo "    OK: IcebergTable storage class, metadata, compaction and snapshot management on AWS (issue #2762)"

assert_no_drift() { # usage: assert_no_drift "<phase label>"
  local out rc
  set +e
  out="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)"
  rc=$?
  set -e
  if [ "${rc}" -ne 0 ]; then
    echo "FAIL: $1: cdkd drift exited ${rc} on an untouched stack (issue #2762 readback; 1 = drift, 2 = command error):" >&2
    printf '%s\n' "${out}" >&2
    exit 1
  fi
  echo "    OK: $1: cdkd drift reports no drift"
}
assert_no_drift "Phase 1"

put_compaction() { # usage: put_compaction <value json>
  aws s3tables put-table-maintenance-configuration --region "${REGION}" \
    --table-bucket-arn "${TABLE_BUCKET_ARN}" --namespace cdkd_integ_ns --name "${ICEBERG_TABLE_NAME}" \
    --type icebergCompaction --value "$1" >/dev/null
}
ORIGINAL_COMPACTION="$(aws s3tables get-table-maintenance-configuration --region "${REGION}" \
  --table-bucket-arn "${TABLE_BUCKET_ARN}" --namespace cdkd_integ_ns --name "${ICEBERG_TABLE_NAME}" --output json \
  | jq -c '.configuration.icebergCompaction')"
case "${ORIGINAL_COMPACTION}" in
  '{'*'"disabled"'*) ;;
  *) echo "FAIL: IcebergTable compaction before the positive control is '${ORIGINAL_COMPACTION}', expected a disabled configuration" >&2; exit 1 ;;
esac
put_compaction '{"status":"enabled"}'
set +e
DRIFT_OUT="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)"
DRIFT_RC=$?
set -e
if [ "${DRIFT_RC}" -ne 1 ] || ! grep -q "Compaction" <<<"${DRIFT_OUT}"; then
  echo "FAIL: cdkd drift exited ${DRIFT_RC} after an out-of-band compaction change, expected 1 naming Compaction (issue #2762: the readback does not see the change):" >&2
  printf '%s\n' "${DRIFT_OUT}" >&2
  exit 1
fi
echo "    OK: an out-of-band compaction change is reported as drift (issue #2762)"
put_compaction "${ORIGINAL_COMPACTION}"
assert_no_drift "Phase 1 after restoring compaction"

ORIG_8448_STATE="$(mktemp)"
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${ORIG_8448_STATE}" >/dev/null \
  || { rm -f "${ORIG_8448_STATE}"; echo "FAIL: could not save the state before Phase 1a' (issue #8448)" >&2; exit 1; }
CAPTURED_8448_CLASS="$(jq -r '.resources.IcebergTable.observedProperties.StorageClassConfiguration.StorageClass // "MISSING"' "${ORIG_8448_STATE}")" \
  || { rm -f "${ORIG_8448_STATE}"; echo "FAIL: could not parse the saved state before Phase 1a' (issue #8448)" >&2; exit 1; }
if [ "${CAPTURED_8448_CLASS}" != "INTELLIGENT_TIERING" ]; then
  echo "FAIL: IcebergTable's observed baseline holds storage class '${CAPTURED_8448_CLASS}', expected 'INTELLIGENT_TIERING' (issue #8448: the read does not return StorageClassConfiguration)" >&2
  rm -f "${ORIG_8448_STATE}"
  exit 1
fi
fail_8448() { # usage: fail_8448 <message> [<output>]: restore the state, then fail
  aws s3 cp "${ORIG_8448_STATE}" "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null || true
  rm -f "${ORIG_8448_STATE}"
  echo "FAIL: $1" >&2
  [ -z "${2:-}" ] || printf '%s\n' "$2" >&2
  exit 1
}
seed_8448_state() { # usage: seed_8448_state <jq filter over the original state>
  local seeded
  seeded="$(mktemp)"
  jq "$1" "${ORIG_8448_STATE}" > "${seeded}" || { rm -f "${seeded}"; fail_8448 "could not build the seeded state (issue #8448)"; }
  aws s3 cp "${seeded}" "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null \
    || { rm -f "${seeded}"; fail_8448 "could not upload the seeded state (issue #8448)"; }
  rm -f "${seeded}"
}
# Both sides: with only the baseline moved, AWS holds what the deploy sent and the revert is refused for that.
seed_8448_state '.resources.IcebergTable.observedProperties.StorageClassConfiguration.StorageClass = "STANDARD"
  | .resources.IcebergTable.properties.StorageClassConfiguration.StorageClass = "STANDARD"'
set +e
DRIFT_8448_OUT="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)"
DRIFT_8448_RC=$?
set -e
if [ "${DRIFT_8448_RC}" -ne 1 ] || ! grep -q "StorageClassConfiguration" <<<"${DRIFT_8448_OUT}"; then
  fail_8448 "cdkd drift exited ${DRIFT_8448_RC} against a baseline naming STANDARD while AWS holds INTELLIGENT_TIERING, expected 1 naming StorageClassConfiguration (issue #8448):" "${DRIFT_8448_OUT}"
fi
echo "    OK: a storage class differing from the baseline is reported as drift (issue #8448)"
set +e
REVERT_8448_OUT="$(node "${LOCAL_DIST}" drift "${STACK}" --revert --yes --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)"
REVERT_8448_RC=$?
set -e
if [ "${REVERT_8448_RC}" -eq 0 ] || ! grep -q "create-only property StorageClassConfiguration drifted" <<<"${REVERT_8448_OUT}"; then
  fail_8448 "cdkd drift --revert exited ${REVERT_8448_RC}, expected a non-zero exit refusing the create-only StorageClassConfiguration (issue #8448):" "${REVERT_8448_OUT}"
fi
REVERTED_8448_CLASS="$(aws s3tables get-table-storage-class --region "${REGION}" --table-bucket-arn "${TABLE_BUCKET_ARN}" --namespace cdkd_integ_ns --name "${ICEBERG_TABLE_NAME}" --query 'storageClassConfiguration.storageClass' --output text)" \
  || fail_8448 "could not read the IcebergTable storage class after the refused revert (issue #8448)"
if [ "${REVERTED_8448_CLASS}" != "INTELLIGENT_TIERING" ]; then
  fail_8448 "IcebergTable storage class is '${REVERTED_8448_CLASS}' after the refused revert, expected 'INTELLIGENT_TIERING' (issue #8448)"
fi
echo "    OK: the revert of a drifted storage class is refused and AWS is unchanged (issue #8448)"
seed_8448_state 'del(.resources.IcebergTable.observedProperties.StorageClassConfiguration)
  | .resources.IcebergTable.properties.StorageClassConfiguration.StorageClass = "STANDARD"'
set +e
LEGACY_8448_OUT="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)"
LEGACY_8448_RC=$?
set -e
if [ "${LEGACY_8448_RC}" -ne 1 ] || ! grep -q "StorageClassConfiguration" <<<"${LEGACY_8448_OUT}"; then
  fail_8448 "cdkd drift exited ${LEGACY_8448_RC} on a baseline without the storage class and a declared STANDARD while AWS holds INTELLIGENT_TIERING, expected 1 naming StorageClassConfiguration (issue #8448: the pre-read baseline was not completed from the template):" "${LEGACY_8448_OUT}"
fi
echo "    OK: a pre-read baseline is completed from the declared storage class (issue #8448)"
seed_8448_state 'del(.resources.IcebergTable.observedProperties.StorageClassConfiguration)'
set +e
CLEAN_8448_OUT="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)"
CLEAN_8448_RC=$?
set -e
if [ "${CLEAN_8448_RC}" -ne 0 ]; then
  fail_8448 "cdkd drift exited ${CLEAN_8448_RC} on a baseline captured before the storage class was read, expected 0 (issue #8448):" "${CLEAN_8448_OUT}"
fi
echo "    OK: a baseline captured before the storage class was read compares clean (issue #8448)"
aws s3 cp "${ORIG_8448_STATE}" "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null \
  || fail_8448 "could not restore the original state after Phase 1a' (issue #8448)"
rm -f "${ORIG_8448_STATE}"
assert_no_drift "Phase 1a' after restoring the state (issue #8448)"

UPDATED_TEAM_TAG="platform-updated"
state_physical_id() { # usage: state_physical_id <logical id>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r --arg id "$1" '.resources[$id].physicalId // ""'
}
tag_value() { # usage: tag_value <resource arn> <tag key>
  aws s3tables list-tags-for-resource --region "${REGION}" --resource-arn "$1" --output json \
    | jq -r --arg k "$2" '.tags[$k] // "MISSING"'
}
require_value() { # usage: require_value <description> <value>
  case "$2" in
    ""|None|null) echo "FAIL: $1 is empty (got '$2')" >&2; exit 1 ;;
  esac
}
PRE_BUCKET_ID="$(state_physical_id TableBucket)"
require_value "TableBucket physicalId before Phase 1b" "${PRE_BUCKET_ID}"
PRE_TABLE_ID="$(state_physical_id Table)"
require_value "Table physicalId before Phase 1b" "${PRE_TABLE_ID}"

echo "==> Phase 1b: redeploy with changed bucket-team / team tag values"
env -u CDKD_S3T_TABLE_NAME -u CDKD_S3T_TABLE_NS CDKD_S3T_TEAM="${UPDATED_TEAM_TAG}" \
  node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

POST_BUCKET_ID="$(state_physical_id TableBucket)"
require_value "TableBucket physicalId after Phase 1b" "${POST_BUCKET_ID}"
POST_TABLE_ID="$(state_physical_id Table)"
require_value "Table physicalId after Phase 1b" "${POST_TABLE_ID}"
if [ "${POST_BUCKET_ID}" != "${PRE_BUCKET_ID}" ] || [ "${POST_TABLE_ID}" != "${PRE_TABLE_ID}" ]; then
  echo "FAIL: Phase 1b replaced a resource (TableBucket ${PRE_BUCKET_ID} -> ${POST_BUCKET_ID}, Table ${PRE_TABLE_ID} -> ${POST_TABLE_ID}); a tag change must update in place (issue #2613)" >&2
  exit 1
fi
POST_BUCKET_TEAM="$(tag_value "${TABLE_BUCKET_ARN}" bucket-team)"
if [ "${POST_BUCKET_TEAM}" != "${UPDATED_TEAM_TAG}" ]; then
  echo "FAIL: bucket-team tag is '${POST_BUCKET_TEAM}' after Phase 1b, expected '${UPDATED_TEAM_TAG}' (issue #2613: the TableBucket update() did not apply)" >&2
  exit 1
fi
POST_TABLE_TEAM="$(tag_value "${TABLE_ARN}" team)"
if [ "${POST_TABLE_TEAM}" != "${UPDATED_TEAM_TAG}" ]; then
  echo "FAIL: team tag is '${POST_TABLE_TEAM}' after Phase 1b, expected '${UPDATED_TEAM_TAG}' (issue #2613: the Table update() did not apply)" >&2
  exit 1
fi
echo "    OK: TableBucket and Table tags updated in place (issue #2613)"
POST_ICEBERG_ID="$(state_physical_id IcebergTable)"
if [ "${POST_ICEBERG_ID}" != "${ICEBERG_PHYSICAL_ID}" ]; then
  echo "FAIL: Phase 1b replaced the IcebergTable (${ICEBERG_PHYSICAL_ID} -> ${POST_ICEBERG_ID}); a Compaction change must update in place (issue #2762)" >&2
  exit 1
fi
POST_UFR="$(bucket_ufr)"
if [ "${POST_UFR}" != "enabled 6 7" ]; then
  echo "FAIL: TableBucket unreferenced file removal is '${POST_UFR}' after Phase 1b, expected 'enabled 6 7' (issue #2762: the update did not reach PutTableBucketMaintenanceConfiguration)" >&2
  exit 1
fi
POST_MAINTENANCE="$(table_maintenance)"
if [ "${POST_MAINTENANCE}" != "enabled 256 enabled 2 200" ]; then
  echo "FAIL: IcebergTable maintenance is '${POST_MAINTENANCE}' after Phase 1b, expected 'enabled 256 enabled 2 200' (issue #2762: the update did not reach PutTableMaintenanceConfiguration)" >&2
  exit 1
fi
echo "    OK: UnreferencedFileRemoval and Compaction updated in place (issue #2762)"
POST_LOGGING="$(await_bucket_logging "${LOG_BUCKET} cdkd-logs-v2/ DeliveryTime")"
if [ "${POST_LOGGING}" != "${LOG_BUCKET} cdkd-logs-v2/ DeliveryTime" ]; then
  echo "FAIL: TableBucket logging is '${POST_LOGGING}' after Phase 1b, expected '${LOG_BUCKET} cdkd-logs-v2/ DeliveryTime' (issue #6167: the update did not reach PutTableBucketLogging)" >&2
  exit 1
fi
echo "    OK: LoggingConfiguration updated in place (issue #6167)"
assert_gone "TableBucket metrics configuration still exists after Phase 1b removed MetricsConfiguration (issue #2762)" \
  aws s3tables get-table-bucket-metrics-configuration --region "${REGION}" --table-bucket-arn "${TABLE_BUCKET_ARN}"
echo "    OK: removing MetricsConfiguration deleted the bucket's metrics configuration (issue #2762)"
assert_no_drift "Phase 1b"

RENAMED_TABLE="cdkd_integ_tbl_renamed"
RENAMED_NS="cdkd_integ_ns2"
echo "==> Phase 1c: redeploy renaming the Table and moving it to ${RENAMED_NS}"
CDKD_S3T_TEAM="${UPDATED_TEAM_TAG}" CDKD_S3T_TABLE_NAME="${RENAMED_TABLE}" \
  CDKD_S3T_TABLE_NS="${RENAMED_NS}" node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

LIVE_TABLE_JSON="$(aws s3tables get-table --region "${REGION}" --table-arn "${TABLE_ARN}" --output json)"
LIVE_NAME="$(printf '%s' "${LIVE_TABLE_JSON}" | jq -r '.name // ""')"
LIVE_NS="$(printf '%s' "${LIVE_TABLE_JSON}" | jq -r '.namespace[0] // ""')"
if [ "${LIVE_NAME}" != "${RENAMED_TABLE}" ] || [ "${LIVE_NS}" != "${RENAMED_NS}" ]; then
  echo "FAIL: table ${TABLE_ARN} is '${LIVE_NS}.${LIVE_NAME}' on AWS after Phase 1c, expected '${RENAMED_NS}.${RENAMED_TABLE}' (issue #5313: the rename did not reach AWS)" >&2
  exit 1
fi
echo "    OK: table renamed on AWS to ${RENAMED_NS}.${RENAMED_TABLE} under the same TableARN"

RENAMED_TABLE_ID="$(state_physical_id Table)"
EXPECTED_RENAMED_ID="${TABLE_BUCKET_ARN}|${RENAMED_NS}|${RENAMED_TABLE}"
if [ "${RENAMED_TABLE_ID}" != "${EXPECTED_RENAMED_ID}" ]; then
  echo "FAIL: Table physicalId is '${RENAMED_TABLE_ID}' after Phase 1c, expected '${EXPECTED_RENAMED_ID}' (issue #5313)" >&2
  exit 1
fi
RENAMED_TABLE_ARN="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '.outputs.TableArn // ""')"
if [ "${RENAMED_TABLE_ARN}" != "${TABLE_ARN}" ]; then
  echo "FAIL: TableArn output is '${RENAMED_TABLE_ARN}' after Phase 1c, expected the unchanged '${TABLE_ARN}' (a rename is in place, not a replacement)" >&2
  exit 1
fi
RENAMED_TEAM="$(tag_value "${TABLE_ARN}" team)"
if [ "${RENAMED_TEAM}" != "${UPDATED_TEAM_TAG}" ]; then
  echo "FAIL: team tag is '${RENAMED_TEAM}' after Phase 1c, expected '${UPDATED_TEAM_TAG}'" >&2
  exit 1
fi
assert_gone "a table still answers to the old name cdkd_integ_ns.cdkd_integ_tbl after Phase 1c" \
  aws s3tables get-table --region "${REGION}" --table-bucket-arn "${TABLE_BUCKET_ARN}" \
  --namespace cdkd_integ_ns --name cdkd_integ_tbl
echo "    OK: state records ${EXPECTED_RENAMED_ID}; TableArn and tags unchanged; old name gone (issue #5313)"

RENAMED_BUCKET_ID="$(state_physical_id TableBucket)"
if [ "${RENAMED_BUCKET_ID}" != "${PRE_BUCKET_ID}" ]; then
  echo "FAIL: Phase 1c replaced the TableBucket (${PRE_BUCKET_ID} -> ${RENAMED_BUCKET_ID}); removing LoggingConfiguration must update in place (issue #6167)" >&2
  exit 1
fi
REMOVED_LOGGING="$(await_bucket_logging off)"
if [ "${REMOVED_LOGGING}" != "off" ]; then
  echo "FAIL: TableBucket logging is '${REMOVED_LOGGING}' after Phase 1c removed LoggingConfiguration, expected 'off' (issue #6167)" >&2
  exit 1
fi
echo "    OK: removing LoggingConfiguration turned the bucket's logging off (issue #6167)"
assert_no_drift "Phase 1c"

RENAMED_TABLE_REF="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '.outputs.TableRef // ""')"
if [ "${RENAMED_TABLE_REF}" != "${TABLE_ARN}" ]; then
  echo "FAIL: TableRef output is '${RENAMED_TABLE_REF}' after Phase 1c, expected the unchanged TableARN '${TABLE_ARN}' (issue #5316)" >&2
  exit 1
fi
TABLE_REF_PARAM="$(aws ssm get-parameter --region "${REGION}" --name "/${STACK}/table-ref" --query 'Parameter.Value' --output text)"
if [ "${TABLE_REF_PARAM}" != "${TABLE_ARN}" ]; then
  echo "FAIL: SSM parameter /${STACK}/table-ref is '${TABLE_REF_PARAM}' after Phase 1c, expected the unchanged TableARN '${TABLE_ARN}' (issue #5316)" >&2
  exit 1
fi
echo "    OK: the Table's Ref and its reader keep the TableARN across the rename"

SEED_STATE="$(mktemp)"
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - \
  | jq --arg v "${RENAMED_TABLE}" --arg cc "${ICEBERG_TABLE_NAME}" '
      def seed($id; $val):
        if .resources[$id].properties.Value == null then error("\($id).properties.Value missing") else . end
        | .resources[$id].properties.Value = $val
        | if .resources[$id].observedProperties.Value != null
          then .resources[$id].observedProperties.Value = $val else . end;
      seed("TableRefParam"; $v) | seed("IcebergTableRefParam"; $cc)
      | if .resources.Table.attributes.TableARN == null then error("Table.attributes.TableARN missing") else . end
      | del(.resources.Table.attributes.TableARN)' > "${SEED_STATE}"
SEEDED_VALUE="$(jq -r '.resources.TableRefParam.properties.Value + "," + .resources.IcebergTableRefParam.properties.Value' "${SEED_STATE}")"
SEEDED_TABLE_ARN="$(jq -r '.resources.Table.attributes.TableARN // "absent"' "${SEED_STATE}")"
if [ "${SEEDED_VALUE}" != "${RENAMED_TABLE},${ICEBERG_TABLE_NAME}" ] || [ "${SEEDED_TABLE_ARN}" != "absent" ]; then
  echo "FAIL: could not seed the reader records with '${RENAMED_TABLE},${ICEBERG_TABLE_NAME}' and drop Table's TableARN (got '${SEEDED_VALUE}', TableARN '${SEEDED_TABLE_ARN}')" >&2
  rm -f "${SEED_STATE}"
  exit 1
fi
aws s3 cp "${SEED_STATE}" "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null
rm -f "${SEED_STATE}"
aws ssm put-parameter --region "${REGION}" --name "/${STACK}/table-ref" --type String \
  --value "${RENAMED_TABLE}" --overwrite >/dev/null
aws ssm put-parameter --region "${REGION}" --name "${REF_PARAM_NAME}" --type String \
  --value "${ICEBERG_TABLE_NAME}" --overwrite >/dev/null

echo "==> Phase 1d: redeploy over a reader recorded with the table name"
CDKD_S3T_TEAM="${UPDATED_TEAM_TAG}" CDKD_S3T_TABLE_NAME="${RENAMED_TABLE}" \
  CDKD_S3T_TABLE_NS="${RENAMED_NS}" node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

CONVERGED_PARAM="$(aws ssm get-parameter --region "${REGION}" --name "/${STACK}/table-ref" --query 'Parameter.Value' --output text)"
if [ "${CONVERGED_PARAM}" != "${TABLE_ARN}" ]; then
  echo "FAIL: SSM parameter /${STACK}/table-ref is '${CONVERGED_PARAM}' after Phase 1d, expected the TableARN '${TABLE_ARN}' (issue #5316: a reader recorded with the table name was not rewritten)" >&2
  exit 1
fi
CONVERGED_STATE="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
CONVERGED_RECORD="$(printf '%s' "${CONVERGED_STATE}" | jq -r '.resources.TableRefParam.properties.Value // ""')"
if [ "${CONVERGED_RECORD}" != "${TABLE_ARN}" ]; then
  echo "FAIL: TableRefParam records Value '${CONVERGED_RECORD}' after Phase 1d, expected the TableARN '${TABLE_ARN}' (issue #5316)" >&2
  exit 1
fi
HEALED_TABLE_ARN="$(printf '%s' "${CONVERGED_STATE}" | jq -r '.resources.Table.attributes.TableARN // ""')"
if [ "${HEALED_TABLE_ARN}" != "${TABLE_ARN}" ]; then
  echo "FAIL: Table records TableARN '${HEALED_TABLE_ARN}' after Phase 1d, expected the healed '${TABLE_ARN}' (issue #5316: a record with no TableARN was not re-read from AWS)" >&2
  exit 1
fi
CONVERGED_CC_PARAM="$(aws ssm get-parameter --region "${REGION}" --name "${REF_PARAM_NAME}" --query 'Parameter.Value' --output text)"
if [ "${CONVERGED_CC_PARAM}" != "${EXPECTED_ICEBERG_ARN}" ]; then
  echo "FAIL: SSM parameter ${REF_PARAM_NAME} is '${CONVERGED_CC_PARAM}' after Phase 1d, expected the TableARN '${EXPECTED_ICEBERG_ARN}' (issue #5316: the IcebergTable's reader recorded with the name was not rewritten)" >&2
  exit 1
fi
echo "    OK: readers recorded with the table name are rewritten to the TableARN for both tables (issue #5316)"

SEED_STATE="$(mktemp)"
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - \
  | jq '
      if .resources.IcebergTable.properties.StorageClassConfiguration == null
      then error("IcebergTable.properties.StorageClassConfiguration missing") else . end
      | if .resources.IcebergTable.provisionedBy != "sdk"
        then error("IcebergTable is not SDK-routed") else . end
      | .resources.IcebergTable.acceptedCreateOnlyDrops = ["StorageClassConfiguration"]' > "${SEED_STATE}"
SEEDED_EVIDENCE="$(jq -r '.resources.IcebergTable.acceptedCreateOnlyDrops // [] | join(",")' "${SEED_STATE}")"
if [ "${SEEDED_EVIDENCE}" != "StorageClassConfiguration" ]; then
  echo "FAIL: could not seed IcebergTable's acceptedCreateOnlyDrops (got '${SEEDED_EVIDENCE}')" >&2
  rm -f "${SEED_STATE}"
  exit 1
fi
aws s3 cp "${SEED_STATE}" "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null
rm -f "${SEED_STATE}"
PRE_1E_ICEBERG_ID="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '.resources.IcebergTable.physicalId // ""')"
require_value "IcebergTable physicalId before Phase 1e" "${PRE_1E_ICEBERG_ID}"
NOW_WRITTEN_NEEDLE="This cdkd version's SDK provider writes StorageClassConfiguration"
REFUSAL_SENTINEL="IcebergTable (AWS::S3Tables::Table): StorageClassConfiguration is create-only"

echo "==> Phase 1e: cdkd diff warns of the refusal"
# Expect exit 0 with a warning, not the blocking exit 3: the deploy refuses at the resource, not
# before it starts.
DIFF_1E_RC=0
DIFF_1E_OUT="$(CDKD_S3T_TEAM="${UPDATED_TEAM_TAG}" CDKD_S3T_TABLE_NAME="${RENAMED_TABLE}" \
  CDKD_S3T_TABLE_NS="${RENAMED_NS}" node "${LOCAL_DIST}" diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" 2>&1)" || DIFF_1E_RC=$?
DIFF_1E_PLAIN="$(printf '%s' "${DIFF_1E_OUT}" | sed $'s/\033\[[0-9;]*m//g')"
if [ "${DIFF_1E_RC}" -ne 0 ] || ! grep -qF -- "${NOW_WRITTEN_NEEDLE}" <<<"${DIFF_1E_PLAIN}"; then
  printf '%s\n' "${DIFF_1E_OUT}" >&2
  echo "FAIL: cdkd diff exited ${DIFF_1E_RC} without warning of the #5572 refusal (expected exit 0 and '${NOW_WRITTEN_NEEDLE}'); before #5572 it previewed NO_CHANGE" >&2
  exit 1
fi

echo "==> Phase 1e: redeploy the unchanged template under the old flag; it must refuse"
if REFUSE_1E_OUT="$(CDKD_S3T_TEAM="${UPDATED_TEAM_TAG}" CDKD_S3T_TABLE_NAME="${RENAMED_TABLE}" \
  CDKD_S3T_TABLE_NS="${RENAMED_NS}" node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --prefer-sdk-route AWS::S3Tables::Table:StorageClassConfiguration \
  --yes 2>&1)"; then
  printf '%s\n' "${REFUSE_1E_OUT}" >&2
  echo "FAIL: the deploy SUCCEEDED. go-to-k/cdkd#5572: StorageClassConfiguration was never written (acceptedCreateOnlyDrops), the provider now writes it, and applying a create-only value needs a replacement the deploy must refuse rather than report success." >&2
  exit 1
fi
printf '%s\n' "${REFUSE_1E_OUT}" >&2
REFUSE_1E_PLAIN="$(printf '%s' "${REFUSE_1E_OUT}" | sed $'s/\033\[[0-9;]*m//g')"
if ! grep -qF -- "${NOW_WRITTEN_NEEDLE}" <<<"${REFUSE_1E_PLAIN}"; then
  if grep -qF -- "${REFUSAL_SENTINEL}" <<<"${REFUSE_1E_PLAIN}"; then
    echo "FAIL: the #2790 refusal fired but its #5572 wording drifted: '${NOW_WRITTEN_NEEDLE}' is gone; update this needle" >&2
  else
    echo "FAIL: the deploy failed, but not with the #5572 refusal; read the output above" >&2
  fi
  exit 1
fi
grep -qF -- "--recreate-via-cc-api IcebergTable" <<<"${REFUSE_1E_PLAIN}" || {
  echo "FAIL: the #5572 refusal does not name the --recreate-via-cc-api IcebergTable opt-in" >&2; exit 1; }
POST_1E_STATE="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
POST_1E_ICEBERG_ID="$(printf '%s' "${POST_1E_STATE}" | jq -r '.resources.IcebergTable.physicalId // ""')"
if [ "${POST_1E_ICEBERG_ID}" != "${PRE_1E_ICEBERG_ID}" ]; then
  echo "FAIL: the refused deploy changed IcebergTable's record (${PRE_1E_ICEBERG_ID} -> ${POST_1E_ICEBERG_ID})" >&2
  exit 1
fi
POST_1E_EVIDENCE="$(printf '%s' "${POST_1E_STATE}" | jq -r '.resources.IcebergTable.acceptedCreateOnlyDrops // [] | join(",")')"
if [ "${POST_1E_EVIDENCE}" != "StorageClassConfiguration" ]; then
  echo "FAIL: the refused deploy dropped IcebergTable's acceptedCreateOnlyDrops (now '${POST_1E_EVIDENCE}'); the evidence must survive until the key reaches AWS" >&2
  exit 1
fi
LIVE_1E_ARN="$(aws s3tables get-table --region "${REGION}" --table-arn "${EXPECTED_ICEBERG_ARN}" --query 'tableARN' --output text)"
if [ "${LIVE_1E_ARN}" != "${EXPECTED_ICEBERG_ARN}" ]; then
  echo "FAIL: IcebergTable ${EXPECTED_ICEBERG_ARN} is not live after the refusal (got '${LIVE_1E_ARN}'); the refusal must come before any delete" >&2
  exit 1
fi
grep -qF -- "cdkd import --state-bucket ${STATE_BUCKET} with --resource 'IcebergTable=PHYSICAL_ID'" <<<"${REFUSE_1E_PLAIN}" || {
  echo "FAIL: the #5572 refusal does not name the cdkd import remedy this phase takes next" >&2; exit 1; }
echo "==> Phase 1e: re-record IcebergTable with cdkd import --force"
# `cdkd import` takes no --region: set it through the environment, or the profile's region is
# used.
AWS_REGION="${REGION}" CDKD_S3T_TEAM="${UPDATED_TEAM_TAG}" CDKD_S3T_TABLE_NAME="${RENAMED_TABLE}" \
  CDKD_S3T_TABLE_NS="${RENAMED_NS}" node "${LOCAL_DIST}" import "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --resource "IcebergTable=${PRE_1E_ICEBERG_ID}" \
  --force \
  --yes
IMPORTED_1E_STATE="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
IMPORTED_1E_ID="$(printf '%s' "${IMPORTED_1E_STATE}" | jq -r '.resources.IcebergTable.physicalId // ""')"
IMPORTED_1E_EVIDENCE="$(printf '%s' "${IMPORTED_1E_STATE}" | jq -r '.resources.IcebergTable.acceptedCreateOnlyDrops // "absent" | tostring')"
if [ "${IMPORTED_1E_ID}" != "${PRE_1E_ICEBERG_ID}" ] || [ "${IMPORTED_1E_EVIDENCE}" != "absent" ]; then
  echo "FAIL: cdkd import left IcebergTable at '${IMPORTED_1E_ID}' (expected '${PRE_1E_ICEBERG_ID}') with acceptedCreateOnlyDrops '${IMPORTED_1E_EVIDENCE}' (expected absent)" >&2
  exit 1
fi
echo "==> Phase 1e: the same template redeploys cleanly after the import"
CDKD_S3T_TEAM="${UPDATED_TEAM_TAG}" CDKD_S3T_TABLE_NAME="${RENAMED_TABLE}" \
  CDKD_S3T_TABLE_NS="${RENAMED_NS}" node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes
POST_IMPORT_1E_STATE="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
POST_IMPORT_1E_ID="$(printf '%s' "${POST_IMPORT_1E_STATE}" | jq -r '.resources.IcebergTable.physicalId // ""')"
POST_IMPORT_1E_EVIDENCE="$(printf '%s' "${POST_IMPORT_1E_STATE}" | jq -r '.resources.IcebergTable.acceptedCreateOnlyDrops // "absent" | tostring')"
if [ "${POST_IMPORT_1E_ID}" != "${PRE_1E_ICEBERG_ID}" ] || [ "${POST_IMPORT_1E_EVIDENCE}" != "absent" ]; then
  echo "FAIL: the redeploy after the import left IcebergTable at '${POST_IMPORT_1E_ID}' (expected '${PRE_1E_ICEBERG_ID}') with acceptedCreateOnlyDrops '${POST_IMPORT_1E_EVIDENCE}' (expected absent)" >&2
  exit 1
fi
# The composite physical id survives delete and re-create; the table ARN does not, so it proves no
# replacement.
POST_IMPORT_1E_ARN="$(aws s3tables get-table --region "${REGION}" --table-arn "${EXPECTED_ICEBERG_ARN}" --query 'tableARN' --output text)"
if [ "${POST_IMPORT_1E_ARN}" != "${EXPECTED_ICEBERG_ARN}" ]; then
  echo "FAIL: IcebergTable ${EXPECTED_ICEBERG_ARN} is not live after the redeploy that followed the import (got '${POST_IMPORT_1E_ARN}'); the redeploy replaced it" >&2
  exit 1
fi
echo "    OK: diff warns and deploy refuses the replacement without touching IcebergTable; cdkd import clears the evidence and the redeploy is clean (issue #5572)"

echo "==> Phase 1f: destroy refuses a table bucket holding an out-of-stack table (issue #6749)"
[ -n "${TABLE_BUCKET_ARN}" ] || { echo "FAIL: TableBucketArn output is empty; Phase 1f needs it" >&2; exit 1; }
OOB_BUCKET_ARN="${TABLE_BUCKET_ARN}"
aws s3tables create-namespace --table-bucket-arn "${TABLE_BUCKET_ARN}" --namespace "${OOB_NS}" \
  --region "${REGION}" >/dev/null
aws s3tables create-table --table-bucket-arn "${TABLE_BUCKET_ARN}" --namespace "${OOB_NS}" \
  --name "${OOB_TABLE}" --format ICEBERG --region "${REGION}" >/dev/null
set +e
REFUSE_1F_LOG="$(node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force 2>&1)"
refuse_1f_rc=$?
set -e
REFUSE_1F_PLAIN="$(printf '%s' "${REFUSE_1F_LOG}" | sed $'s/\x1b\\[[0-9;]*m//g')"
if [ "${refuse_1f_rc}" -eq 0 ]; then
  echo "FAIL: destroy succeeded although TableBucket ${TABLE_BUCKET_ARN} held the out-of-stack table ${OOB_NS}.${OOB_TABLE} (issue #6749)" >&2
  exit 1
fi
NEEDLE_1F="table bucket ${TABLE_BUCKET_ARN} is not empty: it holds table(s) ${OOB_NS}.${OOB_TABLE}; namespace(s) ${OOB_NS}."
if ! grep -qF -- "${NEEDLE_1F}" <<<"${REFUSE_1F_PLAIN}"; then
  echo "FAIL: the refused destroy does not name the out-of-stack table (expected: ${NEEDLE_1F})" >&2
  printf '%s\n' "${REFUSE_1F_PLAIN}" | tail -20 >&2
  exit 1
fi
aws s3tables get-table --table-bucket-arn "${TABLE_BUCKET_ARN}" --namespace "${OOB_NS}" \
  --name "${OOB_TABLE}" --region "${REGION}" >/dev/null || {
  echo "FAIL: the out-of-stack table ${OOB_NS}.${OOB_TABLE} did not survive the refused destroy (issue #6749)" >&2
  exit 1
}
echo "    OK: destroy refused, naming the out-of-stack table, and the table survived"
aws s3tables delete-table --table-bucket-arn "${TABLE_BUCKET_ARN}" --namespace "${OOB_NS}" \
  --name "${OOB_TABLE}" --region "${REGION}"
aws s3tables delete-namespace --table-bucket-arn "${TABLE_BUCKET_ARN}" --namespace "${OOB_NS}" \
  --region "${REGION}"
OOB_BUCKET_ARN=""

echo "==> Phase 2: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force

assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state file is gone"

if [ -n "${TABLE_BUCKET_ARN}" ]; then
  assert_gone "TableBucket ${TABLE_BUCKET_ARN} still exists after destroy" aws s3tables get-table-bucket --region "${REGION}" --table-bucket-arn "${TABLE_BUCKET_ARN}"
  echo "    OK: TableBucket cascade complete"
fi
assert_gone "log bucket ${LOG_BUCKET} still exists after destroy" aws s3api head-bucket --bucket "${LOG_BUCKET}"
echo "    OK: log bucket gone"

echo ""
echo "=== PASS: S3Tables::Table #609 Tags backfill integ ==="
