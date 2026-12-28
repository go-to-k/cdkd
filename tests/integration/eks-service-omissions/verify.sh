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
unset CDKD_TEST_UPDATE CDKD_TEST_ACTIVE_CA CDKD_TEST_NEW_NODE_VERSION CDKD_TEST_REFUSED_NODE_VERSION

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
  if [ "${destroy_rc}" -eq 0 ]; then
    assert_empty
    s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all
    s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}"
  else
    return "${destroy_rc}"
  fi
}

deploy() {
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes "$@"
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

# The minor version EKS runs on each node group, and that its release belongs to it.
node_versions() {
  local name out=""
  for name in UpgradedNodes UnpinnedNodes; do
    out+="$(aws eks describe-nodegroup --region "${REGION}" --cluster-name "${STACK}" --nodegroup-name "${name}" --output json |
      jq -er '.nodegroup | select(.status == "ACTIVE") | .version as $v | select(.releaseVersion | startswith($v + ".")) | $v') "
  done
  echo "${out% }"
}

node_ids() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - |
    jq -ce '[.resources | .UpgradedNodes, .UnpinnedNodes | select(.provisionedBy == "cc-api") | .physicalId] | select(length == 2)'
}

STACK_PHASE=before
cleanup
preflight
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM
STACK_PHASE=active
NEW_VERSION="$(aws eks describe-cluster-versions --region "${REGION}" --default-only --output json |
  jq -er '.clusterVersions[0].clusterVersion | select(test("^1\\.[0-9]+$"))')"
CDKD_TEST_NODE_VERSION="1.$((${NEW_VERSION#1.} - 1))"
export CDKD_TEST_NODE_VERSION
deploy
OLD_NODES="$(node_versions)"
test "${OLD_NODES}" = "${CDKD_TEST_NODE_VERSION} ${CDKD_TEST_NODE_VERSION}"
CLUSTER_VERSION="$(aws eks describe-cluster --region "${REGION}" --name "${STACK}" --query cluster.version --output text)"
test "${CLUSTER_VERSION}" = "${NEW_VERSION}"

# The active CA is assigned at creation; reapply it before testing omission.
CA="$(active_ca)"
CDKD_TEST_ACTIVE_CA="${CA}" deploy
BEFORE="$(inspect true)"
LIVE="$(set -eo pipefail; live)"
CDKD_TEST_UPDATE=true deploy
AFTER="$(inspect false)"
UPDATED="$(set -eo pipefail; live)"
test "${BEFORE}" = "${AFTER}"
test "${LIVE}" = "${UPDATED}"

echo "==> A refused change that adds taints and labels, then the old template again (go-to-k/cdkd#9591)"
REFUSED_LOG="$(mktemp)"
if CDKD_TEST_REFUSED_NODE_VERSION="${NEW_VERSION}" CDKD_TEST_UPDATE=true deploy --verbose >"${REFUSED_LOG}" 2>&1; then
  echo "FAIL: premise: EKS accepted a version change beside new taints" >&2
  exit 1
fi
if ! grep -qF 'updates cannot be combined with other updates' "${REFUSED_LOG}"; then
  tail -40 "${REFUSED_LOG}" >&2
  echo "FAIL: premise: the deploy failed for another reason than the combined version change" >&2
  exit 1
fi
CDKD_TEST_UPDATE=true deploy --verbose >>"${REFUSED_LOG}" 2>&1 || { tail -40 "${REFUSED_LOG}" >&2; exit 1; }
# The refused deploy's rollback or the next deploy sends the removals, whichever comes first.
grep -qF 'AWS already holds nothing at' "${REFUSED_LOG}" ||
  { echo "FAIL: no refused removal was left out, so this arm tested nothing" >&2; exit 1; }
rm -f "${REFUSED_LOG}"
TAINTS="$(aws eks describe-nodegroup --region "${REGION}" --cluster-name "${STACK}" --nodegroup-name UpgradedNodes --query 'length(nodegroup.taints || `[]`)' --output text)"
test "${TAINTS}" = 0
SAME_NODES="$(node_versions)"
test "${SAME_NODES}" = "${OLD_NODES}"

echo "==> Upgrade one node group by its declared Version, and drop the other's Version"
IDS="$(node_ids)"
CDKD_TEST_NEW_NODE_VERSION="${NEW_VERSION}" CDKD_TEST_UPDATE=true deploy
NEW_NODES="$(node_versions)"
test "${NEW_NODES}" = "${NEW_VERSION} ${NEW_VERSION}"
# The cluster declares neither PublicAccessCidrs nor SecurityGroupIds (go-to-k/cdkd#9585).
aws eks describe-cluster --region "${REGION}" --name "${STACK}" --output json |
  jq -e '.cluster.resourcesVpcConfig | .endpointPublicAccess == true and .endpointPrivateAccess == true
    and .publicAccessCidrs == ["0.0.0.0/0"]' >/dev/null || { echo "FAIL: the public endpoint is not on" >&2; exit 1; }
KEPT_IDS="$(node_ids)"
test "${KEPT_IDS}" = "${IDS}"

node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
STACK_PHASE=destroyed
assert_empty

preflight
assert_gone "node group still present" aws eks describe-nodegroup --region "${REGION}" --cluster-name "${STACK}" --nodegroup-name ProbeNodes
for name in UpgradedNodes UnpinnedNodes; do
  assert_gone "node group ${name} still present" aws eks describe-nodegroup --region "${REGION}" --cluster-name "${STACK}" --nodegroup-name "${name}"
done
assert_gone "add-on still present" aws eks describe-addon --region "${REGION}" --cluster-name "${STACK}" --addon-name vpc-cni
assert_gone "VPC still present" aws ec2 describe-vpcs --region "${REGION}" --vpc-ids "$(jq -r '.vpc' <<<"${BEFORE}")"
while read -r role; do
  assert_gone "role still present" aws iam get-role --role-name "${role}"
done < <(jq -r '.roles[]' <<<"${BEFORE}")
cleanup
echo "[verify] PASS — EKS write-only omissions preserved the cluster, active CA, node group and add-on, a Version upgrade and removal moved the node groups, a refused taint left nothing behind, and the endpoint access changed"
