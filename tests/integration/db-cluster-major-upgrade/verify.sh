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

export AWS_PAGER=""

STACK="CdkdDbClusterMajorUpgradeExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
DOCDB_ID="cdkddbclustermajorupgradeexample-docdb"
NEPTUNE_ID="cdkddbclustermajorupgradeexample-neptune"
LOCAL_DIST="${PWD}/../../../dist/cli.js"

# AWS takes a manual `preupgrade-*` snapshot before a major upgrade, and no destroy deletes it.
delete_preupgrade_snapshots() { # usage: delete_preupgrade_snapshots <cluster id>
  local snap snaps
  if ! snaps="$(aws rds describe-db-cluster-snapshots --region "${REGION}" --snapshot-type manual \
    --query "DBClusterSnapshots[?starts_with(DBClusterSnapshotIdentifier, 'preupgrade-$1-')].DBClusterSnapshotIdentifier" --output text)"; then
    echo "    WARN: could not list the snapshots of $1; check for a leftover preupgrade-* by hand" >&2
    return 0
  fi
  for snap in ${snaps}; do
    aws rds wait db-cluster-snapshot-available --region "${REGION}" --db-cluster-snapshot-identifier "${snap}"
    aws rds delete-db-cluster-snapshot --region "${REGION}" --db-cluster-snapshot-identifier "${snap}" >/dev/null \
      && echo "    deleted snapshot ${snap}" \
      || echo "    WARN: snapshot ${snap} was not deleted; delete it by hand" >&2
  done
}

wait_gone() { # usage: wait_gone aws <service> <read-verb> [args...]
  local probe_msg probe_rc
  for _ in $(seq 1 90); do
    probe_msg="$( ( gone_probe "$@" ) 2>&1 )"
    probe_rc=$?
    [ "${probe_rc}" -eq 0 ] && return 0
    if [ -n "${probe_msg}" ]; then
      echo "${probe_msg}" >&2
      return 0
    fi
    sleep 10
  done
}

cleanup() {
  echo "==> Cleanup"
  set +eu
  if [ -f "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force >/dev/null 2>&1
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  local instance
  for instance in $(aws docdb describe-db-clusters --region "${REGION}" --db-cluster-identifier "${DOCDB_ID}" \
    --query 'DBClusters[0].DBClusterMembers[].DBInstanceIdentifier' --output text 2>/dev/null); do
    aws docdb delete-db-instance --region "${REGION}" --db-instance-identifier "${instance}" >/dev/null 2>&1 || true
  done
  aws docdb delete-db-cluster --region "${REGION}" --db-cluster-identifier "${DOCDB_ID}" --skip-final-snapshot >/dev/null 2>&1 || true
  wait_gone aws docdb describe-db-clusters --region "${REGION}" --db-cluster-identifier "${DOCDB_ID}"
  for instance in $(aws neptune describe-db-clusters --region "${REGION}" --db-cluster-identifier "${NEPTUNE_ID}" \
    --query 'DBClusters[0].DBClusterMembers[].DBInstanceIdentifier' --output text 2>/dev/null); do
    aws neptune delete-db-instance --region "${REGION}" --db-instance-identifier "${instance}" >/dev/null 2>&1 || true
  done
  aws neptune delete-db-cluster --region "${REGION}" --db-cluster-identifier "${NEPTUNE_ID}" --skip-final-snapshot >/dev/null 2>&1 || true
  wait_gone aws neptune describe-db-clusters --region "${REGION}" --db-cluster-identifier "${NEPTUNE_ID}"
  delete_preupgrade_snapshots "${DOCDB_ID}"
  delete_preupgrade_snapshots "${NEPTUNE_ID}"
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

RUN_START="$(date +%s)"
[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup

expect_eq() { # usage: expect_eq <label> <actual> <expected>
  if [ "$2" != "$3" ]; then
    echo "FAIL: $1 is '$2', expected '$3'" >&2
    exit 1
  fi
  echo "    OK: $1 == $3"
}

state_json() { aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -; }

live_cluster() { # usage: live_cluster <docdb|neptune> <cluster id>
  aws "$1" describe-db-clusters --region "${REGION}" --db-cluster-identifier "$2" --query 'DBClusters[0]' --output json
}
groups_of() { jq -c '[.VpcSecurityGroups[].VpcSecurityGroupId] | sort' <<<"$1"; }
recorded() { # usage: recorded <resource type> <jq filter on the record>
  state_json | jq -r --arg type "$1" "[.resources[] | select(.resourceType == \$type) | $2] | first"
}

echo "==> Phase 1: deploy DocumentDB 4.0.0 and Neptune 1.4.7.0"
env -u CDKD_TEST_UPGRADED node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
DOCDB_1="$(live_cluster docdb "${DOCDB_ID}")"
NEPTUNE_1="$(live_cluster neptune "${NEPTUNE_ID}")"
expect_eq "phase 1: DocumentDB EngineVersion" "$(jq -r '.EngineVersion' <<<"${DOCDB_1}")" "4.0.0"
expect_eq "phase 1: Neptune EngineVersion" "$(jq -r '.EngineVersion' <<<"${NEPTUNE_1}")" "1.4.7.0"
for type in AWS::DocDB::DBCluster AWS::Neptune::DBCluster; do
  expect_eq "phase 1: ${type} provisioned by" "$(recorded "${type}" '.provisionedBy // "sdk"')" "sdk"
  expect_eq "phase 1: ${type} declares its security group" "$(recorded "${type}" '.properties.VpcSecurityGroupIds | length')" "1"
done

echo "==> Phase 2: a deploy that fails after both upgrades rolls the rest back"
rc=0
CDKD_TEST_UPGRADED=true CDKD_TEST_FAIL=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes || rc=$?
[ "${rc}" -ne 0 ] || { echo "FAIL: phase 2: the deploy with a refused queue succeeded" >&2; exit 1; }
for service in docdb neptune; do
  if [ "${service}" = docdb ]; then id="${DOCDB_ID}"; version=5.0.0; else id="${NEPTUNE_ID}"; version=1.5.0.0; fi
  # A backup setting is applied a moment after the call returns.
  for _ in $(seq 1 30); do
    live="$(live_cluster "${service}" "${id}")"
    [ "$(jq -r '.BackupRetentionPeriod' <<<"${live}")" = 1 ] && break
    sleep 10
  done
  expect_eq "phase 2: ${service} stays on the new version" "$(jq -r '.EngineVersion' <<<"${live}")" "${version}"
  expect_eq "phase 2: ${service} backup retention rolled back" "$(jq -r '.BackupRetentionPeriod' <<<"${live}")" "1"
done

echo "==> Phase 3: the same upgrade without the failure (issue #9635)"
CDKD_TEST_UPGRADED=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
# No poll here: the deploy itself waits for the upgrades.
DOCDB_2="$(live_cluster docdb "${DOCDB_ID}")"
NEPTUNE_2="$(live_cluster neptune "${NEPTUNE_ID}")"
expect_eq "phase 3: DocumentDB EngineVersion" "$(jq -r '.EngineVersion' <<<"${DOCDB_2}")" "5.0.0"
expect_eq "phase 3: Neptune EngineVersion" "$(jq -r '.EngineVersion' <<<"${NEPTUNE_2}")" "1.5.0.0"
expect_eq "phase 3: DocumentDB DbClusterResourceId kept" "$(jq -r '.DbClusterResourceId' <<<"${DOCDB_2}")" "$(jq -r '.DbClusterResourceId' <<<"${DOCDB_1}")"
expect_eq "phase 3: Neptune DbClusterResourceId kept" "$(jq -r '.DbClusterResourceId' <<<"${NEPTUNE_2}")" "$(jq -r '.DbClusterResourceId' <<<"${NEPTUNE_1}")"
expect_eq "phase 3: DocumentDB security groups kept" "$(groups_of "${DOCDB_2}")" "$(groups_of "${DOCDB_1}")"
expect_eq "phase 3: Neptune security groups kept" "$(groups_of "${NEPTUNE_2}")" "$(groups_of "${NEPTUNE_1}")"

echo "==> Phase 3a: no drift, on the clusters or on their instances, nothing left to deploy (issue #9645)"
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}"
CDKD_TEST_UPGRADED=true node "${LOCAL_DIST}" diff "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --fail

echo "==> Phase 3b: a parameter group attached by hand is reported, and --revert puts the new engine's back (issue #9645)"
STATE_3="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
WRITER_ID="$(jq -r '.resources.GraphWriter.physicalId' <<<"${STATE_3}")"
BY_HAND="$(jq -r '.resources.GraphByHand.physicalId' <<<"${STATE_3}")"
writer_group() { # prints "<group> <instance status>"
  aws neptune describe-db-instances --region "${REGION}" --db-instance-identifier "${WRITER_ID}" \
    --query 'DBInstances[0].[DBParameterGroups[0].DBParameterGroupName,DBInstanceStatus]' --output text | tr '\t' ' '
}
wait_writer_group() {
  local now=""
  for _ in $(seq 1 40); do
    now="$(writer_group)"
    [ "${now}" = "$1 available" ] && return 0
    sleep 15
  done
  echo "FAIL: phase 3b: the Neptune writer is '${now}', want '$1 available'" >&2
  exit 1
}
aws neptune modify-db-instance --region "${REGION}" --db-instance-identifier "${WRITER_ID}" \
  --db-parameter-group-name "${BY_HAND}" --apply-immediately >/dev/null
wait_writer_group "${BY_HAND}"
DRIFT_JSON="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json || true)"
expect_eq "phase 3b: drift on the writer" "$(jq -c '[.[].drifted[] | .logicalId as $l | .changes[] | [$l, .path, .stateValue, .awsValue]]' <<<"${DRIFT_JSON}")" "[[\"GraphWriter\",\"DBParameterGroupName\",\"default.neptune1.5\",\"${BY_HAND}\"]]"
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --revert --yes
wait_writer_group "default.neptune1.5"
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}"
echo "    OK: phase 3b: the writer is back on default.neptune1.5, and drift is clean"

echo "==> Phase 4: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

assert_gone "DocumentDB cluster ${DOCDB_ID} still exists after destroy" aws docdb describe-db-clusters --region "${REGION}" --db-cluster-identifier "${DOCDB_ID}"
assert_gone "Neptune cluster ${NEPTUNE_ID} still exists after destroy" aws neptune describe-db-clusters --region "${REGION}" --db-cluster-identifier "${NEPTUNE_ID}"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: clusters and state gone"

echo ""
echo "    duration: $(( $(date +%s) - RUN_START ))s"
echo "[verify] PASS — db-cluster-major-upgrade: a new major EngineVersion upgrades both clusters in place, with their security groups declared"
