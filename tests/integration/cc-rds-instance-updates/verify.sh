#!/usr/bin/env bash
# Cloud Control updates of an RDS read replica and a SQL Server volume removal
# (#8748, #8749).
#
# Phases (one run-scoped stack):
#   1. create: a MySQL source (SDK route, password from the Seed secret), its read replica and a SQL Server SE
#      instance with rdsdbdata2 (both on Cloud Control through ApplyImmediately).
#   2. CDKD_TEST_REMOVAL=true: the replica's tag changes and the SQL Server
#      instance's AdditionalStorageVolumes is removed. The deploy succeeds; both
#      instances update in place (same DbiResourceId); the replica still reads
#      its source; the volume is gone; RDS reported no master-credential reset
#      on the SQL Server instance (the unchanged password is not re-sent).
#   3. destroy: every resource, the state and its S3 versions are gone.
#
# Budget: the SQL Server create ~25 min (in parallel with the replica), the
# removal ~10 min, the delete ~10 min.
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
# shellcheck source=../s3-versions.sh
source ../s3-versions.sh
BASE="CdkdCcRdsInstanceUpdatesExample"
REGION="${AWS_REGION:-us-east-1}"
LOCAL_DIST="$(cd ../../../dist && pwd)/cli.js"
: "${STATE_BUCKET:?Set STATE_BUCKET to the integration state bucket}"
RUN="$(node -p "require('node:crypto').randomBytes(8).toString('hex')")"
export CDKD_INTEG_RUN_ID="${RUN}"
STACK="${BASE}-${RUN}"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
STATE_KEY="${STATE_PREFIX}state.json"
LOCK_KEY="${STATE_PREFIX}lock.json"

echo "==> Testing ${STACK} with state prefix ${STATE_PREFIX}"
test -f "${LOCAL_DIST}"
unset CDKD_TEST_REMOVAL

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  npm install
fi

assert_empty() {
  assert_gone "state still present" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
  assert_gone "lock still present" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${LOCK_KEY}"
  assert_gone "rollback journal still present" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_PREFIX}rollback-journal.json"
}

# Never tear down another run or purge the evidence from a failed recovery.
cleanup() {
  local destroy_rc=0
  trap - EXIT INT TERM
  if [ "${STACK_PHASE}" = before ]; then
    assert_empty
    return
  fi
  if ! (gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${LOCK_KEY}"); then
    echo "WARN: lock present or unreadable, preserving ${STATE_PREFIX}" >&2
    return 1
  fi
  if [ "${STACK_PHASE}" = active ]; then
    if ! (gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"); then
      set +e
      node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --stack-region "${REGION}" --yes
      destroy_rc=$?
      set -e
    fi
  fi
  if [ "${destroy_rc}" -eq 0 ]; then
    assert_empty
    s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" noncurrent
  else
    return "${destroy_rc}"
  fi
}

deploy() {
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes "$@"
}

# Identifiers and routes only: the state also holds the password reference.
inspect() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - |
    jq -ce '.resources as $r |
      {src:$r.Src.physicalId,replica:$r.Replica.physicalId,sql:$r.Sql.physicalId,
       replicaRoute:$r.Replica.provisionedBy,sqlRoute:$r.Sql.provisionedBy,
       seed:$r.Seed.physicalId,vpc:$r.Vpc.physicalId,group:$r.Group.physicalId,
       subnets:$r.Subnets.physicalId,subnet0:$r.Subnet0.physicalId,subnet1:$r.Subnet1.physicalId} |
      select(all(.[]; type == "string" and length > 0))'
}

assert_secret_deleted() {
  local deleted
  if deleted="$(aws secretsmanager describe-secret --region "${REGION}" --secret-id "$1" --query DeletedDate --output text 2>&1)"; then
    test -n "${deleted}" && test "${deleted}" != None || { echo "FAIL: secret $1 still live" >&2; exit 1; }
  else
    grep -Fq ResourceNotFoundException <<<"${deleted}" || { echo "FAIL: cannot check secret deletion" >&2; exit 1; }
  fi
}

instance() { # usage: instance <identifier> -> one available instance's fields
  aws rds describe-db-instances --region "${REGION}" --db-instance-identifier "$1" --output json |
    jq -ce '.DBInstances | select(length == 1) | .[0] | select(.DBInstanceStatus == "available") |
      {resource:.DbiResourceId,source:.ReadReplicaSourceDBInstanceIdentifier,
       volumes:[(.AdditionalStorageVolumes // [])[].VolumeName],
       tags:[(.TagList // [])[] | select(.Key == "CdkdPhase") | .Value]}'
}

STACK_PHASE=before
cleanup
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}"
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM
STACK_PHASE=active

# --- Phase 1: create ---------------------------------------------------------
echo "==> Phase 1: create the source, the replica and the SQL Server instance"
deploy
IDS="$(inspect)"
jq -e '.replicaRoute == "cc-api" and .sqlRoute == "cc-api"' <<<"${IDS}"
SRC="$(jq -r .src <<<"${IDS}")"
REPLICA="$(jq -r .replica <<<"${IDS}")"
SQL="$(jq -r .sql <<<"${IDS}")"
REPLICA_BEFORE="$(instance "${REPLICA}")"
SQL_BEFORE="$(instance "${SQL}")"
jq -e --arg src "${SRC}" '.source == $src and .tags == ["initial"]' <<<"${REPLICA_BEFORE}"
jq -e '.volumes == ["rdsdbdata2"]' <<<"${SQL_BEFORE}"
SINCE="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

# --- Phase 2: replica tag change, volume removal ----------------------------
echo "==> Phase 2: change the replica's tag and remove the SQL Server volume"
CDKD_TEST_REMOVAL=true deploy
test "$(inspect)" = "${IDS}"
# A backup RDS starts after the deploy returned is not cdkd's to wait out.
aws rds wait db-instance-available --region "${REGION}" --db-instance-identifier "${REPLICA}"
aws rds wait db-instance-available --region "${REGION}" --db-instance-identifier "${SQL}"
REPLICA_AFTER="$(instance "${REPLICA}")"
SQL_AFTER="$(instance "${SQL}")"
jq -e --arg src "${SRC}" '.source == $src and .tags == ["updated"]' <<<"${REPLICA_AFTER}"
test "$(jq -r .resource <<<"${REPLICA_BEFORE}")" = "$(jq -r .resource <<<"${REPLICA_AFTER}")"
jq -e '.volumes == []' <<<"${SQL_AFTER}"
test "$(jq -r .resource <<<"${SQL_BEFORE}")" = "$(jq -r .resource <<<"${SQL_AFTER}")"
for id in "${SQL}" "${SRC}"; do
  RESETS="$(aws rds describe-events --region "${REGION}" --source-type db-instance \
    --source-identifier "${id}" --start-time "${SINCE}" --output json |
    jq '[.Events[] | select(.Message | test("master credentials"; "i"))] | length')"
  if [ "${RESETS}" != "0" ]; then
    echo "FAIL: RDS reset ${id}'s master credentials on a deploy that left the password unchanged (#8748)" >&2
    exit 1
  fi
done
echo "    OK: both instances updated in place; the volume is gone; no credential reset"

# --- Phase 3: destroy --------------------------------------------------------
echo "==> Phase 3: destroy"
CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
STACK_PHASE=destroyed
assert_empty
for id in "${REPLICA}" "${SQL}" "${SRC}"; do
  if ! gone_probe aws rds describe-db-instances --region "${REGION}" --db-instance-identifier "${id}"; then
    STATUS="$(aws rds describe-db-instances --region "${REGION}" --db-instance-identifier "${id}" \
      --query 'DBInstances[0].DBInstanceStatus' --output text)"
    test "${STATUS}" = deleting || { echo "FAIL: ${id} is '${STATUS}' after destroy" >&2; exit 1; }
  fi
done
aws rds wait db-instance-deleted --region "${REGION}" --db-instance-identifier "${SRC}"
assert_gone "DB subnet group still present" aws rds describe-db-subnet-groups --region "${REGION}" --db-subnet-group-name "$(jq -r .subnets <<<"${IDS}")"
assert_gone "security group still present" aws ec2 describe-security-groups --region "${REGION}" --group-ids "$(jq -r .group <<<"${IDS}")"
for key in subnet0 subnet1; do
  assert_gone "subnet still present" aws ec2 describe-subnets --region "${REGION}" --subnet-ids "$(jq -r ".[\"$key\"]" <<<"${IDS}")"
done
assert_secret_deleted "$(jq -r .seed <<<"${IDS}")"
assert_gone "VPC still present" aws ec2 describe-vpcs --region "${REGION}" --vpc-ids "$(jq -r .vpc <<<"${IDS}")"
trap - EXIT INT TERM
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}"
echo "[verify] PASS — Cloud Control updated a read replica and removed a SQL Server volume in place (#8748, #8749)"
