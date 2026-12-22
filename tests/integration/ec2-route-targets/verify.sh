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

STACK="CdkdEc2RouteTargetsExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
PL_NAME="cdkd-route-targets-pl"
PL_VERSION_PARAM="cdkd-route-targets-pl-version"
TGW_TAG="cdkd-route-targets-tgw"
unset CDKD_TGW_TAGS_ONLY
TGW_ATTACHMENT_TAG="cdkd-route-targets-tgw-attachment"
VPC_TAG="cdkd-route-targets-vpc"
VGW_TAG="cdkd-route-targets-vgw"
VGW2_TAG="cdkd-route-targets-vgw2"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" --yes >/dev/null 2>&1
  fi

  aws ssm delete-parameter --region "${REGION}" --name "${PL_VERSION_PARAM}" >/dev/null 2>&1
  # TGW attachment first: it blocks TGW and VPC deletion.
  local att_id
  att_id="$(aws ec2 describe-transit-gateway-vpc-attachments --region "${REGION}" \
    --filters "Name=tag:Name,Values=${TGW_ATTACHMENT_TAG}" "Name=state,Values=available,pending,modifying" \
    --query 'TransitGatewayVpcAttachments[0].TransitGatewayAttachmentId' --output text 2>/dev/null)"
  if [ -n "${att_id}" ] && [ "${att_id}" != "None" ]; then
    aws ec2 delete-transit-gateway-vpc-attachment --region "${REGION}" \
      --transit-gateway-attachment-id "${att_id}" >/dev/null 2>&1
    for _ in $(seq 1 30); do
      state="$(aws ec2 describe-transit-gateway-vpc-attachments --region "${REGION}" \
        --transit-gateway-attachment-ids "${att_id}" \
        --query 'TransitGatewayVpcAttachments[0].State' --output text 2>/dev/null)"
      [ "${state}" = "deleted" ] || [ -z "${state}" ] || [ "${state}" = "None" ] && break
      sleep 10
    done
  fi

  local tgw_id
  tgw_id="$(aws ec2 describe-transit-gateways --region "${REGION}" \
    --filters "Name=tag:Name,Values=${TGW_TAG}" "Name=state,Values=available,pending,modifying" \
    --query 'TransitGateways[0].TransitGatewayId' --output text 2>/dev/null)"
  if [ -n "${tgw_id}" ] && [ "${tgw_id}" != "None" ]; then
    aws ec2 delete-transit-gateway --region "${REGION}" --transit-gateway-id "${tgw_id}" >/dev/null 2>&1
  fi

  # AWS refuses DeleteVpc while a VPN gateway is attached, and DeleteVpnGateway until the async
  # detach finishes.
  local vgw_id vgw_vpc pending
  for vgw_id in $(aws ec2 describe-vpn-gateways --region "${REGION}" \
    --filters "Name=tag:Name,Values=${VGW_TAG},${VGW2_TAG}" "Name=state,Values=available,pending" \
    --query 'VpnGateways[].VpnGatewayId' --output text 2>/dev/null); do
    for vgw_vpc in $(aws ec2 describe-vpn-gateways --region "${REGION}" --vpn-gateway-ids "${vgw_id}" \
      --query 'VpnGateways[0].VpcAttachments[?contains(`["attached","attaching"]`, State)].VpcId' --output text 2>/dev/null); do
      aws ec2 detach-vpn-gateway --region "${REGION}" --vpn-gateway-id "${vgw_id}" --vpc-id "${vgw_vpc}" >/dev/null 2>&1
    done
    for _ in $(seq 1 30); do
      pending="$(aws ec2 describe-vpn-gateways --region "${REGION}" --vpn-gateway-ids "${vgw_id}" \
        --query "length(VpnGateways[0].VpcAttachments[?State!='detached'])" --output text 2>/dev/null)"
      [ "${pending}" = "0" ] || [ -z "${pending}" ] || [ "${pending}" = "None" ] && break
      sleep 10
    done
    aws ec2 delete-vpn-gateway --region "${REGION}" --vpn-gateway-id "${vgw_id}" >/dev/null 2>&1
  done

  local vpc_id
  vpc_id="$(aws ec2 describe-vpcs --region "${REGION}" \
    --filters "Name=tag:Name,Values=${VPC_TAG}" \
    --query 'Vpcs[0].VpcId' --output text 2>/dev/null)"
  if [ -n "${vpc_id}" ] && [ "${vpc_id}" != "None" ]; then
    local instance_id
    for instance_id in $(aws ec2 describe-instances --region "${REGION}" \
      --filters "Name=vpc-id,Values=${vpc_id}" "Name=tag:Name,Values=cdkd-route-targets-instance" \
        "Name=instance-state-name,Values=pending,running,stopping,stopped,shutting-down" \
      --query 'Reservations[].Instances[].InstanceId' --output text); do
      aws ec2 terminate-instances --region "${REGION}" --instance-ids "${instance_id}" >/dev/null
      aws ec2 wait instance-terminated --region "${REGION}" --instance-ids "${instance_id}"
    done
    local igw_id
    igw_id="$(aws ec2 describe-internet-gateways --region "${REGION}" \
      --filters "Name=attachment.vpc-id,Values=${vpc_id}" \
      --query 'InternetGateways[0].InternetGatewayId' --output text 2>/dev/null)"
    if [ -n "${igw_id}" ] && [ "${igw_id}" != "None" ]; then
      aws ec2 detach-internet-gateway --region "${REGION}" --internet-gateway-id "${igw_id}" --vpc-id "${vpc_id}" >/dev/null 2>&1
      aws ec2 delete-internet-gateway --region "${REGION}" --internet-gateway-id "${igw_id}" >/dev/null 2>&1
    fi
    for rtb_id in $(aws ec2 describe-route-tables --region "${REGION}" \
      --filters "Name=vpc-id,Values=${vpc_id}" \
      --query 'RouteTables[?Associations[0].Main != `true`].RouteTableId' --output text 2>/dev/null); do
      aws ec2 delete-route-table --region "${REGION}" --route-table-id "${rtb_id}" >/dev/null 2>&1
    done
    for subnet_id in $(aws ec2 describe-subnets --region "${REGION}" \
      --filters "Name=vpc-id,Values=${vpc_id}" \
      --query 'Subnets[].SubnetId' --output text 2>/dev/null); do
      aws ec2 delete-subnet --region "${REGION}" --subnet-id "${subnet_id}" >/dev/null 2>&1
    done
    aws ec2 delete-vpc --region "${REGION}" --vpc-id "${vpc_id}" >/dev/null 2>&1
  fi

  # Prefix list last: a leftover pl- route holds a DependencyViolation on it until the route table
  # is gone.
  local pl_id
  pl_id="$(aws ec2 describe-managed-prefix-lists --region "${REGION}" \
    --filters "Name=prefix-list-name,Values=${PL_NAME}" \
    --query 'PrefixLists[0].PrefixListId' --output text 2>/dev/null)"
  if [ -n "${pl_id}" ] && [ "${pl_id}" != "None" ]; then
    aws ec2 delete-managed-prefix-list --region "${REGION}" --prefix-list-id "${pl_id}" >/dev/null 2>&1
  fi

  if [ -n "${P2_CALLS:-}" ]; then
    rm -f "${P2_CALLS}"
  fi
  if [ -n "${ODB_CALLS:-}" ]; then
    rm -f "${ODB_CALLS}"
  fi
  if [ -n "${ODB_OUT:-}" ]; then
    rm -f "${ODB_OUT}"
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

attachment_type_of() {
  node "${LOCAL_DIST}" state show "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" --json 2>/dev/null \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s).state;const r=j.resources;const k=Object.keys(r).find(x=>x.startsWith(process.argv[1]));const a=(k&&r[k].attributes)||{};process.stdout.write(`${(j.outputs||{})[process.argv[2]]??"<absent>"} ${a.AttachmentType??"<absent>"}`)})' "$1" "$2"
}

# EC2 can place an unpinned subnet in a zone without t3.nano; keep one supported zone across every
# synth.
CDKD_ROUTE_TARGETS_AZ="$(aws ec2 describe-instance-type-offerings --region "${REGION}" \
  --location-type availability-zone --filters Name=instance-type,Values=t3.nano \
  --query 'sort(InstanceTypeOfferings[].Location) | [0]' --output text)"
if [[ -z "${CDKD_ROUTE_TARGETS_AZ}" || "${CDKD_ROUTE_TARGETS_AZ}" == None ]]; then
  echo "FAIL: no availability zone offers t3.nano in ${REGION}" >&2
  exit 1
fi
export CDKD_ROUTE_TARGETS_AZ
echo "==> Phase 1: deploy (prefix-list route -> IGW, CIDR route -> TGW)"
env -u CDKD_TEST_UPDATE -u CDKD_TEST_ODB_PROBE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

RTB_ID="$(aws ec2 describe-route-tables --region "${REGION}" \
  --filters "Name=tag:Name,Values=cdkd-route-targets-rtb" \
  --query 'RouteTables[0].RouteTableId' --output text)"
# --filters rejects `state`, so filter client-side; contains() because the probe lint reads `||`
# in a capture as a swallow.
PL_ID="$(aws ec2 describe-managed-prefix-lists --region "${REGION}" \
  --filters "Name=prefix-list-name,Values=${PL_NAME}" \
  --query 'PrefixLists[?contains(`["create-complete","modify-complete"]`, State)] | [0].PrefixListId' \
  --output text)"
TGW_ID="$(aws ec2 describe-transit-gateways --region "${REGION}" \
  --filters "Name=tag:Name,Values=${TGW_TAG}" "Name=state,Values=available" \
  --query 'TransitGateways[0].TransitGatewayId' --output text)"
IGW_ID="$(aws ec2 describe-internet-gateways --region "${REGION}" \
  --filters "Name=tag:Name,Values=cdkd-route-targets-igw" \
  --query 'InternetGateways[0].InternetGatewayId' --output text)"
echo "    rtb=${RTB_ID} pl=${PL_ID} tgw=${TGW_ID} igw=${IGW_ID}"
# The parameter holds `v<Version>`: SSM takes no number, so the stack prefixes it.
pl_version_reader() {
  local v
  v="$(aws ssm get-parameter --region "${REGION}" --name "${PL_VERSION_PARAM}" \
    --query Parameter.Value --output text)" || return 1
  printf '%s' "${v#v}"
}
for v in "${RTB_ID}" "${PL_ID}" "${TGW_ID}" "${IGW_ID}"; do
  if [ -z "${v}" ] || [ "${v}" = "None" ]; then
    echo "FAIL: a Phase 1 resource lookup came back empty" >&2
    exit 1
  fi
done
# Keep after the empty check: an empty PL_ID would make this read fail silently.
PL_VERSION_P1="$(aws ec2 describe-managed-prefix-lists --region "${REGION}" \
  --prefix-list-ids "${PL_ID}" --query 'PrefixLists[0].Version' --output text)"
PL_READER_P1="$(pl_version_reader)"
if [ "${PL_READER_P1}" != "${PL_VERSION_P1}" ]; then
  echo "FAIL: premise: the Version reader holds '${PL_READER_P1}', the live Version is '${PL_VERSION_P1}'" >&2
  exit 1
fi

# Bounded re-read: DescribeRouteTables is eventually consistent after CreateRoute.
PL_ROUTE_TARGET_P1=""
for _ in 1 2 3 4 5 6; do
  PL_ROUTE_TARGET_P1="$(aws ec2 describe-route-tables --region "${REGION}" --route-table-ids "${RTB_ID}" \
    --query "RouteTables[0].Routes[?DestinationPrefixListId=='${PL_ID}'].GatewayId | [0]" --output text)"
  [ "${PL_ROUTE_TARGET_P1}" = "${IGW_ID}" ] && break
  sleep 5
done
if [ "${PL_ROUTE_TARGET_P1}" != "${IGW_ID}" ]; then
  echo "FAIL: prefix-list route target expected ${IGW_ID}, got '${PL_ROUTE_TARGET_P1}'" >&2
  exit 1
fi
echo "    prefix-list route present, targeting the IGW"

TGW_ROUTE_TARGET=""
for _ in 1 2 3 4 5 6; do
  TGW_ROUTE_TARGET="$(aws ec2 describe-route-tables --region "${REGION}" --route-table-ids "${RTB_ID}" \
    --query "RouteTables[0].Routes[?DestinationCidrBlock=='10.200.0.0/16'].TransitGatewayId | [0]" --output text)"
  [ "${TGW_ROUTE_TARGET}" = "${TGW_ID}" ] && break
  sleep 5
done
if [ "${TGW_ROUTE_TARGET}" != "${TGW_ID}" ]; then
  echo "FAIL: CIDR route TransitGatewayId expected ${TGW_ID}, got '${TGW_ROUTE_TARGET}'" >&2
  exit 1
fi
echo "    TGW-target route present (10.200.0.0/16 -> ${TGW_ID})"

VPC_ID="$(aws ec2 describe-vpcs --region "${REGION}" \
  --filters "Name=tag:Name,Values=${VPC_TAG}" \
  --query 'Vpcs[0].VpcId' --output text)"
VGW_ID="$(aws ec2 describe-vpn-gateways --region "${REGION}" \
  --filters "Name=tag:Name,Values=${VGW_TAG}" "Name=state,Values=available" \
  --query 'VpnGateways[0].VpnGatewayId' --output text)"
for v in "${VPC_ID}" "${VGW_ID}"; do
  if [ -z "${v}" ] || [ "${v}" = "None" ]; then
    echo "FAIL: the VPC / VPN gateway lookup came back empty (vpc='${VPC_ID}' vgw='${VGW_ID}')" >&2
    exit 1
  fi
done
VGW_RECORD="$(node "${LOCAL_DIST}" state show "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --json 2>/dev/null \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=JSON.parse(s).state.resources;const k=Object.keys(r).find(x=>x.startsWith("VgwAttachment"));const e=k&&r[k];process.stdout.write(e?`${e.provisionedBy??"<absent>"} ${e.physicalId}`:"<missing>")})')"
if [ "${VGW_RECORD}" != "sdk ${VGW_ID}|${VPC_ID}" ]; then
  echo "FAIL: VPN gateway attachment record expected 'sdk ${VGW_ID}|${VPC_ID}', got '${VGW_RECORD}' (issue #2762)" >&2
  exit 1
fi
echo "    VPN gateway attachment provisioned by the SDK provider (${VGW_RECORD})"
VGW_ATTACH_STATE="$(aws ec2 describe-vpn-gateways --region "${REGION}" --vpn-gateway-ids "${VGW_ID}" \
  --query "VpnGateways[0].VpcAttachments[?VpcId=='${VPC_ID}'].State | [0]" --output text)"
if [ "${VGW_ATTACH_STATE}" != "attached" ]; then
  echo "FAIL: VPN gateway ${VGW_ID} attachment to ${VPC_ID} expected 'attached' after deploy, got '${VGW_ATTACH_STATE}'" >&2
  exit 1
fi
VGW_ROUTE_TARGET=""
for _ in 1 2 3 4 5 6; do
  VGW_ROUTE_TARGET="$(aws ec2 describe-route-tables --region "${REGION}" --route-table-ids "${RTB_ID}" \
    --query "RouteTables[0].Routes[?DestinationCidrBlock=='10.210.0.0/16'].GatewayId | [0]" --output text)"
  [ "${VGW_ROUTE_TARGET}" = "${VGW_ID}" ] && break
  sleep 5
done
if [ "${VGW_ROUTE_TARGET}" != "${VGW_ID}" ]; then
  echo "FAIL: VPN gateway route GatewayId expected ${VGW_ID}, got '${VGW_ROUTE_TARGET}'" >&2
  exit 1
fi
echo "    VPN gateway attached and routed (10.210.0.0/16 -> ${VGW_ID})"
IGW_ATT_TYPE="$(attachment_type_of IgwAttachment IgwAttachmentType)"
VGW_ATT_TYPE="$(attachment_type_of VgwAttachment VgwAttachmentType)"
if [ "${IGW_ATT_TYPE}" != "IGW IGW" ] || [ "${VGW_ATT_TYPE}" != "VGW VGW" ]; then
  echo "FAIL: AttachmentType (output attribute) expected 'IGW IGW' / 'VGW VGW', got '${IGW_ATT_TYPE}' / '${VGW_ATT_TYPE}' (issue #7009)" >&2
  exit 1
fi
echo "    AttachmentType resolves as CloudFormation answers it (IGW / VGW)"

PL_PHYSICAL_ID="$(node "${LOCAL_DIST}" state show "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --json 2>/dev/null \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);const r=j.state.resources;const k=Object.keys(r).find(x=>x.startsWith("PrefixListRoute"));process.stdout.write((r[k]&&r[k].physicalId)||"")})')"
case "${PL_PHYSICAL_ID}" in
  *"|pl-"*) echo "    prefix-list route physicalId keyed on the prefix list (${PL_PHYSICAL_ID})" ;;
  *)
    echo "FAIL: prefix-list route physicalId expected '<rtb>|pl-...', got '${PL_PHYSICAL_ID}'" >&2
    exit 1
    ;;
esac

echo "==> Phase 1: drift read-back (expect no drift)"
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}"
echo "    drift clean after deploy"

echo "==> Phase 1a: swap the TGW route's target to the IGW out of band, then drift --revert"
INSTANCE_ROUTE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" |
  jq -ec '.resources.InstanceRoute | select(.properties.InstanceId == .observedProperties.InstanceId
    and .properties.NetworkInterfaceId == null and .observedProperties.NetworkInterfaceId != null)
    | .observedProperties | [.InstanceId, .NetworkInterfaceId]')
instance_targets() {
  aws ec2 describe-route-tables --region "${REGION}" --route-table-ids "${RTB_ID}" \
    --query "RouteTables[0].Routes[?DestinationCidrBlock=='10.230.0.0/16'].[InstanceId,NetworkInterfaceId] | [0]" \
    --output json | jq -c .
}
[ "$(instance_targets)" = "${INSTANCE_ROUTE}" ] || { echo "FAIL: instance route not recorded"; exit 1; }
aws ec2 replace-route --region "${REGION}" --route-table-id "${RTB_ID}" \
  --destination-cidr-block 10.230.0.0/16 --gateway-id "${IGW_ID}"
[ "$(instance_targets)" = '[null,null]' ] || { echo "FAIL: instance target did not change"; exit 1; }
aws ec2 replace-route --region "${REGION}" --route-table-id "${RTB_ID}" \
  --destination-cidr-block 10.200.0.0/16 --gateway-id "${IGW_ID}"
ACL_ID=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" | jq -er '.resources.Acl.physicalId')
acl_rule() {
  aws ec2 describe-network-acls --region "${REGION}" --network-acl-ids "${ACL_ID}" |
    jq -ec '.NetworkAcls[0].Entries[] | select(.RuleNumber == 123 and .Egress == false)'
}
aws ec2 replace-network-acl-entry --region "${REGION}" --network-acl-id "${ACL_ID}" \
  --rule-number 123 --protocol -1 --rule-action deny --cli-input-json '{"Egress":false}' --ipv6-cidr-block '2001:db8::/64'
acl_rule | jq -e '.Ipv6CidrBlock == "2001:db8::/64" and .CidrBlock == null' >/dev/null
DRIFT_RC=0
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" || DRIFT_RC=$?
if [ "${DRIFT_RC}" != "1" ]; then
  echo "FAIL: cdkd drift expected exit 1 (drift) after the out-of-band target swap, got ${DRIFT_RC}" >&2
  exit 1
fi
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --revert --yes
SWAPPED_BACK="$(aws ec2 describe-route-tables --region "${REGION}" --route-table-ids "${RTB_ID}" \
  --query "RouteTables[0].Routes[?DestinationCidrBlock=='10.200.0.0/16'].[TransitGatewayId,GatewayId] | [0]" --output text)"
if [ "${SWAPPED_BACK}" != "${TGW_ID}	None" ]; then
  echo "FAIL: after drift --revert the route expected TransitGatewayId=${TGW_ID} and no GatewayId, got '${SWAPPED_BACK}' (issue #7356)" >&2
  exit 1
fi
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}"
acl_rule | jq -e '.CidrBlock == "192.0.2.0/24" and .Ipv6CidrBlock == null' >/dev/null
[ "$(instance_targets)" = "${INSTANCE_ROUTE}" ] || { echo "FAIL: instance target not restored"; exit 1; }
echo "    drift --revert restored the TGW target and IPv4 ACL rule, and drift is clean"

ROUTE_ROUTES="$(node "${LOCAL_DIST}" state show "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --json 2>/dev/null \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=JSON.parse(s).state.resources;const out=Object.keys(r).filter(k=>r[k].resourceType==="AWS::EC2::Route").sort().map(k=>`${k}=${r[k].provisionedBy??"<absent>"}`);process.stdout.write(out.join(" "))})')"
if [ "${ROUTE_ROUTES}" != "InstanceRoute=sdk PrefixListRoute=sdk TgwRoute=sdk VgwRoute=sdk" ]; then
  echo "FAIL: expected all four Route records on the SDK route, got '${ROUTE_ROUTES}'" >&2
  exit 1
fi
echo "    every Route record provisioned by the SDK provider (${ROUTE_ROUTES})"

echo "==> Phase 1b: deploy a route to a nonexistent ODB network (expected to fail)"
ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
PARTITION="$(aws sts get-caller-identity --query Arn --output text | cut -d: -f2)"
ODB_ARN="arn:${PARTITION}:odb:${REGION}:${ACCOUNT_ID}:odb-network/odbnet_cdkd5631probe"
ODB_CALLS="$(mktemp -t cdkd-route-targets-odb-calls.XXXXXX)"
ODB_OUT="$(mktemp -t cdkd-route-targets-odb-out.XXXXXX)"
# cdkd appends to the log at exit: start with no file so its existence proves the log took effect.
rm -f "${ODB_CALLS}"
if env -u CDKD_TEST_UPDATE CDKD_TEST_ODB_PROBE=true CDKD_SDK_CALL_LOG="${ODB_CALLS}" \
  node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${ODB_OUT}" 2>&1; then
  echo "FAIL: a route to the nonexistent ODB network ${ODB_ARN} deployed; AWS should have refused it (issue #5631)" >&2
  tail -40 "${ODB_OUT}" >&2
  exit 1
fi
# Two forms: the SDK route prints only the error code (no --verbose); Cloud Control relays AWS's
# message with the account masked.
ODB_ARN_RE="arn:${PARTITION}:odb:${REGION}:(${ACCOUNT_ID}|<account-id>):odb-network/odbnet_cdkd5631probe"
if ! grep -qE "OdbProbeRoute: InvalidOdbNetworkArn\.NotFound\b|odbNetworkArn ID '${ODB_ARN_RE}' does not exist" "${ODB_OUT}"; then
  echo "FAIL: the Phase 1b deploy failed, but not with EC2's rejection of the ODB network ARN (issue #5631)" >&2
  tail -40 "${ODB_OUT}" >&2
  exit 1
fi
echo "    AWS rejected the ODB network ARN: the field reached CreateRoute"
if [ ! -s "${ODB_CALLS}" ]; then
  echo "FAIL: the SDK call log ${ODB_CALLS} was not written — CDKD_SDK_CALL_LOG did not take effect" >&2
  exit 1
fi
odb_calls() { # <client.command>
  node -e 'const fs=require("fs");let n=0;for(const l of fs.readFileSync(process.argv[1],"utf8").split("\n")){if(l.trim()==="")continue;n+=JSON.parse(l).counts[process.argv[2]]??0}process.stdout.write(String(n))' "${ODB_CALLS}" "$1"
}
ODB_CREATE_ROUTE="$(odb_calls EC2Client.CreateRouteCommand)"
ODB_CC_CREATE="$(odb_calls CloudControlClient.CreateResourceCommand)"
echo "    Phase 1b calls: EC2 CreateRoute=${ODB_CREATE_ROUTE} CloudControl CreateResource=${ODB_CC_CREATE}"
# Cloud Control makes the same EC2 call, so only the call counts tell it apart from the SDK route.
if [ "${ODB_CREATE_ROUTE}" -lt 1 ] || [ "${ODB_CC_CREATE}" != "0" ]; then
  echo "FAIL: the ODB route must go through the SDK provider's CreateRoute, not Cloud Control (issue #5631)" >&2
  cat "${ODB_CALLS}" >&2
  exit 1
fi
rm -f "${ODB_CALLS}" "${ODB_OUT}"
ODB_ROUTE_LEFT="$(aws ec2 describe-route-tables --region "${REGION}" --route-table-ids "${RTB_ID}" \
  --query "length(RouteTables[0].Routes[?DestinationCidrBlock=='10.220.0.0/16'])" --output text)"
if [ "${ODB_ROUTE_LEFT}" != "0" ]; then
  echo "FAIL: a route for the ODB probe destination exists after the refused deploy (count=${ODB_ROUTE_LEFT})" >&2
  exit 1
fi
ODB_RECORD="$(node "${LOCAL_DIST}" state show "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --json 2>/dev/null \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const k=Object.keys(JSON.parse(s).state.resources);process.stdout.write(!k.some(x=>x.startsWith("PrefixListRoute"))?"unread":k.some(x=>x.startsWith("OdbProbeRoute"))?"present":"absent")})')"
if [ "${ODB_RECORD}" != "absent" ]; then
  # "unread" means state lacks PrefixListRoute, so a missing OdbProbeRoute would prove nothing.
  echo "FAIL: ODB probe route state check read '${ODB_RECORD}' (want absent)" >&2
  exit 1
fi
echo "    no ODB probe route in AWS or in state"

echo "==> Phase 2: re-deploy swapping prefix-list route target to the TGW"
assert_association_disabled() {
  local value
  value=$(aws ec2 describe-transit-gateways --region "${REGION}" --transit-gateway-ids "${TGW_ID}" \
    --query 'TransitGateways[0].Options.DefaultRouteTableAssociation' --output text) || return 1
  [ "${value}" = disable ] || { echo "FAIL: expected disabled TGW association, got ${value}"; exit 1; }
}
assert_association_disabled
if OUT=$(env -u CDKD_TEST_ODB_PROBE CDKD_TGW_TAGS_ONLY=true CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --dry-run 2>&1); then
  echo "FAIL: accepted removal leaving only TGW tags"; exit 1
fi
grep -qF 'DefaultRouteTableAssociation is removed from the template' <<<"${OUT}" || { echo "${OUT}"; exit 1; }
P2_CALLS="$(mktemp -t cdkd-route-targets-p2-calls.XXXXXX)"
# cdkd appends to the log at exit: start with no file so its existence proves the log took effect.
rm -f "${P2_CALLS}"
env -u CDKD_TEST_ODB_PROBE CDKD_SDK_CALL_LOG="${P2_CALLS}" CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

assert_association_disabled
aws ec2 describe-transit-gateways --region "${REGION}" --transit-gateway-ids "${TGW_ID}" |
  jq -e '.TransitGateways[0].Options.TransitGatewayCidrBlocks == ["10.30.0.0/24"]' >/dev/null
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" |
  jq -e '.resources.Tgw | .provisionedBy == "cc-api" and (.properties | has("DefaultRouteTableAssociation") | not)' >/dev/null
if [ ! -s "${P2_CALLS}" ]; then
  echo "FAIL: the SDK call log ${P2_CALLS} was not written — CDKD_SDK_CALL_LOG did not take effect" >&2
  exit 1
fi
p2_calls() { # <command name>
  node -e 'const fs=require("fs");let n=0;for(const l of fs.readFileSync(process.argv[1],"utf8").split("\n")){if(l.trim()==="")continue;n+=JSON.parse(l).counts["EC2Client."+process.argv[2]]??0}process.stdout.write(String(n))' "${P2_CALLS}" "$1"
}
P2_REPLACE="$(p2_calls ReplaceRouteCommand)"
P2_DELETE="$(p2_calls DeleteRouteCommand)"
P2_CREATE="$(p2_calls CreateRouteCommand)"
echo "    Phase 2 EC2 route calls: ReplaceRoute=${P2_REPLACE} DeleteRoute=${P2_DELETE} CreateRoute=${P2_CREATE}"
if [ "${P2_REPLACE}" != "1" ] || [ "${P2_DELETE}" != "0" ] || [ "${P2_CREATE}" != "0" ]; then
  echo "FAIL: the target swap must be exactly one ReplaceRoute and no DeleteRoute / CreateRoute (issue #5068)" >&2
  cat "${P2_CALLS}" >&2
  exit 1
fi
P2_VGW_DETACH="$(p2_calls DetachVpnGatewayCommand)"
P2_VGW_ATTACH="$(p2_calls AttachVpnGatewayCommand)"
echo "    Phase 2 VPN gateway calls: DetachVpnGateway=${P2_VGW_DETACH} AttachVpnGateway=${P2_VGW_ATTACH}"
if [ "${P2_VGW_DETACH}" != "1" ] || [ "${P2_VGW_ATTACH}" != "1" ]; then
  echo "FAIL: the VPN gateway swap must be exactly one DetachVpnGateway and one AttachVpnGateway (issue #5216)" >&2
  cat "${P2_CALLS}" >&2
  exit 1
fi
rm -f "${P2_CALLS}"
echo "    target swap sent one ReplaceRoute, no DeleteRoute / CreateRoute"

pl_route_entry() {
  aws ec2 describe-route-tables --region "${REGION}" --route-table-ids "${RTB_ID}" \
    --query "RouteTables[0].Routes[?DestinationPrefixListId=='${PL_ID}'] | [0]" --output json
}
route_field() { # <route entry JSON> <field>
  printf '%s' "$1" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=JSON.parse(s.trim()===""?"null":s);const v=r===null?undefined:r[process.argv[1]];process.stdout.write(v===undefined||v===null?"":String(v))})' "$2"
}
# Bounded read: EC2 describe APIs are eventually consistent.
PL_ROUTE_P2=""
for _ in 1 2 3 4 5 6; do
  PL_ROUTE_P2="$(pl_route_entry)"
  [ "$(route_field "${PL_ROUTE_P2}" TransitGatewayId)" = "${TGW_ID}" ] && break
  sleep 5
done
p2_route_fail() {
  echo "FAIL: after update, $1" >&2
  echo "    prefix-list route entry: ${PL_ROUTE_P2}" >&2
  exit 1
}
[ "$(route_field "${PL_ROUTE_P2}" TransitGatewayId)" = "${TGW_ID}" ] \
  || p2_route_fail "prefix-list route TransitGatewayId expected ${TGW_ID}"
[ -z "$(route_field "${PL_ROUTE_P2}" GatewayId)" ] \
  || p2_route_fail "prefix-list route still carries a GatewayId"
# A route rewritten by ReplaceRoute keeps Origin CreateRoute.
[ "$(route_field "${PL_ROUTE_P2}" Origin)" = "CreateRoute" ] \
  || p2_route_fail "prefix-list route Origin expected CreateRoute"
echo "    prefix-list route target swapped to the TGW"

VGW2_ID="$(aws ec2 describe-vpn-gateways --region "${REGION}" \
  --filters "Name=tag:Name,Values=${VGW2_TAG}" "Name=state,Values=available" \
  --query 'VpnGateways[0].VpnGatewayId' --output text)"
if [ -z "${VGW2_ID}" ] || [ "${VGW2_ID}" = "None" ]; then
  echo "FAIL: the Phase 2 VPN gateway lookup came back empty" >&2
  exit 1
fi
VGW_RECORD_P2="$(node "${LOCAL_DIST}" state show "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --json 2>/dev/null \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=JSON.parse(s).state.resources;const k=Object.keys(r).find(x=>x.startsWith("VgwAttachment"));const e=k&&r[k];process.stdout.write(e?`${e.provisionedBy??"<absent>"} ${e.physicalId}`:"<missing>")})')"
if [ "${VGW_RECORD_P2}" != "sdk ${VGW2_ID}|${VPC_ID}" ]; then
  echo "FAIL: after the swap, VPN gateway attachment record expected 'sdk ${VGW2_ID}|${VPC_ID}', got '${VGW_RECORD_P2}' (issue #5216)" >&2
  exit 1
fi
VGW2_STATE="$(aws ec2 describe-vpn-gateways --region "${REGION}" --vpn-gateway-ids "${VGW2_ID}" \
  --query "VpnGateways[0].VpcAttachments[?VpcId=='${VPC_ID}'].State | [0]" --output text)"
VGW1_LIVE="$(aws ec2 describe-vpn-gateways --region "${REGION}" --vpn-gateway-ids "${VGW_ID}" \
  --query "length(not_null(VpnGateways[0].VpcAttachments, \`[]\`)[?State!='detached'])" --output text)"
if [ "${VGW2_STATE}" != "attached" ] || [ "${VGW1_LIVE}" != "0" ]; then
  echo "FAIL: after the swap expected ${VGW2_ID} attached and ${VGW_ID} detached, got '${VGW2_STATE}' / ${VGW1_LIVE} live attachment(s) on the old gateway" >&2
  exit 1
fi
echo "    VPN gateway attachment swapped in place (${VGW_ID} -> ${VGW2_ID})"
VGW_ATT_TYPE_P2="$(attachment_type_of VgwAttachment VgwAttachmentType)"
if [ "${VGW_ATT_TYPE_P2}" != "VGW VGW" ]; then
  echo "FAIL: after the in-place swap, AttachmentType (output attribute) expected 'VGW VGW', got '${VGW_ATT_TYPE_P2}' (issue #7009)" >&2
  exit 1
fi

PL_VERSION_P2="$(aws ec2 describe-managed-prefix-lists --region "${REGION}" \
  --prefix-list-ids "${PL_ID}" --query 'PrefixLists[0].Version' --output text)"
PL_READER_P2="$(pl_version_reader)"
echo "    prefix list Version: phase 1 ${PL_VERSION_P1}, phase 2 ${PL_VERSION_P2}, reader ${PL_READER_P2}"
if [ "${PL_VERSION_P2}" = "${PL_VERSION_P1}" ]; then
  echo "FAIL: premise: the entries edit did not move the prefix list Version (${PL_VERSION_P1})" >&2
  exit 1
fi
if [ "${PL_READER_P2}" != "${PL_VERSION_P2}" ]; then
  echo "FAIL: the Version reader holds '${PL_READER_P2}', the live Version is '${PL_VERSION_P2}' (issue #7007)" >&2
  exit 1
fi
echo "    the prefix-list Version reader follows the in-place update"

echo "==> Phase 2: drift read-back (expect no drift)"
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}"
echo "    drift clean after update"

echo "==> Phase 3: destroy"
env -u CDKD_TEST_ODB_PROBE node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

ATT_LEFT="$(aws ec2 describe-transit-gateway-vpc-attachments --region "${REGION}" \
  --filters "Name=tag:Name,Values=${TGW_ATTACHMENT_TAG}" "Name=state,Values=available,pending,modifying,deleting" \
  --query 'length(TransitGatewayVpcAttachments)' --output text)"
if [ "${ATT_LEFT}" != "0" ]; then
  echo "FAIL: TGW attachment still present after destroy (count=${ATT_LEFT})" >&2
  exit 1
fi
TGW_LEFT="$(aws ec2 describe-transit-gateways --region "${REGION}" \
  --filters "Name=tag:Name,Values=${TGW_TAG}" "Name=state,Values=available,pending,modifying" \
  --query 'length(TransitGateways)' --output text)"
if [ "${TGW_LEFT}" != "0" ]; then
  echo "FAIL: TGW still present after destroy (count=${TGW_LEFT})" >&2
  exit 1
fi
PL_LEFT="$(aws ec2 describe-managed-prefix-lists --region "${REGION}" \
  --filters "Name=prefix-list-name,Values=${PL_NAME}" \
  --query 'length(PrefixLists)' --output text)"
if [ "${PL_LEFT}" != "0" ]; then
  echo "FAIL: prefix list still present after destroy (count=${PL_LEFT})" >&2
  exit 1
fi
VGW_LEFT="$(aws ec2 describe-vpn-gateways --region "${REGION}" \
  --filters "Name=tag:Name,Values=${VGW_TAG},${VGW2_TAG}" "Name=state,Values=available,pending" \
  --query 'length(VpnGateways)' --output text)"
if [ "${VGW_LEFT}" != "0" ]; then
  echo "FAIL: VPN gateway(s) still present after destroy (count=${VGW_LEFT})" >&2
  exit 1
fi
VPC_LEFT="$(aws ec2 describe-vpcs --region "${REGION}" \
  --filters "Name=tag:Name,Values=${VPC_TAG}" \
  --query 'length(Vpcs)' --output text)"
if [ "${VPC_LEFT}" != "0" ]; then
  echo "FAIL: VPC still present after destroy (count=${VPC_LEFT})" >&2
  exit 1
fi
echo "    TGW attachment, TGW, prefix list, VPN gateway, and VPC all gone"
assert_gone "SSM parameter ${PL_VERSION_PARAM} still exists after destroy" \
  aws ssm get-parameter --region "${REGION}" --name "${PL_VERSION_PARAM}"

assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    cdkd state removed"

echo "[verify] PASS — EC2 Route prefix-list destination + TGW target + VPN gateway attachment + OdbNetworkArn rejection probe: deploy, target-swap update, drift read-back, and destroy all verified"
