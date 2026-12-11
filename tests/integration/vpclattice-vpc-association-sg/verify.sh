#!/usr/bin/env bash
# verify.sh -- VPC Lattice VPC association SecurityGroupIds removal (issue #8037)
#
# Removing `SecurityGroupIds` from an
# `AWS::VpcLattice::ServiceNetworkVpcAssociation` went out as a Cloud Control
# `remove /SecurityGroupIds`. The handler's read model still held
# `PrivateDnsEnabled`, so it sent an UpdateServiceNetworkVpcAssociation without
# security groups, which the API reads as "leave unchanged": the deploy exited
# 0, AWS kept the security group, and state, `cdkd drift` and `cdkd diff` all
# said it was gone. CloudFormation fails the same update ("At least one of the
# following fields are required: SecurityGroupIds, PrivateDnsEnabled"), measured
# 2026-12-11. cdkd now refuses the removal before any AWS call.
#
# Phases:
#   1. Deploy the association with SecurityGroupIds [sg]. Assert AWS holds sg.
#   2. CDKD_TEST_REMOVAL=true: `cdkd diff` exits 3 naming the removal, and
#      `cdkd deploy` is REFUSED with the new message. Assert AWS still holds sg
#      and the state object is byte-identical.
#   3. Destroy, assert the association, service network, SG, VPC and state are gone.
#
# Run via: /run-integ vpclattice-vpc-association-sg
#         or: bash tests/integration/vpclattice-vpc-association-sg/verify.sh

set -euo pipefail

# A pager invoked non-interactively is its own route to a hang.
export AWS_PAGER=""
export AWS_CLI_AUTO_PROMPT=off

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

CDKD="node ../../../dist/cli.js"
AWS_REGION="${AWS_REGION:-us-east-1}"
ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
STATE_BUCKET="${STATE_BUCKET:-cdkd-state-${ACCOUNT_ID}}"
STACK="CdkdVpcLatticeVpcAssociationSgExample"
STATE_KEY="cdkd/${STACK}/${AWS_REGION}/state.json"
SN_NAME="cdkd-8037-sn"
TAG_KEY="cdkd-integ"
TAG_VALUE="8037"

# Name- and tag-scoped sweep of anything the stack leaves behind. Best effort:
# runs from the EXIT trap under `set +eu`, so a miss never aborts the teardown.
sweep_leftovers() {
  (
    set +eu
    case "${SN_NAME}" in cdkd-8037-?*) ;; *) echo "WARN: teardown sweep refused (SN_NAME='${SN_NAME}')" >&2; return 0 ;; esac
    case "${TAG_VALUE}" in 8037) ;; *) echo "WARN: teardown sweep refused (TAG_VALUE='${TAG_VALUE}')" >&2; return 0 ;; esac
    for sn in $(aws vpc-lattice list-service-networks --region "${AWS_REGION}" \
      --query "items[?name=='${SN_NAME}'].id" --output text 2>/dev/null); do
      case "${sn}" in sn-?*) ;; *) continue ;; esac
      for assoc in $(aws vpc-lattice list-service-network-vpc-associations --region "${AWS_REGION}" \
        --service-network-identifier "${sn}" --query 'items[].id' --output text 2>/dev/null); do
        aws vpc-lattice delete-service-network-vpc-association --region "${AWS_REGION}" \
          --service-network-vpc-association-identifier "${assoc}" >/dev/null 2>&1
      done
      sleep 30
      aws vpc-lattice delete-service-network --region "${AWS_REGION}" \
        --service-network-identifier "${sn}" >/dev/null 2>&1
    done
    for vpc in $(aws ec2 describe-vpcs --region "${AWS_REGION}" \
      --filters "Name=tag:${TAG_KEY},Values=${TAG_VALUE}" --query 'Vpcs[].VpcId' --output text 2>/dev/null); do
      case "${vpc}" in vpc-?*) ;; *) continue ;; esac
      for sg in $(aws ec2 describe-security-groups --region "${AWS_REGION}" \
        --filters "Name=vpc-id,Values=${vpc}" "Name=tag:${TAG_KEY},Values=${TAG_VALUE}" \
        --query 'SecurityGroups[].GroupId' --output text 2>/dev/null); do
        aws ec2 delete-security-group --region "${AWS_REGION}" --group-id "${sg}" >/dev/null 2>&1
      done
      aws ec2 delete-vpc --region "${AWS_REGION}" --vpc-id "${vpc}" >/dev/null 2>&1
    done
    for left in $(aws ec2 describe-vpcs --region "${AWS_REGION}" \
      --filters "Name=tag:${TAG_KEY},Values=${TAG_VALUE}" --query 'Vpcs[].VpcId' --output text 2>/dev/null); do
      echo "WARN: VPC ${left} (tag ${TAG_KEY}=${TAG_VALUE}) still exists after the sweep; delete it by hand" >&2
    done
  )
}

cleanup() {
  local rc=$?
  echo ""
  echo "==> Cleanup (errors tolerated)"
  ${CDKD} destroy ${STACK} --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" --force >/dev/null 2>&1 || true
  sweep_leftovers || true
  exit ${rc}
}

# Resolve a physical id out of cdkd state by the SYNTHESIZED logical id (the
# stack-root L1s keep their construct ids) and its expected type.
physical_id_of() { # usage: physical_id_of "<state json>" <LogicalId> <ResourceType>
  echo "$1" | python3 -c '
import sys, json
lid, t = sys.argv[1], sys.argv[2]
v = json.load(sys.stdin)["resources"].get(lid)
if v is not None and v["resourceType"] == t:
    print(v["physicalId"])
' "$2" "$3"
}

# The association's security groups in AWS, sorted, space-separated.
live_sgs() { # usage: live_sgs <association-arn>
  local out
  out=$(aws vpc-lattice get-service-network-vpc-association --region "${AWS_REGION}" \
    --service-network-vpc-association-identifier "$1" \
    --query "join(' ', sort(securityGroupIds || \`[]\`))" --output text) || return 1
  printf '%s' "${out}"
}

echo "==> Installing fixture deps"
[ -d node_modules ] || vp install --prefer-offline

echo "==> Pre-flight: clean slate"
aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" >/dev/null 2>&1 && {
  echo "FAIL: state ${STATE_KEY} already exists -- clean up first."
  exit 1
} || true

# Armed only AFTER the pre-flight: a "state already exists" FAIL above is another
# run's stack, which this script must not destroy on its way out.
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM
sweep_leftovers || true

echo ""
echo "==> Phase 1: deploy the association with SecurityGroupIds"
env -u CDKD_TEST_REMOVAL ${CDKD} deploy ${STACK} --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}"

STATE_BODY=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)
ASSOC_ARN=$(physical_id_of "${STATE_BODY}" "SnVpc" "AWS::VpcLattice::ServiceNetworkVpcAssociation")
SN_ARN=$(physical_id_of "${STATE_BODY}" "Sn" "AWS::VpcLattice::ServiceNetwork")
SG_ID=$(physical_id_of "${STATE_BODY}" "Sg" "AWS::EC2::SecurityGroup")
VPC_ID=$(physical_id_of "${STATE_BODY}" "Vpc" "AWS::EC2::VPC")
if [[ -z "${ASSOC_ARN}" || -z "${SN_ARN}" || -z "${SG_ID}" || -z "${VPC_ID}" ]]; then
  echo "FAIL: could not resolve the association / service network / SG / VPC from cdkd state" >&2
  exit 1
fi
GOT=$(live_sgs "${ASSOC_ARN}")
if [[ "${GOT}" != "${SG_ID}" ]]; then
  echo "FAIL: Phase 1: the association holds '${GOT}', expected '${SG_ID}'" >&2
  exit 1
fi
echo "    association holds ${SG_ID} (ok)"

echo ""
echo "==> Phase 2: remove SecurityGroupIds -- cdkd diff must block"
NEEDLE="SecurityGroupIds is removed from the template"
DIFF_OUT="$(mktemp -t lattice-8037-diff.XXXXXX)"
set +e
CDKD_TEST_REMOVAL=true ${CDKD} diff ${STACK} --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" >"${DIFF_OUT}" 2>&1
DIFF_RC=$?
set -e
if [[ "${DIFF_RC}" != "3" ]] || ! grep -qF "${NEEDLE}" "${DIFF_OUT}"; then
  # Sentinel: the blocking line's own tail. Present without the needle means
  # the wording drifted, not that the diff stopped blocking.
  if grep -qF "cdkd deploy refuses this removal before any AWS call" "${DIFF_OUT}"; then
    echo "FAIL: Phase 2: cdkd diff blocks, but its wording drifted from '${NEEDLE}'" >&2
  fi
  echo "FAIL: Phase 2: cdkd diff exited ${DIFF_RC} (expected 3) or did not name the removal:" >&2
  tail -40 "${DIFF_OUT}" >&2
  exit 1
fi
rm -f "${DIFF_OUT}"
echo "    cdkd diff exits 3 naming the removal (ok)"

echo ""
echo "==> Phase 2: remove SecurityGroupIds -- cdkd deploy must be refused"
STATE_BEFORE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)
DEPLOY_OUT="$(mktemp -t lattice-8037-deploy.XXXXXX)"
set +e
CDKD_TEST_REMOVAL=true ${CDKD} deploy ${STACK} --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" >"${DEPLOY_OUT}" 2>&1
DEPLOY_RC=$?
set -e
if [[ "${DEPLOY_RC}" == "0" ]]; then
  echo "FAIL: Phase 2: the deploy removing SecurityGroupIds succeeded; it must be refused (#8037)" >&2
  tail -40 "${DEPLOY_OUT}" >&2
  exit 1
fi
# Sentinel: the refusal's own header. Present without the needle means the
# wording drifted, not that the refusal did not happen.
if ! grep -qF "${NEEDLE}" "${DEPLOY_OUT}"; then
  if grep -qF "property removal cannot be applied" "${DEPLOY_OUT}"; then
    echo "FAIL: Phase 2: the refusal fired but its wording drifted from '${NEEDLE}'" >&2
  else
    echo "FAIL: Phase 2: the deploy failed (rc ${DEPLOY_RC}) without the #8037 refusal:" >&2
  fi
  tail -40 "${DEPLOY_OUT}" >&2
  exit 1
fi
rm -f "${DEPLOY_OUT}"
GOT=$(live_sgs "${ASSOC_ARN}")
if [[ "${GOT}" != "${SG_ID}" ]]; then
  echo "FAIL: Phase 2: the association holds '${GOT}' after the refused deploy, expected '${SG_ID}'" >&2
  exit 1
fi
STATE_AFTER=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)
if [[ "${STATE_AFTER}" != "${STATE_BEFORE}" ]]; then
  echo "FAIL: Phase 2: the refused deploy changed the state object" >&2
  exit 1
fi
echo "    deploy refused; AWS still holds ${SG_ID}; state unchanged (ok)"

echo ""
echo "==> Destroy"
env -u CDKD_TEST_REMOVAL ${CDKD} destroy ${STACK} --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" --force

echo ""
echo "==> Verify clean"
assert_gone "association ${ASSOC_ARN} still exists after destroy" \
  aws vpc-lattice get-service-network-vpc-association --region "${AWS_REGION}" \
  --service-network-vpc-association-identifier "${ASSOC_ARN}"
assert_gone "service network ${SN_ARN} still exists after destroy" \
  aws vpc-lattice get-service-network --region "${AWS_REGION}" --service-network-identifier "${SN_ARN}"
assert_gone "security group ${SG_ID} still exists after destroy" \
  aws ec2 describe-security-groups --region "${AWS_REGION}" --group-ids "${SG_ID}"
assert_gone "VPC ${VPC_ID} still exists after destroy" \
  aws ec2 describe-vpcs --region "${AWS_REGION}" --vpc-ids "${VPC_ID}"
assert_gone "state ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    association, service network, SG, VPC and state removed (ok)"

trap - EXIT INT TERM
echo ""
echo "[verify] PASS -- vpclattice-vpc-association-sg (#8037: a SecurityGroupIds removal is refused before any AWS call)"
