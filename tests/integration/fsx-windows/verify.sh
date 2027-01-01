#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")"
source ../s3-versions.sh

CDKD_TEST_RUN_ID="$(node -p 'crypto.randomUUID()')"
export CDKD_TEST_RUN_ID
STACK="CdkdFsxWindowsExample${CDKD_TEST_RUN_ID}"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
FS_IDS=""
JOIN_ARN=""
KEY_ID=""
VPC_ID=""
DIRECTORY_ID=""
AD_INPUT_FILE=""
unset CDKD_TEST_REMOVAL CDKD_TEST_FAIL
CLEANUP_TAG_KEY="cdkd-integ"
CLEANUP_TAG_VALUE="${STACK}"
# Keep the first label short enough for the directory's NetBIOS name.
AD_DOMAIN="corp${CDKD_TEST_RUN_ID:0:8}.${CDKD_TEST_RUN_ID:24}.cdkd-integ.com"

# Budget to see the directory reach Deleting, not to vanish; the record can linger far longer.
DIR_RECORD_WAIT_SECONDS=1800
DIR_ENI_WAIT_SECONDS=2400
DIR_CLEANUP_WAIT_SECONDS=120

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

# Deleting is excluded on purpose: that delete is already accepted and finishes on its own.
fixture_live_directory_ids() {
  case "${VPC_ID}" in
    vpc-?*) ;;
    *) echo "WARNING: teardown sweep refused for VPC '${VPC_ID}'" >&2; return 1 ;;
  esac
  aws_query_ids aws ds describe-directories --region "${REGION}" \
    --query "DirectoryDescriptions[?VpcSettings.VpcId=='${VPC_ID}' && Name=='${AD_DOMAIN}' && Stage!='Deleted' && Stage!='Deleting'].DirectoryId"
}

# FSx has no DELETED state, so only the not-found error means gone. Returns 0 gone, 1 exists, 2
# API error, 3 FAILED.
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

# Echoes the Stage, `__GONE__` or `__ERROR__`; always exits 0.
directory_stage() {
  local dir_id="$1" out rc
  out="$(aws ds describe-directories --directory-ids "${dir_id}" \
    --region "${REGION}" --query 'DirectoryDescriptions[0].Stage' \
    --output text 2>&1)" && rc=0 || rc=$?
  if [ "${rc}" -eq 0 ]; then
    case "${out}" in
      # `None` or empty means an empty result list: the record is already gone.
      Deleted | None | '') echo '__GONE__' ;;
      *) echo "${out}" ;;
    esac
    return 0
  fi
  case "${out}" in
    *EntityDoesNotExist* | *DirectoryDoesNotExist*) echo '__GONE__' ;;
    *) echo '__ERROR__' ;;
  esac
  return 0
}

delete_leftover_fs() {
  local fs_id="$1" requested=0
  local deadline=$((SECONDS + 3000))
  while [ ${SECONDS} -lt ${deadline} ]; do
    fs_state "${fs_id}" && return 0
    if [ "${requested}" -eq 0 ]; then
      aws fsx delete-file-system --file-system-id "${fs_id}" --region "${REGION}" \
        --windows-configuration SkipFinalBackup=true >/dev/null 2>&1 && requested=1
    fi
    sleep 15
  done
  return 1
}

# Returns 0 gone, 4 Deleting, 3 Failed, 1 otherwise. DeleteDirectory returns before Stage flips,
# so early reads are stale.
wait_directory_gone() {
  local dir_id="$1" budget="${2:-${DIR_RECORD_WAIT_SECONDS}}"
  local deadline=$((SECONDS + budget))
  local stage initial='' left=0 start=${SECONDS}
  while [ ${SECONDS} -lt ${deadline} ]; do
    stage="$(directory_stage "${dir_id}")"
    case "${stage}" in
      __GONE__)
        echo "    directory ${dir_id}: record gone after $((SECONDS - start))s"
        return 0
        ;;
      __ERROR__)
        ;;
      *)
        if [ -z "${initial}" ]; then
          initial="${stage}"
          echo "    directory ${dir_id}: initial stage ${stage}"
        elif [ "${stage}" != "${initial}" ] && [ ${left} -eq 0 ]; then
          left=1
          echo "    directory ${dir_id}: left ${initial} -> ${stage} after $((SECONDS - start))s"
        fi
        if [ "${stage}" = 'Deleting' ]; then
          echo "    directory ${dir_id}: Deleting confirmed after $((SECONDS - start))s"
          return 4
        fi
        if [ "${stage}" = 'Failed' ]; then
          echo "    ERROR: directory ${dir_id} reached Stage=Failed during deletion" >&2
          return 3
        fi
        ;;
    esac
    sleep 20
  done
  if [ ${left} -eq 0 ] && [ -n "${initial}" ]; then
    echo "    ERROR: directory ${dir_id} never left Stage=${initial} in ${budget}s — the delete was not accepted" >&2
  fi
  return 1
}

# Managed AD ENIs carry the directory id in Description; the VPC cannot be deleted until they are
# released.
directory_eni_ids() {
  aws_query_ids aws ec2 describe-network-interfaces --region "${REGION}" \
    --filters "Name=vpc-id,Values=${VPC_ID}" \
    --query "NetworkInterfaces[?contains(Description, '$1')].NetworkInterfaceId"
}

wait_directory_enis_released() {
  local dir_id="$1" remaining rc start=${SECONDS}
  local deadline=$((SECONDS + DIR_ENI_WAIT_SECONDS))
  while [ ${SECONDS} -lt ${deadline} ]; do
    remaining="$(directory_eni_ids "${dir_id}")" && rc=0 || rc=$?
    if [ "${rc}" -eq 0 ] && [ -z "${remaining}" ]; then
      echo "    directory ${dir_id}: ENIs released after $((SECONDS - start))s"
      return 0
    fi
    sleep 20
  done
  return 1
}

# cdkd's delete takes a billed final backup. Select by FileSystemId: backups may not carry the
# fixture tag.
backup_ids_for_fs() {
  aws_query_ids aws fsx describe-backups --region "${REGION}" \
    --query "Backups[?FileSystem.FileSystemId=='$1'].BackupId"
}

# AWS may omit AutomaticBackupRetentionDays (CLI prints None) when backups are disabled, so absent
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
  local bid ids
  ids="$(backup_ids_for_fs "$1")" || return 1
  [ -n "${ids}" ] || return 0
  for bid in ${ids}; do
    echo "    deleting FSx backup ${bid} (file system $1)"
    if ! aws fsx delete-backup --backup-id "${bid}" --region "${REGION}" >/dev/null 2>&1; then
      echo "    WARNING: possible leak — failed to delete FSx backup ${bid}" >&2
    fi
  done
  for _ in $(seq 1 30); do
    ids="$(backup_ids_for_fs "$1")" || return 1
    [ -z "${ids}" ] && return 0
    sleep 10
  done
  echo "FAIL: FSx backups remain for $1: ${ids}" >&2
  return 1
}

delete_fixture_directories() {
  local dirid rc ids
  [ -n "${VPC_ID}" ] || return 0
  case "${DIRECTORY_ID}" in
    d-?*) ids="${DIRECTORY_ID}" ;;
    *) ids="$(fixture_live_directory_ids)" || return 1 ;;
  esac
  for dirid in ${ids}; do
    echo "    deleting Managed AD ${dirid} (${AD_DOMAIN})"
    aws ds delete-directory --directory-id "${dirid}" --region "${REGION}" >/dev/null 2>&1
    wait_directory_gone "${dirid}" "${DIR_CLEANUP_WAIT_SECONDS}" && rc=0 || rc=$?
    case ${rc} in
      0 | 4) wait_directory_enis_released "${dirid}" ;;
      *)
        echo "    WARNING: possible leak — Managed AD ${dirid} is not in a deleted or Deleting state" >&2
        echo "    WARNING: a Standard Managed AD bills per hour — check 'aws ds describe-directories'" >&2
        ;;
    esac
  done
}

cleanup() {
  trap - EXIT INT TERM
  set +eu
  echo "==> Cleanup: ${STACK}"
  if [ -n "${AD_INPUT_FILE:-}" ]; then
    (cd "$(dirname "${AD_INPUT_FILE}")" && rm -f "${AD_INPUT_FILE##*/}")
  fi
  case "${STACK}" in
    CdkdFsxWindowsExample?*) ;;
    *) echo "WARNING: teardown sweep refused for '${STACK}'" >&2; return 1 ;;
  esac
  [ -n "${STATE_BUCKET:-}" ] || return 1
  # An interrupted template removal can leave only final backups, with no live FSx tags.
  for fsid in $(printf '%s\n' ${FS_IDS} $(tagged_fs_ids) | sort -u); do
    echo "    deleting leftover FSx file system ${fsid}"
    if delete_leftover_fs "${fsid}"; then
      delete_backups_for_fs "${fsid}"
    else
      echo "    WARNING: possible leak — FSx file system ${fsid} did not disappear before the timeout" >&2
      echo "    WARNING: its final backup (if any) was NOT swept — check 'aws fsx describe-backups'" >&2
    fi
  done
  delete_fixture_directories
  node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
    --stack-region "${REGION}" --yes
  if url="$(aws sqs get-queue-url --queue-name "${STACK}-fail" --region "${REGION}" --query QueueUrl --output text 2>/dev/null)"; then
    aws sqs delete-queue --queue-url "${url}" --region "${REGION}"
  fi
  node verify.mjs cleanup "${REGION}" "${STACK}" "${KEY_ID}" || \
    echo "WARNING: check the join key, secret and audit log group for ${STACK}" >&2
  for vpcid in $(aws ec2 describe-vpcs --region "${REGION}" \
    --filters "Name=tag:cdkd-integ,Values=${STACK}" \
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
    if vpc_probe_out=$(aws ec2 describe-vpcs --vpc-ids "${vpcid}" --region "${REGION}" 2>&1); then
      echo "    WARNING: VPC ${vpcid} survived cleanup — most likely the Managed AD's ENIs are still attached while it finishes Deleting" >&2
      echo "    WARNING: not chargeable, but sweep it once 'aws ds describe-directories' is empty" >&2
    elif ! grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${vpc_probe_out}"; then
      echo "    WARNING: could not verify VPC ${vpcid} teardown: ${vpc_probe_out}" >&2
    fi
  done
  s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" noncurrent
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

fs_aliases() {
  aws fsx describe-file-system-aliases --file-system-id "$1" --region "${REGION}" \
    --query 'Aliases[].[Name,Lifecycle]' --output text \
    | awk 'NF == 2 { print tolower($1) "=" tolower($2) }' | sort | paste -sd, -
}

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

echo "==> Phase 1: deploy the VPC, directory join secret and audit log group for ${STACK}"
env -u CDKD_TEST_UPDATE -u CDKD_TEST_DEPLOYTYPE_CHANGE -u FSX_AD_ID node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

VPC_ID="$(output_value VpcId)"
SUBNET_A="$(output_value SubnetIdA)"
SUBNET_B="$(output_value SubnetIdB)"
JOIN_ARN="$(output_value JoinArn)"
KEY_ID="$(output_value KeyId)"
AUDIT_ARN="$(output_value AuditArn)"
if [ -z "${JOIN_ARN}" ] || [ -z "${KEY_ID}" ] || [ -z "${AUDIT_ARN}" ]; then
  echo "FAIL: missing directory join or audit outputs" >&2
  exit 1
fi
if [ -z "${VPC_ID}" ] || [ -z "${SUBNET_A}" ] || [ -z "${SUBNET_B}" ]; then
  echo "FAIL: VpcId/SubnetIdA/SubnetIdB outputs missing after Phase 1" >&2
  exit 1
fi
echo "    vpc ${VPC_ID}, subnets ${SUBNET_A} / ${SUBNET_B}"

echo "==> Phase 2: create the Managed Microsoft AD (Standard edition, up to 90 min)"
# Password goes in a private temp file: argv shows in `ps`, and AWS CLI cannot read
# `file:///dev/stdin` without a TTY.
AD_INPUT_FILE="$(umask 077; mktemp "${TMPDIR:-/tmp}/cdkd-fsx-windows-ad.XXXXXX")"
node verify.mjs directory "${REGION}" "${JOIN_ARN}" "${AD_INPUT_FILE}" \
  "${AD_DOMAIN}" "${VPC_ID}" "${SUBNET_A}" "${SUBNET_B}"
if [ ! -s "${AD_INPUT_FILE}" ]; then
  echo "FAIL: failed to build the create-microsoft-ad request payload" >&2
  exit 1
fi

DIRECTORY_ID="$(aws ds create-microsoft-ad \
  --cli-input-json "file://${AD_INPUT_FILE}" \
  --region "${REGION}" --query 'DirectoryId' --output text)"

(cd "$(dirname "${AD_INPUT_FILE}")" && rm -f "${AD_INPUT_FILE##*/}")
AD_INPUT_FILE=""
if [ -z "${DIRECTORY_ID}" ] || [ "${DIRECTORY_ID}" = "None" ]; then
  echo "FAIL: create-microsoft-ad returned no DirectoryId" >&2
  exit 1
fi
echo "    directory id: ${DIRECTORY_ID}"

AD_DEADLINE=$((SECONDS + 5400))
AD_STAGE=""
while [ ${SECONDS} -lt ${AD_DEADLINE} ]; do
  AD_STAGE="$(directory_stage "${DIRECTORY_ID}")"
  case "${AD_STAGE}" in
    Active) break ;;
    __ERROR__)
      sleep 30
      ;;
    __GONE__)
      echo "FAIL: directory ${DIRECTORY_ID} disappeared while waiting for it to become Active" >&2
      exit 1
      ;;
    Failed | Deleting)
      echo "FAIL: directory ${DIRECTORY_ID} reached terminal stage '${AD_STAGE}'" >&2
      exit 1
      ;;
    *) sleep 30 ;;
  esac
done
if [ "${AD_STAGE}" != "Active" ]; then
  echo "FAIL: directory ${DIRECTORY_ID} did not become Active in time (stage '${AD_STAGE}')" >&2
  exit 1
fi
echo "    directory is Active"
FSX_AD_DNS="$(aws ds describe-directories --directory-ids "${DIRECTORY_ID}" --region "${REGION}" \
  --query "join(',', sort(DirectoryDescriptions[0].DnsIpAddrs))" --output text)"
export FSX_AD_DNS FSX_AD_DOMAIN="${AD_DOMAIN}"

echo "==> Phase 3: deploy the three Windows file systems (up to two hours)"
# Let the trap identify successful siblings before deletion strips their tags and leaves backups.
env -u CDKD_TEST_UPDATE -u CDKD_TEST_DEPLOYTYPE_CHANGE FSX_AD_ID="${DIRECTORY_ID}" node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --no-rollback --resource-timeout AWS::FSx::FileSystem=2h

FS_ID_P3="$(output_value FileSystemId)"
DNS_FS_ID="$(output_value DnsFsId)"
SECRET_FS_ID="$(output_value SecretFsId)"
FS_IDS="${FS_ID_P3} ${DNS_FS_ID} ${SECRET_FS_ID}"
DNS_OUT="$(output_value DnsName)"
ARN_OUT="$(output_value ResourceArn)"
if [ -z "${FS_ID_P3}" ]; then
  echo "FAIL: FileSystemId output missing from cdkd state after Phase 3" >&2
  exit 1
fi
echo "    file system id: ${FS_ID_P3}"

read -r LIFECYCLE_P3 DEPLOY_TYPE_P3 CAPACITY_P3 STORAGE_TYPE_P3 THROUGHPUT_P3 RETENTION_P3 MAINT_P3 AD_ID_P3 IOPS_MODE_P3 IOPS_P3 DNS_AWS ARN_AWS <<EOF
$(aws fsx describe-file-systems --file-system-ids "${FS_ID_P3}" --region "${REGION}" \
  --query 'FileSystems[0].[Lifecycle,WindowsConfiguration.DeploymentType,StorageCapacity,StorageType,WindowsConfiguration.ThroughputCapacity,WindowsConfiguration.AutomaticBackupRetentionDays,WindowsConfiguration.WeeklyMaintenanceStartTime,WindowsConfiguration.ActiveDirectoryId,WindowsConfiguration.DiskIopsConfiguration.Mode,WindowsConfiguration.DiskIopsConfiguration.Iops,DNSName,ResourceARN]' \
  --output text)
EOF

if [ "${LIFECYCLE_P3}" != "AVAILABLE" ]; then
  echo "FAIL: Phase 3 expected Lifecycle AVAILABLE, got '${LIFECYCLE_P3}'" >&2
  exit 1
fi
if [ "${DEPLOY_TYPE_P3}" != "SINGLE_AZ_1" ] || [ "${CAPACITY_P3}" != "32" ] || [ "${STORAGE_TYPE_P3}" != "SSD" ]; then
  echo "FAIL: Phase 3 expected SINGLE_AZ_1/32/SSD, got '${DEPLOY_TYPE_P3}'/'${CAPACITY_P3}'/'${STORAGE_TYPE_P3}'" >&2
  exit 1
fi
if [ "${THROUGHPUT_P3}" != "8" ]; then
  echo "FAIL: Phase 3 expected ThroughputCapacity 8, got '${THROUGHPUT_P3}'" >&2
  exit 1
fi
assert_backups_disabled "${RETENTION_P3}" || exit 1

BACKUPS_P3="$(backup_ids_for_fs "${FS_ID_P3}")" || {
  echo "FAIL: could not list FSx backups (AWS API error)" >&2
  exit 1
}
if [ -n "${BACKUPS_P3}" ]; then
  echo "FAIL: Phase 3 expected no backups for ${FS_ID_P3}, found: ${BACKUPS_P3}" >&2
  exit 1
fi
if [ "${MAINT_P3}" != "1:05:00" ]; then
  echo "FAIL: Phase 3 expected WeeklyMaintenanceStartTime 1:05:00, got '${MAINT_P3}'" >&2
  exit 1
fi
if [ "${AD_ID_P3}" != "${DIRECTORY_ID}" ]; then
  echo "FAIL: Phase 3 expected ActiveDirectoryId ${DIRECTORY_ID}, got '${AD_ID_P3}'" >&2
  exit 1
fi
if [ "${IOPS_MODE_P3}" != "AUTOMATIC" ]; then
  echo "FAIL: Phase 3 expected DiskIopsConfiguration.Mode AUTOMATIC, got '${IOPS_MODE_P3}'" >&2
  exit 1
fi
case "${IOPS_P3}" in
  '' | None | *[!0-9]*)
    echo "FAIL: Phase 3 expected a provisioned DiskIopsConfiguration.Iops, got '${IOPS_P3}'" >&2
    exit 1
    ;;
esac
echo "    file system is AVAILABLE and joined to ${DIRECTORY_ID} (SINGLE_AZ_1, SSD 32 GiB, 8 MBps, backups off, ${IOPS_P3} IOPS AUTOMATIC)"

if [ "${DNS_OUT}" != "${DNS_AWS}" ] || [ -z "${DNS_OUT}" ]; then
  echo "FAIL: DnsName output '${DNS_OUT}' does not match AWS DNSName '${DNS_AWS}'" >&2
  exit 1
fi
if [ "${ARN_OUT}" != "${ARN_AWS}" ] || [ -z "${ARN_OUT}" ]; then
  echo "FAIL: ResourceArn output '${ARN_OUT}' does not match AWS ResourceARN '${ARN_AWS}'" >&2
  exit 1
fi
case "${DNS_AWS}" in
  *".${AD_DOMAIN}") ;;
  *)
    echo "FAIL: DNSName '${DNS_AWS}' is not under the fixture domain ${AD_DOMAIN}" >&2
    exit 1
    ;;
esac
echo "    Fn::GetAtt outputs match AWS (DNSName under ${AD_DOMAIN}, ResourceARN)"

ENV_TAG_P3="$(fs_field "${FS_ID_P3}" "Tags[?Key=='env'].Value | [0]")"
DROPME_P3="$(fs_field "${FS_ID_P3}" "Tags[?Key=='dropme'].Value | [0]")"
if [ "${ENV_TAG_P3}" != "test" ] || [ "${DROPME_P3}" != "yes" ]; then
  echo "FAIL: Phase 3 expected tags env=test dropme=yes, got env='${ENV_TAG_P3}' dropme='${DROPME_P3}'" >&2
  exit 1
fi
echo "    baseline tags reached AWS (env=test, dropme=yes)"

# The create wait does not cover aliases, so poll.
ALIASES_EXPECTED_P3="drop.${AD_DOMAIN}=available,keep.${AD_DOMAIN}=available"
ALIASES_P3=""
for _ in $(seq 1 20); do
  ALIASES_P3="$(fs_aliases "${FS_ID_P3}")" || ALIASES_P3=""
  [ "${ALIASES_P3}" = "${ALIASES_EXPECTED_P3}" ] && break
  sleep 15
done
if [ -z "${ALIASES_P3}" ] || [ "${ALIASES_P3}" != "${ALIASES_EXPECTED_P3}" ]; then
  echo "FAIL: Phase 3 expected aliases '${ALIASES_EXPECTED_P3}', got '${ALIASES_P3}'" >&2
  exit 1
fi
echo "    baseline DNS aliases reached AWS (${ALIASES_P3})"

check_windows() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | node verify.mjs check "${REGION}" \
    "${JOIN_ARN}" "${AUDIT_ARN}" "${FS_ID_P3}" "${DNS_FS_ID}" "${SECRET_FS_ID}"
}
check_windows
echo "    SDK routes, directory joins and live file and share auditing verified"

echo "==> Phase 4: re-deploy with CDKD_TEST_UPDATE=true (WeeklyMaintenanceStartTime 1:05:00->2:06:00, tag change + removal)"
env -u CDKD_TEST_DEPLOYTYPE_CHANGE CDKD_TEST_UPDATE=true FSX_AD_ID="${DIRECTORY_ID}" node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

FS_ID_P4="$(output_value FileSystemId)"
if [ "${FS_ID_P3}" != "${FS_ID_P4}" ]; then
  echo "FAIL: file system was REPLACED (${FS_ID_P3} -> ${FS_ID_P4})" >&2
  exit 1
fi
echo "    file system identity preserved (${FS_ID_P4}) — in-place update"

MAINT_P4="$(fs_field "${FS_ID_P4}" 'WindowsConfiguration.WeeklyMaintenanceStartTime')"
if [ "${MAINT_P4}" != "2:06:00" ]; then
  echo "FAIL: Phase 4 expected WeeklyMaintenanceStartTime 2:06:00, got '${MAINT_P4}'" >&2
  exit 1
fi
ENV_TAG_P4="$(fs_field "${FS_ID_P4}" "Tags[?Key=='env'].Value | [0]")"
DROPME_P4="$(fs_field "${FS_ID_P4}" "Tags[?Key=='dropme'].Value | [0]")"
if [ "${ENV_TAG_P4}" != "changed" ]; then
  echo "FAIL: Phase 4 expected tag env=changed, got '${ENV_TAG_P4}'" >&2
  exit 1
fi
if [ "${DROPME_P4}" != "None" ] && [ -n "${DROPME_P4}" ]; then
  echo "FAIL: Phase 4 expected tag 'dropme' to be REMOVED (UntagResource), still '${DROPME_P4}'" >&2
  exit 1
fi
AD_ID_P4="$(fs_field "${FS_ID_P4}" 'WindowsConfiguration.ActiveDirectoryId')"
if [ "${AD_ID_P4}" != "${DIRECTORY_ID}" ]; then
  echo "FAIL: Phase 4 expected ActiveDirectoryId to stay ${DIRECTORY_ID}, got '${AD_ID_P4}'" >&2
  exit 1
fi
echo "    update reached AWS (WeeklyMaintenanceStartTime 2:06:00, env=changed, dropme removed, AD binding intact)"

# No poll on purpose: cdkd waits for alias actions before returning, so a lagging alias is a bug.
ALIASES_EXPECTED_P4="add.${AD_DOMAIN}=available,keep.${AD_DOMAIN}=available"
ALIASES_P4="$(fs_aliases "${FS_ID_P4}")" || ALIASES_P4=""
if [ -z "${ALIASES_P4}" ] || [ "${ALIASES_P4}" != "${ALIASES_EXPECTED_P4}" ]; then
  echo "FAIL: Phase 4 expected aliases '${ALIASES_EXPECTED_P4}' (drop disassociated, add associated, keep untouched), got '${ALIASES_P4}'" >&2
  exit 1
fi
echo "    DNS aliases updated in place (${ALIASES_P4})"
check_windows

for removal in audit disabled retry '' dns dns,secret; do
  echo "==> Phase 4a: self-managed AD and audit removals (${removal:-restore audit})"
  if [ "${removal}" = retry ]; then
    aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | node verify.mjs retry "${REGION}" \
      "${JOIN_ARN}" "${STATE_BUCKET}" "${STACK}" "${SECRET_FS_ID}" "${AUDIT_ARN}"
    removal=audit
    retry=true
  else
    retry=false
  fi
  export CDKD_TEST_REMOVAL="${removal}"
  env -u CDKD_TEST_DEPLOYTYPE_CHANGE CDKD_TEST_UPDATE=true FSX_AD_ID="${DIRECTORY_ID}" node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
  check_windows
  if [ "${retry}" = true ]; then
    node verify.mjs retried "${REGION}" "${JOIN_ARN}" "${STATE_BUCKET}" "${STACK}" "${SECRET_FS_ID}"
    echo "    retried the interrupted audit reset and cleared the journal"
  elif [ "${removal}" = audit ]; then
    echo "    check rollback to the omitted audit block after a dependent failure"
    if out="$(env -u CDKD_TEST_DEPLOYTYPE_CHANGE CDKD_TEST_FAIL=true CDKD_TEST_REMOVAL='' \
      CDKD_TEST_UPDATE=true FSX_AD_ID="${DIRECTORY_ID}" node "${LOCAL_DIST}" deploy "${STACK}" \
      --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)"; then
      echo "FAIL: expected the dependent SQS retention update to fail" >&2
      exit 1
    fi
    plain="$(sed $'s/\033\\[[0-9;]*m//g' <<<"${out}")"
    grep -qF 'SecretFs (AWS::FSx::FileSystem) updated' <<<"${plain}" ||
      { echo "FAIL: the audit update did not complete before rollback" >&2; exit 1; }
    grep -qE 'Failed to update SQS queue FailingQueue: .*(InvalidAttributeValue|MessageRetentionPeriod)' <<<"${plain}" ||
      { echo "FAIL: missing SQS retention refusal for FailingQueue" >&2; exit 1; }
    grep -qE 'Rollback: SecretFs restored successfully$' <<<"${plain}" ||
      { echo "FAIL: rollback did not restore SecretFs" >&2; exit 1; }
    check_windows
    echo "    rolled back the audit update to both levels disabled"
  fi
done

echo "==> Phase 4b: DeploymentType SINGLE_AZ_1 -> SINGLE_AZ_2 is a replacement, refused without --force-stateful-recreation (#7083)"
P4B_DIFF_LOG="$(mktemp)"
set +e
CDKD_TEST_UPDATE=true CDKD_TEST_DEPLOYTYPE_CHANGE=true FSX_AD_ID="${DIRECTORY_ID}" node "${LOCAL_DIST}" diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --fail-on=destructive </dev/null >"${P4B_DIFF_LOG}" 2>&1
P4B_DIFF_RC=$?
set -e
P4B_DIFF="$(sed 's/\x1b\[[0-9;]*m//g' "${P4B_DIFF_LOG}")"
if [ "${P4B_DIFF_RC}" -ne 1 ] \
  || ! grep -qE 'AWS::FSx::FileSystem .*Fs will be replaced' <<<"${P4B_DIFF}" \
  || ! grep -qF 'WindowsConfiguration' <<<"${P4B_DIFF}" \
  || ! grep -qF '[requires replacement]' <<<"${P4B_DIFF}"; then
  echo "FAIL [phase 4b]: #7083: cdkd diff --fail-on=destructive (exit ${P4B_DIFF_RC}, expected 1) does not show the file system replaced on a DeploymentType change (CloudFormation replaces it). The diff output:" >&2
  sed 's/^/    /' <<<"${P4B_DIFF}" >&2
  exit 1
fi
P4B_LOG="$(mktemp)"
set +e
CDKD_TEST_UPDATE=true CDKD_TEST_DEPLOYTYPE_CHANGE=true FSX_AD_ID="${DIRECTORY_ID}" node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1 | tee "${P4B_LOG}"
P4B_RC=${PIPESTATUS[0]}
set -e
P4B_PLAIN="$(sed 's/\x1b\[[0-9;]*m//g' "${P4B_LOG}")"
if grep -qF 'UpdateFileSystem cannot change it after creation' <<<"${P4B_PLAIN}"; then
  echo "FAIL [phase 4b]: #7083: the DeploymentType change was sent as an in-place update (the provider refused it) instead of a planned replacement" >&2
  exit 1
fi
if [ "${P4B_RC}" -eq 0 ]; then
  echo "FAIL [phase 4b]: #7083: the DeploymentType change deployed without --force-stateful-recreation (the stateful replacement gate did not refuse)" >&2
  exit 1
fi
if ! grep -qF 'Fs (AWS::FSx::FileSystem) requires replacement (immutable property changed: WindowsConfiguration)' <<<"${P4B_PLAIN}" \
  || ! grep -qF 'CloudFormation was measured replacing it on a WindowsConfiguration.DeploymentType change' <<<"${P4B_PLAIN}" \
  || ! grep -qF -- '--force-stateful-recreation' <<<"${P4B_PLAIN}"; then
  echo "FAIL [phase 4b]: #7083: the deploy exited ${P4B_RC} without the stateful refusal naming Fs, WindowsConfiguration, the measured DeploymentType change and --force-stateful-recreation" >&2
  exit 1
fi
FS_ID_P4B="$(output_value FileSystemId)"
DEPLOY_TYPE_P4B="$(fs_field "${FS_ID_P4}" 'WindowsConfiguration.DeploymentType')"
if [ "${FS_ID_P4B}" != "${FS_ID_P4}" ] || [ "${DEPLOY_TYPE_P4B}" != "SINGLE_AZ_1" ]; then
  echo "FAIL [phase 4b]: #7083: the refused deploy changed the file system (id ${FS_ID_P4} -> '${FS_ID_P4B}', DeploymentType '${DEPLOY_TYPE_P4B}')" >&2
  exit 1
fi
echo "    diff shows the replacement; the deploy refused it; ${FS_ID_P4B} stays SINGLE_AZ_1"

echo "==> Phase 5: re-deploy with FSX_AD_ID unset — cdkd deletes the file systems (~10 min)"
env -u CDKD_TEST_UPDATE -u CDKD_TEST_DEPLOYTYPE_CHANGE -u FSX_AD_ID node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --resource-timeout AWS::FSx::FileSystem=1h

if response="$(aws sqs get-queue-url --queue-name "${STACK}-fail" --region "${REGION}" 2>&1)" ||
   ! grep -qE 'QueueDoesNotExist|NonExistentQueue' <<<"${response}"; then
  echo "FAIL: could not confirm removal of the dependent queue: ${response}" >&2
  exit 1
fi

for fsid in ${FS_IDS}; do
  if ! fs_state "${fsid}"; then
    echo "FAIL: deletion of ${fsid} not confirmed by FileSystemNotFound" >&2
    exit 1
  fi
  delete_backups_for_fs "${fsid}"
done
LEFTOVERS="$(tagged_fs_ids)" || {
  echo "FAIL: could not list FSx file systems (AWS API error) — refusing to assume none remain" >&2
  exit 1
}
if [ -n "${LEFTOVERS}" ]; then
  echo "FAIL: FSx file system(s) with tag ${CLEANUP_TAG_KEY}=${CLEANUP_TAG_VALUE} still exist: ${LEFTOVERS}" >&2
  exit 1
fi
echo "    file system deleted (by id and by fixture tag)"

echo "    no chargeable backup remains"

echo "==> Phase 6: delete the Managed Microsoft AD (~10 min)"
if ! DEL_ERR="$(aws ds delete-directory --directory-id "${DIRECTORY_ID}" \
  --region "${REGION}" 2>&1 >/dev/null)"; then
  echo "    note: delete-directory returned an error (continuing, state is the authority): ${DEL_ERR}"
fi

wait_directory_gone "${DIRECTORY_ID}" && DIR_RC=0 || DIR_RC=$?
case ${DIR_RC} in
  0)
    echo "    Managed AD record is gone"
    ;;
  4)
    echo "WARNING: Managed AD ${DIRECTORY_ID} is still Deleting — deletion is accepted and progressing, but AWS teardown outlives this fixture; the sweeps are the authority on leaks" >&2
    ;;
  3)
    echo "FAIL: directory ${DIRECTORY_ID} reached Stage=Failed while deleting" >&2
    exit 1
    ;;
  *)
    echo "FAIL: directory ${DIRECTORY_ID} never reached a deleted or Deleting state — the delete was not accepted" >&2
    exit 1
    ;;
esac

# Exclude this run's directory: a lagging list read may still show it as live.
REMAINING_DIRS="$(fixture_live_directory_ids)" || {
  echo "FAIL: could not list directories for ${AD_DOMAIN} (AWS API error) — refusing to assume none remain" >&2
  exit 1
}
REMAINING_DIRS="$(printf '%s\n' "${REMAINING_DIRS}" | grep -v "^${DIRECTORY_ID}$" | sed '/^$/d' || true)"
if [ -n "${REMAINING_DIRS}" ]; then
  echo "FAIL: other directory/directories for ${AD_DOMAIN} are still live: ${REMAINING_DIRS}" >&2
  exit 1
fi

echo "    waiting for the directory's ENIs to be released (Phase 7 needs the subnets free)"
if ! wait_directory_enis_released "${DIRECTORY_ID}"; then
  echo "FAIL: directory ${DIRECTORY_ID} still holds ENIs in ${VPC_ID} after ${DIR_ENI_WAIT_SECONDS}s;" >&2
  echo "      the VPC teardown in Phase 7 cannot succeed until they are released" >&2
  exit 1
fi
echo "    directory ENIs released"

echo "==> Phase 7: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
node verify.mjs destroyed "${REGION}" "${JOIN_ARN}" "${KEY_ID}" "/aws/fsx/${STACK}"

if VPC_ERR="$(aws ec2 describe-vpcs --vpc-ids "${VPC_ID}" --region "${REGION}" 2>&1 >/dev/null)"; then
  echo "FAIL: VPC ${VPC_ID} still exists after destroy" >&2
  exit 1
fi
case "${VPC_ERR}" in
  *InvalidVpcID.NotFound*) ;;
  *)
    echo "FAIL: could not determine whether ${VPC_ID} was deleted (EC2 API error): ${VPC_ERR}" >&2
    exit 1
    ;;
esac
echo "    VPC deleted"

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
trap - EXIT INT TERM
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}"

echo "[verify] PASS — AWS::FSx::FileSystem Windows variant: AD-joined create + in-place update (incl. tag removal) + delete + destroy all passed"
