#!/usr/bin/env bash
# EKS write-only property omissions on Cloud Control (#8310).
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
BASE="CdkdEksServiceOmissionsExample"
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
unset CDKD_TEST_UPDATE CDKD_TEST_ACTIVE_CA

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
    s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all
    s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}"
  else
    return "${destroy_rc}"
  fi
}

deploy() {
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
}

preflight() {
  assert_gone "cluster already present" aws eks describe-cluster --name "${STACK}" --region "${REGION}"
}

inspect() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - |
    jq -ce --argjson seed "$1" --arg ca "${CA}" '.resources | select(
        all((.Cluster, .Nodes, .Addon); .provisionedBy == "cc-api") and
        (.Cluster.properties | has("Force")) == $seed and
        (.Cluster.properties | has("RollbackConfig")) == $seed and
        (.Cluster.properties | has("ActiveCertificateAuthorityId")) == $seed and
        (if $seed then .Cluster.properties.ActiveCertificateAuthorityId == $ca else true end) and
        (.Nodes.properties | has("ForceUpdateEnabled")) == $seed and
        (.Addon.properties | has("ResolveConflicts")) == $seed) |
      {cluster:.Cluster.physicalId, nodes:.Nodes.physicalId, addon:.Addon.physicalId,
       vpc:.Network.physicalId, roles:[.[] | select(.resourceType == "AWS::IAM::Role") | .physicalId] | sort} |
      select((.roles | length) == 2 and all((.cluster,.nodes,.addon,.vpc,.roles[]); type == "string" and length > 0))'
}

active_ca() {
  aws eks list-certificate-authorities --region "${REGION}" --cluster-name "${STACK}" --output json |
    jq -er '[.certificateAuthorities[] | select(.signingStatus == "IN_USE")] |
      select(length == 1) | .[0].id | select(type == "string" and length > 0)'
}

live() {
  aws eks describe-cluster --region "${REGION}" --name "${STACK}" --output json |
    jq -ce '.cluster | select(.status == "ACTIVE" and .resourcesVpcConfig.endpointPublicAccess == false
        and .accessConfig.authenticationMode == "API") | .createdAt // empty'
  active_ca
  aws eks describe-nodegroup --region "${REGION}" --cluster-name "${STACK}" --nodegroup-name ProbeNodes --output json |
    jq -ce '.nodegroup | select(.status == "ACTIVE" and .scalingConfig.desiredSize == 0) | .createdAt // empty'
  aws eks describe-addon --region "${REGION}" --cluster-name "${STACK}" --addon-name vpc-cni --output json |
    jq -ce '.addon | select(.status == "ACTIVE" and .createdAt and .addonArn) | [.createdAt,.addonArn]'
}

STACK_PHASE=before
cleanup
preflight
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM
STACK_PHASE=active
deploy

# The active CA is assigned at creation. Reapply that same CA before testing omission.
CA="$(active_ca)"
CDKD_TEST_ACTIVE_CA="${CA}" deploy
BEFORE="$(inspect true)"
LIVE="$(set -eo pipefail; live)"
CDKD_TEST_UPDATE=true deploy
AFTER="$(inspect false)"
UPDATED="$(set -eo pipefail; live)"
test "${BEFORE}" = "${AFTER}"
test "${LIVE}" = "${UPDATED}"

node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
STACK_PHASE=destroyed
assert_empty

preflight
assert_gone "node group still present" aws eks describe-nodegroup --region "${REGION}" --cluster-name "${STACK}" --nodegroup-name ProbeNodes
assert_gone "add-on still present" aws eks describe-addon --region "${REGION}" --cluster-name "${STACK}" --addon-name vpc-cni
assert_gone "VPC still present" aws ec2 describe-vpcs --region "${REGION}" --vpc-ids "$(jq -r '.vpc' <<<"${BEFORE}")"
while read -r role; do
  assert_gone "role still present" aws iam get-role --role-name "${role}"
done < <(jq -r '.roles[]' <<<"${BEFORE}")
cleanup
echo "[verify] PASS — EKS write-only omissions preserved the cluster, active CA, node group and add-on"
