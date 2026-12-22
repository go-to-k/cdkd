#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")"

STACK="CdkdFsxOntapExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
CLEANUP_TAG_KEY="cdkd-integ"
CLEANUP_TAG_VALUE="fsx-ontap"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

# A failed query must return 1, not an empty list: empty reads as "nothing left" and passes the
# leak checks.
aws_query_ids() {
  local out rc
  out="$("$@" --output text 2>&1)" && rc=0 || rc=$?
  if [ "${rc}" -ne 0 ]; then
    echo "    WARNING: AWS list query failed (treating as UNKNOWN, not empty): ${out}" >&2
    return 1
  fi
  printf '%s' "${out}" | tr '\t' '\n' | sed '/^$/d'
  return 0
}

tagged_fs_ids() {
  aws_query_ids aws fsx describe-file-systems --region "${REGION}" \
    --query "FileSystems[?Tags[?Key=='${CLEANUP_TAG_KEY}' && Value=='${CLEANUP_TAG_VALUE}']].FileSystemId"
}

# FSx has no DELETED state; only FileSystemNotFound means gone. Returns 0 gone, 1 exists, 2 API
# error, 3 FAILED.
fs_state() {
  local fs_id="$1" out rc
  out="$(aws fsx describe-file-systems --file-system-ids "${fs_id}" \
    --region "${REGION}" --query 'FileSystems[0].Lifecycle' \
    --output text 2>&1)" && rc=0 || rc=$?
  if [ "${rc}" -eq 0 ]; then
    case "${out}" in
      FAILED) return 3 ;;
      *) return 1 ;;
    esac
  fi
  case "${out}" in
    *FileSystemNotFound*) return 0 ;;
    *) return 2 ;;
  esac
}

wait_fs_gone() {
  local fs_id="$1" rc
  local deadline=$((SECONDS + 1800))
  while [ ${SECONDS} -lt ${deadline} ]; do
    fs_state "${fs_id}" && return 0 || rc=$?
    if [ "${rc}" -eq 3 ]; then
      echo "    ERROR: FSx file system ${fs_id} reached Lifecycle=FAILED during deletion" >&2
      return 3
    fi
    sleep 15
  done
  return 1
}

# cdkd's delete takes a billed final backup. Select by FileSystemId: backups may not carry the
# fixture tag.
backup_ids_for_fs() {
  aws_query_ids aws fsx describe-backups --region "${REGION}" \
    --query "Backups[?FileSystem.FileSystemId=='$1'].BackupId"
}

# AWS omits AutomaticBackupRetentionDays (CLI prints None) when backups are disabled, so absent
# equals 0.
assert_backups_disabled() {
  case "$1" in
    None | none | null | "" | 0) return 0 ;;
    *)
      echo "FAIL: expected automatic backups DISABLED (absent or 0), got '$1'" >&2
      return 1
      ;;
  esac
}

delete_backups_for_fs() {
  local bid
  for bid in $(backup_ids_for_fs "$1"); do
    echo "    deleting FSx backup ${bid} (file system $1)"
    if ! aws fsx delete-backup --backup-id "${bid}" --region "${REGION}" >/dev/null 2>&1; then
      echo "    WARNING: possible leak — failed to delete FSx backup ${bid}" >&2
    fi
  done
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -f "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
      --stack-region "${REGION}" --yes >/dev/null 2>&1
  fi
  for fsid in $(tagged_fs_ids); do
    echo "    deleting leftover FSx file system ${fsid}"
    aws fsx delete-file-system --file-system-id "${fsid}" --region "${REGION}" >/dev/null 2>&1
    if wait_fs_gone "${fsid}"; then
      delete_backups_for_fs "${fsid}"
    else
      echo "    WARNING: possible leak — FSx file system ${fsid} did not disappear before the timeout" >&2
      echo "    WARNING: its final backup (if any) was NOT swept — check 'aws fsx describe-backups'" >&2
    fi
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
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  set -eu
}

# INT/TERM handlers must exit, or the script resumes after cleanup; `(exit N)` seeds `$?` for
# cleanup.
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

state_json() {
  node "${LOCAL_DIST}" state show "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --stack-region "${REGION}" --json 2>/dev/null
}

output_value() {
  state_json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);process.stdout.write((j.state.outputs&&j.state.outputs[process.argv[1]])||"")})' "$1"
}

fs_field() {
  aws fsx describe-file-systems --file-system-ids "$1" --region "${REGION}" \
    --query "FileSystems[0].$2" --output text
}

echo "==> Phase 1: deploy ONTAP SINGLE_AZ_1 file system (this takes ~20-25 min)"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

FS_ID_P1="$(output_value FileSystemId)"
ARN_OUT="$(output_value ResourceArn)"
if [ -z "${FS_ID_P1}" ]; then
  echo "FAIL: FileSystemId output missing from cdkd state after Phase 1" >&2
  exit 1
fi
echo "    file system id: ${FS_ID_P1}"

read -r LIFECYCLE_P1 DEPLOY_TYPE_P1 CAPACITY_P1 THROUGHPUT_P1 RETENTION_P1 MAINT_P1 IOPS_MODE_P1 IOPS_P1 ARN_AWS <<EOF
$(aws fsx describe-file-systems --file-system-ids "${FS_ID_P1}" --region "${REGION}" \
  --query 'FileSystems[0].[Lifecycle,OntapConfiguration.DeploymentType,StorageCapacity,OntapConfiguration.ThroughputCapacity,OntapConfiguration.AutomaticBackupRetentionDays,OntapConfiguration.WeeklyMaintenanceStartTime,OntapConfiguration.DiskIopsConfiguration.Mode,OntapConfiguration.DiskIopsConfiguration.Iops,ResourceARN]' \
  --output text)
EOF

if [ "${LIFECYCLE_P1}" != "AVAILABLE" ]; then
  echo "FAIL: Phase 1 expected Lifecycle AVAILABLE, got '${LIFECYCLE_P1}'" >&2
  exit 1
fi
if [ "${DEPLOY_TYPE_P1}" != "SINGLE_AZ_1" ] || [ "${CAPACITY_P1}" != "1024" ]; then
  echo "FAIL: Phase 1 expected SINGLE_AZ_1/1024, got '${DEPLOY_TYPE_P1}'/'${CAPACITY_P1}'" >&2
  exit 1
fi
if [ "${THROUGHPUT_P1}" != "128" ]; then
  echo "FAIL: Phase 1 expected ThroughputCapacity 128, got '${THROUGHPUT_P1}'" >&2
  exit 1
fi
assert_backups_disabled "${RETENTION_P1}" || exit 1

BACKUPS_P1="$(backup_ids_for_fs "${FS_ID_P1}")" || {
  echo "FAIL: could not list FSx backups (AWS API error)" >&2
  exit 1
}
if [ -n "${BACKUPS_P1}" ]; then
  echo "FAIL: Phase 1 expected no backups for ${FS_ID_P1}, found: ${BACKUPS_P1}" >&2
  exit 1
fi
if [ "${MAINT_P1}" != "1:05:00" ]; then
  echo "FAIL: Phase 1 expected WeeklyMaintenanceStartTime 1:05:00, got '${MAINT_P1}'" >&2
  exit 1
fi
if [ "${IOPS_MODE_P1}" != "AUTOMATIC" ]; then
  echo "FAIL: Phase 1 expected DiskIopsConfiguration.Mode AUTOMATIC, got '${IOPS_MODE_P1}'" >&2
  exit 1
fi
case "${IOPS_P1}" in
  '' | None | *[!0-9]*)
    echo "FAIL: Phase 1 expected a provisioned DiskIopsConfiguration.Iops, got '${IOPS_P1}'" >&2
    exit 1
    ;;
esac
echo "    file system is AVAILABLE (SINGLE_AZ_1, 1024 GiB, 128 MBps, backups off, ${IOPS_P1} IOPS AUTOMATIC)"

if [ "${ARN_OUT}" != "${ARN_AWS}" ] || [ -z "${ARN_OUT}" ]; then
  echo "FAIL: ResourceArn output '${ARN_OUT}' does not match AWS ResourceARN '${ARN_AWS}'" >&2
  exit 1
fi
echo "    Fn::GetAtt output matches AWS (ResourceARN)"

ENV_TAG_P1="$(fs_field "${FS_ID_P1}" "Tags[?Key=='env'].Value | [0]")"
DROPME_P1="$(fs_field "${FS_ID_P1}" "Tags[?Key=='dropme'].Value | [0]")"
if [ "${ENV_TAG_P1}" != "test" ] || [ "${DROPME_P1}" != "yes" ]; then
  echo "FAIL: Phase 1 expected tags env=test dropme=yes, got env='${ENV_TAG_P1}' dropme='${DROPME_P1}'" >&2
  exit 1
fi
echo "    baseline tags reached AWS (env=test, dropme=yes)"

PROVISIONED_BY="$(state_json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);const r=j.state.resources;const k=Object.keys(r).find(x=>r[x].resourceType==="AWS::FSx::FileSystem");process.stdout.write((r[k]&&r[k].provisionedBy)||"sdk")})')"
if [ "${PROVISIONED_BY}" != "sdk" ]; then
  echo "FAIL: expected FSx file system provisionedBy=sdk, got '${PROVISIONED_BY}'" >&2
  exit 1
fi
echo "    file system routed via SDK provider (provisionedBy=sdk)"

echo "==> Phase 2: re-deploy with CDKD_TEST_UPDATE=true (WeeklyMaintenanceStartTime 1:05:00->2:06:00, tag change + removal)"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

FS_ID_P2="$(output_value FileSystemId)"
if [ "${FS_ID_P1}" != "${FS_ID_P2}" ]; then
  echo "FAIL: file system was REPLACED (${FS_ID_P1} -> ${FS_ID_P2})" >&2
  exit 1
fi
echo "    file system identity preserved (${FS_ID_P2}) — in-place update"

MAINT_P2="$(fs_field "${FS_ID_P2}" 'OntapConfiguration.WeeklyMaintenanceStartTime')"
if [ "${MAINT_P2}" != "2:06:00" ]; then
  echo "FAIL: Phase 2 expected WeeklyMaintenanceStartTime 2:06:00, got '${MAINT_P2}'" >&2
  exit 1
fi
ENV_TAG_P2="$(fs_field "${FS_ID_P2}" "Tags[?Key=='env'].Value | [0]")"
DROPME_P2="$(fs_field "${FS_ID_P2}" "Tags[?Key=='dropme'].Value | [0]")"
if [ "${ENV_TAG_P2}" != "changed" ]; then
  echo "FAIL: Phase 2 expected tag env=changed, got '${ENV_TAG_P2}'" >&2
  exit 1
fi
if [ "${DROPME_P2}" != "None" ] && [ -n "${DROPME_P2}" ]; then
  echo "FAIL: Phase 2 expected tag 'dropme' to be REMOVED (UntagResource), still '${DROPME_P2}'" >&2
  exit 1
fi
echo "    update reached AWS (WeeklyMaintenanceStartTime 2:06:00, env=changed, dropme removed)"

echo "==> Phase 3: destroy (ONTAP deletion takes ~10 min)"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

fs_state "${FS_ID_P2}" && FS_RC=0 || FS_RC=$?
case ${FS_RC} in
  0) ;;
  1)
    echo "FAIL: FSx file system ${FS_ID_P2} still exists after destroy" >&2
    exit 1
    ;;
  3)
    echo "FAIL: FSx file system ${FS_ID_P2} is in Lifecycle=FAILED, not deleted" >&2
    exit 1
    ;;
  *)
    echo "FAIL: could not determine whether ${FS_ID_P2} was deleted (FSx API error)" >&2
    exit 1
    ;;
esac
echo "    file system deleted (by id)"

LEFTOVERS="$(tagged_fs_ids)" || {
  echo "FAIL: could not list FSx file systems (AWS API error) — refusing to assume none remain" >&2
  exit 1
}
if [ -n "${LEFTOVERS}" ]; then
  echo "FAIL: FSx file system(s) with tag ${CLEANUP_TAG_KEY}=${CLEANUP_TAG_VALUE} still exist after destroy: ${LEFTOVERS}" >&2
  exit 1
fi
echo "    no file system with the fixture tag remains"

LEFTOVER_BACKUPS="$(backup_ids_for_fs "${FS_ID_P2}")" || {
  echo "FAIL: could not list FSx backups (AWS API error) — refusing to assume none remain" >&2
  exit 1
}
if [ -n "${LEFTOVER_BACKUPS}" ]; then
  echo "    final backup(s) left by DeleteFileSystem: ${LEFTOVER_BACKUPS} — deleting"
  delete_backups_for_fs "${FS_ID_P2}"
  REMAINING_BACKUPS="$(backup_ids_for_fs "${FS_ID_P2}")" || {
    echo "FAIL: could not re-list FSx backups (AWS API error)" >&2
    exit 1
  }
  if [ -n "${REMAINING_BACKUPS}" ]; then
    echo "FAIL: FSx backup(s) still exist after cleanup: ${REMAINING_BACKUPS}" >&2
    exit 1
  fi
fi
echo "    no chargeable backup remains"

if STATE_ERR="$(aws s3api head-object --bucket "${STATE_BUCKET}" \
  --key "${STATE_KEY}" 2>&1 >/dev/null)"; then
  echo "FAIL: state file ${STATE_KEY} still exists after destroy" >&2
  exit 1
fi
case "${STATE_ERR}" in
  *404* | *Not\ Found* | *NoSuchKey*) ;;
  *)
    echo "FAIL: could not determine whether ${STATE_KEY} was removed (S3 API error): ${STATE_ERR}" >&2
    exit 1
    ;;
esac
echo "    cdkd state removed"

echo "[verify] PASS — AWS::FSx::FileSystem ONTAP variant: deploy + in-place update (incl. tag removal) + destroy all passed"
