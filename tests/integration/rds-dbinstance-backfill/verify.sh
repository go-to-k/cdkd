#!/usr/bin/env bash

set -euo pipefail

# Only a not-found error means gone; other probe failures must fail. The aws guard stops "command
# not found" from reading as gone.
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

STACK="RdsDbInstanceBackfillStack"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
# The state records hold a literal password and the bucket is versioned, so object versions must
# be swept.
REPO_ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
. "${REPO_ROOT}/tests/integration/s3-versions.sh"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
# Stack and instance names carry REGION so runs sharing XR_REGION never touch each other's.
if [ "${REGION}" = "us-west-2" ]; then XR_REGION="us-east-2"; else XR_REGION="us-west-2"; fi
XR_STACK="RdsDbInstanceBackfillXrSource-${REGION}"
XR_SOURCE_ID="cdkd-backfill-xr-source-${REGION}"
XR_REPLICA_ID="cdkd-backfill-xr-replica-${REGION}"
export CDKD_TEST_XR_SOURCE_REGION="${XR_REGION}"
export CDKD_TEST_XR_STACK="${XR_STACK}"
export CDKD_TEST_XR_SOURCE_ID="${XR_SOURCE_ID}"
export CDKD_TEST_XR_REPLICA_ID="${XR_REPLICA_ID}"
XR_STATE_KEY="cdkd/${XR_STACK}/${XR_REGION}/state.json"
XR_STATE_PREFIX="$(s3_stack_prefix "${XR_STACK}" "${XR_REGION}")"

EXPECTED_ENGINE_VERSION="17.11"
EXPECTED_PORT=5433
EXPECTED_UPDATED_PORT=5434 # phase 2 companion change (#5004)
EXPECTED_DELETION_PROTECTION="true"
EXPECTED_STORAGE_ENCRYPTED="true"
EXPECTED_MASTER_USERNAME="postgres"
EXPECTED_MONITORING_INTERVAL=60
EXPECTED_IAM_AUTH="true"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

DB_INSTANCE_ID=""
REPLICA_KEPT_ID=""
REPLICA_KEPT_SDK_ID=""
REPLICA_PROMOTED_ID=""
REPLICA_SOURCE_ID=""
REPLICA_XR_ID=""
PG_A_ID=""
PG_B_ID=""
# UTC, second precision: the format SnapshotCreateTime is compared in.
RUN_START=""

# Must fail on an unreadable listing or timestamp, so an error is never read as "none".
this_run_instance_snapshots() { # usage: this_run_instance_snapshots <instance id>
  local out
  out=$(aws rds describe-db-snapshots --db-instance-identifier "$1" \
    --snapshot-type manual --region "${REGION}" --output json) || return 1
  echo "${out}" | jq -r --arg start "${RUN_START}" '
    .DBSnapshots
    | if all(.[]; (.SnapshotCreateTime // "") | test("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+(\\+00:00|Z)$"))
      then .[] | select(.SnapshotCreateTime[0:19] >= $start) | .DBSnapshotIdentifier
      else error("unreadable SnapshotCreateTime") end'
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS DBInstance"
  # Do not silence `state destroy` stderr: a partial failure would orphan resources unnoticed.
  set +eu
  [ -n "${PHASE2_LOG:-}" ] && rm -f "${PHASE2_LOG}"
  if [ -z "${PG_A_ID}${PG_B_ID}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    CLEANUP_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
    if [ -n "${CLEANUP_STATE}" ]; then
      PG_A_ID=$(echo "${CLEANUP_STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBParameterGroup" and (.key | test("^ParamGroupA"))) | .value.physicalId // empty] | first // ""')
      PG_B_ID=$(echo "${CLEANUP_STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBParameterGroup" and (.key | test("^ParamGroupB"))) | .value.physicalId // empty] | first // ""')
    fi
  fi
  LOG_INSTANCE_ID="${DB_INSTANCE_ID}"
  if [ -z "${LOG_INSTANCE_ID}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    LOG_INSTANCE_ID=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null |
      jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBInstance" and (.key | test("^BackfillInstance"))) | .value.physicalId // empty] | first // ""')
  fi
  if [ -z "${REPLICA_KEPT_ID}${REPLICA_PROMOTED_ID}${REPLICA_SOURCE_ID}${REPLICA_XR_ID}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    CLEANUP_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
    if [ -n "${CLEANUP_STATE}" ]; then
      REPLICA_XR_ID=$(echo "${CLEANUP_STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBInstance" and (.key | test("^ReadReplicaCrossRegion"))) | .value.physicalId // empty] | first // ""')
      REPLICA_KEPT_ID=$(echo "${CLEANUP_STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBInstance" and (.key | test("^ReadReplicaKept"))) | .value.physicalId // empty] | first // ""')
      REPLICA_PROMOTED_ID=$(echo "${CLEANUP_STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBInstance" and (.key | test("^ReadReplicaPromoted"))) | .value.physicalId // empty] | first // ""')
      REPLICA_SOURCE_ID=$(echo "${CLEANUP_STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBInstance" and (.key | test("^ReplicaSourceInstance"))) | .value.physicalId // empty] | first // ""')
    fi
  fi
  # Read on every pass: REPLICA_KEPT_ID may still name the SDK copy after phase 2f recorded the
  # Cloud Control one.
  REPLICA_KEPT_STATE_ID=""
  if [ -n "${STATE_BUCKET:-}" ]; then
    REPLICA_KEPT_STATE_ID=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null |
      jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBInstance" and (.key | test("^ReadReplicaKept"))) | .value.physicalId // empty] | first // ""')
    case "${REPLICA_KEPT_STATE_ID}" in
      "${REPLICA_KEPT_ID}" | "${REPLICA_KEPT_SDK_ID}") REPLICA_KEPT_STATE_ID="" ;;
    esac
  fi
  if [ -x "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    # Keep --state-bucket: cdk.json holds a placeholder. A cleanup final snapshot would outlive
    # the run, hence --skip-final-snapshot.
    node "${LOCAL_DIST}" state destroy "${STACK}" \
      --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" \
      --remove-protection \
      --skip-final-snapshot \
      --yes
  fi
  # Delete replicas BEFORE their source: deleting a source promotes its replicas to standalone
  # instances that outlive the run.
  for replica_id in ${REPLICA_KEPT_ID} ${REPLICA_KEPT_SDK_ID} ${REPLICA_KEPT_STATE_ID} ${REPLICA_PROMOTED_ID} ${REPLICA_XR_ID} ${XR_REPLICA_ID}; do
    aws rds delete-db-instance \
      --db-instance-identifier "${replica_id}" \
      --region "${REGION}" \
      --skip-final-snapshot >/dev/null 2>&1 || true
  done
  # Wait before deleting the source: a replica still `deleting` is still a replica.
  for replica_id in ${REPLICA_KEPT_ID} ${REPLICA_KEPT_SDK_ID} ${REPLICA_KEPT_STATE_ID} ${REPLICA_PROMOTED_ID} ${REPLICA_XR_ID} ${XR_REPLICA_ID}; do
    aws rds wait db-instance-deleted --db-instance-identifier "${replica_id}" \
      --region "${REGION}" >/dev/null 2>&1 || true
  done
  # Destroy the source stack only after its replica is gone: deleting a source promotes
  # cross-region replicas too.
  if [ -x "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    node "${LOCAL_DIST}" state destroy "${XR_STACK}" \
      --state-bucket "${STATE_BUCKET:-}" \
      --region "${XR_REGION}" \
      --skip-final-snapshot \
      --yes
  fi
  aws rds delete-db-instance \
    --db-instance-identifier "${XR_SOURCE_ID}" \
    --region "${XR_REGION}" \
    --skip-final-snapshot >/dev/null 2>&1 || true
  # Fixed name: wait, or phase 2d's create collides with a still-deleting leftover.
  aws rds wait db-instance-deleted --db-instance-identifier "${XR_SOURCE_ID}" \
    --region "${XR_REGION}" >/dev/null 2>&1 || true
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${XR_STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${XR_STACK}/${XR_REGION}/lock.json" >/dev/null 2>&1 || true
    s3_purge_prefix_versions "${STATE_BUCKET:-}" "${XR_STATE_PREFIX:-}" noncurrent
  fi
  if [ -n "${REPLICA_SOURCE_ID}" ]; then
    aws rds delete-db-instance \
      --db-instance-identifier "${REPLICA_SOURCE_ID}" \
      --region "${REGION}" \
      --skip-final-snapshot >/dev/null 2>&1 || true
  fi
  if [ -n "${DB_INSTANCE_ID}" ]; then
    aws rds modify-db-instance \
      --db-instance-identifier "${DB_INSTANCE_ID}" \
      --region "${REGION}" \
      --no-deletion-protection \
      --apply-immediately >/dev/null 2>&1 || true
    aws rds delete-db-instance \
      --db-instance-identifier "${DB_INSTANCE_ID}" \
      --region "${REGION}" \
      --skip-final-snapshot >/dev/null 2>&1 || true
  fi
  # Delete only this run's snapshots.
  if [ -n "${RUN_START}" ]; then
    for snap_instance in ${DB_INSTANCE_ID} ${REPLICA_KEPT_ID} ${REPLICA_KEPT_SDK_ID} ${REPLICA_KEPT_STATE_ID} ${REPLICA_PROMOTED_ID} ${REPLICA_SOURCE_ID} ${REPLICA_XR_ID}; do
      if ! SNAPS_TO_CLEAN=$(this_run_instance_snapshots "${snap_instance}"); then
        echo "    WARN: cleanup could not list the manual snapshots of ${snap_instance}; check for a leftover by hand" >&2
        SNAPS_TO_CLEAN=""
      fi
      for snap in ${SNAPS_TO_CLEAN}; do
        aws rds wait db-snapshot-available --db-snapshot-identifier "${snap}" --region "${REGION}"
        aws rds delete-db-snapshot --db-snapshot-identifier "${snap}" --region "${REGION}" >/dev/null \
          && echo "    cleanup: deleted this run's manual snapshot ${snap}"
      done
    done
  fi
  # RDS refuses to delete a parameter group while an instance still uses it.
  if [ -n "${PG_A_ID}${PG_B_ID}" ]; then
    for held_by in ${DB_INSTANCE_ID} ${REPLICA_KEPT_ID} ${REPLICA_PROMOTED_ID}; do
      aws rds wait db-instance-deleted --db-instance-identifier "${held_by}" \
        --region "${REGION}" >/dev/null 2>&1 || true
    done
    for pg in ${PG_A_ID} ${PG_B_ID}; do
      aws rds delete-db-parameter-group --db-parameter-group-name "${pg}" \
        --region "${REGION}" >/dev/null 2>&1 || true
    done
  fi
  # RDS keeps exported log groups after instance delete. Name them exactly (lower-cased id), never
  # sweep by prefix.
  if [ -n "${LOG_INSTANCE_ID}" ]; then
    LOG_INSTANCE_LOWER=$(printf '%s' "${LOG_INSTANCE_ID}" | tr '[:upper:]' '[:lower:]')
    for log_type in postgresql upgrade; do
      LOG_GROUP="/aws/rds/instance/${LOG_INSTANCE_LOWER}/${log_type}"
      if LOG_DELETE_OUT=$(aws logs delete-log-group --log-group-name "${LOG_GROUP}" --region "${REGION}" 2>&1); then
        echo "    cleanup: deleted log group ${LOG_GROUP}"
      elif ! grep -q 'ResourceNotFoundException' <<<"${LOG_DELETE_OUT}"; then
        echo "    WARN: cleanup could not delete log group ${LOG_GROUP}; delete it by hand: ${LOG_DELETE_OUT}" >&2
      fi
    done
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
    # NONCURRENT versions only here; the success path sweeps all.
    s3_purge_prefix_versions "${STATE_BUCKET:-}" "${STATE_PREFIX:-}" noncurrent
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
# A leftover record's parameter groups are not this run's: re-resolve after phase 1.
PG_A_ID=""
PG_B_ID=""

RUN_START=$(date -u +%Y-%m-%dT%H:%M:%S)
echo "==> Phase 1: deploy with the local binary (run start ${RUN_START}Z)"
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
if [ -z "${STATE}" ]; then
  echo "FAIL: no state file at s3://${STATE_BUCKET}/${STATE_KEY} after deploy" >&2
  exit 1
fi

DB_INSTANCE_ID=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBInstance" and (.key | test("^BackfillInstance"))) | .value.physicalId] | first // ""')
if [ -z "${DB_INSTANCE_ID}" ] || [ "${DB_INSTANCE_ID}" = "null" ]; then
  echo "FAIL: could not resolve RDS DBInstance identifier from state" >&2
  echo "${STATE}" | jq .
  exit 1
fi
echo "    resolved DBInstance identifier: ${DB_INSTANCE_ID}"

PG_A_ID=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBParameterGroup" and (.key | test("^ParamGroupA"))) | .value.physicalId] | first // ""')
PG_B_ID=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBParameterGroup" and (.key | test("^ParamGroupB"))) | .value.physicalId] | first // ""')
if [ -z "${PG_A_ID}" ] || [ "${PG_A_ID}" = "null" ] || [ -z "${PG_B_ID}" ] || [ "${PG_B_ID}" = "null" ]; then
  echo "FAIL: could not resolve the two DB parameter groups from state (A='${PG_A_ID}', B='${PG_B_ID}')" >&2
  exit 1
fi
echo "    resolved DB parameter groups: A=${PG_A_ID} B=${PG_B_ID}"

INST_DELETION_POLICY=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBInstance" and (.key | test("^BackfillInstance"))) | .value.deletionPolicy // "absent"] | first // ""')
if [ "${INST_DELETION_POLICY}" != "absent" ]; then
  echo "FAIL: issue #4030 premise: the DBInstance records DeletionPolicy '${INST_DELETION_POLICY}', expected none" >&2
  exit 1
fi
echo "    OK: DBInstance records no DeletionPolicy (issue #4030 premise)"

EXPECTED_SG=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::EC2::SecurityGroup") | .value.physicalId] | first // ""')
if [ -z "${EXPECTED_SG}" ] || [ "${EXPECTED_SG}" = "null" ]; then
  echo "FAIL: could not resolve SecurityGroup id from state" >&2
  exit 1
fi
echo "    expected VPC security group: ${EXPECTED_SG}"

# An absent provisionedBy is a legacy SDK record; an absent RECORD is not.
INST_PROVISIONED_BY=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBInstance" and (.key | test("^BackfillInstance"))) | .value.provisionedBy // "sdk"] | first // "<no DBInstance record>"')
if [ "${INST_PROVISIONED_BY}" != "sdk" ]; then
  echo "FAIL: DBInstance routed via '${INST_PROVISIONED_BY}', expected 'sdk' (a set prop is still SDK-unwired → CC-API routing)" >&2
  exit 1
fi
echo "    OK: DBInstance provisionedBy=sdk (no SDK-unwired CC-API flip)"

INSTANCE=$(aws rds describe-db-instances \
  --db-instance-identifier "${DB_INSTANCE_ID}" \
  --region "${REGION}" \
  --query 'DBInstances[0]' --output json 2>/dev/null)
if [ -z "${INSTANCE}" ] || [ "${INSTANCE}" = "null" ]; then
  echo "FAIL: DescribeDBInstances returned empty for ${DB_INSTANCE_ID}" >&2
  exit 1
fi

ACTUAL_ENGINE_VERSION=$(echo "${INSTANCE}" | jq -r '.EngineVersion // "null"')
if [ "${ACTUAL_ENGINE_VERSION}" != "${EXPECTED_ENGINE_VERSION}" ]; then
  echo "FAIL: EngineVersion is '${ACTUAL_ENGINE_VERSION}', expected '${EXPECTED_ENGINE_VERSION}' (EngineVersion silent-drop NOT closed)" >&2
  echo "${INSTANCE}" | jq '.EngineVersion'
  exit 1
fi
echo "    OK: EngineVersion == ${EXPECTED_ENGINE_VERSION} on AWS (EngineVersion silent-drop CLOSED by #609)"

ACTUAL_PORT=$(echo "${INSTANCE}" | jq -r '.Endpoint.Port // "null"')
if [ "${ACTUAL_PORT}" != "${EXPECTED_PORT}" ]; then
  echo "FAIL: Endpoint.Port is '${ACTUAL_PORT}', expected '${EXPECTED_PORT}' (Port silent-drop NOT closed)" >&2
  echo "${INSTANCE}" | jq '.Endpoint'
  exit 1
fi
echo "    OK: Endpoint.Port == ${EXPECTED_PORT} on AWS (Port silent-drop CLOSED by #609)"

# Not `// "null"`: jq's `//` treats an explicit false as missing.
ACTUAL_DELETION_PROTECTION=$(echo "${INSTANCE}" | jq -r 'if has("DeletionProtection") then .DeletionProtection | tostring else "null" end')
if [ "${ACTUAL_DELETION_PROTECTION}" != "${EXPECTED_DELETION_PROTECTION}" ]; then
  echo "FAIL: DeletionProtection is '${ACTUAL_DELETION_PROTECTION}', expected '${EXPECTED_DELETION_PROTECTION}'" >&2
  exit 1
fi
echo "    OK: DeletionProtection == ${EXPECTED_DELETION_PROTECTION} on AWS"

ACTUAL_STORAGE_ENCRYPTED=$(echo "${INSTANCE}" | jq -r 'if has("StorageEncrypted") then .StorageEncrypted | tostring else "null" end')
if [ "${ACTUAL_STORAGE_ENCRYPTED}" != "${EXPECTED_STORAGE_ENCRYPTED}" ]; then
  echo "FAIL: StorageEncrypted is '${ACTUAL_STORAGE_ENCRYPTED}', expected '${EXPECTED_STORAGE_ENCRYPTED}' (StorageEncrypted silent-drop NOT closed)" >&2
  exit 1
fi
echo "    OK: StorageEncrypted == ${EXPECTED_STORAGE_ENCRYPTED} on AWS (StorageEncrypted silent-drop CLOSED by #609)"

ACTUAL_SGS=$(echo "${INSTANCE}" | jq -r '[.VpcSecurityGroups[]?.VpcSecurityGroupId] | sort | join(",")')
if [ "${ACTUAL_SGS}" != "${EXPECTED_SG}" ]; then
  echo "FAIL: VpcSecurityGroups is '${ACTUAL_SGS}', expected '${EXPECTED_SG}' (VPCSecurityGroups silent-drop NOT closed)" >&2
  echo "${INSTANCE}" | jq '.VpcSecurityGroups'
  exit 1
fi
echo "    OK: VpcSecurityGroups == [${EXPECTED_SG}] on AWS (VPCSecurityGroups silent-drop CLOSED by #609)"

ACTUAL_MASTER_USERNAME=$(echo "${INSTANCE}" | jq -r '.MasterUsername // "null"')
if [ "${ACTUAL_MASTER_USERNAME}" != "${EXPECTED_MASTER_USERNAME}" ]; then
  echo "FAIL: MasterUsername is '${ACTUAL_MASTER_USERNAME}', expected '${EXPECTED_MASTER_USERNAME}'" >&2
  exit 1
fi
echo "    OK: MasterUsername == ${EXPECTED_MASTER_USERNAME} on AWS"

ACTUAL_INTERVAL=$(echo "${INSTANCE}" | jq -r '.MonitoringInterval // "null"')
if [ "${ACTUAL_INTERVAL}" != "${EXPECTED_MONITORING_INTERVAL}" ]; then
  echo "FAIL: MonitoringInterval is '${ACTUAL_INTERVAL}', expected '${EXPECTED_MONITORING_INTERVAL}' (MonitoringInterval silent-drop NOT closed)" >&2
  exit 1
fi
echo "    OK: MonitoringInterval == ${EXPECTED_MONITORING_INTERVAL} on AWS (silent-drop CLOSED by #609)"

ACTUAL_MON_ROLE=$(echo "${INSTANCE}" | jq -r '.MonitoringRoleArn // "null"')
if [ "${ACTUAL_MON_ROLE}" = "null" ] || [ -z "${ACTUAL_MON_ROLE}" ]; then
  echo "FAIL: MonitoringRoleArn is empty (MonitoringRoleArn silent-drop NOT closed)" >&2
  exit 1
fi
echo "    OK: MonitoringRoleArn == ${ACTUAL_MON_ROLE} on AWS (silent-drop CLOSED by #609)"

ACTUAL_IAM_AUTH=$(echo "${INSTANCE}" | jq -r 'if has("IAMDatabaseAuthenticationEnabled") then .IAMDatabaseAuthenticationEnabled | tostring else "null" end')
if [ "${ACTUAL_IAM_AUTH}" != "${EXPECTED_IAM_AUTH}" ]; then
  echo "FAIL: IAMDatabaseAuthenticationEnabled is '${ACTUAL_IAM_AUTH}', expected '${EXPECTED_IAM_AUTH}' (EnableIAMDatabaseAuthentication silent-drop NOT closed)" >&2
  exit 1
fi
echo "    OK: EnableIAMDatabaseAuthentication == ${EXPECTED_IAM_AUTH} on AWS (silent-drop CLOSED by #609)"

ACTUAL_KMS=$(echo "${INSTANCE}" | jq -r '.KmsKeyId // "null"')
if [ "${ACTUAL_KMS}" = "null" ] || [ -z "${ACTUAL_KMS}" ]; then
  echo "FAIL: KmsKeyId is empty (KmsKeyId / StorageEncrypted silent-drop NOT closed)" >&2
  exit 1
fi
echo "    OK: KmsKeyId == ${ACTUAL_KMS} on AWS (silent-drop CLOSED by #609)"

ACTUAL_SECRET=$(echo "${INSTANCE}" | jq -r '.MasterUserSecret.SecretArn // "null"')
if [ "${ACTUAL_SECRET}" = "null" ] || [ -z "${ACTUAL_SECRET}" ]; then
  echo "FAIL: MasterUserSecret.SecretArn is empty (ManageMasterUserPassword / MasterUserSecret silent-drop NOT closed)" >&2
  echo "${INSTANCE}" | jq '.MasterUserSecret'
  exit 1
fi
echo "    OK: MasterUserSecret populated (${ACTUAL_SECRET}); ManageMasterUserPassword + MasterUserSecret CLOSED by #609"

assert_instance_field() {
  local actual
  actual=$(echo "${INSTANCE}" | jq -r "if (${1}) == null then \"null\" else (${1}) | tostring end")
  if [ "${actual}" != "${2}" ]; then
    echo "FAIL: ${4}: ${1} is '${actual}', expected '${2}' (${3} did not reach AWS, go-to-k/cdkd#2762)" >&2
    exit 1
  fi
  echo "    OK: ${4}: ${1} == ${2} on AWS (${3}, go-to-k/cdkd#2762)"
}
assert_instance_field '.StorageType' 'gp3' 'StorageType' 'phase 1'

# Sorted: RDS uses its own order. A missing instance or list prints a marker, never the empty
# string of a detached list.
ROLES_JQ='if type != "object" then "<no instance read>" elif .AssociatedRoles == null then "<no AssociatedRoles field>" else ([.AssociatedRoles[] | ((.RoleArn | split("/") | last) + ":" + (.FeatureName // ""))] | sort | join(" ")) end'
state_role_name() {
  echo "${STATE}" | jq -r --arg re "^$1" '[.resources | to_entries[] | select(.value.resourceType == "AWS::IAM::Role" and (.key | test($re))) | .value.physicalId] | first // ""'
}
IMPORT_ROLE_NAME=$(state_role_name "S3ImportRole")
EXPORT_ROLE_NAME=$(state_role_name "S3ExportRole")
if [ -z "${IMPORT_ROLE_NAME}" ] || [ -z "${EXPORT_ROLE_NAME}" ]; then
  echo "FAIL: #5640: could not resolve the import / export role names from state (got '${IMPORT_ROLE_NAME}' / '${EXPORT_ROLE_NAME}')" >&2
  exit 1
fi
assert_instance_field "${ROLES_JQ}" "${IMPORT_ROLE_NAME}:s3Import" 'AssociatedRoles (the create attaches the declared role)' 'phase 1'
assert_instance_field '.AllocatedStorage' '400' 'AllocatedStorage' 'phase 1'
assert_instance_field '.Iops' '13000' 'Iops' 'phase 1'
assert_instance_field '.StorageThroughput' '600' 'StorageThroughput' 'phase 1'
assert_instance_field '.MaxAllocatedStorage' '500' 'MaxAllocatedStorage' 'phase 1'
assert_instance_field '.BackupRetentionPeriod' '3' 'BackupRetentionPeriod' 'phase 1'
assert_instance_field '.PreferredBackupWindow' '03:00-03:30' 'PreferredBackupWindow' 'phase 1'
assert_instance_field '.PreferredMaintenanceWindow' 'sun:05:00-sun:05:30' 'PreferredMaintenanceWindow' 'phase 1'
assert_instance_field '.AutoMinorVersionUpgrade' 'false' 'AutoMinorVersionUpgrade' 'phase 1'
assert_instance_field '.CopyTagsToSnapshot' 'true' 'CopyTagsToSnapshot' 'phase 1'
assert_instance_field '.CACertificateIdentifier' 'rds-ca-rsa4096-g1' 'CACertificateIdentifier' 'phase 1'
assert_instance_field '.PerformanceInsightsEnabled' 'true' 'EnablePerformanceInsights' 'phase 1'
assert_instance_field '.PerformanceInsightsRetentionPeriod' '31' 'PerformanceInsightsRetentionPeriod' 'phase 1'
PI_KEY_RECORDED=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBInstance" and (.key | test("^BackfillInstance"))) | .value.properties.PerformanceInsightsKMSKeyId // empty] | first // ""')
case "${PI_KEY_RECORDED}" in
  arn:*:kms:*:key/*) ;;
  *)
    echo "FAIL: phase 1: the record's PerformanceInsightsKMSKeyId is '${PI_KEY_RECORDED}', want PiKeyA's key ARN (go-to-k/cdkd#7052)" >&2
    exit 1
    ;;
esac
assert_instance_field '.PerformanceInsightsKMSKeyId' "${PI_KEY_RECORDED}" 'PerformanceInsightsKMSKeyId (go-to-k/cdkd#7052)' 'phase 1'
assert_instance_field '.NetworkType' 'IPV4' 'NetworkType' 'phase 1'
assert_instance_field '.LicenseModel' 'postgresql-license' 'LicenseModel' 'phase 1'
assert_instance_field '.DatabaseInsightsMode' 'standard' 'DatabaseInsightsMode' 'phase 1'
assert_instance_field '.EngineLifecycleSupport' 'open-source-rds-extended-support-disabled' 'EngineLifecycleSupport' 'phase 1'
# RDS stores parameter group names lower-cased.
PG_A_LOWER=$(printf '%s' "${PG_A_ID}" | tr '[:upper:]' '[:lower:]')
PG_B_LOWER=$(printf '%s' "${PG_B_ID}" | tr '[:upper:]' '[:lower:]')
assert_instance_field '(.DBParameterGroups[0].DBParameterGroupName // "null") | ascii_downcase' "${PG_A_LOWER}" 'DBParameterGroupName' 'phase 1'
assert_instance_field '.DBParameterGroups[0].ParameterApplyStatus' 'in-sync' 'DBParameterGroupName applied at create' 'phase 1'

assert_log_exports() {
  local actual pending
  actual=$(echo "${INSTANCE}" | jq -r '[.EnabledCloudwatchLogsExports[]?] | sort | join(" ")')
  pending=$(echo "${INSTANCE}" | jq -c '.PendingModifiedValues.PendingCloudwatchLogsExports // null')
  if [ "${actual}" != "${1}" ] || [ "${pending}" != "null" ]; then
    echo "FAIL: ${3}: EnabledCloudwatchLogsExports is '${actual}' (pending: ${pending}), expected '${1}' with nothing pending (${2}, go-to-k/cdkd#5640)" >&2
    exit 1
  fi
  echo "    OK: ${3}: EnabledCloudwatchLogsExports == '${1}' on AWS (${2}, go-to-k/cdkd#5640)"
}
assert_log_exports 'postgresql' 'EnableCloudwatchLogsExports rode CreateDBInstance' 'phase 1'

EXPECTED_AZ=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.key | test("^BackfillInstance")) | .value.properties.AvailabilityZone // empty] | first // ""')
if [ -z "${EXPECTED_AZ}" ]; then
  echo "FAIL: #5640 premise: the BackfillInstance record declares no AvailabilityZone" >&2
  exit 1
fi
ACTUAL_DB_NAME=$(echo "${INSTANCE}" | jq -r '.DBName // "null"')
if [ "${ACTUAL_DB_NAME}" != "cdkdbackfill" ]; then
  echo "FAIL: phase 1: DBName is '${ACTUAL_DB_NAME}', expected 'cdkdbackfill' (DBName did not reach CreateDBInstance, go-to-k/cdkd#5640)" >&2
  exit 1
fi
echo "    OK: phase 1: DBName == cdkdbackfill on AWS (go-to-k/cdkd#5640)"
ACTUAL_AZ=$(echo "${INSTANCE}" | jq -r '.AvailabilityZone // "null"')
if [ "${ACTUAL_AZ}" != "${EXPECTED_AZ}" ]; then
  echo "FAIL: phase 1: AvailabilityZone is '${ACTUAL_AZ}', expected '${EXPECTED_AZ}' (AvailabilityZone did not reach CreateDBInstance, go-to-k/cdkd#5640)" >&2
  exit 1
fi
echo "    OK: phase 1: AvailabilityZone == ${EXPECTED_AZ} on AWS (go-to-k/cdkd#5640)"

OBSERVED_DB_NAME=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.key | test("^BackfillInstance")) | .value.observedProperties.DBName // "null"] | first // "null"')
OBSERVED_AZ=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.key | test("^BackfillInstance")) | .value.observedProperties.AvailabilityZone // "null"] | first // "null"')
if [ "${OBSERVED_DB_NAME}" != "cdkdbackfill" ] || [ "${OBSERVED_AZ}" != "${EXPECTED_AZ}" ]; then
  echo "FAIL: phase 1: the BackfillInstance observed baseline holds DBName='${OBSERVED_DB_NAME}' AvailabilityZone='${OBSERVED_AZ}', expected 'cdkdbackfill' / '${EXPECTED_AZ}' (readCurrentState does not report them, go-to-k/cdkd#5640)" >&2
  exit 1
fi
echo "    OK: phase 1: the observed baseline holds DBName and AvailabilityZone (go-to-k/cdkd#5640)"
DRIFT_OUT=$(mktemp)
set +e
node "${LOCAL_DIST}" drift "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" > "${DRIFT_OUT}" 2>&1
DRIFT_RC=$?
set -e
# `~` drifted, `?` unsupported, `!` not compared, `-` deleted: none of them proves the instance
# unchanged.
if grep -qE '^[[:space:]]*[~?!-] BackfillInstance \(AWS::RDS::DBInstance\)' "${DRIFT_OUT}"; then
  echo "FAIL: phase 1: cdkd drift reports the unchanged BackfillInstance as drifted, unsupported, not compared or deleted (go-to-k/cdkd#5640; drift rc=${DRIFT_RC}):" >&2
  cat "${DRIFT_OUT}" >&2
  rm -f "${DRIFT_OUT}"
  exit 1
fi
# Require the verdict heading: a crash prints no drift row and exits 1, the same rc as detected
# drift.
if ! grep -qE "^[[:space:]]*(✓|⚠) ${STACK} \(${REGION}\): " "${DRIFT_OUT}"; then
  echo "FAIL: phase 1: cdkd drift did not report on ${STACK} (rc=${DRIFT_RC}), so it compared nothing (go-to-k/cdkd#5640):" >&2
  cat "${DRIFT_OUT}" >&2
  rm -f "${DRIFT_OUT}"
  exit 1
fi
rm -f "${DRIFT_OUT}"
echo "    OK: phase 1: cdkd drift does not report BackfillInstance as drifted (go-to-k/cdkd#5640)"

INSTANCE_VPC=$(echo "${INSTANCE}" | jq -r '.DBSubnetGroup.VpcId // ""')
if [ -z "${INSTANCE_VPC}" ]; then
  echo "FAIL: #5542 premise: DescribeDBInstances reports no DBSubnetGroup.VpcId" >&2
  exit 1
fi
DEFAULT_SG=$(aws ec2 describe-security-groups \
  --filters "Name=vpc-id,Values=${INSTANCE_VPC}" "Name=group-name,Values=default" \
  --region "${REGION}" \
  --query 'SecurityGroups[0].GroupId' --output text)
if [ -z "${DEFAULT_SG}" ] || [ "${DEFAULT_SG}" = "None" ] || [ "${DEFAULT_SG}" = "${EXPECTED_SG}" ]; then
  echo "FAIL: #5542 premise: VPC ${INSTANCE_VPC} default security group is '${DEFAULT_SG}' (custom group: ${EXPECTED_SG})" >&2
  exit 1
fi
echo "    VPC ${INSTANCE_VPC} default security group: ${DEFAULT_SG} (#5542)"

UPGRADE_TARGET=$(aws rds describe-db-engine-versions --engine postgres \
  --engine-version "${EXPECTED_ENGINE_VERSION}" --region "${REGION}" \
  --query 'DBEngineVersions[0].ValidUpgradeTarget[?IsMajorVersionUpgrade==`false`].EngineVersion' \
  --output json | jq -r 'first // ""')
if [ -z "${UPGRADE_TARGET}" ]; then
  echo "FAIL: #2762 premise: postgres ${EXPECTED_ENGINE_VERSION} lists no minor upgrade target in ${REGION}" >&2
  exit 1
fi
echo "==> Phase 1d: upgrade the instance out of band, ${EXPECTED_ENGINE_VERSION} -> ${UPGRADE_TARGET} (go-to-k/cdkd#2762)"
aws rds modify-db-instance --db-instance-identifier "${DB_INSTANCE_ID}" \
  --engine-version "${UPGRADE_TARGET}" --apply-immediately \
  --region "${REGION}" >/dev/null
UPGRADED=""
UPGRADE_ERR=$(mktemp)
for _ in $(seq 1 240); do
  UPGRADE_READ=$(aws rds describe-db-instances \
    --db-instance-identifier "${DB_INSTANCE_ID}" \
    --region "${REGION}" \
    --query 'DBInstances[0]' --output json 2>"${UPGRADE_ERR}" |
    jq -r '"\(.DBInstanceStatus // "null") \(.EngineVersion // "null")"') ||
    UPGRADE_READ="describe-failed: $(tail -c 300 "${UPGRADE_ERR}")"
  if [ "${UPGRADE_READ}" = "available ${UPGRADE_TARGET}" ]; then
    UPGRADED="yes"
    break
  fi
  sleep 15
done
rm -f "${UPGRADE_ERR}"
if [ -z "${UPGRADED}" ]; then
  echo "FAIL: #2762 premise: the out-of-band upgrade to ${UPGRADE_TARGET} did not settle (last read: '${UPGRADE_READ}')" >&2
  exit 1
fi
echo "    OK: the instance runs ${UPGRADE_TARGET}; the template still says ${EXPECTED_ENGINE_VERSION}"

echo "==> Phase 2: redeploy with CDKD_TEST_UPDATE=true (DROP DeletionProtection + EnableIAMDatabaseAuthentication + MonitoringInterval, which must be KEPT, and VPCSecurityGroups, which must move to the VPC default group; move Port 5433 -> 5434)"
PHASE2_LOG="$(mktemp)"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes 2>&1 | tee "${PHASE2_LOG}"

echo "==> Waiting for the DBInstance to settle, then asserting the removed fields were KEPT (#5004)"
SETTLED=""
for _ in $(seq 1 60); do
  AFTER=$(aws rds describe-db-instances \
    --db-instance-identifier "${DB_INSTANCE_ID}" \
    --region "${REGION}" \
    --query 'DBInstances[0]' --output json)
  AFTER_STATUS=$(echo "${AFTER}" | jq -r '.DBInstanceStatus // "null"')
  # The port applies via a reboot that can trail, so settle on both `available` and the new port.
  if [ "${AFTER_STATUS}" = "available" ] && [ "$(echo "${AFTER}" | jq -r '.Endpoint.Port // "null"')" = "${EXPECTED_UPDATED_PORT}" ]; then
    SETTLED="yes"
    break
  fi
  sleep 10
done
# Assert the port before the KEEP checks, or a skipped modify passes them vacuously.
AFTER_PORT=$(echo "${AFTER}" | jq -r '.Endpoint.Port // "null"')
if [ -z "${SETTLED}" ] || [ "${AFTER_PORT}" != "${EXPECTED_UPDATED_PORT}" ]; then
  echo "FAIL: after phase 2, Endpoint.Port is '${AFTER_PORT}' (status='${AFTER_STATUS}'), expected '${EXPECTED_UPDATED_PORT}' -- ModifyDBInstance did not fire, so the KEEP assertions below would prove nothing (#5004)" >&2
  exit 1
fi
echo "    OK: phase 2 ModifyDBInstance fired (Endpoint.Port == ${EXPECTED_UPDATED_PORT}) -- the KEEP assertions are non-vacuous"
AFTER_PROTECTION=$(echo "${AFTER}" | jq -r 'if has("DeletionProtection") then .DeletionProtection | tostring else "null" end')
AFTER_IAM=$(echo "${AFTER}" | jq -r 'if has("IAMDatabaseAuthenticationEnabled") then .IAMDatabaseAuthenticationEnabled | tostring else "null" end')
AFTER_INTERVAL=$(echo "${AFTER}" | jq -r '.MonitoringInterval // "null"')
if [ -z "${SETTLED}" ] || [ "${AFTER_PROTECTION}" != "true" ] || [ "${AFTER_IAM}" != "true" ] || [ "${AFTER_INTERVAL}" != "${EXPECTED_MONITORING_INTERVAL}" ]; then
  echo "FAIL: after removal, DBInstance did not keep DeletionProtection=true + IAMDatabaseAuthenticationEnabled=true + MonitoringInterval=${EXPECTED_MONITORING_INTERVAL} (status='${AFTER_STATUS}', protection='${AFTER_PROTECTION}', iamAuth='${AFTER_IAM}', interval='${AFTER_INTERVAL}') — #5004: CloudFormation keeps all three on removal" >&2
  exit 1
fi
echo "    OK: after removal, AWS kept DeletionProtection=true + IAMDatabaseAuthenticationEnabled=true + MonitoringInterval=${EXPECTED_MONITORING_INTERVAL} (#5004, matches CloudFormation)"

INSTANCE="${AFTER}"
assert_instance_field '.BackupRetentionPeriod' '5' 'BackupRetentionPeriod change' 'phase 2'
assert_instance_field "${ROLES_JQ}" "${EXPORT_ROLE_NAME}:s3Export" 'AssociatedRoles swap (detach the import role, attach the export role; go-to-k/cdkd#5640)' 'phase 2'
assert_instance_field '.PreferredMaintenanceWindow' 'mon:05:00-mon:05:30' 'PreferredMaintenanceWindow change' 'phase 2'
assert_instance_field '.PerformanceInsightsRetentionPeriod' '7' 'PerformanceInsightsRetentionPeriod change' 'phase 2'
assert_instance_field '.PerformanceInsightsEnabled' 'true' 'EnablePerformanceInsights beside the retention change' 'phase 2'
assert_instance_field '.AutoMinorVersionUpgrade' 'false' 'a removed AutoMinorVersionUpgrade is KEPT, as CloudFormation keeps it' 'phase 2'
assert_instance_field '.EngineLifecycleSupport' 'open-source-rds-extended-support' 'a removed EngineLifecycleSupport resets to the AWS default (go-to-k/cdkd#8006)' 'phase 2'
if ! grep -q 'EngineLifecycleSupport is no longer declared' "${PHASE2_LOG}"; then
  echo "FAIL: phase 2 reset EngineLifecycleSupport without the Extended Support warning (go-to-k/cdkd#8006)" >&2
  exit 1
fi
echo "    OK: phase 2 warned before resetting EngineLifecycleSupport (go-to-k/cdkd#8006)"
rm -f "${PHASE2_LOG}"
assert_instance_field '.AllocatedStorage' '400' 'unchanged AllocatedStorage' 'phase 2'
assert_instance_field '.Iops' '13000' 'unchanged Iops' 'phase 2'
assert_instance_field '.EngineVersion' "${UPGRADE_TARGET}" 'an unchanged EngineVersion is not re-sent' 'phase 2'
assert_log_exports 'postgresql upgrade' 'an added log type is enabled' 'phase 2'

AFTER_MAX_STORAGE=$(echo "${AFTER}" | jq -r '.MaxAllocatedStorage // "null"')
if [ "${AFTER_MAX_STORAGE}" != "400" ] && [ "${AFTER_MAX_STORAGE}" != "null" ]; then
  echo "FAIL: phase 2: a removed MaxAllocatedStorage left it at '${AFTER_MAX_STORAGE}', expected autoscaling off (400 or absent) -- go-to-k/cdkd#2762: CloudFormation sets it to the allocated storage" >&2
  exit 1
fi
echo "    OK: phase 2: removed MaxAllocatedStorage turned autoscaling off (MaxAllocatedStorage=${AFTER_MAX_STORAGE}, go-to-k/cdkd#2762)"

# The group swap can trail `available`, so poll.
echo "==> Asserting the removed VPCSecurityGroups moved the instance to the VPC default group (#5542)"
AFTER_SGS=""
for _ in $(seq 1 30); do
  AFTER_SGS=$(aws rds describe-db-instances \
    --db-instance-identifier "${DB_INSTANCE_ID}" \
    --region "${REGION}" \
    --query 'DBInstances[0]' --output json |
    jq -r '[.VpcSecurityGroups[]? | "\(.VpcSecurityGroupId):\(.Status)"] | sort | join(",")')
  [ "${AFTER_SGS}" = "${DEFAULT_SG}:active" ] && break
  sleep 10
done
if [ "${AFTER_SGS}" != "${DEFAULT_SG}:active" ]; then
  echo "FAIL: after removing VPCSecurityGroups, the instance's groups are '${AFTER_SGS}', expected only the VPC default group '${DEFAULT_SG}:active' (custom group: ${EXPECTED_SG}) -- #5542: CloudFormation attaches the VPC default group on that removal" >&2
  exit 1
fi
echo "    OK: after removal, the instance is on the VPC default group ${DEFAULT_SG} only (#5542, matches CloudFormation)"

# No polling on purpose: the deploy itself must have waited for the reboot.
echo "==> Phase 2b: redeploy with CDKD_TEST_PARAM_GROUP=b (only the parameter group changes, A -> B; go-to-k/cdkd#2762)"
CDKD_TEST_UPDATE=true CDKD_TEST_PARAM_GROUP=b node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes
INSTANCE=$(aws rds describe-db-instances \
  --db-instance-identifier "${DB_INSTANCE_ID}" \
  --region "${REGION}" \
  --query 'DBInstances[0]' --output json)
assert_instance_field '.DBParameterGroups | length' '1' 'a single parameter group after the change' 'phase 2b'
assert_instance_field '(.DBParameterGroups[0].DBParameterGroupName // "null") | ascii_downcase' "${PG_B_LOWER}" 'a changed DBParameterGroupName is sent' 'phase 2b'
assert_instance_field '.DBParameterGroups[0].ParameterApplyStatus' 'in-sync' 'the reboot after a pending-reboot parameter group change' 'phase 2b'
assert_instance_field '.DBInstanceStatus' 'available' 'the deploy waited for the reboot' 'phase 2b'

echo "==> Phase 2c: redeploy with CDKD_TEST_LOGS_REMOVED=true (EnableCloudwatchLogsExports dropped; go-to-k/cdkd#5640)"
CDKD_TEST_UPDATE=true CDKD_TEST_PARAM_GROUP=b CDKD_TEST_LOGS_REMOVED=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes
INSTANCE=$(aws rds describe-db-instances \
  --db-instance-identifier "${DB_INSTANCE_ID}" \
  --region "${REGION}" \
  --query 'DBInstances[0]' --output json)
assert_log_exports '' 'a removed EnableCloudwatchLogsExports disables what the previous template declared' 'phase 2c'
assert_instance_field "${ROLES_JQ}" '' 'a removed AssociatedRoles detaches the recorded role (go-to-k/cdkd#5640)' 'phase 2c'
assert_instance_field '(.DBParameterGroups[0].DBParameterGroupName // "null") | ascii_downcase' "${PG_B_LOWER}" 'the retained parameter group' 'phase 2c'

echo "==> Phase 2c-az: CDKD_TEST_AZ_MOVED=true (AvailabilityZone moved): the diff shows a replacement and the deploy refuses it (go-to-k/cdkd#7044)"
AZ_DB_RESOURCE_ID=$(echo "${INSTANCE}" | jq -r '.DbiResourceId // ""')
AZ_BEFORE=$(echo "${INSTANCE}" | jq -r '.AvailabilityZone // ""')
if [ -z "${AZ_DB_RESOURCE_ID}" ] || [ "${AZ_BEFORE}" != "${EXPECTED_AZ}" ]; then
  echo "FAIL: phase 2c-az premise: DbiResourceId '${AZ_DB_RESOURCE_ID}', zone '${AZ_BEFORE}' (want ${EXPECTED_AZ})" >&2
  exit 1
fi
set +e
AZ_DIFF_OUT=$(CDKD_TEST_UPDATE=true CDKD_TEST_PARAM_GROUP=b CDKD_TEST_LOGS_REMOVED=true CDKD_TEST_AZ_MOVED=true \
  node "${LOCAL_DIST}" diff "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --fail-on=destructive </dev/null 2>&1)
AZ_DIFF_RC=$?
set -e
AZ_DIFF_TXT=$(printf '%s' "${AZ_DIFF_OUT}" | sed $'s/\033\[[0-9;]*m//g')
if ! grep -q -- "- AvailabilityZone:" <<<"${AZ_DIFF_TXT}"; then
  echo "FAIL: phase 2c-az: cdkd diff printed no AvailabilityZone change" >&2
  echo "${AZ_DIFF_TXT}" >&2
  exit 1
fi
if ! grep -q -- "- AvailabilityZone: \[requires replacement\]" <<<"${AZ_DIFF_TXT}"; then
  echo "FAIL: phase 2c-az: cdkd diff did not mark the AvailabilityZone change as a replacement (go-to-k/cdkd#7044)" >&2
  echo "${AZ_DIFF_TXT}" >&2
  exit 1
fi
if [ "${AZ_DIFF_RC}" -ne 1 ] || ! grep -qE "BackfillInstance[A-Za-z0-9]* will be replaced" <<<"${AZ_DIFF_TXT}"; then
  echo "FAIL: phase 2c-az: diff --fail-on=destructive exited ${AZ_DIFF_RC}; expected 1 naming the instance's replacement" >&2
  echo "${AZ_DIFF_TXT}" >&2
  exit 1
fi
echo "    OK: phase 2c-az: cdkd diff marks AvailabilityZone [requires replacement] and --fail-on=destructive exits 1"
AZ_DEPLOY_LOG="$(mktemp)"
set +e
CDKD_TEST_UPDATE=true CDKD_TEST_PARAM_GROUP=b CDKD_TEST_LOGS_REMOVED=true CDKD_TEST_AZ_MOVED=true \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes \
  >"${AZ_DEPLOY_LOG}" 2>&1
AZ_DEPLOY_RC=$?
set -e
if [ "${AZ_DEPLOY_RC}" -eq 0 ]; then
  echo "FAIL: phase 2c-az: the deploy moving AvailabilityZone exited 0; the replacement of the stateful instance must be refused without --force-stateful-recreation" >&2
  tail -n 60 "${AZ_DEPLOY_LOG}" >&2
  exit 1
fi
if ! grep -qE "BackfillInstance[A-Za-z0-9]* \(AWS::RDS::DBInstance\) requires replacement \(immutable property changed: AvailabilityZone\)" "${AZ_DEPLOY_LOG}"; then
  if grep -qF "but it is a stateful resource" "${AZ_DEPLOY_LOG}"; then
    echo "FAIL: phase 2c-az: a stateful refusal fired, but not in the wording this fixture parses (naming AvailabilityZone) — update the needle" >&2
  else
    echo "FAIL: phase 2c-az: the deploy failed (rc=${AZ_DEPLOY_RC}) without the stateful replacement refusal naming AvailabilityZone" >&2
  fi
  tail -n 60 "${AZ_DEPLOY_LOG}" >&2
  exit 1
fi
rm -f "${AZ_DEPLOY_LOG}"
INSTANCE=$(aws rds describe-db-instances \
  --db-instance-identifier "${DB_INSTANCE_ID}" \
  --region "${REGION}" \
  --query 'DBInstances[0]' --output json)
assert_instance_field '.DbiResourceId' "${AZ_DB_RESOURCE_ID}" 'the refused zone move left the same instance (go-to-k/cdkd#7044)' 'phase 2c-az'
assert_instance_field '.AvailabilityZone' "${EXPECTED_AZ}" 'the refused zone move left the zone as it was (go-to-k/cdkd#7044)' 'phase 2c-az'
assert_instance_field '.DBInstanceStatus' 'available' 'the refusal sent nothing' 'phase 2c-az'
AZ_RECORDED=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null |
  jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBInstance" and (.key | test("^BackfillInstance"))) | .value.properties.AvailabilityZone // empty] | first // ""')
if [ "${AZ_RECORDED}" != "${EXPECTED_AZ}" ]; then
  echo "FAIL: phase 2c-az: the record's AvailabilityZone is '${AZ_RECORDED}', want ${EXPECTED_AZ} unchanged (go-to-k/cdkd#7044)" >&2
  exit 1
fi
echo "    OK: phase 2c-az: refused before any call; the instance, its zone and its record are unchanged (go-to-k/cdkd#7044)"

echo "==> Phase 2c-pi: CDKD_TEST_PI_KEY_NEW=true (PerformanceInsightsKMSKeyId moved to a key created in the same deploy): the diff shows a replacement and the deploy refuses it (go-to-k/cdkd#7052)"
PI_DB_RESOURCE_ID=$(echo "${INSTANCE}" | jq -r '.DbiResourceId // ""')
PI_KEY_BEFORE=$(echo "${INSTANCE}" | jq -r '.PerformanceInsightsKMSKeyId // ""')
if [ -z "${PI_DB_RESOURCE_ID}" ] || [ "${PI_KEY_BEFORE}" != "${PI_KEY_RECORDED}" ]; then
  echo "FAIL: phase 2c-pi premise: DbiResourceId '${PI_DB_RESOURCE_ID}', Performance Insights key '${PI_KEY_BEFORE}' (want ${PI_KEY_RECORDED})" >&2
  exit 1
fi
set +e
PI_DIFF_OUT=$(CDKD_TEST_UPDATE=true CDKD_TEST_PARAM_GROUP=b CDKD_TEST_LOGS_REMOVED=true CDKD_TEST_PI_KEY_NEW=true \
  node "${LOCAL_DIST}" diff "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --fail-on=destructive </dev/null 2>&1)
PI_DIFF_RC=$?
set -e
PI_DIFF_TXT=$(printf '%s' "${PI_DIFF_OUT}" | sed $'s/\033\[[0-9;]*m//g')
if ! grep -qE "PiKeyB[A-Za-z0-9]*" <<<"${PI_DIFF_TXT}" || ! grep -q -- "- PerformanceInsightsKMSKeyId:" <<<"${PI_DIFF_TXT}"; then
  echo "FAIL: phase 2c-pi: cdkd diff named no PiKeyB or printed no PerformanceInsightsKMSKeyId change" >&2
  echo "${PI_DIFF_TXT}" >&2
  exit 1
fi
if ! grep -q -- "- PerformanceInsightsKMSKeyId: \[requires replacement\]" <<<"${PI_DIFF_TXT}"; then
  echo "FAIL: phase 2c-pi: cdkd diff did not mark the PerformanceInsightsKMSKeyId change as a replacement (go-to-k/cdkd#7052)" >&2
  echo "${PI_DIFF_TXT}" >&2
  exit 1
fi
if [ "${PI_DIFF_RC}" -ne 1 ] || ! grep -qE "BackfillInstance[A-Za-z0-9]* will be replaced" <<<"${PI_DIFF_TXT}"; then
  echo "FAIL: phase 2c-pi: diff --fail-on=destructive exited ${PI_DIFF_RC}; expected 1 naming the instance's replacement" >&2
  echo "${PI_DIFF_TXT}" >&2
  exit 1
fi
echo "    OK: phase 2c-pi: cdkd diff marks PerformanceInsightsKMSKeyId [requires replacement] and --fail-on=destructive exits 1"
PI_DEPLOY_LOG="$(mktemp)"
set +e
CDKD_TEST_UPDATE=true CDKD_TEST_PARAM_GROUP=b CDKD_TEST_LOGS_REMOVED=true CDKD_TEST_PI_KEY_NEW=true \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes \
  >"${PI_DEPLOY_LOG}" 2>&1
PI_DEPLOY_RC=$?
set -e
if [ "${PI_DEPLOY_RC}" -eq 0 ]; then
  echo "FAIL: phase 2c-pi: the deploy moving PerformanceInsightsKMSKeyId exited 0; the replacement of the stateful instance must be refused without --force-stateful-recreation" >&2
  tail -n 60 "${PI_DEPLOY_LOG}" >&2
  exit 1
fi
if ! grep -qE "BackfillInstance[A-Za-z0-9]* \(AWS::RDS::DBInstance\) requires replacement \(immutable property changed: PerformanceInsightsKMSKeyId\)" "${PI_DEPLOY_LOG}"; then
  if grep -qF "but it is a stateful resource" "${PI_DEPLOY_LOG}"; then
    echo "FAIL: phase 2c-pi: a stateful refusal fired, but not in the wording this fixture parses (naming PerformanceInsightsKMSKeyId) — update the needle" >&2
  else
    echo "FAIL: phase 2c-pi: the deploy failed (rc=${PI_DEPLOY_RC}) without the stateful replacement refusal naming PerformanceInsightsKMSKeyId" >&2
  fi
  tail -n 60 "${PI_DEPLOY_LOG}" >&2
  exit 1
fi
rm -f "${PI_DEPLOY_LOG}"
INSTANCE=$(aws rds describe-db-instances \
  --db-instance-identifier "${DB_INSTANCE_ID}" \
  --region "${REGION}" \
  --query 'DBInstances[0]' --output json)
assert_instance_field '.DbiResourceId' "${PI_DB_RESOURCE_ID}" 'the refused key move left the same instance (go-to-k/cdkd#7052)' 'phase 2c-pi'
assert_instance_field '.PerformanceInsightsKMSKeyId' "${PI_KEY_BEFORE}" 'the refused key move left the key as it was (go-to-k/cdkd#7052)' 'phase 2c-pi'
assert_instance_field '.DBInstanceStatus' 'available' 'the refusal sent nothing to the instance' 'phase 2c-pi'
PI_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
PI_KEY_RECORDED_AFTER=$(echo "${PI_STATE}" |
  jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBInstance" and (.key | test("^BackfillInstance"))) | .value.properties.PerformanceInsightsKMSKeyId // empty] | first // ""')
if [ "${PI_KEY_RECORDED_AFTER}" != "${PI_KEY_RECORDED}" ]; then
  echo "FAIL: phase 2c-pi: the record's PerformanceInsightsKMSKeyId is '${PI_KEY_RECORDED_AFTER}', want ${PI_KEY_RECORDED} unchanged (go-to-k/cdkd#7052)" >&2
  exit 1
fi
PI_KEY_B_RECORDS=$(echo "${PI_STATE}" | jq -r '[.resources | keys[] | select(test("^PiKeyB"))] | length')
if [ "${PI_KEY_B_RECORDS}" != "0" ]; then
  echo "FAIL: phase 2c-pi: the failed deploy left a PiKeyB record; the rollback must remove the key it created" >&2
  exit 1
fi
echo "    OK: phase 2c-pi: refused; the instance, its key and its record are unchanged, and PiKeyB was rolled back (go-to-k/cdkd#7052)"

# Strip the drift baseline too, so the live DescribeDBInstances path is exercised.
echo "==> Phase 2c-az-legacy: the record's AvailabilityZone stripped (a pre-#5640 record): no replacement, and the record heals (go-to-k/cdkd#7057)"
LEGACY_DB_RESOURCE_ID=$(aws rds describe-db-instances --db-instance-identifier "${DB_INSTANCE_ID}" \
  --region "${REGION}" --query 'DBInstances[0].DbiResourceId' --output text)
if [ -z "${LEGACY_DB_RESOURCE_ID}" ] || [ "${LEGACY_DB_RESOURCE_ID}" = "None" ]; then
  echo "FAIL: phase 2c-az-legacy premise: no DbiResourceId for ${DB_INSTANCE_ID}" >&2
  exit 1
fi
LEGACY_STATE_FILE="$(mktemp)"
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - |
  jq '([.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBInstance" and (.key | test("^BackfillInstance"))) | .key] | first) as $k
      | .resources[$k].properties |= del(.AvailabilityZone)
      | .resources[$k].observedProperties |= (if . == null then null else del(.AvailabilityZone) end)' \
  >"${LEGACY_STATE_FILE}"
LEGACY_LEFT=$(jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBInstance" and (.key | test("^BackfillInstance"))) | (.value.properties.AvailabilityZone // empty), (.value.observedProperties.AvailabilityZone // empty)] | length' "${LEGACY_STATE_FILE}")
if [ "${LEGACY_LEFT}" != "0" ] || [ "$(jq -r '.resources | length' "${LEGACY_STATE_FILE}")" -lt 2 ]; then
  echo "FAIL: phase 2c-az-legacy premise: the doctored record still holds ${LEGACY_LEFT} zone value(s), or the state lost its resources" >&2
  exit 1
fi
aws s3 cp "${LEGACY_STATE_FILE}" "s3://${STATE_BUCKET}/${STATE_KEY}" --content-type application/json >/dev/null
rm -f "${LEGACY_STATE_FILE}"
set +e
LEGACY_DIFF_OUT=$(CDKD_TEST_UPDATE=true CDKD_TEST_PARAM_GROUP=b CDKD_TEST_LOGS_REMOVED=true \
  node "${LOCAL_DIST}" diff "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --fail-on=destructive </dev/null 2>&1)
LEGACY_DIFF_RC=$?
set -e
LEGACY_DIFF_TXT=$(printf '%s' "${LEGACY_DIFF_OUT}" | sed $'s/\033\[[0-9;]*m//g')
if [ "${LEGACY_DIFF_RC}" -ne 0 ] || grep -q -- "- AvailabilityZone:" <<<"${LEGACY_DIFF_TXT}" ||
  grep -qE "BackfillInstance[A-Za-z0-9]* will be replaced" <<<"${LEGACY_DIFF_TXT}"; then
  echo "FAIL: phase 2c-az-legacy: cdkd diff (rc=${LEGACY_DIFF_RC}) shows an AvailabilityZone change or a replacement for a zone-less record whose instance runs in the declared zone (go-to-k/cdkd#7057)" >&2
  echo "${LEGACY_DIFF_TXT}" >&2
  exit 1
fi
echo "    OK: phase 2c-az-legacy: cdkd diff shows no AvailabilityZone change and --fail-on=destructive exits 0"
LEGACY_DEPLOY_LOG="$(mktemp)"
set +e
CDKD_TEST_UPDATE=true CDKD_TEST_PARAM_GROUP=b CDKD_TEST_LOGS_REMOVED=true \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes \
  >"${LEGACY_DEPLOY_LOG}" 2>&1
LEGACY_DEPLOY_RC=$?
set -e
if [ "${LEGACY_DEPLOY_RC}" -ne 0 ] || grep -qF "but it is a stateful resource" "${LEGACY_DEPLOY_LOG}"; then
  echo "FAIL: phase 2c-az-legacy: the deploy of a zone-less record exited ${LEGACY_DEPLOY_RC} (or hit the stateful refusal); expected no change (go-to-k/cdkd#7057)" >&2
  tail -n 60 "${LEGACY_DEPLOY_LOG}" >&2
  exit 1
fi
rm -f "${LEGACY_DEPLOY_LOG}"
INSTANCE=$(aws rds describe-db-instances \
  --db-instance-identifier "${DB_INSTANCE_ID}" \
  --region "${REGION}" \
  --query 'DBInstances[0]' --output json)
assert_instance_field '.DbiResourceId' "${LEGACY_DB_RESOURCE_ID}" 'the zone-less record kept the same instance (go-to-k/cdkd#7057)' 'phase 2c-az-legacy'
assert_instance_field '.AvailabilityZone' "${EXPECTED_AZ}" 'the zone-less record left the zone as it was (go-to-k/cdkd#7057)' 'phase 2c-az-legacy'
LEGACY_RECORDED=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null |
  jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBInstance" and (.key | test("^BackfillInstance"))) | .value.properties.AvailabilityZone // empty] | first // ""')
if [ "${LEGACY_RECORDED}" != "${EXPECTED_AZ}" ]; then
  echo "FAIL: phase 2c-az-legacy: the record's AvailabilityZone is '${LEGACY_RECORDED}' after the deploy, want ${EXPECTED_AZ} (the heal was not saved, go-to-k/cdkd#7057)" >&2
  exit 1
fi
echo "    OK: phase 2c-az-legacy: no replacement, same instance and zone, and the record holds ${EXPECTED_AZ} again (go-to-k/cdkd#7057)"

# Every later phase must keep CDKD_TEST_PI_KEY_REMOVED=true, or it re-adds the key.
echo "==> Phase 2c-pi-removed: CDKD_TEST_PI_KEY_REMOVED=true (PerformanceInsightsKMSKeyId dropped): an in-place update that keeps the instance and its key (go-to-k/cdkd#7713)"
INSTANCE=$(aws rds describe-db-instances \
  --db-instance-identifier "${DB_INSTANCE_ID}" \
  --region "${REGION}" \
  --query 'DBInstances[0]' --output json)
PIR_DB_RESOURCE_ID=$(echo "${INSTANCE}" | jq -r '.DbiResourceId // ""')
PIR_KEY_BEFORE=$(echo "${INSTANCE}" | jq -r '.PerformanceInsightsKMSKeyId // ""')
if [ -z "${PIR_DB_RESOURCE_ID}" ] || [ "${PIR_KEY_BEFORE}" != "${PI_KEY_RECORDED}" ] ||
  [ "$(echo "${INSTANCE}" | jq -r '.PerformanceInsightsEnabled')" != "true" ]; then
  echo "FAIL: phase 2c-pi-removed premise: DbiResourceId '${PIR_DB_RESOURCE_ID}', Performance Insights key '${PIR_KEY_BEFORE}' (want ${PI_KEY_RECORDED}), enabled $(echo "${INSTANCE}" | jq -r '.PerformanceInsightsEnabled')" >&2
  exit 1
fi
CDKD_TEST_UPDATE=true CDKD_TEST_PARAM_GROUP=b CDKD_TEST_LOGS_REMOVED=true CDKD_TEST_PI_KEY_REMOVED=true \
  node "${LOCAL_DIST}" synth --region "${REGION}" >/dev/null
PIR_DECLARED=$(jq -r '[.Resources | to_entries[] | select(.value.Type == "AWS::RDS::DBInstance" and (.key | test("^BackfillInstance"))) | .value.Properties | has("PerformanceInsightsKMSKeyId"), (.EnablePerformanceInsights | tostring)] | map(tostring) | join(",")' "cdk.out/${STACK}.template.json")
if [ "${PIR_DECLARED}" != "false,true" ]; then
  echo "FAIL: phase 2c-pi-removed premise: the removal template's BackfillInstance (has key, EnablePerformanceInsights) is '${PIR_DECLARED}', want 'false,true'" >&2
  exit 1
fi
set +e
PIR_DIFF_OUT=$(CDKD_TEST_UPDATE=true CDKD_TEST_PARAM_GROUP=b CDKD_TEST_LOGS_REMOVED=true CDKD_TEST_PI_KEY_REMOVED=true \
  node "${LOCAL_DIST}" diff "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --fail-on=destructive </dev/null 2>&1)
PIR_DIFF_RC=$?
set -e
PIR_DIFF_TXT=$(printf '%s' "${PIR_DIFF_OUT}" | sed $'s/\033\[[0-9;]*m//g')
if ! grep -q -- "- PerformanceInsightsKMSKeyId:" <<<"${PIR_DIFF_TXT}"; then
  echo "FAIL: phase 2c-pi-removed: cdkd diff printed no PerformanceInsightsKMSKeyId change for the dropped key" >&2
  echo "${PIR_DIFF_TXT}" >&2
  exit 1
fi
if [ "${PIR_DIFF_RC}" -ne 0 ] || grep -q -- "- PerformanceInsightsKMSKeyId: \[requires replacement\]" <<<"${PIR_DIFF_TXT}" ||
  grep -qE "BackfillInstance[A-Za-z0-9]* will be replaced" <<<"${PIR_DIFF_TXT}"; then
  echo "FAIL: phase 2c-pi-removed: cdkd diff (rc=${PIR_DIFF_RC}) marks the dropped PerformanceInsightsKMSKeyId as a replacement; CloudFormation keeps the instance (go-to-k/cdkd#7713)" >&2
  echo "${PIR_DIFF_TXT}" >&2
  exit 1
fi
echo "    OK: phase 2c-pi-removed: cdkd diff shows the dropped key as an in-place change and --fail-on=destructive exits 0"
PIR_DEPLOY_LOG="$(mktemp)"
set +e
CDKD_TEST_UPDATE=true CDKD_TEST_PARAM_GROUP=b CDKD_TEST_LOGS_REMOVED=true CDKD_TEST_PI_KEY_REMOVED=true \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes \
  >"${PIR_DEPLOY_LOG}" 2>&1
PIR_DEPLOY_RC=$?
set -e
if [ "${PIR_DEPLOY_RC}" -ne 0 ] || grep -qF "but it is a stateful resource" "${PIR_DEPLOY_LOG}"; then
  echo "FAIL: phase 2c-pi-removed: the deploy dropping PerformanceInsightsKMSKeyId exited ${PIR_DEPLOY_RC} (or hit the stateful refusal); CloudFormation updates the instance in place (go-to-k/cdkd#7713)" >&2
  tail -n 60 "${PIR_DEPLOY_LOG}" >&2
  exit 1
fi
rm -f "${PIR_DEPLOY_LOG}"
INSTANCE=$(aws rds describe-db-instances \
  --db-instance-identifier "${DB_INSTANCE_ID}" \
  --region "${REGION}" \
  --query 'DBInstances[0]' --output json)
assert_instance_field '.DbiResourceId' "${PIR_DB_RESOURCE_ID}" 'the dropped key kept the same instance (go-to-k/cdkd#7713)' 'phase 2c-pi-removed'
assert_instance_field '.PerformanceInsightsEnabled' 'true' 'Performance Insights stayed on (go-to-k/cdkd#7713)' 'phase 2c-pi-removed'
assert_instance_field '.PerformanceInsightsKMSKeyId' "${PIR_KEY_BEFORE}" 'RDS kept the dropped key, as under CloudFormation (go-to-k/cdkd#7713)' 'phase 2c-pi-removed'
PIR_RECORDED=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null |
  jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBInstance" and (.key | test("^BackfillInstance"))) | (.value.properties | has("PerformanceInsightsKMSKeyId") | tostring)] | first // "missing"')
if [ "${PIR_RECORDED}" != "false" ]; then
  echo "FAIL: phase 2c-pi-removed: the record's properties hold a PerformanceInsightsKMSKeyId ('${PIR_RECORDED}' for has-key); the template dropped it (go-to-k/cdkd#7713)" >&2
  exit 1
fi
# The baseline must HOLD the kept key: a key missing from it is never compared, making the clean
# drift result vacuous.
PIR_OBSERVED=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null |
  jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBInstance" and (.key | test("^BackfillInstance"))) | .value.observedProperties.PerformanceInsightsKMSKeyId // "null"] | first // "null"')
if [ "${PIR_OBSERVED}" != "${PIR_KEY_BEFORE}" ]; then
  echo "FAIL: phase 2c-pi-removed: the BackfillInstance observed baseline holds PerformanceInsightsKMSKeyId '${PIR_OBSERVED}', want the kept key ${PIR_KEY_BEFORE}; drift would not compare the key (go-to-k/cdkd#7713)" >&2
  exit 1
fi
PIR_DRIFT_OUT=$(mktemp)
set +e
node "${LOCAL_DIST}" drift "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" </dev/null >"${PIR_DRIFT_OUT}" 2>&1
PIR_DRIFT_RC=$?
set -e
if ! grep -qE "^[[:space:]]*(✓|⚠) ${STACK} \(${REGION}\): " "${PIR_DRIFT_OUT}"; then
  echo "FAIL: phase 2c-pi-removed: cdkd drift did not report on ${STACK} (rc=${PIR_DRIFT_RC}), so it compared nothing (go-to-k/cdkd#7713):" >&2
  cat "${PIR_DRIFT_OUT}" >&2
  rm -f "${PIR_DRIFT_OUT}"
  exit 1
fi
if grep -qE '^[[:space:]]*[?!-] BackfillInstance \(AWS::RDS::DBInstance\)' "${PIR_DRIFT_OUT}" ||
  grep -q "PerformanceInsightsKMSKeyId" "${PIR_DRIFT_OUT}"; then
  echo "FAIL: phase 2c-pi-removed: cdkd drift reports a PerformanceInsightsKMSKeyId change (or could not compare BackfillInstance) after the key was dropped and kept live (go-to-k/cdkd#7713; drift rc=${PIR_DRIFT_RC}):" >&2
  cat "${PIR_DRIFT_OUT}" >&2
  rm -f "${PIR_DRIFT_OUT}"
  exit 1
fi
rm -f "${PIR_DRIFT_OUT}"
echo "    OK: phase 2c-pi-removed: the observed baseline holds the kept key and cdkd drift reports no PerformanceInsightsKMSKeyId change (go-to-k/cdkd#7713)"
set +e
PIR_DIFF2_OUT=$(CDKD_TEST_UPDATE=true CDKD_TEST_PARAM_GROUP=b CDKD_TEST_LOGS_REMOVED=true CDKD_TEST_PI_KEY_REMOVED=true \
  node "${LOCAL_DIST}" diff "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --fail-on=destructive </dev/null 2>&1)
PIR_DIFF2_RC=$?
set -e
PIR_DIFF2_TXT=$(printf '%s' "${PIR_DIFF2_OUT}" | sed $'s/\033\[[0-9;]*m//g')
if [ "${PIR_DIFF2_RC}" -ne 0 ] || grep -q -- "- PerformanceInsightsKMSKeyId:" <<<"${PIR_DIFF2_TXT}"; then
  echo "FAIL: phase 2c-pi-removed: after the deploy, cdkd diff (rc=${PIR_DIFF2_RC}) still prints a PerformanceInsightsKMSKeyId change (go-to-k/cdkd#7713)" >&2
  echo "${PIR_DIFF2_TXT}" >&2
  exit 1
fi
echo "    OK: phase 2c-pi-removed: in place, same instance and key, the record drops the key, and no diff remains (go-to-k/cdkd#7713)"

echo "==> Phase 2d: deploy ${XR_STACK} in ${XR_REGION} (the cross-region replica's source; go-to-k/cdkd#5640)"
node "${LOCAL_DIST}" deploy "${XR_STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${XR_REGION}" \
  --yes
INSTANCE=$(aws rds describe-db-instances \
  --db-instance-identifier "${XR_SOURCE_ID}" \
  --region "${XR_REGION}" \
  --query 'DBInstances[0]' --output json)
assert_instance_field '.DBInstanceStatus' 'available' "the cross-region source ${XR_SOURCE_ID} is available" 'phase 2d'
echo "==> Phase 2d: redeploy with CDKD_TEST_REPLICA=create (a source instance and two read replicas of it, plus a cross-region replica; go-to-k/cdkd#5640)"
CDKD_TEST_UPDATE=true CDKD_TEST_PARAM_GROUP=b CDKD_TEST_LOGS_REMOVED=true CDKD_TEST_PI_KEY_REMOVED=true CDKD_TEST_REPLICA=create node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes
STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
replica_record_field() {
  echo "${STATE}" | jq -r --arg re "^$1" "[.resources | to_entries[] | select(.value.resourceType == \"AWS::RDS::DBInstance\" and (.key | test(\$re))) | ${2}] | if length == 1 then .[0] else \"<\(length) records>\" end"
}
REPLICA_KEPT_ID=$(replica_record_field ReadReplicaKept '.value.physicalId')
REPLICA_PROMOTED_ID=$(replica_record_field ReadReplicaPromoted '.value.physicalId')
REPLICA_SOURCE_ID=$(replica_record_field ReplicaSourceInstance '.value.physicalId')
REPLICA_XR_ID=$(replica_record_field ReadReplicaCrossRegion '.value.physicalId')
if [ "${REPLICA_XR_ID}" != "${XR_REPLICA_ID}" ]; then
  echo "FAIL: phase 2d: premise: ReadReplicaCrossRegion records physical id '${REPLICA_XR_ID}', expected the declared '${XR_REPLICA_ID}' cleanup deletes by name (go-to-k/cdkd#5640)" >&2
  exit 1
fi
for replica in ReadReplicaKept ReadReplicaPromoted ReadReplicaCrossRegion; do
  REPLICA_ROUTE=$(replica_record_field "${replica}" '.value.provisionedBy // "sdk"')
  if [ "${REPLICA_ROUTE}" != "sdk" ]; then
    echo "FAIL: phase 2d: ${replica} routed via '${REPLICA_ROUTE}', expected sdk (SourceDBInstanceIdentifier / SourceRegion is SDK-unwired, go-to-k/cdkd#5640)" >&2
    exit 1
  fi
done
echo "    OK: phase 2d: the three replicas are provisionedBy=sdk (${REPLICA_KEPT_ID}, ${REPLICA_PROMOTED_ID}, ${REPLICA_XR_ID})"
XR_RECORDED_REGION=$(replica_record_field ReadReplicaCrossRegion '.value.properties.SourceRegion // "null"')
if [ "${XR_RECORDED_REGION}" != "${XR_REGION}" ]; then
  echo "FAIL: phase 2d: the ReadReplicaCrossRegion record holds SourceRegion '${XR_RECORDED_REGION}', expected '${XR_REGION}' (go-to-k/cdkd#5640)" >&2
  exit 1
fi
INSTANCE=$(aws rds describe-db-instances \
  --db-instance-identifier "${REPLICA_XR_ID}" \
  --region "${REGION}" \
  --query 'DBInstances[0]' --output json)
assert_instance_field '(.ReadReplicaSourceDBInstanceIdentifier // "null") | split(":") | "\(.[0])/\(.[3] // "")/\(last | ascii_downcase)"' "arn/${XR_REGION}/${XR_SOURCE_ID}" "ReadReplicaCrossRegion replicates ${XR_SOURCE_ID} in ${XR_REGION}, by ARN (go-to-k/cdkd#5640)" 'phase 2d'
assert_instance_field '.PreferredMaintenanceWindow' 'wed:06:00-wed:06:30' "the after-create ModifyDBInstance applied the cross-region replica's window (go-to-k/cdkd#5640)" 'phase 2d'
assert_instance_field '.DBInstanceStatus' 'available' 'the cross-region replica is available' 'phase 2d'
echo "    OK: phase 2d: ReadReplicaCrossRegion (${REPLICA_XR_ID}) is a replica of ${XR_SOURCE_ID} in ${XR_REGION}"
SOURCE_LOWER=$(printf '%s' "${REPLICA_SOURCE_ID}" | tr '[:upper:]' '[:lower:]')
assert_replica() {
  INSTANCE=$(aws rds describe-db-instances \
    --db-instance-identifier "$1" \
    --region "${REGION}" \
    --query 'DBInstances[0]' --output json) || return 1
  assert_instance_field '(.ReadReplicaSourceDBInstanceIdentifier // "null") | ascii_downcase' "${SOURCE_LOWER}" "SourceDBInstanceIdentifier made $1 a replica of ReplicaSourceInstance (go-to-k/cdkd#5640)" "$3"
  assert_instance_field '.PreferredMaintenanceWindow' "$2" "the after-create ModifyDBInstance applied $1's window (go-to-k/cdkd#5640)" "$3"
  assert_instance_field '.DBInstanceStatus' 'available' "$1 is available" "$3"
}
assert_replica "${REPLICA_KEPT_ID}" 'mon:06:00-mon:06:30' 'phase 2d'
assert_replica "${REPLICA_PROMOTED_ID}" 'tue:06:00-tue:06:30' 'phase 2d'
PROMOTED_RESOURCE_ID=$(echo "${INSTANCE}" | jq -r '.DbiResourceId // ""')
for replica in ReadReplicaKept ReadReplicaPromoted; do
  OBSERVED_SOURCE=$(replica_record_field "${replica}" '(.value.observedProperties.SourceDBInstanceIdentifier // "null") | split(":") | "\(.[3] // "")/\(last | ascii_downcase)"')
  if [ "${OBSERVED_SOURCE}" != "${REGION}/${SOURCE_LOWER}" ]; then
    echo "FAIL: phase 2d: the ${replica} observed baseline holds SourceDBInstanceIdentifier region/name '${OBSERVED_SOURCE}', expected '${REGION}/${SOURCE_LOWER}' (readCurrentState does not report it, go-to-k/cdkd#5640)" >&2
    exit 1
  fi
done
OBSERVED_SOURCE=$(replica_record_field ReadReplicaCrossRegion '(.value.observedProperties.SourceDBInstanceIdentifier // "null") | split(":") | "\(.[3] // "")/\(last | ascii_downcase)"')
if [ "${OBSERVED_SOURCE}" != "${XR_REGION}/${XR_SOURCE_ID}" ]; then
  echo "FAIL: phase 2d: the ReadReplicaCrossRegion observed baseline holds SourceDBInstanceIdentifier region/name '${OBSERVED_SOURCE}', expected '${XR_REGION}/${XR_SOURCE_ID}' (go-to-k/cdkd#5640)" >&2
  exit 1
fi
DRIFT_OUT=$(mktemp)
set +e
node "${LOCAL_DIST}" drift "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" > "${DRIFT_OUT}" 2>&1
DRIFT_RC=$?
set -e
if grep -qE '^[[:space:]]*[~?!-] ReadReplica(Kept|Promoted|CrossRegion) \(AWS::RDS::DBInstance\)' "${DRIFT_OUT}"; then
  echo "FAIL: phase 2d: cdkd drift reports an unchanged read replica as drifted, unsupported, not compared or deleted (go-to-k/cdkd#5640; drift rc=${DRIFT_RC}):" >&2
  cat "${DRIFT_OUT}" >&2
  rm -f "${DRIFT_OUT}"
  exit 1
fi
if ! grep -qE "^[[:space:]]*(✓|⚠) ${STACK} \(${REGION}\): " "${DRIFT_OUT}"; then
  echo "FAIL: phase 2d: cdkd drift did not report on ${STACK} (rc=${DRIFT_RC}), so it compared nothing (go-to-k/cdkd#5640):" >&2
  cat "${DRIFT_OUT}" >&2
  rm -f "${DRIFT_OUT}"
  exit 1
fi
rm -f "${DRIFT_OUT}"
echo "    OK: phase 2d: cdkd drift does not report the read replicas (the cross-region one included) as drifted (go-to-k/cdkd#5640)"
if [ -z "${PROMOTED_RESOURCE_ID}" ]; then
  echo "FAIL: phase 2d: DescribeDBInstances reported no DbiResourceId for ${REPLICA_PROMOTED_ID}" >&2
  exit 1
fi

echo "==> Phase 2e: redeploy with CDKD_TEST_REPLICA=promote (ReadReplicaPromoted drops its source; go-to-k/cdkd#5640)"
CDKD_TEST_UPDATE=true CDKD_TEST_PARAM_GROUP=b CDKD_TEST_LOGS_REMOVED=true CDKD_TEST_PI_KEY_REMOVED=true CDKD_TEST_REPLICA=promote node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes
INSTANCE=$(aws rds describe-db-instances \
  --db-instance-identifier "${REPLICA_PROMOTED_ID}" \
  --region "${REGION}" \
  --query 'DBInstances[0]' --output json)
assert_instance_field '.ReadReplicaSourceDBInstanceIdentifier' 'null' 'a removed SourceDBInstanceIdentifier promotes the replica (go-to-k/cdkd#5640)' 'phase 2e'
assert_instance_field '.DbiResourceId' "${PROMOTED_RESOURCE_ID}" 'the promotion is in place, not a replacement (go-to-k/cdkd#5640)' 'phase 2e'
assert_instance_field '.BackupRetentionPeriod' '2' 'the promoted instance holds the declared BackupRetentionPeriod (go-to-k/cdkd#5640)' 'phase 2e'
assert_instance_field '.PreferredBackupWindow' '04:00-04:30' 'the promoted instance holds the declared PreferredBackupWindow (go-to-k/cdkd#5640)' 'phase 2e'
assert_instance_field '.DBInstanceStatus' 'available' 'the deploy waited for the promotion' 'phase 2e'
assert_replica "${REPLICA_KEPT_ID}" 'mon:06:00-mon:06:30' 'phase 2e'
STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
PROMOTED_ROUTE=$(replica_record_field ReadReplicaPromoted '.value.provisionedBy // "sdk"')
if [ "${PROMOTED_ROUTE}" != "sdk" ]; then
  echo "FAIL: phase 2e: ReadReplicaPromoted routed via '${PROMOTED_ROUTE}', expected sdk (go-to-k/cdkd#5640)" >&2
  exit 1
fi
echo "    OK: phase 2e: ReadReplicaPromoted is standalone, in place, on the SDK route"

# Create only one replica here: two of one source created together trip
# InvalidDBInstanceStateFault on Cloud Control.
echo "==> Phase 2f: recreate ReadReplicaKept via Cloud Control (--recreate-via-cc-api; go-to-k/cdkd#6047)"
REPLICA_KEPT_SDK_ID="${REPLICA_KEPT_ID}"
CDKD_TEST_UPDATE=true CDKD_TEST_PARAM_GROUP=b CDKD_TEST_LOGS_REMOVED=true CDKD_TEST_PI_KEY_REMOVED=true CDKD_TEST_REPLICA=promote node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --recreate-via-cc-api ReadReplicaKept \
  --force-stateful-recreation \
  --yes
STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
KEPT_ROUTE=$(replica_record_field ReadReplicaKept '.value.provisionedBy // "sdk"')
if [ "${KEPT_ROUTE}" != "cc-api" ]; then
  echo "FAIL: phase 2f: premise: after --recreate-via-cc-api ReadReplicaKept is routed via '${KEPT_ROUTE}', expected cc-api (go-to-k/cdkd#6047)" >&2
  exit 1
fi
KEPT_POLICY=$(replica_record_field ReadReplicaKept '.value.deletionPolicy // "absent"')
if [ "${KEPT_POLICY}" != "absent" ] && [ "${KEPT_POLICY}" != "Snapshot" ]; then
  echo "FAIL: phase 2f: premise: ReadReplicaKept records DeletionPolicy '${KEPT_POLICY}', expected none or Snapshot (whose delete the arm needs; go-to-k/cdkd#6047)" >&2
  exit 1
fi
REPLICA_KEPT_ID=$(replica_record_field ReadReplicaKept '.value.physicalId')
assert_replica "${REPLICA_KEPT_ID}" 'mon:06:00-mon:06:30' 'phase 2f'
assert_gone "phase 2f: the recreate left the SDK copy ${REPLICA_KEPT_SDK_ID} of ReadReplicaKept alive" \
  aws rds describe-db-instances --db-instance-identifier "${REPLICA_KEPT_SDK_ID}" --region "${REGION}"
echo "    OK: phase 2f: ReadReplicaKept is a Cloud Control-routed replica (${REPLICA_KEPT_ID}), DeletionPolicy ${KEPT_POLICY} (default Snapshot)"

echo "==> Phase 3: destroy --remove-protection (protection was kept, #5004)"
DESTROY_OUT=$(mktemp)
set +e
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --remove-protection \
  --force 2>&1 | tee "${DESTROY_OUT}"
DESTROY_RC=${PIPESTATUS[0]}
set -e
if [ "${DESTROY_RC}" != "0" ]; then
  if grep -qE 'ReadReplicaKept.*has DeletionPolicy: Snapshot, but the resource is managed via the Cloud Control API route' "${DESTROY_OUT}"; then
    echo "FAIL: phase 3: the destroy refused the Cloud Control-routed read replica ReadReplicaKept under DeletionPolicy: Snapshot, which CloudFormation deletes without a snapshot (go-to-k/cdkd#6047; rc=${DESTROY_RC})" >&2
  else
    echo "FAIL: phase 3: destroy exited ${DESTROY_RC}" >&2
  fi
  rm -f "${DESTROY_OUT}"
  exit 1
fi
rm -f "${DESTROY_OUT}"
echo "    OK: phase 3: the destroy deleted the Cloud Control-routed read replica under a Snapshot policy (go-to-k/cdkd#6047)"

assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state file is gone"

if gone_probe aws rds describe-db-instances --db-instance-identifier "${DB_INSTANCE_ID}" --region "${REGION}"; then
  INSTANCE_STATUS="gone"
elif ! INSTANCE_STATUS=$(aws rds describe-db-instances \
    --db-instance-identifier "${DB_INSTANCE_ID}" \
    --region "${REGION}" \
    --query 'DBInstances[0].DBInstanceStatus' --output text 2>&1); then
  # The instance can vanish between gone_probe and this requery.
  grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${INSTANCE_STATUS}" \
    && INSTANCE_STATUS="gone" \
    || { echo "FAIL: describe-db-instances requery undetermined: ${INSTANCE_STATUS}" >&2; exit 1; }
fi
if [ "${INSTANCE_STATUS}" = "gone" ] || [ "${INSTANCE_STATUS}" = "deleting" ]; then
  echo "    OK: DBInstance is gone or deleting (status: ${INSTANCE_STATUS})"
else
  echo "FAIL: DBInstance still in unexpected state after destroy: ${INSTANCE_STATUS}" >&2
  exit 1
fi

if ! FINAL_SNAPSHOTS=$(this_run_instance_snapshots "${DB_INSTANCE_ID}"); then
  echo "FAIL: could not list the manual snapshots of ${DB_INSTANCE_ID}" >&2
  exit 1
fi
FINAL_COUNT=$(printf '%s\n' "${FINAL_SNAPSHOTS}" | grep -c -- "^${DB_INSTANCE_ID}-final-[0-9]\{8\}-[0-9]\{6\}$" || true)
OTHER_SNAPSHOTS=$(printf '%s\n' "${FINAL_SNAPSHOTS}" | grep -v -- "^${DB_INSTANCE_ID}-final-" | grep -v '^$' || true)
if [ "${FINAL_COUNT}" != "1" ] || [ -n "${OTHER_SNAPSHOTS}" ]; then
  echo "FAIL: destroying the policy-less ${DB_INSTANCE_ID} took ${FINAL_COUNT} cdkd final snapshot(s), expected 1 (CloudFormation's default DeletionPolicy is Snapshot; issue #4030); this run's snapshots: $(printf '%s ' ${FINAL_SNAPSHOTS})" >&2
  exit 1
fi
echo "    OK: destroy took the final snapshot $(printf '%s' "${FINAL_SNAPSHOTS}") (issue #4030; cleanup deletes it)"

for replica_id in "${REPLICA_KEPT_ID}" "${REPLICA_PROMOTED_ID}" "${REPLICA_SOURCE_ID}" "${REPLICA_XR_ID}"; do
  if gone_probe aws rds describe-db-instances --db-instance-identifier "${replica_id}" --region "${REGION}"; then
    REPLICA_STATUS="gone"
  elif ! REPLICA_STATUS=$(aws rds describe-db-instances \
      --db-instance-identifier "${replica_id}" \
      --region "${REGION}" \
      --query 'DBInstances[0].DBInstanceStatus' --output text 2>&1); then
    grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${REPLICA_STATUS}" \
      && REPLICA_STATUS="gone" \
      || { echo "FAIL: describe-db-instances requery undetermined: ${REPLICA_STATUS}" >&2; exit 1; }
  fi
  if [ "${REPLICA_STATUS}" != "gone" ] && [ "${REPLICA_STATUS}" != "deleting" ]; then
    echo "FAIL: replica ${replica_id} still in unexpected state after destroy: ${REPLICA_STATUS}" >&2
    exit 1
  fi
done
for kept_id in "${REPLICA_KEPT_ID}" "${REPLICA_KEPT_SDK_ID}" "${REPLICA_XR_ID}"; do
  if ! KEPT_SNAPSHOTS=$(this_run_instance_snapshots "${kept_id}"); then
    echo "FAIL: could not list the manual snapshots of ${kept_id}" >&2
    exit 1
  fi
  if [ -n "${KEPT_SNAPSHOTS}" ]; then
    echo "FAIL: deleting the read replica ${kept_id} took snapshot(s) $(printf '%s ' ${KEPT_SNAPSHOTS}), expected none (go-to-k/cdkd#5640, go-to-k/cdkd#6047)" >&2
    exit 1
  fi
done
if ! PROMOTED_SNAPSHOTS=$(this_run_instance_snapshots "${REPLICA_PROMOTED_ID}"); then
  echo "FAIL: could not list the manual snapshots of ${REPLICA_PROMOTED_ID}" >&2
  exit 1
fi
PROMOTED_FINAL=$(printf '%s\n' "${PROMOTED_SNAPSHOTS}" | grep -c -- "^${REPLICA_PROMOTED_ID}-final-[0-9]\{8\}-[0-9]\{6\}$" || true)
if [ "${PROMOTED_FINAL}" != "1" ]; then
  echo "FAIL: destroying the promoted ${REPLICA_PROMOTED_ID} took ${PROMOTED_FINAL} final snapshot(s), expected 1 (a standalone instance's default DeletionPolicy is Snapshot; go-to-k/cdkd#5640)" >&2
  exit 1
fi
if ! SOURCE_SNAPSHOTS=$(this_run_instance_snapshots "${REPLICA_SOURCE_ID}"); then
  echo "FAIL: could not list the manual snapshots of ${REPLICA_SOURCE_ID}" >&2
  exit 1
fi
if [ -n "${SOURCE_SNAPSHOTS}" ]; then
  echo "FAIL: destroying the RemovalPolicy.DESTROY replica source ${REPLICA_SOURCE_ID} took snapshot(s) $(printf '%s ' ${SOURCE_SNAPSHOTS}), expected none (go-to-k/cdkd#5640)" >&2
  exit 1
fi
echo "    OK: both replicas and their source are gone; the replica and the DESTROY source took no final snapshot, the promoted instance one (go-to-k/cdkd#5640; cleanup deletes it)"

echo "==> Phase 3: destroy ${XR_STACK} in ${XR_REGION} (the cross-region replica's source; go-to-k/cdkd#5640)"
node "${LOCAL_DIST}" destroy "${XR_STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${XR_REGION}" \
  --force
assert_gone "state file s3://${STATE_BUCKET}/${XR_STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${XR_STATE_KEY}"
if gone_probe aws rds describe-db-instances --db-instance-identifier "${XR_SOURCE_ID}" --region "${XR_REGION}"; then
  XR_SOURCE_STATUS="gone"
elif ! XR_SOURCE_STATUS=$(aws rds describe-db-instances \
    --db-instance-identifier "${XR_SOURCE_ID}" \
    --region "${XR_REGION}" \
    --query 'DBInstances[0].DBInstanceStatus' --output text 2>&1); then
  grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${XR_SOURCE_STATUS}" \
    && XR_SOURCE_STATUS="gone" \
    || { echo "FAIL: describe-db-instances requery undetermined: ${XR_SOURCE_STATUS}" >&2; exit 1; }
fi
if [ "${XR_SOURCE_STATUS}" != "gone" ] && [ "${XR_SOURCE_STATUS}" != "deleting" ]; then
  echo "FAIL: the cross-region source ${XR_SOURCE_ID} still in unexpected state after destroy: ${XR_SOURCE_STATUS}" >&2
  exit 1
fi
echo "    OK: phase 3: the cross-region source ${XR_SOURCE_ID} is ${XR_SOURCE_STATUS} (go-to-k/cdkd#5640)"

assert_gone "DB parameter group ${PG_A_ID} still exists after destroy" aws rds describe-db-parameter-groups --db-parameter-group-name "${PG_A_ID}" --region "${REGION}"
assert_gone "DB parameter group ${PG_B_ID} still exists after destroy" aws rds describe-db-parameter-groups --db-parameter-group-name "${PG_B_ID}" --region "${REGION}"
echo "    OK: both DB parameter groups are gone"

# Sweep LAST, after cleanup: a later `aws s3 rm` would write a delete marker the assertion never
# sees.
cleanup
trap - EXIT INT TERM
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "rds-dbinstance-backfill state teardown"
s3_purge_prefix_versions "${STATE_BUCKET}" "${XR_STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${XR_STATE_PREFIX}" "rds-dbinstance-backfill cross-region source state teardown"

echo ""
echo "=== PASS: RDS::DBInstance #609 backfill integ (base + folded-in security props) + #5004 removal-keeps-value + #5640 read replicas (a cross-region one included) + #6047 Cloud Control replica destroy ==="
