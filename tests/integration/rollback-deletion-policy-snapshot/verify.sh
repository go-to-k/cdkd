#!/usr/bin/env bash

set -euo pipefail

# The `aws` first-arg guard is required: a "command not found" error would match not-found and
# pass silently.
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

STACK="CdkdRollbackSnapshotExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
JOURNAL_KEY="cdkd/${STACK}/${REGION}/rollback-journal.json"
FIXTURE_TAG="rollback-deletion-policy-snapshot"
# Must stay a per-run mktemp: cleanup deletes EVERY snapshot of each volume id listed in it.
IDS_FILE="$(mktemp)"
DEPLOY_LOG="/tmp/cdkd-integ-rollback-deletion-policy-snapshot-deploy.log"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

# Every snapshot, not just tagged: Cloud Control deletes can take untagged ones. Volume ids are
# never reused.
all_snapshot_ids_for() {
  aws ec2 describe-snapshots --owner-ids self --region "${REGION}" \
    --filters "Name=volume-id,Values=$1" --query 'Snapshots[].SnapshotId' --output text
}

cleanup() {
  echo "==> Cleanup: dropping any leftover snapshots + volumes + state"
  set +eu
  # Sweep only recorded ids: a broad tag scan could delete a parallel session's snapshots.
  if [ -f "${IDS_FILE}" ]; then
    while read -r vol_id; do
      [ -n "${vol_id}" ] || continue
      if ! snap_ids=$(all_snapshot_ids_for "${vol_id}"); then
        echo "WARN: could not list snapshots of ${vol_id} — delete them by hand: aws ec2 describe-snapshots --owner-ids self --filters Name=volume-id,Values=${vol_id}" >&2
        continue
      fi
      [ "${snap_ids}" = "None" ] && snap_ids=""
      for snap_id in ${snap_ids}; do
        if ! aws ec2 delete-snapshot --snapshot-id "${snap_id}" --region "${REGION}" >/dev/null 2>&1; then
          echo "WARN: could not delete snapshot ${snap_id} of ${vol_id} — delete it by hand" >&2
        fi
      done
    done < "${IDS_FILE}"
  fi
  for vol_id in $(aws ec2 describe-volumes --region "${REGION}" \
    --filters "Name=tag:cdkd-integ,Values=${FIXTURE_TAG}" \
    --query 'Volumes[].VolumeId' --output text 2>/dev/null); do
    aws ec2 delete-volume --volume-id "${vol_id}" --region "${REGION}" >/dev/null 2>&1
  done
  if [ -x "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" --skip-final-snapshot --yes >/dev/null 2>&1
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    # Drop state unconditionally: a surviving state.json makes the next run skip creating the
    # volume.
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1
    # `state destroy` does not sweep the rollback journal; a leftover makes the next run resume a
    # stale plan.
    aws s3 rm "s3://${STATE_BUCKET}/${JOURNAL_KEY}" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
  fi
  if [ "${1:-}" != "pre" ]; then
    rm -f "${IDS_FILE}"
  fi
  rm -f "${DEPLOY_LOG}"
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
cleanup pre

echo "==> Phase 1: deploy (VolumeSnap succeeds, BadQueue fails -> rollback)"
set +e
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes > "${DEPLOY_LOG}" 2>&1
DEPLOY_RC=$?
set -e
cat "${DEPLOY_LOG}"
if [ "${DEPLOY_RC}" -eq 0 ]; then
  echo "FAIL: deploy succeeded — BadQueue was supposed to fail and trigger a rollback" >&2
  exit 1
fi

if grep -q 'Leaving VolumeSnap' "${DEPLOY_LOG}"; then
  echo "FAIL: the rolled-back CREATE was ORPHANED instead of snapshot-deleted (issue #1358 regression)" >&2
  exit 1
fi

VOL_ID=$(grep -oE 'Final snapshot snap-[0-9a-f]+ completed for VolumeSnap \(vol-[0-9a-f]+\)' "${DEPLOY_LOG}" \
  | grep -oE 'vol-[0-9a-f]+' | head -1)
SNAP_ID=$(grep -oE 'Final snapshot snap-[0-9a-f]+ completed for VolumeSnap' "${DEPLOY_LOG}" \
  | grep -oE 'snap-[0-9a-f]+' | head -1)
if [ -z "${VOL_ID}" ] || [ -z "${SNAP_ID}" ]; then
  echo "FAIL: no completed final snapshot reported for VolumeSnap — DeletionPolicy: Snapshot was not honored on the rollback delete" >&2
  exit 1
fi
printf '%s\n' "${VOL_ID}" > "${IDS_FILE}"
echo "    rollback reported ${SNAP_ID} for ${VOL_ID}"

SNAP_STATE=$(aws ec2 describe-snapshots --snapshot-ids "${SNAP_ID}" \
  --region "${REGION}" --query 'Snapshots[0].State' --output text)
if [ "${SNAP_STATE}" != "completed" ]; then
  echo "FAIL: final snapshot ${SNAP_ID} not completed (state=${SNAP_STATE}) — the rollback must wait for completion before deleting" >&2
  exit 1
fi
SNAP_SOURCE=$(aws ec2 describe-snapshots --snapshot-ids "${SNAP_ID}" \
  --region "${REGION}" --query 'Snapshots[0].VolumeId' --output text)
if [ "${SNAP_SOURCE}" != "${VOL_ID}" ]; then
  echo "FAIL: final snapshot ${SNAP_ID} sources ${SNAP_SOURCE}, expected ${VOL_ID}" >&2
  exit 1
fi

if grep -q 'Rollback failed for VolumeSnap' "${DEPLOY_LOG}"; then
  echo "FAIL: cdkd reported a failed rollback for VolumeSnap — the snapshot-then-delete did not complete" >&2
  exit 1
fi

# EBS DeleteVolume is asynchronous and `deleting` volumes are still described, so poll.
VOLUME_GONE=no
for _ in $(seq 1 60); do
  if gone_probe aws ec2 describe-volumes --volume-ids "${VOL_ID}" --region "${REGION}"; then
    VOLUME_GONE=yes
    break
  fi
  sleep 10
done
if [ "${VOLUME_GONE}" != "yes" ]; then
  echo "FAIL: rolled-back VolumeSnap ${VOL_ID} still exists in AWS after 10 minutes" >&2
  exit 1
fi

REMAINING=$(aws ec2 describe-volumes --region "${REGION}" \
  --filters "Name=tag:cdkd-integ,Values=${FIXTURE_TAG}" \
  --query "Volumes[?State!='deleting' && State!='deleted'].VolumeId" --output text)
if [ -n "${REMAINING}" ]; then
  echo "FAIL: fixture-tagged volume(s) still present after the rollback: ${REMAINING}" >&2
  exit 1
fi

# Check Cloud Control's DELETE requests: its stray snapshot is too rare for snapshot absence to
# prove EC2 DeleteVolume ran.
if ! CC_DELETES=$(aws cloudcontrol list-resource-requests --region "${REGION}" \
  --resource-request-status-filter Operations=DELETE \
  --query "ResourceRequestStatusSummaries[?Identifier=='${VOL_ID}'].RequestToken" --output text); then
  echo "FAIL: could not list Cloud Control DELETE requests to check the route" >&2
  exit 1
fi
# `|| true`: zero matches (the PASS case) makes grep exit 1, which aborts under pipefail.
CC_DELETE_COUNT=$(printf '%s' "${CC_DELETES}" \
  | { grep -oE '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' || true; } \
  | wc -l | tr -d ' ')
if [ "${CC_DELETE_COUNT}" != "0" ]; then
  echo "FAIL: ${VOL_ID} was deleted through Cloud Control (${CC_DELETE_COUNT} DeleteResource request(s)) — expected EC2 DeleteVolume (issue #3455)" >&2
  exit 1
fi
ALL_SNAPS=$(all_snapshot_ids_for "${VOL_ID}")
if [ "${ALL_SNAPS}" != "${SNAP_ID}" ]; then
  echo "FAIL: snapshots of ${VOL_ID} are '${ALL_SNAPS}', expected only cdkd's ${SNAP_ID} (a stray snapshot cdkd did not take — issue #3455)" >&2
  exit 1
fi

# state.json may legitimately survive a clean rollback; only the VolumeSnap entry must be gone.
if gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"; then
  echo "    state file absent (nothing left to record)"
else
  STATE_JSON=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)
  # A missing resource map must not read as "gone": jq 1.8 answers `has` on null with false.
  HAS_SNAP="$(jq -r '.resources | if type == "object" then has("VolumeSnap") else "unreadable" end' <<<"${STATE_JSON}" 2>/dev/null || true)"
  case "${HAS_SNAP}" in
    false) ;;
    true)
      echo "FAIL: VolumeSnap is still recorded in cdkd state after the rollback" >&2
      exit 1
      ;;
    *)
      echo "FAIL: the kept state has no readable resource map ('${HAS_SNAP}')" >&2
      exit 1
      ;;
  esac
  echo "    state file kept for the failed resource; VolumeSnap record removed"
fi

echo "    rollback path OK: ${SNAP_ID} completed, ${VOL_ID} deleted, state clean"

echo "==> Phase 3: deleting the final snapshot (test artifact)"
aws ec2 delete-snapshot --snapshot-id "${SNAP_ID}" --region "${REGION}"
assert_gone "final snapshot ${SNAP_ID} still present after artifact cleanup" \
  aws ec2 describe-snapshots --snapshot-ids "${SNAP_ID}" --region "${REGION}"
rm -f "${IDS_FILE}"

echo "PASS: DeletionPolicy: Snapshot honored on a rolled-back CREATE (snapshot then delete, not orphan), zero orphans"
