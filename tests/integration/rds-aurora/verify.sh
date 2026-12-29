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

# State versions can hold the resolved master password; source this before `cd` so `cleanup`
# always has the helper.
REPO_ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
. "${REPO_ROOT}/tests/integration/s3-versions.sh"
. "${REPO_ROOT}/tests/integration/revert-identity.sh"

cd "$(dirname "$0")"

STACK="RdsAuroraStack"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
# Tags the EngineCluster so cleanup sweeps only this run's clusters, never a peer's.
export CDKD_TEST_RUN_ID="rds-aurora-$(date +%s)-$$"
# Must match the GlobalCluster name lib/ derives from the run id.
GLOBAL_CLUSTER_NAME="rdsaurorastack-${CDKD_TEST_RUN_ID}"
GLOBAL_MEMBER_ID=""
UPGRADE_CLUSTER_ID=""
UPGRADE_WRITER_ID=""
UPGRADE_PARAMS16=""
UPGRADE_PARAMS17=""
REPLICA_CLUSTER_ID=""
REPLICA_SOURCE_ID=""

EXPECTED_MONITORING_INTERVAL=60
EXPECTED_IAM_AUTH="true"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

DB_CLUSTER_ID=""
PARAMS_NAME=""
# Out-of-band member is not in cdkd state: cleanup must delete it first. Set just before the
# create.
OOB_INSTANCE_ID=""
DESTROY_2B_LOG=""
EVENT_KEYS_2B=""
EVENTS_2B=""
REVERT_1A_LOG=""
REVERT_1A_DIR=""
REVERT_8448_LOG=""
REVERT_8448_DIR=""
DEPLOY_1C_LOG=""
DEPLOY_2_LOG=""
ENGINE_CLUSTER_OLD=""
ENGINE_CLUSTER_NEW=""
DEPLOY_2C_LOG=""
ENGINE_SWAP_START=""
# RUN_START: UTC, second precision, compared as a prefix against SnapshotCreateTime.
AURORA_CLUSTER_ID=""
RUN_START=""

# Must fail (rc 1) on an unreadable listing or timestamp, so an error is never read as "none".
this_run_cluster_snapshots() { # usage: this_run_cluster_snapshots <cluster id>
  local out
  out=$(aws rds describe-db-cluster-snapshots --db-cluster-identifier "$1" \
    --snapshot-type manual --region "${REGION}" --output json) || return 1
  echo "${out}" | jq -r --arg start "${RUN_START}" '
    .DBClusterSnapshots
    | if all(.[]; (.SnapshotCreateTime // "") | test("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+(\\+00:00|Z)$"))
      then .[] | select(.SnapshotCreateTime[0:19] >= $start) | .DBClusterSnapshotIdentifier
      else error("unreadable SnapshotCreateTime") end'
}

delete_oob_instance() { # usage: delete_oob_instance <instance id>
  aws rds wait db-instance-available --db-instance-identifier "$1" --region "${REGION}" || true
  aws rds delete-db-instance --db-instance-identifier "$1" --region "${REGION}" >/dev/null || return 1
  aws rds wait db-instance-deleted --db-instance-identifier "$1" --region "${REGION}"
}

TG_TYPE="AWS::RDS::DBProxyTargetGroup"
tg_field() { # usage: tg_field <jq path under the resource, e.g. .physicalId>
  local state
  state=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -) || return 1
  echo "${state}" | jq -r --arg t "${TG_TYPE}" "[.resources | to_entries[] | select(.value.resourceType == \$t) | .value${1}] | first // \"\""
}
tg_tags() { # usage: tg_tags <target group arn>
  aws rds list-tags-for-resource --resource-name "$1" --region "${REGION}" \
    --query "join(' ', sort(TagList[?!starts_with(Key, 'aws:')].join('=', [Key, Value]) || \`[]\`))" \
    --output text
}
seed_tg_cc_api() {
  local state seeded
  state=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -) || return 1
  seeded=$(echo "${state}" | jq --arg t "${TG_TYPE}" \
    '.resources |= with_entries(if .value.resourceType == $t then .value.provisionedBy = "cc-api" else . end)') || return 1
  printf '%s\n' "${seeded}" | aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null || return 1
  [ "$(tg_field .provisionedBy)" = "cc-api" ] || { echo "FAIL: seeding the target group record to cc-api did not stick" >&2; return 1; }
}

seed_aurora_cc_api() {
  local state seeded by
  state=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -) || return 1
  # Drop ccUnsetKeysAtCapture: SDK-read omissions carried to a Cloud Control read invent
  # AllocatedStorage drift.
  seeded=$(echo "${state}" | jq -e '.resources |= with_entries(
    if .value.resourceType == "AWS::RDS::DBCluster" and (.key | test("^AuroraCluster"))
    then .value.provisionedBy = "cc-api" | del(.value.ccUnsetKeysAtCapture)
    else . end)') || return 1
  printf '%s\n' "${seeded}" | aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null || return 1
  state=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -) || return 1
  by=$(echo "${state}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBCluster" and (.key | test("^AuroraCluster"))) | .value.provisionedBy // "sdk"] | first // ""')
  [ "${by}" = "cc-api" ] || { echo "FAIL: seeding the L2 AuroraCluster record to cc-api did not stick (got '${by}')" >&2; return 1; }
}

deployment_event_keys() {
  local listed
  listed="$(aws s3api list-objects-v2 --bucket "${STATE_BUCKET}" \
    --prefix "cdkd/${STACK}/${REGION}/deployments/" --output json)" || return 1
  printf '%s' "${listed}" | jq -r '.Contents // [] | .[].Key | select(endswith(".jsonl"))' | LC_ALL=C sort
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS RDS resources"
  # Keep `state destroy` stderr visible: a partial failure otherwise leaves silent orphans.
  set +eu
  [ -n "${DESTROY_2B_LOG}" ] && rm -f "${DESTROY_2B_LOG}"
  [ -n "${EVENT_KEYS_2B}" ] && rm -f "${EVENT_KEYS_2B}"
  [ -n "${EVENTS_2B}" ] && rm -f "${EVENTS_2B}"
  [ -n "${DEPLOY_1C_LOG}" ] && rm -f "${DEPLOY_1C_LOG}"
  [ -n "${REVERT_1A_LOG}" ] && rm -f "${REVERT_1A_LOG}"
  [ -n "${REVERT_1A_DIR}" ] && rm -rf "${REVERT_1A_DIR}"
  [ -n "${REVERT_8448_LOG}" ] && rm -f "${REVERT_8448_LOG}"
  [ -n "${REVERT_8448_DIR}" ] && rm -rf "${REVERT_8448_DIR}"
  [ -n "${DEPLOY_2_LOG}" ] && rm -f "${DEPLOY_2_LOG}"
  [ -n "${DEPLOY_2C_LOG}" ] && rm -f "${DEPLOY_2C_LOG}"
  if [ -n "${OOB_INSTANCE_ID}" ]; then
    delete_oob_instance "${OOB_INSTANCE_ID}" || true
  fi
  # RDS never deletes exported-log groups. Delete by exact name (lower-cased cluster id), never by
  # prefix.
  LOG_CLUSTER_ID="${DB_CLUSTER_ID}"
  if [ -z "${LOG_CLUSTER_ID}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    LOG_CLUSTER_ID=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null |
      jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBCluster" and (.key | test("SecurityCluster"))) | .value.physicalId // empty] | first // ""')
  fi
  # RDS refuses to delete a cluster mid-upgrade; the writer can still read `upgrading` after the
  # cluster is `available`.
  if [ -n "${UPGRADE_CLUSTER_ID}" ]; then
    for _ in $(seq 1 120); do
      UPGRADE_STATUS_CLEAN=$(aws rds describe-db-clusters --db-cluster-identifier "${UPGRADE_CLUSTER_ID}" \
        --region "${REGION}" --query 'DBClusters[0].Status' --output text 2>&1)
      UPGRADE_WRITER_STATUS_CLEAN=""
      [ -n "${UPGRADE_WRITER_ID}" ] && UPGRADE_WRITER_STATUS_CLEAN=$(aws rds describe-db-instances \
        --db-instance-identifier "${UPGRADE_WRITER_ID}" --region "${REGION}" \
        --query 'DBInstances[0].DBInstanceStatus' --output text 2>&1)
      case "${UPGRADE_STATUS_CLEAN} ${UPGRADE_WRITER_STATUS_CLEAN}" in
        upgrading* | modifying* | *" upgrading" | *" modifying") sleep 30 ;;
        *) break ;;
      esac
    done
  fi
  # Read ids before `state destroy` removes the record. RDS refuses to delete a cluster or
  # instance still `creating`.
  if [ -z "${REPLICA_CLUSTER_ID}${REPLICA_SOURCE_ID}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    REPLICA_STATE_CLEAN=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null || true)
    if [ -n "${REPLICA_STATE_CLEAN}" ]; then
      REPLICA_CLUSTER_ID=$(jq -r '.resources.ReplicaCluster.physicalId // ""' <<<"${REPLICA_STATE_CLEAN}" 2>/dev/null)
      REPLICA_SOURCE_ID=$(jq -r '.resources.ReplicaSourceInstance.physicalId // ""' <<<"${REPLICA_STATE_CLEAN}" 2>/dev/null)
    fi
  fi
  if [ -n "${REPLICA_CLUSTER_ID}${REPLICA_SOURCE_ID}" ]; then
    for _ in $(seq 1 120); do
      REPLICA_STATUS_CLEAN=""
      [ -n "${REPLICA_CLUSTER_ID}" ] && REPLICA_STATUS_CLEAN=$(aws rds describe-db-clusters \
        --db-cluster-identifier "${REPLICA_CLUSTER_ID}" --region "${REGION}" \
        --query 'DBClusters[0].Status' --output text 2>&1)
      REPLICA_SOURCE_STATUS_CLEAN=""
      [ -n "${REPLICA_SOURCE_ID}" ] && REPLICA_SOURCE_STATUS_CLEAN=$(aws rds describe-db-instances \
        --db-instance-identifier "${REPLICA_SOURCE_ID}" --region "${REGION}" \
        --query 'DBInstances[0].DBInstanceStatus' --output text 2>&1)
      case "${REPLICA_STATUS_CLEAN} ${REPLICA_SOURCE_STATUS_CLEAN}" in
        creating* | backing-up* | modifying* | *" creating" | *" backing-up" | *" modifying") sleep 30 ;;
        *) break ;;
      esac
    done
  fi
  if [ -x "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    # --skip-final-snapshot: the policy-less cluster defaults to Snapshot, which would outlive the
    # run or be refused while `creating`.
    node "${LOCAL_DIST}" state destroy "${STACK}" \
      --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" \
      --remove-protection \
      --skip-final-snapshot \
      --yes
  fi
  if [ -n "${DB_CLUSTER_ID}" ]; then
    aws rds modify-db-cluster \
      --db-cluster-identifier "${DB_CLUSTER_ID}" \
      --region "${REGION}" \
      --no-deletion-protection \
      --apply-immediately >/dev/null 2>&1 || true
    aws rds delete-db-cluster \
      --db-cluster-identifier "${DB_CLUSTER_ID}" \
      --region "${REGION}" \
      --skip-final-snapshot >/dev/null 2>&1 || true
  fi
  # Order: writer, cluster, parameter groups, each waiting; RDS refuses to delete a cluster with
  # members or a group in use.
  if [ -n "${UPGRADE_WRITER_ID}" ]; then
    if UPGRADE_DELETE_OUT=$(aws rds delete-db-instance --db-instance-identifier "${UPGRADE_WRITER_ID}" \
      --region "${REGION}" --skip-final-snapshot 2>&1); then
      aws rds wait db-instance-deleted --db-instance-identifier "${UPGRADE_WRITER_ID}" --region "${REGION}" >/dev/null 2>&1
    elif grep -qiE 'already being deleted|deleting' <<<"${UPGRADE_DELETE_OUT}"; then
      aws rds wait db-instance-deleted --db-instance-identifier "${UPGRADE_WRITER_ID}" --region "${REGION}" >/dev/null 2>&1
    elif ! grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${UPGRADE_DELETE_OUT}"; then
      echo "WARN: cleanup could not delete the #5639 UpgradeWriter ${UPGRADE_WRITER_ID}; delete it by hand: ${UPGRADE_DELETE_OUT}" >&2
    fi
  fi
  if [ -n "${UPGRADE_CLUSTER_ID}" ]; then
    if UPGRADE_DELETE_OUT=$(aws rds delete-db-cluster --db-cluster-identifier "${UPGRADE_CLUSTER_ID}" \
      --region "${REGION}" --skip-final-snapshot 2>&1); then
      aws rds wait db-cluster-deleted --db-cluster-identifier "${UPGRADE_CLUSTER_ID}" --region "${REGION}" >/dev/null 2>&1
    elif grep -qiE 'already being deleted|deleting' <<<"${UPGRADE_DELETE_OUT}"; then
      aws rds wait db-cluster-deleted --db-cluster-identifier "${UPGRADE_CLUSTER_ID}" --region "${REGION}" >/dev/null 2>&1
    elif ! grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${UPGRADE_DELETE_OUT}"; then
      echo "WARN: cleanup could not delete the #5639 UpgradeCluster ${UPGRADE_CLUSTER_ID}; delete it by hand: ${UPGRADE_DELETE_OUT}" >&2
    fi
  fi
  for upgrade_params in "${UPGRADE_PARAMS16}" "${UPGRADE_PARAMS17}"; do
    [ -n "${upgrade_params}" ] || continue
    if ! UPGRADE_DELETE_OUT=$(aws rds delete-db-parameter-group --db-parameter-group-name "${upgrade_params}" \
      --region "${REGION}" 2>&1); then
      grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${UPGRADE_DELETE_OUT}" \
        || echo "WARN: cleanup could not delete the #5639 parameter group ${upgrade_params}; delete it by hand: ${UPGRADE_DELETE_OUT}" >&2
    fi
  done
  if [ -n "${PARAMS_NAME}" ]; then
    # Wait only on a `deleting` cluster: one left `available` would hold the waiter for 30
    # minutes.
    if [ -n "${DB_CLUSTER_ID}" ] && [ "$(aws rds describe-db-clusters \
      --db-cluster-identifier "${DB_CLUSTER_ID}" --region "${REGION}" \
      --query 'DBClusters[0].Status' --output text 2>/dev/null)" = "deleting" ]; then
      aws rds wait db-cluster-deleted --db-cluster-identifier "${DB_CLUSTER_ID}" \
        --region "${REGION}" >/dev/null 2>&1 || true
    fi
    if ! PARAMS_DELETE_OUT=$(aws rds delete-db-cluster-parameter-group \
      --db-cluster-parameter-group-name "${PARAMS_NAME}" --region "${REGION}" 2>&1); then
      grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${PARAMS_DELETE_OUT}" \
        || echo "WARN: cleanup could not delete the #2762 parameter group ${PARAMS_NAME}: ${PARAMS_DELETE_OUT}" >&2
    fi
  fi
  if [ -n "${LOG_CLUSTER_ID}" ]; then
    LOG_CLUSTER_LOWER=$(printf '%s' "${LOG_CLUSTER_ID}" | tr '[:upper:]' '[:lower:]')
    for log_type in postgresql iam-db-auth-error; do
      LOG_GROUP="/aws/rds/cluster/${LOG_CLUSTER_LOWER}/${log_type}"
      if LOG_DELETE_OUT=$(aws logs delete-log-group --log-group-name "${LOG_GROUP}" --region "${REGION}" 2>&1); then
        echo "    cleanup: deleted log group ${LOG_GROUP}"
      elif ! grep -q 'ResourceNotFoundException' <<<"${LOG_DELETE_OUT}"; then
        echo "    WARN: cleanup could not delete log group ${LOG_GROUP}; delete it by hand: ${LOG_DELETE_OUT}" >&2
      fi
    done
  fi
  # Sweep by tag only when a forced swap may have left an unrecorded replacement; match this run's
  # `cdkd-integ-run` tag, never a peer run's.
  ENGINE_CLUSTERS_THIS_RUN=""
  if [ -z "${ENGINE_CLUSTER_NEW}" ] && [ -n "${ENGINE_SWAP_START}" ]; then
    ENGINE_CLUSTERS_THIS_RUN=$(aws rds describe-db-clusters --region "${REGION}" \
      --query "DBClusters[?starts_with(DBClusterIdentifier, 'rdsaurorastack-enginecluster') && DBClusterIdentifier != '${ENGINE_CLUSTER_OLD}' && ClusterCreateTime >= '${ENGINE_SWAP_START}' && length(TagList[?Key=='cdkd-integ-run' && Value=='${CDKD_TEST_RUN_ID}'] || \`[]\`) > \`0\`].DBClusterIdentifier" \
      --output text 2>/dev/null | tr '\t' ' ')
  fi
  for engine_cluster in ${ENGINE_CLUSTER_OLD} ${ENGINE_CLUSTER_NEW} ${ENGINE_CLUSTERS_THIS_RUN}; do
    aws rds delete-db-cluster \
      --db-cluster-identifier "${engine_cluster}" \
      --region "${REGION}" \
      --skip-final-snapshot >/dev/null 2>&1 || true
  done
  # A member must leave before either delete. Also list the global cluster's members: one may not
  # be in state yet.
  GLOBAL_MEMBER_ARNS_CLEAN=$(aws rds describe-global-clusters --global-cluster-identifier "${GLOBAL_CLUSTER_NAME}" \
    --region "${REGION}" --query "join(' ', GlobalClusters[0].GlobalClusterMembers[].DBClusterArn || \`[]\`)" --output text 2>/dev/null)
  if [ -n "${GLOBAL_MEMBER_ID}" ]; then
    GLOBAL_MEMBER_ARN_CLEAN=$(aws rds describe-db-clusters --db-cluster-identifier "${GLOBAL_MEMBER_ID}" \
      --region "${REGION}" --query 'DBClusters[0].DBClusterArn' --output text 2>/dev/null)
    case " ${GLOBAL_MEMBER_ARNS_CLEAN} " in
      *" ${GLOBAL_MEMBER_ARN_CLEAN} "*) ;;
      *) [ -n "${GLOBAL_MEMBER_ARN_CLEAN}" ] && [ "${GLOBAL_MEMBER_ARN_CLEAN}" != "None" ] \
        && GLOBAL_MEMBER_ARNS_CLEAN="${GLOBAL_MEMBER_ARNS_CLEAN} ${GLOBAL_MEMBER_ARN_CLEAN}" ;;
    esac
  fi
  [ "${GLOBAL_MEMBER_ARNS_CLEAN}" = "None" ] && GLOBAL_MEMBER_ARNS_CLEAN=""
  for member_arn in ${GLOBAL_MEMBER_ARNS_CLEAN}; do
    case "${member_arn}" in arn:*:cluster:?*) ;; *) continue ;; esac
    aws rds remove-from-global-cluster --global-cluster-identifier "${GLOBAL_CLUSTER_NAME}" \
      --db-cluster-identifier "${member_arn}" --region "${REGION}" >/dev/null 2>&1 || true
  done
  if [ -n "${GLOBAL_MEMBER_ARNS_CLEAN}" ]; then
    # Detach is asynchronous; RDS refuses either delete until the member list is empty.
    for _ in $(seq 1 60); do
      GLOBAL_MEMBERS_CLEAN=$(aws rds describe-global-clusters --global-cluster-identifier "${GLOBAL_CLUSTER_NAME}" \
        --region "${REGION}" --query "length(GlobalClusters[0].GlobalClusterMembers || \`[]\`)" --output text 2>&1)
      [ "${GLOBAL_MEMBERS_CLEAN}" = "0" ] && break
      grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${GLOBAL_MEMBERS_CLEAN}" && break
      sleep 10
    done
  fi
  for member_arn in ${GLOBAL_MEMBER_ARNS_CLEAN}; do
    case "${member_arn}" in arn:*:cluster:?*) ;; *) continue ;; esac
    member_id="${member_arn##*:cluster:}"
    # A just-detached cluster stays `modifying` for a while.
    for _ in $(seq 1 60); do
      MEMBER_STATUS_CLEAN=$(aws rds describe-db-clusters --db-cluster-identifier "${member_id}" \
        --region "${REGION}" --query 'DBClusters[0].Status' --output text 2>&1)
      [ "${MEMBER_STATUS_CLEAN}" = "available" ] && break
      grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${MEMBER_STATUS_CLEAN}" && break
      sleep 10
    done
    if ! MEMBER_DELETE_OUT=$(aws rds delete-db-cluster --db-cluster-identifier "${member_id}" \
      --region "${REGION}" --skip-final-snapshot 2>&1); then
      grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${MEMBER_DELETE_OUT}" \
        || echo "WARN: cleanup could not delete the #5639 global-cluster member ${member_id}; delete it by hand: ${MEMBER_DELETE_OUT}" >&2
    fi
  done
  # Replica first: RDS keeps the source instance while a replica reads from it.
  if [ -n "${REPLICA_CLUSTER_ID}" ]; then
    if REPLICA_DELETE_OUT=$(aws rds delete-db-cluster --db-cluster-identifier "${REPLICA_CLUSTER_ID}" \
      --region "${REGION}" --skip-final-snapshot 2>&1); then
      aws rds wait db-cluster-deleted --db-cluster-identifier "${REPLICA_CLUSTER_ID}" --region "${REGION}" >/dev/null 2>&1
    elif grep -qiE 'already being deleted|deleting' <<<"${REPLICA_DELETE_OUT}"; then
      aws rds wait db-cluster-deleted --db-cluster-identifier "${REPLICA_CLUSTER_ID}" --region "${REGION}" >/dev/null 2>&1
    elif ! grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${REPLICA_DELETE_OUT}"; then
      echo "WARN: cleanup could not delete the #5639 ReplicaCluster ${REPLICA_CLUSTER_ID}; delete it by hand: ${REPLICA_DELETE_OUT}" >&2
    fi
  fi
  if [ -n "${REPLICA_SOURCE_ID}" ]; then
    if REPLICA_DELETE_OUT=$(aws rds delete-db-instance --db-instance-identifier "${REPLICA_SOURCE_ID}" \
      --region "${REGION}" --skip-final-snapshot --delete-automated-backups 2>&1); then
      :
    elif grep -qiE 'already being deleted|deleting' <<<"${REPLICA_DELETE_OUT}"; then
      :
    elif ! grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${REPLICA_DELETE_OUT}"; then
      echo "WARN: cleanup could not delete the #5639 ReplicaSourceInstance ${REPLICA_SOURCE_ID}; delete it by hand: ${REPLICA_DELETE_OUT}" >&2
    fi
  fi
  if ! GLOBAL_DELETE_OUT=$(aws rds delete-global-cluster \
    --global-cluster-identifier "${GLOBAL_CLUSTER_NAME}" --region "${REGION}" 2>&1); then
    grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${GLOBAL_DELETE_OUT}" \
      || echo "WARN: cleanup could not delete the #5639 global cluster ${GLOBAL_CLUSTER_NAME}; delete it by hand: ${GLOBAL_DELETE_OUT}" >&2
  fi
  if [ -n "${DB_CLUSTER_ID}" ] && [ -n "${RUN_START}" ]; then
    if ! SEC_SNAPS_TO_CLEAN=$(this_run_cluster_snapshots "${DB_CLUSTER_ID}"); then
      echo "    WARN: cleanup could not list the manual snapshots of ${DB_CLUSTER_ID}; check for a leftover by hand" >&2
      SEC_SNAPS_TO_CLEAN=""
    fi
    for snap in ${SEC_SNAPS_TO_CLEAN}; do
      aws rds wait db-cluster-snapshot-available --db-cluster-snapshot-identifier "${snap}" --region "${REGION}"
      aws rds delete-db-cluster-snapshot --db-cluster-snapshot-identifier "${snap}" --region "${REGION}" >/dev/null \
        && echo "    cleanup: deleted this run's manual snapshot ${snap}"
    done
  fi
  # RDS takes a manual `preupgrade-*` snapshot before a major upgrade, and no destroy deletes it.
  if [ -n "${UPGRADE_CLUSTER_ID}" ] && [ -n "${RUN_START}" ]; then
    if ! UPGRADE_SNAPS_TO_CLEAN=$(this_run_cluster_snapshots "${UPGRADE_CLUSTER_ID}"); then
      echo "    WARN: cleanup could not list the manual snapshots of ${UPGRADE_CLUSTER_ID}; check for a leftover preupgrade-* by hand" >&2
      UPGRADE_SNAPS_TO_CLEAN=""
    fi
    for snap in ${UPGRADE_SNAPS_TO_CLEAN}; do
      aws rds wait db-cluster-snapshot-available --db-cluster-snapshot-identifier "${snap}" --region "${REGION}"
      aws rds delete-db-cluster-snapshot --db-cluster-snapshot-identifier "${snap}" --region "${REGION}" >/dev/null \
        && echo "    cleanup: deleted this run's manual snapshot ${snap}"
    done
  fi
  if [ -n "${AURORA_CLUSTER_ID}" ] && [ -n "${RUN_START}" ]; then
    if ! SNAPS_TO_CLEAN=$(this_run_cluster_snapshots "${AURORA_CLUSTER_ID}"); then
      echo "    WARN: cleanup could not list the manual snapshots of ${AURORA_CLUSTER_ID}; check for a leftover rds-snapshot-* by hand" >&2
      SNAPS_TO_CLEAN=""
    fi
    for snap in ${SNAPS_TO_CLEAN}; do
      aws rds wait db-cluster-snapshot-available --db-cluster-snapshot-identifier "${snap}" --region "${REGION}"
      aws rds delete-db-cluster-snapshot --db-cluster-snapshot-identifier "${snap}" --region "${REGION}" >/dev/null \
        && echo "    cleanup: deleted this run's manual snapshot ${snap}"
    done
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  # NONCURRENT only: this also runs from failure traps, where live state.json may be the only
  # record of a resource.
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
echo "==> Phase 1: deploy with the local binary (run start ${RUN_START}Z)"
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
if [ -z "${STATE}" ]; then
  echo "FAIL: no state file at s3://${STATE_BUCKET}/${STATE_KEY} after deploy" >&2
  exit 1
fi
seed_aurora_cc_api
STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)

DB_CLUSTER_ID=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBCluster" and (.key | test("SecurityCluster"))) | .value.physicalId] | first // ""')
if [ -z "${DB_CLUSTER_ID}" ] || [ "${DB_CLUSTER_ID}" = "null" ]; then
  echo "FAIL: could not resolve the SecurityCluster DBCluster identifier from state" >&2
  echo "${STATE}" | jq '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBCluster") | {key, physicalId: .value.physicalId}]'
  exit 1
fi
echo "    resolved SecurityCluster identifier: ${DB_CLUSTER_ID}"

AURORA_CLUSTER_ID=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBCluster" and (.key | test("^AuroraCluster"))) | .value.physicalId] | first // ""')
AURORA_PROVISIONED_BY=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBCluster" and (.key | test("^AuroraCluster"))) | .value.provisionedBy // "sdk"] | first // ""')
if [ -z "${AURORA_CLUSTER_ID}" ] || [ "${AURORA_CLUSTER_ID}" = "null" ]; then
  echo "FAIL: could not resolve the L2 AuroraCluster identifier from state" >&2
  exit 1
fi
if [ "${AURORA_PROVISIONED_BY}" != "cc-api" ]; then
  echo "FAIL: #3993 premise: the L2 AuroraCluster is routed via '${AURORA_PROVISIONED_BY}', expected 'cc-api'" >&2
  exit 1
fi
echo "    OK: L2 AuroraCluster ${AURORA_CLUSTER_ID} is provisionedBy=cc-api (#3993 premise)"
AURORA_DELETION_POLICY=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBCluster" and (.key | test("^AuroraCluster"))) | .value.deletionPolicy // "absent"] | first // ""')
if [ "${AURORA_DELETION_POLICY}" != "Delete" ]; then
  echo "FAIL: #3993 premise: the L2 AuroraCluster records DeletionPolicy '${AURORA_DELETION_POLICY}', expected 'Delete'" >&2
  exit 1
fi

# An absent provisionedBy on an existing record is a legacy SDK one; an absent record is not.
WRITER_PROVISIONED_BY=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBInstance" and (.key | test("^AuroraClusterWriter"))) | .value.provisionedBy // "sdk"] | first // "<no writer record>"')
if [ "${WRITER_PROVISIONED_BY}" != "sdk" ]; then
  echo "FAIL: #2762: the L2 writer instance is routed via '${WRITER_PROVISIONED_BY}', expected 'sdk' (PromotionTier still SDK-unwired)" >&2
  exit 1
fi
WRITER_ID=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBInstance" and (.key | test("^AuroraClusterWriter"))) | .value.physicalId] | first // ""')
if [ -z "${WRITER_ID}" ] || [ "${WRITER_ID}" = "null" ]; then
  echo "FAIL: could not resolve the L2 writer instance identifier from state" >&2
  exit 1
fi
WRITER_TIER=$(aws rds describe-db-instances --db-instance-identifier "${WRITER_ID}" \
  --region "${REGION}" --query 'DBInstances[0].PromotionTier' --output text)
if [ "${WRITER_TIER}" != "0" ]; then
  echo "FAIL: #2762: the writer ${WRITER_ID} has PromotionTier '${WRITER_TIER}', expected 0" >&2
  exit 1
fi
echo "    OK: L2 writer ${WRITER_ID} is provisionedBy=sdk with PromotionTier 0 (#2762)"

CLUSTER_PROVISIONED_BY=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBCluster" and (.key | test("SecurityCluster"))) | .value.provisionedBy] | first // "sdk"')
if [ "${CLUSTER_PROVISIONED_BY}" != "sdk" ]; then
  echo "FAIL: SecurityCluster routed via '${CLUSTER_PROVISIONED_BY}', expected 'sdk' (a set prop is still SDK-unwired → CC-API routing)" >&2
  exit 1
fi
echo "    OK: SecurityCluster provisionedBy=sdk (no SDK-unwired CC-API flip)"

# RDS may list more availability zones than declared.
ENGINE_AZ_RECORD=$(echo "${STATE}" | jq -r '.resources.EngineCluster | "\(.provisionedBy // "sdk") \(.properties.EngineMode // "absent") \((.properties.AvailabilityZones // []) | length)"')
if [ "${ENGINE_AZ_RECORD}" != "sdk provisioned 2" ]; then
  echo "FAIL: #5639: EngineCluster record [provisionedBy, EngineMode, declared zone count] is '${ENGINE_AZ_RECORD}', want 'sdk provisioned 2' (EngineMode / AvailabilityZones still SDK-unwired, so the cluster routed via Cloud Control)" >&2
  exit 1
fi
ENGINE_AZ_DECLARED=$(echo "${STATE}" | jq -r '.resources.EngineCluster.properties.AvailabilityZones | sort | join(",")')
ENGINE_AZ_CLUSTER_ID=$(echo "${STATE}" | jq -r '.resources.EngineCluster.physicalId // ""')
engine_cluster_azs() {
  local out
  out=$(aws rds describe-db-clusters --db-cluster-identifier "${ENGINE_AZ_CLUSTER_ID}" \
    --region "${REGION}" --output json) || return 1
  echo "${out}" | jq -r '.DBClusters[0] | "\(.EngineMode // "absent") \((.AvailabilityZones // []) | sort | join(","))"'
}
if [ -z "${ENGINE_AZ_CLUSTER_ID}" ]; then
  echo "FAIL: #5639: could not resolve the EngineCluster identifier from state" >&2
  exit 1
fi
ENGINE_AZ_LIVE=$(engine_cluster_azs) || { echo "FAIL: #5639: DescribeDBClusters on the EngineCluster failed" >&2; exit 1; }
if [ "${ENGINE_AZ_LIVE%% *}" != "provisioned" ]; then
  echo "FAIL: #5639: EngineCluster live EngineMode is '${ENGINE_AZ_LIVE%% *}', want 'provisioned'" >&2
  exit 1
fi
for zone in $(echo "${ENGINE_AZ_DECLARED}" | tr ',' ' '); do
  case ",${ENGINE_AZ_LIVE#* }," in
    *",${zone},"*) ;;
    *)
      echo "FAIL: #5639: declared zone ${zone} is not among the EngineCluster's live zones '${ENGINE_AZ_LIVE#* }'" >&2
      exit 1
      ;;
  esac
done
echo "    OK: EngineCluster provisionedBy=sdk, EngineMode provisioned, zones ${ENGINE_AZ_DECLARED} live (#5639)"

# MasterUserAuthenticationType is write-only (no Describe field), so only the route and the state
# record can be checked.
ENGINE_ROUTE=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBCluster" and (.key | test("EngineCluster"))) | "\(.value.provisionedBy // "sdk") \(.value.properties.MasterUserAuthenticationType // "absent")"] | first // "<no EngineCluster record>"')
if [ "${ENGINE_ROUTE}" != "sdk password" ]; then
  echo "FAIL: #5639: EngineCluster [provisionedBy, recorded MasterUserAuthenticationType] is '${ENGINE_ROUTE}', want 'sdk password' (MasterUserAuthenticationType is still SDK-unwired, so the cluster routed via Cloud Control)" >&2
  exit 1
fi
echo "    OK: EngineCluster provisionedBy=sdk with MasterUserAuthenticationType password (#5639)"

# Forwarding `requested`/`enabled` count as on. A describe may omit ClusterScalabilityType when it
# is the `standard` default.
ENGINE_CLUSTER_ID=$(echo "${STATE}" | jq -r '.resources.EngineCluster.physicalId // ""')
if [ -z "${ENGINE_CLUSTER_ID}" ]; then
  echo "FAIL: #5639: could not resolve the EngineCluster identifier from state" >&2
  exit 1
fi
engine_cluster_5639() {
  local out
  out=$(aws rds describe-db-clusters --db-cluster-identifier "${ENGINE_CLUSTER_ID}" \
    --region "${REGION}" --output json) || return 1
  echo "${out}" | jq -r '.DBClusters[0] | [(.BacktrackWindow // "absent" | tostring), (.LocalWriteForwardingStatus // "absent" | if . == "enabled" or . == "requested" then "on" elif . == "disabled" or . == "absent" then "off" else . end), (.ClusterScalabilityType // "standard")] | join(" ")'
}
ENGINE_5639=$(engine_cluster_5639) || { echo "FAIL: #5639: DescribeDBClusters on the EngineCluster failed" >&2; exit 1; }
if [ "${ENGINE_5639}" != "3600 on standard" ]; then
  echo "FAIL: #5639: phase 1: EngineCluster [BacktrackWindow, write forwarding, ClusterScalabilityType] is '${ENGINE_5639}', want '3600 on standard' (CreateDBCluster did not send them, or returned before forwarding settled)" >&2
  exit 1
fi
echo "    OK: phase 1: EngineCluster backtracks 3600 s, forwards writes, scalability standard (#5639)"

GLOBAL_MEMBER_RECORD=$(echo "${STATE}" | jq -r '.resources.GlobalMemberCluster | "\(.provisionedBy // "sdk") \(.properties.GlobalClusterIdentifier // "absent")"')
if [ "${GLOBAL_MEMBER_RECORD}" != "sdk ${GLOBAL_CLUSTER_NAME}" ]; then
  echo "FAIL: #5639: phase 1: GlobalMemberCluster record [provisionedBy, GlobalClusterIdentifier] is '${GLOBAL_MEMBER_RECORD}', want 'sdk ${GLOBAL_CLUSTER_NAME}' (a property it declares, GlobalClusterIdentifier or EnableGlobalWriteForwarding, is still SDK-unwired, so the cluster routed via Cloud Control)" >&2
  exit 1
fi
GLOBAL_MEMBER_ID=$(echo "${STATE}" | jq -r '.resources.GlobalMemberCluster.physicalId // ""')
if [ -z "${GLOBAL_MEMBER_ID}" ]; then
  echo "FAIL: #5639: could not resolve the GlobalMemberCluster identifier from state" >&2
  exit 1
fi
global_member_arn() {
  aws rds describe-db-clusters --db-cluster-identifier "${GLOBAL_MEMBER_ID}" \
    --region "${REGION}" --query 'DBClusters[0].DBClusterArn' --output text
}
global_cluster_members() {
  aws rds describe-global-clusters --global-cluster-identifier "${GLOBAL_CLUSTER_NAME}" \
    --region "${REGION}" \
    --query "join(' ', sort(GlobalClusters[0].GlobalClusterMembers[].DBClusterArn || \`[]\`))" \
    --output text
}
GLOBAL_MEMBER_ARN=$(global_member_arn) || { echo "FAIL: #5639: DescribeDBClusters on the GlobalMemberCluster failed" >&2; exit 1; }
if [ -z "${GLOBAL_MEMBER_ARN}" ] || [ "${GLOBAL_MEMBER_ARN}" = "None" ]; then
  echo "FAIL: #5639: could not read the GlobalMemberCluster ARN" >&2
  exit 1
fi
GLOBAL_MEMBERS=$(global_cluster_members) || { echo "FAIL: #5639: DescribeGlobalClusters on ${GLOBAL_CLUSTER_NAME} failed" >&2; exit 1; }
if [ "${GLOBAL_MEMBERS}" != "${GLOBAL_MEMBER_ARN}" ]; then
  echo "FAIL: #5639: phase 1: global cluster ${GLOBAL_CLUSTER_NAME} lists members '${GLOBAL_MEMBERS}', want '${GLOBAL_MEMBER_ARN}' (CreateDBCluster did not send GlobalClusterIdentifier)" >&2
  exit 1
fi
echo "    OK: phase 1: GlobalMemberCluster provisionedBy=sdk and the only member of ${GLOBAL_CLUSTER_NAME} (#5639)"

GLOBAL_FORWARDING_RECORD=$(echo "${STATE}" | jq -r '.resources.GlobalMemberCluster.properties.EnableGlobalWriteForwarding // "absent" | tostring')
if [ "${GLOBAL_FORWARDING_RECORD}" != "true" ]; then
  echo "FAIL: #5639: phase 1: GlobalMemberCluster recorded EnableGlobalWriteForwarding is '${GLOBAL_FORWARDING_RECORD}', want 'true'" >&2
  exit 1
fi
GLOBAL_FORWARDING_LIVE=$(aws rds describe-db-clusters --db-cluster-identifier "${GLOBAL_MEMBER_ID}" \
  --region "${REGION}" --query 'DBClusters[0].GlobalWriteForwardingRequested' --output text) \
  || { echo "FAIL: #5639: DescribeDBClusters on the GlobalMemberCluster failed" >&2; exit 1; }
if [ "${GLOBAL_FORWARDING_LIVE}" != "True" ]; then
  echo "FAIL: #5639: phase 1: GlobalMemberCluster GlobalWriteForwardingRequested is '${GLOBAL_FORWARDING_LIVE}', want 'True' (CreateDBCluster did not send EnableGlobalWriteForwarding)" >&2
  exit 1
fi
echo "    OK: phase 1: GlobalMemberCluster requests global write forwarding (#5639)"

REPLICA_CLUSTER_ID=$(echo "${STATE}" | jq -r '.resources.ReplicaCluster.physicalId // ""')
REPLICA_SOURCE_ID=$(echo "${STATE}" | jq -r '.resources.ReplicaSourceInstance.physicalId // ""')
if [ -z "${REPLICA_CLUSTER_ID}" ] || [ -z "${REPLICA_SOURCE_ID}" ]; then
  echo "FAIL: #5639: could not resolve the ReplicaCluster / ReplicaSourceInstance identifiers from state" >&2
  exit 1
fi
REPLICA_RECORD=$(echo "${STATE}" | jq -r '.resources.ReplicaCluster | "\(.provisionedBy // "sdk") \(.properties.SourceRegion // "absent")"')
if [ "${REPLICA_RECORD}" != "sdk ${REGION}" ]; then
  echo "FAIL: #5639: phase 1: ReplicaCluster record [provisionedBy, SourceRegion] is '${REPLICA_RECORD}', want 'sdk ${REGION}' (ReplicationSourceIdentifier or SourceRegion is still SDK-unwired, so the cluster routed via Cloud Control)" >&2
  exit 1
fi
REPLICA_SOURCE_ARN=$(aws rds describe-db-instances --db-instance-identifier "${REPLICA_SOURCE_ID}" \
  --region "${REGION}" --query 'DBInstances[0].DBInstanceArn' --output text) \
  || { echo "FAIL: #5639: DescribeDBInstances on the ReplicaSourceInstance failed" >&2; exit 1; }
REPLICA_LIVE_SOURCE=$(aws rds describe-db-clusters --db-cluster-identifier "${REPLICA_CLUSTER_ID}" \
  --region "${REGION}" --query 'DBClusters[0].ReplicationSourceIdentifier' --output text) \
  || { echo "FAIL: #5639: DescribeDBClusters on the ReplicaCluster failed" >&2; exit 1; }
if [ -z "${REPLICA_SOURCE_ARN}" ] || [ "${REPLICA_SOURCE_ARN}" = "None" ] \
  || [ "${REPLICA_LIVE_SOURCE}" != "${REPLICA_SOURCE_ARN}" ]; then
  echo "FAIL: #5639: phase 1: ReplicaCluster ReplicationSourceIdentifier is '${REPLICA_LIVE_SOURCE}', want the source ARN '${REPLICA_SOURCE_ARN}' (CreateDBCluster did not send it)" >&2
  exit 1
fi
echo "    OK: phase 1: ReplicaCluster provisionedBy=sdk and replicates from ${REPLICA_SOURCE_ID} (#5639)"

UPGRADE_PARAMS16=$(echo "${STATE}" | jq -r '.resources.UpgradeInstanceParams16.physicalId // ""')
UPGRADE_PARAMS17=$(echo "${STATE}" | jq -r '.resources.UpgradeInstanceParams17.physicalId // ""')
UPGRADE_CLUSTER_ID=$(echo "${STATE}" | jq -r '.resources.UpgradeCluster.physicalId // ""')
UPGRADE_WRITER_ID=$(echo "${STATE}" | jq -r '.resources.UpgradeWriter.physicalId // ""')
if [ -z "${UPGRADE_PARAMS16}" ] || [ -z "${UPGRADE_PARAMS17}" ] || [ -z "${UPGRADE_CLUSTER_ID}" ] || [ -z "${UPGRADE_WRITER_ID}" ]; then
  echo "FAIL: #5639: could not resolve the UpgradeCluster, its writer and both instance parameter groups from state" >&2
  exit 1
fi
UPGRADE_RECORD=$(echo "${STATE}" | jq -r '.resources.UpgradeCluster | "\(.provisionedBy // "sdk") \(.properties.DBInstanceParameterGroupName // "absent")"')
if [ "${UPGRADE_RECORD}" != "sdk ${UPGRADE_PARAMS16}" ]; then
  echo "FAIL: #5639: phase 1: UpgradeCluster record [provisionedBy, DBInstanceParameterGroupName] is '${UPGRADE_RECORD}', want 'sdk ${UPGRADE_PARAMS16}' (DBInstanceParameterGroupName is still SDK-unwired, so the cluster routed via Cloud Control)" >&2
  exit 1
fi
upgrade_state() {
  local cluster writer
  cluster=$(aws rds describe-db-clusters --db-cluster-identifier "${UPGRADE_CLUSTER_ID}" \
    --region "${REGION}" --query 'DBClusters[0].[Status, EngineVersion]' --output text) || return 1
  writer=$(aws rds describe-db-instances --db-instance-identifier "${UPGRADE_WRITER_ID}" \
    --region "${REGION}" \
    --query 'DBInstances[0].[DBInstanceStatus, DBParameterGroups[0].DBParameterGroupName, DBParameterGroups[0].ParameterApplyStatus]' \
    --output text) || return 1
  printf '%s %s\n' "${cluster}" "${writer}" | tr -s '\t ' ' '
}
UPGRADE_1=$(upgrade_state) || { echo "FAIL: #5639: describing the UpgradeCluster or its writer failed" >&2; exit 1; }
if [ "${UPGRADE_1}" != "available 16.13 available default.aurora-postgresql16 in-sync" ]; then
  echo "FAIL: #5639: phase 1: UpgradeCluster [status, version, writer status, writer parameter group, apply status] is '${UPGRADE_1}', want 'available 16.13 available default.aurora-postgresql16 in-sync'" >&2
  exit 1
fi
echo "    OK: phase 1: UpgradeCluster provisionedBy=sdk on 16.13, ${UPGRADE_PARAMS16} recorded, writer on the default group (#5639)"

SEC_DELETION_POLICY=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBCluster" and (.key | test("SecurityCluster"))) | .value.deletionPolicy // "absent"] | first // ""')
if [ "${SEC_DELETION_POLICY}" != "absent" ]; then
  echo "FAIL: #4030 premise: the SecurityCluster records DeletionPolicy '${SEC_DELETION_POLICY}', expected none" >&2
  exit 1
fi
echo "    OK: SecurityCluster records no DeletionPolicy (#4030 premise)"

CLUSTER=$(aws rds describe-db-clusters \
  --db-cluster-identifier "${DB_CLUSTER_ID}" \
  --region "${REGION}" \
  --query 'DBClusters[0]' --output json 2>/dev/null)
if [ -z "${CLUSTER}" ] || [ "${CLUSTER}" = "null" ]; then
  echo "FAIL: DescribeDBClusters returned empty for ${DB_CLUSTER_ID}" >&2
  exit 1
fi

ACTUAL_INTERVAL=$(echo "${CLUSTER}" | jq -r '.MonitoringInterval // "null"')
if [ "${ACTUAL_INTERVAL}" != "${EXPECTED_MONITORING_INTERVAL}" ]; then
  echo "FAIL: DBCluster MonitoringInterval is '${ACTUAL_INTERVAL}', expected '${EXPECTED_MONITORING_INTERVAL}' (silent-drop NOT closed)" >&2
  exit 1
fi
echo "    OK: DBCluster MonitoringInterval == ${EXPECTED_MONITORING_INTERVAL} (silent-drop CLOSED by #609; #794 retry survived the IAM race)"

ACTUAL_ROLE=$(echo "${CLUSTER}" | jq -r '.MonitoringRoleArn // "null"')
if [ "${ACTUAL_ROLE}" = "null" ] || [ -z "${ACTUAL_ROLE}" ]; then
  echo "FAIL: DBCluster MonitoringRoleArn is empty (MonitoringRoleArn silent-drop NOT closed)" >&2
  exit 1
fi
echo "    OK: DBCluster MonitoringRoleArn == ${ACTUAL_ROLE} (silent-drop CLOSED by #609)"

# jq `//` treats `false` as missing, so check presence explicitly.
ACTUAL_IAM=$(echo "${CLUSTER}" | jq -r 'if has("IAMDatabaseAuthenticationEnabled") then .IAMDatabaseAuthenticationEnabled | tostring else "null" end')
if [ "${ACTUAL_IAM}" != "${EXPECTED_IAM_AUTH}" ]; then
  echo "FAIL: DBCluster IAMDatabaseAuthenticationEnabled is '${ACTUAL_IAM}', expected '${EXPECTED_IAM_AUTH}' (silent-drop NOT closed)" >&2
  exit 1
fi
echo "    OK: DBCluster EnableIAMDatabaseAuthentication == ${EXPECTED_IAM_AUTH} (silent-drop CLOSED by #609)"

ACTUAL_PROTECTION=$(echo "${CLUSTER}" | jq -r 'if has("DeletionProtection") then .DeletionProtection | tostring else "null" end')
if [ "${ACTUAL_PROTECTION}" != "true" ]; then
  echo "FAIL: base DBCluster DeletionProtection is '${ACTUAL_PROTECTION}', expected 'true'" >&2
  exit 1
fi
echo "    OK: base DBCluster DeletionProtection == true (#1160 phase-1 field set)"

ACTUAL_RETENTION=$(echo "${CLUSTER}" | jq -r '.BackupRetentionPeriod // "null"')
if [ "${ACTUAL_RETENTION}" != "7" ]; then
  echo "FAIL: base DBCluster BackupRetentionPeriod is '${ACTUAL_RETENTION}', expected '7' (phase-2 reset premise)" >&2
  exit 1
fi
echo "    OK: base DBCluster BackupRetentionPeriod == 7 (phase-2 reset premise)"

cluster_sgs() {
  local out
  out=$(aws rds describe-db-clusters --db-cluster-identifier "$1" --region "${REGION}" \
    --query 'DBClusters[0].VpcSecurityGroups' --output json) || return 1
  echo "${out}" | jq -r '[(. // [])[] | "\(.VpcSecurityGroupId):\(.Status)"] | sort | join(" ")'
}
CUSTOM_SG_ID=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::EC2::SecurityGroup" and (.key | test("^AuroraSecurityGroup"))) | .value.physicalId] | first // ""')
SG_VPC_ID=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::EC2::VPC") | .value.physicalId] | first // ""')
DEFAULT_SG_ID=""
if [ -n "${SG_VPC_ID}" ]; then
  DEFAULT_SG_ID=$(aws ec2 describe-security-groups --region "${REGION}" \
    --filters "Name=vpc-id,Values=${SG_VPC_ID}" "Name=group-name,Values=default" \
    --query 'SecurityGroups[0].GroupId' --output text)
fi
case "${CUSTOM_SG_ID}" in sg-?*) ;; *) echo "FAIL: could not resolve AuroraSecurityGroup's id from state (got '${CUSTOM_SG_ID}')" >&2; exit 1 ;; esac
# --output text prints `None` for an empty match, so match the id shape.
case "${DEFAULT_SG_ID}" in sg-?*) ;; *) echo "FAIL: could not resolve the default security group of VPC '${SG_VPC_ID}' (got '${DEFAULT_SG_ID}')" >&2; exit 1 ;; esac
if [ "${CUSTOM_SG_ID}" = "${DEFAULT_SG_ID}" ]; then
  echo "FAIL: #1160 premise: AuroraSecurityGroup is the VPC default group, so the removal arm could not tell the two apart" >&2
  exit 1
fi
BASE_SGS=$(cluster_sgs "${DB_CLUSTER_ID}")
if [ "${BASE_SGS}" != "${CUSTOM_SG_ID}:active" ]; then
  echo "FAIL: #1160 premise: the SecurityCluster must start on AuroraSecurityGroup only (want '${CUSTOM_SG_ID}:active', got '${BASE_SGS}')" >&2
  exit 1
fi
echo "    OK: base SecurityCluster on AuroraSecurityGroup ${CUSTOM_SG_ID}, not the VPC default ${DEFAULT_SG_ID} (#1160 premise)"

ACTUAL_SECRET=$(echo "${CLUSTER}" | jq -r '.MasterUserSecret.SecretArn // "null"')
if [ "${ACTUAL_SECRET}" = "null" ] || [ -z "${ACTUAL_SECRET}" ]; then
  echo "FAIL: DBCluster MasterUserSecret.SecretArn is empty (ManageMasterUserPassword / MasterUserSecret silent-drop NOT closed)" >&2
  echo "${CLUSTER}" | jq '.MasterUserSecret'
  exit 1
fi
echo "    OK: DBCluster MasterUserSecret populated (${ACTUAL_SECRET}); ManageMasterUserPassword + MasterUserSecret CLOSED by #609"

ACTUAL_PORT=$(echo "${CLUSTER}" | jq -r '.Port // "null"')
if [ "${ACTUAL_PORT}" != "5433" ]; then
  echo "FAIL: #1160 premise: base SecurityCluster Port is '${ACTUAL_PORT}', expected 5433" >&2
  exit 1
fi
echo "    OK: base SecurityCluster Port == 5433 (#1160 phase-2 reset premise)"

ACTUAL_AUTO_PAUSE=$(echo "${CLUSTER}" | jq -r '.ServerlessV2ScalingConfiguration.SecondsUntilAutoPause // "null"')
if [ "${ACTUAL_AUTO_PAUSE}" != "600" ]; then
  echo "FAIL: #5466: base SecurityCluster SecondsUntilAutoPause is '${ACTUAL_AUTO_PAUSE}', expected 600 (CreateDBCluster did not send it)" >&2
  exit 1
fi
echo "    OK: base SecurityCluster SecondsUntilAutoPause == 600 (#5466)"

# RDS stores a parameter group name in lower case.
PARAMS_NAME=$(echo "${STATE}" | jq -r '.resources.SecurityClusterParams.physicalId // ""')
if [ -z "${PARAMS_NAME}" ]; then
  echo "FAIL: #2762: could not resolve SecurityClusterParams' name from state" >&2
  exit 1
fi
PARAMS_NAME=$(printf '%s' "${PARAMS_NAME}" | tr '[:upper:]' '[:lower:]')
BASE_2762=$(echo "${CLUSTER}" | jq -r '[.DBClusterParameterGroup, .PreferredBackupWindow, .PreferredMaintenanceWindow, (.CopyTagsToSnapshot | tostring), (.StorageType // "absent")] | join(" ")')
WANT_2762="${PARAMS_NAME} 03:00-03:30 sun:05:00-sun:05:30 true aurora-iopt1"
if [ "${BASE_2762}" != "${WANT_2762}" ]; then
  echo "FAIL: #2762: base SecurityCluster [parameter group, backup window, maintenance window, CopyTagsToSnapshot, StorageType] is '${BASE_2762}', want '${WANT_2762}' (CreateDBCluster did not send them)" >&2
  exit 1
fi
echo "    OK: base SecurityCluster carries the declared parameter group, windows, CopyTagsToSnapshot and StorageType (#2762)"

sec_log_exports() {
  echo "${1}" | jq -r '"\([.EnabledCloudwatchLogsExports[]?] | sort | join(" ")) pending=\(.PendingModifiedValues.PendingCloudwatchLogsExports // null | tojson)"'
}
BASE_LOGS=$(sec_log_exports "${CLUSTER}")
if [ "${BASE_LOGS}" != "postgresql pending=null" ]; then
  echo "FAIL: #5639: phase 1: SecurityCluster EnabledCloudwatchLogsExports is '${BASE_LOGS}', want 'postgresql pending=null' (CreateDBCluster did not send EnableCloudwatchLogsExports)" >&2
  exit 1
fi
echo "    OK: phase 1: SecurityCluster exports postgresql (#5639)"

sec_scalars() {
  echo "${1}" | jq -r '[(.AutoMinorVersionUpgrade | tostring), (.PerformanceInsightsEnabled | tostring), (.PerformanceInsightsRetentionPeriod | tostring), (.NetworkType // "absent"), (.HttpEndpointEnabled // false | tostring), (.DatabaseInsightsMode // "absent"), (.EngineLifecycleSupport // "absent")] | join(" ")'
}
BASE_SCALARS=$(sec_scalars "${CLUSTER}")
if [ "${BASE_SCALARS}" != "false true 7 IPV4 true standard open-source-rds-extended-support-disabled" ]; then
  echo "FAIL: #5639: phase 1: SecurityCluster [AutoMinorVersionUpgrade, PerformanceInsightsEnabled, PerformanceInsightsRetentionPeriod, NetworkType, HttpEndpointEnabled, DatabaseInsightsMode, EngineLifecycleSupport] is '${BASE_SCALARS}', want 'false true 7 IPV4 true standard open-source-rds-extended-support-disabled' (CreateDBCluster did not send them)" >&2
  exit 1
fi
echo "    OK: phase 1: SecurityCluster carries AutoMinorVersionUpgrade false, Performance Insights on (7 days), NetworkType IPV4, the Data API on, Database Insights standard and Extended Support disabled (#5639)"

# An unread cluster or missing list must print a marker, never the empty string a detached list
# prints.
sec_roles() {
  echo "${1}" | jq -r 'if type != "object" then "<no cluster read>" elif .AssociatedRoles == null then "<no AssociatedRoles field>" else ([.AssociatedRoles[] | ((.RoleArn | split("/") | last) + ":" + (.FeatureName // ""))] | sort | join(" ")) end'
}
state_role_name() {
  echo "${STATE}" | jq -r --arg frag "$1" '[.resources | to_entries[] | select(.value.resourceType == "AWS::IAM::Role" and (.key | test($frag))) | .value.physicalId] | first // ""'
}
IMPORT_ROLE_NAME=$(state_role_name "SecurityS3ImportRole")
EXPORT_ROLE_NAME=$(state_role_name "SecurityS3ExportRole")
if [ -z "${IMPORT_ROLE_NAME}" ] || [ -z "${EXPORT_ROLE_NAME}" ]; then
  echo "FAIL: #5639: could not resolve the SecurityCluster's import / export role names from state (got '${IMPORT_ROLE_NAME}' / '${EXPORT_ROLE_NAME}')" >&2
  exit 1
fi
BASE_ROLES=$(sec_roles "${CLUSTER}")
if [ "${BASE_ROLES}" != "${IMPORT_ROLE_NAME}:s3Import" ]; then
  echo "FAIL: #5639: phase 1: SecurityCluster AssociatedRoles is '${BASE_ROLES}', want '${IMPORT_ROLE_NAME}:s3Import' (the create did not attach the declared role)" >&2
  exit 1
fi
echo "    OK: phase 1: SecurityCluster has the import role attached for s3Import (#5639)"

sec_http_endpoint() {
  local out
  out=$(aws rds describe-db-clusters --db-cluster-identifier "${DB_CLUSTER_ID}" \
    --region "${REGION}" --query "DBClusters[0].[HttpEndpointEnabled || \`false\`, Status]" --output text) || return 1
  printf '%s' "${out}" | tr '\t' ' ' | tr '[:upper:]' '[:lower:]'
}
wait_http_endpoint() {
  local got="" i
  for i in $(seq 1 60); do
    got=$(sec_http_endpoint) || return 1
    [ "${got}" = "$1" ] && return 0
    sleep 10
  done
  echo "FAIL: #5707: SecurityCluster [HttpEndpointEnabled, Status] is '${got}', want '$1' after 10 min" >&2
  return 1
}
sec_drift_row() {
  local out rc=0
  out=$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" --json) || rc=$?
  case "${rc}" in
    0|1|2) ;;
    *) echo "FAIL: #5707: cdkd drift --json exited ${rc}" >&2; return 1 ;;
  esac
  printf '%s' "${out}" | jq -r --arg id "${SEC_LOGICAL}" '[.[] |
    ((.drifted[]? | select(.logicalId == $id) | "drifted:" + ([.changes[].path] | sort | join(" "))),
     (.clean[]? | select(.logicalId == $id) | "clean"),
     (.deleted[]? | select(.logicalId == $id) | "deleted"),
     (.notSupported[]? | select(.logicalId == $id) | "notSupported"),
     (.skipped[]? | select(.logicalId == $id) | "skipped"),
     (.notCompared[]? | select(.logicalId == $id) | "notCompared:" + .cause))] | join(",")' || return 1
}
echo "==> Phase 1a: drift --revert turns a declared Data API back on (#5707)"
SEC_CLUSTER_ARN=$(echo "${CLUSTER}" | jq -r '.DBClusterArn // ""')
case "${SEC_CLUSTER_ARN}" in
  arn:aws:rds:*:cluster:*) ;;
  *) echo "FAIL: #5707: could not read the SecurityCluster ARN (got '${SEC_CLUSTER_ARN}')" >&2; exit 1 ;;
esac
SEC_LOGICAL=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBCluster" and (.key | test("SecurityCluster"))) | .key] | first // ""')
if [ -z "${SEC_LOGICAL}" ]; then
  echo "FAIL: #5707: could not resolve the SecurityCluster logical id from state" >&2
  exit 1
fi
STACK_DRIFT_RC=0
STACK_DRIFT=$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --json) || STACK_DRIFT_RC=$?
if [ "${STACK_DRIFT_RC}" -ne 0 ]; then
  printf '%s' "${STACK_DRIFT}" | jq -r '.[] | (
      (.drifted[]? | "drifted: " + .logicalId + " (" + .type + "): " + ([.changes[].path] | join(" "))),
      (.notCompared[]? | "notCompared: " + .logicalId + " (" + .type + "): cause " + (.cause | tostring)),
      (.notSupported[]? | "notSupported: " + .logicalId + " (" + .type + ")"),
      (.deleted[]? | "deleted: " + .logicalId + " (" + .type + ")"),
      (.warnings[]? | "warning: " + .)
    )' >&2 || printf 'raw drift output: %s\n' "${STACK_DRIFT}" >&2
  echo "FAIL: #5723: cdkd drift on the freshly deployed stack exited ${STACK_DRIFT_RC}, want 0 (phantom drift; an AWS::RDS::DBProxy Auth row is #5723)" >&2
  exit 1
fi
echo "    OK: phase 1a: the freshly deployed stack is drift-clean, AuroraProxy Auth included (#5723)"
PRE_ROW=$(sec_drift_row)
if [ "${PRE_ROW}" != "clean" ]; then
  echo "FAIL: #5707 premise: before the out-of-band change, drift reports ${SEC_LOGICAL} as '${PRE_ROW}', want 'clean'" >&2
  exit 1
fi
aws rds disable-http-endpoint --resource-arn "${SEC_CLUSTER_ARN}" --region "${REGION}" >/dev/null
wait_http_endpoint "false available"
OOB_ROW=$(sec_drift_row)
if [ "${OOB_ROW}" != "drifted:EnableHttpEndpoint" ]; then
  echo "FAIL: #5707: after turning the Data API off, drift reports ${SEC_LOGICAL} as '${OOB_ROW}', want 'drifted:EnableHttpEndpoint'" >&2
  exit 1
fi
REVERT_1A_LOG="$(mktemp)"
REVERT_1A_DIR="$(mktemp -d)"
revert_identity_snapshot "${REVERT_1A_DIR}/revert-ids-1-before" "${STACK}" "${SEC_LOGICAL}" || exit 1
REVERT_RC=0
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --revert --yes >"${REVERT_1A_LOG}" 2>&1 || REVERT_RC=$?
revert_identity_verify "${REVERT_1A_DIR}/revert-ids-1-before" "${REVERT_1A_DIR}/revert-ids-1-after" 1 "${REVERT_1A_LOG}" || exit 1
REVERT_1A_PLAIN="$(sed $'s/\x1b\\[[0-9;]*m//g' "${REVERT_1A_LOG}")"
if [ "${REVERT_RC}" -ne 0 ]; then
  printf '%s\n' "${REVERT_1A_PLAIN}" >&2
  echo "FAIL: #5707: drift --revert exited ${REVERT_RC}, want 0" >&2
  exit 1
fi
if grep -qF "/${SEC_LOGICAL} " <<<"$(grep -F '✗' <<<"${REVERT_1A_PLAIN}" || true)"; then
  printf '%s\n' "${REVERT_1A_PLAIN}" >&2
  echo "FAIL: #5707: drift --revert reported a failure for ${SEC_LOGICAL}" >&2
  exit 1
fi
if grep -qF 'does not turn the Data API' <<<"${REVERT_1A_PLAIN}"; then
  printf '%s\n' "${REVERT_1A_PLAIN}" >&2
  echo "FAIL: #5707: drift --revert withheld the Data API the template declares" >&2
  exit 1
fi
wait_http_endpoint "true available"
POST_ROW=$(sec_drift_row)
if [ "${POST_ROW}" != "clean" ]; then
  echo "FAIL: #5707: after the revert, drift reports ${SEC_LOGICAL} as '${POST_ROW}', want 'clean' (the revert must converge)" >&2
  exit 1
fi
echo "    OK: phase 1a: drift --revert turned the declared Data API back on, and ${SEC_LOGICAL} is drift-clean after it (#5707)"

member_forwarding() {
  local out
  out=$(aws rds describe-db-clusters --db-cluster-identifier "${GLOBAL_MEMBER_ID}" \
    --region "${REGION}" --query "DBClusters[0].[GlobalWriteForwardingRequested || \`false\`, Status]" --output text) || return 1
  printf '%s' "${out}" | tr '\t' ' ' | tr '[:upper:]' '[:lower:]'
}
# Needs two matching reads 20 s apart: after ModifyDBCluster, RDS shows the new value while
# `available`, then goes `modifying`.
wait_member_forwarding() {
  local got="" i hits=0
  for i in $(seq 1 60); do
    got=$(member_forwarding) || return 1
    if [ "${got}" = "$1" ]; then
      hits=$((hits + 1))
      [ "${hits}" -ge 2 ] && return 0
    else
      hits=0
    fi
    sleep 20
  done
  echo "FAIL: #8448: GlobalMemberCluster [GlobalWriteForwardingRequested, Status] is '${got}', want '$1' after 20 min" >&2
  return 1
}
member_drift_row() {
  local out rc=0
  out=$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" --json) || rc=$?
  case "${rc}" in
    0|1|2) ;;
    *) echo "FAIL: #8448: cdkd drift --json exited ${rc}" >&2; return 1 ;;
  esac
  printf '%s' "${out}" | jq -r --arg id GlobalMemberCluster '[.[] |
    ((.drifted[]? | select(.logicalId == $id) | "drifted:" + ([.changes[].path] | sort | join(" "))),
     (.clean[]? | select(.logicalId == $id) | "clean"),
     (.deleted[]? | select(.logicalId == $id) | "deleted"),
     (.notSupported[]? | select(.logicalId == $id) | "notSupported"),
     (.skipped[]? | select(.logicalId == $id) | "skipped"),
     (.notCompared[]? | select(.logicalId == $id) | "notCompared:" + .cause))] | join(",")' || return 1
}
echo "==> Phase 1a-8448: drift reports, and --revert restores, a declared global write forwarding turned off out of band (#8448)"
wait_member_forwarding "true available"
PRE_8448_ROW=$(member_drift_row)
if [ "${PRE_8448_ROW}" != "clean" ]; then
  echo "FAIL: #8448 premise: before the out-of-band change, drift reports GlobalMemberCluster as '${PRE_8448_ROW}', want 'clean'" >&2
  exit 1
fi
aws rds modify-db-cluster --db-cluster-identifier "${GLOBAL_MEMBER_ID}" --no-enable-global-write-forwarding \
  --apply-immediately --region "${REGION}" >/dev/null
wait_member_forwarding "false available"
OOB_8448_ROW=$(member_drift_row)
if [ "${OOB_8448_ROW}" != "drifted:EnableGlobalWriteForwarding" ]; then
  echo "FAIL: #8448: after turning global write forwarding off, drift reports GlobalMemberCluster as '${OOB_8448_ROW}', want 'drifted:EnableGlobalWriteForwarding' (the read does not compare GlobalWriteForwardingRequested)" >&2
  exit 1
fi
REVERT_8448_LOG="$(mktemp)"
REVERT_8448_DIR="$(mktemp -d)"
revert_identity_snapshot "${REVERT_8448_DIR}/revert-ids-1-before" "${STACK}" GlobalMemberCluster || exit 1
REVERT_8448_RC=0
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --revert --yes >"${REVERT_8448_LOG}" 2>&1 || REVERT_8448_RC=$?
revert_identity_verify "${REVERT_8448_DIR}/revert-ids-1-before" "${REVERT_8448_DIR}/revert-ids-1-after" 1 "${REVERT_8448_LOG}" || exit 1
if [ "${REVERT_8448_RC}" -ne 0 ]; then
  sed $'s/\x1b\\[[0-9;]*m//g' "${REVERT_8448_LOG}" >&2
  echo "FAIL: #8448: drift --revert exited ${REVERT_8448_RC}, want 0" >&2
  exit 1
fi
wait_member_forwarding "true available"
POST_8448_ROW=$(member_drift_row)
if [ "${POST_8448_ROW}" != "clean" ]; then
  echo "FAIL: #8448: after the revert, drift reports GlobalMemberCluster as '${POST_8448_ROW}', want 'clean' (the revert must converge)" >&2
  exit 1
fi
echo "    OK: phase 1a-8448: drift reported the global write forwarding turned off, and --revert turned it back on (#8448)"

TG_ARN=$(tg_field .physicalId)
TG_LOGICAL=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r --arg t "${TG_TYPE}" '[.resources | to_entries[] | select(.value.resourceType == $t) | .key] | first // ""')
case "${TG_ARN}" in
  arn:aws:rds:*:target-group:*) ;;
  *) echo "FAIL: could not resolve the DBProxyTargetGroup TargetGroupArn from state (got '${TG_ARN}')" >&2; exit 1 ;;
esac
[ -n "$(tg_tags "${TG_ARN}")" ] && { echo "FAIL: #4087 premise: the target group already carries user tags before phase 1b: $(tg_tags "${TG_ARN}")" >&2; exit 1; }

echo "==> Phase 1b: deploy Tags on the proxy target group (CDKD_TEST_TG_TAGS=v1)"
CDKD_TEST_TG_TAGS=v1 node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes
TG_LAYER=$(tg_field .provisionedBy)
if [ "${TG_LAYER}" != "sdk" ]; then
  echo "FAIL: #4087: Tags routed the target group via '${TG_LAYER}', expected sdk (Cloud Control cannot delete this type)" >&2
  exit 1
fi
TAGS=$(tg_tags "${TG_ARN}")
if [ "${TAGS}" != "cdkd-drop=me cdkd-team=db" ]; then
  echo "FAIL: #4087: target group tags are '${TAGS}', expected 'cdkd-drop=me cdkd-team=db'" >&2
  exit 1
fi
echo "    OK: Tags reached the target group on the SDK route (${TAGS})"

ENGINE_5639=$(engine_cluster_5639) || { echo "FAIL: #5639: DescribeDBClusters on the EngineCluster failed" >&2; exit 1; }
if [ "${ENGINE_5639}" != "7200 on standard" ]; then
  echo "FAIL: #5639: phase 1b: EngineCluster [BacktrackWindow, write forwarding, ClusterScalabilityType] is '${ENGINE_5639}', want '7200 on standard' (the changed BacktrackWindow was not sent, or the update returned before it applied)" >&2
  exit 1
fi
echo "    OK: phase 1b: EngineCluster BacktrackWindow changed to 7200 s in place (#5639)"

ROLES_1B_JSON=$(aws rds describe-db-clusters --db-cluster-identifier "${DB_CLUSTER_ID}" \
  --region "${REGION}" --query 'DBClusters[0]' --output json)
ROLES_1B=$(sec_roles "${ROLES_1B_JSON}")
if [ "${ROLES_1B}" != "${EXPORT_ROLE_NAME}:s3Export" ]; then
  echo "FAIL: #5639: phase 1b: SecurityCluster AssociatedRoles is '${ROLES_1B}', want '${EXPORT_ROLE_NAME}:s3Export' (the update must detach the dropped import role and attach the export role)" >&2
  exit 1
fi
echo "    OK: phase 1b: SecurityCluster detached the import role and attached the export role for s3Export (#5639)"

echo "==> Phase 1c: seed provisionedBy=cc-api, then redeploy with changed Tags (CDKD_TEST_TG_TAGS=v2)"
seed_tg_cc_api
DEPLOY_1C_LOG="$(mktemp)"
if ! CDKD_TEST_TG_TAGS=v2 node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes >"${DEPLOY_1C_LOG}" 2>&1; then
  cat "${DEPLOY_1C_LOG}" >&2
  rm -f "${DEPLOY_1C_LOG}"
  echo "FAIL: #4087: the redeploy over a cc-api target group record failed" >&2
  exit 1
fi
DEPLOY_1C_PLAIN="$(sed $'s/\x1b\\[[0-9;]*m//g' "${DEPLOY_1C_LOG}")"
rm -f "${DEPLOY_1C_LOG}"
DEPLOY_1C_LOG=""
printf '%s\n' "${DEPLOY_1C_PLAIN}"
TG_LAYER=$(tg_field .provisionedBy)
TG_ARN_AFTER=$(tg_field .physicalId)
if [ "${TG_LAYER}" != "sdk" ]; then
  echo "FAIL: #4087: the cc-api record did not flip back (provisionedBy=${TG_LAYER}, expected sdk)" >&2
  exit 1
fi
if [ "${TG_ARN_AFTER}" != "${TG_ARN}" ]; then
  echo "FAIL: #4087: the flip changed the physicalId (${TG_ARN} -> ${TG_ARN_AFTER})" >&2
  exit 1
fi
# The proxy's `default` group keeps its ARN across a replacement, so the `Replacing` grep is the
# real in-place witness.
if grep -qE "Replacing ${TG_LOGICAL} " <<<"${DEPLOY_1C_PLAIN}"; then
  echo "FAIL: #4087: the flip REPLACED ${TG_LOGICAL} instead of updating it in place" >&2
  exit 1
fi
if ! grep -qF "${TG_LOGICAL} (${TG_TYPE}): moving to the SDK provider" <<<"${DEPLOY_1C_PLAIN}"; then
  echo "FAIL: #4087: the record flipped to sdk, but no 'moving to the SDK provider' line names ${TG_LOGICAL} -- the wording drifted" >&2
  exit 1
fi
TAGS=$(tg_tags "${TG_ARN}")
if [ "${TAGS}" != "cdkd-team=platform" ]; then
  echo "FAIL: #4087: after the v2 update the target group tags are '${TAGS}', expected 'cdkd-team=platform' (one changed, one removed)" >&2
  exit 1
fi
echo "    OK: the cc-api record returned to the SDK provider in place (${TG_ARN}); tag diff applied (${TAGS})"

STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
PROXY_NAME=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBProxy") | .value.physicalId] | first // ""')
if [ -z "${PROXY_NAME}" ] || [ "${PROXY_NAME}" = "null" ]; then
  echo "FAIL: could not resolve the DBProxy name from state" >&2
  exit 1
fi
TG_PROVISIONED_BY=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBProxyTargetGroup") | .value.provisionedBy // "sdk"] | first // ""')
if [ "${TG_PROVISIONED_BY}" != "sdk" ]; then
  echo "FAIL: #3945 premise: the DBProxyTargetGroup is routed via '${TG_PROVISIONED_BY}', expected 'sdk'" >&2
  exit 1
fi
RECORDED_TG_CLUSTERS=$(echo "${STATE}" | jq -c '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBProxyTargetGroup") | .value.properties.DBClusterIdentifiers] | first')
if [ "${RECORDED_TG_CLUSTERS}" != "[\"${AURORA_CLUSTER_ID}\"]" ]; then
  echo "FAIL: #3945 premise: the DBProxyTargetGroup records DBClusterIdentifiers ${RECORDED_TG_CLUSTERS}, expected [\"${AURORA_CLUSTER_ID}\"]" >&2
  exit 1
fi
PRE_MAX_CONN=$(aws rds describe-db-proxy-target-groups --db-proxy-name "${PROXY_NAME}" \
  --target-group-name default --region "${REGION}" \
  --query 'TargetGroups[0].ConnectionPoolConfig.MaxConnectionsPercent' --output text)
if [ "${PRE_MAX_CONN}" = "90" ]; then
  echo "FAIL: #3945 premise: MaxConnectionsPercent is already 90 before phase 2, so the UPDATE arm cannot show the change landed" >&2
  exit 1
fi
echo "    OK: #3945 premise: proxy ${PROXY_NAME} target group records [${AURORA_CLUSTER_ID}], MaxConnectionsPercent=${PRE_MAX_CONN}"

PROXY_LOGICAL=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBProxy") | .key] | first // ""')
PROXY_PROVISIONED_BY=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBProxy") | .value.provisionedBy // "sdk"] | first // ""')
if [ "${PROXY_PROVISIONED_BY}" != "sdk" ]; then
  echo "FAIL: #2762: ${PROXY_LOGICAL} (AWS::RDS::DBProxy) is routed via '${PROXY_PROVISIONED_BY}', expected 'sdk' (DefaultAuthScheme / EndpointNetworkType / TargetConnectionNetworkType must not route it to Cloud Control)" >&2
  exit 1
fi
for PAIR in DefaultAuthScheme=NONE EndpointNetworkType=IPV4 TargetConnectionNetworkType=IPV4; do
  KEY="${PAIR%%=*}"
  WANT="${PAIR#*=}"
  RECORDED_VALUE=$(echo "${STATE}" | jq -r --arg k "${KEY}" '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBProxy") | .value.properties | if has($k) then .[$k] | tostring else "absent" end] | first // ""')
  if [ "${RECORDED_VALUE}" != "${WANT}" ]; then
    echo "FAIL: #2762: ${PROXY_LOGICAL} records ${KEY}=${RECORDED_VALUE}, expected ${WANT}" >&2
    exit 1
  fi
  LIVE_VALUE=$(aws rds describe-db-proxies --db-proxy-name "${PROXY_NAME}" --region "${REGION}" \
    --query "DBProxies[0].${KEY}" --output text)
  if [ "${LIVE_VALUE}" != "${WANT}" ]; then
    echo "FAIL: #2762: live ${KEY} of ${PROXY_NAME} is '${LIVE_VALUE}', expected ${WANT}" >&2
    exit 1
  fi
done
echo "    OK: #2762: ${PROXY_LOGICAL} (sdk) records and holds DefaultAuthScheme=NONE, EndpointNetworkType=IPV4, TargetConnectionNetworkType=IPV4"

PROXY_LOGICAL=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBProxy") | .key] | first // ""')
PROXY_PROVISIONED_BY=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBProxy") | .value.provisionedBy // "sdk"] | first // ""')
if [ "${PROXY_PROVISIONED_BY}" != "sdk" ]; then
  echo "FAIL: #1160 DBProxy premise: ${PROXY_LOGICAL} is routed via '${PROXY_PROVISIONED_BY}', expected 'sdk'" >&2
  exit 1
fi
RECORDED_DEBUG=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBProxy") | .value.properties | if has("DebugLogging") then .DebugLogging | tostring else "absent" end] | first // ""')
if [ "${RECORDED_DEBUG}" != "true" ]; then
  echo "FAIL: #1160 DBProxy premise: ${PROXY_LOGICAL} records DebugLogging=${RECORDED_DEBUG}, expected true" >&2
  exit 1
fi
PRE_DEBUG=$(aws rds describe-db-proxies --db-proxy-name "${PROXY_NAME}" --region "${REGION}" \
  --query 'DBProxies[0].DebugLogging' --output text)
if [ "${PRE_DEBUG}" != "True" ]; then
  echo "FAIL: #1160 DBProxy premise: live DebugLogging is '${PRE_DEBUG}' before phase 2, expected True" >&2
  exit 1
fi
echo "    OK: #1160 DBProxy premise: ${PROXY_LOGICAL} (sdk) records and holds DebugLogging=true"

EP_ENTRY=$(echo "${STATE}" | jq -c '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBProxyEndpoint")] | first // {}')
EP_LOGICAL=$(echo "${EP_ENTRY}" | jq -r '.key // ""')
EP_NAME=$(echo "${EP_ENTRY}" | jq -r '.value.physicalId // ""')
if [ -z "${EP_LOGICAL}" ] || [ -z "${EP_NAME}" ]; then
  echo "FAIL: #2762: could not resolve the DBProxyEndpoint from state" >&2
  exit 1
fi
EP_PROVISIONED_BY=$(echo "${EP_ENTRY}" | jq -r '.value.provisionedBy // "sdk"')
if [ "${EP_PROVISIONED_BY}" != "sdk" ]; then
  echo "FAIL: #2762: ${EP_LOGICAL} (AWS::RDS::DBProxyEndpoint) is routed via '${EP_PROVISIONED_BY}', expected 'sdk' (EndpointNetworkType must not route it to Cloud Control)" >&2
  exit 1
fi
RECORDED_EP_NETWORK=$(echo "${EP_ENTRY}" | jq -r '.value.properties | if has("EndpointNetworkType") then .EndpointNetworkType | tostring else "absent" end')
if [ "${RECORDED_EP_NETWORK}" != "IPV4" ]; then
  echo "FAIL: #2762: ${EP_LOGICAL} records EndpointNetworkType=${RECORDED_EP_NETWORK}, expected IPV4" >&2
  exit 1
fi
LIVE_EP_NETWORK=$(aws rds describe-db-proxy-endpoints --db-proxy-endpoint-name "${EP_NAME}" --region "${REGION}" \
  --query 'DBProxyEndpoints[0].EndpointNetworkType' --output text)
if [ "${LIVE_EP_NETWORK}" != "IPV4" ]; then
  echo "FAIL: #2762: live EndpointNetworkType of ${EP_NAME} is '${LIVE_EP_NETWORK}', expected IPV4" >&2
  exit 1
fi
echo "    OK: #2762: ${EP_LOGICAL} (sdk) records and holds EndpointNetworkType=IPV4"

echo "==> Phase 2: redeploy with CDKD_TEST_UPDATE=true (SecondsUntilAutoPause 600 -> 1800; DROP DeletionProtection + EnableIAMDatabaseAuthentication + MonitoringInterval + MonitoringRoleArn, all KEPT; DROP Port, reset to 5432; DROP the managed password for a MasterUserPassword; change PreferredMaintenanceWindow, DROP the parameter group / backup window / CopyTagsToSnapshot / StorageType, all KEPT (#2762); drop proxy DebugLogging; set proxy MaxConnectionsPercent=90)"
DEPLOY_2_LOG="$(mktemp)"
if ! CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes >"${DEPLOY_2_LOG}" 2>&1; then
  cat "${DEPLOY_2_LOG}" >&2
  rm -f "${DEPLOY_2_LOG}"
  echo "FAIL: the phase-2 UPDATE deploy failed" >&2
  exit 1
fi
DEPLOY_2_PLAIN="$(sed $'s/\x1b\\[[0-9;]*m//g' "${DEPLOY_2_LOG}")"
rm -f "${DEPLOY_2_LOG}"
DEPLOY_2_LOG=""
printf '%s\n' "${DEPLOY_2_PLAIN}"

ENGINE_5639=$(engine_cluster_5639) || { echo "FAIL: #5639: DescribeDBClusters on the EngineCluster failed" >&2; exit 1; }
if [ "${ENGINE_5639}" != "7200 off standard" ]; then
  echo "FAIL: #5639: phase 2: EngineCluster [BacktrackWindow, write forwarding, ClusterScalabilityType] is '${ENGINE_5639}', want '7200 off standard' (a removed BacktrackWindow keeps the live window; a removed EnableLocalWriteForwarding: true turns forwarding off)" >&2
  exit 1
fi
ENGINE_5639_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -) \
  || { echo "FAIL: #5639: could not read the state file" >&2; exit 1; }
ENGINE_5639_RECORD=$(echo "${ENGINE_5639_STATE}" | jq -r '.resources.EngineCluster | "\(.provisionedBy // "sdk") \(if .properties | has("BacktrackWindow") then (.properties.BacktrackWindow | tostring) else "absent" end) \(if .properties | has("EnableLocalWriteForwarding") then (.properties.EnableLocalWriteForwarding | tostring) else "absent" end)"')
if [ "${ENGINE_5639_RECORD}" != "sdk absent absent" ]; then
  echo "FAIL: #5639: phase 2: EngineCluster record [provisionedBy, BacktrackWindow, EnableLocalWriteForwarding] is '${ENGINE_5639_RECORD}', want 'sdk absent absent'" >&2
  exit 1
fi
echo "    OK: phase 2: dropping BacktrackWindow kept 7200 s, dropping EnableLocalWriteForwarding turned forwarding off (#5639)"

# The deploy waited for the cluster's upgrade; its writer can settle later. RDS gives the writer the new parameter group only if
# the modify call carried it.
UPGRADE_2=""
for _ in $(seq 1 120); do
  UPGRADE_2=$(upgrade_state) || { echo "FAIL: #5639: describing the UpgradeCluster or its writer failed" >&2; exit 1; }
  case "${UPGRADE_2}" in "available 17.12 available "*" in-sync") break ;; esac
  # A failed upgrade rolls back to `available` and says so only in events. Fail fast; a throttled
  # read just waits on.
  if ! UPGRADE_EVENTS=$(aws rds describe-events --source-type db-cluster --source-identifier "${UPGRADE_CLUSTER_ID}" \
    --duration 120 --region "${REGION}" --query 'Events[].Message' --output text 2>&1); then
    echo "    WARN: #5639: describe-events on the UpgradeCluster failed; waiting on: ${UPGRADE_EVENTS}" >&2
    UPGRADE_EVENTS=""
  fi
  # RDS words a rolled-back upgrade either way, including "pg_upgrade can not be completed".
  if grep -qiE 'cannot be upgraded|can not be completed' <<<"${UPGRADE_EVENTS}"; then
    echo "FAIL: #5639: phase 2: RDS rolled the UpgradeCluster's major upgrade back (${UPGRADE_2}): $(tr '\t' '\n' <<<"${UPGRADE_EVENTS}" | grep -iE 'cannot be upgraded|can not be completed')" >&2
    exit 1
  fi
  sleep 30
done
if [ "${UPGRADE_2}" != "available 17.12 available ${UPGRADE_PARAMS17} in-sync" ]; then
  echo "FAIL: #5639: phase 2: UpgradeCluster [status, version, writer status, writer parameter group, apply status] is '${UPGRADE_2}', want 'available 17.12 available ${UPGRADE_PARAMS17} in-sync' (ModifyDBCluster did not carry DBInstanceParameterGroupName beside the engine upgrade)" >&2
  exit 1
fi
UPGRADE_STATE_2=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -) \
  || { echo "FAIL: #5639: could not read the state file" >&2; exit 1; }
UPGRADE_RECORD_2=$(echo "${UPGRADE_STATE_2}" | jq -r '.resources.UpgradeCluster | "\(.provisionedBy // "sdk") \(.properties.EngineVersion // "absent") \(.properties.DBInstanceParameterGroupName // "absent")"')
if [ "${UPGRADE_RECORD_2}" != "sdk 17.12 ${UPGRADE_PARAMS17}" ]; then
  echo "FAIL: #5639: phase 2: UpgradeCluster record [provisionedBy, EngineVersion, DBInstanceParameterGroupName] is '${UPGRADE_RECORD_2}', want 'sdk 17.12 ${UPGRADE_PARAMS17}'" >&2
  exit 1
fi
echo "    OK: phase 2: UpgradeCluster upgraded to 17.12 and its writer took ${UPGRADE_PARAMS17} (#5639)"
UPGRADE_DRIFT="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json || true)"
if [ "$(jq -r '[.[].clean[] | select(.logicalId == "UpgradeWriter")] | length' <<<"${UPGRADE_DRIFT}")" != "1" ]; then
  echo "FAIL: #9645: phase 2: cdkd drift does not read the UpgradeWriter clean after its cluster's upgrade: $(jq -c '[.[].drifted[] | select(.logicalId == "UpgradeWriter")]' <<<"${UPGRADE_DRIFT}")" >&2
  exit 1
fi
echo "    OK: phase 2: drift reads the UpgradeWriter clean after its cluster's upgrade (#9645)"

ENGINE_AZ_RECORD_2=$(echo "${ENGINE_5639_STATE}" | jq -r '.resources.EngineCluster | "\(.physicalId // "") \(.provisionedBy // "sdk") \(.properties.EngineMode // "absent") \(if .properties | has("AvailabilityZones") then "declared" else "absent" end)"')
if [ "${ENGINE_AZ_RECORD_2}" != "${ENGINE_AZ_CLUSTER_ID} sdk provisioned declared" ]; then
  echo "FAIL: #5639: phase 2: EngineCluster record [physicalId, provisionedBy, EngineMode, AvailabilityZones] is '${ENGINE_AZ_RECORD_2}', want '${ENGINE_AZ_CLUSTER_ID} sdk provisioned declared' (an unchanged AvailabilityZones keeps the cluster in place)" >&2
  exit 1
fi
ENGINE_AZ_LIVE_2=$(engine_cluster_azs) || { echo "FAIL: #5639: DescribeDBClusters on the EngineCluster failed" >&2; exit 1; }
if [ "${ENGINE_AZ_LIVE_2}" != "${ENGINE_AZ_LIVE}" ]; then
  echo "FAIL: #5639: phase 2: EngineCluster [EngineMode, live zones] is '${ENGINE_AZ_LIVE_2}', want '${ENGINE_AZ_LIVE}' (an unchanged AvailabilityZones keeps the live zones)" >&2
  exit 1
fi
echo "    OK: phase 2: the phase-2 update kept ${ENGINE_AZ_CLUSTER_ID} and its zones in place (#5639)"

GLOBAL_MEMBER_RECORD_2=$(echo "${ENGINE_5639_STATE}" | jq -r '.resources.GlobalMemberCluster | "\(.physicalId // "") \(.provisionedBy // "sdk") \(if .properties | has("GlobalClusterIdentifier") then "declared" else "absent" end)"')
if [ "${GLOBAL_MEMBER_RECORD_2}" != "${GLOBAL_MEMBER_ID} sdk absent" ]; then
  echo "FAIL: #5639: phase 2: GlobalMemberCluster record [physicalId, provisionedBy, GlobalClusterIdentifier] is '${GLOBAL_MEMBER_RECORD_2}', want '${GLOBAL_MEMBER_ID} sdk absent' (dropping GlobalClusterIdentifier must detach in place, not replace)" >&2
  exit 1
fi
GLOBAL_MEMBERS_2=$(global_cluster_members) || { echo "FAIL: #5639: DescribeGlobalClusters on ${GLOBAL_CLUSTER_NAME} failed" >&2; exit 1; }
if [ -n "${GLOBAL_MEMBERS_2}" ]; then
  echo "FAIL: #5639: phase 2: global cluster ${GLOBAL_CLUSTER_NAME} still lists '${GLOBAL_MEMBERS_2}' (a dropped GlobalClusterIdentifier must detach the cluster)" >&2
  exit 1
fi
GLOBAL_MEMBER_STATUS_2=$(aws rds describe-db-clusters --db-cluster-identifier "${GLOBAL_MEMBER_ID}" \
  --region "${REGION}" --query 'DBClusters[0].Status' --output text) \
  || { echo "FAIL: #5639: DescribeDBClusters on the GlobalMemberCluster failed" >&2; exit 1; }
case "${GLOBAL_MEMBER_STATUS_2}" in
  available | modifying) ;;
  *)
    echo "FAIL: #5639: phase 2: GlobalMemberCluster is '${GLOBAL_MEMBER_STATUS_2}' after the detach, want it standing (available, or modifying from the update's ModifyDBCluster)" >&2
    exit 1
    ;;
esac
echo "    OK: phase 2: dropping GlobalClusterIdentifier detached ${GLOBAL_MEMBER_ID} from ${GLOBAL_CLUSTER_NAME} in place (#5639)"

if ! grep -qF "${PROXY_LOGICAL} (AWS::RDS::DBProxy): property DebugLogging was removed from the template and keeps its current AWS value, as CloudFormation leaves it; ModifyDBProxy keeps a setting it is not sent" <<<"${DEPLOY_2_PLAIN}"; then
  echo "FAIL: #1160: phase 2 dropped DebugLogging from ${PROXY_LOGICAL}, but the deploy printed no warning naming it as left in place" >&2
  exit 1
fi
POST_DEBUG=$(aws rds describe-db-proxies --db-proxy-name "${PROXY_NAME}" --region "${REGION}" \
  --query 'DBProxies[0].DebugLogging' --output text)
if [ "${POST_DEBUG}" != "True" ]; then
  echo "FAIL: #1160: after phase 2 dropped DebugLogging, live DebugLogging is '${POST_DEBUG}', expected True (cdkd sends no reset, as CloudFormation leaves it)" >&2
  exit 1
fi
echo "    OK: #1160: dropping DebugLogging kept the live value (True) and the deploy warned about it"

echo "==> Waiting for the SecurityCluster to settle, then asserting DeletionProtection + IAM auth were KEPT (#5004)"
SETTLED=""
for _ in $(seq 1 60); do
  AFTER=$(aws rds describe-db-clusters \
    --db-cluster-identifier "${DB_CLUSTER_ID}" \
    --region "${REGION}" \
    --query 'DBClusters[0]' --output json)
  AFTER_STATUS=$(echo "${AFTER}" | jq -r '.Status // "null"')
  if [ "${AFTER_STATUS}" = "available" ]; then
    SETTLED="yes"
    break
  fi
  sleep 10
done
# Assert the retention reset (to 1) before the KEEP checks: it proves ModifyDBCluster ran, so they
# are not vacuous.
AFTER_RETENTION=$(echo "${AFTER}" | jq -r '.BackupRetentionPeriod // "null"')
if [ -z "${SETTLED}" ] || [ "${AFTER_RETENTION}" != "1" ]; then
  echo "FAIL: after phase 2 dropped BackupRetentionPeriod, the live value is '${AFTER_RETENTION}' (status='${AFTER_STATUS}'), expected 1 -- ModifyDBCluster did not fire or did not reset, so the KEEP assertions below would prove nothing (#5004)" >&2
  exit 1
fi
echo "    OK: phase 2 ModifyDBCluster fired (BackupRetentionPeriod 7 -> 1, CloudFormation's reset) -- the KEEP assertions are non-vacuous"
AFTER_PROTECTION=$(echo "${AFTER}" | jq -r 'if has("DeletionProtection") then .DeletionProtection | tostring else "null" end')
AFTER_IAM=$(echo "${AFTER}" | jq -r 'if has("IAMDatabaseAuthenticationEnabled") then .IAMDatabaseAuthenticationEnabled | tostring else "null" end')
if [ -z "${SETTLED}" ] || [ "${AFTER_PROTECTION}" != "true" ] || [ "${AFTER_IAM}" != "true" ]; then
  echo "FAIL: after removal, SecurityCluster did not keep DeletionProtection=true + IAMDatabaseAuthenticationEnabled=true (status='${AFTER_STATUS}', protection='${AFTER_PROTECTION}', iamAuth='${AFTER_IAM}') — #5004: CloudFormation keeps both on removal" >&2
  exit 1
fi
echo "    OK: after removal, AWS kept DeletionProtection=true + IAMDatabaseAuthenticationEnabled=true (#5004, matches CloudFormation)"

AFTER_AUTO_PAUSE=""
for i in $(seq 1 12); do
  AFTER_AUTO_PAUSE=$(aws rds describe-db-clusters --db-cluster-identifier "${DB_CLUSTER_ID}" \
    --region "${REGION}" \
    --query 'DBClusters[0].ServerlessV2ScalingConfiguration.SecondsUntilAutoPause' --output text)
  [ "${AFTER_AUTO_PAUSE}" = "1800" ] && break
  if [ "${i}" -lt 12 ]; then
    sleep 10
  fi
done
if [ "${AFTER_AUTO_PAUSE}" != "1800" ]; then
  echo "FAIL: #5466: after phase 2, the SecurityCluster SecondsUntilAutoPause is '${AFTER_AUTO_PAUSE}', expected 1800 (ModifyDBCluster did not send it)" >&2
  exit 1
fi
echo "    OK: after phase 2, SecondsUntilAutoPause == 1800 (#5466)"

AFTER_SGS=""
for i in $(seq 1 30); do
  AFTER_SGS=$(cluster_sgs "${DB_CLUSTER_ID}")
  [ "${AFTER_SGS}" = "${DEFAULT_SG_ID}:active" ] && break
  if [ "${i}" -lt 30 ]; then
    sleep 10
  fi
done
if [ "${AFTER_SGS}" != "${DEFAULT_SG_ID}:active" ]; then
  echo "FAIL: #1160: after VpcSecurityGroupIds was removed, the SecurityCluster's groups are '${AFTER_SGS}', want '${DEFAULT_SG_ID}:active' (the VPC default group, as CloudFormation does; still '${CUSTOM_SG_ID}' means the removal sent nothing)" >&2
  exit 1
fi
echo "    OK: after VpcSecurityGroupIds removal, the SecurityCluster moved to the VPC default ${DEFAULT_SG_ID} (#1160, matches CloudFormation)"

AFTER=""
for i in $(seq 1 30); do
  AFTER=$(aws rds describe-db-clusters \
    --db-cluster-identifier "${DB_CLUSTER_ID}" \
    --region "${REGION}" \
    --query 'DBClusters[0]' --output json)
  if [ "$(echo "${AFTER}" | jq -r '.Status // "null"')" = "available" ] \
    && [ "$(echo "${AFTER}" | jq -r '.Port // "null"')" = "5432" ] \
    && [ "$(echo "${AFTER}" | jq -r '.MasterUserSecret.SecretArn // "null"')" = "null" ]; then
    break
  fi
  if [ "${i}" -lt 30 ]; then
    sleep 10
  fi
done
AFTER_PORT=$(echo "${AFTER}" | jq -r '.Port // "null"')
if [ "${AFTER_PORT}" != "5432" ]; then
  echo "FAIL: #1160: after Port was removed, the SecurityCluster's Port is '${AFTER_PORT}', want 5432 (CloudFormation resets it to the engine default; 5433 means the removal sent nothing)" >&2
  exit 1
fi
echo "    OK: after Port removal, the SecurityCluster is on 5432 (#1160, matches CloudFormation)"
AFTER_INTERVAL=$(echo "${AFTER}" | jq -r '.MonitoringInterval // "null"')
AFTER_ROLE=$(echo "${AFTER}" | jq -r '.MonitoringRoleArn // "null"')
if [ "${AFTER_INTERVAL}" != "${EXPECTED_MONITORING_INTERVAL}" ] || [ "${AFTER_ROLE}" != "${ACTUAL_ROLE}" ]; then
  echo "FAIL: #1160: after MonitoringInterval + MonitoringRoleArn were removed, the SecurityCluster has interval '${AFTER_INTERVAL}' and role '${AFTER_ROLE}', want '${EXPECTED_MONITORING_INTERVAL}' and '${ACTUAL_ROLE}' (CloudFormation keeps both; interval 0 means cdkd sent a reset)" >&2
  exit 1
fi
echo "    OK: after MonitoringInterval + MonitoringRoleArn removal, AWS kept ${AFTER_INTERVAL} and the role (#1160, matches CloudFormation)"
AFTER_SECRET=$(echo "${AFTER}" | jq -r '.MasterUserSecret.SecretArn // "null"')
if [ "${AFTER_SECRET}" != "null" ]; then
  echo "FAIL: #1160: after ManageMasterUserPassword was removed with a MasterUserPassword added, the SecurityCluster still has the managed secret '${AFTER_SECRET}' (CloudFormation sends ManageMasterUserPassword false, which turns it off)" >&2
  exit 1
fi
echo "    OK: after ManageMasterUserPassword removal, the managed master password is off (#1160, matches CloudFormation)"

AFTER_2762=""
for i in $(seq 1 12); do
  if ! AFTER_2762_JSON=$(aws rds describe-db-clusters \
    --db-cluster-identifier "${DB_CLUSTER_ID}" \
    --region "${REGION}" \
    --query 'DBClusters[0]' --output json); then
    sleep 10
    continue
  fi
  AFTER_2762=$(echo "${AFTER_2762_JSON}" | jq -r '[.DBClusterParameterGroup, .PreferredBackupWindow, .PreferredMaintenanceWindow, (.CopyTagsToSnapshot | tostring), (.StorageType // "absent")] | join(" ")')
  [ "$(echo "${AFTER_2762_JSON}" | jq -r '.PreferredMaintenanceWindow // "null"')" = "mon:06:00-mon:06:30" ] && break
  if [ "${i}" -lt 12 ]; then
    sleep 10
  fi
done
WANT_AFTER_2762="${PARAMS_NAME} 03:00-03:30 mon:06:00-mon:06:30 true aurora-iopt1"
if [ "${AFTER_2762}" != "${WANT_AFTER_2762}" ]; then
  echo "FAIL: #2762: after phase 2, the SecurityCluster [parameter group, backup window, maintenance window, CopyTagsToSnapshot, StorageType] is '${AFTER_2762}', want '${WANT_AFTER_2762}' (the changed window must be live; the four removed members must be KEPT, as CloudFormation keeps them)" >&2
  exit 1
fi
echo "    OK: after phase 2, the maintenance window changed and the removed parameter group, backup window, CopyTagsToSnapshot and StorageType were kept (#2762)"

AFTER_LOGS_JSON=$(aws rds describe-db-clusters \
  --db-cluster-identifier "${DB_CLUSTER_ID}" \
  --region "${REGION}" \
  --query 'DBClusters[0]' --output json)
AFTER_LOGS=$(sec_log_exports "${AFTER_LOGS_JSON}")
if [ "${AFTER_LOGS}" != "iam-db-auth-error pending=null" ]; then
  echo "FAIL: #5639: phase 2: SecurityCluster EnabledCloudwatchLogsExports is '${AFTER_LOGS}', want 'iam-db-auth-error pending=null' (ModifyDBCluster must enable the added log type and disable the dropped one)" >&2
  exit 1
fi
echo "    OK: phase 2: SecurityCluster exports iam-db-auth-error only; postgresql was disabled (#5639)"

AFTER_ROLES=$(sec_roles "${AFTER_LOGS_JSON}")
if [ "${AFTER_ROLES}" != "" ]; then
  echo "FAIL: #5639: phase 2: SecurityCluster AssociatedRoles is '${AFTER_ROLES}', want none (a removed AssociatedRoles must detach the recorded export role)" >&2
  exit 1
fi
echo "    OK: phase 2: the removed AssociatedRoles detached the export role (#5639)"

AFTER_SCALARS=$(sec_scalars "${AFTER_LOGS_JSON}")
if [ "${AFTER_SCALARS}" != "true true 465 IPV4 false advanced open-source-rds-extended-support-disabled" ]; then
  echo "FAIL: #5639: phase 2: SecurityCluster [AutoMinorVersionUpgrade, PerformanceInsightsEnabled, PerformanceInsightsRetentionPeriod, NetworkType, HttpEndpointEnabled, DatabaseInsightsMode, EngineLifecycleSupport] is '${AFTER_SCALARS}', want 'true true 465 IPV4 false advanced open-source-rds-extended-support-disabled' (ModifyDBCluster must send the changed flag, retention and Database Insights mode; the removed EnableHttpEndpoint must turn the Data API off)" >&2
  exit 1
fi
echo "    OK: phase 2: AutoMinorVersionUpgrade true, retention 465 days, Database Insights advanced, Data API off after its removal (#5639)"

TAGS=$(tg_tags "${TG_ARN}")
if [ -n "${TAGS}" ]; then
  echo "FAIL: #4087: the template dropped Tags but the target group still carries '${TAGS}'" >&2
  exit 1
fi
echo "    OK: dropping Tags from the template removed them from the target group (#4087)"

POST_MAX_CONN=$(aws rds describe-db-proxy-target-groups --db-proxy-name "${PROXY_NAME}" \
  --target-group-name default --region "${REGION}" \
  --query 'TargetGroups[0].ConnectionPoolConfig.MaxConnectionsPercent' --output text)
if [ "${POST_MAX_CONN}" != "90" ]; then
  echo "FAIL: #3945: after phase 2, MaxConnectionsPercent is '${POST_MAX_CONN}', expected 90 -- the DBProxyTargetGroup update did not apply" >&2
  exit 1
fi
# jq over the whole list, not `--query`: the CLI applies a query per page.
POST_TARGETS_JSON=$(aws rds describe-db-proxy-targets --db-proxy-name "${PROXY_NAME}" \
  --target-group-name default --region "${REGION}" --output json)
POST_CLUSTERS=$(echo "${POST_TARGETS_JSON}" | jq -c '[.Targets[] | select(.Type == "TRACKED_CLUSTER") | .RdsResourceId] | sort')
if [ "${POST_CLUSTERS}" != "[\"${AURORA_CLUSTER_ID}\"]" ]; then
  echo "FAIL: #3945: after phase 2 the proxy's cluster targets are ${POST_CLUSTERS}, expected [\"${AURORA_CLUSTER_ID}\"]" >&2
  exit 1
fi
STRAY_INSTANCES=$(echo "${POST_TARGETS_JSON}" | jq -c --arg c "${AURORA_CLUSTER_ID}" '[.Targets[] | select(.Type == "RDS_INSTANCE" and .TrackedClusterId != $c) | .RdsResourceId]')
if [ "${STRAY_INSTANCES}" != "[]" ]; then
  echo "FAIL: #3945: after phase 2 the proxy holds instance targets outside ${AURORA_CLUSTER_ID}: ${STRAY_INSTANCES}" >&2
  exit 1
fi
POST_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
POST_TG_CLUSTERS=$(echo "${POST_STATE}" | jq -c '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBProxyTargetGroup") | .value.properties.DBClusterIdentifiers] | first')
if [ "${POST_TG_CLUSTERS}" != "[\"${AURORA_CLUSTER_ID}\"]" ]; then
  echo "FAIL: #3945: after phase 2 the DBProxyTargetGroup records DBClusterIdentifiers ${POST_TG_CLUSTERS}, expected [\"${AURORA_CLUSTER_ID}\"]" >&2
  exit 1
fi
echo "    OK: #3945: target group update applied MaxConnectionsPercent=90; ${AURORA_CLUSTER_ID} is still the only cluster target"

# Must follow phase 2's settle polls so no ModifyDBCluster is pending. Later phases restore 1800.
echo "==> Phase 2-autopause: drop SecondsUntilAutoPause (expect the 300-second default, #7697)"
AUTOPAUSE_SYNTH_DIR="$(mktemp -d)"
CDKD_TEST_UPDATE=true CDKD_TEST_AUTOPAUSE_DROP=true node "${LOCAL_DIST}" synth --region "${REGION}" --output "${AUTOPAUSE_SYNTH_DIR}" >/dev/null
DROPPED_SCALING=$(jq -cS '[.Resources | to_entries[] | select(.value.Type == "AWS::RDS::DBCluster" and (.key | test("SecurityCluster"))) | .value.Properties.ServerlessV2ScalingConfiguration] | first' \
  "${AUTOPAUSE_SYNTH_DIR}/${STACK}.template.json")
rm -rf "${AUTOPAUSE_SYNTH_DIR}"
if [ "${DROPPED_SCALING}" != '{"MaxCapacity":1,"MinCapacity":0}' ]; then
  echo "FAIL: #7697 premise: the synthesized SecurityCluster scaling block is ${DROPPED_SCALING}, expected MinCapacity 0 / MaxCapacity 1 with no SecondsUntilAutoPause" >&2
  exit 1
fi
DEPLOY_AP_LOG="$(mktemp)"
if ! CDKD_TEST_UPDATE=true CDKD_TEST_AUTOPAUSE_DROP=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes >"${DEPLOY_AP_LOG}" 2>&1; then
  cat "${DEPLOY_AP_LOG}" >&2
  rm -f "${DEPLOY_AP_LOG}"
  echo "FAIL: #7697: the SecondsUntilAutoPause removal deploy failed" >&2
  exit 1
fi
rm -f "${DEPLOY_AP_LOG}"
DROPPED_AUTO_PAUSE=""
for i in $(seq 1 12); do
  DROPPED_AUTO_PAUSE=$(aws rds describe-db-clusters --db-cluster-identifier "${DB_CLUSTER_ID}" \
    --region "${REGION}" \
    --query 'DBClusters[0].ServerlessV2ScalingConfiguration.SecondsUntilAutoPause' --output text)
  [ "${DROPPED_AUTO_PAUSE}" = "300" ] && break
  if [ "${i}" -lt 12 ]; then
    sleep 10
  fi
done
if [ "${DROPPED_AUTO_PAUSE}" != "300" ]; then
  echo "FAIL: #7697: after dropping SecondsUntilAutoPause, the SecurityCluster reads '${DROPPED_AUTO_PAUSE}', expected the 300-second default (RDS kept the omitted delay)" >&2
  exit 1
fi
echo "    OK: SecondsUntilAutoPause dropped -> 300 (#7697)"

echo "==> Phase 2d: drop the target group's ConnectionPoolConfigurationInfo (kept, as CloudFormation keeps it)"
POOL_SYNTH_DIR="$(mktemp -d)"
CDKD_TEST_UPDATE=true CDKD_TEST_POOL_REMOVAL=true node "${LOCAL_DIST}" synth --region "${REGION}" --output "${POOL_SYNTH_DIR}" >/dev/null
POOL_DECLARED=$(jq '[.Resources[] | select(.Type == "AWS::RDS::DBProxyTargetGroup") | .Properties | has("ConnectionPoolConfigurationInfo")] | any' \
  "${POOL_SYNTH_DIR}/${STACK}.template.json")
rm -rf "${POOL_SYNTH_DIR}"
if [ "${POOL_DECLARED}" != "false" ]; then
  echo "FAIL: #7538 premise: the phase-2d template still declares ConnectionPoolConfigurationInfo" >&2
  exit 1
fi
pool_config() {
  aws rds describe-db-proxy-target-groups --db-proxy-name "${PROXY_NAME}" \
    --target-group-name default --region "${REGION}" --output json \
    | jq -c '.TargetGroups[0].ConnectionPoolConfig | {MaxConnectionsPercent, MaxIdleConnectionsPercent, ConnectionBorrowTimeout, InitQuery, SessionPinningFilters}'
}
POOL_BEFORE="$(pool_config)"
if [ "$(echo "${POOL_BEFORE}" | jq -r '.MaxConnectionsPercent')" != "90" ]; then
  echo "FAIL: #7538 premise: before phase 2d the pool reads ${POOL_BEFORE}, expected MaxConnectionsPercent 90" >&2
  exit 1
fi
POOL_LOG="$(mktemp)"
if ! CDKD_TEST_UPDATE=true CDKD_TEST_POOL_REMOVAL=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${POOL_LOG}" 2>&1; then
  tail -n 40 "${POOL_LOG}" >&2
  rm -f "${POOL_LOG}"
  echo "FAIL: #7538: the phase-2d deploy (pool block removed) failed" >&2
  exit 1
fi
if ! grep -qF "ConnectionPoolConfigurationInfo was removed from the template; the target group keeps its current pool settings, as CloudFormation keeps them" "${POOL_LOG}"; then
  tail -n 40 "${POOL_LOG}" >&2
  rm -f "${POOL_LOG}"
  echo "FAIL: #7538: the phase-2d deploy did not name the kept pool settings" >&2
  exit 1
fi
rm -f "${POOL_LOG}"
POOL_AFTER="$(pool_config)"
if [ "${POOL_AFTER}" != "${POOL_BEFORE}" ]; then
  echo "FAIL: #7538: the pool config changed when its block left the template: before ${POOL_BEFORE}, after ${POOL_AFTER}" >&2
  exit 1
fi
echo "    OK: #7538: the removed pool block was kept (${POOL_AFTER}) and named"

echo "==> Phase 2c: swap the EngineCluster's Engine (aurora-mysql -> aurora-postgresql), first without --force-stateful-recreation"
engine_cluster_id() {
  local state
  state=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -) \
    || { echo "FAIL: #5467: could not read s3://${STATE_BUCKET}/${STATE_KEY}" >&2; exit 1; }
  echo "${state}" \
    | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBCluster" and (.key | test("EngineCluster"))) | .value.physicalId] | first // ""'
}
cluster_engine() { # usage: cluster_engine <cluster id>
  aws rds describe-db-clusters --db-cluster-identifier "$1" --region "${REGION}" \
    --query 'DBClusters[0].Engine' --output text
}
ENGINE_CLUSTER_OLD=$(engine_cluster_id)
if [ -z "${ENGINE_CLUSTER_OLD}" ] || [ "$(cluster_engine "${ENGINE_CLUSTER_OLD}")" != "aurora-mysql" ]; then
  echo "FAIL: #5467 premise: no EngineCluster on aurora-mysql in state ('${ENGINE_CLUSTER_OLD}')" >&2
  exit 1
fi
DEPLOY_2C_LOG="$(mktemp)"
if CDKD_TEST_UPDATE=true CDKD_TEST_ENGINE_SWAP=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes >"${DEPLOY_2C_LOG}" 2>&1; then
  cat "${DEPLOY_2C_LOG}" >&2
  echo "FAIL: #5467: the Engine swap deployed without --force-stateful-recreation; a replacement of the stateful EngineCluster must be refused (a pre-fix cdkd reports it done and keeps the old engine)" >&2
  exit 1
fi
DEPLOY_2C_PLAIN="$(sed $'s/\x1b\\[[0-9;]*m//g' "${DEPLOY_2C_LOG}")"
if ! grep -qF "requires replacement (immutable property changed: Engine)" <<<"${DEPLOY_2C_PLAIN}"; then
  cat "${DEPLOY_2C_LOG}" >&2
  echo "FAIL: #5467: the Engine swap failed, but not with the stateful-replacement refusal naming Engine" >&2
  exit 1
fi
rm -f "${DEPLOY_2C_LOG}"
DEPLOY_2C_LOG=""
if [ "$(engine_cluster_id)" != "${ENGINE_CLUSTER_OLD}" ] || [ "$(cluster_engine "${ENGINE_CLUSTER_OLD}")" != "aurora-mysql" ]; then
  echo "FAIL: #5467: the refused Engine swap changed the EngineCluster (state now '$(engine_cluster_id)', was '${ENGINE_CLUSTER_OLD}')" >&2
  exit 1
fi
echo "    OK: the Engine swap was refused without --force-stateful-recreation; ${ENGINE_CLUSTER_OLD} is untouched (#5467)"

echo "==> Phase 2c: the same swap with --force-stateful-recreation replaces the EngineCluster"
ENGINE_SWAP_START=$(date -u +%Y-%m-%dT%H:%M:%S)
CDKD_TEST_UPDATE=true CDKD_TEST_ENGINE_SWAP=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force-stateful-recreation \
  --yes
ENGINE_CLUSTER_NEW=$(engine_cluster_id)
if [ -z "${ENGINE_CLUSTER_NEW}" ] || [ "${ENGINE_CLUSTER_NEW}" = "${ENGINE_CLUSTER_OLD}" ]; then
  echo "FAIL: #5467: the forced Engine swap did not replace the EngineCluster (state '${ENGINE_CLUSTER_NEW}', was '${ENGINE_CLUSTER_OLD}')" >&2
  exit 1
fi
NEW_ENGINE=$(cluster_engine "${ENGINE_CLUSTER_NEW}")
if [ "${NEW_ENGINE}" != "aurora-postgresql" ]; then
  echo "FAIL: #5467: the replacement EngineCluster ${ENGINE_CLUSTER_NEW} runs '${NEW_ENGINE}', expected aurora-postgresql" >&2
  exit 1
fi
OLD_GONE=""
for i in $(seq 1 60); do
  if gone_probe aws rds describe-db-clusters --db-cluster-identifier "${ENGINE_CLUSTER_OLD}" --region "${REGION}"; then
    OLD_GONE="yes"
    break
  fi
  if [ "${i}" -lt 60 ]; then
    sleep 10
  fi
done
if [ -z "${OLD_GONE}" ]; then
  echo "FAIL: #5467: the replaced EngineCluster ${ENGINE_CLUSTER_OLD} still exists 10 minutes after the replacement" >&2
  exit 1
fi
echo "    OK: the forced Engine swap replaced ${ENGINE_CLUSTER_OLD} with ${ENGINE_CLUSTER_NEW} (aurora-postgresql), and the old cluster is gone (#5467, matches CloudFormation)"

# The delete failure must be terminal, after the protection flip: an unowned cluster member does
# that.
echo "==> Phase 2b: --remove-protection compensation after a terminal delete failure (issue #2204)"

cluster_protection() { # usage: cluster_protection <cluster id>
  local out
  out=$(aws rds describe-db-clusters --db-cluster-identifier "$1" \
    --region "${REGION}" --query 'DBClusters[0]' --output json) || return 1
  echo "${out}" | jq -r 'if has("DeletionProtection") then .DeletionProtection | tostring else "null" end'
}
PRE_PROTECTION=$(cluster_protection "${DB_CLUSTER_ID}")
if [ "${PRE_PROTECTION}" != "true" ]; then
  echo "FAIL: phase 2b premise: DeletionProtection is '${PRE_PROTECTION}' before the destroy, expected 'true'" >&2
  exit 1
fi

# The destroy deletes SecurityMonitoringRole; turn monitoring off so later modifies do not hit a
# cluster naming a missing role.
aws rds modify-db-cluster --db-cluster-identifier "${DB_CLUSTER_ID}" \
  --region "${REGION}" --monitoring-interval 0 --apply-immediately >/dev/null
aws rds wait db-cluster-available --db-cluster-identifier "${DB_CLUSTER_ID}" --region "${REGION}"

# Record the id BEFORE the create, so cleanup deletes a member AWS accepted but the CLI reported
# as failed.
OOB_INSTANCE_ID="cdkd-ra-oob-member-$(date +%s)"
aws rds create-db-instance --db-instance-identifier "${OOB_INSTANCE_ID}" \
  --db-instance-class db.serverless --engine aurora-postgresql \
  --db-cluster-identifier "${DB_CLUSTER_ID}" --region "${REGION}" >/dev/null
aws rds wait db-instance-available --db-instance-identifier "${OOB_INSTANCE_ID}" --region "${REGION}"

seed_tg_cc_api

EVENT_KEYS_2B="$(mktemp)"
if ! deployment_event_keys > "${EVENT_KEYS_2B}"; then
  echo "FAIL: phase 2b: could not list the deployments/ prefix before the destroy" >&2
  exit 1
fi
DESTROY_2B_LOG="$(mktemp)"
if node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force \
  --remove-protection \
  --verbose >"${DESTROY_2B_LOG}" 2>&1; then
  cat "${DESTROY_2B_LOG}" >&2
  echo "FAIL: phase 2b destroy exited 0; the SecurityCluster still holds an out-of-band member, so DeleteDBCluster must refuse" >&2
  exit 1
fi
DESTROY_2B_PLAIN="$(sed $'s/\x1b\\[[0-9;]*m//g' "${DESTROY_2B_LOG}")"
rm -f "${DESTROY_2B_LOG}"
DESTROY_2B_LOG=""
printf '%s\n' "${DESTROY_2B_PLAIN}" >&2
if ! grep -qE "Failed to delete DBCluster SecurityCluster: InvalidDBClusterStateFault\.(\"|$)" <<<"${DESTROY_2B_PLAIN}"; then
  echo "FAIL: phase 2b destroy failed, but not with the DeleteDBCluster catch-wrap (InvalidDBClusterStateFault, class only) -- the arm did not reach the compensation" >&2
  exit 1
fi
if ! grep -qE "Failed to delete DBCluster SecurityCluster: .*(still contains DB instances|non-deleting state)" <<<"${DESTROY_2B_PLAIN}"; then
  echo "FAIL: phase 2b: DeleteDBCluster refused with InvalidDBClusterStateFault, but its --verbose line is not the member refusal (the #5184 final-snapshot race reads \"isn't currently in the available state\") -- the arm did not reach the compensation" >&2
  exit 1
fi
FAILED_2B="$(printf '%s\n' "${DESTROY_2B_PLAIN}" | sed -n 's/^.*✗ Failed to delete \([A-Za-z0-9]*\):.*$/\1/p' | sort -u)"
if ! grep -qx SecurityCluster <<<"${FAILED_2B}"; then
  echo "FAIL: phase 2b: SecurityCluster is not among the failed deletes (got: $(printf '%s ' ${FAILED_2B}))" >&2
  exit 1
fi
UNEXPECTED_2B="$(printf '%s\n' "${FAILED_2B}" | grep -vE '^(SecurityCluster|SecuritySubnetGroup|SecurityClusterParams|AuroraSecurityGroup[0-9A-F]{8}|AuroraVpc[A-Za-z0-9]*)$' || true)"
if [ -n "${UNEXPECTED_2B}" ]; then
  echo "FAIL: phase 2b: deletes failed outside the engineered set: $(printf '%s ' ${UNEXPECTED_2B})" >&2
  exit 1
fi
EVENTS_2B="$(mktemp)"
if ! NEW_EVENT_KEYS_2B="$(deployment_event_keys | LC_ALL=C comm -13 "${EVENT_KEYS_2B}" -)"; then
  echo "FAIL: phase 2b: could not list the deployments/ prefix after the destroy" >&2
  exit 1
fi
while IFS= read -r event_key || [ -n "${event_key}" ]; do
  [ -n "${event_key}" ] || continue
  aws s3 cp "s3://${STATE_BUCKET}/${event_key}" - --quiet \
    | jq -c 'select(.eventType == "RESOURCE_FAILED")' >> "${EVENTS_2B}"
done <<< "${NEW_EVENT_KEYS_2B}"
EVENT_ACCOUNT_2B="$(aws sts get-caller-identity --query Account --output text)"
# On FAIL print only the cdkd prefix and length: the rest may be AWS text naming accounts, roles
# or sessions.
msg_prefix() { case "$1" in *:*) printf '%s' "${1%%:*}" ;; *) printf '<none>' ;; esac; }
assert_failed_event_class_only_2B() { # usage: <logicalId> <wrap prefix>
  local msg
  # Read one value, not a line: a message can span lines.
  msg="$(jq -rs --arg l "$1" '[.[] | select(.logicalId == $l) | .error.message // empty] | last // empty' "${EVENTS_2B}")"
  if [ -z "${msg}" ]; then
    echo "FAIL: phase 2b: the destroy persisted no RESOURCE_FAILED event with an error message for $1 (the #2319 checks below would pass for free)" >&2
    exit 1
  fi
  if ! grep -qE "$2: [A-Za-z0-9]+\.(\"|$)" <<<"${msg}"; then
    echo "FAIL: phase 2b: $1's RESOURCE_FAILED message is not '$2: <ErrorClass>.' (#2319, #6162); observed prefix: '$(msg_prefix "${msg}")', ${#msg} chars" >&2
    exit 1
  fi
  if jq -r --arg l "$1" 'select(.logicalId == $l) | .error.message // empty' "${EVENTS_2B}" \
    | grep -F "${EVENT_ACCOUNT_2B}" >/dev/null; then
    echo "FAIL: phase 2b: $1's RESOURCE_FAILED message quotes AWS's text, with this account's id (#2319); observed prefix: '$(msg_prefix "${msg}")', ${#msg} chars" >&2
    exit 1
  fi
}
assert_failed_event_class_only_2B SecurityCluster "Failed to delete DBCluster SecurityCluster"
rm -f "${EVENTS_2B}" "${EVENT_KEYS_2B}"
EVENTS_2B=""
EVENT_KEYS_2B=""
echo "phase 2b ok: the SecurityCluster RESOURCE_FAILED event names the AWS failure by its class, with no account id"

POST_PROTECTION=""
for i in $(seq 1 12); do
  POST_PROTECTION=$(cluster_protection "${DB_CLUSTER_ID}")
  [ "${POST_PROTECTION}" = "true" ] && break
  if [ "${i}" -lt 12 ]; then
    sleep 5
  fi
done
if [ "${POST_PROTECTION}" != "true" ]; then
  echo "FAIL: phase 2b: a failed destroy left DeletionProtection='${POST_PROTECTION}' on ${DB_CLUSTER_ID} (expected true) -- the --remove-protection flip was not compensated (issue #2204)" >&2
  exit 1
fi
if ! grep -qF -- "--remove-protection had turned DeletionProtection off, so it was re-enabled on ${DB_CLUSTER_ID}." <<<"${DESTROY_2B_PLAIN}"; then
  echo "FAIL: phase 2b: DeletionProtection is back ON, but no restore line names ${DB_CLUSTER_ID} -- the compensation wording drifted" >&2
  exit 1
fi
echo "    OK: SecurityCluster DeletionProtection restored after the terminal delete failure (#2204)"

TG_LEFT=$(tg_field .physicalId)
if [ -n "${TG_LEFT}" ]; then
  echo "FAIL: #4087: the cc-api DBProxyTargetGroup record survived the phase 2b destroy (${TG_LEFT}); it was not deleted through the SDK provider" >&2
  exit 1
fi
echo "    OK: the cc-api target group record was deleted through the SDK provider (#4087)"

delete_oob_instance "${OOB_INSTANCE_ID}"
OOB_INSTANCE_ID=""
echo "    OK: out-of-band member deleted"

echo "==> Phase 3: destroy --remove-protection (phase 2b left the guard ON)"
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force \
  --remove-protection

assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state file is gone"

if gone_probe aws rds describe-db-clusters --db-cluster-identifier "${DB_CLUSTER_ID}" --region "${REGION}"; then
  CLUSTER_STATUS="gone"
elif ! CLUSTER_STATUS=$(aws rds describe-db-clusters \
    --db-cluster-identifier "${DB_CLUSTER_ID}" \
    --region "${REGION}" \
    --query 'DBClusters[0].Status' --output text 2>&1); then
  # The cluster can vanish between gone_probe and this requery.
  grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${CLUSTER_STATUS}" \
    && CLUSTER_STATUS="gone" \
    || { echo "FAIL: describe-db-clusters requery undetermined: ${CLUSTER_STATUS}" >&2; exit 1; }
fi
if [ "${CLUSTER_STATUS}" = "gone" ] || [ "${CLUSTER_STATUS}" = "deleting" ]; then
  echo "    OK: SecurityCluster is gone or deleting (status: ${CLUSTER_STATUS})"
else
  echo "FAIL: SecurityCluster still in unexpected state after destroy: ${CLUSTER_STATUS}" >&2
  exit 1
fi

if gone_probe aws rds describe-db-clusters --db-cluster-identifier "${ENGINE_CLUSTER_NEW}" --region "${REGION}"; then
  ENGINE_STATUS="gone"
elif ! ENGINE_STATUS=$(aws rds describe-db-clusters \
    --db-cluster-identifier "${ENGINE_CLUSTER_NEW}" \
    --region "${REGION}" \
    --query 'DBClusters[0].Status' --output text 2>&1); then
  grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${ENGINE_STATUS}" \
    && ENGINE_STATUS="gone" \
    || { echo "FAIL: describe-db-clusters requery undetermined: ${ENGINE_STATUS}" >&2; exit 1; }
fi
if [ "${ENGINE_STATUS}" != "gone" ] && [ "${ENGINE_STATUS}" != "deleting" ]; then
  echo "FAIL: #5467: the replacement EngineCluster ${ENGINE_CLUSTER_NEW} is '${ENGINE_STATUS}' after destroy" >&2
  exit 1
fi
echo "    OK: EngineCluster ${ENGINE_CLUSTER_NEW} is gone or deleting (status: ${ENGINE_STATUS})"

if gone_probe aws rds describe-db-clusters --db-cluster-identifier "${UPGRADE_CLUSTER_ID}" --region "${REGION}"; then
  UPGRADE_STATUS="gone"
elif ! UPGRADE_STATUS=$(aws rds describe-db-clusters \
    --db-cluster-identifier "${UPGRADE_CLUSTER_ID}" \
    --region "${REGION}" \
    --query 'DBClusters[0].Status' --output text 2>&1); then
  grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${UPGRADE_STATUS}" \
    && UPGRADE_STATUS="gone" \
    || { echo "FAIL: describe-db-clusters requery undetermined: ${UPGRADE_STATUS}" >&2; exit 1; }
fi
if [ "${UPGRADE_STATUS}" != "gone" ] && [ "${UPGRADE_STATUS}" != "deleting" ]; then
  echo "FAIL: #5639: the UpgradeCluster ${UPGRADE_CLUSTER_ID} is '${UPGRADE_STATUS}' after destroy" >&2
  exit 1
fi
echo "    OK: UpgradeCluster ${UPGRADE_CLUSTER_ID} is gone or deleting (status: ${UPGRADE_STATUS})"

assert_gone "global cluster ${GLOBAL_CLUSTER_NAME} still exists after destroy (#5639)" aws rds describe-global-clusters --global-cluster-identifier "${GLOBAL_CLUSTER_NAME}" --region "${REGION}"
echo "    OK: global cluster ${GLOBAL_CLUSTER_NAME} is gone (#5639)"

if ! SEC_SNAPSHOTS=$(this_run_cluster_snapshots "${DB_CLUSTER_ID}"); then
  echo "FAIL: could not list the manual snapshots of ${DB_CLUSTER_ID}" >&2
  exit 1
fi
SEC_FINAL_COUNT=$(printf '%s\n' "${SEC_SNAPSHOTS}" | grep -c -- "^${DB_CLUSTER_ID}-final-[0-9]\{8\}-[0-9]\{6\}$" || true)
SEC_OTHER=$(printf '%s\n' "${SEC_SNAPSHOTS}" | grep -v -- "^${DB_CLUSTER_ID}-final-" | grep -v '^$' || true)
if [ "${SEC_FINAL_COUNT}" != "1" ] || [ -n "${SEC_OTHER}" ]; then
  echo "FAIL: destroying the policy-less ${DB_CLUSTER_ID} took ${SEC_FINAL_COUNT} cdkd final snapshot(s), expected 1 (CloudFormation's default DeletionPolicy is Snapshot; #4030); this run's snapshots: $(printf '%s ' ${SEC_SNAPSHOTS})" >&2
  exit 1
fi
echo "    OK: SecurityCluster destroy took the final snapshot $(printf '%s' "${SEC_SNAPSHOTS}") (#4030; cleanup deletes it)"

if ! LEAKED_SNAPSHOTS=$(this_run_cluster_snapshots "${AURORA_CLUSTER_ID}"); then
  echo "FAIL: could not list the manual snapshots of ${AURORA_CLUSTER_ID}" >&2
  exit 1
fi
if [ -n "${LEAKED_SNAPSHOTS}" ]; then
  echo "FAIL: destroying the Cloud Control-routed ${AURORA_CLUSTER_ID} (DeletionPolicy: Delete) left manual snapshot(s): $(printf '%s ' ${LEAKED_SNAPSHOTS})(issue #3993)" >&2
  exit 1
fi
echo "    OK: no manual snapshot of ${AURORA_CLUSTER_ID} since ${RUN_START}Z (#3993)"

trap - EXIT INT TERM
cleanup
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "rds-aurora state teardown"

echo ""
echo "=== PASS: RDS Aurora integ + #609 DBCluster security backfill + #5004 removal keeps ==="
