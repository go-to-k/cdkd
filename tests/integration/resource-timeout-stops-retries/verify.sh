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

STACK="CdkdResourceTimeoutStopsRetriesExample"
REGION="${AWS_REGION:-us-east-1}"
FIXTURE_TAG="resource-timeout-stops-retries"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
# Keep below ~225 s, the run time of the security group provider's retry loop alone when the
# timeout does not stop it.
BOUND_SECONDS=200
TIMEOUT_FLAGS=(--resource-warn-after 'AWS::EC2::SecurityGroup=20s' --resource-timeout 'AWS::EC2::SecurityGroup=1m')
unset CDKD_TEST_UPDATE

fixture_vpcs() { # usage: fixture_vpcs -- ids, one per line, or a hard failure
  aws ec2 describe-vpcs --region "${REGION}" \
    --filters "Name=tag:cdkd-integ,Values=${FIXTURE_TAG}" \
    --query 'Vpcs[].VpcId' --output text | tr '\t' '\n' | awk 'NF'
}
fixture_oob_groups() { # usage: fixture_oob_groups -- ids, one per line, or a hard failure
  aws ec2 describe-security-groups --region "${REGION}" \
    --filters "Name=tag:cdkd-integ-oob,Values=${FIXTURE_TAG}" \
    --query 'SecurityGroups[].GroupId' --output text | tr '\t' '\n' | awk 'NF'
}

cleanup() {
  echo "==> Cleanup"
  set +eu
  [ -n "${CLEANUP_FILES:-}" ] && rm -f ${CLEANUP_FILES}
  for gid in $(fixture_oob_groups 2>/dev/null); do
    case "${gid}" in sg-?*) aws ec2 delete-security-group --group-id "${gid}" --region "${REGION}" >/dev/null 2>&1 || true ;; esac
  done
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
        for subnet in $(aws ec2 describe-subnets --region "${REGION}" \
          --filters "Name=vpc-id,Values=${vpc}" --query 'Subnets[].SubnetId' --output text 2>/dev/null); do
          case "${subnet}" in subnet-?*) aws ec2 delete-subnet --subnet-id "${subnet}" --region "${REGION}" >/dev/null 2>&1 || true ;; esac
        done
        for rtb in $(aws ec2 describe-route-tables --region "${REGION}" \
          --filters "Name=vpc-id,Values=${vpc}" \
          --query 'RouteTables[?!(Associations[?Main])].RouteTableId' --output text 2>/dev/null); do
          case "${rtb}" in rtb-?*) aws ec2 delete-route-table --route-table-id "${rtb}" --region "${REGION}" >/dev/null 2>&1 || true ;; esac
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
LOG="$(mktemp)"
CLEANUP_FILES="${LOG}"

expect_old_copy_kept() { # usage: expect_old_copy_kept <phase>
  aws ec2 describe-security-groups --region "${REGION}" --group-ids "${OLD_ID}" --query 'SecurityGroups[0].GroupId' --output text | grep -qx "${OLD_ID}" || {
    echo "FAIL: $1: the old copy ${OLD_ID} is gone though it was still referenced" >&2; exit 1; }
  [ "$(state_field '[.supersededResources[]?.state.physicalId] | join(",")')" = "${OLD_ID}" ] || {
    echo "FAIL: $1: state does not keep the old copy ${OLD_ID} as its one superseded resource" >&2; exit 1; }
}

expect_bounded_failure() { # usage: expect_bounded_failure <phase> <command...>
  local phase="$1" started rc elapsed clean
  shift
  started=$(date +%s)
  set +e
  "$@" 2>&1 | tee "${LOG}"
  rc=${PIPESTATUS[0]}
  set -e
  elapsed=$(( $(date +%s) - started ))
  echo "    ${phase}: exited ${rc} after ${elapsed}s"
  [ "${rc}" != "0" ] || { echo "FAIL: ${phase}: exited 0 while ${GROUP_ID} is still referenced" >&2; exit 1; }
  clean="$(sed 's/\x1b\[[0-9;]*m//g' "${LOG}")"
  grep -q 'timed out after 1m' <<<"${clean}" || {
    echo "FAIL: ${phase}: no 'timed out after 1m' line; the timeout never fired (wording drift?)" >&2; exit 1; }
  [ "${elapsed}" -le "${BOUND_SECONDS}" ] || {
    echo "FAIL: ${phase}: ran ${elapsed}s, more than ${BOUND_SECONDS}s, after a 1m --resource-timeout (go-to-k/cdkd#8836: retries kept starting after the timeout)" >&2
    exit 1
  }
  aws ec2 describe-security-groups --region "${REGION}" --group-ids "${GROUP_ID}" --query 'SecurityGroups[0].GroupId' --output text | grep -qx "${GROUP_ID}" || {
    echo "FAIL: ${phase}: ${GROUP_ID} is gone though it was still referenced" >&2; exit 1; }
  [ "$(state_field ".resources[\"${GROUP_LID}\"].physicalId // \"\"")" = "${GROUP_ID}" ] || {
    echo "FAIL: ${phase}: state no longer records ${GROUP_LID} as ${GROUP_ID}" >&2; exit 1; }
}

echo "==> Phase 1: deploy v1, then reference Group from an out-of-band group"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1 | tee "${LOG}"
GROUP_LID="$(state_field '[.resources | to_entries[] | select(.value.resourceType == "AWS::EC2::SecurityGroup") | .key] | if length == 1 then .[0] else "" end')"
[ -n "${GROUP_LID}" ] || { echo "FAIL: phase 1 premise: state does not hold exactly one AWS::EC2::SecurityGroup" >&2; exit 1; }
GROUP_ID="$(state_field ".resources[\"${GROUP_LID}\"].physicalId // \"\"")"
VPC_ID="$(state_field '[.resources[] | select(.resourceType == "AWS::EC2::VPC") | .physicalId] | if length == 1 then .[0] else "" end')"
case "${GROUP_ID}" in sg-?*) ;; *) echo "FAIL: phase 1: Group recorded '${GROUP_ID}'" >&2; exit 1 ;; esac
case "${VPC_ID}" in vpc-?*) ;; *) echo "FAIL: phase 1: the VPC recorded '${VPC_ID}'" >&2; exit 1 ;; esac
OOB_ID="$(aws ec2 create-security-group --region "${REGION}" --vpc-id "${VPC_ID}" \
  --group-name "cdkd-integ-${FIXTURE_TAG}-oob" --description "cdkd integ ${FIXTURE_TAG}: references Group" \
  --tag-specifications "ResourceType=security-group,Tags=[{Key=cdkd-integ-oob,Value=${FIXTURE_TAG}}]" \
  --query 'GroupId' --output text)"
case "${OOB_ID}" in sg-?*) ;; *) echo "FAIL: phase 1 premise: no out-of-band group was created ('${OOB_ID}')" >&2; exit 1 ;; esac
aws ec2 authorize-security-group-ingress --region "${REGION}" --group-id "${OOB_ID}" \
  --ip-permissions "IpProtocol=tcp,FromPort=443,ToPort=443,UserIdGroupPairs=[{GroupId=${GROUP_ID}}]" >/dev/null
PROBE="$(aws ec2 delete-security-group --region "${REGION}" --group-id "${GROUP_ID}" 2>&1 >/dev/null || true)"
grep -q 'DependencyViolation' <<<"${PROBE}" || {
  echo "FAIL: phase 1 premise: deleting ${GROUP_ID} was not refused DependencyViolation: ${PROBE}" >&2; exit 1; }
echo "    OK: ${OOB_ID} references ${GROUP_ID}; its delete is refused DependencyViolation"

echo "==> Phase 1b: a replacement of Group under a 1m timeout ends within ${BOUND_SECONDS}s, its old copy kept"
OLD_ID="${GROUP_ID}"
STARTED=$(date +%s)
set +e
CDKD_TEST_UPDATE=replaced node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --yes "${TIMEOUT_FLAGS[@]}" 2>&1 | tee "${LOG}"
REPLACE_RC=${PIPESTATUS[0]}
set -e
ELAPSED=$(( $(date +%s) - STARTED ))
[ "${REPLACE_RC}" = "0" ] || { echo "FAIL: phase 1b: the replacing deploy exited ${REPLACE_RC}" >&2; exit 1; }
CLEAN="$(sed 's/\x1b\[[0-9;]*m//g' "${LOG}")"
grep -q 'has been deleting for 20s' <<<"${CLEAN}" || {
  echo "FAIL: phase 1b: no --resource-warn-after line for the old copy's delete (go-to-k/cdkd#9055)" >&2; exit 1; }
grep -q 'timed out after 1m' <<<"${CLEAN}" || {
  echo "FAIL: phase 1b: the old copy's delete was not ended by --resource-timeout (go-to-k/cdkd#9055)" >&2; exit 1; }
[ "${ELAPSED}" -le "${BOUND_SECONDS}" ] || {
  echo "FAIL: phase 1b: ran ${ELAPSED}s, more than ${BOUND_SECONDS}s, after a 1m --resource-timeout (go-to-k/cdkd#9055)" >&2; exit 1; }
GROUP_ID="$(state_field ".resources[\"${GROUP_LID}\"].physicalId // \"\"")"
case "${GROUP_ID}" in sg-?*) ;; *) echo "FAIL: phase 1b: Group recorded '${GROUP_ID}'" >&2; exit 1 ;; esac
[ "${GROUP_ID}" != "${OLD_ID}" ] || { echo "FAIL: phase 1b premise: the new description did not replace Group" >&2; exit 1; }
expect_old_copy_kept "phase 1b"
aws ec2 authorize-security-group-ingress --region "${REGION}" --group-id "${OOB_ID}" \
  --ip-permissions "IpProtocol=tcp,FromPort=443,ToPort=443,UserIdGroupPairs=[{GroupId=${GROUP_ID}}]" >/dev/null
echo "    OK: Group is ${GROUP_ID}; the old copy ${OLD_ID} is kept in AWS and state"

echo "==> Phase 2: deploy v2 (Group removed) under a 1m timeout ends within ${BOUND_SECONDS}s"
export CDKD_TEST_UPDATE=v2
expect_bounded_failure "phase 2" node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes "${TIMEOUT_FLAGS[@]}"
unset CDKD_TEST_UPDATE
grep -E "Failed to delete old resource ${GROUP_LID} \\(${OLD_ID}\\).*timed out after 1m" "${LOG}" >/dev/null || {
  echo "FAIL: phase 2: the kept old copy's delete did not end at its timeout (go-to-k/cdkd#9055)" >&2; exit 1; }
expect_old_copy_kept "phase 2"
echo "    OK: the deploy ended at the timeout; Group kept in AWS and state"

# Two deletes one after the other, 1m each: Group, then its old copy.
BOUND_SECONDS=200
echo "==> Phase 3: destroy under a 1m timeout ends within ${BOUND_SECONDS}s"
expect_bounded_failure "phase 3" node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force "${TIMEOUT_FLAGS[@]}"
grep -E "superseded AWS::EC2::SecurityGroup \\(${OLD_ID}\\) was not deleted: .*timed out after 1m" "${LOG}" >/dev/null || {
  echo "FAIL: phase 3: Group's old copy did not end at its timeout (go-to-k/cdkd#9055)" >&2; exit 1; }
expect_old_copy_kept "phase 3"
echo "    OK: the destroy ended at the timeout; Group kept in AWS and state"

echo "==> Phase 4: without the reference, one destroy removes everything"
aws ec2 delete-security-group --region "${REGION}" --group-id "${OOB_ID}"
set +e
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force 2>&1 | tee "${LOG}"
DESTROY_RC=${PIPESTATUS[0]}
set -e
[ "${DESTROY_RC}" = "0" ] || { echo "FAIL: phase 4: cdkd destroy exited ${DESTROY_RC}" >&2; exit 1; }
assert_gone "phase 4: Group ${GROUP_ID} still exists" \
  aws ec2 describe-security-groups --group-ids "${GROUP_ID}" --region "${REGION}"
assert_gone "phase 4: Group's old copy ${OLD_ID} still exists" \
  aws ec2 describe-security-groups --group-ids "${OLD_ID}" --region "${REGION}"
assert_gone "phase 4: VPC ${VPC_ID} still exists" \
  aws ec2 describe-vpcs --vpc-ids "${VPC_ID}" --region "${REGION}"
assert_gone "state file of ${STACK} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
LEFT="$(fixture_vpcs)"
[ -z "${LEFT}" ] || { echo "FAIL: phase 4: VPCs of this fixture left: ${LEFT}" >&2; exit 1; }
echo "    OK: nothing of this fixture is left"

echo ""
echo "[verify] PASS — --resource-timeout ends a deploy and a destroy whose delete AWS keeps refusing"
