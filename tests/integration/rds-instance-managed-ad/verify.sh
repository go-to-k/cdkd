#!/usr/bin/env bash
# verify.sh — cdkd Cloud Control updates of an RDS DB instance joined to an
# AWS Managed Microsoft AD directory (go-to-k/cdkd#8730).
#
# Cloud Control reads a joined instance back with the self-managed
# `DomainFqdn` / `DomainDnsIps`, and its handler sends them on every
# `ModifyDBInstance`; before #8730 RDS refused every update of a joined
# PostgreSQL instance ("Self-managed Active Directory isn't supported for
# engine 'postgres'"), the rollback failed the same way, and every later
# deploy failed. Each update phase below is one a pre-fix cdkd fails.
#
# Phases (one stack, the instance on the Cloud Control route):
#   0. create an AWS Managed Microsoft AD (Standard) directory in the default
#      VPC with the AWS CLI (~30 min; cdkd is not under test there).
#   1. join: deploy a PostgreSQL instance with Domain + DomainIAMRoleName,
#      and an Aurora PostgreSQL cluster joined with a role created in the same
#      deploy (go-to-k/cdkd#8732: RDS refuses the role until it propagates,
#      which cdkd retries; the cluster stays unchanged afterwards).
#   2. change: an unrelated BackupRetentionPeriod change completes, the
#      instance stays joined.
#   3. drop-role: removing DomainIAMRoleName completes and the membership and
#      role stay, as under CloudFormation (its handler sends no unchanged or
#      removed domain member).
#   4. drop-both: removing Domain too completes and RDS leaves the directory,
#      as under CloudFormation.
#   5. destroy, then the directory is deleted.
#
# Budget: directory ~30 min, create + join ~15 min (the cluster in parallel), each update ~5-15 min,
# leaving the directory ~10 min, deletes ~10 min. Run with --max-minutes 120.
#
# Required env vars:
#   STATE_BUCKET — cdkd state bucket (e.g. cdkd-state-{accountId})
#   AWS_REGION   — defaults to us-east-1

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

STACK="CdkdRdsInstanceManagedAdExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
# The stack file's INSTANCE_ID / CLUSTER_ID.
INSTANCE_ID="cdkd-rds-managed-ad-integ"
CLUSTER_ID="cdkd-rds-managed-ad-integ-cluster"
DIRECTORY_NAME="cdkd-integ-8730.example.com"
LOCAL_DIST="${PWD}/../../../dist/cli.js"

# The directories this fixture created, by name (a run aborted mid-create has
# no id recorded anywhere else).
fixture_directories() {
  aws ds describe-directories --region "${REGION}" \
    --query "DirectoryDescriptions[?Name=='${DIRECTORY_NAME}' && Stage!='Deleted' && Stage!='Deleting'].DirectoryId" \
    --output text
}

# Deletes a directory and waits until AWS reports it Deleting, Deleted or gone;
# returns nonzero when the delete was refused or never took (it bills hourly).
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
  # The instance by its fixed name FIRST, and waited out: while it lives its
  # subnet group, security group and the directory cannot be deleted.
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
  # The directory bills hourly: delete every one this fixture named.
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

# --- Phase 0: the directory -----------------------------------------------------
VPC_ID="$(aws ec2 describe-vpcs --region "${REGION}" --filters Name=is-default,Values=true \
  --query 'Vpcs[0].VpcId' --output text)"
case "${VPC_ID}" in
  vpc-?*) ;;
  *) echo "FAIL: no default VPC in ${REGION} ('${VPC_ID}')" >&2; exit 1 ;;
esac
# Two subnets in different Availability Zones (the directory's requirement).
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

# --- Phase 1: join -------------------------------------------------------------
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

# --- Phase 2: an unrelated change ---------------------------------------------
deploy_phase change
GOT="$(aws rds describe-db-instances --db-instance-identifier "${INSTANCE_ID}" --region "${REGION}" \
  --query 'DBInstances[0].BackupRetentionPeriod' --output text)"
[ "${GOT}" = "2" ] || { echo "FAIL (change): BackupRetentionPeriod is '${GOT}', expected 2" >&2; exit 1; }
[ "$(membership)" = "${JOINED}" ] || { echo "FAIL (change): membership changed to '$(membership)'" >&2; exit 1; }
echo "    OK (change): BackupRetentionPeriod 2, still joined"

# --- Phase 3: DomainIAMRoleName removed ----------------------------------------
deploy_phase drop-role
[ "$(membership)" = "${JOINED}" ] || {
  echo "FAIL (drop-role): membership is '$(membership)', expected '${JOINED}' kept as under CloudFormation" >&2
  exit 1
}
echo "    OK (drop-role): membership and role kept"

# --- Phase 4: Domain removed too -----------------------------------------------
deploy_phase drop-both
LEFT=""
for _ in $(seq 1 60); do
  [ "$(membership)" = "none" ] && { LEFT=1; break; }
  sleep 20
done
[ -n "${LEFT}" ] || { echo "FAIL (drop-both): membership is still '$(membership)'" >&2; exit 1; }
echo "    OK (drop-both): the instance left the directory"

# --- Phase 5: destroy ----------------------------------------------------------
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
