#!/usr/bin/env bash
# Switch Aurora credentials to RDS management through Cloud Control (#8310).
# Then (#8040 batch 11) remove MasterUserSecret from a cluster and an instance,
# and StorageType from the cluster: each completes, the Cloud Control patch omits
# the key, and AWS keeps the value, as CloudFormation does.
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
unset CDKD_TEST_REMOVAL CDKD_TEST_OMIT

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

# --- #8040 batch 11: omitted removals ---------------------------------------
record() { # usage: record <logicalId> <jq filter>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r --arg id "$1" ".resources[\$id] | $2"
}
omit_cluster() {
  aws rds describe-db-clusters --region "${REGION}" --db-cluster-identifier "$1" --output json |
    jq -ce '.DBClusters[0] | {status:.Status,storage:.StorageType,key:.MasterUserSecret.KmsKeyId,secret:.MasterUserSecret.SecretStatus}'
}
omit_instance() {
  aws rds describe-db-instances --region "${REGION}" --db-instance-identifier "$1" --output json |
    jq -ce '.DBInstances[0] | {status:.DBInstanceStatus,key:.MasterUserSecret.KmsKeyId,secret:.MasterUserSecret.SecretStatus}'
}
echo "==> Phase 3: add OmitCluster and OmitInstance with a managed secret under a stack key"
CDKD_TEST_REMOVAL=true CDKD_TEST_OMIT=set deploy
for id in OmitCluster OmitInstance; do
  if [ "$(record "${id}" .provisionedBy)" != cc-api ]; then
    CDKD_TEST_REMOVAL=true CDKD_TEST_OMIT=set deploy --force-stateful-recreation --recreate-via-cc-api "${id}"
  fi
  test "$(record "${id}" .provisionedBy)" = cc-api || { echo "FAIL: premise: ${id} is not on cc-api" >&2; exit 1; }
done
KEY_ARN="$(record SecretKey .attributes.Arn)"
case "${KEY_ARN}" in arn:*) ;; *) KEY_ARN="$(aws kms describe-key --region "${REGION}" --key-id "$(record SecretKey .physicalId)" --query KeyMetadata.Arn --output text)" ;; esac
OMIT_CLUSTER="$(record OmitCluster .physicalId)"
OMIT_INSTANCE="$(record OmitInstance .physicalId)"
C3="$(omit_cluster "${OMIT_CLUSTER}")"
I3="$(omit_instance "${OMIT_INSTANCE}")"
jq -e --arg key "${KEY_ARN}" '.storage == "aurora-iopt1" and .key == $key and .secret == "active"' <<<"${C3}" ||
  { echo "FAIL: phase 3 premise: OmitCluster is ${C3}" >&2; exit 1; }
jq -e --arg key "${KEY_ARN}" '.key == $key and .secret == "active"' <<<"${I3}" ||
  { echo "FAIL: phase 3 premise: OmitInstance is ${I3}" >&2; exit 1; }

echo "==> Phase 4: remove MasterUserSecret (both) and StorageType (cluster): completes, AWS keeps them"
OMIT_LOG="$(mktemp)"
if ! CDKD_TEST_REMOVAL=true CDKD_TEST_OMIT=removed deploy --pin-cc-api OmitCluster --pin-cc-api OmitInstance --verbose >"${OMIT_LOG}" 2>&1; then
  cat "${OMIT_LOG}" >&2
  echo "FAIL: phase 4: the removals did not complete (#8718, #8040 batch 11)" >&2
  exit 1
fi
if grep -E 'patch operations for Omit(Cluster|Instance):' "${OMIT_LOG}" | grep -qE '/(MasterUserSecret|StorageType)'; then
  grep -E 'patch operations for Omit(Cluster|Instance):' "${OMIT_LOG}" >&2
  echo "FAIL: phase 4: a Cloud Control patch names MasterUserSecret or StorageType; it must omit them" >&2
  exit 1
fi
for id in OmitCluster OmitInstance; do
  test "$(record "${id}" .provisionedBy)" = cc-api || { echo "FAIL: phase 4: ${id} left cc-api" >&2; exit 1; }
done
test "$(record OmitCluster .physicalId)" = "${OMIT_CLUSTER}" && test "$(record OmitInstance .physicalId)" = "${OMIT_INSTANCE}" ||
  { echo "FAIL: phase 4 replaced a resource" >&2; exit 1; }
jq -e --arg key "${KEY_ARN}" '.storage == "aurora-iopt1" and .key == $key and .secret == "active"' <<<"$(omit_cluster "${OMIT_CLUSTER}")" ||
  { echo "FAIL: phase 4: OmitCluster lost its storage type or secret key (AWS keeps both under CloudFormation)" >&2; exit 1; }
jq -e --arg key "${KEY_ARN}" '.key == $key and .secret == "active"' <<<"$(omit_instance "${OMIT_INSTANCE}")" ||
  { echo "FAIL: phase 4: OmitInstance lost its secret key (AWS keeps it under CloudFormation)" >&2; exit 1; }
echo "    OK: AWS keeps aurora-iopt1 and both secrets under the stack key"

node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
STACK_PHASE=destroyed
assert_empty
assert_gone "cluster still present" aws rds describe-db-clusters --region "${REGION}" --db-cluster-identifier "${CLUSTER}"
assert_gone "omit cluster still present" aws rds describe-db-clusters --region "${REGION}" --db-cluster-identifier "${OMIT_CLUSTER}"
assert_no_snapshots "${OMIT_CLUSTER}"
assert_gone "omit instance still present" aws rds describe-db-instances --region "${REGION}" --db-instance-identifier "${OMIT_INSTANCE}"
aws rds describe-db-snapshots --region "${REGION}" --db-instance-identifier "${OMIT_INSTANCE}" --output json | jq -e '.DBSnapshots == []'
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
echo "[verify] PASS — switched the same Aurora cluster to managed credentials; omitted removals kept their values"
