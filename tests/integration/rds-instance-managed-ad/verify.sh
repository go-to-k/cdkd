#!/usr/bin/env bash
# Takes up to about 2 hours: run with --max-minutes 120.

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

STACK="CdkdRdsInstanceManagedAdExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
INSTANCE_ID="cdkd-rds-managed-ad-integ"
CLUSTER_ID="cdkd-rds-managed-ad-integ-cluster"
DIRECTORY_NAME="cdkd-integ-8730.example.com"
LOCAL_DIST="${PWD}/../../../dist/cli.js"

fixture_directories() {
  aws ds describe-directories --region "${REGION}" \
    --query "DirectoryDescriptions[?Name=='${DIRECTORY_NAME}' && Stage!='Deleted' && Stage!='Deleting'].DirectoryId" \
    --output text
}

delete_directory() { # usage: delete_directory <directory id>
  local out stage
  if ! out="$(aws ds delete-directory --directory-id "$1" --region "${REGION}" 2>&1)"; then
    grep -qiE 'EntityDoesNotExist|does not exist' <<<"${out}" && return 0
    echo "    delete-directory ${1} refused: ${out}" >&2
    return 1
  fi
  for _ in $(seq 1 30); do
    if ! out="$(aws ds describe-directories --directory-ids "$1" --region "${REGION}" \
      --query 'DirectoryDescriptions[0].Stage' --output text 2>&1)"; then
      grep -qiE 'EntityDoesNotExist|does not exist' <<<"${out}" && return 0
    else
      stage="${out}"
      case "${stage}" in Deleting|Deleted) return 0 ;; esac
    fi
    sleep 10
  done
  echo "    directory ${1} still '${stage:-unknown}' 5 min after its delete" >&2
  return 1
}

CLEANED_UP=0
cleanup() {
  if [ "${CLEANED_UP:-0}" = "1" ]; then
    return 0
  fi
  CLEANED_UP=1
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  # Delete the instance first and wait: while it lives, its subnet group, security group and
  # directory cannot be deleted.
  aws rds delete-db-instance --db-instance-identifier "${INSTANCE_ID}" --region "${REGION}" \
    --skip-final-snapshot --delete-automated-backups >/dev/null 2>&1
  aws rds wait db-instance-deleted --db-instance-identifier "${INSTANCE_ID}" \
    --region "${REGION}" >/dev/null 2>&1
  aws rds delete-db-cluster --db-cluster-identifier "${CLUSTER_ID}" --region "${REGION}" \
    --skip-final-snapshot --delete-automated-backups >/dev/null 2>&1
  aws rds wait db-cluster-deleted --db-cluster-identifier "${CLUSTER_ID}" \
    --region "${REGION}" >/dev/null 2>&1
  if [ -x "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    CDKD_INTEG_DIRECTORY_ID=d-0000000000 CDKD_INTEG_VPC_ID=vpc-0 CDKD_INTEG_SUBNET_IDS=subnet-0 \
      node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" --skip-final-snapshot --yes
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  for dir in $(fixture_directories); do
    echo "    deleting directory ${dir}"
    delete_directory "${dir}" || echo "LEAK: directory ${dir} (${DIRECTORY_NAME}) was not deleted and bills hourly; delete it by hand" >&2
  done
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
CLEANED_UP=0

VPC_ID="$(aws ec2 describe-vpcs --region "${REGION}" --filters Name=is-default,Values=true \
  --query 'Vpcs[0].VpcId' --output text)"
case "${VPC_ID}" in
  vpc-?*) ;;
  *) echo "FAIL: no default VPC in ${REGION} ('${VPC_ID}')" >&2; exit 1 ;;
esac
SUBNETS="$(aws ec2 describe-subnets --region "${REGION}" \
  --filters "Name=vpc-id,Values=${VPC_ID}" Name=default-for-az,Values=true \
  --query 'sort_by(Subnets, &AvailabilityZone)[:2].SubnetId' --output text)"
SUBNET_A="$(awk '{print $1}' <<<"${SUBNETS}")"
SUBNET_B="$(awk '{print $2}' <<<"${SUBNETS}")"
if [ -z "${SUBNET_A}" ] || [ -z "${SUBNET_B}" ]; then
  echo "FAIL: the default VPC ${VPC_ID} needs two default subnets ('${SUBNETS}')" >&2
  exit 1
fi

echo "==> Phase 0: create the AWS Managed Microsoft AD directory (~30 min)"
DIRECTORY_ID="$(aws ds create-microsoft-ad --region "${REGION}" --name "${DIRECTORY_NAME}" \
  --short-name CDKD8730 --password "Cdkd-Integ-$(openssl rand -hex 8)-Aa1!" --edition Standard \
  --vpc-settings "VpcId=${VPC_ID},SubnetIds=${SUBNET_A},${SUBNET_B}" \
  --query DirectoryId --output text)"
STAGE=""
for _ in $(seq 1 120); do
  STAGE="$(aws ds describe-directories --region "${REGION}" --directory-ids "${DIRECTORY_ID}" \
    --query 'DirectoryDescriptions[0].Stage' --output text)"
  [ "${STAGE}" = "Active" ] && break
  case "${STAGE}" in Failed|Impaired|Inoperable) break ;; esac
  sleep 30
done
if [ "${STAGE}" != "Active" ]; then
  echo "FAIL: directory ${DIRECTORY_ID} is '${STAGE}', not Active (an AWS prerequisite, not cdkd)" >&2
  exit 1
fi
echo "    OK: directory ${DIRECTORY_ID} is Active"

export CDKD_INTEG_DIRECTORY_ID="${DIRECTORY_ID}"
export CDKD_INTEG_VPC_ID="${VPC_ID}"
export CDKD_INTEG_SUBNET_IDS="${SUBNET_A},${SUBNET_B}"

membership() { # prints "<Domain> <IAMRoleName>" of the first membership, or "none"
  aws rds describe-db-instances --db-instance-identifier "${INSTANCE_ID}" --region "${REGION}" \
    --query 'DBInstances[0].DomainMemberships[0].[Domain,IAMRoleName]' --output text \
    | sed 's/^None$/none/'
}

deploy_phase() { # usage: deploy_phase <phase>
  echo "==> Phase: ${1}"
  CDKD_TEST_PHASE="$1" node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes || {
    echo "FAIL (${1}): the deploy failed; before go-to-k/cdkd#8730 RDS refused every Cloud Control update of a joined instance as a self-managed Active Directory join" >&2
    exit 1
  }
}

deploy_phase join
by="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" \
  | jq -r '.resources[] | select(.resourceType == "AWS::RDS::DBInstance") | .provisionedBy // "sdk"')"
if [ "${by}" != "cc-api" ]; then
  echo "FAIL (join): the instance is provisionedBy '${by}', expected cc-api: the fixture tests the Cloud Control update path" >&2
  exit 1
fi
JOINED="$(membership)"
ROLE="$(awk '{print $2}' <<<"${JOINED}")"
if [ "$(awk '{print $1}' <<<"${JOINED}")" != "${DIRECTORY_ID}" ] || [ -z "${ROLE}" ]; then
  echo "FAIL (join): the instance's membership is '${JOINED}', expected ${DIRECTORY_ID} with a role" >&2
  exit 1
fi
echo "    OK (join): joined to ${DIRECTORY_ID} with ${ROLE} (provisionedBy cc-api)"
CLUSTER_DOMAIN="$(aws rds describe-db-clusters --db-cluster-identifier "${CLUSTER_ID}" --region "${REGION}" \
  --query 'DBClusters[0].DomainMemberships[0].Domain' --output text)"
[ "${CLUSTER_DOMAIN}" = "${DIRECTORY_ID}" ] || {
  echo "FAIL (join): the cluster's membership is '${CLUSTER_DOMAIN}', expected ${DIRECTORY_ID} (go-to-k/cdkd#8732)" >&2
  exit 1
}
echo "    OK (join): the cluster created with its fresh role and joined ${DIRECTORY_ID}"

deploy_phase change
GOT="$(aws rds describe-db-instances --db-instance-identifier "${INSTANCE_ID}" --region "${REGION}" \
  --query 'DBInstances[0].BackupRetentionPeriod' --output text)"
[ "${GOT}" = "2" ] || { echo "FAIL (change): BackupRetentionPeriod is '${GOT}', expected 2" >&2; exit 1; }
[ "$(membership)" = "${JOINED}" ] || { echo "FAIL (change): membership changed to '$(membership)'" >&2; exit 1; }
echo "    OK (change): BackupRetentionPeriod 2, still joined"

deploy_phase drop-role
[ "$(membership)" = "${JOINED}" ] || {
  echo "FAIL (drop-role): membership is '$(membership)', expected '${JOINED}' kept as under CloudFormation" >&2
  exit 1
}
echo "    OK (drop-role): membership and role kept"

deploy_phase drop-both
LEFT=""
for _ in $(seq 1 60); do
  [ "$(membership)" = "none" ] && { LEFT=1; break; }
  sleep 20
done
[ -n "${LEFT}" ] || { echo "FAIL (drop-both): membership is still '$(membership)'" >&2; exit 1; }
echo "    OK (drop-both): the instance left the directory"

echo "==> Phase 5: destroy"
CDKD_TEST_PHASE=drop-both node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --force
assert_gone "instance ${INSTANCE_ID} remains after destroy" \
  aws rds describe-db-instances --db-instance-identifier "${INSTANCE_ID}" --region "${REGION}"
assert_gone "cluster ${CLUSTER_ID} remains after destroy" \
  aws rds describe-db-clusters --db-cluster-identifier "${CLUSTER_ID}" --region "${REGION}"
assert_gone "state remains" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: instance and state gone"
delete_directory "${DIRECTORY_ID}" || { echo "FAIL: directory ${DIRECTORY_ID} was not deleted" >&2; exit 1; }
echo "    OK: directory ${DIRECTORY_ID} deleted"

echo ""
echo "==> rds-instance-managed-ad test passed"
