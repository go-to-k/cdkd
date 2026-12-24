#!/usr/bin/env bash
# drift --revert on Cloud Control security groups with standalone rules (go-to-k/cdkd#9132): an
# ingress revert of a group whose standalone rule is egress goes ahead; one whose standalone rule is
# ingress is still refused.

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

STACK="CdkdDriftRevertCcSgRuleDirection"
REGION="${AWS_REGION:-us-east-1}"
FIXTURE_TAG="drift-revert-cc-sg-rule-direction"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
LOG_DIR="$(mktemp -d)"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"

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
      *) echo "WARN: teardown sweep refused a VPC id outside vpc-*: '${vpc}'" >&2 ;;
    esac
  done
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  rm -rf "${LOG_DIR}"
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup
LOG_DIR="$(mktemp -d)"

state_field() { # usage: state_field <jq path>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r "$1"
}
recorded_group() { # usage: recorded_group <logical id> -- prints its group id
  local gid
  gid="$(state_field ".resources.$1.physicalId // \"\"")" || return 1
  case "${gid}" in sg-?*) printf '%s' "${gid}" ;; *) echo "FAIL: $1 recorded '${gid}', not a group id" >&2; return 1 ;; esac
}
# "<IsEgress> <FromPort> <CidrIpv4> <Description>" per rule, sorted.
group_rules() { # usage: group_rules <group id>
  local listed
  listed="$(aws ec2 describe-security-group-rules --region "${REGION}" \
    --filters "Name=group-id,Values=$1" \
    --query 'SecurityGroupRules[].[IsEgress,FromPort,CidrIpv4,Description]' --output text)" || return 1
  printf '%s\n' "${listed}" | awk 'NF' | sort
}
drift_rc() { # usage: drift_rc <log name> [drift args...] -- prints the exit code
  local log="${LOG_DIR}/$1.log" rc=0
  shift
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" "$@" \
    >"${log}" 2>&1 || rc=$?
  cat "${log}" >&2
  printf '%s' "${rc}"
}

echo "==> Phase 1: deploy"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

echo "==> Phase 2: move both groups to Cloud Control"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --recreate-via-cc-api SgOpp --recreate-via-cc-api SgSame --yes
for lid in SgOpp SgSame; do
  [ "$(state_field ".resources.${lid}.provisionedBy // \"sdk\"")" = "cc-api" ] || {
    echo "FAIL: phase 2 premise: ${lid} is not recorded on Cloud Control" >&2; exit 1; }
done
OPP="$(recorded_group SgOpp)"
SAME="$(recorded_group SgSame)"
OPP_BEFORE="$(group_rules "${OPP}")"
SAME_BEFORE="$(group_rules "${SAME}")"
grep -qx 'True	443	10.61.0.0/16	None' <<<"${OPP_BEFORE}" || {
  echo "FAIL: phase 2 premise: SgOpp lacks OppEgress's rule: ${OPP_BEFORE}" >&2; exit 1; }
grep -qx 'False	6379	10.61.0.0/16	None' <<<"${SAME_BEFORE}" || {
  echo "FAIL: phase 2 premise: SgSame lacks SameIngress's rule: ${SAME_BEFORE}" >&2; exit 1; }
RC="$(drift_rc phase2)"
[ "${RC}" = "0" ] || { echo "FAIL: phase 2: cdkd drift exited ${RC}, want 0" >&2; exit 1; }

echo "==> Phase 3: an ingress rule added by hand to each group is drift"
for gid in "${OPP}" "${SAME}"; do
  aws ec2 authorize-security-group-ingress --region "${REGION}" --group-id "${gid}" \
    --ip-permissions 'IpProtocol=tcp,FromPort=22,ToPort=22,IpRanges=[{CidrIp=10.9.0.0/16,Description=by-hand}]' >/dev/null
done
RC="$(drift_rc phase3)"
[ "${RC}" = "1" ] || { echo "FAIL: phase 3: cdkd drift exited ${RC}, want 1" >&2; exit 1; }

echo "==> Phase 4: --revert puts SgOpp back and refuses SgSame"
RC="$(drift_rc phase4 --revert --yes)"
[ "${RC}" = "2" ] || { echo "FAIL: phase 4: cdkd drift --revert exited ${RC}, want 2 (SgSame refused)" >&2; exit 1; }
# Sentinel: the summary line proves the revert output was read, so the absence checks below are not vacuous.
grep -q 'Revert summary: 1 reverted' "${LOG_DIR}/phase4.log" || {
  echo "FAIL: phase 4: no 'Revert summary: 1 reverted' line (go-to-k/cdkd#9132: SgOpp's ingress revert was refused for its standalone egress rule)" >&2
  exit 1
}
grep -q 'SgOpp (AWS::EC2::SecurityGroup): reverted' "${LOG_DIR}/phase4.log" || {
  echo "FAIL: phase 4: SgOpp is not reported reverted" >&2; exit 1; }
grep 'SgSame (AWS::EC2::SecurityGroup): could not revert' "${LOG_DIR}/phase4.log" | grep -q 'its SecurityGroupIngress would be sent' || {
  echo "FAIL: phase 4: SgSame's refusal is missing or names another list" >&2; exit 1; }
if grep 'SgOpp (AWS::EC2::SecurityGroup): could not revert' "${LOG_DIR}/phase4.log"; then
  echo "FAIL: phase 4: SgOpp was refused (go-to-k/cdkd#9132)" >&2; exit 1
fi
OPP_AFTER="$(group_rules "${OPP}")"
[ "${OPP_AFTER}" = "${OPP_BEFORE}" ] || {
  printf 'FAIL: phase 4: SgOpp rules after the revert:\n%s\nwant:\n%s\n' "${OPP_AFTER}" "${OPP_BEFORE}" >&2; exit 1; }
SAME_AFTER="$(group_rules "${SAME}")"
grep -qx 'False	6379	10.61.0.0/16	None' <<<"${SAME_AFTER}" || {
  echo "FAIL: phase 4: SgSame lost SameIngress's rule: ${SAME_AFTER}" >&2; exit 1; }
grep -qx 'False	22	10.9.0.0/16	by-hand' <<<"${SAME_AFTER}" || {
  echo "FAIL: phase 4: the refused SgSame revert changed its rules anyway: ${SAME_AFTER}" >&2; exit 1; }
echo "    OK: SgOpp reverted with OppEgress kept; SgSame refused and untouched"

echo "==> Phase 5: with SgSame's hand-made rule revoked, drift is clean"
aws ec2 revoke-security-group-ingress --region "${REGION}" --group-id "${SAME}" \
  --ip-permissions 'IpProtocol=tcp,FromPort=22,ToPort=22,IpRanges=[{CidrIp=10.9.0.0/16}]' >/dev/null
RC="$(drift_rc phase5)"
[ "${RC}" = "0" ] || { echo "FAIL: phase 5: cdkd drift exited ${RC}, want 0" >&2; exit 1; }

echo "==> Phase 5b: an egress revert of SgSame is refused, since Cloud Control sends its ingress list along"
aws ec2 authorize-security-group-egress --region "${REGION}" --group-id "${SAME}" \
  --ip-permissions 'IpProtocol=tcp,FromPort=8443,ToPort=8443,IpRanges=[{CidrIp=10.9.0.0/16,Description=by-hand}]' >/dev/null
SAME_5B_BEFORE="$(group_rules "${SAME}")"
grep -qx 'True	8443	10.9.0.0/16	by-hand' <<<"${SAME_5B_BEFORE}" || {
  echo "FAIL: phase 5b premise: the hand-made egress rule is not on SgSame" >&2; exit 1; }
RC="$(drift_rc phase5b --revert --yes)"
[ "${RC}" = "2" ] || { echo "FAIL: phase 5b: cdkd drift --revert exited ${RC}, want 2 (SgSame refused)" >&2; exit 1; }
grep 'SgSame (AWS::EC2::SecurityGroup): could not revert' "${LOG_DIR}/phase5b.log" | grep -q 'its SecurityGroupIngress would be sent' || {
  echo "FAIL: phase 5b: SgSame's refusal is missing or names another list" >&2; exit 1; }
SAME_5B="$(group_rules "${SAME}")"
[ "${SAME_5B}" = "${SAME_5B_BEFORE}" ] || {
  printf 'FAIL: phase 5b: the refused revert changed SgSame:\n%s\nwant:\n%s\n' "${SAME_5B}" "${SAME_5B_BEFORE}" >&2; exit 1; }
aws ec2 revoke-security-group-egress --region "${REGION}" --group-id "${SAME}" \
  --ip-permissions 'IpProtocol=tcp,FromPort=8443,ToPort=8443,IpRanges=[{CidrIp=10.9.0.0/16}]' >/dev/null
RC="$(drift_rc phase5b-after)"
[ "${RC}" = "0" ] || { echo "FAIL: phase 5b: cdkd drift exited ${RC} after the hand revoke, want 0" >&2; exit 1; }
echo "    OK: SgSame's egress revert refused, rules untouched"

echo "==> Phase 6: destroy"
VPC_ID="$(state_field '.resources.Vpc.physicalId // ""')"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
for gid in "${OPP}" "${SAME}"; do
  assert_gone "group ${gid} still exists after destroy" \
    aws ec2 describe-security-groups --group-ids "${gid}" --region "${REGION}"
done
case "${VPC_ID}" in vpc-?*) assert_gone "VPC ${VPC_ID} still exists after destroy" \
  aws ec2 describe-vpcs --vpc-ids "${VPC_ID}" --region "${REGION}" ;; esac
LEFT="$(fixture_vpcs)"
[ -z "${LEFT}" ] || { echo "FAIL: VPCs of this fixture left after destroy: ${LEFT}" >&2; exit 1; }
assert_gone "state file still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

trap - EXIT INT TERM
rm -rf "${LOG_DIR}"
echo ""
echo "[verify] PASS — drift --revert puts back a Cloud Control group's ingress beside a standalone egress rule, and refuses a revert that sends a list a standalone rule of the same direction owns"
