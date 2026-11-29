#!/usr/bin/env bash
# verify.sh — destroy order of VPC network attachments (go-to-k/cdkd#7208).
#
# `cdkd destroy` deletes event-driven: resources with no dependency edge between
# them may be deleted concurrently or in a new order. No other fixture covers
# the attachment shapes below, whose delete order the template only implies:
#   * AWS::EC2::EgressOnlyInternetGateway on an IPv6-enabled VPC
#     (AWS::EC2::VPCCidrBlock), deleted before the VPC
#   * AWS::EC2::VPCPeeringConnection between two VPCs
#   * AWS::EC2::TransitGatewayAttachment (VPC subnets) -> TransitGateway:
#     the TGW refuses delete while the attachment is still deleting
#   * AWS::EC2::VPCGatewayAttachment -> VPNGateway: detach before VPC delete
#
# Phases:
#   1. Deploy; assert each resource exists in AWS (ids read from state.json).
#   2. `cdkd destroy`; assert exit 0 and every resource is gone. TGW, TGW
#      attachment, peering and VGW stay readable in a `deleted` state for a
#      while, which counts as gone (polled up to ~5 min); the VPCs, the
#      egress-only IGW and the state file must be NotFound.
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

STACK="CdkdIntegDestroyNetworkGaps"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
STATE_JSON="${TMPDIR:-/tmp}/cdkd-7208-state.$$.json"
DESTROY_LOG="${TMPDIR:-/tmp}/cdkd-7208-destroy.$$.log"
CLEANED_UP=0

# Resource ids, filled from state.json after Phase 1.
VPC_A="" ; VPC_B="" ; EIGW="" ; PEERING="" ; TGW="" ; TGW_ATTACH="" ; VGW=""

cleanup() {
  if [ "${CLEANED_UP:-0}" = "1" ]; then
    return 0
  fi
  CLEANED_UP=1
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  rm -f "${STATE_JSON}" "${DESTROY_LOG}"
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  set -eu
}

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET env var is required" >&2
  exit 1
fi

if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: local binary not built at ${LOCAL_DIST} — run 'vp run build' from repo root first" >&2
  exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  npm install
fi

echo "==> Pre-run cleanup"
cleanup
CLEANED_UP=0

physical_id() { # usage: physical_id <resourceType>  (exactly one such resource)
  local ids
  ids="$(jq -r --arg t "$1" '[.resources[] | select(.resourceType == $t) | .physicalId] | join(" ")' "${STATE_JSON}")"
  if [ -z "${ids}" ] || [ "$(wc -w <<<"${ids}" | tr -d ' ')" -ne 1 ]; then
    echo "FAIL: expected exactly one $1 in state.json, got '${ids}'" >&2
    exit 1
  fi
  echo "${ids}"
}

# deleted_or_gone: poll until the resource is NotFound OR reads back in the
# `deleted` state (TGW / peering / VGW stay readable as `deleted` for a while).
# Any other probe failure hard-fails; still existing after ~5 min fails.
# usage: deleted_or_gone "<desc>" "<jmespath state query>" aws ec2 describe-... [args...]
deleted_or_gone() {
  local desc="$1" query="$2" out state i
  shift 2
  [ "${1:-}" = "aws" ] || { echo "FAIL: deleted_or_gone: probe must start with aws (got: ${1:-<empty>})" >&2; exit 1; }
  for i in $(seq 1 60); do
    if out="$("$@" --query "${query}" --output text 2>&1)"; then
      state="${out}"
      case "${state}" in
        deleted | None) echo "    ${desc}: state=${state} (gone)"; return 0 ;;
      esac
      echo "    ${desc}: state=${state}, waiting (${i}/60)"
    else
      if ! grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${out}"; then
        echo "FAIL: gone-probe undetermined ($*): ${out}" >&2
        exit 1
      fi
      echo "    ${desc}: NotFound (gone)"
      return 0
    fi
    sleep 5
  done
  echo "FAIL: ${desc} still exists after destroy (last state: ${state})" >&2
  exit 1
}

# --- Phase 1: deploy + assert every resource exists --------------------------
echo "==> Phase 1: deploy"
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${STATE_JSON}" --region "${REGION}" >/dev/null
# By logical id: the record order follows create completion, which varies.
VPC_A="$(jq -r '.resources.VpcA.physicalId // empty' "${STATE_JSON}")"
VPC_B="$(jq -r '.resources.VpcB.physicalId // empty' "${STATE_JSON}")"
if [ -z "${VPC_A}" ] || [ -z "${VPC_B}" ]; then
  echo "FAIL: expected VpcA and VpcB in state.json, got '${VPC_A}' / '${VPC_B}'" >&2
  exit 1
fi
EIGW="$(physical_id AWS::EC2::EgressOnlyInternetGateway)"
PEERING="$(physical_id AWS::EC2::VPCPeeringConnection)"
TGW="$(physical_id AWS::EC2::TransitGateway)"
TGW_ATTACH="$(physical_id AWS::EC2::TransitGatewayAttachment)"
VGW="$(physical_id AWS::EC2::VPNGateway)"
for v in "${VPC_A}" "${VPC_B}" "${EIGW}" "${PEERING}" "${TGW}" "${TGW_ATTACH}" "${VGW}"; do
  [ -n "${v}" ] || { echo "FAIL: an empty physical id was read from state.json" >&2; exit 1; }
done
echo "    vpcs=${VPC_A},${VPC_B} eigw=${EIGW} peering=${PEERING} tgw=${TGW} tgw-attach=${TGW_ATTACH} vgw=${VGW}"

# Which VPC is the TGW-attached one / VGW-attached one is read back from AWS.
TGW_ATTACH_VPC="$(aws ec2 describe-transit-gateway-vpc-attachments \
  --transit-gateway-attachment-ids "${TGW_ATTACH}" --region "${REGION}" \
  --query 'TransitGatewayVpcAttachments[0].VpcId' --output text)"
VGW_ATTACH_VPC="$(aws ec2 describe-vpn-gateways --vpn-gateway-ids "${VGW}" --region "${REGION}" \
  --query 'VpnGateways[0].VpcAttachments[?State==`attached`].VpcId | [0]' --output text)"
EIGW_VPC="$(aws ec2 describe-egress-only-internet-gateways --egress-only-internet-gateway-ids "${EIGW}" \
  --region "${REGION}" --query 'EgressOnlyInternetGateways[0].Attachments[0].VpcId' --output text)"
PEER_STATUS="$(aws ec2 describe-vpc-peering-connections --vpc-peering-connection-ids "${PEERING}" \
  --region "${REGION}" --query 'VpcPeeringConnections[0].Status.Code' --output text)"
TGW_STATE="$(aws ec2 describe-transit-gateways --transit-gateway-ids "${TGW}" --region "${REGION}" \
  --query 'TransitGateways[0].State' --output text)"
echo "    tgw-attach vpc=${TGW_ATTACH_VPC} vgw vpc=${VGW_ATTACH_VPC} eigw vpc=${EIGW_VPC} peering=${PEER_STATUS} tgw=${TGW_STATE}"
if [ "${TGW_ATTACH_VPC}" != "${VPC_A}" ] || [ "${EIGW_VPC}" != "${VPC_A}" ]; then
  echo "FAIL: TGW attachment / egress-only IGW is not on VPC A (${VPC_A})" >&2
  exit 1
fi
if [ "${VGW_ATTACH_VPC}" != "${VPC_B}" ]; then
  echo "FAIL: the VPN gateway is not attached to VPC B (${VPC_B}), got '${VGW_ATTACH_VPC}'" >&2
  exit 1
fi
case "${PEER_STATUS}" in
  active | pending-acceptance | provisioning) ;;
  *) echo "FAIL: peering connection in unexpected status '${PEER_STATUS}'" >&2; exit 1 ;;
esac
if [ "${TGW_STATE}" != "available" ]; then
  echo "FAIL: transit gateway state '${TGW_STATE}', expected available" >&2
  exit 1
fi
IPV6_ASSOC="$(aws ec2 describe-vpcs --vpc-ids "${VPC_A}" --region "${REGION}" \
  --query 'length(Vpcs[0].Ipv6CidrBlockAssociationSet[?Ipv6CidrBlockState.State==`associated`])' --output text)"
if [ "${IPV6_ASSOC}" != "1" ]; then
  echo "FAIL: VPC A has ${IPV6_ASSOC} associated IPv6 CIDR blocks, expected 1" >&2
  exit 1
fi

# --- Phase 2: destroy + assert everything is gone ----------------------------
echo "==> Phase 2: destroy"
DESTROY_RC=0
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force >"${DESTROY_LOG}" 2>&1 || DESTROY_RC=$?
cat "${DESTROY_LOG}"
if [ "${DESTROY_RC}" -ne 0 ]; then
  echo "FAIL: cdkd destroy exited ${DESTROY_RC}" >&2
  exit 1
fi
# An ordering problem shows as a refused delete that cdkd had to retry.
if grep -qiE 'DependencyViolation|has dependent|IncorrectState|ResourceInUse' "${DESTROY_LOG}"; then
  echo "NOTE: destroy hit an ordering refusal it recovered from (see log above, go-to-k/cdkd#7208)"
fi

echo "==> Phase 2b: assert every resource is gone"
deleted_or_gone "transit gateway attachment ${TGW_ATTACH}" 'TransitGatewayVpcAttachments[0].State' \
  aws ec2 describe-transit-gateway-vpc-attachments --transit-gateway-attachment-ids "${TGW_ATTACH}" --region "${REGION}"
deleted_or_gone "transit gateway ${TGW}" 'TransitGateways[0].State' \
  aws ec2 describe-transit-gateways --transit-gateway-ids "${TGW}" --region "${REGION}"
deleted_or_gone "peering connection ${PEERING}" 'VpcPeeringConnections[0].Status.Code' \
  aws ec2 describe-vpc-peering-connections --vpc-peering-connection-ids "${PEERING}" --region "${REGION}"
deleted_or_gone "vpn gateway ${VGW}" 'VpnGateways[0].State' \
  aws ec2 describe-vpn-gateways --vpn-gateway-ids "${VGW}" --region "${REGION}"
# DescribeEgressOnlyInternetGateways answers an unknown id with an EMPTY list, not
# a NotFound error (probed), so the gone-assert is the list length; a failing
# read aborts the run under `set -e` rather than reading as "gone".
EIGW_LEFT="$(aws ec2 describe-egress-only-internet-gateways --egress-only-internet-gateway-ids "${EIGW}" \
  --region "${REGION}" --query 'length(EgressOnlyInternetGateways)' --output text)"
if [ "${EIGW_LEFT}" != "0" ]; then
  echo "FAIL: egress-only IGW ${EIGW} still exists after destroy" >&2
  exit 1
fi
assert_gone "VPC ${VPC_A} still exists after destroy" aws ec2 describe-vpcs --vpc-ids "${VPC_A}" --region "${REGION}"
assert_gone "VPC ${VPC_B} still exists after destroy" aws ec2 describe-vpcs --vpc-ids "${VPC_B}" --region "${REGION}"
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

trap - EXIT INT TERM
cleanup
echo "[verify] PASS — egress-only IGW, peering, TGW attachment and VGW attachment all destroyed (exit 0) and gone"
