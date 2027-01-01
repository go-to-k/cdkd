#!/usr/bin/env bash

set -euo pipefail
unset INJECT_FS_ORPHAN FS_FIX_FORWARD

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

STACK="CdkdFsxLustreExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
CLEANUP_TAG_KEY="cdkd-integ"
CLEANUP_TAG_VALUE="fsx-lustre"
LOG_GROUP_NAME="/aws/fsx/${STACK}"
REMOVAL_NEEDLE="property LustreConfiguration.DataCompressionType is no longer declared and keeps its current AWS value, as CloudFormation leaves it"
REMOVAL_SENTINEL="UpdateFileSystem keeps a setting it is not sent"
# verify.sh switches to the alternate window when AWS already holds MAINT_TARGET, so the assertion
# is never vacuous.
MAINT_TARGET="7:03:30"
MAINT_ALT_TARGET="1:04:45"
PFS_WARN_PREFIX="PersistentFs (AWS::FSx::FileSystem): properties "
PFS_CLAIM="are no longer declared and keep their current AWS value, as CloudFormation leaves them"
PFS_REMOVED_NAMES=(
  LustreConfiguration.DailyAutomaticBackupStartTime
  LustreConfiguration.AutomaticBackupRetentionDays
  LustreConfiguration.PerUnitStorageThroughput
  LustreConfiguration.MetadataConfiguration
)
PFS_EXPECTED_SETTINGS="05:00 3 125 USER_PROVISIONED 3000"
PHASE2_LOG=""
PHASE2B_LOG=""
FF_LOG=""
JOURNAL_KEY="cdkd/${STACK}/${REGION}/rollback-journal.json"
# The stale deny-role sweep matches this role's literal prefix.
DENY_ROLE="cdkd-fsx-orphan-deny-$(date +%s)-$$"
DENY_POLICY_NAME="cdkd-fsx-orphan-deny"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

tagged_fs_ids() {
  aws fsx describe-file-systems --region "${REGION}" \
    --query "FileSystems[?Tags[?Key=='${CLEANUP_TAG_KEY}' && Value=='${CLEANUP_TAG_VALUE}']].FileSystemId" \
    --output text 2>/dev/null | tr '\t' '\n' | sed '/^$/d'
}

# A CREATING file system can refuse the delete, so re-send until it is DELETING, or it keeps
# billing.
delete_fs_until_gone() {
  local fs_id="$1"
  local out lifecycle
  local deadline=$((SECONDS + 1800))
  while [ ${SECONDS} -lt ${deadline} ]; do
    if ! out="$(aws fsx describe-file-systems --file-system-ids "${fs_id}" \
      --region "${REGION}" --query 'FileSystems[0].Lifecycle' --output text 2>&1)"; then
      if grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${out}"; then
        return 0
      fi
    else
      lifecycle="${out}"
      if [ "${2:-}" != "wait-only" ] && [ "${lifecycle}" != "DELETING" ]; then
        aws fsx delete-file-system --file-system-id "${fs_id}" --region "${REGION}" >/dev/null 2>&1
      fi
    fi
    sleep 15
  done
  echo "    WARN: FSx file system ${fs_id} is still not gone after 30 minutes; delete it by hand to stop billing" >&2
  return 1
}

delete_deny_role() { # usage: delete_deny_role <role-name>
  (
    set +eu
    aws iam delete-role-policy --role-name "$1" --policy-name "${DENY_POLICY_NAME}" >/dev/null 2>&1
    if aws iam delete-role --role-name "$1" >/dev/null 2>&1; then
      echo "    deleted deny role $1"
    elif aws iam get-role --role-name "$1" >/dev/null 2>&1; then
      echo "    WARN: could not delete role $1; delete it by hand" >&2
    fi
  )
}

# Only delete roles over 2 hours old: their trust policy has expired, so a concurrent run's live
# role is safe.
sweep_stale_deny_roles() {
  (
    set +eu
    cutoff="$(node -e 'process.stdout.write(new Date(Date.now()-2*3600e3).toISOString().slice(0,19))')"
    aws iam list-roles \
      --query "Roles[?starts_with(RoleName, 'cdkd-fsx-orphan-deny-')].[RoleName,CreateDate]" \
      --output text 2>/dev/null | while read -r r created; do
      [ -z "${r}" ] || [ "${r}" = "None" ] && continue
      [[ "${created:0:19}" < "${cutoff}" ]] || continue
      tagged="$(aws iam list-role-tags --role-name "${r}" \
        --query "Tags[?Key=='cdkd-integ' && Value=='fsx-lustre'] | length(@)" --output text 2>/dev/null)"
      [ "${tagged}" = "1" ] || continue
      delete_deny_role "${r}"
    done
  )
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  [ -n "${PHASE2_LOG:-}" ] && rm -f "${PHASE2_LOG}"
  [ -n "${PHASE2B_LOG:-}" ] && rm -f "${PHASE2B_LOG}"
  [ -n "${FF_LOG:-}" ] && rm -f "${FF_LOG}" "${FF_LOG}.id-err"
  # Only THIS run's role: another run's may be live.
  delete_deny_role "${DENY_ROLE}"
  if [ -f "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
      --stack-region "${REGION}" --yes >/dev/null 2>&1
  fi
  # File systems must be gone before the VPC teardown: their ENIs block it.
  for fsid in $(tagged_fs_ids); do
    echo "    deleting leftover FSx file system ${fsid}"
    delete_fs_until_gone "${fsid}"
  done
  for vpcid in $(aws ec2 describe-vpcs --region "${REGION}" \
    --filters "Name=tag:Name,Values=${STACK}/Vpc" \
    --query 'Vpcs[].VpcId' --output text 2>/dev/null); do
    echo "    deleting leftover VPC ${vpcid}"
    for sg in $(aws ec2 describe-security-groups --region "${REGION}" \
      --filters "Name=vpc-id,Values=${vpcid}" \
      --query "SecurityGroups[?GroupName!='default'].GroupId" --output text 2>/dev/null); do
      aws ec2 delete-security-group --group-id "${sg}" --region "${REGION}" >/dev/null 2>&1
    done
    for subnet in $(aws ec2 describe-subnets --region "${REGION}" \
      --filters "Name=vpc-id,Values=${vpcid}" --query 'Subnets[].SubnetId' --output text 2>/dev/null); do
      aws ec2 delete-subnet --subnet-id "${subnet}" --region "${REGION}" >/dev/null 2>&1
    done
    for rt in $(aws ec2 describe-route-tables --region "${REGION}" \
      --filters "Name=vpc-id,Values=${vpcid}" \
      --query 'RouteTables[?Associations[0].Main!=`true`].RouteTableId' --output text 2>/dev/null); do
      aws ec2 delete-route-table --route-table-id "${rt}" --region "${REGION}" >/dev/null 2>&1
    done
    for igw in $(aws ec2 describe-internet-gateways --region "${REGION}" \
      --filters "Name=attachment.vpc-id,Values=${vpcid}" \
      --query 'InternetGateways[].InternetGatewayId' --output text 2>/dev/null); do
      aws ec2 detach-internet-gateway --internet-gateway-id "${igw}" --vpc-id "${vpcid}" \
        --region "${REGION}" >/dev/null 2>&1
      aws ec2 delete-internet-gateway --internet-gateway-id "${igw}" --region "${REGION}" >/dev/null 2>&1
    done
    aws ec2 delete-vpc --vpc-id "${vpcid}" --region "${REGION}" >/dev/null 2>&1
  done
  # Delete after the file systems are gone: FSx writes into this log group.
  aws logs delete-log-group --log-group-name "${LOG_GROUP_NAME}" --region "${REGION}" >/dev/null 2>&1
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/${JOURNAL_KEY}" >/dev/null 2>&1 || true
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
sweep_stale_deny_roles
cleanup

state_json() {
  node "${LOCAL_DIST}" state show "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --stack-region "${REGION}" --json 2>/dev/null
}

# Space-separated, in PFS_EXPECTED_SETTINGS order.
pfs_settings() { # usage: pfs_settings <file-system-id>
  aws fsx describe-file-systems --file-system-ids "$1" --region "${REGION}" \
    --query 'FileSystems[0].LustreConfiguration.[DailyAutomaticBackupStartTime,AutomaticBackupRetentionDays,PerUnitStorageThroughput,MetadataConfiguration.Mode,MetadataConfiguration.Iops]' \
    --output text | tr '\t' ' '
}

output_value() {
  state_json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);process.stdout.write((j.state.outputs&&j.state.outputs[process.argv[1]])||"")})' "$1"
}

echo "==> Phase 1: deploy Lustre SCRATCH_2 + PERSISTENT_2 file systems (this takes ~10-20 min)"
env -u CDKD_TEST_UPDATE -u CDKD_TEST_REMOVAL -u CDKD_TEST_MAINT_ALT node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

FS_ID_P1="$(output_value FileSystemId)"
DNS_OUT="$(output_value DnsName)"
MOUNT_OUT="$(output_value MountName)"
if [ -z "${FS_ID_P1}" ]; then
  echo "FAIL: FileSystemId output missing from cdkd state after Phase 1" >&2
  exit 1
fi
echo "    file system id: ${FS_ID_P1}"

read -r LIFECYCLE_P1 DEPLOY_TYPE_P1 CAPACITY_P1 COMPRESSION_P1 DNS_AWS MOUNT_AWS <<EOF
$(aws fsx describe-file-systems --file-system-ids "${FS_ID_P1}" --region "${REGION}" \
  --query 'FileSystems[0].[Lifecycle,LustreConfiguration.DeploymentType,StorageCapacity,LustreConfiguration.DataCompressionType,DNSName,LustreConfiguration.MountName]' \
  --output text)
EOF

if [ "${LIFECYCLE_P1}" != "AVAILABLE" ]; then
  echo "FAIL: Phase 1 expected Lifecycle AVAILABLE, got '${LIFECYCLE_P1}'" >&2
  exit 1
fi
if [ "${DEPLOY_TYPE_P1}" != "SCRATCH_2" ] || [ "${CAPACITY_P1}" != "1200" ]; then
  echo "FAIL: Phase 1 expected SCRATCH_2/1200, got '${DEPLOY_TYPE_P1}'/'${CAPACITY_P1}'" >&2
  exit 1
fi
if [ "${COMPRESSION_P1}" != "NONE" ]; then
  echo "FAIL: Phase 1 expected DataCompressionType NONE, got '${COMPRESSION_P1}'" >&2
  exit 1
fi
echo "    file system is AVAILABLE (SCRATCH_2, 1200 GiB, compression NONE)"

log_group_of() { # usage: log_group_of <destination ARN>
  local arn="${1%%:log-stream:*}"
  printf '%s' "${arn%:\*}"
}
LOG_DEST_OUT="$(output_value LogDestinationArn)"
if [ -z "${LOG_DEST_OUT}" ]; then
  echo "FAIL: LogDestinationArn output missing from cdkd state after Phase 1" >&2
  exit 1
fi
read -r LOG_LEVEL_P1 LOG_DEST_P1 <<EOF
$(aws fsx describe-file-systems --file-system-ids "${FS_ID_P1}" --region "${REGION}" \
  --query 'FileSystems[0].[LustreConfiguration.LogConfiguration.Level,LustreConfiguration.LogConfiguration.Destination]' \
  --output text)
EOF
if [ "${LOG_LEVEL_P1}" != "WARN_ERROR" ] || [ "$(log_group_of "${LOG_DEST_P1}")" != "${LOG_DEST_OUT}" ]; then
  echo "FAIL: Phase 1 expected LogConfiguration WARN_ERROR -> ${LOG_DEST_OUT}, got '${LOG_LEVEL_P1}' -> '${LOG_DEST_P1}' (issue #5430: LogConfiguration not sent on CreateFileSystem)" >&2
  exit 1
fi
echo "    LogConfiguration reached AWS on create (WARN_ERROR -> ${LOG_DEST_OUT})"

if [ "${DNS_OUT}" != "${DNS_AWS}" ] || [ -z "${DNS_OUT}" ]; then
  echo "FAIL: DnsName output '${DNS_OUT}' does not match AWS DNSName '${DNS_AWS}'" >&2
  exit 1
fi
if [ "${MOUNT_OUT}" != "${MOUNT_AWS}" ] || [ -z "${MOUNT_OUT}" ]; then
  echo "FAIL: MountName output '${MOUNT_OUT}' does not match AWS MountName '${MOUNT_AWS}'" >&2
  exit 1
fi
echo "    Fn::GetAtt outputs match AWS (DNSName, LustreMountName)"

ENV_TAG_P1="$(aws fsx describe-file-systems --file-system-ids "${FS_ID_P1}" --region "${REGION}" \
  --query "FileSystems[0].Tags[?Key=='env'].Value | [0]" --output text)"
DROPME_P1="$(aws fsx describe-file-systems --file-system-ids "${FS_ID_P1}" --region "${REGION}" \
  --query "FileSystems[0].Tags[?Key=='dropme'].Value | [0]" --output text)"
if [ "${ENV_TAG_P1}" != "test" ] || [ "${DROPME_P1}" != "yes" ]; then
  echo "FAIL: Phase 1 expected tags env=test dropme=yes, got env='${ENV_TAG_P1}' dropme='${DROPME_P1}'" >&2
  exit 1
fi
echo "    baseline tags reached AWS (env=test, dropme=yes)"

PFS_ID_P1="$(output_value PersistentFileSystemId)"
if [ -z "${PFS_ID_P1}" ]; then
  echo "FAIL: PersistentFileSystemId output missing from cdkd state after Phase 1" >&2
  exit 1
fi
read -r PFS_LIFECYCLE_P1 PFS_DEPLOY_TYPE_P1 <<EOF
$(aws fsx describe-file-systems --file-system-ids "${PFS_ID_P1}" --region "${REGION}" \
  --query 'FileSystems[0].[Lifecycle,LustreConfiguration.DeploymentType]' --output text)
EOF
if [ "${PFS_LIFECYCLE_P1}" != "AVAILABLE" ] || [ "${PFS_DEPLOY_TYPE_P1}" != "PERSISTENT_2" ]; then
  echo "FAIL: Phase 1 expected PersistentFs AVAILABLE/PERSISTENT_2, got '${PFS_LIFECYCLE_P1}'/'${PFS_DEPLOY_TYPE_P1}'" >&2
  exit 1
fi
PFS_SETTINGS_P1="$(pfs_settings "${PFS_ID_P1}")"
if [ "${PFS_SETTINGS_P1}" != "${PFS_EXPECTED_SETTINGS}" ]; then
  echo "FAIL: Phase 1 expected PersistentFs settings '${PFS_EXPECTED_SETTINGS}', got '${PFS_SETTINGS_P1}'" >&2
  exit 1
fi
echo "    PersistentFs ${PFS_ID_P1} is AVAILABLE (PERSISTENT_2, settings ${PFS_SETTINGS_P1})"

PROVISIONED_BY="$(state_json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);const r=j.state.resources;const k=Object.keys(r).find(x=>r[x].resourceType==="AWS::FSx::FileSystem");process.stdout.write((r[k]&&r[k].provisionedBy)||"sdk")})')"
if [ "${PROVISIONED_BY}" != "sdk" ]; then
  echo "FAIL: expected FSx file system provisionedBy=sdk, got '${PROVISIONED_BY}'" >&2
  exit 1
fi
echo "    file system routed via SDK provider (provisionedBy=sdk)"

echo "==> Phase 2: re-deploy with CDKD_TEST_UPDATE=true (LZ4 compression, tag change + removal)"
PHASE2_LOG="$(mktemp)"
set +e
env -u CDKD_TEST_REMOVAL -u CDKD_TEST_MAINT_ALT CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1 | tee "${PHASE2_LOG}"
PHASE2_RC=${PIPESTATUS[0]}
set -e
if [ "${PHASE2_RC}" -ne 0 ]; then
  echo "FAIL [phase 2]: deploy exited ${PHASE2_RC}" >&2
  exit 1
fi
PHASE2_PLAIN="$(sed 's/\x1b\[[0-9;]*m//g' "${PHASE2_LOG}")"
if grep -qF "${REMOVAL_SENTINEL}" <<<"${PHASE2_PLAIN}"; then
  echo "FAIL [phase 2]: the #1160 removal warning fired on a deploy that removed no LustreConfiguration sub-property" >&2
  exit 1
fi

FS_ID_P2="$(output_value FileSystemId)"
if [ "${FS_ID_P1}" != "${FS_ID_P2}" ]; then
  echo "FAIL: file system was REPLACED (${FS_ID_P1} -> ${FS_ID_P2})" >&2
  exit 1
fi
echo "    file system identity preserved (${FS_ID_P2}) — in-place update"

COMPRESSION_P2="$(aws fsx describe-file-systems --file-system-ids "${FS_ID_P2}" --region "${REGION}" \
  --query 'FileSystems[0].LustreConfiguration.DataCompressionType' --output text)"
if [ "${COMPRESSION_P2}" != "LZ4" ]; then
  echo "FAIL: Phase 2 expected DataCompressionType LZ4, got '${COMPRESSION_P2}'" >&2
  exit 1
fi
ENV_TAG_P2="$(aws fsx describe-file-systems --file-system-ids "${FS_ID_P2}" --region "${REGION}" \
  --query "FileSystems[0].Tags[?Key=='env'].Value | [0]" --output text)"
DROPME_P2="$(aws fsx describe-file-systems --file-system-ids "${FS_ID_P2}" --region "${REGION}" \
  --query "FileSystems[0].Tags[?Key=='dropme'].Value | [0]" --output text)"
if [ "${ENV_TAG_P2}" != "changed" ]; then
  echo "FAIL: Phase 2 expected tag env=changed, got '${ENV_TAG_P2}'" >&2
  exit 1
fi
if [ "${DROPME_P2}" != "None" ] && [ -n "${DROPME_P2}" ]; then
  echo "FAIL: Phase 2 expected tag 'dropme' to be REMOVED (UntagResource), still '${DROPME_P2}'" >&2
  exit 1
fi
read -r LOG_LEVEL_P2 LOG_DEST_P2 <<EOF
$(aws fsx describe-file-systems --file-system-ids "${FS_ID_P2}" --region "${REGION}" \
  --query 'FileSystems[0].[LustreConfiguration.LogConfiguration.Level,LustreConfiguration.LogConfiguration.Destination]' \
  --output text)
EOF
if [ "${LOG_LEVEL_P2}" != "ERROR_ONLY" ] || [ "$(log_group_of "${LOG_DEST_P2}")" != "${LOG_DEST_OUT}" ]; then
  echo "FAIL: Phase 2 expected LogConfiguration ERROR_ONLY -> ${LOG_DEST_OUT} (issue #5430: an in-place UpdateFileSystem), got '${LOG_LEVEL_P2}' -> '${LOG_DEST_P2}'" >&2
  exit 1
fi
echo "    update reached AWS (compression LZ4, env=changed, dropme removed, LogConfiguration ERROR_ONLY)"

echo "==> Phase 2b: re-deploy with CDKD_TEST_REMOVAL=true (DataCompressionType dropped, maintenance window added)"
MAINT_P2="$(aws fsx describe-file-systems --file-system-ids "${FS_ID_P2}" --region "${REGION}" \
  --query 'FileSystems[0].LustreConfiguration.WeeklyMaintenanceStartTime' --output text)"
MAINT_ALT=false
if [ "${MAINT_P2}" = "${MAINT_TARGET}" ]; then
  echo "    AWS already holds WeeklyMaintenanceStartTime ${MAINT_TARGET}; using ${MAINT_ALT_TARGET} so the companion change is real"
  MAINT_TARGET="${MAINT_ALT_TARGET}"
  MAINT_ALT=true
fi
PHASE2B_LOG="$(mktemp)"
set +e
CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true CDKD_TEST_MAINT_ALT="${MAINT_ALT}" node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1 | tee "${PHASE2B_LOG}"
PHASE2B_RC=${PIPESTATUS[0]}
set -e
if [ "${PHASE2B_RC}" -ne 0 ]; then
  echo "FAIL [phase 2b]: removing DataCompressionType failed the deploy (exit ${PHASE2B_RC}); cdkd must leave it in place and warn" >&2
  exit 1
fi
PHASE2B_PLAIN="$(sed 's/\x1b\[[0-9;]*m//g' "${PHASE2B_LOG}")"
if ! grep -qF "${REMOVAL_NEEDLE}" <<<"${PHASE2B_PLAIN}"; then
  # Only Fs's own lines: PersistentFs's warning carries the sentinel too, and its name ends in
  # "Fs".
  FS_LINES_P2B="$(grep -E '(^|[^A-Za-z])Fs \(AWS::FSx::FileSystem\)' <<<"${PHASE2B_PLAIN}" || true)"
  if grep -qF "${REMOVAL_SENTINEL}" <<<"${FS_LINES_P2B}"; then
    echo "FAIL [phase 2b]: a removal warning fired but no longer reads '${REMOVAL_NEEDLE}' -- the wording drifted; update this fixture" >&2
  else
    echo "FAIL [phase 2b]: removing DataCompressionType produced no warning (issue #1160: the removal was dropped silently)" >&2
  fi
  exit 1
fi
echo "    deploy warned that LustreConfiguration.DataCompressionType is left in place"

FS_ID_P2B="$(output_value FileSystemId)"
if [ "${FS_ID_P2}" != "${FS_ID_P2B}" ]; then
  echo "FAIL: file system was REPLACED in Phase 2b (${FS_ID_P2} -> ${FS_ID_P2B})" >&2
  exit 1
fi
read -r COMPRESSION_P2B MAINT_P2B <<EOF
$(aws fsx describe-file-systems --file-system-ids "${FS_ID_P2B}" --region "${REGION}" \
  --query 'FileSystems[0].[LustreConfiguration.DataCompressionType,LustreConfiguration.WeeklyMaintenanceStartTime]' \
  --output text)
EOF
if [ "${COMPRESSION_P2B}" != "LZ4" ]; then
  echo "FAIL [phase 2b]: expected DataCompressionType to stay LZ4 (cdkd sends no reset), got '${COMPRESSION_P2B}'" >&2
  exit 1
fi
if [ "${MAINT_P2B}" != "${MAINT_TARGET}" ]; then
  echo "FAIL [phase 2b]: expected the companion WeeklyMaintenanceStartTime ${MAINT_TARGET}, got '${MAINT_P2B}' (UpdateFileSystem did not apply)" >&2
  exit 1
fi
echo "    removal left in place (compression LZ4) beside an applied change (maintenance ${MAINT_P2B})"

# Check names one by one: their order in the warning follows the template's key order.
PFS_LINE="$(grep -F "${PFS_WARN_PREFIX}" <<<"${PHASE2B_PLAIN}" || true)"
if [ -z "${PFS_LINE}" ]; then
  if grep -qF "PersistentFs (AWS::FSx::FileSystem): property" <<<"${PHASE2B_PLAIN}"; then
    echo "FAIL [phase 2b]: a PersistentFs removal warning fired but no longer reads '${PFS_WARN_PREFIX}' -- the wording drifted; update this fixture" >&2
  else
    echo "FAIL [phase 2b]: removing PersistentFs's persistent-only sub-properties produced no warning (issue #1160)" >&2
  fi
  exit 1
fi
if [ "$(grep -cF "${PFS_WARN_PREFIX}" <<<"${PFS_LINE}")" -ne 1 ]; then
  echo "FAIL [phase 2b]: expected ONE PersistentFs removal warning, got: ${PFS_LINE}" >&2
  exit 1
fi
for name in "${PFS_REMOVED_NAMES[@]}"; do
  if ! grep -qF "${name}" <<<"${PFS_LINE}"; then
    echo "FAIL [phase 2b]: the PersistentFs removal warning does not name ${name}: ${PFS_LINE}" >&2
    exit 1
  fi
done
if ! grep -qF "${PFS_CLAIM}" <<<"${PFS_LINE}"; then
  echo "FAIL [phase 2b]: the PersistentFs removal warning does not say CloudFormation keeps the values ('${PFS_CLAIM}'): ${PFS_LINE}" >&2
  exit 1
fi
echo "    deploy warned that PersistentFs's four persistent-only removals stay, as CloudFormation leaves them"
PFS_ID_P2B="$(output_value PersistentFileSystemId)"
if [ "${PFS_ID_P1}" != "${PFS_ID_P2B}" ]; then
  echo "FAIL [phase 2b]: PersistentFs was REPLACED (${PFS_ID_P1} -> ${PFS_ID_P2B})" >&2
  exit 1
fi
PFS_SETTINGS_P2B="$(pfs_settings "${PFS_ID_P2B}")"
if [ "${PFS_SETTINGS_P2B}" != "${PFS_EXPECTED_SETTINGS}" ]; then
  echo "FAIL [phase 2b]: expected PersistentFs to keep '${PFS_EXPECTED_SETTINGS}' (cdkd sends no reset), got '${PFS_SETTINGS_P2B}'" >&2
  exit 1
fi
echo "    PersistentFs removals left in place (${PFS_SETTINGS_P2B})"

P2B_ENV=(CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true "CDKD_TEST_MAINT_ALT=${MAINT_ALT}")
FF_LOG="$(mktemp)"

journal_op() { # usage: journal_op <logical-id> <when>
  local body
  if ! body="$(aws s3 cp "s3://${STATE_BUCKET}/${JOURNAL_KEY}" -)"; then
    echo "FAIL: no rollback journal $2" >&2
    exit 1
  fi
  printf '%s' "${body}" | jq -c --arg id "$1" \
    '[.segments[]?.failedOperations[]? | select(.logicalId == $id)] | last // empty'
}

state_physical_id() { # usage: state_physical_id <logical-id>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r --arg id "$1" '.resources[$id].physicalId // "<absent>"'
}

fs_lifecycle() { # usage: fs_lifecycle <file-system-id>
  aws fsx describe-file-systems --file-system-ids "$1" --region "${REGION}" \
    --query 'FileSystems[0].Lifecycle' --output text
}

echo "==> Phase 2c: a role denied fsx:DescribeFileSystems and fsx:DeleteFileSystem"
ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
CALLER_USERID="$(aws sts get-caller-identity --query UserId --output text)"
if [ -z "${ACCOUNT_ID}" ] || [ -z "${CALLER_USERID}" ]; then
  echo "FAIL: precondition — account '${ACCOUNT_ID}' or caller '${CALLER_USERID}' is empty" >&2
  exit 1
fi
# Assumable only by this caller and only for 2 hours, so a role left by a SIGKILL expires.
TRUST="$(node -e 'const until=new Date(Date.now()+2*3600e3).toISOString().replace(/\.\d{3}Z$/,"Z");process.stdout.write(JSON.stringify({Version:"2012-10-17",Statement:[{Effect:"Allow",Principal:{AWS:`arn:aws:iam::${process.argv[1]}:root`},Action:"sts:AssumeRole",Condition:{StringEquals:{"aws:userid":process.argv[2]},DateLessThan:{"aws:CurrentTime":until}}}]}))' "${ACCOUNT_ID}" "${CALLER_USERID}")"
# Never grant `*`: an inline Allow * would hand the caller more than it may have, IAM included.
DENY_POLICY="$(node -e 'const [bucket]=process.argv.slice(1);process.stdout.write(JSON.stringify({Version:"2012-10-17",Statement:[{Effect:"Allow",Action:"s3:*",Resource:[`arn:aws:s3:::${bucket}`,`arn:aws:s3:::${bucket}/*`]},{Effect:"Allow",Action:["ec2:*","fsx:*","cloudformation:*","ssm:GetParameter","ssm:GetParameters","kms:Decrypt","kms:GenerateDataKey","sts:GetCallerIdentity"],Resource:"*"},{Effect:"Allow",Action:"iam:CreateServiceLinkedRole",Resource:"*",Condition:{StringLike:{"iam:AWSServiceName":"*fsx.amazonaws.com"}}},{Effect:"Deny",Action:["fsx:DescribeFileSystems","fsx:DeleteFileSystem"],Resource:"*"}]}))' "${STATE_BUCKET}")"
aws iam create-role --role-name "${DENY_ROLE}" --assume-role-policy-document "${TRUST}" \
  --tags Key=cdkd-integ,Value=fsx-lustre >/dev/null
aws iam put-role-policy --role-name "${DENY_ROLE}" --policy-name "${DENY_POLICY_NAME}" \
  --policy-document "${DENY_POLICY}"
DENY_CREDS=""
for _ in $(seq 1 24); do
  if DENY_CREDS="$(aws sts assume-role --role-arn "arn:aws:iam::${ACCOUNT_ID}:role/${DENY_ROLE}" \
    --role-session-name cdkd-fsx-orphan \
    --query 'Credentials.[AccessKeyId,SecretAccessKey,SessionToken]' --output text 2>/dev/null)"; then
    break
  fi
  DENY_CREDS=""
  sleep 5
done
if [ -z "${DENY_CREDS}" ]; then
  echo "FAIL: precondition — could not assume ${DENY_ROLE} within 2 minutes" >&2
  exit 1
fi
# Not a here-string: bash 3.2 backs it with a temp file, and these are live credentials.
read -r DENY_AK DENY_SK DENY_ST < <(printf '%s\n' "${DENY_CREDS}")
unset DENY_CREDS
# Export in a subshell (`env` argv shows keys in `ps`); unset the profile, which would win over
# the key variables.
as_deny_role() {
  (
    unset AWS_PROFILE AWS_DEFAULT_PROFILE
    export AWS_ACCESS_KEY_ID="${DENY_AK}" AWS_SECRET_ACCESS_KEY="${DENY_SK}" AWS_SESSION_TOKEN="${DENY_ST}"
    "$@"
  )
}
DENY_ARN=""
deny_id_err=""
for _ in $(seq 1 24); do
  if DENY_ARN="$(as_deny_role aws sts get-caller-identity --query Arn --output text 2>"${FF_LOG}.id-err")"; then
    break
  fi
  DENY_ARN=""
  deny_id_err="$(cat "${FF_LOG}.id-err" 2>/dev/null || true)"
  sleep 5
done
rm -f "${FF_LOG}.id-err"
if [ -z "${DENY_ARN}" ]; then
  echo "FAIL: precondition — STS never accepted ${DENY_ROLE}'s credentials within 2 minutes (last answer: ${deny_id_err})" >&2
  exit 1
fi
case "${DENY_ARN}" in
  *":assumed-role/${DENY_ROLE}/"*) ;;
  *)
    echo "FAIL: precondition — the deny-role commands run as '${DENY_ARN}', not ${DENY_ROLE}" >&2
    exit 1
    ;;
esac
# Require two EXPLICIT denials in a row: IAM is eventually consistent, and an implicit deny means
# not yet propagated.
denied=0
ready=0
probe_out=""
for _ in $(seq 1 36); do
  if probe_out="$(as_deny_role aws fsx describe-file-systems --region "${REGION}" \
    --file-system-ids "${FS_ID_P2B}" 2>&1)"; then
    denied=0
  elif grep -qi 'explicit deny' <<<"${probe_out}"; then
    denied=$((denied + 1))
    if [ "${denied}" -ge 2 ] && as_deny_role aws s3api head-object --bucket "${STATE_BUCKET}" \
      --key "${STATE_KEY}" >/dev/null 2>&1; then
      ready=1
      break
    fi
  else
    denied=0
  fi
  sleep 5
done
if [ "${ready}" -ne 1 ]; then
  echo "FAIL: precondition — after 3 minutes ${DENY_ROLE} is not both explicitly denied DescribeFileSystems (${denied} consecutive) and able to read the state file (last answer: ${probe_out})" >&2
  exit 1
fi
echo "    ${DENY_ROLE} is denied fsx:DescribeFileSystems"

echo "==> Phase 2c: --no-rollback deploy as ${DENY_ROLE} whose OrphanFs CREATE fails after CreateFileSystem"
set +e
as_deny_role env "${P2B_ENV[@]}" INJECT_FS_ORPHAN=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --no-rollback >"${FF_LOG}" 2>&1
FS_FAIL_RC=$?
set -e
sed 's/^/  /' "${FF_LOG}"
aws iam delete-role-policy --role-name "${DENY_ROLE}" --policy-name "${DENY_POLICY_NAME}" >/dev/null
aws iam delete-role --role-name "${DENY_ROLE}" >/dev/null
echo "    deleted deny role ${DENY_ROLE}"
if [ "${FS_FAIL_RC}" -eq 0 ]; then
  echo "FAIL: the OrphanFs injection deploy unexpectedly SUCCEEDED (the role is denied DescribeFileSystems)" >&2
  exit 1
fi
# Assign first: a failed read inside `[ ... ]` would escape `set -e` and read as a record.
INJECTED_FS_RECORD="$(state_physical_id OrphanFs)"
if [ "${INJECTED_FS_RECORD}" != "<absent>" ]; then
  echo "FAIL: state records OrphanFs as '${INJECTED_FS_RECORD}' after a CREATE that threw (expected no record)" >&2
  exit 1
fi
ORPHAN_OP="$(journal_op OrphanFs 'after the --no-rollback deploy of Phase 2c')"
if [ -z "${ORPHAN_OP}" ] || [ "$(printf '%s' "${ORPHAN_OP}" | jq -r '.physicalIdRecoveredFromError // "<absent>"')" != "true" ]; then
  echo "FAIL: the journal does not carry OrphanFs as a proven orphan after the --no-rollback deploy of Phase 2c (op: ${ORPHAN_OP:-<none>})" >&2
  exit 1
fi
ORPHAN_FS_ID="$(printf '%s' "${ORPHAN_OP}" | jq -r '.physicalId // ""')"
case "${ORPHAN_FS_ID}" in fs-*) ;; *) echo "FAIL: journaled OrphanFs id is not a file system id: '${ORPHAN_FS_ID}'" >&2; exit 1;; esac
ORPHAN_FS_STATE=""
for _ in $(seq 1 120); do
  ORPHAN_FS_STATE="$(fs_lifecycle "${ORPHAN_FS_ID}")"
  [ "${ORPHAN_FS_STATE}" = "CREATING" ] || break
  sleep 15
done
if [ "${ORPHAN_FS_STATE}" != "AVAILABLE" ]; then
  echo "FAIL: the journaled ${ORPHAN_FS_ID} is '${ORPHAN_FS_STATE}' before the fix-forward, expected AVAILABLE" >&2
  exit 1
fi
echo "    OK: OrphanFs ${ORPHAN_FS_ID} (${ORPHAN_FS_STATE}) is journaled as a proven orphan, no state record"

echo "==> Phase 2c: the fix-forward deploy (same logical id, another security group; ~5-10 min)"
set +e
env "${P2B_ENV[@]}" INJECT_FS_ORPHAN=true FS_FIX_FORWARD=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${FF_LOG}" 2>&1
FS_FF_RC=$?
set -e
sed 's/^/  /' "${FF_LOG}"
if [ "${FS_FF_RC}" -ne 0 ]; then
  echo "FAIL: the OrphanFs fix-forward deploy exited ${FS_FF_RC} (expected 0: the earlier attempt is proven another file system and deleted -- output above)" >&2
  echo "      (before go-to-k/cdkd#4606 it exited 2 and left the earlier OrphanFs)" >&2
  exit 1
fi
if ! grep -q "deleting partially-created OrphanFs" "${FF_LOG}"; then
  echo "FAIL: the fix-forward deploy did not delete the earlier attempt's OrphanFs (output above)" >&2
  exit 1
fi
if grep -q "Skipping failed CREATE of OrphanFs" "${FF_LOG}"; then
  echo "FAIL: the fix-forward deploy still warned about the earlier OrphanFs instead of deleting it (output above)" >&2
  exit 1
fi
assert_gone "rollback journal s3://${STATE_BUCKET}/${JOURNAL_KEY} still present after the OrphanFs fix-forward deploy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"
assert_gone "the earlier attempt's ${ORPHAN_FS_ID} still exists after the fix-forward deploy (go-to-k/cdkd#4606)" \
  aws fsx describe-file-systems --file-system-ids "${ORPHAN_FS_ID}" --region "${REGION}"
FF_FS_ID="$(state_physical_id OrphanFs)"
case "${FF_FS_ID}" in fs-*) ;; *) echo "FAIL: state records OrphanFs as '${FF_FS_ID}' after the fix-forward (expected a file system id)" >&2; exit 1;; esac
if [ "${FF_FS_ID}" = "${ORPHAN_FS_ID}" ]; then
  echo "FAIL: state records OrphanFs as the earlier attempt's ${ORPHAN_FS_ID}" >&2
  exit 1
fi
FF_FS_STATE="$(fs_lifecycle "${FF_FS_ID}")"
if [ "${FF_FS_STATE}" != "AVAILABLE" ]; then
  echo "FAIL: the fix-forward file system ${FF_FS_ID} is ${FF_FS_STATE} (expected AVAILABLE -- the settle must not delete the record's file system)" >&2
  exit 1
fi
echo "    OK: the fix-forward deleted ${ORPHAN_FS_ID}, kept ${FF_FS_ID}, exited 0 and dropped the journal"

echo "==> Phase 2c: plain deploy removing OrphanFs"
env "${P2B_ENV[@]}" node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_gone "the fix-forward ${FF_FS_ID} still exists after the deploy that removed it" \
  aws fsx describe-file-systems --file-system-ids "${FF_FS_ID}" --region "${REGION}"
echo "    OK: Phase 2c passed"

echo "==> Phase 3: remove only the scratch file system out of band"
TAGGED_IDS="$(tagged_fs_ids)"
if [ "${FS_ID_P2}" = "${PFS_ID_P1}" ] || ! grep -Fxq "${FS_ID_P2}" <<<"${TAGGED_IDS}"; then
  echo "FAIL: refusing to delete ${FS_ID_P2} without a separate, fixture-tagged scratch file system" >&2
  exit 1
fi
if ! state_json | jq -e --arg id "${FS_ID_P2}" \
  '[.state.resources[] | select(.physicalId == $id and .resourceType == "AWS::FSx::FileSystem" and .provisionedBy == "sdk")] | length == 1' >/dev/null; then
  echo "FAIL: no unique SDK record for scratch file system ${FS_ID_P2}" >&2
  exit 1
fi
aws fsx delete-file-system --file-system-id "${FS_ID_P2}" --region "${REGION}" >/dev/null
delete_fs_until_gone "${FS_ID_P2}" wait-only
assert_gone "expected ${FS_ID_P2} absent before destroy" \
  aws fsx describe-file-systems --file-system-ids "${FS_ID_P2}" --region "${REGION}"
PFS_BEFORE_DESTROY="$(fs_lifecycle "${PFS_ID_P1}")"
if [ "${PFS_BEFORE_DESTROY}" != "AVAILABLE" ]; then
  echo "FAIL: expected PersistentFs ${PFS_ID_P1} AVAILABLE before destroy, got ${PFS_BEFORE_DESTROY}" >&2
  exit 1
fi
echo "==> Phase 3: destroy (FSx deletion takes a few minutes)"
if ! node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --force --verbose >"${FF_LOG}" 2>&1; then
  tail -60 "${FF_LOG}" >&2
  echo "FAIL: destroy failed" >&2
  exit 1
fi
if ! grep -qF "DescribeFileSystems confirmed FSx FileSystem ${FS_ID_P2} is absent" "${FF_LOG}"; then
  echo "FAIL: cdkd did not confirm the absence of ${FS_ID_P2} by id" >&2
  exit 1
fi
if grep -qF "DescribeFileSystems confirmed FSx FileSystem ${PFS_ID_P1} is absent" "${FF_LOG}"; then
  echo "FAIL: cdkd treated the live PersistentFs as already absent" >&2
  exit 1
fi
rm -f "${FF_LOG}"
echo "    OK: cdkd confirmed ${FS_ID_P2} absent by id"

assert_gone "FSx file system ${FS_ID_P2} still exists after destroy" aws fsx describe-file-systems --file-system-ids "${FS_ID_P2}" --region "${REGION}"
assert_gone "FSx file system ${PFS_ID_P1} (PersistentFs) still exists after destroy" aws fsx describe-file-systems --file-system-ids "${PFS_ID_P1}" --region "${REGION}"
echo "    file system deleted (by id)"

LEFTOVERS="$(tagged_fs_ids)"
if [ -n "${LEFTOVERS}" ]; then
  echo "FAIL: FSx file system(s) with tag ${CLEANUP_TAG_KEY}=${CLEANUP_TAG_VALUE} still exist after destroy: ${LEFTOVERS}" >&2
  exit 1
fi
echo "    no file system with the fixture tag remains"

assert_gone "log group ${LOG_GROUP_NAME} still exists after destroy" aws logs describe-log-streams --log-group-name "${LOG_GROUP_NAME}" --region "${REGION}" --max-items 1
echo "    log group deleted"

assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    cdkd state removed"

echo "[verify] PASS — AWS::FSx::FileSystem SDK provider: deploy + in-place update (incl. tag removal) + sub-property removal warning + destroy all passed"
