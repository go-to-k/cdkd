#!/usr/bin/env bash
# A Cloud WAN VPC attachment's NAT gateway is turned off by removing NatGatewaySupport and the
# write-only NatGatewayRules together (#9041), also after an update that failed half way.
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
STACK="CdkdNatGatewayRemovalExample"
REGION="${AWS_REGION:-us-west-2}"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
TYPE="AWS::NetworkManager::VpcAttachment"
fail() { echo "FAIL: $*" >&2; exit 1; }
[ -n "${STATE_BUCKET:-}" ] || fail "STATE_BUCKET required"
[ -f "${LOCAL_DIST}" ] || fail "build dist first"
CDKD_TEST_RUN_ID="$(node -p "require('node:crypto').randomBytes(6).toString('hex')")"
export CDKD_TEST_RUN_ID
NAME="b15l41-${CDKD_TEST_RUN_ID}"
STATE_PREFIX="cdkd-9041-${CDKD_TEST_RUN_ID}"
STATE_KEY="${STATE_PREFIX}/${STACK}/${REGION}/state.json"
LOCK_KEY="${STATE_PREFIX}/${STACK}/${REGION}/lock.json"
JOURNAL_KEY="${STATE_PREFIX}/${STACK}/${REGION}/rollback-journal.json"
echo "==> Run ${NAME}"

resource_state() { # usage: resource_state <logical id>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" | jq -ce --arg id "$1" '.resources[$id]'
}
assert_no_state() {
  local key
  for key in "${STATE_KEY}" "${LOCK_KEY}" "${JOURNAL_KEY}"; do
    assert_gone "${key} exists" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${key}" --region "${REGION}"
  done
}

STARTED=false
# Deletes what a failed destroy left, found by this run's Name tag only.
sweep() {
  local core global attachment vpc subnet i
  for core in $(aws networkmanager list-core-networks --region "${REGION}" --output json |
    jq -r --arg name "${NAME}" '.CoreNetworks[] | select(any(.Tags[]?; .Key == "Name" and .Value == $name)) | .CoreNetworkId'); do
    for attachment in $(aws networkmanager list-attachments --core-network-id "${core}" --region "${REGION}" \
      --query 'Attachments[].AttachmentId' --output text); do
      aws networkmanager delete-attachment --attachment-id "${attachment}" --region "${REGION}" >/dev/null
    done
    for i in $(seq 1 80); do
      aws networkmanager delete-core-network --core-network-id "${core}" --region "${REGION}" >/dev/null 2>&1 && break
      sleep 15
    done
  done
  for global in $(aws networkmanager describe-global-networks --region "${REGION}" --output json |
    jq -r --arg name "${NAME}" '.GlobalNetworks[] | select(any(.Tags[]?; .Key == "Name" and .Value == $name)) | .GlobalNetworkId'); do
    for i in $(seq 1 80); do
      aws networkmanager delete-global-network --global-network-id "${global}" --region "${REGION}" >/dev/null 2>&1 && break
      sleep 15
    done
  done
  for vpc in $(aws ec2 describe-vpcs --filters "Name=tag:Name,Values=${NAME}" --region "${REGION}" \
    --query 'Vpcs[].VpcId' --output text); do
    for subnet in $(aws ec2 describe-subnets --filters "Name=vpc-id,Values=${vpc}" --region "${REGION}" \
      --query 'Subnets[].SubnetId' --output text); do
      aws ec2 delete-subnet --subnet-id "${subnet}" --region "${REGION}"
    done
    aws ec2 delete-vpc --vpc-id "${vpc}" --region "${REGION}"
  done
}
cleanup() { (
  set +eu
  if [ "${STARTED}" = true ]; then
    case "${NAME}" in
      b15l41-?*) ;;
      *) echo "WARN: teardown sweep refused for '${NAME}'" >&2; return 1 ;;
    esac
    if aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" --region "${REGION}" >/dev/null 2>&1; then
      node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
        --state-prefix "${STATE_PREFIX}" --region "${REGION}" --yes || echo "WARN: state destroy failed" >&2
    fi
    sweep
  fi
) }
# EXIT owns teardown, even on interruption; the signal handler only reports it.
interrupted() { echo "Interrupted, cleaning up ${NAME}" >&2; }
trap cleanup EXIT
trap '(exit 130); interrupted; exit 130' INT
trap '(exit 143); interrupted; exit 143' TERM
assert_no_state
STARTED=true

deploy() { # usage: deploy <phase> [flags...]
  local phase="$1"
  shift
  CDKD_TEST_UPDATE="${phase}" node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --state-prefix "${STATE_PREFIX}" --region "${REGION}" --yes "$@"
}
nat_support() {
  local out
  out="$(aws networkmanager get-vpc-attachment --attachment-id "${ATTACHMENT}" --region "${REGION}" --output json)" || return 1
  jq -er '.VpcAttachment.Attachment | "\(.State) \(.NatGatewaySupport)"' <<<"${out}"
}
assert_nat() { # usage: assert_nat <ENABLED|DISABLED> <what>
  local live record
  live="$(nat_support)" || fail "cannot read the attachment"
  [ "${live}" = "AVAILABLE $1" ] || fail "$2: expected AVAILABLE $1, got ${live}"
  record="$(resource_state Attachment)" || fail "no attachment in state"
  jq -e --arg id "${PHYSICAL_ID}" '.physicalId == $id and .provisionedBy == "cc-api"' <<<"${record}" >/dev/null ||
    fail "$2: the attachment was replaced or left Cloud Control"
}
# An update cdkd gave up on goes on in AWS: wait until it has landed.
wait_nat() { # usage: wait_nat <ENABLED|DISABLED>
  local live="" running="" i
  for i in $(seq 1 60); do
    live="$(nat_support)" || fail "cannot read the attachment"
    # The attachment can be AVAILABLE before Cloud Control ends the request that changed it.
    if [ "${live}" = "AVAILABLE $1" ]; then
      running="$(aws cloudcontrol list-resource-requests --region "${REGION}" --output json \
        --resource-request-status-filter 'Operations=UPDATE,OperationStatuses=PENDING,IN_PROGRESS' |
        jq --arg id "${ATTACHMENT}" '[.ResourceRequestStatusSummaries[] | select(.Identifier == $id)] | length')" ||
        fail "cannot list the Cloud Control requests"
      [ "${running}" = 0 ] && return 0
    fi
    sleep 10
  done
  fail "the attachment did not settle at AVAILABLE $1: ${live}, ${running:-?} requests running"
}
# The update takes about two minutes, so 20 s always ends cdkd's wait after the send.
interrupted_deploy() { # usage: interrupted_deploy <phase>
  local out
  if out="$(deploy "$1" --no-rollback --resource-timeout "${TYPE}=20s" 2>&1)"; then
    fail "the ${1} update finished within 20 s: ${out}"
  fi
  resource_state Attachment | jq -e '.unsettledProperties | sort == ["NatGatewayRules", "NatGatewaySupport"]' >/dev/null ||
    fail "the interrupted ${1} update did not mark both properties: ${out}"
}
assert_undeclared() {
  resource_state Attachment | jq -e '
    (.properties | (has("NatGatewaySupport") or has("NatGatewayRules")) | not)
    and ((.unsettledProperties // []) | length == 0)
  ' >/dev/null || fail "$1: the state still names the NAT gateway settings"
}

echo "==> Attach a VPC with a NAT gateway"
deploy on
PHYSICAL_ID="$(resource_state Attachment | jq -er '.physicalId')"
ATTACHMENT="${PHYSICAL_ID##*|}"
CORE_NETWORK="$(resource_state CoreNetwork | jq -er '.physicalId')"
GLOBAL_NETWORK="$(resource_state GlobalNetwork | jq -er '.physicalId')"
VPC="$(resource_state Vpc | jq -er '.physicalId')"
assert_nat ENABLED "create"

echo "==> Removing the rules alone is refused at plan"
if out="$(deploy rules-removed 2>&1)"; then fail "the rules-only removal deployed: ${out}"; fi
grep -qF 'NatGatewayRules is removed from the template' <<<"${out}" || fail "expected the NatGatewayRules refusal: ${out}"
grep -qF 'No resource was changed' <<<"${out}" || fail "the refusal came after a change: ${out}"
assert_nat ENABLED "refused removal"

echo "==> Removing both turns the NAT gateway off in place"
deploy off
assert_nat DISABLED "removal of both"
assert_undeclared "removal of both"

echo "==> Turn it on again, then interrupt the removal"
deploy on
assert_nat ENABLED "re-enable"
interrupted_deploy off
wait_nat DISABLED
# The state is now that of a removal that never landed: both settings recorded and unsettled, the
# NAT gateway on.
TOKEN="$(aws cloudcontrol update-resource --type-name "${TYPE}" --identifier "${PHYSICAL_ID}" --region "${REGION}" \
  --patch-document '[{"op":"add","path":"/NatGatewaySupport","value":"ENABLE"},{"op":"add","path":"/NatGatewayRules","value":[{"RuleNumber":100,"MatchSourceCidr":"10.200.7.0/24","NatCidr":"100.67.7.0/24"}]}]' \
  --query 'ProgressEvent.RequestToken' --output text)"
aws cloudcontrol wait resource-request-success --request-token "${TOKEN}" --region "${REGION}"
wait_nat ENABLED

echo "==> The retried removal turns it off"
deploy off
assert_nat DISABLED "retried removal"
assert_undeclared "retried removal"

echo "==> Interrupt an update that adds both, then roll it back"
interrupted_deploy on
wait_nat ENABLED
node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --state-prefix "${STATE_PREFIX}" --region "${REGION}" --force --revert-failed
assert_nat DISABLED "rollback of the interrupted addition"
assert_undeclared "rollback of the interrupted addition"

echo "==> Destroy and verify cleanup"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --state-prefix "${STATE_PREFIX}" --region "${REGION}" --force
assert_gone "attachment still exists" aws networkmanager get-vpc-attachment --attachment-id "${ATTACHMENT}" --region "${REGION}"
assert_gone "core network still exists" aws networkmanager get-core-network --core-network-id "${CORE_NETWORK}" --region "${REGION}"
assert_gone "global network still exists" aws networkmanager get-sites --global-network-id "${GLOBAL_NETWORK}" --region "${REGION}"
assert_gone "VPC still exists" aws ec2 describe-vpcs --vpc-ids "${VPC}" --region "${REGION}"
assert_no_state
trap - EXIT INT TERM
echo "[verify] PASS — NAT gateway off after a removal, a retried removal and a rolled back addition"
