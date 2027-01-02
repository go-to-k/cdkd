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

export AWS_PAGER=""

cd "$(dirname "$0")"
# shellcheck source=../revert-identity.sh
. ../revert-identity.sh

STACK="CdkdEmrInstanceFleetsExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
CLUSTER_NAME="cdkd-integ-emr-instance-fleets"
CLEANUP_TAG_KEY="cdkd-integ"
CLEANUP_TAG_VALUE="emr-instance-fleets"
RESIZE_TIMEOUT="25"
REMOVAL_NEEDLE="(AWS::EMR::InstanceFleetConfig): property ResizeSpecifications was removed from the template and keeps its current AWS value, as CloudFormation leaves it"
REMOVAL_SENTINEL="ModifyInstanceFleet keeps a setting it is not sent"
SHARED_REMOVAL_CLAIM="(CloudFormation would reset it to its default)"
PHASE2_LOG=""
PHASE2B_LOG=""
PHASE2D_LOG=""
PHASE2E_LOG=""
CAPACITY_NEEDLE="(AWS::EMR::InstanceFleetConfig): property TargetOnDemandCapacity was removed from the template and keeps its current AWS value, as CloudFormation leaves it"
CAPACITY_RESIZE_TIMEOUT="35"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

REPO_ROOT="${PWD}/../../.."
list_instance_fleets_json() { # $1 = cluster id -> JSON array of InstanceFleets
  ( cd "${REPO_ROOT}" && REGION="${REGION}" node --input-type=module -e "
import { EMRClient, ListInstanceFleetsCommand } from '@aws-sdk/client-emr';
const client = new EMRClient({ region: process.env.REGION });
const fleets = [];
let marker;
// Follow Marker for parity with the provider's own paginated listInstanceFleets
// — a partial first page would silently satisfy the assertions below.
do {
  const res = await client.send(
    new ListInstanceFleetsCommand({ ClusterId: process.argv[1], Marker: marker })
  );
  fleets.push(...(res.InstanceFleets ?? []));
  marker = res.Marker;
} while (marker);
process.stdout.write(JSON.stringify(fleets));
" "$1" ) || return 1
}

# errexit is off inside $( ): without `|| return 1` a throttled call hides a live leftover
# cluster.
strict_active_tagged_cluster_ids() {
  local ids id tags
  ids="$(aws emr list-clusters --active --region "${REGION}" \
    --query "Clusters[?Name=='${CLUSTER_NAME}'].Id" --output text)" || return 1
  ids="$(printf '%s' "${ids}" | tr '\t' '\n' | sed '/^$/d')"
  for id in ${ids}; do
    tags="$(aws emr describe-cluster --cluster-id "${id}" --region "${REGION}" \
      --query "Cluster.Tags[?Key=='${CLEANUP_TAG_KEY}' && Value=='${CLEANUP_TAG_VALUE}']" \
      --output text)" || return 1
    if grep -q . <<<"${tags}"; then
      echo "${id}"
    fi
  done
}

active_tagged_cluster_ids() {
  strict_active_tagged_cluster_ids 2>/dev/null || true
}

strict_cluster_state() {
  aws emr describe-cluster --cluster-id "$1" --region "${REGION}" \
    --query 'Cluster.Status.State' --output text
}

# An API failure must not read as TERMINATED, or cleanup tears down the VPC under a live cluster.
wait_cluster_terminated() {
  local id="$1"
  local deadline=$((SECONDS + 1800))
  local st rc
  while [ ${SECONDS} -lt ${deadline} ]; do
    st="$(strict_cluster_state "${id}" 2>/dev/null)" && rc=0 || rc=$?
    if [ ${rc} -ne 0 ]; then
      if ! strict_active_tagged_cluster_ids 2>/dev/null | grep -qx "${id}"; then
        return 0
      fi
    elif [ "${st}" = "TERMINATED" ] || [ "${st}" = "TERMINATED_WITH_ERRORS" ]; then
      return 0
    fi
    sleep 15
  done
  return 1
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  [ -n "${PHASE2_LOG:-}" ] && rm -f "${PHASE2_LOG}"
  [ -n "${REVERT_WORK:-}" ] && rm -rf "${REVERT_WORK}"
  [ -n "${DRIFT_JSON:-}" ] && rm -f "${DRIFT_JSON}"
  [ -n "${PHASE2B_LOG:-}" ] && rm -f "${PHASE2B_LOG}"
  [ -n "${PHASE2D_LOG:-}" ] && rm -f "${PHASE2D_LOG}"
  [ -n "${PHASE2E_LOG:-}" ] && rm -f "${PHASE2E_LOG}"
  # Drop a stale lock first, or `state destroy` deletes nothing and the IAM roles leak.
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
  fi
  if [ -f "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
      --stack-region "${REGION}" --yes >/dev/null 2>&1
  fi
  # Terminate and wait before the VPC teardown: the cluster's ENIs and instances block it.
  for cid in $(active_tagged_cluster_ids); do
    echo "    terminating leftover EMR cluster ${cid}"
    aws emr modify-cluster-attributes --cluster-id "${cid}" --no-termination-protected \
      --region "${REGION}" >/dev/null 2>&1
    aws emr terminate-clusters --cluster-ids "${cid}" --region "${REGION}" >/dev/null 2>&1
    wait_cluster_terminated "${cid}"
  done
  for vpcid in $(aws ec2 describe-vpcs --region "${REGION}" \
    --filters "Name=tag:Name,Values=${STACK}/Vpc" \
    --query 'Vpcs[].VpcId' --output text 2>/dev/null); do
    echo "    deleting leftover VPC ${vpcid}"
    # EMR adds its own SGs that reference each other: revoke all rules first or delete hits
    # DependencyViolation.
    sgs="$(aws ec2 describe-security-groups --region "${REGION}" \
      --filters "Name=vpc-id,Values=${vpcid}" \
      --query "SecurityGroups[?GroupName!='default'].GroupId" --output text 2>/dev/null)"
    for sg in ${sgs}; do
      ingress="$(aws ec2 describe-security-groups --region "${REGION}" --group-ids "${sg}" \
        --query 'SecurityGroups[0].IpPermissions' --output json 2>/dev/null)"
      [ -n "${ingress}" ] && [ "${ingress}" != "[]" ] && \
        aws ec2 revoke-security-group-ingress --region "${REGION}" --group-id "${sg}" \
          --ip-permissions "${ingress}" >/dev/null 2>&1
      egress="$(aws ec2 describe-security-groups --region "${REGION}" --group-ids "${sg}" \
        --query 'SecurityGroups[0].IpPermissionsEgress' --output json 2>/dev/null)"
      [ -n "${egress}" ] && [ "${egress}" != "[]" ] && \
        aws ec2 revoke-security-group-egress --region "${REGION}" --group-id "${sg}" \
          --ip-permissions "${egress}" >/dev/null 2>&1
    done
    for sg in ${sgs}; do
      aws ec2 delete-security-group --group-id "${sg}" --region "${REGION}" >/dev/null 2>&1
    done
    for subnet in $(aws ec2 describe-subnets --region "${REGION}" \
      --filters "Name=vpc-id,Values=${vpcid}" --query 'Subnets[].SubnetId' --output text 2>/dev/null); do
      aws ec2 delete-subnet --subnet-id "${subnet}" --region "${REGION}" >/dev/null 2>&1
    done
    for rt in $(aws ec2 describe-route-tables --region "${REGION}" \
      --filters "Name=vpc-id,Values=${vpcid}" \
      --query 'RouteTables[?Associations[0].Main!=`true`].RouteTableId' --output text 2>/dev/null); do
      aws ec2 delete-route-table --route-table-id "${rt}" --region "${REGION}" >/dev/null 2>&1
    done
    for igw in $(aws ec2 describe-internet-gateways --region "${REGION}" \
      --filters "Name=attachment.vpc-id,Values=${vpcid}" \
      --query 'InternetGateways[].InternetGatewayId' --output text 2>/dev/null); do
      aws ec2 detach-internet-gateway --internet-gateway-id "${igw}" --vpc-id "${vpcid}" \
        --region "${REGION}" >/dev/null 2>&1
      aws ec2 delete-internet-gateway --internet-gateway-id "${igw}" --region "${REGION}" >/dev/null 2>&1
    done
    aws ec2 delete-vpc --vpc-id "${vpcid}" --region "${REGION}" >/dev/null 2>&1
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

state_json() {
  node "${LOCAL_DIST}" state show "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --stack-region "${REGION}" --json 2>/dev/null
}

output_value() {
  state_json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);process.stdout.write((j.state.outputs&&j.state.outputs[process.argv[1]])||"")})' "$1"
}

assert_fleet_marker() { # usage: assert_fleet_marker "<fleets json>" "<jq select expr>" "<marker>" "<label>"
  local fleets="$1" select="$2" expected="$3" label="$4" actual
  actual="$(printf '%s' "${fleets}" | jq -r --arg sel "${select}" '
    [ .[] | select(.InstanceFleetType == $sel)
          | .InstanceTypeSpecifications[]?
          | .Configurations[]? | select(.Classification == "core-site")
          | .Properties["cdkd.integ.marker"] ] | first // empty')"
  if [ "${actual}" != "${expected}" ]; then
    echo "FAIL: ${label} Configurations 'cdkd.integ.marker' is '${actual}', expected '${expected}' (issue #1383 conversion NOT reaching AWS on this path)" >&2
    echo "      raw fleets: ${fleets}" >&2
    exit 1
  fi
  echo "    ${label} per-instance-type Configurations reached AWS"
}

fleet_provisioned_ondemand() { # $1 = fleets json, $2 = fleet id
  printf '%s' "$1" | jq -r --arg fid "$2" \
    '[ .[] | select(.Id == $fid) | .ProvisionedOnDemandCapacity ] | first // empty'
}

fleet_ondemand_resize_timeout() { # $1 = fleets json, $2 = fleet id
  printf '%s' "$1" | jq -r --arg fid "$2" \
    '[ .[] | select(.Id == $fid) | .ResizeSpecifications.OnDemandResizeSpecification.TimeoutDurationMinutes ] | first // empty'
}

echo "==> Phase 1: deploy fleet-based cluster + standalone TASK fleet (this takes ~10-20 min)"
# --strict-getatt is needed: these attributes equal the physical id, so the fallback would mask a
# miss.
env -u CDKD_TEST_UPDATE -u CDKD_TEST_REMOVAL -u CDKD_TEST_CAPACITY_REMOVAL -u CDKD_TEST_CAPACITY_ROLLBACK node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --strict-getatt --yes \
  --resource-timeout AWS::EMR::Cluster=1h --resource-timeout AWS::EMR::InstanceFleetConfig=1h

CID_P1="$(output_value ClusterId)"
FID_P1="$(output_value TaskFleetId)"
FID_ATTR_P1="$(output_value TaskFleetAttrId)"
FID_ATTR2_P1="$(output_value TaskFleetAttrInstanceFleetId)"
if [ -z "${CID_P1}" ] || [ -z "${FID_P1}" ]; then
  echo "FAIL: ClusterId / TaskFleetId output missing from cdkd state after Phase 1" >&2
  exit 1
fi
echo "    cluster id: ${CID_P1}, task fleet id: ${FID_P1}"

if [ "${FID_P1}" != "${FID_ATTR_P1}" ]; then
  echo "FAIL: TaskFleet Ref '${FID_P1}' != Fn::GetAtt Id '${FID_ATTR_P1}'" >&2
  exit 1
fi
if [ "${FID_P1}" != "${FID_ATTR2_P1}" ]; then
  echo "FAIL: TaskFleet Ref '${FID_P1}' != Fn::GetAtt InstanceFleetId '${FID_ATTR2_P1}'" >&2
  exit 1
fi

STATE_P1="$(strict_cluster_state "${CID_P1}" 2>/dev/null)" && STATE_P1_RC=0 || STATE_P1_RC=$?
if [ ${STATE_P1_RC} -ne 0 ]; then
  echo "FAIL: could not read cluster ${CID_P1} state after Phase 1 (DescribeCluster failed)" >&2
  exit 1
fi
if [ "${STATE_P1}" != "WAITING" ] && [ "${STATE_P1}" != "RUNNING" ]; then
  echo "FAIL: Phase 1 expected cluster state WAITING/RUNNING, got '${STATE_P1}'" >&2
  exit 1
fi
echo "    cluster is ${STATE_P1}"

PROVISIONED_BY="$(state_json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);const r=j.state.resources;const k=Object.keys(r).find(x=>r[x].resourceType==="AWS::EMR::InstanceFleetConfig");process.stdout.write((r[k]&&r[k].provisionedBy)||"sdk")})')"
if [ "${PROVISIONED_BY}" != "sdk" ]; then
  echo "FAIL: expected EMR InstanceFleetConfig provisionedBy=sdk, got '${PROVISIONED_BY}'" >&2
  exit 1
fi
echo "    fleet routed via SDK provider (provisionedBy=sdk)"

FLEETS_P1="$(list_instance_fleets_json "${CID_P1}")"

CAP_P1="$(fleet_provisioned_ondemand "${FLEETS_P1}" "${FID_P1}")"
if [ "${CAP_P1}" != "1" ]; then
  echo "FAIL: Phase 1 expected TASK fleet ProvisionedOnDemandCapacity 1, got '${CAP_P1}'" >&2
  echo "      raw fleets: ${FLEETS_P1}" >&2
  exit 1
fi
echo "    TASK fleet provisioned at capacity 1"

TIMEOUT_P1="$(fleet_ondemand_resize_timeout "${FLEETS_P1}" "${FID_P1}")"
if [ "${TIMEOUT_P1}" != "${RESIZE_TIMEOUT}" ]; then
  echo "FAIL: Phase 1 expected TASK fleet OnDemandResizeSpecification.TimeoutDurationMinutes ${RESIZE_TIMEOUT}, got '${TIMEOUT_P1}'" >&2
  echo "      raw fleets: ${FLEETS_P1}" >&2
  exit 1
fi
echo "    TASK fleet ResizeSpecifications reached AWS (On-Demand timeout ${TIMEOUT_P1} min)"

assert_fleet_marker "${FLEETS_P1}" MASTER master-fleet "inline MASTER fleet"
assert_fleet_marker "${FLEETS_P1}" CORE core-fleet "inline CORE fleet"
assert_fleet_marker "${FLEETS_P1}" TASK task-fleet "standalone TASK fleet"
echo "    all three InstanceTypeConfigs conversion sites verified against AWS (issue #1383)"

echo "==> Phase 2: re-deploy with CDKD_TEST_UPDATE=true (resize TASK fleet 1 -> 2)"
PHASE2_LOG="$(mktemp)"
set +e
env -u CDKD_TEST_REMOVAL -u CDKD_TEST_CAPACITY_REMOVAL -u CDKD_TEST_CAPACITY_ROLLBACK CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1 | tee "${PHASE2_LOG}"
PHASE2_RC=${PIPESTATUS[0]}
set -e
if [ "${PHASE2_RC}" -ne 0 ]; then
  echo "FAIL [phase 2]: deploy exited ${PHASE2_RC}" >&2
  exit 1
fi
PHASE2_PLAIN="$(sed 's/\x1b\[[0-9;]*m//g' "${PHASE2_LOG}")"
if grep -qF "${REMOVAL_SENTINEL}" <<<"${PHASE2_PLAIN}"; then
  echo "FAIL [phase 2]: the #1160 removal warning fired on a deploy that removed no property" >&2
  exit 1
fi

FID_P2="$(output_value TaskFleetId)"
if [ "${FID_P1}" != "${FID_P2}" ]; then
  echo "FAIL: TASK fleet was REPLACED (${FID_P1} -> ${FID_P2})" >&2
  exit 1
fi
echo "    fleet identity preserved (${FID_P2}) — in-place resize"

FLEETS_P2="$(list_instance_fleets_json "${CID_P1}")"
CAP_P2="$(fleet_provisioned_ondemand "${FLEETS_P2}" "${FID_P2}")"
if [ "${CAP_P2}" != "2" ]; then
  echo "FAIL: Phase 2 expected TASK fleet ProvisionedOnDemandCapacity 2 after resize (ModifyInstanceFleet), got '${CAP_P2}'" >&2
  echo "      raw fleets: ${FLEETS_P2}" >&2
  exit 1
fi
echo "    resize reached AWS (ProvisionedOnDemandCapacity 2)"

# Before Phase 2b: drift --revert refuses a property the last deploy removed and AWS kept.
echo "==> Phase 2a: drift compares the instance fleet (clean -> out-of-band change -> restored)"
DRIFT_JSON="$(mktemp)"
fleet_drift_verdict() { # sets VERDICT (OK:clean / OK:drifted:<paths> / the failure shape) and DRIFT_RC
  set +e
  node "${LOCAL_DIST}" drift "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json > "${DRIFT_JSON}"
  DRIFT_RC=$?
  set -e
  echo "    drift exited ${DRIFT_RC}"
  VERDICT="$(node -e '
const t = process.argv[1];
let r;
try { r = JSON.parse(require("fs").readFileSync(process.argv[2], "utf8")); }
catch (e) { process.stdout.write("UNPARSEABLE"); process.exit(0); }
try {
  const rows = (k) => r.flatMap((s) => s[k] || []).filter((x) => x.type === t);
  const nc = rows("notCompared");
  if (nc.length) { process.stdout.write("NOTCOMPARED:" + nc.map((x) => x.cause).join(",")); process.exit(0); }
  if (rows("notSupported").length) { process.stdout.write("NOTSUPPORTED"); process.exit(0); }
  const drifted = rows("drifted");
  if (drifted.length === 1) {
    process.stdout.write("OK:drifted:" + drifted[0].changes.map((c) => c.path).sort().join(","));
    process.exit(0);
  }
  const counts = ["drifted", "deleted", "clean", "skipped"].map((k) => k + "=" + rows(k).length).join(",");
  process.stdout.write(rows("clean").length === 1 && drifted.length === 0 ? "OK:clean" : counts);
} catch (e) { process.stdout.write("UNEXPECTED_SHAPE"); }
' "AWS::EMR::InstanceFleetConfig" "${DRIFT_JSON}")"
}
modify_resize_timeout() { # $1 = minutes; waits until ListInstanceFleets shows it
  local i got
  aws emr modify-instance-fleet --cluster-id "${CID_P1}" --region "${REGION}" \
    --instance-fleet "{\"InstanceFleetId\":\"${FID_P2}\",\"ResizeSpecifications\":{\"OnDemandResizeSpecification\":{\"TimeoutDurationMinutes\":$1}}}"
  for i in $(seq 1 40); do
    got="$(fleet_ondemand_resize_timeout "$(list_instance_fleets_json "${CID_P1}")" "${FID_P2}")"
    [ "${got}" = "$1" ] && return 0
    sleep 15
  done
  echo "FAIL [phase 2a]: the fleet's On-Demand resize timeout never read back as $1 (last '${got}')" >&2
  exit 1
}

fleet_drift_verdict
if [ "${VERDICT}" != "OK:clean" ]; then
  rm -f "${DRIFT_JSON}"
  echo "FAIL [phase 2a]: expected the TaskFleet row clean (compared, no drift) as deployed, got '${VERDICT}' (drift rc ${DRIFT_RC}; before go-to-k/cdkd#6769 it was NOTSUPPORTED)" >&2
  exit 1
fi
echo "    instance fleet compared and clean as deployed"

OOB_TIMEOUT="$((RESIZE_TIMEOUT + 5))"
modify_resize_timeout "${OOB_TIMEOUT}"
fleet_drift_verdict
case "${VERDICT}" in
  OK:drifted:*ResizeSpecifications*) ;;
  *)
    rm -f "${DRIFT_JSON}"
    echo "FAIL [phase 2a]: expected TaskFleet drifted on ResizeSpecifications after the out-of-band timeout ${OOB_TIMEOUT}, got '${VERDICT}' (go-to-k/cdkd#6769)" >&2
    exit 1
    ;;
esac
if [ "${DRIFT_RC}" -ne 1 ]; then
  rm -f "${DRIFT_JSON}"
  echo "FAIL [phase 2a]: drift exited ${DRIFT_RC} over a drifted fleet, expected 1 (go-to-k/cdkd#6769)" >&2
  exit 1
fi
echo "    out-of-band ResizeSpecifications change reported (${VERDICT#OK:drifted:})"

REVERT_WORK="$(mktemp -d)"
revert_identity_snapshot "${REVERT_WORK}/revert-ids-before" "${STACK}" TaskFleet || exit 1
REVERT_RC=0
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --revert --yes > "${REVERT_WORK}/revert.log" 2>&1 || REVERT_RC=$?
cat "${REVERT_WORK}/revert.log"
revert_identity_verify "${REVERT_WORK}/revert-ids-before" "${REVERT_WORK}/revert-ids-after" 1 "${REVERT_WORK}/revert.log" || exit 1
rm -rf "${REVERT_WORK}"
[ "${REVERT_RC}" -eq 0 ] || { echo "FAIL [phase 2a]: drift --revert exited ${REVERT_RC} (go-to-k/cdkd#6769)" >&2; exit 1; }
for _ in $(seq 1 40); do
  [ "$(fleet_ondemand_resize_timeout "$(list_instance_fleets_json "${CID_P1}")" "${FID_P2}")" = "${RESIZE_TIMEOUT}" ] && break
  sleep 15
done
GOT_TIMEOUT="$(fleet_ondemand_resize_timeout "$(list_instance_fleets_json "${CID_P1}")" "${FID_P2}")"
[ "${GOT_TIMEOUT}" = "${RESIZE_TIMEOUT}" ] || { echo "FAIL [phase 2a]: drift --revert did not restore the resize timeout ${RESIZE_TIMEOUT} (got '${GOT_TIMEOUT}')" >&2; exit 1; }
echo "    drift --revert restored the resize timeout in place"
fleet_drift_verdict
rm -f "${DRIFT_JSON}"
if [ "${VERDICT}" != "OK:clean" ]; then
  echo "FAIL [phase 2a]: expected the TaskFleet row clean after restoring the timeout, got '${VERDICT}' (go-to-k/cdkd#6769)" >&2
  exit 1
fi
echo "    instance fleet clean again after the revert"

echo "==> Phase 2b: re-deploy with CDKD_TEST_REMOVAL=true (ResizeSpecifications dropped, TASK fleet 2 -> 1)"
PHASE2B_LOG="$(mktemp)"
set +e
env -u CDKD_TEST_CAPACITY_REMOVAL -u CDKD_TEST_CAPACITY_ROLLBACK CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1 | tee "${PHASE2B_LOG}"
PHASE2B_RC=${PIPESTATUS[0]}
set -e
if [ "${PHASE2B_RC}" -ne 0 ]; then
  echo "FAIL [phase 2b]: removing ResizeSpecifications failed the deploy (exit ${PHASE2B_RC}); cdkd must leave it in place and warn" >&2
  exit 1
fi
PHASE2B_PLAIN="$(sed 's/\x1b\[[0-9;]*m//g' "${PHASE2B_LOG}")"
if ! grep -qF "${REMOVAL_NEEDLE}" <<<"${PHASE2B_PLAIN}"; then
  if grep -qF "${REMOVAL_SENTINEL}" <<<"${PHASE2B_PLAIN}"; then
    echo "FAIL [phase 2b]: a removal warning fired but no longer reads '${REMOVAL_NEEDLE}' -- the wording drifted; update this fixture" >&2
  else
    echo "FAIL [phase 2b]: removing ResizeSpecifications produced no warning (issue #1160: the removal was dropped silently)" >&2
  fi
  exit 1
fi
# One process, not `grep | grep -q`: under pipefail an early exit SIGPIPEs the first and reads as
# no match.
if awk -v a="(AWS::EMR::InstanceFleetConfig)" -v b="${SHARED_REMOVAL_CLAIM}" 'index($0, a) && index($0, b) { f = 1 } END { exit !f }' <<<"${PHASE2B_PLAIN}"; then
  echo "FAIL [phase 2b]: the shared removal warning claimed a CloudFormation reset for the fleet; the provider must handle the removal itself" >&2
  exit 1
fi
echo "    deploy warned that ResizeSpecifications is left in place"

FID_P2B="$(output_value TaskFleetId)"
if [ "${FID_P2}" != "${FID_P2B}" ]; then
  echo "FAIL: TASK fleet was REPLACED in Phase 2b (${FID_P2} -> ${FID_P2B})" >&2
  exit 1
fi
FLEETS_P2B="$(list_instance_fleets_json "${CID_P1}")"
TIMEOUT_P2B="$(fleet_ondemand_resize_timeout "${FLEETS_P2B}" "${FID_P2B}")"
if [ "${TIMEOUT_P2B}" != "${RESIZE_TIMEOUT}" ]; then
  echo "FAIL [phase 2b]: expected the On-Demand resize timeout to stay ${RESIZE_TIMEOUT} (cdkd sends no reset), got '${TIMEOUT_P2B}'" >&2
  echo "      raw fleets: ${FLEETS_P2B}" >&2
  exit 1
fi
CAP_P2B="$(fleet_provisioned_ondemand "${FLEETS_P2B}" "${FID_P2B}")"
if [ "${CAP_P2B}" != "1" ]; then
  echo "FAIL [phase 2b]: expected the companion resize to ProvisionedOnDemandCapacity 1, got '${CAP_P2B}' (ModifyInstanceFleet did not apply)" >&2
  echo "      raw fleets: ${FLEETS_P2B}" >&2
  exit 1
fi
echo "    removal left in place (timeout ${TIMEOUT_P2B} min) beside an applied resize (capacity 1)"
fleet_drift_verdict
rm -f "${DRIFT_JSON}"
if [ "${VERDICT}" != "OK:clean" ]; then
  echo "FAIL [phase 2b]: expected the TaskFleet row clean with the removed ResizeSpecifications left in AWS, got '${VERDICT}' (go-to-k/cdkd#6769)" >&2
  exit 1
fi
echo "    drift does not report the removed property that AWS kept"

# TargetSpotCapacity stays declared, so the deploy sends ModifyInstanceFleet, which needs the
# On-Demand target too: cdkd must send the live value, not 0.
echo "==> Phase 2d: re-deploy with CDKD_TEST_CAPACITY_REMOVAL=true (TargetOnDemandCapacity dropped, resize timeout ${CAPACITY_RESIZE_TIMEOUT})"
PHASE2D_LOG="$(mktemp)"
set +e
env -u CDKD_TEST_UPDATE -u CDKD_TEST_REMOVAL -u CDKD_TEST_CAPACITY_ROLLBACK CDKD_TEST_CAPACITY_REMOVAL=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1 | tee "${PHASE2D_LOG}"
PHASE2D_RC=${PIPESTATUS[0]}
set -e
if [ "${PHASE2D_RC}" -ne 0 ]; then
  echo "FAIL [phase 2d]: removing TargetOnDemandCapacity failed the deploy (exit ${PHASE2D_RC}); cdkd must keep the live target" >&2
  exit 1
fi
PHASE2D_PLAIN="$(sed 's/\x1b\[[0-9;]*m//g' "${PHASE2D_LOG}")"
if ! grep -qF "${CAPACITY_NEEDLE}" <<<"${PHASE2D_PLAIN}"; then
  echo "FAIL [phase 2d]: the deploy did not warn '${CAPACITY_NEEDLE}' (go-to-k/cdkd#7506)" >&2
  exit 1
fi
if awk -v a="(AWS::EMR::InstanceFleetConfig)" -v b="${SHARED_REMOVAL_CLAIM}" 'index($0, a) && index($0, b) { f = 1 } END { exit !f }' <<<"${PHASE2D_PLAIN}"; then
  echo "FAIL [phase 2d]: the shared removal warning claimed a CloudFormation reset for the fleet's capacity" >&2
  exit 1
fi
echo "    deploy warned that TargetOnDemandCapacity keeps its live target"
FID_P2D="$(output_value TaskFleetId)"
if [ "${FID_P2B}" != "${FID_P2D}" ]; then
  echo "FAIL: TASK fleet was REPLACED in Phase 2d (${FID_P2B} -> ${FID_P2D})" >&2
  exit 1
fi
GOT_P2D=""
for _ in $(seq 1 40); do
  FLEETS_P2D="$(list_instance_fleets_json "${CID_P1}")"
  GOT_P2D="$(fleet_ondemand_resize_timeout "${FLEETS_P2D}" "${FID_P2D}")"
  [ "${GOT_P2D}" = "${CAPACITY_RESIZE_TIMEOUT}" ] && break
  sleep 15
done
if [ "${GOT_P2D}" != "${CAPACITY_RESIZE_TIMEOUT}" ]; then
  echo "FAIL [phase 2d]: expected the companion resize timeout ${CAPACITY_RESIZE_TIMEOUT} (ModifyInstanceFleet did not apply), got '${GOT_P2D}'" >&2
  echo "      raw fleets: ${FLEETS_P2D}" >&2
  exit 1
fi
TARGET_P2D="$(printf '%s' "${FLEETS_P2D}" | jq -r --arg fid "${FID_P2D}" \
  '[ .[] | select(.Id == $fid) | .TargetOnDemandCapacity ] | first // empty')"
if [ "${TARGET_P2D}" != "1" ]; then
  echo "FAIL [phase 2d]: the removed TargetOnDemandCapacity did not keep its live target 1, got '${TARGET_P2D}' (go-to-k/cdkd#7506: cdkd sent a reset)" >&2
  echo "      raw fleets: ${FLEETS_P2D}" >&2
  exit 1
fi
CAP_P2D="$(fleet_provisioned_ondemand "${FLEETS_P2D}" "${FID_P2D}")"
if [ "${CAP_P2D}" != "1" ]; then
  echo "FAIL [phase 2d]: expected ProvisionedOnDemandCapacity to stay 1, got '${CAP_P2D}' (go-to-k/cdkd#7506)" >&2
  echo "      raw fleets: ${FLEETS_P2D}" >&2
  exit 1
fi
echo "    TargetOnDemandCapacity kept at 1 beside an applied resize timeout (${GOT_P2D} min)"

OBS_P2D="$(state_json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const rs=JSON.parse(s).state.resources;const r=rs[Object.keys(rs).find(x=>rs[x].resourceType==="AWS::EMR::InstanceFleetConfig")]||{};process.stdout.write(String((r.observedProperties||{}).TargetOnDemandCapacity??"")+"|"+String((r.properties||{}).TargetOnDemandCapacity??""))})')"
if [ "${OBS_P2D}" != "1|" ]; then
  echo "FAIL [phase 2e premise]: expected the TaskFleet record to observe TargetOnDemandCapacity 1 and declare none (observed|declared), got '${OBS_P2D}'" >&2
  exit 1
fi
echo "==> Phase 2e: TargetOnDemandCapacity back at 2 beside a queue SQS refuses (expect a rollback)"
PHASE2E_LOG="$(mktemp)"
if env -u CDKD_TEST_UPDATE -u CDKD_TEST_REMOVAL CDKD_TEST_CAPACITY_REMOVAL=true CDKD_TEST_CAPACITY_ROLLBACK=true \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes \
  >"${PHASE2E_LOG}" 2>&1; then
  echo "FAIL [phase 2e]: the deploy with the refused queue succeeded. Tail:" >&2
  tail -30 "${PHASE2E_LOG}" >&2
  exit 1
fi
grep -iE "DoomedQueue.*(fail|error)|(fail|error).*DoomedQueue" "${PHASE2E_LOG}" >/dev/null ||
  { echo "FAIL [phase 2e]: no failure line names DoomedQueue. Tail:" >&2; tail -30 "${PHASE2E_LOG}" >&2; exit 1; }
grep -qiF "rollback completed" "${PHASE2E_LOG}" ||
  { echo "FAIL [phase 2e]: the failed deploy did not report a completed rollback. Tail:" >&2; tail -30 "${PHASE2E_LOG}" >&2; exit 1; }
# "Rollback completed" also prints when a rollback operation failed, so refuse the failure forms.
if grep -qiE "Rollback completed with [0-9]+ failed|Rollback failed" "${PHASE2E_LOG}"; then
  echo "FAIL [phase 2e]: the rollback reported failed operations. Tail:" >&2; tail -30 "${PHASE2E_LOG}" >&2; exit 1
fi
FLEETS_P2E="$(list_instance_fleets_json "${CID_P1}")"
TARGET_P2E="$(printf '%s' "${FLEETS_P2E}" | jq -r --arg fid "${FID_P2D}" \
  '[ .[] | select(.Id == $fid) | .TargetOnDemandCapacity ] | first // empty')"
if [ "${TARGET_P2E}" != "1" ]; then
  echo "FAIL [phase 2e]: the rollback must put back the pre-deploy On-Demand target 1 from the observed snapshot, got '${TARGET_P2E}' (0 = a blind reset, 2 = kept the failed deploy's value; go-to-k/cdkd#7506)" >&2
  echo "      raw fleets: ${FLEETS_P2E}" >&2
  exit 1
fi
echo "    rolled back to TargetOnDemandCapacity 1 from the observed snapshot"

echo "==> Phase 3: destroy (EMR termination takes a few minutes)"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force \
  --resource-timeout AWS::EMR::Cluster=1h

FINAL_STATE="$(strict_cluster_state "${CID_P1}" 2>/dev/null)" && FINAL_RC=0 || FINAL_RC=$?
if [ ${FINAL_RC} -ne 0 ]; then
  echo "FAIL: could not read cluster ${CID_P1} state after destroy (DescribeCluster failed)" >&2
  echo "      refusing to report PASS on an unverified termination check" >&2
  exit 1
fi
if [ "${FINAL_STATE}" != "TERMINATED" ] && [ "${FINAL_STATE}" != "TERMINATED_WITH_ERRORS" ]; then
  echo "FAIL: EMR cluster ${CID_P1} not terminated after destroy (state '${FINAL_STATE}')" >&2
  exit 1
fi
echo "    cluster ${FINAL_STATE} (fleets released with it)"

LEFTOVERS=""
LEAK_CHECK_OK=false
for attempt in 1 2 3; do
  if LEFTOVERS="$(strict_active_tagged_cluster_ids)"; then
    LEAK_CHECK_OK=true
    break
  fi
  echo "    warn: 'aws emr list-clusters --active' failed (attempt ${attempt}/3), retrying" >&2
  sleep 5
done
if [ "${LEAK_CHECK_OK}" != "true" ]; then
  echo "FAIL: could not determine whether ACTIVE EMR clusters remain (AWS API calls failed 3x)" >&2
  echo "      refusing to report PASS on an unverified leak check — check the account manually" >&2
  exit 1
fi
if [ -n "${LEFTOVERS}" ]; then
  echo "FAIL: ACTIVE EMR cluster(s) with tag ${CLEANUP_TAG_KEY}=${CLEANUP_TAG_VALUE} still exist after destroy: ${LEFTOVERS}" >&2
  exit 1
fi
echo "    no active cluster with the fixture tag remains (verified, not inferred from a failed call)"

assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    cdkd state removed"

echo "[verify] PASS — AWS::EMR::InstanceFleetConfig SDK provider: deploy + in-place resize + ResizeSpecifications removal warning + kept TargetOnDemandCapacity on removal + restored capacity on rollback + destroy, with all three InstanceTypeConfigs conversion sites verified against AWS"
