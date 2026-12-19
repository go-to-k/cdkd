#!/usr/bin/env bash
# verify.sh — cdkd integ for go-to-k/cdkd#8533.
#
# In a VPC with an IPv6 block AWS gives every new security group a `::/0`
# all-traffic egress rule beside the IPv4 one. A group whose template declares
# SecurityGroupEgress must hold exactly the declared rules, as CloudFormation's
# does (measured us-east-1); one declaring none keeps both defaults.
#
# Phases:
#   1. Deploy Open (allowAllOutbound: true), Closed (allowAllOutbound: false),
#      Plain and Late (no egress declared), each created after the VPC's IPv6
#      block. Open and Closed hold exactly their declared rule (no `::/0`),
#      Plain and Late hold both defaults, and `cdkd drift` exits 0.
#   2. CDKD_TEST_UPDATE=declare: Late declares one egress rule. The update
#      replaces both defaults with it; drift exits 0.
#   3. CDKD_TEST_UPDATE=declare,dual: adds Dual (allowAllIpv6Outbound: true),
#      whose declared `::/0` rule duplicates the default. It holds exactly its
#      two declared rules; drift exits 0.
#   go-to-k/cdkd#8631: Empty declares `[]` (both defaults kept; phase 3 gives it
#      a rule, which replaces both), Emptied goes omitted -> `[]` in phase 2
#      (defaults kept) and Cleared a rule -> `[]` (no egress left).
#   4. Destroy + gone-probes.
#
# Required env vars:
#   STATE_BUCKET — cdkd state bucket (e.g. cdkd-state-{accountId})
#   AWS_REGION   — defaults to us-east-1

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

STACK="CdkdEc2SgIpv6DefaultEgressExample"
REGION="${AWS_REGION:-us-east-1}"
FIXTURE_TAG="ec2-sg-ipv6-default-egress"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
unset CDKD_TEST_UPDATE

# This fixture's VPCs, by tag (one normally; a crashed earlier run may leave more).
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
# The group a logical id prefix names in state (an L2 id carries CDK's hash).
group_of() { # usage: group_of <phase> <logical id prefix>
  local lid id
  lid="$(state_field "[.resources | to_entries[] | select(.value.resourceType == \"AWS::EC2::SecurityGroup\" and (.key | startswith(\"$2\"))) | .key] | if length == 1 then .[0] else \"\" end")"
  [ -n "${lid}" ] || { echo "FAIL: $1 premise: state does not hold exactly one security group named $2*" >&2; return 1; }
  [ "$(state_field ".resources[\"${lid}\"].provisionedBy // \"sdk\"")" != "cc-api" ] || {
    echo "FAIL: $1 premise: ${lid} was created on Cloud Control, not by the SDK provider under test" >&2; return 1; }
  id="$(state_field ".resources[\"${lid}\"].physicalId // \"\"")"
  case "${id}" in sg-?*) printf '%s' "${id}" ;; *) echo "FAIL: $1: ${lid} recorded '${id}', not a group id" >&2; return 1 ;; esac
}
# A group's live egress, one sorted line per rule: protocol|from|to|cidr|description.
egress_of() { # usage: egress_of <group id>
  aws ec2 describe-security-group-rules --region "${REGION}" --filters "Name=group-id,Values=$1" --output json |
    jq -r '.SecurityGroupRules[] | select(.IsEgress) |
      "\(.IpProtocol)|\(.FromPort)|\(.ToPort)|\(.CidrIpv4 // .CidrIpv6 // .ReferencedGroupInfo.GroupId // .PrefixListId)|\(.Description // "")"' |
    sort
}
# THE ARM: <group>'s live egress is exactly <want> (newline-separated, sorted).
expect_egress() { # usage: expect_egress <phase> <name> <group id> <want>
  local got want
  want="$(printf '%s\n' "$4" | sort)"
  got="$(egress_of "$3")"
  [ "${got}" = "${want}" ] || {
    echo "FAIL: $1: $2 (${3}) egress is not exactly what the template leaves (go-to-k/cdkd#8533: a ::/0 allow-all rule left beside a declared list)" >&2
    echo "  expected:" >&2; printf '    %s\n' "${want}" >&2
    echo "  got:" >&2; printf '    %s\n' "${got}" >&2
    return 1
  }
  echo "    OK: $2 egress: $(tr '\n' ' ' <<<"${got}")"
}
DRIFT_JSON="$(mktemp)"
expect_drift_clean() { # usage: expect_drift_clean <phase>
  local rc
  set +e
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json >"${DRIFT_JSON}"
  rc=$?
  set -e
  [ "${rc}" = "0" ] || {
    echo "FAIL: $1: cdkd drift exited ${rc}, expected 0 (go-to-k/cdkd#8533: the ::/0 default read as SecurityGroupEgress drift)" >&2
    cat "${DRIFT_JSON}" >&2
    return 1
  }
  echo "    OK: cdkd drift is clean"
}

V4_DEFAULT='-1|-1|-1|0.0.0.0/0|'
V6_DEFAULT='-1|-1|-1|::/0|'
OPEN_RULE='-1|-1|-1|0.0.0.0/0|Allow all outbound traffic by default'
CLOSED_RULE='icmp|252|86|255.255.255.255/32|Disallow all traffic'
LATE_RULE='tcp|443|443|10.53.0.0/16|cdkd 8533 late egress'
DUAL_V6_RULE='-1|-1|-1|::/0|Allow all outbound ipv6 traffic by default'
EMPTY_RULE='tcp|443|443|10.53.0.0/16|cdkd 8631 empty then rule'
CLEARED_RULE='tcp|443|443|10.53.0.0/16|cdkd 8631 cleared rule'

echo "==> Phase 1: deploy (Open, Closed, Plain, Late)"
deploy "phase 1"
VPC_ID="$(state_field '.resources.Vpc.physicalId // ""')"
case "${VPC_ID}" in vpc-?*) ;; *) echo "FAIL: phase 1: Vpc recorded '${VPC_ID}'" >&2; exit 1 ;; esac
V6_STATE="$(aws ec2 describe-vpcs --vpc-ids "${VPC_ID}" --region "${REGION}" \
  --query 'Vpcs[0].Ipv6CidrBlockAssociationSet[0].Ipv6CidrBlockState.State' --output text)"
[ "${V6_STATE}" = "associated" ] || { echo "FAIL: phase 1 premise: VPC ${VPC_ID} has no associated IPv6 block (${V6_STATE})" >&2; exit 1; }
OPEN="$(group_of "phase 1" Open)"
CLOSED="$(group_of "phase 1" Closed)"
PLAIN="$(group_of "phase 1" Plain)"
LATE="$(group_of "phase 1" Late)"
EMPTY="$(group_of "phase 1" Empty)"
EMPTIED="$(group_of "phase 1" Emptied)"
CLEARED="$(group_of "phase 1" Cleared)"
# Premise: AWS gave groups in this VPC the ::/0 default (Plain declares none).
expect_egress "phase 1" Plain "${PLAIN}" "${V4_DEFAULT}
${V6_DEFAULT}"
expect_egress "phase 1" Late "${LATE}" "${V4_DEFAULT}
${V6_DEFAULT}"
expect_egress "phase 1" Open "${OPEN}" "${OPEN_RULE}"
expect_egress "phase 1" Closed "${CLOSED}" "${CLOSED_RULE}"
expect_egress "phase 1" Empty "${EMPTY}" "${V4_DEFAULT}
${V6_DEFAULT}"
expect_egress "phase 1" Emptied "${EMPTIED}" "${V4_DEFAULT}
${V6_DEFAULT}"
expect_egress "phase 1" Cleared "${CLEARED}" "${CLEARED_RULE}"
expect_drift_clean "phase 1"

echo "==> Phase 2: Late declares SecurityGroupEgress (an update)"
export CDKD_TEST_UPDATE=declare
deploy "phase 2"
[ "$(group_of "phase 2" Late)" = "${LATE}" ] || { echo "FAIL: phase 2: Late was replaced, expected an in-place update" >&2; exit 1; }
expect_egress "phase 2" Late "${LATE}" "${LATE_RULE}"
expect_egress "phase 2" Plain "${PLAIN}" "${V4_DEFAULT}
${V6_DEFAULT}"
expect_egress "phase 2" Emptied "${EMPTIED}" "${V4_DEFAULT}
${V6_DEFAULT}"
expect_egress "phase 2" Cleared "${CLEARED}" ""
expect_drift_clean "phase 2"

echo "==> Phase 3: add Dual (allowAllIpv6Outbound: true)"
export CDKD_TEST_UPDATE=declare,dual
deploy "phase 3"
DUAL="$(group_of "phase 3" Dual)"
expect_egress "phase 3" Dual "${DUAL}" "${OPEN_RULE}
${DUAL_V6_RULE}"
expect_egress "phase 3" Empty "${EMPTY}" "${EMPTY_RULE}"
expect_drift_clean "phase 3"

echo "==> Phase 4: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
for g in "${OPEN}" "${CLOSED}" "${PLAIN}" "${LATE}" "${DUAL}" "${EMPTY}" "${EMPTIED}" "${CLEARED}"; do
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
echo "[verify] PASS — security groups in an IPv6 VPC hold exactly their declared egress (create and update), and an undeclared group keeps both defaults"
