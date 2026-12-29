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

STACK="EfsStandaloneStack"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

REPL_SOURCE_ID=""
REPL_DEST_ID=""
REPL_DEST_TAG="${STACK}-replication-destination"
REPL_NOT_FOUND='not ?found|no ?such|does ?not ?exist|non ?existent|\(404'
replication_pairs() { (
  set +eu
  [ -n "${REPL_SOURCE_ID}${REPL_DEST_ID}" ] && echo "${REPL_SOURCE_ID:--} ${REPL_DEST_ID:--}"
  case "${STACK}" in
    Efs?*) ;;
    *) echo "    WARN: teardown sweep refused a stack scope outside Efs*: '${STACK:-<empty>}'" >&2
       exit 0 ;;
  esac
  for dest in $(aws efs describe-file-systems --region "${REGION}" \
    --query "FileSystems[?Tags[?Key=='Name' && Value=='${REPL_DEST_TAG}']].FileSystemId" \
    --output text 2>/dev/null); do
    [ "${dest}" = "${REPL_DEST_ID}" ] && continue # the recorded pair, listed above
    src=$(aws efs describe-replication-configurations --file-system-id "${dest}" --region "${REGION}" \
      --query 'Replications[0].SourceFileSystemId' --output text 2>/dev/null)
    case "${src}" in fs-?*) ;; *) src=- ;; esac
    echo "${src} ${dest}"
  done
) }
sweep_replication_config() { ( # usage: sweep_replication_config <source|-> <destination|->
  set +eu
  case "$1" in
    fs-?*) aws efs delete-replication-configuration --source-file-system-id "$1" \
             --region "${REGION}" >/dev/null 2>&1 ;;
    -) ;;
    *) echo "    WARN: teardown sweep refused a replication source outside fs-*: '$1'" >&2
       exit 0 ;;
  esac
  case "$2" in fs-?*) ;; *) exit 0 ;; esac
  for _ in $(seq 1 60); do
    out=$(aws efs describe-replication-configurations --file-system-id "$2" \
      --region "${REGION}" 2>&1)
    if [ $? -ne 0 ] && grep -qiE "${REPL_NOT_FOUND}" <<<"${out}"; then exit 0; fi
    sleep 15
  done
  echo "    WARN: the replication configuration to $2 was still tearing down after 15 minutes" >&2
) }
sweep_replication_destination() { ( # usage: sweep_replication_destination <destination|->
  set +eu
  case "$1" in
    fs-?*) ;;
    -) exit 0 ;;
    *) echo "    WARN: teardown sweep refused a replication destination outside fs-*: '$1'" >&2
       exit 0 ;;
  esac
  for _ in $(seq 1 20); do
    out=$(aws efs delete-file-system --file-system-id "$1" --region "${REGION}" 2>&1) && exit 0
    grep -qiE "${REPL_NOT_FOUND}" <<<"${out}" && exit 0
    sleep 15
  done
  echo "    WARN: replication destination $1 could not be deleted: ${out}" >&2
) }

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  local pairs pair_src pair_dest
  pairs=$(replication_pairs)
  while read -r pair_src pair_dest; do
    [ -n "${pair_src}" ] && sweep_replication_config "${pair_src}" "${pair_dest}"
  done <<<"${pairs}"
  local destroy_rc=1
  if [ -x "${LOCAL_DIST}" ] || [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" \
      --yes \
      --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" >/dev/null 2>&1
    destroy_rc=$?
  fi
  if [ -n "${STATE_BUCKET:-}" ] && [ "${destroy_rc}" -eq 0 ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  while read -r pair_src pair_dest; do
    [ -n "${pair_dest}" ] && sweep_replication_destination "${pair_dest}"
  done <<<"${pairs}"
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

check_member_baseline() { # usage: check_member_baseline <type> <key> <phase label> [env args...]
  local type="$1" key="$2" label="$3" report rc=0
  shift 3
  report=$(env "$@" node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json) || rc=$?
  if [ "${rc}" -gt 2 ] || ! jq -e . >/dev/null 2>&1 <<<"${report}"; then
    echo "FAIL: cdkd drift exited ${rc} without a JSON report after ${label}" >&2
    printf '%s\n' "${report}" >&2
    exit 1
  fi
  if ! jq -e --arg stack "${STACK}" --arg type "${type}" --arg key "${key}" '
    def member: .path == $key or (.path | startswith($key + ".")) or (.path | startswith($key + "["));
    [.[] | select(.stack == $stack)] as $reports |
    ($reports | length) == 1 and
    ([$reports[0].clean[], ($reports[0].drifted // [])[] | select(.type == $type)] | length) >= 1 and
    ([($reports[0].drifted // [])[] | select(.type == $type) | .changes[] | select(member)] | length) == 0 and
    ([($reports[0].notCompared // [])[] | select(.type == $type)] | length) == 0
  ' <<<"${report}" >/dev/null; then
    echo "FAIL: ${type} ${key} is drifted, or a ${type} is not compared, after ${label} (#6609)" >&2
    printf '%s\n' "${report}" >&2
    exit 1
  fi
  echo "    OK: every ${type} ${key} is drift-clean after ${label} (#6609)"
}

state_json() { aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -; }
state_lids() { # usage: state_lids <resourceType> -- every logical id of that type
  state_json | jq -r --arg t "$1" '.resources | to_entries[] | select(.value.resourceType == $t) | .key'
}
state_field() { # usage: state_field <logical-id> <jq path into the record>
  state_json | jq -r --arg l "$1" ".resources[\$l] | $2"
}
# Drift cannot see a stale baseline while the live value equals the declared one, so read the
# baseline itself.
assert_observed_member() { # usage: assert_observed_member <logical-id> <jq path into observedProperties> <live JSON, '' for none> <label>
  local recorded live
  recorded=$(state_json | jq -cS --arg l "$1" \
    ".resources[\$l].observedProperties as \$o | if \$o == null then \"<no baseline>\" else ((\$o | $2) // \"<absent>\") end") \
    || { echo "FAIL: cannot read the state record of $1 after $4" >&2; exit 1; }
  if [ -z "$3" ]; then live='"<absent>"'; else live=$(jq -cS . <<<"$3"); fi
  if [ "${recorded}" != "${live}" ]; then
    echo "FAIL: $1's recorded baseline $2 is not what AWS holds after $4 (#6609)" >&2
    echo "  recorded: ${recorded}" >&2
    echo "  live:     ${live}" >&2
    exit 1
  fi
  echo "    OK: $1's baseline $2 is the live value after $4 (#6609)"
}

# Sets EFS_LIVE_POLICY in this shell, not via $(), so its failure exit stops the run.
efs_live_policy() { # usage: efs_live_policy <file-system-id>
  local out
  if out=$(aws efs describe-file-system-policy --file-system-id "$1" --region "${REGION}" \
    --query Policy --output text 2>&1); then
    EFS_LIVE_POLICY="${out}"
  elif grep -q PolicyNotFound <<<"${out}"; then
    EFS_LIVE_POLICY=''
  else
    echo "FAIL: describe-file-system-policy $1: ${out}" >&2
    exit 1
  fi
}
check_fs_policy_record() { # usage: check_fs_policy_record <present|absent> <phase label>
  local lid
  lid=$(state_lids AWS::EFS::FileSystem | grep -vx ArchiveFs)
  [ -n "${lid}" ] || { echo "FAIL: no AWS::EFS::FileSystem in state after $2" >&2; exit 1; }
  efs_live_policy "$(state_field "${lid}" .physicalId)"
  if [ "$1" = present ] && [ -z "${EFS_LIVE_POLICY}" ]; then
    echo "FAIL: the file system holds no policy after $2" >&2; exit 1
  fi
  if [ "$1" = absent ] && [ -n "${EFS_LIVE_POLICY}" ]; then
    echo "FAIL: the file system still holds a policy after $2" >&2; exit 1
  fi
  assert_observed_member "${lid}" .FileSystemPolicy "${EFS_LIVE_POLICY}" "$2"
}

echo "==> Phase 1: deploy with the local binary"
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
if [ -z "${STATE}" ]; then
  echo "FAIL: no state file at s3://${STATE_BUCKET}/${STATE_KEY} after deploy" >&2
  exit 1
fi

FS_ID=$(echo "${STATE}" | jq -r '.outputs.FileSystemId // empty')
if [ -z "${FS_ID}" ]; then
  echo "FAIL: FileSystemId output missing from deploy state" >&2
  exit 1
fi
echo "    Using FileSystemId '${FS_ID}'"
archive_shape() {
  local mode policies
  mode="$(aws efs describe-file-systems --file-system-id "${ARCHIVE_FS_ID}" --region "${REGION}" \
    --query 'FileSystems[0].ThroughputMode' --output text)" || return 1
  policies="$(aws efs describe-lifecycle-configuration --file-system-id "${ARCHIVE_FS_ID}" --region "${REGION}" \
    --output json | jq -r '[.LifecyclePolicies[] | keys[]] | sort | join(",")')" || return 1
  echo "${mode} ${policies}"
}
ARCHIVE_FS_ID=$(echo "${STATE}" | jq -r '.outputs.ArchiveFileSystemId // empty')
ARCHIVE_P1="$(archive_shape)"
if [ "${ARCHIVE_P1}" != "elastic TransitionToArchive,TransitionToIA" ]; then
  echo "FAIL: premise: the archive file system '${ARCHIVE_FS_ID}' reads '${ARCHIVE_P1}'" >&2
  exit 1
fi

BACKUP_STATUS=$(aws efs describe-backup-policy \
  --file-system-id "${FS_ID}" --region "${REGION}" \
  --query 'BackupPolicy.Status' --output text)
if [ "${BACKUP_STATUS}" != "ENABLED" ]; then
  echo "FAIL: BackupPolicy.Status is '${BACKUP_STATUS}', expected 'ENABLED' (PutBackupPolicy silent-drop NOT closed)" >&2
  exit 1
fi
echo "    OK: BackupPolicy.Status == ENABLED (PutBackupPolicy wired)"

LIFECYCLE_TIA=$(aws efs describe-lifecycle-configuration \
  --file-system-id "${FS_ID}" --region "${REGION}" \
  --query 'LifecyclePolicies[?TransitionToIA!=`null`].TransitionToIA | [0]' \
  --output text)
if [ "${LIFECYCLE_TIA}" != "AFTER_30_DAYS" ]; then
  echo "FAIL: LifecyclePolicies TransitionToIA is '${LIFECYCLE_TIA}', expected 'AFTER_30_DAYS' (PutLifecycleConfiguration silent-drop NOT closed)" >&2
  exit 1
fi
echo "    OK: LifecyclePolicies TransitionToIA == AFTER_30_DAYS (PutLifecycleConfiguration wired)"

PROTECTION=$(aws efs describe-file-systems \
  --file-system-id "${FS_ID}" --region "${REGION}" \
  --query 'FileSystems[0].FileSystemProtection.ReplicationOverwriteProtection' \
  --output text)
if [ "${PROTECTION}" != "DISABLED" ]; then
  echo "FAIL: ReplicationOverwriteProtection is '${PROTECTION}', expected 'DISABLED' (UpdateFileSystemProtection silent-drop NOT closed)" >&2
  exit 1
fi
echo "    OK: ReplicationOverwriteProtection == DISABLED (UpdateFileSystemProtection wired)"

POLICY_JSON=$(aws efs describe-file-system-policy \
  --file-system-id "${FS_ID}" --region "${REGION}" \
  --query 'Policy' --output text)
if [ -z "${POLICY_JSON}" ]; then
  echo "FAIL: no FileSystemPolicy attached (PutFileSystemPolicy silent-drop NOT closed)" >&2
  exit 1
fi
HAS_STATEMENT=$(echo "${POLICY_JSON}" | jq -r 'if has("Statement") then "yes" else "no" end' 2>/dev/null || echo "no")
HAS_CLIENTMOUNT=$(echo "${POLICY_JSON}" \
  | jq -r '[.Statement[]?.Action] | flatten | index("elasticfilesystem:ClientMount") != null' 2>/dev/null || echo "false")
if [ "${HAS_STATEMENT}" != "yes" ] || [ "${HAS_CLIENTMOUNT}" != "true" ]; then
  echo "FAIL: FileSystemPolicy present but missing expected ClientMount statement" >&2
  echo "${POLICY_JSON}" | jq . 2>/dev/null || echo "${POLICY_JSON}"
  exit 1
fi
echo "    OK: FileSystemPolicy attached with ClientMount statement (PutFileSystemPolicy wired)"

TM_P1=$(aws efs describe-file-systems \
  --file-system-id "${FS_ID}" --region "${REGION}" \
  --query 'FileSystems[0].ThroughputMode' --output text)
if [ "${TM_P1}" != "provisioned" ]; then
  echo "FAIL: baseline ThroughputMode is '${TM_P1}', expected 'provisioned'" >&2
  exit 1
fi
echo "    OK: baseline ThroughputMode == provisioned"

EXPECTED_MT_IP="10.0.0.100"
MT_ID=$(echo "${STATE}" | jq -r '.outputs.MountTargetId // empty')
if [ -z "${MT_ID}" ]; then
  echo "FAIL: MountTargetId output missing from deploy state" >&2
  exit 1
fi
MT_PROVISIONED_BY=$(echo "${STATE}" | jq -r '[.resources[] | select(.resourceType == "AWS::EFS::MountTarget")
  | .provisionedBy // "<absent>"] | join(" ")')
if [ "${MT_PROVISIONED_BY}" != "sdk" ]; then
  echo "FAIL: AWS::EFS::MountTarget routing layer is '${MT_PROVISIONED_BY}', expected 'sdk' (IpAddress / IpAddressType still route it to Cloud Control, #2762)" >&2
  exit 1
fi
echo "    OK: mount target provisioned by the SDK provider (#2762)"
MT_JSON=$(aws efs describe-mount-targets --mount-target-id "${MT_ID}" --region "${REGION}" \
  --query 'MountTargets[0]' --output json)
MT_IP=$(echo "${MT_JSON}" | jq -r '.IpAddress // empty')
MT_IPV6=$(echo "${MT_JSON}" | jq -r '.Ipv6Address // empty')
if [ "${MT_IP}" != "${EXPECTED_MT_IP}" ] || [ -z "${MT_IPV6}" ]; then
  echo "FAIL: mount target ${MT_ID} has IpAddress '${MT_IP}' / Ipv6Address '${MT_IPV6}', expected '${EXPECTED_MT_IP}' and an IPv6 address (DUAL_STACK) (#2762)" >&2
  echo "${MT_JSON}" >&2
  exit 1
fi
echo "    OK: mount target is DUAL_STACK at ${MT_IP} / ${MT_IPV6} (#2762)"

MT_IP_OUTPUT=$(echo "${STATE}" | jq -r '.outputs.MountTargetIpAddress // empty')
if [ "${MT_IP_OUTPUT}" != "${EXPECTED_MT_IP}" ]; then
  echo "FAIL: MountTargetIpAddress output is '${MT_IP_OUTPUT}', expected '${EXPECTED_MT_IP}' (Fn::GetAtt IpAddress, #2762)" >&2
  exit 1
fi
echo "    OK: Fn::GetAtt [MountTarget, IpAddress] == ${MT_IP_OUTPUT} (#2762)"

MT_LOGICAL_ID=$(echo "${STATE}" | jq -r '[.resources | to_entries[]
  | select(.value.resourceType == "AWS::EFS::MountTarget") | .key] | if length == 1 then .[0] else empty end')
set +e
DRIFT_JSON_OUT=$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --json 2>/dev/null)
DRIFT_RC=$?
set -e
MT_DRIFT_BUCKET=$(printf '%s' "${DRIFT_JSON_OUT}" | jq -r --arg id "${MT_LOGICAL_ID}" '[.. | objects | to_entries[]
  | select((.value | type) == "array") | .key as $bucket
  | .value[]? | objects | select(.logicalId == $id) | $bucket] | join(",")' 2>/dev/null || true)
if [ -z "${MT_LOGICAL_ID}" ] || [ "${MT_DRIFT_BUCKET}" != "clean" ]; then
  echo "FAIL: cdkd drift did not report mount target '${MT_LOGICAL_ID}' clean (bucket '${MT_DRIFT_BUCKET}', rc=${DRIFT_RC}) (#2762):" >&2
  printf '%s\n' "${DRIFT_JSON_OUT}" >&2
  exit 1
fi
echo "    OK: cdkd drift reported mount target ${MT_LOGICAL_ID} clean (#2762)"
check_member_baseline AWS::EFS::FileSystem FileSystemPolicy "Phase 1 (the policy put)"
check_fs_policy_record present "Phase 1 (the policy put)"

AP_ID=$(echo "${STATE}" | jq -r '.outputs.AccessPointId // empty')
if [ -z "${AP_ID}" ]; then
  echo "FAIL: AccessPointId output missing from deploy state" >&2
  exit 1
fi
fs_tag() {
  aws efs describe-file-systems --file-system-id "${FS_ID}" --region "${REGION}" --output json \
    | jq -r --arg k "$1" '[.FileSystems[0].Tags[]? | select(.Key == $k) | .Value] | .[0] // "<absent>"'
}
ap_tag() {
  aws efs describe-access-points --access-point-id "${AP_ID}" --region "${REGION}" --output json \
    | jq -r --arg k "$1" '[.AccessPoints[0].Tags[]? | select(.Key == $k) | .Value] | .[0] // "<absent>"'
}
FS_RETAG_P1=$(fs_tag cdkd-retag); FS_DROP_P1=$(fs_tag cdkd-drop)
AP_RETAG_P1=$(ap_tag cdkd-ap-retag); AP_DROP_P1=$(ap_tag cdkd-ap-drop)
if [ "${FS_RETAG_P1}" != "v1" ] || [ "${FS_DROP_P1}" != "x" ] \
  || [ "${AP_RETAG_P1}" != "v1" ] || [ "${AP_DROP_P1}" != "x" ]; then
  echo "FAIL: baseline tags wrong: file system cdkd-retag='${FS_RETAG_P1}' cdkd-drop='${FS_DROP_P1}', access point cdkd-ap-retag='${AP_RETAG_P1}' cdkd-ap-drop='${AP_DROP_P1}' (expected v1 / x / v1 / x)" >&2
  exit 1
fi
echo "    OK: baseline file system and access point tags applied on create"

echo "==> Phase 1a: re-deploy dropping only ProvisionedThroughputInMibps (must be refused)"
set +e
VALUE_REMOVED_OUT=$(CDKD_TEST_THROUGHPUT_VALUE_REMOVED=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes 2>&1)
VALUE_REMOVED_RC=$?
set -e
VALUE_REMOVED_OUT="$(printf '%s\n' "${VALUE_REMOVED_OUT}" | sed $'s/\x1b\\[[0-9;]*m//g')"
if [ "${VALUE_REMOVED_RC}" -eq 0 ]; then
  echo "FAIL: the deploy dropping only ProvisionedThroughputInMibps succeeded; CloudFormation rejects it (#5547):" >&2
  printf '%s\n' "${VALUE_REMOVED_OUT}" >&2
  exit 1
fi
# Here-string, not a pipe: under pipefail, grep -q's early exit can SIGPIPE the writer and fail a
# match.
if ! grep -qF 'Throughput value must be specified for provisioned throughput mode' \
  <<<"${VALUE_REMOVED_OUT}"; then
  echo "FAIL: the refused deploy did not name the missing throughput value (rc=${VALUE_REMOVED_RC}) (#5547):" >&2
  printf '%s\n' "${VALUE_REMOVED_OUT}" >&2
  exit 1
fi
TP_P1A=$(aws efs describe-file-systems --file-system-id "${FS_ID}" --region "${REGION}" \
  --query 'FileSystems[0].[ThroughputMode,ProvisionedThroughputInMibps]' --output text)
FS_REFUSED_P1A=$(fs_tag cdkd-refused); FS_RETAG_P1A=$(fs_tag cdkd-retag); FS_DROP_P1A=$(fs_tag cdkd-drop)
if [ "${TP_P1A}" != "$(printf 'provisioned\t1.0')" ] || [ "${FS_REFUSED_P1A}" != "<absent>" ] \
  || [ "${FS_RETAG_P1A}" != "v1" ] || [ "${FS_DROP_P1A}" != "x" ]; then
  echo "FAIL: the refused deploy changed the file system: throughput '${TP_P1A}', cdkd-refused '${FS_REFUSED_P1A}', cdkd-retag '${FS_RETAG_P1A}', cdkd-drop '${FS_DROP_P1A}' (expected provisioned 1.0 / <absent> / v1 / x) (#5547)" >&2
  exit 1
fi
echo "    OK: dropping only ProvisionedThroughputInMibps was refused before any change (#5547)"

echo "==> Phase 1b: re-deploy dropping ThroughputMode/ProvisionedThroughputInMibps (removal reset)"
CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

# Bounded retry so read-after-write lag cannot flake the run.
TM_P2=""
for _i in 1 2 3 4 5 6; do
  TM_P2=$(aws efs describe-file-systems \
    --file-system-id "${FS_ID}" --region "${REGION}" \
    --query 'FileSystems[0].ThroughputMode' --output text)
  [ "${TM_P2}" = "bursting" ] && break
  sleep 10
done
if [ "${TM_P2}" != "bursting" ]; then
  echo "FAIL: expected ThroughputMode=bursting after the removal redeploy (waited 60s), got '${TM_P2}' (removal silent-drop NOT closed)" >&2
  exit 1
fi
STATE_P2=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
FS_ID_P2=$(echo "${STATE_P2}" | jq -r '.outputs.FileSystemId // empty')
if [ "${FS_ID_P2}" != "${FS_ID}" ]; then
  echo "FAIL: FileSystem was REPLACED by the removal redeploy (${FS_ID} -> ${FS_ID_P2})" >&2
  exit 1
fi
echo "    OK: ThroughputMode reset to bursting in place (removal silent-drop closed)"
ARCHIVE_P2="$(archive_shape)"
if [ "${ARCHIVE_P2}" != "bursting TransitionToIA" ]; then
  echo "FAIL: the archive file system reads '${ARCHIVE_P2}' after dropping its archive policy and elastic throughput (#9586)" >&2
  exit 1
fi
echo "    OK: dropped the archive policy together with elastic throughput (#9586)"
MT_ID_P2=$(echo "${STATE_P2}" | jq -r '.outputs.MountTargetId // empty')
if [ "${MT_ID_P2}" != "${MT_ID}" ]; then
  echo "FAIL: MountTarget was REPLACED by the removal redeploy (${MT_ID} -> ${MT_ID_P2})" >&2
  exit 1
fi
echo "    OK: mount target ${MT_ID} kept across the redeploy"

FS_RETAG_P2=$(fs_tag cdkd-retag); FS_DROP_P2=$(fs_tag cdkd-drop)
if [ "${FS_RETAG_P2}" != "v2" ] || [ "${FS_DROP_P2}" != "<absent>" ]; then
  echo "FAIL: file system tags not updated in place: cdkd-retag='${FS_RETAG_P2}' (expected v2), cdkd-drop='${FS_DROP_P2}' (expected <absent>) (FileSystemTags update silent-drop NOT closed, #5464)" >&2
  exit 1
fi
echo "    OK: file system retagged in place (#5464)"

# PutBackupPolicy answers DISABLING first, so poll for the settled value.
BACKUP_P2=""
for _i in 1 2 3 4 5 6; do
  BACKUP_P2=$(aws efs describe-backup-policy --file-system-id "${FS_ID}" --region "${REGION}" \
    --query 'BackupPolicy.Status' --output text)
  [ "${BACKUP_P2}" = "DISABLED" ] && break
  if [ "${_i}" -lt 6 ]; then sleep 10; fi
done
if [ "${BACKUP_P2}" != "DISABLED" ]; then
  echo "FAIL: BackupPolicy.Status is '${BACKUP_P2}' after the removal redeploy (waited 60s), expected 'DISABLED' as CloudFormation resets it (removed BackupPolicy silent-drop NOT closed, #1160)" >&2
  exit 1
fi
echo "    OK: removed BackupPolicy reset to DISABLED (#1160)"
if ! gone_probe aws efs describe-file-system-policy --file-system-id "${FS_ID}" --region "${REGION}"; then
  echo "FAIL: FileSystemPolicy still attached after the removal redeploy; CloudFormation deletes it (removed FileSystemPolicy silent-drop NOT closed, #1160)" >&2
  exit 1
fi
echo "    OK: removed FileSystemPolicy deleted (#1160)"
PROTECTION_P2=$(aws efs describe-file-systems --file-system-id "${FS_ID}" --region "${REGION}" \
  --query 'FileSystems[0].FileSystemProtection.ReplicationOverwriteProtection' --output text)
if [ "${PROTECTION_P2}" != "ENABLED" ]; then
  echo "FAIL: ReplicationOverwriteProtection is '${PROTECTION_P2}' after the removal redeploy, expected 'ENABLED' as CloudFormation resets it (removed FileSystemProtection silent-drop NOT closed, #1160)" >&2
  exit 1
fi
echo "    OK: removed FileSystemProtection reset to ENABLED (#1160)"
check_member_baseline AWS::EFS::FileSystem FileSystemPolicy "Phase 1b (the policy delete)" CDKD_TEST_REMOVAL=true
check_fs_policy_record absent "Phase 1b (the policy delete)"

echo "==> Phase 1c: re-deploy retagging the access point"
set +e
CDKD_TEST_REMOVAL=true CDKD_TEST_AP_RETAG=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes
AP_DEPLOY_RC=$?
set -e
if [ "${AP_DEPLOY_RC}" -ne 0 ]; then
  echo "FAIL: the access-point retag deploy failed (rc=${AP_DEPLOY_RC}); an AccessPointTags-only change must apply in place (#5464)" >&2
  exit 1
fi
AP_RETAG_P3=$(ap_tag cdkd-ap-retag); AP_DROP_P3=$(ap_tag cdkd-ap-drop)
if [ "${AP_RETAG_P3}" != "v2" ] || [ "${AP_DROP_P3}" != "<absent>" ]; then
  echo "FAIL: access point tags not updated in place: cdkd-ap-retag='${AP_RETAG_P3}' (expected v2), cdkd-ap-drop='${AP_DROP_P3}' (expected <absent>) (#5464)" >&2
  exit 1
fi
STATE_P3=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
AP_ID_P3=$(echo "${STATE_P3}" | jq -r '.outputs.AccessPointId // empty')
if [ "${AP_ID_P3}" != "${AP_ID}" ]; then
  echo "FAIL: AccessPoint was REPLACED by the retag redeploy (${AP_ID} -> ${AP_ID_P3}) (#5464)" >&2
  exit 1
fi
echo "    OK: access point ${AP_ID} retagged in place (#5464)"

ap_tag_drift_paths() { # prints the AccessPoint's drifted paths, comma-joined
  local report rc=0
  report=$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json) || rc=$?
  # drift exits 0 (clean), 1 (drift) or 2 (comparison incomplete); each carries a report.
  if [ "${rc}" != "0" ] && [ "${rc}" != "1" ] && [ "${rc}" != "2" ]; then
    echo "FAIL: cdkd drift exited ${rc} (#6696): ${report}" >&2
    exit 1
  fi
  jq -r '[.[] | (.drifted // [])[] | select(.type == "AWS::EFS::AccessPoint") | .changes[].path] | join(",")' <<<"${report}" \
    || { echo "FAIL: unreadable drift report (#6696): ${report}" >&2; exit 1; }
}
AP_PATHS_BEFORE=$(ap_tag_drift_paths)
if [ -n "${AP_PATHS_BEFORE}" ]; then
  echo "FAIL: access point drifted before the out-of-band tag (paths: ${AP_PATHS_BEFORE}) (#6696)" >&2
  exit 1
fi
aws efs tag-resource --resource-id "${AP_ID}" --region "${REGION}" --tags Key=cdkdOutOfBand,Value=6696
AP_PATHS_AFTER=$(ap_tag_drift_paths)
case ",${AP_PATHS_AFTER}," in
  *,AccessPointTags*) echo "    OK: an out-of-band access point tag is reported as AccessPointTags drift (#6696)" ;;
  *) echo "FAIL: no AccessPointTags drift after an out-of-band tag (paths: '${AP_PATHS_AFTER}') (#6696)" >&2; exit 1 ;;
esac

# Replicate out of band: a declared ReplicationConfiguration would route the file system to Cloud
# Control.
echo "==> Phase 1d: replicate the file system out of band (it becomes a replication source)"
REPL_SOURCE_ID="${FS_ID}"
REPL_DEST_ID=$(aws efs create-replication-configuration --source-file-system-id "${FS_ID}" \
  --destinations "Region=${REGION}" --region "${REGION}" \
  --query 'Destinations[0].FileSystemId' --output text)
case "${REPL_DEST_ID}" in
  fs-?*) echo "    replication destination: ${REPL_DEST_ID}" ;;
  *) echo "FAIL: create-replication-configuration named no destination file system (got '${REPL_DEST_ID}') (#6806)" >&2
     exit 1 ;;
esac
aws efs tag-resource --resource-id "${REPL_DEST_ID}" --region "${REGION}" \
  --tags "Key=Name,Value=${REPL_DEST_TAG}" \
  || echo "    WARN: could not tag replication destination ${REPL_DEST_ID}; a killed run would leave it unattributed" >&2
REPL_STATUS=""
for _i in $(seq 1 120); do
  REPL_STATUS=$(aws efs describe-replication-configurations --file-system-id "${FS_ID}" --region "${REGION}" \
    --query "Replications[?SourceFileSystemId=='${FS_ID}'].Destinations[] | [?FileSystemId=='${REPL_DEST_ID}'].Status | [0]" \
    --output text)
  [ "${REPL_STATUS}" = "ENABLED" ] && break
  case "${REPL_STATUS}" in
    ERROR|PAUSED|PAUSING|DELETING)
      echo "FAIL: the replication to ${REPL_DEST_ID} is ${REPL_STATUS}, expected it to reach ENABLED (#6806)" >&2
      exit 1 ;;
  esac
  sleep 10
done
if [ "${REPL_STATUS}" != "ENABLED" ]; then
  echo "FAIL: the replication to ${REPL_DEST_ID} is '${REPL_STATUS}' after 20 minutes, expected ENABLED (#6806)" >&2
  exit 1
fi
echo "    OK: ${FS_ID} is the source of an ENABLED replication to ${REPL_DEST_ID}"

echo "==> Phase 2: destroy (the replication teardown takes about 6 minutes)"
set +e
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force
DESTROY_RC=$?
set -e
if [ "${DESTROY_RC}" -ne 0 ]; then
  echo "FAIL: destroy of the replication-source file system ${FS_ID} failed (rc=${DESTROY_RC}); cdkd must delete its replication configuration, wait out the teardown, then delete it (#6806)" >&2
  exit 1
fi

assert_gone "EFS FileSystem ${FS_ID} still exists after destroy" aws efs describe-file-systems --file-system-id "${FS_ID}" --region "${REGION}"
assert_gone "EFS FileSystem ${ARCHIVE_FS_ID} still exists after destroy" aws efs describe-file-systems --file-system-id "${ARCHIVE_FS_ID}" --region "${REGION}"
echo "    OK: both EFS FileSystems are gone"
assert_gone "the replication configuration to ${REPL_DEST_ID} still exists after destroy (#6806)" \
  aws efs describe-replication-configurations --file-system-id "${REPL_DEST_ID}" --region "${REGION}"
echo "    OK: the source's replication configuration is gone (#6806)"

echo "==> Phase 2a: delete the replication destination ${REPL_DEST_ID}"
DEST_DELETE_OUT=""
for _i in $(seq 1 8); do
  if DEST_DELETE_OUT=$(aws efs delete-file-system --file-system-id "${REPL_DEST_ID}" --region "${REGION}" 2>&1); then
    DEST_DELETE_OUT=""
    break
  fi
  if ! grep -q FileSystemInUse <<<"${DEST_DELETE_OUT}"; then
    echo "FAIL: delete-file-system of replication destination ${REPL_DEST_ID}: ${DEST_DELETE_OUT} (#6806)" >&2
    exit 1
  fi
  sleep 15
done
if [ -n "${DEST_DELETE_OUT}" ]; then
  echo "FAIL: replication destination ${REPL_DEST_ID} still refused its delete after 2 minutes: ${DEST_DELETE_OUT} (#6806)" >&2
  exit 1
fi
DEST_GONE=""
for _i in $(seq 1 24); do
  if gone_probe aws efs describe-file-systems --file-system-id "${REPL_DEST_ID}" --region "${REGION}"; then
    DEST_GONE=1
    break
  fi
  sleep 5
done
if [ -z "${DEST_GONE}" ]; then
  echo "FAIL: replication destination ${REPL_DEST_ID} still exists 2 minutes after its delete (#6806)" >&2
  exit 1
fi
echo "    OK: replication destination ${REPL_DEST_ID} is gone"
REPL_SOURCE_ID=""
REPL_DEST_ID=""

assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state file is gone"

echo ""
echo "==> efs-standalone test passed (EFS::FileSystem #609 backfill closed + #1160 removal resets + #2762 MountTarget addressing + #5464 retag in place + #6696 tag drift + #6806 replication-source destroy + clean destroy)"
