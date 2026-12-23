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

. ../s3-versions.sh

STACK="CdkdDeletionPolicySnapshotHeavyExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
IDS_FILE="/tmp/cdkd-integ-deletion-policy-snapshot-heavy-ids"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

CDKD_TEST_RS_PASSWORD="Cdkd$(od -An -N12 -tx1 /dev/urandom | tr -d ' \n')a1"
export CDKD_TEST_RS_PASSWORD

# Holds copies of the state, which has the master password: cleanup empties it.
STATE_TMP=$(mktemp -d)

redshift_snapshot_id() {
  local id
  id=$(aws redshift describe-cluster-snapshots --region "${REGION}" \
    --cluster-identifier "$1" --snapshot-type manual \
    --query "Snapshots[?starts_with(SnapshotIdentifier, '$1-final-')] | [0].SnapshotIdentifier" \
    --output text) || return 1
  if [ "${id}" = "None" ]; then id=""; fi
  printf '%s' "${id}"
}
redis_snapshot_id() {
  local id
  id=$(aws elasticache describe-snapshots --region "${REGION}" \
    --query "Snapshots[?starts_with(SnapshotName, '$1-final-')] | [0].SnapshotName" \
    --output text) || return 1
  if [ "${id}" = "None" ]; then id=""; fi
  printf '%s' "${id}"
}

# Prints the recorded namespace ARN and replaces it with $1. Whole-file writes only: a failed read
# must never truncate the state.
swap_recorded_namespace() {
  local before="${STATE_TMP}/before" after="${STATE_TMP}/after"
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${before}" --quiet || return 1
  WANT="$1" node -e '
    const fs = require("fs");
    const s = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const a = s.resources.Warehouse.attributes;
    if (typeof a.ClusterNamespaceArn !== "string") throw new Error("no ClusterNamespaceArn recorded");
    process.stdout.write(a.ClusterNamespaceArn);
    a.ClusterNamespaceArn = process.env.WANT;
    fs.writeFileSync(process.argv[2], JSON.stringify(s));' "${before}" "${after}" || return 1
  aws s3 cp "${after}" "s3://${STATE_BUCKET}/${STATE_KEY}" --quiet || return 1
}

tag_sweep_ids() {
  aws resourcegroupstaggingapi get-resources --region "${REGION}" \
    --tag-filters "Key=cdkd-integ,Values=$1" \
    --query 'ResourceTagMappingList[].ResourceARN' --output text 2>/dev/null
}

cleanup() {
  echo "==> Cleanup: dropping any leftover snapshots + clusters + state"
  set +eu
  # Tag sweep first: the ids file exists only after a successful deploy.
  for arn in $(tag_sweep_ids deletion-policy-snapshot-heavy-redshift); do
    swept_cluster="${arn##*:}"
    aws redshift delete-cluster --cluster-identifier "${swept_cluster}" \
      --skip-final-cluster-snapshot --region "${REGION}" >/dev/null 2>&1
  done
  for arn in $(tag_sweep_ids deletion-policy-snapshot-heavy-redis); do
    swept_group="${arn##*:}"
    aws elasticache delete-replication-group --replication-group-id "${swept_group}" \
      --no-retain-primary-cluster --region "${REGION}" >/dev/null 2>&1
  done
  if [ -f "${IDS_FILE}" ]; then
    while IFS=$'\t' read -r kind src_id; do
      [ -n "${src_id}" ] || continue
      if [ "${kind}" = "redshift" ]; then
        snap=$(redshift_snapshot_id "${src_id}")
        if [ -n "${snap}" ]; then
          aws redshift delete-cluster-snapshot --snapshot-identifier "${snap}" \
            --region "${REGION}" >/dev/null 2>&1
        fi
        # A `creating` cluster rejects delete: retry, judging by the delete's own output, not a
        # read probe.
        for _ in $(seq 1 30); do
          del_out=$(aws redshift delete-cluster --cluster-identifier "${src_id}" \
            --skip-final-cluster-snapshot --region "${REGION}" 2>&1) && break
          case "${del_out}" in *ClusterNotFound*) break ;; esac
          sleep 20
        done
      elif [ "${kind}" = "redis" ]; then
        snap=$(redis_snapshot_id "${src_id}")
        if [ -n "${snap}" ]; then
          aws elasticache delete-snapshot --snapshot-name "${snap}" \
            --region "${REGION}" >/dev/null 2>&1
        fi
        for _ in $(seq 1 30); do
          del_out=$(aws elasticache delete-replication-group \
            --replication-group-id "${src_id}" --no-retain-primary-cluster \
            --region "${REGION}" 2>&1) && break
          case "${del_out}" in *ReplicationGroupNotFound*) break ;; esac
          sleep 20
        done
      fi
    done < "${IDS_FILE}"
  fi
  # A `creating` snapshot cannot be deleted, so retry.
  if [ -n "${INFLIGHT_SNAP:-}" ]; then
    for _ in $(seq 1 30); do
      del_out=$(aws elasticache delete-snapshot --snapshot-name "${INFLIGHT_SNAP}" \
        --region "${REGION}" 2>&1) && break
      case "${del_out}" in *SnapshotNotFound*) break ;; esac
      sleep 20
    done
  fi
  # Phase 2a failed half-way: `state destroy` would refuse the stack's own cluster.
  if [ -n "${OWN_NAMESPACE:-}" ]; then
    swap_recorded_namespace "${OWN_NAMESPACE}" >/dev/null 2>&1
  fi
  rm -f "${STATE_TMP}/before" "${STATE_TMP}/after"
  if [ -x "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" --skip-final-snapshot --yes >/dev/null 2>&1
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
    # The versioned bucket keeps the master password after `s3 rm`. Noncurrent only: live state
    # may be the sole record.
    s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX:-}" noncurrent || true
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

echo "==> Phase 1: deploy (Redshift cluster + Redis replication group, both Snapshot policy)"
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

CLUSTER_ID=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | \
  node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const s=JSON.parse(d);process.stdout.write(s.outputs.ClusterId ?? "")})')
GROUP_ID=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | \
  node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const s=JSON.parse(d);process.stdout.write(s.outputs.ReplicationGroupId ?? "")})')
if [ -z "${CLUSTER_ID}" ] || [ -z "${GROUP_ID}" ]; then
  echo "FAIL: deployed outputs not found (cluster=${CLUSTER_ID}, group=${GROUP_ID})" >&2
  exit 1
fi
printf 'redshift\t%s\nredis\t%s\n' "${CLUSTER_ID}" "${GROUP_ID}" > "${IDS_FILE}"
echo "    Cluster=${CLUSTER_ID} ReplicationGroup=${GROUP_ID}"

# Must match cdkd's generated name (final-snapshot/shared.ts): id cut to 28 chars, `-final-`, UTC
# timestamp.
INFLIGHT_SNAP=$(GROUP_ID="${GROUP_ID}" node -e '
  let b = process.env.GROUP_ID.toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/-{2,}/g, "-").replace(/^-+|-+$/g, "");
  if (!/^[a-z]/.test(b)) b = "r" + b;
  b = b.slice(0, 50 - 22).replace(/-+$/, "");
  const ts = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*$/, "").replace("T", "-").toLowerCase();
  process.stdout.write(b + "-final-" + ts);')
echo "==> Phase 1b: delete ${GROUP_ID} out of band with final snapshot ${INFLIGHT_SNAP}"
aws elasticache delete-replication-group --replication-group-id "${GROUP_ID}" \
  --final-snapshot-identifier "${INFLIGHT_SNAP}" --region "${REGION}" >/dev/null

# To cdkd, a record naming another namespace is the same as another cluster under the name.
echo "==> Phase 2a: a cluster that is not the recorded one is neither snapshotted nor deleted (go-to-k/cdkd#8926)"
OWN_NAMESPACE=$(swap_recorded_namespace "arn:aws:redshift:${REGION}:000000000000:namespace:00000000-0000-0000-0000-000000000000")
DESTROY_LOG=$(mktemp)
DESTROY_RC=0
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force 2>&1 | tee "${DESTROY_LOG}" || DESTROY_RC=$?
if [ "${DESTROY_RC}" -ne 2 ]; then
  echo "FAIL: destroy exited ${DESTROY_RC}, not 2, with another cluster under the recorded name" >&2
  exit 1
fi
if ! grep -qF "its ClusterNamespaceArn differs from the recorded one" "${DESTROY_LOG}"; then
  echo "FAIL: destroy did not say that the cluster is not the recorded one" >&2
  exit 1
fi
if ! grep -qF "is already being deleted after cdkd's final snapshot ${INFLIGHT_SNAP}" "${DESTROY_LOG}"; then
  echo "FAIL: destroy did not join the replication group delete already under way (go-to-k/cdkd#7933)" >&2
  exit 1
fi
rm -f "${DESTROY_LOG}"
OTHER_SNAP=$(redshift_snapshot_id "${CLUSTER_ID}")
if [ -n "${OTHER_SNAP}" ]; then
  echo "FAIL: destroy made the final snapshot ${OTHER_SNAP} of a cluster it does not own" >&2
  exit 1
fi
CLUSTER_STATUS=$(aws redshift describe-clusters --cluster-identifier "${CLUSTER_ID}" \
  --region "${REGION}" --query 'Clusters[0].ClusterStatus' --output text)
if [ "${CLUSTER_STATUS}" != "available" ]; then
  echo "FAIL: the cluster destroy refused to delete reads ${CLUSTER_STATUS}, not available" >&2
  exit 1
fi
swap_recorded_namespace "${OWN_NAMESPACE}" >/dev/null
OWN_NAMESPACE=""
rm -f "${STATE_TMP}/before" "${STATE_TMP}/after"
echo "    OK: no snapshot, no delete, record kept"

echo "==> Phase 2b: cdkd destroy (pre-delete final snapshot of the stack's own cluster)"
if ! node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force; then
  echo "FAIL: destroy of the stack's own cluster failed" >&2
  exit 1
fi

assert_gone "Redshift cluster still exists after destroy" \
  aws redshift describe-clusters --cluster-identifier "${CLUSTER_ID}" --region "${REGION}"
assert_gone "Redis replication group still exists after destroy" \
  aws elasticache describe-replication-groups --replication-group-id "${GROUP_ID}" --region "${REGION}"

SNAP_RS_ID=$(redshift_snapshot_id "${CLUSTER_ID}")
if [ -z "${SNAP_RS_ID}" ]; then
  echo "FAIL: no final snapshot created for Redshift cluster ${CLUSTER_ID} (DeletionPolicy: Snapshot ignored)" >&2
  exit 1
fi
SNAP_RS_STATE=$(aws redshift describe-cluster-snapshots --snapshot-identifier "${SNAP_RS_ID}" \
  --region "${REGION}" --query 'Snapshots[0].Status' --output text)
if [ "${SNAP_RS_STATE}" != "available" ]; then
  echo "FAIL: Redshift final snapshot ${SNAP_RS_ID} not available (status=${SNAP_RS_STATE})" >&2
  exit 1
fi
echo "    Redshift path OK: ${SNAP_RS_ID} available for ${CLUSTER_ID}"

SNAP_REDIS_ID=$(redis_snapshot_id "${GROUP_ID}")
if [ -z "${SNAP_REDIS_ID}" ]; then
  echo "FAIL: no final snapshot created for replication group ${GROUP_ID} (DeletionPolicy: Snapshot ignored)" >&2
  exit 1
fi
SNAP_REDIS_STATE=$(aws elasticache describe-snapshots --snapshot-name "${SNAP_REDIS_ID}" \
  --region "${REGION}" --query 'Snapshots[0].SnapshotStatus' --output text)
if [ "${SNAP_REDIS_STATE}" != "available" ]; then
  echo "FAIL: Redis final snapshot ${SNAP_REDIS_ID} not available (status=${SNAP_REDIS_STATE})" >&2
  exit 1
fi
if [ "${SNAP_REDIS_ID}" != "${INFLIGHT_SNAP}" ]; then
  echo "FAIL: replication group final snapshot is ${SNAP_REDIS_ID}, not the in-flight delete's ${INFLIGHT_SNAP} (go-to-k/cdkd#7933)" >&2
  exit 1
fi
echo "    ElastiCache path OK: ${SNAP_REDIS_ID} available for ${GROUP_ID}"

assert_gone "state file still present after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

echo "==> Phase 3: deleting the two final snapshots (test artifacts)"
aws redshift delete-cluster-snapshot --snapshot-identifier "${SNAP_RS_ID}" --region "${REGION}" >/dev/null
aws elasticache delete-snapshot --snapshot-name "${SNAP_REDIS_ID}" --region "${REGION}" >/dev/null

# Snapshot deletes are async ('deleting' lingers): poll before calling it a leak.
RS_GONE=0
for _ in $(seq 1 24); do
  if gone_probe aws redshift describe-cluster-snapshots \
    --snapshot-identifier "${SNAP_RS_ID}" --region "${REGION}"; then
    RS_GONE=1
    break
  fi
  # An empty Snapshots list is a success response, so it also means gone.
  RS_REMAINING=$(aws redshift describe-cluster-snapshots \
    --snapshot-identifier "${SNAP_RS_ID}" --region "${REGION}" \
    --query 'length(Snapshots)' --output text)
  if [ "${RS_REMAINING}" = "0" ]; then
    RS_GONE=1
    break
  fi
  sleep 5
done
if [ "${RS_GONE}" -ne 1 ]; then
  echo "FAIL: Redshift final snapshot ${SNAP_RS_ID} still present after artifact cleanup" >&2
  exit 1
fi
REDIS_GONE=0
for _ in $(seq 1 24); do
  if gone_probe aws elasticache describe-snapshots --snapshot-name "${SNAP_REDIS_ID}" \
    --region "${REGION}"; then
    REDIS_GONE=1
    break
  fi
  # An empty Snapshots list is a success response, so it also means gone.
  REMAINING=$(aws elasticache describe-snapshots --snapshot-name "${SNAP_REDIS_ID}" \
    --region "${REGION}" --query 'length(Snapshots)' --output text)
  if [ "${REMAINING}" = "0" ]; then
    REDIS_GONE=1
    break
  fi
  sleep 5
done
if [ "${REDIS_GONE}" -ne 1 ]; then
  echo "FAIL: Redis final snapshot ${SNAP_REDIS_ID} still present after artifact cleanup" >&2
  exit 1
fi
rm -f "${IDS_FILE}"

echo "==> Final teardown + state-version sweep"
cleanup
trap - EXIT INT TERM
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "deletion-policy-snapshot-heavy state teardown"

echo "PASS: DeletionPolicy: Snapshot honored for Redshift Cluster + ElastiCache ReplicationGroup, zero orphans, zero surviving state versions"
