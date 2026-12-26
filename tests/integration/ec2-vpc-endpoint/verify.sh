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

STACK="CdkdEc2VpcEndpointExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
DRIFT_JSON="${TMPDIR:-/tmp}/cdkd-vpce-drift.$$.json"
PARAM_NAME="/cdkd-integ/${STACK}/endpoint-network"

state_field() { # $1 = jq path under the state document
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r "$1 // empty"
}
endpoint_ids() { # -> "<interface id> <gateway id>" from the state outputs
  local doc
  doc="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)" || return 1
  jq -r '"\(.outputs.InterfaceEndpointId // "None") \(.outputs.GatewayEndpointId // "None")"' <<<"${doc}"
}
endpoint_field() { # $1 = id, $2 = JMESPath under the endpoint
  aws ec2 describe-vpc-endpoints --vpc-endpoint-ids "$1" --region "${REGION}" \
    --query "VpcEndpoints[0].$2" --output text || return 1
}
wait_available() { # $1 = id; bounded at ~5 min
  local state
  for _ in $(seq 1 100); do
    state="$(endpoint_field "$1" State)" || return 1
    [ "${state}" = "available" ] && return 0
    sleep 3
  done
  echo "FAIL: endpoint $1 is still '${state}' after ~5 min" >&2
  exit 1
}
check_network_param() { # $1 = interface id, $2 = expected interface count
  local enis first want got count
  enis="$(aws ec2 describe-vpc-endpoints --vpc-endpoint-ids "$1" --region "${REGION}" --output json \
    | jq -r '.VpcEndpoints[0].NetworkInterfaceIds | sort | join(",")')" || return 1
  first="$(aws ec2 describe-vpc-endpoints --vpc-endpoint-ids "$1" --region "${REGION}" --output json \
    | jq -r '.VpcEndpoints[0].DnsEntries[0] | "\(.HostedZoneId):\(.DnsName)"')" || return 1
  got="$(aws ssm get-parameter --name "${PARAM_NAME}" --region "${REGION}" \
    --query Parameter.Value --output text)" || return 1
  # The parameter keeps EC2's interface order: sort it like the live side.
  got="$(printf '%s' "${got%%|*}" | tr ',' '\n' | sort | paste -sd, -)|${got#*|}"
  want="${enis}|${first}"
  count="$(printf '%s' "${enis}" | tr ',' '\n' | grep -c . || true)"
  if [ "${got}" != "${want}" ] || [ "${count}" != "$2" ]; then
    echo "FAIL: parameter is '${got}', the endpoint reports '${want}' (expected $2 interfaces)" >&2
    exit 1
  fi
}

DEPLOY_PID=""
INTERRUPT_LOG=""
stack_vpc_id() { # -> the id of this stack's VPC, or "None"
  aws ec2 describe-vpcs --region "${REGION}" \
    --filters "Name=tag:Name,Values=${STACK}/Vpc" --query 'Vpcs[0].VpcId' --output text
}
stack_iface_ids() { # $1 = VPC id -> ids of its live Interface endpoints
  aws ec2 describe-vpc-endpoints --region "${REGION}" \
    --filters "Name=vpc-id,Values=$1" "Name=vpc-endpoint-type,Values=Interface" \
    --query 'VpcEndpoints[?!contains(`["deleting","deleted"]`, State)].VpcEndpointId' --output text
}

CLEANED_UP=0
JOURNALED_ID=""
cleanup() {
  if [ "${CLEANED_UP:-0}" = "1" ]; then
    return 0
  fi
  CLEANED_UP=1
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  rm -f "${DRIFT_JSON}"
  [ -n "${INTERRUPT_LOG}" ] && rm -f "${INTERRUPT_LOG}"
  if [ -n "${DEPLOY_PID}" ] && kill -0 "${DEPLOY_PID}" 2>/dev/null; then
    kill -KILL "${DEPLOY_PID}" 2>/dev/null
    wait "${DEPLOY_PID}" 2>/dev/null
  fi
  # The interrupted create's endpoint would hold the VPC if the destroy under test left it.
  case "${JOURNALED_ID:-}" in
    vpce-?*) aws ec2 delete-vpc-endpoints --vpc-endpoint-ids "${JOURNALED_ID}" --region "${REGION}" >/dev/null 2>&1 ;;
  esac
  if [ -f "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force >/dev/null 2>&1
  fi
  aws ssm delete-parameter --name "${PARAM_NAME}" --region "${REGION}" >/dev/null 2>&1
  if [ -f "${LOCAL_DIST}" ]; then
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

echo "==> Phase 1: deploy (default wait mode)"
T0="$(date +%s)"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
DEPLOY_SECS=$(( $(date +%s) - T0 ))

read -r IFACE_ID GW_ID <<<"$(endpoint_ids)"
case "${IFACE_ID}/${GW_ID}" in
  vpce-?*/vpce-?*) ;;
  *) echo "FAIL: endpoint ids from the outputs are '${IFACE_ID}' / '${GW_ID}'" >&2; exit 1 ;;
esac
for id in StsEndpoint S3Endpoint; do
  BY="$(state_field ".resources.${id}.provisionedBy")"
  if [ "${BY}" != "sdk" ]; then
    echo "FAIL: ${id} provisionedBy is '${BY:-<absent>}', expected 'sdk'" >&2
    exit 1
  fi
done
SHAPE="$(endpoint_field "${IFACE_ID}" 'join(`/`, [State, to_string(PrivateDnsEnabled), to_string(length(SubnetIds))])')"
if [ "${SHAPE}" != "available/false/1" ]; then
  echo "FAIL: Interface endpoint state/privateDns/subnets is '${SHAPE}', expected available/false/1" >&2
  exit 1
fi
if [ "$(endpoint_field "${GW_ID}" State)" != "available" ]; then
  echo "FAIL: Gateway endpoint is '$(endpoint_field "${GW_ID}" State)', expected available" >&2
  exit 1
fi
if [ "$(endpoint_field "${IFACE_ID}" "Tags[?Key=='cdkd-integ'].Value | [0]")" != "base" ]; then
  echo "FAIL: Interface endpoint tag is not 'base'" >&2
  exit 1
fi
check_network_param "${IFACE_ID}" 1
echo "    Interface ${IFACE_ID} + Gateway ${GW_ID} available (deploy took ${DEPLOY_SECS}s)"

echo "==> Phase 2: cdkd drift reports both endpoints clean"
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --json >"${DRIFT_JSON}" 2>/dev/null || true
if [ "$(jq -r 'if type == "array" and length > 0 then "yes" else "no" end' "${DRIFT_JSON}" 2>/dev/null)" != "yes" ]; then
  echo "FAIL: cdkd drift --json produced no stack report:" >&2
  cat "${DRIFT_JSON}" >&2
  exit 1
fi
vpce_count() { # $1 = bucket (clean|drifted|notSupported)
  jq --arg b "$1" '[.[][$b][] | select(.type == "AWS::EC2::VPCEndpoint")] | length' "${DRIFT_JSON}"
}
if [ "$(vpce_count drifted)" != "0" ] || [ "$(vpce_count notSupported)" != "0" ] || [ "$(vpce_count clean)" != "2" ]; then
  echo "FAIL: expected both endpoints CLEAN; drifted=$(vpce_count drifted) unknown=$(vpce_count notSupported) clean=$(vpce_count clean)" >&2
  jq '[.[] | {drifted, notSupported}]' "${DRIFT_JSON}" >&2
  exit 1
fi
echo "    both endpoints CLEAN"

echo "==> Phase 3: second subnet, private DNS on, new policies + tag (--no-wait)"
T0="$(date +%s)"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --no-wait
UPDATE_SECS=$(( $(date +%s) - T0 ))
if [ "$(endpoint_ids)" != "${IFACE_ID} ${GW_ID}" ]; then
  echo "FAIL: an endpoint was REPLACED (${IFACE_ID} ${GW_ID} -> $(endpoint_ids))" >&2
  exit 1
fi
wait_available "${IFACE_ID}"
SHAPE="$(endpoint_field "${IFACE_ID}" 'join(`/`, [to_string(PrivateDnsEnabled), to_string(length(SubnetIds))])')"
if [ "${SHAPE}" != "true/2" ]; then
  echo "FAIL: Interface endpoint privateDns/subnets is '${SHAPE}' after the update, expected true/2" >&2
  exit 1
fi
if ! endpoint_field "${IFACE_ID}" PolicyDocument | grep -q 'sts:GetCallerIdentity'; then
  echo "FAIL: Interface endpoint policy was not narrowed to sts:GetCallerIdentity" >&2
  exit 1
fi
if ! endpoint_field "${GW_ID}" PolicyDocument | grep -q 's3:GetObject'; then
  echo "FAIL: Gateway endpoint policy was not set to s3:GetObject" >&2
  exit 1
fi
if [ "$(endpoint_field "${IFACE_ID}" "Tags[?Key=='cdkd-integ'].Value | [0]")" != "updated" ]; then
  echo "FAIL: Interface endpoint tag is not 'updated'" >&2
  exit 1
fi
check_network_param "${IFACE_ID}" 2
echo "    updated in place (update took ${UPDATE_SECS}s)"

echo "==> Phase 3a: remove the second subnet, then add it back while EC2 still applies the removal (--no-wait)"
CDKD_TEST_UPDATE=true CDKD_TEST_ONE_SUBNET=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --no-wait
if [ "$(endpoint_field "${IFACE_ID}" State)" != "pending" ]; then
  echo "FAIL: the endpoint already left pending; the arm needs the removal in progress (premise)" >&2
  exit 1
fi
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --no-wait
wait_available "${IFACE_ID}"
SUBNETS="$(endpoint_field "${IFACE_ID}" 'length(SubnetIds)')"
if [ "${SUBNETS}" != "2" ]; then
  echo "FAIL: the Interface endpoint has ${SUBNETS} subnet(s) after the second one was added back, expected 2" >&2
  exit 1
fi
check_network_param "${IFACE_ID}" 2
echo "    the subnet added back is there"

echo "==> Phase 3b: drop PrivateDnsEnabled, tag 'removed' (CloudFormation keeps private DNS on)"
CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" synth --region "${REGION}" >/dev/null
TEMPLATE="cdk.out/${STACK}.template.json"
DECLARED="$(jq -r '[.Resources[] | select(.Type == "AWS::EC2::VPCEndpoint" and .Properties.VpcEndpointType == "Interface") | .Properties | has("PrivateDnsEnabled")] | map(tostring) | join(",")' "${TEMPLATE}")"
if [ "${DECLARED}" != "false" ]; then
  echo "FAIL: the removal template's Interface endpoint declares PrivateDnsEnabled ('${DECLARED}', expected 'false')" >&2
  exit 1
fi
T0="$(date +%s)"
CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
REMOVAL_SECS=$(( $(date +%s) - T0 ))
if [ "$(endpoint_ids)" != "${IFACE_ID} ${GW_ID}" ]; then
  echo "FAIL: an endpoint was REPLACED by the removal (${IFACE_ID} ${GW_ID} -> $(endpoint_ids))" >&2
  exit 1
fi
wait_available "${IFACE_ID}"
if [ "$(endpoint_field "${IFACE_ID}" "Tags[?Key=='cdkd-integ'].Value | [0]")" != "removed" ]; then
  echo "FAIL: Interface endpoint tag is not 'removed': the removal deploy did not update it" >&2
  exit 1
fi
PRIVATE_DNS="$(endpoint_field "${IFACE_ID}" 'to_string(PrivateDnsEnabled)')"
if [ "${PRIVATE_DNS}" != "true" ]; then
  echo "FAIL: Interface endpoint PrivateDnsEnabled is '${PRIVATE_DNS}' after removing it from the template; CloudFormation keeps 'true' (go-to-k/cdkd#7538)" >&2
  exit 1
fi
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --json >"${DRIFT_JSON}" 2>/dev/null || true
if [ "$(vpce_count drifted)" != "0" ] || [ "$(vpce_count notSupported)" != "0" ] || [ "$(vpce_count clean)" != "2" ]; then
  echo "FAIL: expected both endpoints CLEAN after the removal; drifted=$(vpce_count drifted) unknown=$(vpce_count notSupported) clean=$(vpce_count clean)" >&2
  jq '[.[] | {drifted, notSupported}]' "${DRIFT_JSON}" >&2
  exit 1
fi
echo "    private DNS kept on, both endpoints CLEAN (removal took ${REMOVAL_SECS}s)"

echo "==> Phase 4: destroy"
VPC_ID="$(endpoint_field "${IFACE_ID}" VpcId)"
T0="$(date +%s)"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
DESTROY_SECS=$(( $(date +%s) - T0 ))
# A deleted endpoint stays describable for up to a minute in state `deleted`: poll, and accept
# `deleted`.
assert_endpoint_gone() { # usage: assert_endpoint_gone <id> <label>
  local attempt state
  for attempt in $(seq 1 24); do
    # One listing, not a probe and then a read: the endpoint can vanish between the two.
    state="$(aws ec2 describe-vpc-endpoints --region "${REGION}" \
      --filters "Name=vpc-endpoint-id,Values=$1" \
      --query 'VpcEndpoints[0].State' --output text)" || return 1
    [ "${state}" != "None" ] || return 0
    case "${state}" in deleted | Deleted) return 0 ;; esac
    echo "    $2 endpoint $1 is ${state} (attempt ${attempt}/24)"
    sleep 5
  done
  echo "FAIL: $2 endpoint $1 still exists after destroy (state ${state})" >&2
  exit 1
}
assert_endpoint_gone "${IFACE_ID}" Interface
assert_endpoint_gone "${GW_ID}" Gateway
assert_gone "VPC ${VPC_ID} still exists after destroy" \
  aws ec2 describe-vpcs --vpc-ids "${VPC_ID}" --region "${REGION}"
assert_gone "parameter ${PARAM_NAME} still exists after destroy" \
  aws ssm get-parameter --name "${PARAM_NAME}" --region "${REGION}"
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    destroyed (destroy took ${DESTROY_SECS}s)"

echo "==> Phase 5: re-deploy under --no-wait"
T0="$(date +%s)"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --no-wait
NOWAIT_SECS=$(( $(date +%s) - T0 ))
read -r IFACE_ID GW_ID <<<"$(endpoint_ids)"
case "${IFACE_ID}" in
  vpce-?*) ;;
  *) echo "FAIL: no Interface endpoint id after the --no-wait deploy ('${IFACE_ID}')" >&2; exit 1 ;;
esac
NOWAIT_STATE="$(endpoint_field "${IFACE_ID}" State)"
if [ "${NOWAIT_STATE}" != "pending" ]; then
  echo "FAIL: the --no-wait deploy returned with the Interface endpoint '${NOWAIT_STATE}', expected pending (did the create wait?)" >&2
  exit 1
fi
wait_available "${IFACE_ID}"
check_network_param "${IFACE_ID}" 1
echo "    --no-wait deploy returned with the Interface endpoint '${NOWAIT_STATE}' (took ${NOWAIT_SECS}s)"

T0="$(date +%s)"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
DESTROY2_SECS=$(( $(date +%s) - T0 ))
assert_endpoint_gone "${IFACE_ID}" "Second Interface"
assert_gone "state file ${STATE_KEY} still exists after the second destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

# go-to-k/cdkd#8967, go-to-k/cdkd#8968: Ctrl-C while the Interface endpoint is being created leaves it
# in the rollback journal only. Each command cdkd prints then has to deal with it.
interrupt_during_endpoint_create() { # sets LEFT_VPC and LEFT_ID
  local rc=0 journal recorded
  INTERRUPT_LOG="$(mktemp)"
  CDKD_TEST_PRIVATE_DNS=true node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${INTERRUPT_LOG}" 2>&1 &
  DEPLOY_PID=$!
  LEFT_VPC=""
  LEFT_ID=""
  for _ in $(seq 1 120); do
    kill -0 "${DEPLOY_PID}" 2>/dev/null || break
    [ -n "${LEFT_VPC}" ] || LEFT_VPC="$(stack_vpc_id)" || exit 1
    case "${LEFT_VPC}" in
      vpc-?*) LEFT_ID="$(stack_iface_ids "${LEFT_VPC}")" || exit 1 ;;
      *) LEFT_VPC="" ;;
    esac
    case "${LEFT_ID}" in vpce-?*) break ;; esac
    sleep 1
  done
  case "${LEFT_ID}" in
    vpce-?*) ;;
    *) echo "FAIL: no Interface endpoint appeared to interrupt" >&2; cat "${INTERRUPT_LOG}" >&2; exit 1 ;;
  esac
  sleep 2
  kill -INT "${DEPLOY_PID}"
  wait "${DEPLOY_PID}" || rc=$?
  DEPLOY_PID=""
  if [ "${rc}" = "0" ]; then
    echo "FAIL: the deploy finished before the interrupt" >&2
    exit 1
  fi
  journal="$(aws s3 cp "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/rollback-journal.json" -)" || exit 1
  if ! jq -e --arg id "${LEFT_ID}" \
    '[.segments[].failedOperations[]? | select(.physicalId == $id and .physicalIdRecoveredFromError == true)] | length == 1' \
    <<<"${journal}" >/dev/null; then
    echo "FAIL: the rollback journal does not record ${LEFT_ID}" >&2
    exit 1
  fi
  JOURNALED_ID="${LEFT_ID}"
  recorded="$(state_field '.resources.StsEndpoint.physicalId')" || exit 1
  if [ -n "${recorded}" ]; then
    echo "FAIL: the interrupted endpoint is in the state record: nothing to test" >&2
    exit 1
  fi
  rm -f "${INTERRUPT_LOG}"
  INTERRUPT_LOG=""
  echo "    interrupted (rc ${rc}); ${LEFT_ID} is in the journal only"
}

echo "==> Phase 6: Ctrl-C during the endpoint's create, then deploy again"
interrupt_during_endpoint_create
FIRST_ID="${LEFT_ID}"
REDEPLOY_LOG="$(mktemp)"
CDKD_TEST_PRIVATE_DNS=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1 | tee "${REDEPLOY_LOG}"
if ! grep -q "AWS refused to create" "${REDEPLOY_LOG}"; then
  echo "FAIL: the second deploy never reported the refused create (log: ${REDEPLOY_LOG})" >&2
  exit 1
fi
rm -f "${REDEPLOY_LOG}"
read -r IFACE_ID GW_ID <<<"$(endpoint_ids)"
if [ "${IFACE_ID}" = "${FIRST_ID}" ] || [ "$(endpoint_field "${IFACE_ID}" State)" != "available" ]; then
  echo "FAIL: the second deploy recorded '${IFACE_ID}' (interrupted one: ${FIRST_ID})" >&2
  exit 1
fi
assert_endpoint_gone "${FIRST_ID}" "Interrupted Interface"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "VPC ${LEFT_VPC} still exists after destroy" \
  aws ec2 describe-vpcs --vpc-ids "${LEFT_VPC}" --region "${REGION}"

echo "==> Phase 7: Ctrl-C during the endpoint's create, then destroy"
interrupt_during_endpoint_create
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_endpoint_gone "${LEFT_ID}" "Interrupted Interface"
assert_gone "VPC ${LEFT_VPC} still exists after destroy" \
  aws ec2 describe-vpcs --vpc-ids "${LEFT_VPC}" --region "${REGION}"

echo "==> Phase 8: Ctrl-C during the endpoint's create, then rollback"
interrupt_during_endpoint_create
node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_endpoint_gone "${LEFT_ID}" "Interrupted Interface"
assert_gone "VPC ${LEFT_VPC} still exists after rollback" \
  aws ec2 describe-vpcs --vpc-ids "${LEFT_VPC}" --region "${REGION}"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "state file ${STATE_KEY} still exists after the last destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

trap - EXIT INT TERM
rm -f "${DRIFT_JSON}"
echo "[verify] PASS — VPC endpoints deployed (${DEPLOY_SECS}s), drift-clean, updated in place under --no-wait (${UPDATE_SECS}s), PrivateDnsEnabled removal kept (${REMOVAL_SECS}s), destroyed (${DESTROY_SECS}s), re-deployed under --no-wait (${NOWAIT_SECS}s, endpoint ${NOWAIT_STATE} at return), destroyed (${DESTROY2_SECS}s), an interrupted create settled by deploy, destroy and rollback"
