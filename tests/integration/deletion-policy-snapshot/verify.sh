#!/usr/bin/env bash

set -euo pipefail

# The `aws` guard matters: a shifted arg would run a missing command, whose "command not found"
# reads as gone.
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

STACK="CdkdDeletionPolicySnapshotExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
IDS_FILE="/tmp/cdkd-integ-deletion-policy-snapshot-ids"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

# A probe failure must return 1, never read as "no snapshot". An empty result is the literal
# `None` from `--query`.
snapshot_id_for() {
  local id
  id=$(aws ec2 describe-snapshots --owner-ids self --region "${REGION}" \
    --filters "Name=volume-id,Values=$1" "Name=tag-key,Values=cdkd:final-snapshot-of" \
    --query 'Snapshots[0].SnapshotId' --output text) || return 1
  if [ "${id}" = "None" ]; then id=""; fi
  printf '%s' "${id}"
}

snapshot_ids_for() {
  aws ec2 describe-snapshots --owner-ids self --region "${REGION}" \
    --filters "Name=volume-id,Values=$1" "Name=tag-key,Values=cdkd:final-snapshot-of" \
    --query 'Snapshots[].SnapshotId' --output text | tr '\t' '\n'
}

cleanup() {
  echo "==> Cleanup: dropping any leftover snapshots + volumes + state"
  set +eu
  # Sweep only recorded volume ids, never a broad tag scan: a parallel session's snapshots must
  # survive.
  if [ -f "${IDS_FILE}" ]; then
    while read -r vol_id; do
      [ -n "${vol_id}" ] || continue
      for snap_id in $(snapshot_ids_for "${vol_id}"); do
        [ "${snap_id}" = "None" ] && continue
        aws ec2 delete-snapshot --snapshot-id "${snap_id}" --region "${REGION}" >/dev/null 2>&1
      done
    done < "${IDS_FILE}"
  fi
  for tag in deletion-policy-snapshot-keep deletion-policy-snapshot-remove; do
    for vol_id in $(aws ec2 describe-volumes --region "${REGION}" \
      --filters "Name=tag:cdkd-integ,Values=${tag}" \
      --query 'Volumes[].VolumeId' --output text 2>/dev/null); do
      aws ec2 delete-volume --volume-id "${vol_id}" --region "${REGION}" >/dev/null 2>&1
    done
  done
  if [ -x "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" --skip-final-snapshot --yes >/dev/null 2>&1
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
  fi
  rm -f "${IDS_FILE}"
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

echo "==> Phase 1: deploy (two Snapshot-policy volumes)"
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

# `delete-volume` is async: exclude `deleting`/`deleted`, or a pre-run leftover can be picked.
VOL_KEEP_ID=$(aws ec2 describe-volumes --region "${REGION}" \
  --filters "Name=tag:cdkd-integ,Values=deletion-policy-snapshot-keep" \
  --query "Volumes[?State!='deleting' && State!='deleted'].VolumeId | [0]" --output text)
VOL_REMOVE_ID=$(aws ec2 describe-volumes --region "${REGION}" \
  --filters "Name=tag:cdkd-integ,Values=deletion-policy-snapshot-remove" \
  --query "Volumes[?State!='deleting' && State!='deleted'].VolumeId | [0]" --output text)
if [ -z "${VOL_KEEP_ID}" ] || [ "${VOL_KEEP_ID}" = "None" ] || \
   [ -z "${VOL_REMOVE_ID}" ] || [ "${VOL_REMOVE_ID}" = "None" ]; then
  echo "FAIL: deployed volumes not found (keep=${VOL_KEEP_ID}, remove=${VOL_REMOVE_ID})" >&2
  exit 1
fi
printf '%s\n%s\n' "${VOL_KEEP_ID}" "${VOL_REMOVE_ID}" > "${IDS_FILE}"
echo "    VolumeKeep=${VOL_KEEP_ID} VolumeRemove=${VOL_REMOVE_ID}"

echo "==> Phase 2: redeploy with VolumeRemove dropped (engine DELETE path)"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

assert_gone "VolumeRemove still exists after template-removal redeploy" \
  aws ec2 describe-volumes --volume-ids "${VOL_REMOVE_ID}" --region "${REGION}"

SNAP_REMOVE_ID=$(snapshot_id_for "${VOL_REMOVE_ID}")
if [ -z "${SNAP_REMOVE_ID}" ]; then
  echo "FAIL: no final snapshot created for removed volume ${VOL_REMOVE_ID} (DeletionPolicy: Snapshot ignored on the engine DELETE path)" >&2
  exit 1
fi
SNAP_REMOVE_STATE=$(aws ec2 describe-snapshots --snapshot-ids "${SNAP_REMOVE_ID}" \
  --region "${REGION}" --query 'Snapshots[0].State' --output text)
if [ "${SNAP_REMOVE_STATE}" != "completed" ]; then
  echo "FAIL: final snapshot ${SNAP_REMOVE_ID} not completed (state=${SNAP_REMOVE_STATE}) — the engine must wait for completion before deleting" >&2
  exit 1
fi
echo "    engine path OK: ${SNAP_REMOVE_ID} completed for ${VOL_REMOVE_ID}"

echo "==> Phase 2b: redeploy with VolumeKeep in another AZ (replacement path)"
CDKD_TEST_UPDATE=true CDKD_TEST_REPLACE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force-stateful-recreation \
  --yes

VOL_KEEP_NEW_ID=$(aws ec2 describe-volumes --region "${REGION}" \
  --filters "Name=tag:cdkd-integ,Values=deletion-policy-snapshot-keep" \
  --query "Volumes[?VolumeId!='${VOL_KEEP_ID}' && State!='deleting' && State!='deleted'].VolumeId | [0]" \
  --output text)
if [ -z "${VOL_KEEP_NEW_ID}" ] || [ "${VOL_KEEP_NEW_ID}" = "None" ]; then
  echo "FAIL: no replacement volume found after the AZ flip — the immutable AvailabilityZone change was not classified as a replacement (issue #1356)" >&2
  exit 1
fi
printf '%s\n' "${VOL_KEEP_NEW_ID}" >> "${IDS_FILE}"

assert_gone "old VolumeKeep ${VOL_KEEP_ID} still exists after the replacement" \
  aws ec2 describe-volumes --volume-ids "${VOL_KEEP_ID}" --region "${REGION}"

SNAP_REPLACE_ID=$(snapshot_id_for "${VOL_KEEP_ID}")
if [ -z "${SNAP_REPLACE_ID}" ]; then
  echo "FAIL: no final snapshot created for replaced volume ${VOL_KEEP_ID} (UpdateReplacePolicy: Snapshot ignored at the replacement delete site)" >&2
  exit 1
fi
SNAP_REPLACE_STATE=$(aws ec2 describe-snapshots --snapshot-ids "${SNAP_REPLACE_ID}" \
  --region "${REGION}" --query 'Snapshots[0].State' --output text)
if [ "${SNAP_REPLACE_STATE}" != "completed" ]; then
  echo "FAIL: final snapshot ${SNAP_REPLACE_ID} not completed (state=${SNAP_REPLACE_STATE}) — the engine must wait for completion before deleting" >&2
  exit 1
fi

# cdkd resolves Fn::GetAZs as the available zone names sorted, so index 1 is the second
# alphabetically.
EXPECTED_NEW_AZ=$(aws ec2 describe-availability-zones --region "${REGION}" \
  --filters "Name=region-name,Values=${REGION}" "Name=state,Values=available" \
  --query "sort(AvailabilityZones[].ZoneName)[1]" --output text)
NEW_VOL_AZ=$(aws ec2 describe-volumes --volume-ids "${VOL_KEEP_NEW_ID}" \
  --region "${REGION}" --query 'Volumes[0].AvailabilityZone' --output text)
if [ "${NEW_VOL_AZ}" != "${EXPECTED_NEW_AZ}" ]; then
  echo "FAIL: replacement volume ${VOL_KEEP_NEW_ID} is in ${NEW_VOL_AZ}, expected ${EXPECTED_NEW_AZ}" >&2
  exit 1
fi
echo "    replacement path OK: ${SNAP_REPLACE_ID} completed for ${VOL_KEEP_ID}; new volume ${VOL_KEEP_NEW_ID} in ${NEW_VOL_AZ}"

echo "==> Phase 3a: pre-made completed cdkd-tagged snapshot of ${VOL_KEEP_NEW_ID}"
SNAP_STALE_ID=$(aws ec2 create-snapshot --volume-id "${VOL_KEEP_NEW_ID}" --region "${REGION}" \
  --description "cdkd integ: stale final snapshot stand-in (issue #6473)" \
  --tag-specifications "ResourceType=snapshot,Tags=[{Key=cdkd:final-snapshot-of,Value=${VOL_KEEP_NEW_ID}}]" \
  --query 'SnapshotId' --output text)
if [ -z "${SNAP_STALE_ID}" ] || [ "${SNAP_STALE_ID}" = "None" ]; then
  echo "FAIL: could not create the pre-made snapshot of ${VOL_KEEP_NEW_ID}" >&2
  exit 1
fi
aws ec2 wait snapshot-completed --snapshot-ids "${SNAP_STALE_ID}" --region "${REGION}"
SNAP_STALE_START=$(aws ec2 describe-snapshots --snapshot-ids "${SNAP_STALE_ID}" \
  --region "${REGION}" --query 'Snapshots[0].StartTime' --output text)
echo "    pre-made ${SNAP_STALE_ID} completed (started ${SNAP_STALE_START})"

echo "==> Phase 3: cdkd destroy (runner final-snapshot path)"
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force

assert_gone "VolumeKeep still exists after destroy" \
  aws ec2 describe-volumes --volume-ids "${VOL_KEEP_NEW_ID}" --region "${REGION}"

SNAP_KEEP_ID=$(aws ec2 describe-snapshots --owner-ids self --region "${REGION}" \
  --filters "Name=volume-id,Values=${VOL_KEEP_NEW_ID}" "Name=tag-key,Values=cdkd:final-snapshot-of" \
  --query "Snapshots[?SnapshotId!='${SNAP_STALE_ID}'].SnapshotId | [0]" --output text)
if [ "${SNAP_KEEP_ID}" = "None" ]; then SNAP_KEEP_ID=""; fi
if [ -z "${SNAP_KEEP_ID}" ]; then
  echo "FAIL: destroy took no NEW final snapshot of ${VOL_KEEP_NEW_ID}: it reused the older completed ${SNAP_STALE_ID} (issue #6473), or ignored DeletionPolicy: Snapshot on the destroy-runner path" >&2
  exit 1
fi
# `|| true` so a deleted snapshot reaches the FAIL line below.
SNAP_STALE_AFTER=$(aws ec2 describe-snapshots --snapshot-ids "${SNAP_STALE_ID}" \
  --region "${REGION}" \
  --query "Snapshots[0].[State,StartTime,Tags[?Key=='cdkd:final-snapshot-of'].Value | [0]]" \
  --output text 2>&1 || true)
if [ "${SNAP_STALE_AFTER}" != "$(printf 'completed\t%s\t%s' "${SNAP_STALE_START}" "${VOL_KEEP_NEW_ID}")" ]; then
  echo "FAIL: the pre-made snapshot ${SNAP_STALE_ID} changed across the destroy (now: ${SNAP_STALE_AFTER})" >&2
  exit 1
fi
echo "    stale-snapshot arm OK: new ${SNAP_KEEP_ID} taken, ${SNAP_STALE_ID} untouched"

SNAP_KEEP_STATE=$(aws ec2 describe-snapshots --snapshot-ids "${SNAP_KEEP_ID}" \
  --region "${REGION}" --query 'Snapshots[0].State' --output text)
if [ "${SNAP_KEEP_STATE}" != "completed" ]; then
  echo "FAIL: final snapshot ${SNAP_KEEP_ID} not completed (state=${SNAP_KEEP_STATE})" >&2
  exit 1
fi
echo "    runner path OK: ${SNAP_KEEP_ID} completed for ${VOL_KEEP_NEW_ID}"

if ! CC_DELETES=$(aws cloudcontrol list-resource-requests --region "${REGION}" \
  --resource-request-status-filter Operations=DELETE \
  --query 'ResourceRequestStatusSummaries[].Identifier' --output text); then
  echo "FAIL: could not list Cloud Control DELETE requests to check the route" >&2
  exit 1
fi
for vol in "${VOL_REMOVE_ID}" "${VOL_KEEP_ID}" "${VOL_KEEP_NEW_ID}"; do
  # No `-q`: an early grep exit SIGPIPEs upstream, and pipefail then reads the hit as a miss.
  if printf '%s\n' "${CC_DELETES}" | tr '\t' '\n' | grep -xF "${vol}" >/dev/null; then
    echo "FAIL: ${vol} was deleted through Cloud Control DeleteResource — expected EC2 DeleteVolume (issue #3455)" >&2
    exit 1
  fi
done
echo "    delete route OK: no Cloud Control DeleteResource for any of the three volumes"

assert_gone "state file still present after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

echo "==> Phase 4: deleting the four snapshots (test artifacts)"
# Delete all first, then assert: DescribeSnapshots is eventually consistent and `gone_probe` would
# hard-fail.
for snap in "${SNAP_REMOVE_ID}" "${SNAP_REPLACE_ID}" "${SNAP_KEEP_ID}" "${SNAP_STALE_ID}"; do
  aws ec2 delete-snapshot --snapshot-id "${snap}" --region "${REGION}"
done
for snap in "${SNAP_REMOVE_ID}" "${SNAP_REPLACE_ID}" "${SNAP_KEEP_ID}" "${SNAP_STALE_ID}"; do
  assert_gone "final snapshot ${snap} still present after artifact cleanup" \
    aws ec2 describe-snapshots --snapshot-ids "${snap}" --region "${REGION}"
done
rm -f "${IDS_FILE}"

echo "PASS: DeletionPolicy/UpdateReplacePolicy: Snapshot honored on all three delete paths (engine DELETE + replacement + runner), an older completed snapshot not reused, zero orphans"
