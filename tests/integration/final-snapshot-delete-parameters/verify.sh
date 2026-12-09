#!/usr/bin/env bash
# verify.sh -- cdkd write-only final-snapshot delete parameters integ (issue
# #7515). Cloud Control DeleteResource sends only the identifier, so the
# template's write-only FinalSnapshotName (ElastiCache serverless cache,
# MemoryDB cluster, Redshift Serverless namespace) and an RDS read replica's
# DeleteAutomatedBackups: false never reached the handler: no final snapshot
# was taken, and the replica's automated backups were removed.
# Phases: deploy -> remove one serverless cache from the template (the
# deploy's removal delete) -> destroy -> each final snapshot exists, the
# replica's automated backups are retained -> the cleanup deletes them.
# go-to-k/cdkd#7906: the replica's source is a Cloud Control-routed standalone
# instance under CloudFormation's default Snapshot policy; destroy refused it
# until it was handed to RDS, which takes cdkd's final snapshot
# (cdkd-fsdp-source-final-<timestamp>) and keeps its automated backups.

set -euo pipefail

# --- issue #1097 pattern 2: strict gone-probe helpers -----------------------
# A destroy/leak assertion must distinguish "not found" from any other probe
# failure (throttle, auth, network); a blind `if aws ...; then` reads ANY
# failure as "gone" and silently passes the leak check.
# gone_probe returns 0 when the probe fails with a not-found error (resource
# confirmed gone), 1 when the probe succeeds (resource still exists), and
# hard-FAILs the run on any other probe failure (undetermined result).
# The first-arg guard catches a forgotten assert_gone description: without it,
# `assert_gone aws ...` would exec `lambda get-function ...` and the shell's
# "command not found" error would match the signature -- a silent pass.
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
# ---------------------------------------------------------------------------
cd "$(dirname "$0")"
export AWS_PAGER=""

# Shared S3 VERSION-sweep helpers (issue #2096). The replica's source reads a
# generated master password through a secretsmanager dynamic reference, which
# the deploy resolves; the state bucket is VERSIONED, so the success path
# sweeps every version under the stack's prefix and asserts it.
. ../s3-versions.sh

STACK="CdkdFinalSnapshotDeleteParametersExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
# Everything this stack owns in the bucket: state.json, lock.json,
# rollback-journal.json and deployments/**.
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
P="cdkd-fsdp"
REMOVED_CACHE="${P}-removed"
CACHE="${P}-cache"
CLUSTER="${P}-cluster"
NAMESPACE="${P}-namespace"
SOURCE_DB="${P}-source"
REPLICA_DB="${P}-replica"
REMOVED_SNAP="${P}-removed-final"
CACHE_SNAP="${P}-cache-final"
CLUSTER_SNAP="${P}-cluster-final"
NAMESPACE_SNAP="${P}-namespace-final"
# cdkd's final-snapshot identifier for the source: <physical id>-final-<UTC ts>.
SOURCE_SNAP_PREFIX="${SOURCE_DB}-final-"
# Resolve the built CLI path without a `cd` into dist/ that fails cryptically
# (aborting under `set -e`) when dist/ is unbuilt -- the friendly guard below
# reports it instead. We are in the fixture dir, three levels below repo root.
LOCAL_DIST="${PWD}/../../../dist/cli.js"

# Poll (bounded) until a deleted snapshot's read answers not-found, so the
# stale-snapshot premises below do not see one still deleting. Best effort.
wait_snapshot_gone() { (
  set +eu
  for _ in $(seq 1 40); do
    out=$("$@" 2>&1) || { grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${out}" && return 0; }
    sleep 15
  done
) }

# A snapshot can only be deleted once it finished creating: wait for it to
# leave 'creating' (bounded), then delete it. Best effort (cleanup only).
delete_cache_snapshot() { (
  set +eu
  for _ in $(seq 1 60); do
    s=$(aws elasticache describe-serverless-cache-snapshots --serverless-cache-snapshot-name "$1" \
      --region "${REGION}" --query 'ServerlessCacheSnapshots[0].Status' --output text 2>&1)
    case "${s}" in *NotFound* | *"not found"*) return 0 ;; creating) sleep 15 ;; *) break ;; esac
  done
  aws elasticache delete-serverless-cache-snapshot --serverless-cache-snapshot-name "$1" \
    --region "${REGION}" >/dev/null 2>&1
  wait_snapshot_gone aws elasticache describe-serverless-cache-snapshots --serverless-cache-snapshot-name "$1" --region "${REGION}"
) }
delete_cluster_snapshot() { (
  set +eu
  for _ in $(seq 1 60); do
    s=$(aws memorydb describe-snapshots --snapshot-name "$1" --region "${REGION}" \
      --query 'Snapshots[0].Status' --output text 2>&1)
    case "${s}" in *NotFound* | *"not found"* | None) return 0 ;; creating) sleep 15 ;; *) break ;; esac
  done
  aws memorydb delete-snapshot --snapshot-name "$1" --region "${REGION}" >/dev/null 2>&1
  wait_snapshot_gone aws memorydb describe-snapshots --snapshot-name "$1" --region "${REGION}"
) }
delete_namespace_snapshot() { (
  set +eu
  for _ in $(seq 1 60); do
    s=$(aws redshift-serverless get-snapshot --snapshot-name "$1" --region "${REGION}" \
      --query 'snapshot.status' --output text 2>&1)
    case "${s}" in *NotFound* | *"not found"*) return 0 ;; CREATING) sleep 15 ;; *) break ;; esac
  done
  aws redshift-serverless delete-snapshot --snapshot-name "$1" --region "${REGION}" >/dev/null 2>&1
  wait_snapshot_gone aws redshift-serverless get-snapshot --snapshot-name "$1" --region "${REGION}"
) }
delete_retained_backups() { (
  set +eu
  for id in $(aws rds describe-db-instance-automated-backups --db-instance-identifier "$1" \
    --region "${REGION}" --query "DBInstanceAutomatedBackups[?Status=='retained'].DbiResourceId" \
    --output text 2>/dev/null); do
    aws rds delete-db-instance-automated-backup --dbi-resource-id "${id}" --region "${REGION}" >/dev/null 2>&1
  done
) }

# EVERY manual snapshot of the source (go-to-k/cdkd#7906), one id per line:
# cdkd's final snapshot, and any other (a Cloud Control handler's own would
# be one). rc != 0 when the listing fails. The instance may be gone: RDS
# still lists its manual snapshots by the instance identifier.
source_manual_snapshots() {
  aws rds describe-db-snapshots --db-instance-identifier "${SOURCE_DB}" --snapshot-type manual \
    --region "${REGION}" --output json | jq -r '.DBSnapshots[].DBSnapshotIdentifier'
}
delete_source_manual_snapshots() { (
  set +eu
  for snap in $(source_manual_snapshots 2>/dev/null); do
    aws rds wait db-snapshot-available --db-snapshot-identifier "${snap}" --region "${REGION}" >/dev/null 2>&1
    aws rds delete-db-snapshot --db-snapshot-identifier "${snap}" --region "${REGION}" >/dev/null 2>&1 \
      && echo "    cleanup: deleted the source's manual snapshot ${snap}"
    # RDS lists a snapshot still `deleting`: the stale / cleanup checks below
    # must not see it.
    aws rds wait db-snapshot-deleted --db-snapshot-identifier "${snap}" --region "${REGION}" >/dev/null 2>&1
  done
) }

# Best effort: the named resources a failed destroy can leave, deleted
# directly (no final snapshots), so a failed run stops billing.
delete_leftovers() { (
  set +eu
  for c in "${REMOVED_CACHE}" "${CACHE}"; do
    aws elasticache delete-serverless-cache --serverless-cache-name "${c}" --region "${REGION}" >/dev/null 2>&1
  done
  aws memorydb delete-cluster --cluster-name "${CLUSTER}" --region "${REGION}" >/dev/null 2>&1
  aws redshift-serverless delete-workgroup --workgroup-name "${P}-workgroup" --region "${REGION}" >/dev/null 2>&1
  for db in "${REPLICA_DB}" "${SOURCE_DB}"; do
    aws rds delete-db-instance --db-instance-identifier "${db}" --skip-final-snapshot \
      --delete-automated-backups --region "${REGION}" >/dev/null 2>&1
  done
  # The namespace delete is refused while its workgroup still exists: retry.
  for _ in $(seq 1 40); do
    out=$(aws redshift-serverless delete-namespace --namespace-name "${NAMESPACE}" --region "${REGION}" 2>&1) && break
    grep -q 'workgroup' <<<"${out}" || break
    sleep 15
  done
  aws redshift-serverless delete-namespace --namespace-name "${NAMESPACE}" --region "${REGION}" >/dev/null 2>&1
) }

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -x "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force >/dev/null 2>&1
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  delete_leftovers
  delete_cache_snapshot "${REMOVED_SNAP}"
  delete_cache_snapshot "${CACHE_SNAP}"
  delete_cluster_snapshot "${CLUSTER_SNAP}"
  delete_namespace_snapshot "${NAMESPACE_SNAP}"
  delete_source_manual_snapshots
  delete_retained_backups "${REPLICA_DB}"
  delete_retained_backups "${SOURCE_DB}"
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
    # NONCURRENT only, per ../s3-versions.sh; the success path sweeps all.
    s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX:-}" noncurrent || true
  fi
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first (vp run build)" >&2; exit 1; }
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup

# Fixed snapshot names: a leftover from an earlier run would satisfy the
# existence checks below on a build that takes no snapshot, so none may exist.
assert_gone "stale snapshot ${REMOVED_SNAP}" aws elasticache describe-serverless-cache-snapshots --serverless-cache-snapshot-name "${REMOVED_SNAP}" --region "${REGION}"
assert_gone "stale snapshot ${CACHE_SNAP}" aws elasticache describe-serverless-cache-snapshots --serverless-cache-snapshot-name "${CACHE_SNAP}" --region "${REGION}"
assert_gone "stale snapshot ${CLUSTER_SNAP}" aws memorydb describe-snapshots --snapshot-name "${CLUSTER_SNAP}" --region "${REGION}"
assert_gone "stale snapshot ${NAMESPACE_SNAP}" aws redshift-serverless get-snapshot --snapshot-name "${NAMESPACE_SNAP}" --region "${REGION}"
STALE=$(source_manual_snapshots) || { echo "FAIL: could not list the manual snapshots of ${SOURCE_DB}" >&2; exit 1; }
[ -z "${STALE}" ] || { echo "FAIL: stale manual snapshot(s) of ${SOURCE_DB}: ${STALE}" >&2; exit 1; }

record_field() { # usage: record_field <logicalId> <jq path under the record>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r --arg id "$1" ".resources[\$id]$2 // \"<absent>\""
}

# A final snapshot exists (creating or available), read by its name.
assert_cache_snapshot() {
  if ! aws elasticache describe-serverless-cache-snapshots --serverless-cache-snapshot-name "$1" \
    --region "${REGION}" --query 'ServerlessCacheSnapshots[0].Status' --output text; then
    echo "FAIL: no final snapshot $1 ($2)" >&2
    exit 1
  fi
  echo "    OK: final snapshot $1 exists"
}

echo "==> Phase 1: Deploy"
env -u CDKD_TEST_REMOVAL \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

for id in RemovedCache Cache Cluster Namespace Replica Source; do
  BY=$(record_field "${id}" '.provisionedBy')
  [ "${BY}" = "cc-api" ] || { echo "FAIL: premise: ${id} is provisioned by '${BY}', not Cloud Control (the #7515 route)" >&2; exit 1; }
done
for id in RemovedCache Cache Cluster Namespace; do
  NAME=$(record_field "${id}" '.properties.FinalSnapshotName')
  [ "${NAME}" != "<absent>" ] || { echo "FAIL: premise: ${id}'s record holds no FinalSnapshotName" >&2; exit 1; }
done
# Not record_field: its `// "<absent>"` reads a recorded false as absent.
DAB=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '.resources.Replica.properties.DeleteAutomatedBackups | tostring')
[ "${DAB}" = "false" ] || {
  echo "FAIL: premise: the replica's record does not hold DeleteAutomatedBackups false" >&2
  exit 1
}
SRC=$(aws rds describe-db-instances --db-instance-identifier "${REPLICA_DB}" --region "${REGION}" \
  --query 'DBInstances[0].ReadReplicaSourceDBInstanceIdentifier' --output text)
[ "${SRC}" = "${SOURCE_DB}" ] || { echo "FAIL: premise: ${REPLICA_DB} replicates '${SRC}'" >&2; exit 1; }
# This run's replica, by its never-reused resource id: retained backups of an
# earlier run's replica of the same name must not count.
DBI=$(aws rds describe-db-instances --db-instance-identifier "${REPLICA_DB}" --region "${REGION}" \
  --query 'DBInstances[0].DbiResourceId' --output text)
[ -n "${DBI}" ] && [ "${DBI}" != "None" ] || { echo "FAIL: premise: no DbiResourceId for ${REPLICA_DB}" >&2; exit 1; }
# go-to-k/cdkd#7906: the source records no DeletionPolicy, so CloudFormation's
# default Snapshot governs its Cloud Control-routed delete.
POLICY=$(record_field Source '.deletionPolicy')
[ "${POLICY}" = "<absent>" ] || { echo "FAIL: premise: Source records DeletionPolicy '${POLICY}', expected none (the #4030 default)" >&2; exit 1; }
SDAB=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '.resources.Source.properties.DeleteAutomatedBackups | tostring')
[ "${SDAB}" = "false" ] || { echo "FAIL: premise: the source's record does not hold DeleteAutomatedBackups false" >&2; exit 1; }
SOURCE_DBI=$(aws rds describe-db-instances --db-instance-identifier "${SOURCE_DB}" --region "${REGION}" \
  --query 'DBInstances[0].DbiResourceId' --output text)
[ -n "${SOURCE_DBI}" ] && [ "${SOURCE_DBI}" != "None" ] || { echo "FAIL: premise: no DbiResourceId for ${SOURCE_DB}" >&2; exit 1; }
echo "    OK: six Cloud Control records carry their delete parameters; the replica replicates ${SOURCE_DB}, which records no DeletionPolicy"

echo "==> Phase 2: Remove 'RemovedCache' from the template"
CDKD_TEST_REMOVAL=true \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

assert_gone "serverless cache ${REMOVED_CACHE} still exists after its removal" aws elasticache describe-serverless-caches --serverless-cache-name "${REMOVED_CACHE}" --region "${REGION}"
[ "$(record_field RemovedCache '.physicalId')" = "<absent>" ] || { echo "FAIL: the RemovedCache record survived its delete" >&2; exit 1; }
assert_cache_snapshot "${REMOVED_SNAP}" "the removal delete dropped FinalSnapshotName"

# The premise the replica assertion needs: it HAS automated backups to keep.
ACTIVE=$(aws rds describe-db-instance-automated-backups --dbi-resource-id "${DBI}" --region "${REGION}" \
  --query "DBInstanceAutomatedBackups[?Status=='active'].DbiResourceId" --output text)
[ "${ACTIVE}" = "${DBI}" ] || { echo "FAIL: premise: replica ${DBI} has no active automated backups ('${ACTIVE}')" >&2; exit 1; }
echo "    OK: the replica has active automated backups"

echo "==> Phase 3: Destroy"
DESTROY_LOG=$(mktemp)
if ! CDKD_TEST_REMOVAL=true \
  node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force 2>&1 | tee "${DESTROY_LOG}"; then
  if grep -q 'which has no final-snapshot delete parameter' "${DESTROY_LOG}"; then
    echo "FAIL: #7906: destroy refused a Cloud Control-routed RDS instance under the default Snapshot policy instead of taking its final snapshot through RDS" >&2
  else
    echo "FAIL: destroy failed" >&2
  fi
  rm -f "${DESTROY_LOG}"
  exit 1
fi
rm -f "${DESTROY_LOG}"

assert_gone "serverless cache ${CACHE} still exists after destroy" aws elasticache describe-serverless-caches --serverless-cache-name "${CACHE}" --region "${REGION}"
assert_gone "MemoryDB cluster ${CLUSTER} still exists after destroy" aws memorydb describe-clusters --cluster-name "${CLUSTER}" --region "${REGION}"
assert_gone "workgroup ${P}-workgroup still exists after destroy" aws redshift-serverless get-workgroup --workgroup-name "${P}-workgroup" --region "${REGION}"
assert_gone "namespace ${NAMESPACE} still exists after destroy" aws redshift-serverless get-namespace --namespace-name "${NAMESPACE}" --region "${REGION}"
assert_gone "DB instance ${REPLICA_DB} still exists after destroy" aws rds describe-db-instances --db-instance-identifier "${REPLICA_DB}" --region "${REGION}"
assert_gone "DB instance ${SOURCE_DB} still exists after destroy" aws rds describe-db-instances --db-instance-identifier "${SOURCE_DB}" --region "${REGION}"
echo "    OK: every resource is gone"

assert_cache_snapshot "${CACHE_SNAP}" "destroy dropped the serverless cache's FinalSnapshotName"
S=$(aws memorydb describe-snapshots --snapshot-name "${CLUSTER_SNAP}" --region "${REGION}" \
  --query 'Snapshots[0].Status' --output text)
[ -n "${S}" ] && [ "${S}" != "None" ] || { echo "FAIL: no final snapshot ${CLUSTER_SNAP} (destroy dropped the MemoryDB FinalSnapshotName)" >&2; exit 1; }
echo "    OK: final snapshot ${CLUSTER_SNAP} exists (${S})"
S=$(aws redshift-serverless get-snapshot --snapshot-name "${NAMESPACE_SNAP}" --region "${REGION}" \
  --query 'snapshot.[status,snapshotRetentionPeriod]' --output text) || {
  echo "FAIL: no final snapshot ${NAMESPACE_SNAP} (destroy dropped the namespace's FinalSnapshotName)" >&2
  exit 1
}
[ "$(awk '{print $2}' <<<"${S}")" = "1" ] || { echo "FAIL: ${NAMESPACE_SNAP} retention is not the declared 1 day: ${S}" >&2; exit 1; }
echo "    OK: final snapshot ${NAMESPACE_SNAP} exists with the declared retention (${S})"
R=$(aws rds describe-db-instance-automated-backups --dbi-resource-id "${DBI}" --region "${REGION}" \
  --query "DBInstanceAutomatedBackups[?Status=='retained'].DbiResourceId" --output text)
[ "${R}" = "${DBI}" ] || { echo "FAIL: the replica's automated backups were not retained (DeleteAutomatedBackups false dropped): '${R}'" >&2; exit 1; }
echo "    OK: the replica's automated backups are retained"
# go-to-k/cdkd#7906: the source took cdkd's final snapshot through RDS (not
# the Cloud Control handler's own `rds-snapshot-*` / `*-snapshot-*` one), and
# its declared DeleteAutomatedBackups false reached that delete.
# EXACTLY one manual snapshot, and it is cdkd's: a second (the handler's
# untagged one, #3993) would otherwise go unseen.
SNAPS=$(source_manual_snapshots) || { echo "FAIL: could not list the manual snapshots of ${SOURCE_DB}" >&2; exit 1; }
[ "$(grep -c . <<<"${SNAPS}")" = "1" ] && [[ "${SNAPS}" == "${SOURCE_SNAP_PREFIX}"* ]] || {
  echo "FAIL: #7906: expected exactly one manual snapshot of ${SOURCE_DB}, cdkd's ${SOURCE_SNAP_PREFIX}*; found: '${SNAPS}'" >&2
  exit 1
}
echo "    OK: final snapshot ${SNAPS} of ${SOURCE_DB} exists"
SR=$(aws rds describe-db-instance-automated-backups --dbi-resource-id "${SOURCE_DBI}" --region "${REGION}" \
  --query "DBInstanceAutomatedBackups[?Status=='retained'].DbiResourceId" --output text)
[ "${SR}" = "${SOURCE_DBI}" ] || { echo "FAIL: #7906: the source's automated backups were not retained (DeleteAutomatedBackups false dropped on the hand-off): '${SR}'" >&2; exit 1; }
echo "    OK: the source's automated backups are retained"
N=$(aws rds describe-db-snapshots --db-instance-identifier "${REPLICA_DB}" --snapshot-type manual \
  --region "${REGION}" --query 'DBSnapshots[].DBSnapshotIdentifier' --output text)
[ -z "${N}" ] || { echo "FAIL: a final snapshot of the replica was taken (${N}); CloudFormation deletes a replica without one" >&2; exit 1; }
echo "    OK: no snapshot of the replica"

assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state gone"

trap - EXIT INT TERM
cleanup
LEFT=$(source_manual_snapshots) || { echo "FAIL: could not list the manual snapshots of ${SOURCE_DB} after cleanup" >&2; exit 1; }
[ -z "${LEFT}" ] || { echo "FAIL: cleanup left manual snapshot(s) of the source: ${LEFT}" >&2; exit 1; }
echo "    OK: cleanup deleted the source's manual snapshots"
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "final-snapshot-delete-parameters state teardown"

echo "[verify] PASS -- final snapshots taken for the serverless caches, MemoryDB cluster, namespace and the Cloud Control-routed source instance; the replica's and source's automated backups kept"
