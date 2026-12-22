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

STACK="CdkdEc2SgSeparateEgressExample"
REGION="${AWS_REGION:-us-east-1}"
FIXTURE_TAG="ec2-sg-separate-egress"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
unset CDKD_TEST_UPDATE CDKD_TEST_FAIL

fixture_vpcs() { # usage: fixture_vpcs -- ids, one per line, or a hard failure
  aws ec2 describe-vpcs --region "${REGION}" \
    --filters "Name=tag:cdkd-integ,Values=${FIXTURE_TAG}" \
    --query 'Vpcs[].VpcId' --output text | tr '\t' '\n' | awk 'NF'
}

cleanup() {
  echo "==> Cleanup"
  set +eu
  [ -n "${DRIFT_JSON:-}" ] && rm -f "${DRIFT_JSON}"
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

[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup

state_field() { # usage: state_field <jq path>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r "$1"
}
deploy() { # usage: deploy <phase>
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes || {
    echo "FAIL: $1: deploy failed" >&2
    return 1
  }
}
group_of() { # usage: group_of <phase> <logical id prefix>
  local lid id
  lid="$(state_field "[.resources | to_entries[] | select(.value.resourceType == \"AWS::EC2::SecurityGroup\" and (.key | startswith(\"$2\"))) | .key] | if length == 1 then .[0] else \"\" end")"
  [ -n "${lid}" ] || { echo "FAIL: $1 premise: state does not hold exactly one security group named $2*" >&2; return 1; }
  [ "$(state_field ".resources[\"${lid}\"].provisionedBy // \"sdk\"")" != "cc-api" ] || {
    echo "FAIL: $1 premise: ${lid} was created on Cloud Control, not by the SDK provider under test" >&2; return 1; }
  id="$(state_field ".resources[\"${lid}\"].physicalId // \"\"")"
  case "${id}" in sg-?*) printf '%s' "${id}" ;; *) echo "FAIL: $1: ${lid} recorded '${id}', not a group id" >&2; return 1 ;; esac
}
egress_of() { # usage: egress_of <group id>
  aws ec2 describe-security-group-rules --region "${REGION}" --filters "Name=group-id,Values=$1" --output json |
    jq -r '.SecurityGroupRules[] | select(.IsEgress) |
      "\(.IpProtocol)|\(.FromPort)|\(.ToPort)|\(.CidrIpv4 // .CidrIpv6 // .ReferencedGroupInfo.GroupId // .PrefixListId)|\(.Description // "")"' |
    sort
}
expect_egress() { # usage: expect_egress <phase> <name> <group id> <want>
  local got want
  want="$(printf '%s\n' "$4" | sort)"
  got="$(egress_of "$3")"
  [ "${got}" = "${want}" ] || {
    echo "FAIL: $1: $2 (${3}) egress is not exactly what the template leaves (go-to-k/cdkd#8915, #8916)" >&2
    echo "  expected:" >&2; printf '    %s\n' "${want}" >&2
    echo "  got:" >&2; printf '    %s\n' "${got}" >&2
    return 1
  }
  echo "    OK: $2 egress: $(tr '\n' ' ' <<<"${got}")"
}
DRIFT_JSON="$(mktemp)"
DEPLOY_LOG="$(mktemp)"
# Groups in the state whose drift snapshot lists AWS's undescribed default; Late keeps its own until phase 3.
recorded_defaults() {
  state_field '[.resources | to_entries[] | select(.value.resourceType == "AWS::EC2::SecurityGroup" and (.key | startswith("Late") | not)) |
    .value.observedProperties.SecurityGroupEgress[]? | select((.IpProtocol | tostring) == "-1" and (.Description // "") == "")] | length'
}
expect_drift_clean() { # usage: expect_drift_clean <phase>
  local rc
  set +e
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json >"${DRIFT_JSON}"
  rc=$?
  set -e
  [ "${rc}" = "0" ] || {
    echo "FAIL: $1: cdkd drift exited ${rc}, expected 0 (go-to-k/cdkd#8915)" >&2
    cat "${DRIFT_JSON}" >&2
    return 1
  }
  echo "    OK: cdkd drift is clean"
}

expect_drift() { # usage: expect_drift <phase>
  local rc
  set +e
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json >"${DRIFT_JSON}"
  rc=$?
  set -e
  [ "${rc}" = "1" ] || { echo "FAIL: $1: cdkd drift exited ${rc}, expected 1" >&2; cat "${DRIFT_JSON}" >&2; return 1; }
  grep -q SecurityGroupEgress "${DRIFT_JSON}" || { echo "FAIL: $1: the drift is not on SecurityGroupEgress" >&2; cat "${DRIFT_JSON}" >&2; return 1; }
  echo "    OK: cdkd drift reports the group's egress"
}

V4_DEFAULT='-1|-1|-1|0.0.0.0/0|'
V6_DEFAULT='-1|-1|-1|::/0|'
ALL_RULES='-1|-1|-1|0.0.0.0/0|cdkd 8915 declared all
tcp|443|443|10.54.0.0/16|'
LATE_RULE='tcp|443|443|10.54.0.0/16|'
move_rules() { printf 'tcp|443|443|10.54.0.0/16|%s443\ntcp|8080|8080|10.54.0.0/16|%s8080' "$1" "$1"; }

echo "==> Phase 1: deploy separate egress rules"
deploy "phase 1"
VPC_ID="$(state_field '.resources.Vpc.physicalId // ""')"
case "${VPC_ID}" in vpc-?*) ;; *) echo "FAIL: phase 1: Vpc recorded '${VPC_ID}'" >&2; exit 1 ;; esac
[ "$(state_field '[.resources[] | select(.resourceType == "AWS::EC2::SecurityGroupEgress")] | length')" = "4" ] || {
  echo "FAIL: phase 1 premise: the app does not hold 4 separate egress rules" >&2; exit 1; }
MOVE="$(group_of "phase 1" Move)"
ALL="$(group_of "phase 1" All)"
LATE="$(group_of "phase 1" Late)"
expect_egress "phase 1" Late "${LATE}" "${V4_DEFAULT}
${V6_DEFAULT}"
expect_egress "phase 1" Move "${MOVE}" "$(move_rules '')"
expect_egress "phase 1" All "${ALL}" "${ALL_RULES}"
[ "$(recorded_defaults)" = "0" ] || { echo "FAIL: phase 1: the snapshot lists a default the deploy revoked" >&2; exit 1; }
expect_drift_clean "phase 1"

echo "==> Phase 2: the default put back by hand is drift, and --revert revokes it"
aws ec2 authorize-security-group-egress --group-id "${MOVE}" --region "${REGION}" \
  --ip-permissions 'IpProtocol=-1,IpRanges=[{CidrIp=0.0.0.0/0}]' >/dev/null
expect_drift "phase 2"
node "${LOCAL_DIST}" drift "${STACK}" --revert --yes --state-bucket "${STATE_BUCKET}" --region "${REGION}"
expect_egress "phase 2" Move "${MOVE}" "$(move_rules '')"
expect_drift_clean "phase 2"

echo "==> Phase 2b: a group whose snapshot still lists the default (a stack deployed before the fix)"
aws ec2 authorize-security-group-egress --group-id "${MOVE}" --region "${REGION}" \
  --ip-permissions 'IpProtocol=-1,IpRanges=[{CidrIp=0.0.0.0/0}]' >/dev/null
node "${LOCAL_DIST}" state refresh-observed "${STACK}" --yes --state-bucket "${STATE_BUCKET}" --stack-region "${REGION}"
[ "$(recorded_defaults)" = "1" ] || { echo "FAIL: phase 2b premise: the snapshot does not list the default" >&2; exit 1; }
deploy "phase 2b" 2>&1 | tee "${DEPLOY_LOG}"
grep -q "still holds AWS's default allow-all egress rule" "${DEPLOY_LOG}" || { echo "FAIL: phase 2b: the deploy does not warn" >&2; exit 1; }
expect_drift "phase 2b"
node "${LOCAL_DIST}" drift "${STACK}" --revert --yes --state-bucket "${STATE_BUCKET}" --region "${REGION}"
expect_egress "phase 2b" Move "${MOVE}" "$(move_rules '')"
[ "$(recorded_defaults)" = "0" ] || { echo "FAIL: phase 2b: --revert left the default in the snapshot" >&2; exit 1; }
expect_drift_clean "phase 2b"

echo "==> Phase 3: Late gains its first separate rule (an update)"
export CDKD_TEST_UPDATE=late
deploy "phase 3"
expect_egress "phase 3" Late "${LATE}" "${LATE_RULE}"
expect_egress "phase 3" Move "${MOVE}" "$(move_rules 'late ')"
expect_drift_clean "phase 3"

echo "==> Phase 4: the move inline fails and rolls back"
export CDKD_TEST_UPDATE=inline CDKD_TEST_FAIL=true
if deploy "phase 4" >"${DEPLOY_LOG}" 2>&1; then cat "${DEPLOY_LOG}"; echo "FAIL: phase 4 premise: the bad queue deployed" >&2; exit 1; fi
cat "${DEPLOY_LOG}"
unset CDKD_TEST_FAIL
grep -q 'Failed to create .*Bad' "${DEPLOY_LOG}" || { echo "FAIL: phase 4 premise: the queue is not what failed" >&2; exit 1; }
sed $'s/\x1b\\[[0-9;]*m//g' "${DEPLOY_LOG}" | grep -qE 'Move[A-Z0-9]* \(AWS::EC2::SecurityGroup\) updated' || { echo "FAIL: phase 4 premise: Move was not updated before the failure" >&2; exit 1; }
expect_egress "phase 4" Move "${MOVE}" "$(move_rules 'late ')"
expect_drift_clean "phase 4 rollback"
export CDKD_TEST_UPDATE=late
deploy "phase 4 re-deploy"
expect_drift_clean "phase 4"

echo "==> Phase 5: the same rules move inline"
export CDKD_TEST_UPDATE=inline
deploy "phase 5"
[ "$(group_of "phase 5" Move)" = "${MOVE}" ] || { echo "FAIL: phase 5: Move was replaced" >&2; exit 1; }
expect_egress "phase 5" Move "${MOVE}" "$(move_rules 'inline ')"
expect_drift_clean "phase 5"

echo "==> Phase 6: and back to separate rules"
export CDKD_TEST_UPDATE=late
deploy "phase 6"
expect_egress "phase 6" Move "${MOVE}" "$(move_rules 'late ')"
expect_egress "phase 6" All "${ALL}" "${ALL_RULES}"
expect_drift_clean "phase 6"

echo "==> Phase 7: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
for g in "${MOVE}" "${ALL}" "${LATE}"; do
  assert_gone "group ${g} still exists after destroy" \
    aws ec2 describe-security-groups --group-ids "${g}" --region "${REGION}"
done
assert_gone "VPC ${VPC_ID} still exists after destroy" \
  aws ec2 describe-vpcs --vpc-ids "${VPC_ID}" --region "${REGION}"
LEFT="$(fixture_vpcs)"
[ -z "${LEFT}" ] || { echo "FAIL: VPCs of this fixture left after destroy: ${LEFT}" >&2; exit 1; }
assert_gone "state file of ${STACK} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: nothing left"

echo ""
echo "[verify] PASS — separate egress rules replace the default allow-all rule, survive a move inline and back, and a rolled-back move restores them"
