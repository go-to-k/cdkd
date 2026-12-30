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

STACK="CdkdRdsMultiAzClusterExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
# Must match CLUSTER_ID in lib/rds-multiaz-cluster-stack.ts.
CLUSTER_ID="cdkd-integ-multiaz-5639"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

# A probe error other than not-found answers `unknown`, so the caller still tries the delete.
cluster_status_or_absent() {
  local out
  if out=$(aws rds describe-db-clusters --db-cluster-identifier "${CLUSTER_ID}" \
    --region "${REGION}" --query 'DBClusters[0].Status' --output text 2>&1); then
    printf '%s\n' "${out}"
  elif grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${out}"; then
    printf '\n'
  else
    echo "    WARN: could not read cluster ${CLUSTER_ID}: ${out}" >&2
    printf 'unknown\n'
  fi
}

sweep_network() { (
  set +eu
  aws rds delete-db-subnet-group --db-subnet-group-name "${CLUSTER_ID}" \
    --region "${REGION}" >/dev/null 2>&1 && echo "    cleanup: deleted subnet group ${CLUSTER_ID}"
  vpcs=$(aws ec2 describe-vpcs --region "${REGION}" \
    --filters 'Name=tag:cdkd-integ-fixture,Values=rds-multiaz-cluster' \
    --query 'Vpcs[].VpcId' --output text 2>&1)
  for vpc in ${vpcs}; do
    case "${vpc}" in
      vpc-?*) ;;
      *)
        echo "    WARN: teardown sweep refused for '${vpc}' (not a VPC id); check the account by hand" >&2
        continue
        ;;
    esac
    for sg in $(aws ec2 describe-security-groups --region "${REGION}" \
      --filters "Name=vpc-id,Values=${vpc}" \
      --query "SecurityGroups[?GroupName!='default'].GroupId" --output text); do
      aws ec2 delete-security-group --group-id "${sg}" --region "${REGION}" >/dev/null
    done
    for subnet in $(aws ec2 describe-subnets --region "${REGION}" \
      --filters "Name=vpc-id,Values=${vpc}" --query 'Subnets[].SubnetId' --output text); do
      aws ec2 delete-subnet --subnet-id "${subnet}" --region "${REGION}" >/dev/null
    done
    for rt in $(aws ec2 describe-route-tables --region "${REGION}" \
      --filters "Name=vpc-id,Values=${vpc}" \
      --query 'RouteTables[?!(Associations[?Main])].RouteTableId' --output text); do
      aws ec2 delete-route-table --route-table-id "${rt}" --region "${REGION}" >/dev/null
    done
    if aws ec2 delete-vpc --vpc-id "${vpc}" --region "${REGION}" >/dev/null; then
      echo "    cleanup: deleted leftover VPC ${vpc}"
    else
      echo "LEAK: VPC ${vpc} (tag cdkd-integ-fixture=rds-multiaz-cluster) could not be deleted; delete it by hand" >&2
    fi
  done
) }

cleanup() {
  echo "==> Cleanup: dropping any leftover state + the Multi-AZ DB cluster"
  set +eu
  if [ -x "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" \
      --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" \
      --skip-final-snapshot \
      --yes
  fi
  # RDS refuses to delete a `creating` or `modifying` cluster, so wait for `available` and retry.
  LEFTOVER_STATUS=$(cluster_status_or_absent)
  if [ -n "${LEFTOVER_STATUS}" ]; then
    if ! aws rds delete-db-cluster --db-cluster-identifier "${CLUSTER_ID}" \
      --skip-final-snapshot --region "${REGION}" >/dev/null 2>&1; then
      aws rds wait db-cluster-available --db-cluster-identifier "${CLUSTER_ID}" \
        --region "${REGION}" >/dev/null 2>&1
      aws rds delete-db-cluster --db-cluster-identifier "${CLUSTER_ID}" \
        --skip-final-snapshot --region "${REGION}" >/dev/null 2>&1
    fi
    echo "    cleanup: deleting leftover cluster ${CLUSTER_ID} (was ${LEFTOVER_STATUS})"
    aws rds wait db-cluster-deleted --db-cluster-identifier "${CLUSTER_ID}" \
      --region "${REGION}" >/dev/null 2>&1
    STILL_STATUS=$(cluster_status_or_absent)
    if [ -n "${STILL_STATUS}" ]; then
      echo "LEAK: cluster ${CLUSTER_ID} is still there (${STILL_STATUS}); delete it with aws rds delete-db-cluster --db-cluster-identifier ${CLUSTER_ID} --skip-final-snapshot" >&2
    fi
    if [ -x "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
      node "${LOCAL_DIST}" state destroy "${STACK}" \
        --state-bucket "${STATE_BUCKET:-}" \
        --region "${REGION}" \
        --skip-final-snapshot \
        --yes
    fi
  fi
  sweep_network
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

describe_cluster() {
  aws rds describe-db-clusters --db-cluster-identifier "${CLUSTER_ID}" \
    --region "${REGION}" --query 'DBClusters[0]' --output json
}

assert_live() {
  local cluster class size iops pending
  cluster=$(describe_cluster)
  class=$(jq -r '.DBClusterInstanceClass // "null"' <<<"${cluster}")
  size=$(jq -r '.AllocatedStorage // "null"' <<<"${cluster}")
  iops=$(jq -r '.Iops // "null"' <<<"${cluster}")
  pending=$(jq -c '[.PendingModifiedValues // {} | .AllocatedStorage, .Iops, .StorageType | select(. != null)]' <<<"${cluster}")
  if [ "${class}" != "$1" ] || [ "${size}" != "$2" ] || [ "${iops}" != "$3" ] || [ "${pending}" != "[]" ]; then
    echo "FAIL: $4: live DBClusterInstanceClass=${class} AllocatedStorage=${size} Iops=${iops} pending=${pending}, expected $1 / $2 / $3 with nothing pending (go-to-k/cdkd#5639)" >&2
    exit 1
  fi
  echo "    OK: $4: live ${class}, ${size} GiB at ${iops} IOPS, nothing pending"
}

cluster_provisioned_by() {
  local state
  state=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -) || return 1
  jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBCluster") | .value.provisionedBy // "sdk"] | first // ""' <<<"${state}"
}

assert_sdk_route() {
  local by
  by=$(cluster_provisioned_by)
  if [ "${by}" != "sdk" ]; then
    echo "FAIL: $1: the MultiAzCluster record is provisionedBy='${by}', expected sdk: a declared DBClusterInstanceClass / AllocatedStorage / Iops routed it to Cloud Control (go-to-k/cdkd#5639)" >&2
    exit 1
  fi
  echo "    OK: $1: MultiAzCluster is provisionedBy=sdk"
}

assert_drift_clean() {
  local drift_out drift_rc
  drift_out=$(mktemp)
  set +e
  node "${LOCAL_DIST}" drift "${STACK}" \
    --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" > "${drift_out}" 2>&1
  drift_rc=$?
  set -e
  # All four markers must fail the check: `~` drifted, `?` unsupported, `!` not compared, `-`
  # deleted. Each means the readback did not prove it unchanged.
  if grep -qE '^[[:space:]]*[~?!-] MultiAzCluster \(AWS::RDS::DBCluster\)' "${drift_out}"; then
    echo "FAIL: $1: cdkd drift reports the unchanged MultiAzCluster as drifted, unsupported, not compared or deleted (go-to-k/cdkd#5639; drift rc=${drift_rc}):" >&2
    cat "${drift_out}" >&2
    rm -f "${drift_out}"
    exit 1
  fi
  # Require the stack's verdict heading: rc cannot tell a crash from detected drift (both exit 1),
  # and a crash prints no drift rows.
  if ! grep -qE "^[[:space:]]*(✓|⚠) ${STACK} \(${REGION}\): " "${drift_out}"; then
    echo "FAIL: $1: cdkd drift did not report on ${STACK} (rc=${drift_rc}), so it compared nothing (go-to-k/cdkd#5639):" >&2
    cat "${drift_out}" >&2
    rm -f "${drift_out}"
    exit 1
  fi
  rm -f "${drift_out}"
  echo "    OK: $1: cdkd drift does not report MultiAzCluster as drifted"
}

assert_in_place() {
  local id
  id=$(describe_cluster | jq -r '.DbClusterResourceId // ""')
  if [ "${id}" != "${RESOURCE_ID}" ]; then
    echo "FAIL: $1: DbClusterResourceId changed (${RESOURCE_ID} -> ${id}): the cluster was replaced, not updated in place" >&2
    exit 1
  fi
  echo "    OK: $1: updated in place (DbClusterResourceId ${RESOURCE_ID})"
}

echo "==> Phase 1: deploy db.c6gd.medium, io1 100 GiB at 1000 IOPS"
env -u CDKD_TEST_UPDATE -u CDKD_TEST_REMOVAL -u CDKD_TEST_REFUSED node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

assert_sdk_route "phase 1"
assert_live "db.c6gd.medium" "100" "1000" "phase 1"
PHASE1_CLUSTER=$(describe_cluster)
RESOURCE_ID=$(jq -r '.DbClusterResourceId // ""' <<<"${PHASE1_CLUSTER}")
SECRET_ARN=$(jq -r '.MasterUserSecret.SecretArn // ""' <<<"${PHASE1_CLUSTER}")
SUBNET_GROUP=$(jq -r '.DBSubnetGroup // ""' <<<"${PHASE1_CLUSTER}")
SG_ID=$(jq -r '.VpcSecurityGroups[0].VpcSecurityGroupId // ""' <<<"${PHASE1_CLUSTER}")
VPC_ID=$(aws ec2 describe-security-groups --group-ids "${SG_ID}" --region "${REGION}" \
  --query 'SecurityGroups[0].VpcId' --output text)
if [ -z "${RESOURCE_ID}" ] || [ -z "${SECRET_ARN}" ] || [ -z "${SUBNET_GROUP}" ] || [ -z "${SG_ID}" ] || [ -z "${VPC_ID}" ]; then
  echo "FAIL: phase 1: DescribeDBClusters did not report the DbClusterResourceId, the managed master secret, the subnet group or the security group and its VPC" >&2
  exit 1
fi

assert_drift_clean "phase 1"
# Keep beside the drift check: a clean drift would also pass a readback that dropped these three
# properties.
OBSERVED=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - |
  jq -c '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBCluster") | .value.observedProperties // {} | {DBClusterInstanceClass, AllocatedStorage, Iops}] | first // {}')
if [ "${OBSERVED}" != '{"DBClusterInstanceClass":"db.c6gd.medium","AllocatedStorage":100,"Iops":1000}' ]; then
  echo "FAIL: phase 1: the MultiAzCluster observed baseline holds ${OBSERVED}, expected db.c6gd.medium / 100 / 1000: readCurrentState does not report them (go-to-k/cdkd#5639)" >&2
  exit 1
fi
echo "    OK: phase 1: the observed baseline holds the class, size and IOPS"

echo "==> Phase 1b: RDS refuses the phase 2 update, and its revert records the size the cluster has"
set +e
REFUSED_OUT="$(CDKD_TEST_UPDATE=true CDKD_TEST_REFUSED=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes --no-rollback 2>&1)"
REFUSED_RC=$?
set -e
echo "${REFUSED_OUT}"
if [ "${REFUSED_RC}" -eq 0 ]; then
  echo "FAIL: phase 1b: the deploy succeeded, but RDS should have refused BackupRetentionPeriod 36" >&2
  exit 1
fi
if ! grep -q 'Failed to update DBCluster MultiAzCluster: InvalidParameterValue' <<<"${REFUSED_OUT}"; then
  echo "FAIL: phase 1b: the deploy failed, but not because RDS refused the update" >&2
  exit 1
fi
assert_live "db.c6gd.medium" "100" "1000" "phase 1b (refused)"
REVERT_OUT="$(node "${LOCAL_DIST}" rollback "${STACK}" --revert-failed \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes 2>&1)" || {
  echo "FAIL: phase 1b: the revert failed:" >&2
  echo "${REVERT_OUT}" >&2
  exit 1
}
echo "${REVERT_OUT}"
if ! grep -q 'MultiAzCluster reverted successfully' <<<"${REVERT_OUT}"; then
  echo "FAIL: phase 1b did not revert MultiAzCluster, so it proves nothing" >&2
  exit 1
fi
assert_live "db.c6gd.medium" "100" "1000" "phase 1b (reverted)"
RECORDED=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - |
  jq -c '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBCluster") | .value.properties.AllocatedStorage] | first')
if [ "${RECORDED}" != "100" ]; then
  echo "FAIL: phase 1b: state records AllocatedStorage ${RECORDED} after the revert, but the cluster has 100 GiB" >&2
  exit 1
fi
echo "    OK: phase 1b: state records 100 GiB"

echo "==> Phase 2: update to db.c6gd.large, 120 GiB at 1200 IOPS"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

assert_sdk_route "phase 2"
# No wait before asserting: the deploy itself must wait for the change to apply.
assert_live "db.c6gd.large" "120" "1200" "phase 2"
assert_in_place "phase 2"

echo "==> Phase 3: drop DBClusterInstanceClass / AllocatedStorage / Iops, BackupRetentionPeriod 1 -> 2"
CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

RETENTION=$(describe_cluster | jq -r '.BackupRetentionPeriod // "null"')
if [ "${RETENTION}" != "2" ]; then
  echo "FAIL: phase 3: live BackupRetentionPeriod=${RETENTION}, expected 2: the companion change did not reach AWS, so the removal below proves nothing" >&2
  exit 1
fi
echo "    OK: phase 3: the companion BackupRetentionPeriod change is live"
assert_live "db.c6gd.large" "120" "1200" "phase 3 (removed values kept)"
assert_in_place "phase 3"
assert_drift_clean "phase 3"

echo "==> Destroy"
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force

assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state file is gone"

if gone_probe aws rds describe-db-clusters --db-cluster-identifier "${CLUSTER_ID}" --region "${REGION}"; then
  CLUSTER_STATUS="gone"
elif ! CLUSTER_STATUS=$(aws rds describe-db-clusters \
    --db-cluster-identifier "${CLUSTER_ID}" \
    --region "${REGION}" \
    --query 'DBClusters[0].Status' --output text 2>&1); then
  grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${CLUSTER_STATUS}" \
    && CLUSTER_STATUS="gone" \
    || { echo "FAIL: describe-db-clusters requery undetermined: ${CLUSTER_STATUS}" >&2; exit 1; }
fi
if [ "${CLUSTER_STATUS}" = "gone" ] || [ "${CLUSTER_STATUS}" = "deleting" ]; then
  echo "    OK: the cluster is gone or deleting (status: ${CLUSTER_STATUS})"
else
  echo "FAIL: the cluster is in an unexpected state after destroy: ${CLUSTER_STATUS}" >&2
  exit 1
fi
if [ "${CLUSTER_STATUS}" = "deleting" ]; then
  aws rds wait db-cluster-deleted --db-cluster-identifier "${CLUSTER_ID}" --region "${REGION}"
fi

assert_gone "DB subnet group ${SUBNET_GROUP} still exists after destroy" aws rds describe-db-subnet-groups --db-subnet-group-name "${SUBNET_GROUP}" --region "${REGION}"
echo "    OK: the DB subnet group is gone"
assert_gone "security group ${SG_ID} still exists after destroy" aws ec2 describe-security-groups --group-ids "${SG_ID}" --region "${REGION}"
assert_gone "VPC ${VPC_ID} still exists after destroy" aws ec2 describe-vpcs --vpc-ids "${VPC_ID}" --region "${REGION}"
echo "    OK: the security group and the VPC are gone"

# The RDS-managed secret may be gone or only scheduled for deletion.
if ! gone_probe aws secretsmanager describe-secret --secret-id "${SECRET_ARN}" --region "${REGION}"; then
  if ! SECRET_DELETED=$(aws secretsmanager describe-secret --secret-id "${SECRET_ARN}" \
      --region "${REGION}" --query 'DeletedDate' --output text 2>&1); then
    grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${SECRET_DELETED}" \
      && SECRET_DELETED="gone" \
      || { echo "FAIL: describe-secret requery undetermined: ${SECRET_DELETED}" >&2; exit 1; }
  fi
  if [ -z "${SECRET_DELETED}" ] || [ "${SECRET_DELETED}" = "None" ]; then
    echo "FAIL: the cluster's managed master secret is still live after destroy (go-to-k/cdkd#5639)" >&2
    exit 1
  fi
fi
echo "    OK: the managed master secret is gone or scheduled for deletion"

trap - EXIT INT TERM
echo "[verify] PASS — Multi-AZ DB cluster class / storage / IOPS on the SDK route (go-to-k/cdkd#5639)"
