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
# shellcheck source=../s3-versions.sh
source ../s3-versions.sh
BASE="CdkdDestroyBusyEksClusterExample"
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

assert_empty() {
  assert_gone "state still present" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
  assert_gone "lock still present" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${LOCK_KEY}"
  assert_gone "rollback journal still present" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_PREFIX}rollback-journal.json"
}

# Never tear down another run, or purge the evidence of a failed recovery.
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
  # EKS creates the log group itself and leaves it behind.
  aws logs delete-log-group --region "${REGION}" --log-group-name "/aws/eks/${STACK}/cluster" 2>/dev/null || true
  if [ "${destroy_rc}" -eq 0 ]; then
    assert_empty
    s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all
    s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}"
  else
    return "${destroy_rc}"
  fi
}

# A cluster update on top of a fresh cluster takes about two minutes.
UPDATE_AGE_SECONDS=65

preflight() {
  aws sts get-caller-identity >/dev/null || { echo "FAIL: no usable AWS credentials" >&2; exit 1; }
}
update_status() {
  aws eks describe-update --region "${REGION}" --name "${STACK}" --update-id "${UPDATE_ID}" --query update.status --output text
}

STACK_PHASE=before
LOG="$(mktemp)"
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

preflight
[ -d node_modules ] || npm install --no-audit --no-fund
STACK_PHASE=active
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
STATE="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
VPC="$(jq -er '[.resources[] | select(.resourceType == "AWS::EC2::VPC")][0].physicalId' <<<"${STATE}")"
ROLE="$(jq -er '[.resources[] | select(.resourceType == "AWS::IAM::Role")][0].physicalId' <<<"${STATE}")"

echo "==> Destroy while AWS is still updating the cluster (go-to-k/cdkd#10014)"
UPDATE_ID="$(aws eks update-cluster-config --region "${REGION}" --name "${STACK}" \
  --logging '{"clusterLogging":[{"types":["api"],"enabled":true}]}' --query update.id --output text)"
sleep "${UPDATE_AGE_SECONDS}"
[ "$(update_status)" = InProgress ] || { echo "FAIL: premise: the cluster update ended before the destroy" >&2; exit 1; }
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force 2>&1 | tee "${LOG}"
STACK_PHASE=destroyed
grep -q "AWS is still changing it and refused the delete" "${LOG}" ||
  { echo "FAIL: premise: AWS refused no delete, so this arm tested nothing" >&2; exit 1; }
rm -f "${LOG}"
assert_empty

assert_gone "cluster still present" aws eks describe-cluster --region "${REGION}" --name "${STACK}"
assert_gone "VPC still present" aws ec2 describe-vpcs --region "${REGION}" --vpc-ids "${VPC}"
assert_gone "role still present" aws iam get-role --role-name "${ROLE}"
cleanup
assert_gone "log group still present" aws logs list-tags-for-resource --region "${REGION}" \
  --resource-arn "arn:aws:logs:${REGION}:$(aws sts get-caller-identity --query Account --output text):log-group:/aws/eks/${STACK}/cluster"
echo "[verify] PASS — the cluster's delete was refused while AWS updated it, was sent again, and the stack is gone"
