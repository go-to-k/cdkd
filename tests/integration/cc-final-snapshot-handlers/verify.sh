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

REPO_ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
. "${REPO_ROOT}/tests/integration/s3-versions.sh"

cd "$(dirname "$0")"

STACK="CdkdCcFinalSnapshotHandlersExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
LOCAL_DIST="${PWD}/../../../dist/cli.js"

# Physical names must match lib/; cleanup addresses them without state.
GLOBAL_ID="cdkd-ccfs-global"
AURORA_ID="cdkd-ccfs-aurora"
DETACH_GLOBAL_ID="cdkd-ccfs-detach-global"
DETACH_ID="cdkd-ccfs-detach"
NEPTUNE_ID="cdkd-ccfs-neptune"
CACHE_ID="cdkd-ccfs-cache"
SNAPCACHE_ID="cdkd-ccfs-snapcache"
SNAPCACHE_SNAP_PREFIX="${SNAPCACHE_ID}-final-"
SNAPDOCDB_ID="cdkd-ccfs-snapdocdb"
PROTDOCDB_ID="cdkd-ccfs-protdocdb"
DOCDB_SUBNETS="cdkd-ccfs-docdb"
SNAPDOCDB_SNAP_PREFIX="${SNAPDOCDB_ID}-final-"
# Empty until the run begins, so the pre-run cleanup deletes no snapshot.
RUN_START=""

# A snapshot with no creation time is still being created and counts as this run's.
this_run_rds_cluster_snapshots() { # usage: <service rds|neptune> <cluster id>
  local out
  out=$(aws "$1" describe-db-cluster-snapshots --db-cluster-identifier "$2" \
    --snapshot-type manual --region "${REGION}" --output json) || return 1
  # Timestamps must be UTC to compare with RUN_START; otherwise fail the listing.
  echo "${out}" | jq -r --arg start "${RUN_START}" '
    .DBClusterSnapshots
    | if all(.[]; .SnapshotCreateTime == null or (.SnapshotCreateTime | test("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+(\\+00:00|Z)$")))
      then .[] | select(((.SnapshotCreateTime // "9999")[0:19]) >= $start) | .DBClusterSnapshotIdentifier
      else error("non-UTC SnapshotCreateTime") end'
}

this_run_cache_snapshots() { # usage: <cache cluster id>
  local out
  out=$(aws elasticache describe-snapshots --cache-cluster-id "$1" \
    --region "${REGION}" --output json) || return 1
  echo "${out}" | jq -r --arg start "${RUN_START}" '
    .Snapshots[]
    | select(((.NodeSnapshots[0].SnapshotCreateTime // "9999")[0:19]) >= $start)
    | .SnapshotName'
}

cache_snapshots_named() { # usage: <name prefix>
  local out
  out=$(aws elasticache describe-snapshots --snapshot-source user \
    --region "${REGION}" --output json) || return 1
  echo "${out}" | jq -r --arg p "$1" '.Snapshots[] | select(.SnapshotName | startswith($p)) | .SnapshotName'
}

docdb_snapshots_named() { # usage: <id prefix>
  local out
  out=$(aws docdb describe-db-cluster-snapshots --snapshot-type manual \
    --region "${REGION}" --output json) || return 1
  echo "${out}" | jq -r --arg p "$1" '.DBClusterSnapshots[] | select(.DBClusterSnapshotIdentifier | startswith($p)) | .DBClusterSnapshotIdentifier'
}

# DocumentDB shares the RDS snapshot API, and only `rds` has the waiter.
delete_docdb_snapshot() { ( # usage: <snapshot id>
  set +eu
  aws rds wait db-cluster-snapshot-available --db-cluster-snapshot-identifier "$1" --region "${REGION}"
  aws docdb delete-db-cluster-snapshot --db-cluster-snapshot-identifier "$1" --region "${REGION}" >/dev/null \
    && echo "    cleanup: deleted snapshot $1"
) }

delete_docdb_cluster() { ( # usage: <cluster id>
  set +eu
  local out status
  for attempt in 1 2 3; do
    if ! out=$(aws docdb describe-db-clusters --db-cluster-identifier "$1" \
      --region "${REGION}" --query 'DBClusters[0].Status' --output text 2>&1); then
      grep -q 'DBClusterNotFoundFault' <<<"${out}" && return 0
      echo "    WARN: cleanup could not read DocumentDB cluster $1 (attempt ${attempt}): ${out}" >&2
      sleep 10
      continue
    fi
    status="${out}"
    if [ "${status}" != "deleting" ]; then
      aws rds wait db-cluster-available --db-cluster-identifier "$1" --region "${REGION}" >/dev/null 2>&1
      aws docdb modify-db-cluster --db-cluster-identifier "$1" --no-deletion-protection \
        --apply-immediately --region "${REGION}" >/dev/null 2>&1
      aws docdb delete-db-cluster --db-cluster-identifier "$1" --skip-final-snapshot \
        --region "${REGION}" >/dev/null 2>&1
    fi
    aws rds wait db-cluster-deleted --db-cluster-identifier "$1" --region "${REGION}" >/dev/null 2>&1
  done
  if ! out=$(aws docdb describe-db-clusters --db-cluster-identifier "$1" \
    --region "${REGION}" --query 'DBClusters[0].Status' --output text 2>&1); then
    grep -q 'DBClusterNotFoundFault' <<<"${out}" && return 0
    echo "    WARN: cleanup could not confirm DocumentDB cluster $1 is gone: ${out}" >&2
    return 0
  fi
  echo "    WARN: DocumentDB cluster $1 still exists after cleanup (status ${out}); delete it by hand" >&2
) }

delete_cache_snapshot() { ( # usage: <snapshot name>
  set +eu
  for _ in $(seq 1 90); do
    status=$(aws elasticache describe-snapshots --snapshot-name "$1" --region "${REGION}" --query 'Snapshots[0].SnapshotStatus' --output text 2>/dev/null)
    [ "${status}" = "available" ] && break
    sleep 10
  done
  aws elasticache delete-snapshot --snapshot-name "$1" --region "${REGION}" >/dev/null \
    && echo "    cleanup: deleted snapshot $1"
) }

record() { # usage: record <logical id> <jq field>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null | jq -r --arg id "$1" ".resources[\$id]$2 // \"absent\""
}

seed_aurora_member_cc_api() {
  local state seeded
  state=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -) || return 1
  seeded=$(echo "${state}" | jq '.resources.AuroraMember.provisionedBy = "cc-api" | .resources.DetachMember.provisionedBy = "cc-api"') || return 1
  printf '%s\n' "${seeded}" | aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null || return 1
}

seed_detach_member_stale_global() {
  local state seeded
  state=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -) || return 1
  seeded=$(echo "${state}" | jq --arg g "${DETACH_GLOBAL_ID}" '.resources.DetachMember.properties.GlobalClusterIdentifier = $g') || return 1
  printf '%s\n' "${seeded}" | aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null || return 1
}

global_member_arns() {
  aws rds describe-global-clusters --global-cluster-identifier "$1" --region "${REGION}" \
    --query 'GlobalClusters[0].GlobalClusterMembers[].DBClusterArn' --output text
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -x "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    # --skip-final-snapshot: a teardown snapshot would outlive the run.
    node "${LOCAL_DIST}" state destroy "${STACK}" \
      --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" \
      --remove-protection \
      --skip-final-snapshot \
      --yes
  fi
  aws elasticache delete-cache-cluster --cache-cluster-id "${CACHE_ID}" --region "${REGION}" >/dev/null 2>&1
  aws elasticache delete-cache-cluster --cache-cluster-id "${SNAPCACHE_ID}" --region "${REGION}" >/dev/null 2>&1
  for arn in $(aws sns list-topics --region "${REGION}" --query "Topics[?ends_with(TopicArn, ':cdkd-ccfs-cache-topic')].TopicArn" --output text 2>/dev/null); do
    aws sns delete-topic --topic-arn "${arn}" --region "${REGION}" >/dev/null 2>&1
  done
  aws neptune delete-db-cluster --db-cluster-identifier "${NEPTUNE_ID}" --skip-final-snapshot --region "${REGION}" >/dev/null 2>&1
  AURORA_ARN=$(aws rds describe-db-clusters --db-cluster-identifier "${AURORA_ID}" --region "${REGION}" --query 'DBClusters[0].DBClusterArn' --output text 2>/dev/null)
  case "${AURORA_ARN}" in
    arn:*)
      aws rds remove-from-global-cluster --global-cluster-identifier "${GLOBAL_ID}" --db-cluster-identifier "${AURORA_ARN}" --region "${REGION}" >/dev/null 2>&1
      aws rds wait db-cluster-available --db-cluster-identifier "${AURORA_ID}" --region "${REGION}" >/dev/null 2>&1
      aws rds delete-db-cluster --db-cluster-identifier "${AURORA_ID}" --skip-final-snapshot --region "${REGION}" >/dev/null 2>&1
      aws rds wait db-cluster-deleted --db-cluster-identifier "${AURORA_ID}" --region "${REGION}" >/dev/null 2>&1
      ;;
  esac
  aws rds delete-global-cluster --global-cluster-identifier "${GLOBAL_ID}" --region "${REGION}" >/dev/null 2>&1
  DETACH_ARN=$(aws rds describe-db-clusters --db-cluster-identifier "${DETACH_ID}" --region "${REGION}" --query 'DBClusters[0].DBClusterArn' --output text 2>/dev/null)
  case "${DETACH_ARN}" in
    arn:*)
      aws rds remove-from-global-cluster --global-cluster-identifier "${DETACH_GLOBAL_ID}" --db-cluster-identifier "${DETACH_ARN}" --region "${REGION}" >/dev/null 2>&1
      aws rds wait db-cluster-available --db-cluster-identifier "${DETACH_ID}" --region "${REGION}" >/dev/null 2>&1
      aws rds delete-db-cluster --db-cluster-identifier "${DETACH_ID}" --skip-final-snapshot --region "${REGION}" >/dev/null 2>&1
      aws rds wait db-cluster-deleted --db-cluster-identifier "${DETACH_ID}" --region "${REGION}" >/dev/null 2>&1
      ;;
  esac
  aws rds delete-global-cluster --global-cluster-identifier "${DETACH_GLOBAL_ID}" --region "${REGION}" >/dev/null 2>&1
  delete_docdb_cluster "${SNAPDOCDB_ID}"
  delete_docdb_cluster "${PROTDOCDB_ID}"
  aws docdb delete-db-subnet-group --db-subnet-group-name "${DOCDB_SUBNETS}" --region "${REGION}" >/dev/null 2>&1
  if [ -n "${RUN_START}" ]; then
    for pair in "rds ${AURORA_ID}" "rds ${DETACH_ID}" "neptune ${NEPTUNE_ID}" "docdb ${PROTDOCDB_ID}" "docdb ${SNAPDOCDB_ID}"; do
      set -- ${pair}
      if ! SNAPS=$(this_run_rds_cluster_snapshots "$1" "$2"); then
        echo "    WARN: cleanup could not list the manual snapshots of $2; check for a leftover by hand" >&2
        SNAPS=""
      fi
      for snap in ${SNAPS}; do
        aws rds wait db-cluster-snapshot-available --db-cluster-snapshot-identifier "${snap}" --region "${REGION}"
        aws "$1" delete-db-cluster-snapshot --db-cluster-snapshot-identifier "${snap}" --region "${REGION}" >/dev/null \
          && echo "    cleanup: deleted this run's manual snapshot ${snap}"
      done
    done
    if ! SNAPS=$(this_run_cache_snapshots "${CACHE_ID}"); then
      echo "    WARN: cleanup could not list the snapshots of ${CACHE_ID}; check for a leftover by hand" >&2
      SNAPS=""
    fi
    for snap in ${SNAPS}; do
      delete_cache_snapshot "${snap}"
    done
  fi
  if ! SNAPS=$(cache_snapshots_named "${SNAPCACHE_SNAP_PREFIX}"); then
    echo "    WARN: cleanup could not list the snapshots named ${SNAPCACHE_SNAP_PREFIX}*; check for a leftover by hand" >&2
    SNAPS=""
  fi
  for snap in ${SNAPS}; do
    delete_cache_snapshot "${snap}"
  done
  if ! SNAPS=$(docdb_snapshots_named "${SNAPDOCDB_SNAP_PREFIX}"); then
    echo "    WARN: cleanup could not list the snapshots named ${SNAPDOCDB_SNAP_PREFIX}*; check for a leftover by hand" >&2
    SNAPS=""
  fi
  for snap in ${SNAPS}; do
    delete_docdb_snapshot "${snap}"
  done
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
  fi
  # Noncurrent only: this also runs from failure traps, where a live state.json may be the only
  # record.
  s3_purge_prefix_versions "${STATE_BUCKET:-}" "${STATE_PREFIX:-}" noncurrent || true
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

RUN_START=$(date -u +%Y-%m-%dT%H:%M:%S)
echo "==> Phase 1: deploy (run start ${RUN_START}Z)"
env -u CDKD_TEST_UPDATE -u CDKD_TEST_CACHE_NOTIFY node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

[ "$(record AuroraMember '.physicalId')" != "absent" ] || { echo "FAIL: no AuroraMember record after phase 1" >&2; exit 1; }
BY=$(record AuroraMember '.provisionedBy')
[ "${BY}" = "sdk" ] || [ "${BY}" = "absent" ] || { echo "FAIL: #5639: AuroraMember was created via '${BY}', expected the SDK route (GlobalClusterIdentifier is wired)" >&2; exit 1; }
seed_aurora_member_cc_api || { echo "FAIL: could not seed the AuroraMember record to cc-api" >&2; exit 1; }

BY=$(record AuroraMember '.provisionedBy')
[ "${BY}" = "cc-api" ] || { echo "FAIL: premise: AuroraMember is routed via '${BY}', expected cc-api" >&2; exit 1; }
for id in AuroraMember NeptuneCluster Cache; do
  POLICY=$(record "${id}" '.deletionPolicy')
  [ "${POLICY}" = "Delete" ] || { echo "FAIL: premise: ${id} records DeletionPolicy '${POLICY}', expected Delete" >&2; exit 1; }
done
AURORA_ARN=$(aws rds describe-db-clusters --db-cluster-identifier "${AURORA_ID}" --region "${REGION}" --query 'DBClusters[0].DBClusterArn' --output text)
MEMBERS=$(aws rds describe-global-clusters --global-cluster-identifier "${GLOBAL_ID}" --region "${REGION}" --query 'GlobalClusters[0].GlobalClusterMembers[].DBClusterArn' --output text)
case " ${MEMBERS} " in
  *" ${AURORA_ARN} "*) ;;
  *) echo "FAIL: premise: ${AURORA_ID} is not a member of ${GLOBAL_ID} (members: ${MEMBERS})" >&2; exit 1 ;;
esac
POLICY=$(record SnapCache '.deletionPolicy')
[ "${POLICY}" = "Snapshot" ] || { echo "FAIL: premise: SnapCache records DeletionPolicy '${POLICY}', expected Snapshot" >&2; exit 1; }
for id in SnapDocDB ProtDocDB; do
  BY=$(record "${id}" '.provisionedBy')
  [ "${BY}" = "sdk" ] || [ "${BY}" = "absent" ] || { echo "FAIL: premise: ${id} was created via '${BY}', expected the SDK route" >&2; exit 1; }
done
POLICY=$(record SnapDocDB '.deletionPolicy')
[ "${POLICY}" = "Snapshot" ] || { echo "FAIL: premise: SnapDocDB records DeletionPolicy '${POLICY}', expected Snapshot" >&2; exit 1; }
RPOLICY=$(record SnapDocDB '.updateReplacePolicy')
[ "${RPOLICY}" = "absent" ] || [ "${RPOLICY}" = "Delete" ] || { echo "FAIL: premise: SnapDocDB records UpdateReplacePolicy '${RPOLICY}'; the move onto Cloud Control would snapshot it" >&2; exit 1; }
POLICY=$(record ProtDocDB '.deletionPolicy')
[ "${POLICY}" = "Delete" ] || { echo "FAIL: premise: ProtDocDB records DeletionPolicy '${POLICY}', expected Delete" >&2; exit 1; }
RPOLICY=$(record SnapCache '.updateReplacePolicy')
[ "${RPOLICY}" = "absent" ] || [ "${RPOLICY}" = "Delete" ] || { echo "FAIL: premise: SnapCache records UpdateReplacePolicy '${RPOLICY}'; the move onto Cloud Control would snapshot it" >&2; exit 1; }
echo "    OK: AuroraMember is provisionedBy=cc-api; ${AURORA_ID} is a member of ${GLOBAL_ID}; all three record DeletionPolicy: Delete; SnapCache records Snapshot"
BY=$(record DetachMember '.provisionedBy')
[ "${BY}" = "cc-api" ] || { echo "FAIL: #8719 premise: DetachMember is routed via '${BY}', expected cc-api" >&2; exit 1; }
DETACH_ARN=$(aws rds describe-db-clusters --db-cluster-identifier "${DETACH_ID}" --region "${REGION}" --query 'DBClusters[0].DBClusterArn' --output text)
case " $(global_member_arns "${DETACH_GLOBAL_ID}") " in
  *" ${DETACH_ARN} "*) ;;
  *) echo "FAIL: #8719 premise: ${DETACH_ID} is not a member of ${DETACH_GLOBAL_ID}" >&2; exit 1 ;;
esac
FORWARDING=$(aws rds describe-db-clusters --db-cluster-identifier "${DETACH_ID}" --region "${REGION}" --query 'DBClusters[0].GlobalWriteForwardingRequested' --output text)
case "${FORWARDING}" in
  True|False) echo "    OK: #8719 premise: ${DETACH_ID} reports GlobalWriteForwardingRequested=${FORWARDING}" ;;
  *) echo "FAIL: #8719 premise: ${DETACH_ID} reports no GlobalWriteForwardingRequested ('${FORWARDING}'), so the Cloud Control read model holds no flag to re-send and phase 2 tests nothing" >&2; exit 1 ;;
esac

echo "==> Phase 2: recreate the cache and the Neptune cluster via Cloud Control (--recreate-via-cc-api); drop DetachMember's GlobalClusterIdentifier (#8719)"
env -u CDKD_TEST_CACHE_NOTIFY CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --recreate-via-cc-api Cache \
  --recreate-via-cc-api SnapCache \
  --recreate-via-cc-api NeptuneCluster \
  --recreate-via-cc-api SnapDocDB \
  --recreate-via-cc-api ProtDocDB \
  --force-stateful-recreation \
  --yes
for id in Cache SnapCache NeptuneCluster SnapDocDB ProtDocDB; do
  BY=$(record "${id}" '.provisionedBy')
  [ "${BY}" = "cc-api" ] || { echo "FAIL: premise: after --recreate-via-cc-api ${id} is routed via '${BY}', expected cc-api" >&2; exit 1; }
done
SNAP_PID=$(record SnapCache '.physicalId')
[ "${SNAP_PID}" = "${SNAPCACHE_ID}" ] || { echo "FAIL: #7915 premise: SnapCache's Cloud Control identifier is '${SNAP_PID}', not the cache cluster id ${SNAPCACHE_ID}" >&2; exit 1; }
SNAPS=$(cache_snapshots_named "${SNAPCACHE_SNAP_PREFIX}") || { echo "FAIL: could not list the snapshots named ${SNAPCACHE_SNAP_PREFIX}*" >&2; exit 1; }
[ -z "${SNAPS}" ] || { echo "FAIL: premise: a snapshot of SnapCache exists before the destroy: ${SNAPS}" >&2; exit 1; }
for pair in "SnapDocDB ${SNAPDOCDB_ID}" "ProtDocDB ${PROTDOCDB_ID}"; do
  set -- ${pair}
  PID=$(record "$1" '.physicalId')
  [ "${PID}" = "$2" ] || { echo "FAIL: #8543 premise: $1's Cloud Control identifier is '${PID}', not the cluster id $2" >&2; exit 1; }
  PROT=$(aws docdb describe-db-clusters --db-cluster-identifier "$2" --region "${REGION}" --query 'DBClusters[0].DeletionProtection' --output text)
  [ "${PROT}" = "True" ] || { echo "FAIL: #8543 premise: $2 has DeletionProtection '${PROT}', expected True" >&2; exit 1; }
done
SNAPS=$(docdb_snapshots_named "${SNAPDOCDB_SNAP_PREFIX}") || { echo "FAIL: could not list the snapshots named ${SNAPDOCDB_SNAP_PREFIX}*" >&2; exit 1; }
[ -z "${SNAPS}" ] || { echo "FAIL: premise: a snapshot of SnapDocDB exists before the destroy: ${SNAPS}" >&2; exit 1; }
echo "    OK: Cache, SnapCache, NeptuneCluster, SnapDocDB and ProtDocDB are provisionedBy=cc-api; SnapCache's identifier is ${SNAPCACHE_ID}; both DocumentDB clusters are protected"
[ "$(record DetachMember '.provisionedBy')" = "cc-api" ] || { echo "FAIL: #8719: DetachMember left the Cloud Control route, so phase 2 did not test its update" >&2; exit 1; }
[ "$(record DetachMember '.physicalId')" = "${DETACH_ID}" ] || { echo "FAIL: #8719: DetachMember's identifier changed (replaced, not detached in place)" >&2; exit 1; }
[ "$(record DetachMember '.properties.GlobalClusterIdentifier')" = "absent" ] || { echo "FAIL: #8719: DetachMember's record still names a global cluster after phase 2" >&2; exit 1; }
case " $(global_member_arns "${DETACH_GLOBAL_ID}") " in
  *" ${DETACH_ARN} "*) echo "FAIL: #8719: ${DETACH_ID} is still a member of ${DETACH_GLOBAL_ID} after phase 2" >&2; exit 1 ;;
esac
echo "    OK: #8719: ${DETACH_ID} detached from ${DETACH_GLOBAL_ID} by the Cloud Control update"
cache_topic() {
  aws elasticache describe-cache-clusters --cache-cluster-id "${CACHE_ID}" --region "${REGION}" \
    --query 'CacheClusters[0].NotificationConfiguration.[TopicArn,TopicStatus]' --output text
}
CACHE_TOPIC_ARN=$(record CacheTopic '.physicalId')
case "${CACHE_TOPIC_ARN}" in
  arn:aws:sns:*) ;;
  *) echo "FAIL: #8740 premise: CacheTopic's record holds no topic ARN ('${CACHE_TOPIC_ARN}')" >&2; exit 1 ;;
esac
echo "    #8740: after the Cloud Control create, ${CACHE_ID} notification: $(cache_topic); read-model omission proof: $(record Cache '.ccReadModelOmittedKeys // [] | index("NotificationTopicArn") != null')"
echo "==> Phase 2b (#8740): a tag-only Cloud Control update of Cache turns its declared notification on"
CDKD_TEST_UPDATE=true CDKD_TEST_CACHE_NOTIFY=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes
[ "$(record Cache '.provisionedBy')" = "cc-api" ] || { echo "FAIL: #8740 premise: Cache left the Cloud Control route" >&2; exit 1; }
read -r NOTIFY_ARN NOTIFY_STATUS <<<"$(cache_topic)"
if [ "${NOTIFY_ARN}" != "${CACHE_TOPIC_ARN}" ] || [ "${NOTIFY_STATUS}" != "active" ]; then
  echo "FAIL: #8740: after the update ${CACHE_ID} notification is '${NOTIFY_ARN}' '${NOTIFY_STATUS}', expected ${CACHE_TOPIC_ARN} active (pre-fix: never sent, stays null)" >&2
  exit 1
fi
echo "    OK: #8740: ${CACHE_ID} notifies ${CACHE_TOPIC_ARN} (active)"
seed_detach_member_stale_global || { echo "FAIL: could not seed DetachMember's stale GlobalClusterIdentifier" >&2; exit 1; }
[ "$(record DetachMember '.properties.GlobalClusterIdentifier')" = "${DETACH_GLOBAL_ID}" ] || { echo "FAIL: #8719 premise: the stale GlobalClusterIdentifier did not stick" >&2; exit 1; }

echo "==> Phase 3: destroy"
DESTROY_LOG=$(mktemp)
if ! CDKD_TEST_UPDATE=true CDKD_TEST_CACHE_NOTIFY=true node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --remove-protection \
  --force 2>&1 | tee "${DESTROY_LOG}"; then
  if grep -q 'managed via the Cloud Control API route' "${DESTROY_LOG}"; then
    echo "FAIL: #7915/#8543: destroy refused a Cloud Control-routed Snapshot-policy resource (SnapCache or SnapDocDB) instead of taking its final snapshot through its service" >&2
  else
    echo "FAIL: destroy failed" >&2
  fi
  rm -f "${DESTROY_LOG}"
  exit 1
fi
rm -f "${DESTROY_LOG}"

assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
assert_gone "Aurora cluster ${AURORA_ID} still exists after destroy" aws rds describe-db-clusters --db-cluster-identifier "${AURORA_ID}" --region "${REGION}"
assert_gone "global cluster ${GLOBAL_ID} still exists after destroy" aws rds describe-global-clusters --global-cluster-identifier "${GLOBAL_ID}" --region "${REGION}"
assert_gone "Aurora cluster ${DETACH_ID} still exists after destroy (#8719)" aws rds describe-db-clusters --db-cluster-identifier "${DETACH_ID}" --region "${REGION}"
assert_gone "global cluster ${DETACH_GLOBAL_ID} still exists after destroy (#8719)" aws rds describe-global-clusters --global-cluster-identifier "${DETACH_GLOBAL_ID}" --region "${REGION}"
assert_gone "Neptune cluster ${NEPTUNE_ID} still exists after destroy" aws neptune describe-db-clusters --db-cluster-identifier "${NEPTUNE_ID}" --region "${REGION}"
assert_gone "SNS topic ${CACHE_TOPIC_ARN} still exists after destroy (#8740)" aws sns get-topic-attributes --topic-arn "${CACHE_TOPIC_ARN}" --region "${REGION}"
assert_gone "cache cluster ${CACHE_ID} still exists after destroy" aws elasticache describe-cache-clusters --cache-cluster-id "${CACHE_ID}" --region "${REGION}"
assert_gone "cache cluster ${SNAPCACHE_ID} still exists after destroy" aws elasticache describe-cache-clusters --cache-cluster-id "${SNAPCACHE_ID}" --region "${REGION}"
assert_gone "DocumentDB cluster ${SNAPDOCDB_ID} still exists after destroy" aws docdb describe-db-clusters --db-cluster-identifier "${SNAPDOCDB_ID}" --region "${REGION}"
assert_gone "DocumentDB cluster ${PROTDOCDB_ID} still exists after destroy" aws docdb describe-db-clusters --db-cluster-identifier "${PROTDOCDB_ID}" --region "${REGION}"
assert_gone "DocumentDB subnet group ${DOCDB_SUBNETS} still exists after destroy" aws docdb describe-db-subnet-groups --db-subnet-group-name "${DOCDB_SUBNETS}" --region "${REGION}"
echo "    OK: state, the Aurora member, the global cluster, the Neptune cluster, both caches and both DocumentDB clusters are gone"

SNAPS=$(docdb_snapshots_named "${SNAPDOCDB_SNAP_PREFIX}") || { echo "FAIL: could not list the snapshots named ${SNAPDOCDB_SNAP_PREFIX}*" >&2; exit 1; }
[ "$(grep -c . <<<"${SNAPS}")" = "1" ] || {
  echo "FAIL: #8543: expected exactly one final snapshot of ${SNAPDOCDB_ID} (${SNAPDOCDB_SNAP_PREFIX}*); found: '${SNAPS}'" >&2
  exit 1
}
if ! OTHER=$(this_run_rds_cluster_snapshots docdb "${SNAPDOCDB_ID}"); then
  echo "FAIL: could not list the manual snapshots of ${SNAPDOCDB_ID}" >&2
  exit 1
fi
EXTRA=$(grep -v "^${SNAPDOCDB_SNAP_PREFIX}" <<<"${OTHER}" || true)
[ -z "${EXTRA}" ] || { echo "FAIL: #8543: a snapshot of ${SNAPDOCDB_ID} other than cdkd's was taken: ${EXTRA}" >&2; exit 1; }
echo "    OK: final snapshot ${SNAPS} of ${SNAPDOCDB_ID} exists"

SNAPS=$(cache_snapshots_named "${SNAPCACHE_SNAP_PREFIX}") || { echo "FAIL: could not list the snapshots named ${SNAPCACHE_SNAP_PREFIX}*" >&2; exit 1; }
[ "$(grep -c . <<<"${SNAPS}")" = "1" ] || {
  echo "FAIL: #7915: expected exactly one final snapshot of ${SNAPCACHE_ID} (${SNAPCACHE_SNAP_PREFIX}*); found: '${SNAPS}'" >&2
  exit 1
}
if ! OTHER=$(this_run_cache_snapshots "${SNAPCACHE_ID}"); then
  echo "FAIL: could not list the snapshots of ${SNAPCACHE_ID}" >&2
  exit 1
fi
EXTRA=$(grep -v "^${SNAPCACHE_SNAP_PREFIX}" <<<"${OTHER}" || true)
[ -z "${EXTRA}" ] || { echo "FAIL: #7915: a snapshot of ${SNAPCACHE_ID} other than cdkd's was taken: ${EXTRA}" >&2; exit 1; }
echo "    OK: final snapshot ${SNAPS} of ${SNAPCACHE_ID} exists"

LEAKS=""
for pair in "rds ${AURORA_ID}" "rds ${DETACH_ID}" "neptune ${NEPTUNE_ID}" "docdb ${PROTDOCDB_ID}"; do
  set -- ${pair}
  if ! SNAPS=$(this_run_rds_cluster_snapshots "$1" "$2"); then
    echo "FAIL: could not list the manual snapshots of $2" >&2
    exit 1
  fi
  [ -n "${SNAPS}" ] && LEAKS="${LEAKS} $2:$(printf '%s,' ${SNAPS})"
done
if ! SNAPS=$(this_run_cache_snapshots "${CACHE_ID}"); then
  echo "FAIL: could not list the snapshots of ${CACHE_ID}" >&2
  exit 1
fi
[ -n "${SNAPS}" ] && LEAKS="${LEAKS} ${CACHE_ID}:$(printf '%s,' ${SNAPS})"
if [ -n "${LEAKS}" ]; then
  echo "FAIL: destroying the Cloud Control-routed resources (DeletionPolicy: Delete) left snapshot(s):${LEAKS} (issue #4029)" >&2
  exit 1
fi
echo "    OK: no snapshot of ${AURORA_ID}, ${NEPTUNE_ID}, ${PROTDOCDB_ID} or ${CACHE_ID} since ${RUN_START}Z (issue #4029, #8543)"

# Delete while the trap is still armed; DeleteSnapshot is asynchronous, so poll until it leaves
# the listing.
SNAPS=$(cache_snapshots_named "${SNAPCACHE_SNAP_PREFIX}") || { echo "FAIL: could not list the snapshots named ${SNAPCACHE_SNAP_PREFIX}* for cleanup" >&2; exit 1; }
for snap in ${SNAPS}; do
  delete_cache_snapshot "${snap}"
done
for _ in $(seq 1 60); do
  LEFT=$(cache_snapshots_named "${SNAPCACHE_SNAP_PREFIX}") || { echo "FAIL: could not list the snapshots named ${SNAPCACHE_SNAP_PREFIX}* after cleanup" >&2; exit 1; }
  [ -z "${LEFT}" ] && break
  sleep 10
done
[ -z "${LEFT}" ] || { echo "FAIL: cleanup left snapshot(s) of ${SNAPCACHE_ID}: ${LEFT}" >&2; exit 1; }
echo "    OK: cleanup deleted ${SNAPCACHE_ID}'s final snapshot"

SNAPS=$(docdb_snapshots_named "${SNAPDOCDB_SNAP_PREFIX}") || { echo "FAIL: could not list the snapshots named ${SNAPDOCDB_SNAP_PREFIX}* for cleanup" >&2; exit 1; }
for snap in ${SNAPS}; do
  delete_docdb_snapshot "${snap}"
done
for _ in $(seq 1 60); do
  LEFT=$(docdb_snapshots_named "${SNAPDOCDB_SNAP_PREFIX}") || { echo "FAIL: could not list the snapshots named ${SNAPDOCDB_SNAP_PREFIX}* after cleanup" >&2; exit 1; }
  [ -z "${LEFT}" ] && break
  sleep 10
done
[ -z "${LEFT}" ] || { echo "FAIL: cleanup left snapshot(s) of ${SNAPDOCDB_ID}: ${LEFT}" >&2; exit 1; }
echo "    OK: cleanup deleted ${SNAPDOCDB_ID}'s final snapshot"

trap - EXIT INT TERM
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "cc-final-snapshot-handlers state teardown"

echo ""
echo "[verify] PASS — Cloud Control-routed Aurora global member, Neptune cluster, Redis cache cluster and protected DocumentDB cluster deleted without a final snapshot; the Snapshot-policy Redis cache cluster and protected DocumentDB cluster deleted with cdkd's"
