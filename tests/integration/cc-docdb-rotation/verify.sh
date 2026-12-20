#!/usr/bin/env bash
# A Cloud Control DocDB cluster keeping RotateMasterUserPassword: true (#8759).
#
# Phases (one run-scoped stack, cluster only, no instances):
#   1. create the cluster (RDS-managed master secret, RotateMasterUserPassword
#      true) and move it to the Cloud Control route (--recreate-via-cc-api).
#   2. CDKD_TEST_UPDATE=true: a tags-only update. Before #8759 every Cloud
#      Control update of this cluster failed InvalidRequest ("A
#      ManageMasterUserPassword value is required when MasterUserSecretKmsKeyId
#      is specified."). The deploy succeeds, the tag lands on the same cluster,
#      and the managed secret rotates (a new version), as CloudFormation's does.
#   3. destroy: the cluster, its secret, the network and the state are gone.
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
BASE="CdkdCcDocdbRotationExample"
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
unset CDKD_TEST_UPDATE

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

# Identifiers and the route only.
inspect() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - |
    jq -ce '.resources as $r |
      {id:$r.Cluster.physicalId,route:$r.Cluster.provisionedBy,vpc:$r.Vpc.physicalId,
       group:$r.Group.physicalId,subnets:$r.Subnets.physicalId,
       subnet0:$r.Subnet0.physicalId,subnet1:$r.Subnet1.physicalId} |
      select(.id != null and .route != null)'
}

cluster() { # usage: cluster <identifier> -> the available cluster's fields
  aws docdb describe-db-clusters --region "${REGION}" --db-cluster-identifier "$1" --output json |
    jq -ce '.DBClusters | select(length == 1) | .[0] | select(.Status == "available") |
      {arn:.DBClusterArn,resource:.DbClusterResourceId,secret:.MasterUserSecret.SecretArn} |
      select(.secret | startswith("arn:"))'
}

secret_versions() { # usage: secret_versions <secret arn> -> sorted version ids
  aws secretsmanager describe-secret --region "${REGION}" --secret-id "$1" --output json |
    jq -ce '.VersionIdsToStages | keys | sort'
}

phase_tag() { # usage: phase_tag <cluster arn>
  aws docdb list-tags-for-resource --region "${REGION}" --resource-name "$1" --output json |
    jq -r '[.TagList[] | select(.Key == "CdkdPhase") | .Value] | first // ""'
}

assert_secret_deleted() {
  local deleted
  if deleted="$(aws secretsmanager describe-secret --region "${REGION}" --secret-id "$1" --query DeletedDate --output text 2>&1)"; then
    test -n "${deleted}" && test "${deleted}" != None || { echo "FAIL: secret $1 still live" >&2; exit 1; }
  else
    grep -Fq ResourceNotFoundException <<<"${deleted}" || { echo "FAIL: cannot check secret deletion" >&2; exit 1; }
  fi
}

STACK_PHASE=before
cleanup
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}"
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM
STACK_PHASE=active

# --- Phase 1: create, then move the cluster to Cloud Control -----------------
echo "==> Phase 1: create the cluster on the Cloud Control route"
deploy
if [ "$(inspect | jq -r .route)" = sdk ]; then
  deploy --force-stateful-recreation --recreate-via-cc-api Cluster
fi
IDS="$(inspect)"
jq -e '.route == "cc-api"' <<<"${IDS}"
CLUSTER="$(jq -r .id <<<"${IDS}")"
until cluster "${CLUSTER}" >/dev/null; do sleep 15; done
BEFORE="$(cluster "${CLUSTER}")"
SECRET="$(jq -r .secret <<<"${BEFORE}")"
VERSIONS="$(secret_versions "${SECRET}")"
test "$(phase_tag "$(jq -r .arn <<<"${BEFORE}")")" = initial

# --- Phase 2: a tags-only update ---------------------------------------------
echo "==> Phase 2: change only a tag (#8759)"
CDKD_TEST_UPDATE=true deploy --pin-cc-api Cluster
test "$(inspect)" = "${IDS}"
until AFTER="$(cluster "${CLUSTER}")"; do sleep 15; done
test "$(jq -r .resource <<<"${BEFORE}")" = "$(jq -r .resource <<<"${AFTER}")"
test "$(phase_tag "$(jq -r .arn <<<"${AFTER}")")" = updated
ROTATED=0
for _ in $(seq 1 20); do
  if [ "$(secret_versions "${SECRET}")" != "${VERSIONS}" ]; then ROTATED=1; break; fi
  sleep 15
done
if [ "${ROTATED}" != 1 ]; then
  echo "FAIL: the update kept RotateMasterUserPassword true but the managed secret did not rotate (#8759)" >&2
  exit 1
fi
echo "    OK: the tag landed on the same cluster and the managed secret rotated"

# --- Phase 3: destroy --------------------------------------------------------
echo "==> Phase 3: destroy"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
STACK_PHASE=destroyed
assert_empty
assert_gone "cluster still present" aws docdb describe-db-clusters --region "${REGION}" --db-cluster-identifier "${CLUSTER}"
assert_secret_deleted "${SECRET}"
assert_gone "DB subnet group still present" aws docdb describe-db-subnet-groups --region "${REGION}" --db-subnet-group-name "$(jq -r .subnets <<<"${IDS}")"
assert_gone "security group still present" aws ec2 describe-security-groups --region "${REGION}" --group-ids "$(jq -r .group <<<"${IDS}")"
for key in subnet0 subnet1; do
  assert_gone "subnet still present" aws ec2 describe-subnets --region "${REGION}" --subnet-ids "$(jq -r ".[\"$key\"]" <<<"${IDS}")"
done
assert_gone "VPC still present" aws ec2 describe-vpcs --region "${REGION}" --vpc-ids "$(jq -r .vpc <<<"${IDS}")"
trap - EXIT INT TERM
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}"
echo "[verify] PASS — a Cloud Control DocDB cluster keeping RotateMasterUserPassword true updated and rotated (#8759)"
