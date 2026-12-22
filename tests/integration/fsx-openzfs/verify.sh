#!/usr/bin/env bash

set -euo pipefail

# Only not-found means gone. The `aws` first-arg guard stops a shell "command not found" from
# matching as gone.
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

STACK="CdkdFsxOpenZfsExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
CLEANUP_TAG_KEY="cdkd-integ"
CLEANUP_TAG_VALUE="fsx-openzfs"
CHILD_VOLUME_NAME="cdkd_child"
REMOVAL_NEEDLE="properties StorageCapacity, StorageType, NetworkType are no longer declared and keep their current AWS value, as CloudFormation leaves them"
REMOVAL_SENTINEL="UpdateFileSystem keeps a setting it is not sent"
TP_REMOVAL_NEEDLE="property OpenZFSConfiguration.ThroughputCapacity is no longer declared; UpdateFileSystem keeps a setting it is not sent and cdkd sends no reset"
TP_OVERCLAIM_NEEDLE="property OpenZFSConfiguration.ThroughputCapacity is no longer declared and keeps its current AWS value, as CloudFormation leaves it"
# Must match the stack's times. The alternate is used when AWS already holds MAINT_TARGET, so the
# assertion is not vacuous.
MAINT_TARGET="7:03:30"
MAINT_ALT_TARGET="1:04:45"
PHASE2_LOG=""
PHASE2B_LOG=""
PHASE2C_LOG=""
DESTROY_LOG=""
CHILD_VOLUME_ID=""
STACK_VOLUME_ID=""
VOLUME_SNAPSHOT_ID=""

LOCAL_DIST="${PWD}/../../../dist/cli.js"

tagged_fs_ids() {
  aws fsx describe-file-systems --region "${REGION}" \
    --query "FileSystems[?Tags[?Key=='${CLEANUP_TAG_KEY}' && Value=='${CLEANUP_TAG_VALUE}']].FileSystemId" \
    --output text 2>/dev/null | tr '\t' '\n' | sed '/^$/d'
}

wait_fs_gone() { # usage: wait_fs_gone <fs-id> [max-seconds, default 1800]
  local fs_id="$1"
  local out
  local deadline=$((SECONDS + ${2:-1800}))
  while [ ${SECONDS} -lt ${deadline} ]; do
    if ! out="$(aws fsx describe-file-systems --file-system-ids "${fs_id}" \
      --region "${REGION}" 2>&1)"; then
      if grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${out}"; then
        return 0
      fi
    fi
    sleep 15
  done
  return 1
}

fs_backup_rows() { # usage: fs_backup_rows <fs-id>
  local out
  out="$(aws fsx describe-backups --region "${REGION}" \
    --filters "Name=file-system-id,Values=$1" \
    --query 'Backups[].[BackupId,Lifecycle]' --output text 2>/dev/null)" || return 1
  printf '%s\n' "${out}"
}

sweep_fs_backups() { # usage: sweep_fs_backups <fs-id> [max-seconds, default 900]
  local fs_id="$1"
  local deadline=$((SECONDS + ${2:-900}))
  local rows id lifecycle pending
  while :; do
    if ! rows="$(fs_backup_rows "${fs_id}")"; then
      pending=1
    else
      pending=0
      while read -r id lifecycle; do
        [ -z "${id}" ] && continue
        case "${lifecycle}" in
          DELETED) ;;
          AVAILABLE | FAILED)
            echo "    deleting FSx backup ${id} of ${fs_id} (${lifecycle})"
            aws fsx delete-backup --backup-id "${id}" --region "${REGION}" >/dev/null 2>&1
            pending=1
            ;;
          *) pending=1 ;;
        esac
      done <<<"${rows}"
    fi
    [ "${pending}" -eq 0 ] && return 0
    [ ${SECONDS} -ge ${deadline} ] && return 1
    sleep 15
  done
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  [ -n "${PHASE2_LOG:-}" ] && rm -f "${PHASE2_LOG}"
  [ -n "${PHASE2B_LOG:-}" ] && rm -f "${PHASE2B_LOG}"
  [ -n "${PHASE2C_LOG:-}" ] && rm -f "${PHASE2C_LOG}"
  [ -n "${DESTROY_LOG:-}" ] && rm -f "${DESTROY_LOG}"
  [ -n "${ORIG_8510_STATE:-}" ] && rm -f "${ORIG_8510_STATE}"
  [ -n "${SEEDED_8510:-}" ] && rm -f "${SEEDED_8510}"
  # FSx refuses the file system delete while a child volume is CREATING, so let it settle first.
  if [ -n "${CHILD_VOLUME_ID:-}" ]; then
    local child_deadline=$((SECONDS + 900))
    while [ ${SECONDS} -lt ${child_deadline} ] && [ "$(aws fsx describe-volumes \
      --volume-ids "${CHILD_VOLUME_ID}" --region "${REGION}" \
      --query 'Volumes[0].Lifecycle' --output text 2>/dev/null)" = "CREATING" ]; do
      sleep 15
    done
  fi
  for fsid in $(tagged_fs_ids); do
    echo "    deleting leftover FSx file system ${fsid}"
    aws fsx delete-file-system --file-system-id "${fsid}" --region "${REGION}" \
      --open-zfs-configuration 'Options=DELETE_CHILD_VOLUMES_AND_SNAPSHOTS' >/dev/null 2>&1
    if ! wait_fs_gone "${fsid}" 1200; then
      echo "    WARNING: FSx file system ${fsid} is still present after cleanup; it bills per hour, delete it by hand" >&2
    fi
    CLEANUP_FS_IDS="${CLEANUP_FS_IDS:-} ${fsid}"
  done
  for fsid in ${FS_ID_P1:-} ${CLEANUP_FS_IDS:-}; do
    if ! sweep_fs_backups "${fsid}" 600; then
      echo "    WARNING: an FSx backup of ${fsid} is still present after cleanup; it is billed, delete it by hand" >&2
    fi
  done
  if [ -f "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
      --stack-region "${REGION}" --yes >/dev/null 2>&1 &
    local sd_pid=$!
    local sd_deadline=$((SECONDS + 600))
    while kill -0 "${sd_pid}" 2>/dev/null && [ ${SECONDS} -lt ${sd_deadline} ]; do
      sleep 5
    done
    if kill -0 "${sd_pid}" 2>/dev/null; then
      echo "    WARNING: cdkd state destroy did not finish in 600s; stopped it" >&2
      kill "${sd_pid}" 2>/dev/null
    fi
    wait "${sd_pid}" 2>/dev/null
  fi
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

echo "==> Phase 1: deploy OpenZFS SINGLE_AZ_1 file system (this takes ~5-15 min)"
env -u CDKD_TEST_UPDATE -u CDKD_TEST_REMOVAL -u CDKD_TEST_MAINT_ALT -u CDKD_TEST_TP_REMOVAL -u CDKD_TEST_RECORDSIZE_CHANGE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

FS_ID_P1="$(output_value FileSystemId)"
DNS_OUT="$(output_value DnsName)"
ROOTVOL_OUT="$(output_value RootVolumeId)"
if [ -z "${FS_ID_P1}" ]; then
  echo "FAIL: FileSystemId output missing from cdkd state after Phase 1" >&2
  exit 1
fi
echo "    file system id: ${FS_ID_P1}"

read -r LIFECYCLE_P1 DEPLOY_TYPE_P1 CAPACITY_P1 THROUGHPUT_P1 DNS_AWS ROOTVOL_AWS <<EOF
$(aws fsx describe-file-systems --file-system-ids "${FS_ID_P1}" --region "${REGION}" \
  --query 'FileSystems[0].[Lifecycle,OpenZFSConfiguration.DeploymentType,StorageCapacity,OpenZFSConfiguration.ThroughputCapacity,DNSName,OpenZFSConfiguration.RootVolumeId]' \
  --output text)
EOF

if [ "${LIFECYCLE_P1}" != "AVAILABLE" ]; then
  echo "FAIL: Phase 1 expected Lifecycle AVAILABLE, got '${LIFECYCLE_P1}'" >&2
  exit 1
fi
if [ "${DEPLOY_TYPE_P1}" != "SINGLE_AZ_1" ] || [ "${CAPACITY_P1}" != "64" ]; then
  echo "FAIL: Phase 1 expected SINGLE_AZ_1/64, got '${DEPLOY_TYPE_P1}'/'${CAPACITY_P1}'" >&2
  exit 1
fi
if [ "${THROUGHPUT_P1}" != "64" ]; then
  echo "FAIL: Phase 1 expected ThroughputCapacity 64, got '${THROUGHPUT_P1}'" >&2
  exit 1
fi
echo "    file system is AVAILABLE (SINGLE_AZ_1, 64 GiB, 64 MB/s)"

if [ "${DNS_OUT}" != "${DNS_AWS}" ] || [ -z "${DNS_OUT}" ]; then
  echo "FAIL: DnsName output '${DNS_OUT}' does not match AWS DNSName '${DNS_AWS}'" >&2
  exit 1
fi
if [ "${ROOTVOL_OUT}" != "${ROOTVOL_AWS}" ] || [ -z "${ROOTVOL_OUT}" ]; then
  echo "FAIL: RootVolumeId output '${ROOTVOL_OUT}' does not match AWS RootVolumeId '${ROOTVOL_AWS}'" >&2
  exit 1
fi
echo "    Fn::GetAtt outputs match AWS (DNSName, RootVolumeId)"

ENV_TAG_P1="$(aws fsx describe-file-systems --file-system-ids "${FS_ID_P1}" --region "${REGION}" \
  --query "FileSystems[0].Tags[?Key=='env'].Value | [0]" --output text)"
DROPME_P1="$(aws fsx describe-file-systems --file-system-ids "${FS_ID_P1}" --region "${REGION}" \
  --query "FileSystems[0].Tags[?Key=='dropme'].Value | [0]" --output text)"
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

echo "==> Phase 2: re-deploy with CDKD_TEST_UPDATE=true (ThroughputCapacity 64->128, tag change + removal)"
PHASE2_LOG="$(mktemp)"
set +e
env -u CDKD_TEST_REMOVAL -u CDKD_TEST_MAINT_ALT -u CDKD_TEST_TP_REMOVAL -u CDKD_TEST_RECORDSIZE_CHANGE CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1 | tee "${PHASE2_LOG}"
PHASE2_RC=${PIPESTATUS[0]}
set -e
if [ "${PHASE2_RC}" -ne 0 ]; then
  if sed 's/\x1b\[[0-9;]*m//g' "${PHASE2_LOG}" | grep -qF "OpenZFSConfiguration.Options is immutable"; then
    echo "FAIL [phase 2]: adding OpenZFSConfiguration.Options was refused as immutable (issue #5431: it is a DeleteFileSystem option, CFn 'Update requires: No interruption')" >&2
  else
    echo "FAIL [phase 2]: deploy exited ${PHASE2_RC}" >&2
  fi
  exit 1
fi
if grep -qF "${REMOVAL_SENTINEL}" <<<"$(sed 's/\x1b\[[0-9;]*m//g' "${PHASE2_LOG}")"; then
  echo "FAIL [phase 2]: the #1160 removal warning fired on a deploy that removed no top-level property" >&2
  exit 1
fi

FS_ID_P2="$(output_value FileSystemId)"
if [ "${FS_ID_P1}" != "${FS_ID_P2}" ]; then
  echo "FAIL: file system was REPLACED (${FS_ID_P1} -> ${FS_ID_P2})" >&2
  exit 1
fi
echo "    file system identity preserved (${FS_ID_P2}) — in-place update"

THROUGHPUT_P2="$(aws fsx describe-file-systems --file-system-ids "${FS_ID_P2}" --region "${REGION}" \
  --query 'FileSystems[0].OpenZFSConfiguration.ThroughputCapacity' --output text)"
if [ "${THROUGHPUT_P2}" != "128" ]; then
  echo "FAIL: Phase 2 expected ThroughputCapacity 128, got '${THROUGHPUT_P2}'" >&2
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
echo "    update reached AWS (ThroughputCapacity 128, env=changed, dropme removed)"

echo "==> Phase 2.5: drift must be CLEAN immediately after a successful deploy"
DRIFT_OUT="$(mktemp)"
DRIFT_ERR="$(mktemp)"
set +e
node "${LOCAL_DIST}" drift "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --stack-region "${REGION}" --json >"${DRIFT_OUT}" 2>"${DRIFT_ERR}"
DRIFT_RC=$?
set -e

if [ "${DRIFT_RC}" -eq 2 ]; then
  echo "FAIL: cdkd drift errored (exit 2) — readCurrentState raised" >&2
  cat "${DRIFT_ERR}" >&2
  rm -f "${DRIFT_OUT}" "${DRIFT_ERR}"
  exit 1
fi
if [ "${DRIFT_RC}" -ne 0 ]; then
  echo "FAIL: phantom drift on an untouched file system (exit ${DRIFT_RC}) — the OpenZFSConfiguration reverse-map does not round-trip" >&2
  cat "${DRIFT_OUT}" >&2
  rm -f "${DRIFT_OUT}" "${DRIFT_ERR}"
  exit 1
fi
rm -f "${DRIFT_OUT}" "${DRIFT_ERR}"
echo "    no drift detected (OpenZFSConfiguration reverse-map round-trips cleanly)"

# Read observedProperties: an unsupported drift read also exits 0, and `properties` is only the
# template input.
OBSERVED_TP="$(node "${LOCAL_DIST}" state show "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --stack-region "${REGION}" --json 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);const r=j.state.resources;const k=Object.keys(r).find(x=>r[x].resourceType==="AWS::FSx::FileSystem");const o=(r[k]&&r[k].observedProperties&&r[k].observedProperties.OpenZFSConfiguration)||{};process.stdout.write(String(o.ThroughputCapacity===undefined?"":o.ThroughputCapacity))})')"
if [ "${OBSERVED_TP}" != "128" ]; then
  echo "FAIL: expected observedProperties.OpenZFSConfiguration.ThroughputCapacity 128 after Phase 2, got '${OBSERVED_TP}' — the OpenZFS reverse-map did not run or did not emit the block" >&2
  exit 1
fi
echo "    observedProperties carries the reverse-mapped OpenZFS block (readCurrentState ran)"

echo "==> Phase 2.6: an out-of-band root volume change is drift and its revert is refused (#8510)"
fs_observed_root_8510() {
  state_json | jq -r '[.state.resources[] | select(.resourceType=="AWS::FSx::FileSystem")][0].observedProperties.OpenZFSConfiguration.RootVolumeConfiguration
    | if . == null then "MISSING" else "\(.DataCompressionType)/\(.RecordSizeKiB)/clients=\([.NfsExports[]?.ClientConfigurations[]?] | length)/quotas=\(.UserAndGroupQuotas | length)" end'
}
wait_root_compression_8510() { # usage: wait_root_compression_8510 <type> [max-seconds, default 900]
  local deadline=$((SECONDS + ${2:-900})) got busy
  while :; do
    got="$(aws fsx describe-volumes --region "${REGION}" --volume-ids "${ROOTVOL_OUT}" \
      --query 'Volumes[0].OpenZFSConfiguration.DataCompressionType' --output text)" || return 1
    busy="$(aws fsx describe-volumes --region "${REGION}" --volume-ids "${ROOTVOL_OUT}" \
      --query 'Volumes[0].AdministrativeActions[].Status' --output text)" || return 1
    case " ${busy} " in
      *PENDING*|*IN_PROGRESS*) ;;
      *) [ "${got}" = "$1" ] && return 0 ;;
    esac
    [ "${SECONDS}" -lt "${deadline}" ] || { echo "    root volume compression '${got}', action statuses '${busy}', wanted '$1'" >&2; return 1; }
    sleep 15
  done
}
OBS_8510="$(fs_observed_root_8510)"
if [ "${OBS_8510}" != "LZ4/128/clients=2/quotas=2" ]; then
  echo "FAIL: observedProperties.OpenZFSConfiguration.RootVolumeConfiguration is '${OBS_8510}', expected LZ4/128/clients=2/quotas=2 (go-to-k/cdkd#8510: the root volume's settings were not read back as declared)" >&2
  exit 1
fi
aws fsx update-volume --region "${REGION}" --volume-id "${ROOTVOL_OUT}" \
  --open-zfs-configuration DataCompressionType=ZSTD >/dev/null
wait_root_compression_8510 ZSTD || { echo "FAIL: the out-of-band UpdateVolume to ZSTD did not complete (#8510)" >&2; exit 1; }
set +e
DRIFT_8510_OUT="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --stack-region "${REGION}" 2>&1)"
DRIFT_8510_RC=$?
set -e
if [ "${DRIFT_8510_RC}" -ne 1 ] || ! grep -q "DataCompressionType" <<<"${DRIFT_8510_OUT}"; then
  echo "FAIL: cdkd drift exited ${DRIFT_8510_RC} after the root volume went LZ4 -> ZSTD out of band, expected 1 naming DataCompressionType (#8510):" >&2
  printf '%s\n' "${DRIFT_8510_OUT}" >&2
  exit 1
fi
echo "    OK: an out-of-band root volume compression change is reported (#8510)"
set +e
REVERT_8510_OUT="$(node "${LOCAL_DIST}" drift "${STACK}" --revert --yes --state-bucket "${STATE_BUCKET}" --stack-region "${REGION}" 2>&1)"
REVERT_8510_RC=$?
set -e
if [ "${REVERT_8510_RC}" -eq 0 ] || ! grep -q "could not revert" <<<"${REVERT_8510_OUT}"; then
  echo "FAIL: cdkd drift --revert exited ${REVERT_8510_RC}, expected a non-zero exit refusing the RootVolumeConfiguration change (#8510):" >&2
  printf '%s\n' "${REVERT_8510_OUT}" >&2
  exit 1
fi
REVERTED_8510="$(aws fsx describe-volumes --region "${REGION}" --volume-ids "${ROOTVOL_OUT}" \
  --query 'Volumes[0].OpenZFSConfiguration.DataCompressionType' --output text)"
if [ "${REVERTED_8510}" != "ZSTD" ]; then
  echo "FAIL: root volume compression is '${REVERTED_8510}' after the refused revert, expected ZSTD untouched (#8510)" >&2
  exit 1
fi
echo "    OK: the revert is refused and the root volume is unchanged (#8510)"
ORIG_8510_STATE="$(mktemp)"
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${ORIG_8510_STATE}" >/dev/null \
  || { rm -f "${ORIG_8510_STATE}"; echo "FAIL: could not save the state before the pre-read baseline check (#8510)" >&2; exit 1; }
restore_8510_state() {
  aws s3 cp "${ORIG_8510_STATE}" "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null
}
SEEDED_8510="$(mktemp)"
jq '(.resources[] | select(.resourceType=="AWS::FSx::FileSystem") | .observedProperties.OpenZFSConfiguration) |= del(.RootVolumeConfiguration)' \
  "${ORIG_8510_STATE}" > "${SEEDED_8510}" \
  || { rm -f "${SEEDED_8510}" "${ORIG_8510_STATE}"; echo "FAIL: could not build the pre-read baseline state (#8510)" >&2; exit 1; }
aws s3 cp "${SEEDED_8510}" "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null \
  || { rm -f "${SEEDED_8510}"; restore_8510_state || true; rm -f "${ORIG_8510_STATE}"; echo "FAIL: could not upload the pre-read baseline state (#8510)" >&2; exit 1; }
rm -f "${SEEDED_8510}"
set +e
LEGACY_8510_OUT="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --stack-region "${REGION}" 2>&1)"
LEGACY_8510_RC=$?
set -e
restore_8510_state || { rm -f "${ORIG_8510_STATE}"; echo "FAIL: could not restore the state after the pre-read baseline check (#8510)" >&2; exit 1; }
rm -f "${ORIG_8510_STATE}"
if [ "${LEGACY_8510_RC}" -ne 1 ] || ! grep -q "DataCompressionType" <<<"${LEGACY_8510_OUT}"; then
  echo "FAIL: cdkd drift exited ${LEGACY_8510_RC} on a baseline without RootVolumeConfiguration while the root volume holds ZSTD against a declared LZ4, expected 1 naming DataCompressionType (#8510: the pre-read baseline was not completed from the template):" >&2
  printf '%s\n' "${LEGACY_8510_OUT}" >&2
  exit 1
fi
echo "    OK: a pre-read baseline is completed from the declared settings (#8510)"
aws fsx update-volume --region "${REGION}" --volume-id "${ROOTVOL_OUT}" \
  --open-zfs-configuration DataCompressionType=LZ4 >/dev/null
wait_root_compression_8510 LZ4 || { echo "FAIL: restoring the root volume to LZ4 did not complete (#8510)" >&2; exit 1; }
set +e
CLEAN_8510_OUT="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --stack-region "${REGION}" 2>&1)"
CLEAN_8510_RC=$?
set -e
if [ "${CLEAN_8510_RC}" -ne 0 ]; then
  echo "FAIL: cdkd drift exited ${CLEAN_8510_RC} after the root volume was restored to LZ4, expected 0 (#8510):" >&2
  printf '%s\n' "${CLEAN_8510_OUT}" >&2
  exit 1
fi
echo "    OK: drift is clean once the root volume is restored (#8510)"

echo "==> Phase 2b: re-deploy with CDKD_TEST_REMOVAL=true (StorageCapacity / StorageType / NetworkType dropped, maintenance window added)"
read -r CAPACITY_P2 STORAGE_TYPE_P2 NETWORK_TYPE_P2 MAINT_P2 <<EOF
$(aws fsx describe-file-systems --file-system-ids "${FS_ID_P2}" --region "${REGION}" \
  --query 'FileSystems[0].[StorageCapacity,StorageType,NetworkType,OpenZFSConfiguration.WeeklyMaintenanceStartTime]' \
  --output text)
EOF
if [ "${CAPACITY_P2}" != "64" ] || [ "${STORAGE_TYPE_P2}" != "SSD" ] || [ "${NETWORK_TYPE_P2}" != "IPV4" ]; then
  echo "FAIL [phase 2b]: expected the declared 64 / SSD / IPV4 before the removal, got '${CAPACITY_P2}' / '${STORAGE_TYPE_P2}' / '${NETWORK_TYPE_P2}'" >&2
  exit 1
fi
MAINT_ALT=false
if [ "${MAINT_P2}" = "${MAINT_TARGET}" ]; then
  echo "    AWS already holds WeeklyMaintenanceStartTime ${MAINT_TARGET}; using ${MAINT_ALT_TARGET} so the companion change is real"
  MAINT_TARGET="${MAINT_ALT_TARGET}"
  MAINT_ALT=true
fi
PHASE2B_LOG="$(mktemp)"
set +e
env -u CDKD_TEST_TP_REMOVAL -u CDKD_TEST_RECORDSIZE_CHANGE CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true CDKD_TEST_MAINT_ALT="${MAINT_ALT}" node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1 | tee "${PHASE2B_LOG}"
PHASE2B_RC=${PIPESTATUS[0]}
set -e
if [ "${PHASE2B_RC}" -ne 0 ]; then
  echo "FAIL [phase 2b]: removing StorageCapacity / StorageType / NetworkType failed the deploy (exit ${PHASE2B_RC}); cdkd must leave them in place and warn" >&2
  exit 1
fi
PHASE2B_PLAIN="$(sed 's/\x1b\[[0-9;]*m//g' "${PHASE2B_LOG}")"
if ! grep -qF "${REMOVAL_NEEDLE}" <<<"${PHASE2B_PLAIN}"; then
  if grep -qF "${REMOVAL_SENTINEL}" <<<"${PHASE2B_PLAIN}"; then
    echo "FAIL [phase 2b]: the removal warning fired without the CloudFormation-keeps wording '${REMOVAL_NEEDLE}' -- the measured claim regressed in src/provisioning/providers/fsx-filesystem/shared.ts (CFN_KEEPS_TOP_LEVEL_ON_REMOVAL / cfnKeepsOnRemoval), or the wording drifted and this needle needs updating" >&2
  else
    echo "FAIL [phase 2b]: removing StorageCapacity / StorageType / NetworkType produced no warning (issue #1160: the removal was dropped silently)" >&2
  fi
  exit 1
fi
echo "    deploy warned that StorageCapacity, StorageType and NetworkType are left in place"

FS_ID_P2B="$(output_value FileSystemId)"
if [ "${FS_ID_P2}" != "${FS_ID_P2B}" ]; then
  echo "FAIL: file system was REPLACED in Phase 2b (${FS_ID_P2} -> ${FS_ID_P2B})" >&2
  exit 1
fi
read -r CAPACITY_P2B STORAGE_TYPE_P2B NETWORK_TYPE_P2B MAINT_P2B <<EOF
$(aws fsx describe-file-systems --file-system-ids "${FS_ID_P2B}" --region "${REGION}" \
  --query 'FileSystems[0].[StorageCapacity,StorageType,NetworkType,OpenZFSConfiguration.WeeklyMaintenanceStartTime]' \
  --output text)
EOF
if [ "${CAPACITY_P2B}" != "${CAPACITY_P2}" ] || [ "${STORAGE_TYPE_P2B}" != "${STORAGE_TYPE_P2}" ] \
  || [ "${NETWORK_TYPE_P2B}" != "${NETWORK_TYPE_P2}" ]; then
  echo "FAIL [phase 2b]: expected ${CAPACITY_P2} / ${STORAGE_TYPE_P2} / ${NETWORK_TYPE_P2} to stay (cdkd sends no reset), got '${CAPACITY_P2B}' / '${STORAGE_TYPE_P2B}' / '${NETWORK_TYPE_P2B}'" >&2
  exit 1
fi
if [ "${MAINT_P2B}" != "${MAINT_TARGET}" ]; then
  echo "FAIL [phase 2b]: expected the companion WeeklyMaintenanceStartTime ${MAINT_TARGET}, got '${MAINT_P2B}' (UpdateFileSystem did not apply)" >&2
  exit 1
fi
echo "    removals left in place (${CAPACITY_P2B} / ${STORAGE_TYPE_P2B} / ${NETWORK_TYPE_P2B}) beside an applied change (maintenance ${MAINT_P2B})"

echo "==> Phase 2c: re-deploy with CDKD_TEST_TP_REMOVAL=true (ThroughputCapacity dropped on SINGLE_AZ_1)"
TP_P2C_BEFORE="$(aws fsx describe-file-systems --file-system-ids "${FS_ID_P2B}" --region "${REGION}" \
  --query 'FileSystems[0].OpenZFSConfiguration.ThroughputCapacity' --output text)"
if [ "${TP_P2C_BEFORE}" != "128" ]; then
  echo "FAIL [phase 2c]: expected the declared ThroughputCapacity 128 before the removal, got '${TP_P2C_BEFORE}'" >&2
  exit 1
fi
PHASE2C_LOG="$(mktemp)"
set +e
env -u CDKD_TEST_RECORDSIZE_CHANGE CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true CDKD_TEST_MAINT_ALT="${MAINT_ALT}" CDKD_TEST_TP_REMOVAL=true \
  node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1 | tee "${PHASE2C_LOG}"
PHASE2C_RC=${PIPESTATUS[0]}
set -e
if [ "${PHASE2C_RC}" -ne 0 ]; then
  echo "FAIL [phase 2c]: removing ThroughputCapacity failed the deploy (exit ${PHASE2C_RC}); cdkd must leave it in place and warn" >&2
  exit 1
fi
PHASE2C_PLAIN="$(sed 's/\x1b\[[0-9;]*m//g' "${PHASE2C_LOG}")"
if grep -qF "${TP_OVERCLAIM_NEEDLE}" <<<"${PHASE2C_PLAIN}"; then
  echo "FAIL [phase 2c]: the warning claims CloudFormation keeps a removed ThroughputCapacity on SINGLE_AZ_1, a shape the CFn A/B on #1160 never measured -- the MULTI_AZ_1 gate in src/provisioning/providers/fsx-filesystem/shared.ts (CFN_KEEPS_ON_REMOVAL_FOR_SHAPE) regressed" >&2
  exit 1
fi
if ! grep -qF "${TP_REMOVAL_NEEDLE}" <<<"${PHASE2C_PLAIN}"; then
  if grep -qF "${REMOVAL_SENTINEL}" <<<"${PHASE2C_PLAIN}"; then
    echo "FAIL [phase 2c]: the removal warning fired without the expected wording '${TP_REMOVAL_NEEDLE}' -- the wording drifted and this needle needs updating" >&2
  else
    echo "FAIL [phase 2c]: removing ThroughputCapacity produced no warning (issue #1160: the removal was dropped silently)" >&2
  fi
  exit 1
fi
echo "    deploy warned that ThroughputCapacity is left in place, with no CloudFormation claim"

FS_ID_P2C="$(output_value FileSystemId)"
if [ "${FS_ID_P2B}" != "${FS_ID_P2C}" ]; then
  echo "FAIL: file system was REPLACED in Phase 2c (${FS_ID_P2B} -> ${FS_ID_P2C})" >&2
  exit 1
fi
TP_P2C_AFTER="$(aws fsx describe-file-systems --file-system-ids "${FS_ID_P2C}" --region "${REGION}" \
  --query 'FileSystems[0].OpenZFSConfiguration.ThroughputCapacity' --output text)"
if [ "${TP_P2C_AFTER}" != "${TP_P2C_BEFORE}" ]; then
  echo "FAIL [phase 2c]: expected ThroughputCapacity ${TP_P2C_BEFORE} to stay (cdkd sends no reset), got '${TP_P2C_AFTER}'" >&2
  exit 1
fi
echo "    ThroughputCapacity left in place (${TP_P2C_AFTER})"

echo "==> Phase 2e: RecordSizeKiB 128 -> 64 is a replacement, refused without --force-stateful-recreation (#7083)"
RS_P2E_BEFORE="$(aws fsx describe-volumes --volume-ids "${ROOTVOL_OUT}" --region "${REGION}" \
  --query 'Volumes[0].OpenZFSConfiguration.RecordSizeKiB' --output text)"
if [ "${RS_P2E_BEFORE}" != "128" ]; then
  echo "FAIL [phase 2e]: #7083 premise: expected the root volume's RecordSizeKiB 128 before the change, got '${RS_P2E_BEFORE}'" >&2
  exit 1
fi
P2E_DIFF_LOG="$(mktemp)"
# Only `--fail-on=destructive` prints the `will be replaced` line (and exits 1).
set +e
env -u CDKD_TEST_RECORDSIZE_CHANGE CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true CDKD_TEST_MAINT_ALT="${MAINT_ALT}" CDKD_TEST_TP_REMOVAL=true \
  CDKD_TEST_RECORDSIZE_CHANGE=true node "${LOCAL_DIST}" diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --fail-on=destructive </dev/null >"${P2E_DIFF_LOG}" 2>&1
P2E_DIFF_RC=$?
set -e
P2E_DIFF="$(sed 's/\x1b\[[0-9;]*m//g' "${P2E_DIFF_LOG}")"
if [ "${P2E_DIFF_RC}" -ne 1 ] \
  || ! grep -qE 'AWS::FSx::FileSystem .*Fs will be replaced' <<<"${P2E_DIFF}" \
  || ! grep -qF 'OpenZFSConfiguration' <<<"${P2E_DIFF}" \
  || ! grep -qF '[requires replacement]' <<<"${P2E_DIFF}"; then
  echo "FAIL [phase 2e]: #7083: cdkd diff --fail-on=destructive (exit ${P2E_DIFF_RC}, expected 1) does not show the file system replaced on a RecordSizeKiB change (CloudFormation replaces it). The diff output:" >&2
  sed 's/^/    /' <<<"${P2E_DIFF}" >&2
  exit 1
fi
P2E_LOG="$(mktemp)"
set +e
env -u CDKD_TEST_RECORDSIZE_CHANGE CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true CDKD_TEST_MAINT_ALT="${MAINT_ALT}" CDKD_TEST_TP_REMOVAL=true \
  CDKD_TEST_RECORDSIZE_CHANGE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1 | tee "${P2E_LOG}"
P2E_RC=${PIPESTATUS[0]}
set -e
P2E_PLAIN="$(sed 's/\x1b\[[0-9;]*m//g' "${P2E_LOG}")"
if grep -qF 'UpdateFileSystem cannot change it after creation' <<<"${P2E_PLAIN}"; then
  echo "FAIL [phase 2e]: #7083: the RecordSizeKiB change was sent as an in-place update (the provider refused it) instead of a planned replacement" >&2
  exit 1
fi
if [ "${P2E_RC}" -eq 0 ]; then
  echo "FAIL [phase 2e]: #7083: the RecordSizeKiB change deployed without --force-stateful-recreation (the stateful replacement gate did not refuse)" >&2
  exit 1
fi
if ! grep -qF 'Fs (AWS::FSx::FileSystem) requires replacement (immutable property changed: OpenZFSConfiguration)' <<<"${P2E_PLAIN}" \
  || ! grep -qF 'CloudFormation was measured replacing it on a OpenZFSConfiguration.RootVolumeConfiguration.RecordSizeKiB change' <<<"${P2E_PLAIN}" \
  || ! grep -qF -- '--force-stateful-recreation' <<<"${P2E_PLAIN}"; then
  echo "FAIL [phase 2e]: #7083: the deploy exited ${P2E_RC} without the stateful refusal naming Fs, OpenZFSConfiguration, the measured RecordSizeKiB change and --force-stateful-recreation" >&2
  exit 1
fi
FS_ID_P2E="$(output_value FileSystemId)"
RS_P2E_AFTER="$(aws fsx describe-volumes --volume-ids "${ROOTVOL_OUT}" --region "${REGION}" \
  --query 'Volumes[0].OpenZFSConfiguration.RecordSizeKiB' --output text)"
if [ "${FS_ID_P2E}" != "${FS_ID_P2C}" ] || [ "${RS_P2E_AFTER}" != "128" ]; then
  echo "FAIL [phase 2e]: #7083: the refused deploy changed the file system (id ${FS_ID_P2C} -> '${FS_ID_P2E}', RecordSizeKiB '${RS_P2E_AFTER}')" >&2
  exit 1
fi
echo "    diff shows the replacement; the deploy refused it; ${FS_ID_P2E} keeps RecordSizeKiB 128"

# Create the child volume with the CLI, not the stack, so the destroy cannot delete it first.
echo "==> Phase 2d: create child volume ${CHILD_VOLUME_NAME} under ${ROOTVOL_OUT}"
CHILD_VOLUME_ID="$(aws fsx create-volume --volume-type OPENZFS --name "${CHILD_VOLUME_NAME}" \
  --open-zfs-configuration "ParentVolumeId=${ROOTVOL_OUT}" \
  --tags "Key=${CLEANUP_TAG_KEY},Value=${CLEANUP_TAG_VALUE}" \
  --region "${REGION}" --query 'Volume.VolumeId' --output text)"
if [ -z "${CHILD_VOLUME_ID}" ] || [ "${CHILD_VOLUME_ID}" = "None" ]; then
  echo "FAIL [phase 2d]: create-volume returned no volume id" >&2
  exit 1
fi
CHILD_LIFECYCLE=""
CHILD_DEADLINE=$((SECONDS + 900))
while [ ${SECONDS} -lt ${CHILD_DEADLINE} ]; do
  CHILD_LIFECYCLE="$(aws fsx describe-volumes --volume-ids "${CHILD_VOLUME_ID}" --region "${REGION}" \
    --query 'Volumes[0].Lifecycle' --output text)"
  case "${CHILD_LIFECYCLE}" in AVAILABLE | FAILED | MISCONFIGURED) break ;; esac
  sleep 15
done
if [ "${CHILD_LIFECYCLE}" != "AVAILABLE" ]; then
  echo "FAIL [phase 2d]: child volume ${CHILD_VOLUME_ID} did not become AVAILABLE (last '${CHILD_LIFECYCLE}')" >&2
  exit 1
fi
echo "    child volume ${CHILD_VOLUME_ID} is AVAILABLE"

STACK_VOLUME_ID="$(output_value VolumeId)"
if [ -z "${STACK_VOLUME_ID}" ]; then
  echo "FAIL [phase 2d]: the stack recorded no VolumeId output (the Vol arm did not deploy)" >&2
  exit 1
fi
VOLUME_SNAPSHOT_ID="$(aws fsx create-snapshot --name cdkd_vol_snap --volume-id "${STACK_VOLUME_ID}" \
  --tags "Key=${CLEANUP_TAG_KEY},Value=${CLEANUP_TAG_VALUE}" \
  --region "${REGION}" --query 'Snapshot.SnapshotId' --output text)"
if [ -z "${VOLUME_SNAPSHOT_ID}" ] || [ "${VOLUME_SNAPSHOT_ID}" = "None" ]; then
  echo "FAIL [phase 2d]: create-snapshot returned no snapshot id" >&2
  exit 1
fi
SNAP_LIFECYCLE=""
SNAP_DEADLINE=$((SECONDS + 900))
while [ ${SECONDS} -lt ${SNAP_DEADLINE} ]; do
  SNAP_LIFECYCLE="$(aws fsx describe-snapshots --snapshot-ids "${VOLUME_SNAPSHOT_ID}" --region "${REGION}" \
    --query 'Snapshots[0].Lifecycle' --output text)"
  case "${SNAP_LIFECYCLE}" in AVAILABLE) break ;; esac
  sleep 15
done
if [ "${SNAP_LIFECYCLE}" != "AVAILABLE" ]; then
  echo "FAIL [phase 2d]: snapshot ${VOLUME_SNAPSHOT_ID} of ${STACK_VOLUME_ID} did not become AVAILABLE (last '${SNAP_LIFECYCLE}')" >&2
  exit 1
fi
echo "    snapshot ${VOLUME_SNAPSHOT_ID} of stack volume ${STACK_VOLUME_ID} is AVAILABLE"

echo "==> Phase 3: destroy (FSx deletion takes a few minutes)"
DESTROY_LOG="$(mktemp)"
set +e
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force 2>&1 | tee "${DESTROY_LOG}"
DESTROY_RC=${PIPESTATUS[0]}
set -e
if [ "${DESTROY_RC}" -ne 0 ]; then
  if [ -n "${STACK_VOLUME_ID}" ] && ! gone_probe aws fsx describe-volumes --volume-ids "${STACK_VOLUME_ID}" --region "${REGION}"; then
    echo "FAIL [phase 3]: the stack volume ${STACK_VOLUME_ID} with snapshot ${VOLUME_SNAPSHOT_ID} is still present (go-to-k/cdkd#8241: DeleteVolume must carry the recorded OpenZFSConfiguration.Options)" >&2
  elif sed 's/\x1b\[[0-9;]*m//g' "${DESTROY_LOG}" | grep -qF "Failed to delete FSx FileSystem Fs: BadRequest"; then
    echo "FAIL [phase 3]: FSx refused to delete the file system with child volume ${CHILD_VOLUME_ID} present (issue #5431: DeleteFileSystem must carry the recorded OpenZFSConfiguration.Options)" >&2
  else
    echo "FAIL [phase 3]: destroy exited ${DESTROY_RC}" >&2
  fi
  exit 1
fi

assert_gone "FSx file system ${FS_ID_P2} still exists after destroy" aws fsx describe-file-systems --file-system-ids "${FS_ID_P2}" --region "${REGION}"
echo "    file system deleted (by id)"
assert_gone "child volume ${CHILD_VOLUME_ID} still exists after destroy" aws fsx describe-volumes --volume-ids "${CHILD_VOLUME_ID}" --region "${REGION}"
echo "    child volume deleted with it"
assert_gone "stack volume ${STACK_VOLUME_ID} still exists after destroy" aws fsx describe-volumes --volume-ids "${STACK_VOLUME_ID}" --region "${REGION}"
assert_gone "snapshot ${VOLUME_SNAPSHOT_ID} still exists after destroy" aws fsx describe-snapshots --snapshot-ids "${VOLUME_SNAPSHOT_ID}" --region "${REGION}"
echo "    stack volume and its snapshot deleted (go-to-k/cdkd#8241)"

if ! sweep_fs_backups "${FS_ID_P2}" 900; then
  echo "FAIL [phase 3]: an FSx backup of ${FS_ID_P2} is still present after the sweep" >&2
  exit 1
fi
echo "    no backup of ${FS_ID_P2} remains"

LEFTOVERS="$(tagged_fs_ids)"
if [ -n "${LEFTOVERS}" ]; then
  echo "FAIL: FSx file system(s) with tag ${CLEANUP_TAG_KEY}=${CLEANUP_TAG_VALUE} still exist after destroy: ${LEFTOVERS}" >&2
  exit 1
fi
echo "    no file system with the fixture tag remains"

assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    cdkd state removed"

echo "[verify] PASS — AWS::FSx::FileSystem OpenZFS variant: deploy + in-place update (incl. tag removal) + clean-drift + top-level removal + ThroughputCapacity removal (#1160) + volume delete with its snapshot (#8241) + destroy all passed"
