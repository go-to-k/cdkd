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

STACK="CdkdEc2SgMaxRulesExample"
REGION="${AWS_REGION:-us-east-1}"
FIXTURE_TAG="ec2-sg-max-rules"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
unset CDKD_TEST_PHASE

# Before the traps: cleanup without a bucket would sweep a peer run's group.
[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }

fixture_vpcs() { # usage: fixture_vpcs -- ids, one per line, or a hard failure
  aws ec2 describe-vpcs --region "${REGION}" \
    --filters "Name=tag:cdkd-integ,Values=${FIXTURE_TAG}" \
    --query 'Vpcs[].VpcId' --output text | tr '\t' '\n' | awk 'NF'
}

cleanup() {
  echo "==> Cleanup"
  set +eu
  if [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  for vpc in $(fixture_vpcs); do
    case "${vpc}" in
      vpc-?*)
        for gid in $(aws ec2 describe-security-groups --region "${REGION}" \
          --filters "Name=vpc-id,Values=${vpc}" \
          --query "SecurityGroups[?GroupName!='default'].GroupId" --output text 2>/dev/null); do
          case "${gid}" in sg-?*) aws ec2 delete-security-group --group-id "${gid}" --region "${REGION}" >/dev/null 2>&1 || true ;; esac
        done
        aws ec2 delete-vpc --vpc-id "${vpc}" --region "${REGION}" >/dev/null 2>&1 || true ;;
    esac
  done
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup

state_field() { # usage: state_field <jq path>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r "$1"
}
# Read through Cloud Control: an AWS CLI older than the property leaves MaxRules out.
max_rules() { # usage: max_rules -- the live value, or "unset"
  local props
  props="$(aws cloudcontrol get-resource --type-name AWS::EC2::SecurityGroup --identifier "${SG}" \
    --region "${REGION}" --query ResourceDescription.Properties --output text)" || return 1
  jq -r '.MaxRules // "unset"' <<<"${props}"
}
set_max_rules_outside() { # usage: set_max_rules_outside <value>
  local token status
  token="$(aws cloudcontrol update-resource --type-name AWS::EC2::SecurityGroup --identifier "${SG}" \
    --region "${REGION}" --patch-document "[{\"op\":\"add\",\"path\":\"/MaxRules\",\"value\":$1}]" \
    --query ProgressEvent.RequestToken --output text)" || return 1
  for _ in $(seq 1 60); do
    status="$(aws cloudcontrol get-resource-request-status --request-token "${token}" --region "${REGION}" \
      --query ProgressEvent.OperationStatus --output text)" || return 1
    [ "${status}" = "SUCCESS" ] && return 0
    [ "${status}" = "FAILED" ] && break
    sleep 2
  done
  echo "FAIL: MaxRules could not be set to $1 outside cdkd (${status})" >&2
  return 1
}
ingress_count() {
  aws ec2 describe-security-group-rules --region "${REGION}" --filters "Name=group-id,Values=${SG}" \
    --query 'length(SecurityGroupRules[?IsEgress==`false`])' --output text
}
expect_group() { # usage: expect_group <phase> <MaxRules|unset> <ingress rules>
  local max count
  max="$(max_rules)" || { echo "FAIL: $1: cannot read ${SG}" >&2; return 1; }
  count="$(ingress_count)" || { echo "FAIL: $1: cannot read the rules of ${SG}" >&2; return 1; }
  [ "${max}" = "$2" ] || { echo "FAIL: $1: MaxRules is ${max}, expected $2" >&2; return 1; }
  [ "${count}" = "$3" ] || { echo "FAIL: $1: ${count} ingress rules, expected $3" >&2; return 1; }
}
deploy() { # usage: deploy <stack phase>
  CDKD_TEST_PHASE="$1" node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
}
expect_same_group() { # usage: expect_same_group <phase>
  local id route
  id="$(state_field '.resources.Group.physicalId // ""')" || return 1
  route="$(state_field '.resources.Group.provisionedBy // "sdk"')" || return 1
  [ "${id}" = "${SG}" ] || { echo "FAIL: $1: the group was replaced" >&2; return 1; }
  [ "${route}" = "sdk" ] || { echo "FAIL: $1: the group is recorded on '${route}', expected sdk" >&2; return 1; }
}
expect_drift() { # usage: expect_drift <phase> <want exit code> [extra drift flags...]
  local phase="$1" want="$2" rc out
  shift 2
  set +e
  out="$(CDKD_TEST_PHASE="${DEPLOYED}" node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" "$@" 2>&1)"
  rc=$?
  set -e
  [ "${rc}" = "${want}" ] || {
    printf '%s\n' "${out}" >&2
    echo "FAIL: ${phase}: cdkd drift $* exited ${rc}, expected ${want}" >&2
    return 1
  }
  if [ "${want}" = "1" ]; then
    # The stack name holds "MaxRules" too.
    grep -qE '(^|[^A-Za-z])MaxRules([^A-Za-z]|$)' <<<"${out}" || {
      printf '%s\n' "${out}" >&2
      echo "FAIL: ${phase}: the drift report does not name MaxRules" >&2
      return 1
    }
  fi
}

echo "==> Phase 1: create with MaxRules 80 and 65 rules, above the default quota of 60"
DEPLOYED=many
deploy many
SG="$(state_field '.resources.Group.physicalId // ""')"
case "${SG}" in sg-?*) ;; *) echo "FAIL: phase 1: Group recorded '${SG}', not a group id" >&2; exit 1 ;; esac
expect_same_group "phase 1"
expect_group "phase 1" 80 65
expect_drift "phase 1" 0

echo "==> Phase 2: MaxRules 5 with 3 rules, a limit the old rules exceed"
DEPLOYED=few
deploy few
expect_same_group "phase 2"
expect_group "phase 2" 5 3
expect_drift "phase 2" 0

echo "==> Phase 3: a MaxRules changed outside cdkd is drift, and the revert puts it back"
set_max_rules_outside 9
expect_drift "phase 3" 1
expect_drift "phase 3 (--revert)" 0 --revert -y
expect_group "phase 3" 5 3

echo "==> Phase 4: MaxRules 80 with 65 rules, a limit the new rules need first"
DEPLOYED=many
deploy many
expect_same_group "phase 4"
expect_group "phase 4" 80 65

echo "==> Phase 5: MaxRules removed from the template resets the group to the quota"
DEPLOYED=unset
deploy unset
expect_same_group "phase 5"
expect_group "phase 5" unset 3
expect_drift "phase 5" 0

echo "==> Phase 6: a MaxRules set outside cdkd on a group without one is drift, and the revert resets it"
set_max_rules_outside 9
expect_drift "phase 6" 1
expect_drift "phase 6 (--revert)" 0 --revert -y
expect_group "phase 6" unset 3

echo "==> Phase 7: MaxRules removed for a prefix list, which counts as its size and exceeds the old limit"
CDKD_TEST_PREFIX_LIST="$(aws ec2 describe-managed-prefix-lists --region "${REGION}" \
  --filters Name=prefix-list-name,Values=com.amazonaws.global.cloudfront.origin-facing \
  --query 'PrefixLists[0].PrefixListId' --output text)"
case "${CDKD_TEST_PREFIX_LIST}" in pl-?*) ;; *) echo "FAIL: phase 7: no CloudFront prefix list" >&2; exit 1 ;; esac
export CDKD_TEST_PREFIX_LIST
deploy few
expect_group "phase 7 (few)" 5 3
deploy prefix
expect_same_group "phase 7"
expect_group "phase 7" unset 1
deploy few
expect_group "phase 7 (back)" 5 3

echo "==> Phase 8: destroy"
VPC_ID="$(state_field '.resources.Vpc.physicalId // ""')"
case "${VPC_ID}" in vpc-?*) ;; *) echo "FAIL: phase 8: the VPC recorded '${VPC_ID}'" >&2; exit 1 ;; esac
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "group ${SG} still exists after destroy" \
  aws ec2 describe-security-groups --group-ids "${SG}" --region "${REGION}"
assert_gone "VPC ${VPC_ID} still exists after destroy" \
  aws ec2 describe-vpcs --vpc-ids "${VPC_ID}" --region "${REGION}"
assert_gone "state file of ${STACK} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

echo ""
echo "[verify] PASS — security group MaxRules is created, changed around its rules, reverted and reset"
