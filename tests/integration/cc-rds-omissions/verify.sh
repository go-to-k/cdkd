#!/usr/bin/env bash
# Switch Aurora credentials to RDS management through Cloud Control (#8310).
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
BASE="CdkdCcRdsOmissionsExample"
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

# Only expose identifiers and the presence of each credential field.
inspect() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - |
    jq -ce --argjson managed "$1" '.resources as $r | $r.Cluster |
      select((.properties | has("MasterUserPassword")) == ($managed | not) and
        (.properties.ManageMasterUserPassword // false) == $managed) |
      {id:.physicalId,route:.provisionedBy,seed:$r.Seed.physicalId,vpc:$r.Vpc.physicalId,
       group:$r.Group.physicalId,subnets:$r.Subnets.physicalId,
       subnet0:$r.Subnet0.physicalId,subnet1:$r.Subnet1.physicalId} |
      select(all(.[]; type == "string" and length > 0))'
}

live() {
  aws rds describe-db-clusters --region "${REGION}" --db-cluster-identifier "$1" --output json |
    jq -ce '.DBClusters | select(length == 1) | .[0] |
      select(.Status == "available" and .StorageEncrypted == true and
        (.PendingModifiedValues | length) == 0 and (.DBClusterMembers | length) == 0) |
      {resource:.DbClusterResourceId,secret:.MasterUserSecret} |
      select(.resource | startswith("cluster-"))'
}

assert_no_snapshots() {
  aws rds describe-db-cluster-snapshots --region "${REGION}" --db-cluster-identifier "$1" --output json |
    jq -e '.DBClusterSnapshots == []'
}

assert_secret_deleted() {
  local deleted
  if deleted="$(aws secretsmanager describe-secret --region "${REGION}" --secret-id "$1" --query DeletedDate --output text 2>&1)"; then
    test -n "${deleted}" && test "${deleted}" != None || { echo "FAIL: secret still live" >&2; exit 1; }
  else
    grep -Fq ResourceNotFoundException <<<"${deleted}" || { echo "FAIL: cannot check secret deletion" >&2; exit 1; }
  fi
}

STACK_PHASE=before
cleanup
# Also reject a prefix that has only noncurrent versions or delete markers.
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}"
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM
STACK_PHASE=active
deploy
SEED="$(inspect false)"
if [ "$(jq -r .route <<<"${SEED}")" = sdk ]; then
  deploy --force-stateful-recreation --recreate-via-cc-api Cluster
fi
BEFORE="$(inspect false)"
jq -e '.route == "cc-api"' <<<"${BEFORE}"
CLUSTER="$(jq -r .id <<<"${BEFORE}")"
OLD="$(jq -r .id <<<"${SEED}")"
if [ "${OLD}" != "${CLUSTER}" ]; then
  assert_gone "seed cluster still present" aws rds describe-db-clusters --region "${REGION}" --db-cluster-identifier "${OLD}"
  assert_no_snapshots "${OLD}"
fi
INITIAL="$(live "${CLUSTER}")"
jq -e '.secret == null' <<<"${INITIAL}"

CDKD_TEST_REMOVAL=true deploy --pin-cc-api Cluster
AFTER="$(inspect true)"
test "${BEFORE}" = "${AFTER}"
FINAL="$(live "${CLUSTER}")"
test "$(jq -r .resource <<<"${INITIAL}")" = "$(jq -r .resource <<<"${FINAL}")"
MANAGED="$(jq -er '.secret | select(.SecretStatus == "active") | .SecretArn | select(startswith("arn:"))' <<<"${FINAL}")"
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}"

node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
STACK_PHASE=destroyed
assert_empty
assert_gone "cluster still present" aws rds describe-db-clusters --region "${REGION}" --db-cluster-identifier "${CLUSTER}"
assert_no_snapshots "${CLUSTER}"
assert_secret_deleted "${MANAGED}"
assert_secret_deleted "$(jq -r .seed <<<"${AFTER}")"
assert_gone "DB subnet group still present" aws rds describe-db-subnet-groups --region "${REGION}" --db-subnet-group-name "$(jq -r .subnets <<<"${AFTER}")"
assert_gone "security group still present" aws ec2 describe-security-groups --region "${REGION}" --group-ids "$(jq -r .group <<<"${AFTER}")"
for key in subnet0 subnet1; do
  assert_gone "subnet still present" aws ec2 describe-subnets --region "${REGION}" --subnet-ids "$(jq -r ".[\"$key\"]" <<<"${AFTER}")"
done
assert_gone "VPC still present" aws ec2 describe-vpcs --region "${REGION}" --vpc-ids "$(jq -r .vpc <<<"${AFTER}")"
trap - EXIT INT TERM
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}"
echo "[verify] PASS — switched the same Aurora cluster to managed credentials"
