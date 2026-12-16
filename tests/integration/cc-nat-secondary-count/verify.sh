#!/usr/bin/env bash
# go-to-k/cdkd#8336: restore a secondary count without also assigning the historical IPs.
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
. ../revert-identity.sh
export CDKD_INTEG_RUN_ID="$(openssl rand -hex 8)"
STACK="CdkdCcNatSecondaryCountExample-${CDKD_INTEG_RUN_ID}"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="$(cd ../../../dist && pwd)/cli.js"
[ -n "${STATE_BUCKET:-}" ] || { echo "FAIL: STATE_BUCKET is required" >&2; exit 1; }
[ -f "${LOCAL_DIST}" ] || { echo "FAIL: run vp run build first" >&2; exit 1; }
WORK=""

# The gateways, subnets and VPC have generated IDs. Preserve the state on a
# failed cleanup so a gateway still deleting can be retried by ID.
cleanup() {
  (
    set +eu
    if node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes; then
      aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}"
      aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" --region "${REGION}"
    fi
    if [ -n "${WORK}" ]; then rm -rf "${WORK}"; fi
  )
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM
cleanup
WORK="$(mktemp -d)"

nat_record() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" --only-show-errors |
    jq -e '.resources.Nat | select(.provisionedBy == "cc-api" and (.properties | has("SecondaryPrivateIpAddresses") | not))'
}

# Wait for the released address to leave the list, even after the gateway
# itself is available. Do not count an unassigning or failed entry as stable.
PRIMARY=""
wait_addresses() {
  local n id="${2:-${NAT}}" primary="${3:-${PRIMARY}}"
  for n in $(seq 1 60); do
    GW=$(aws ec2 describe-nat-gateways --region "${REGION}" --nat-gateway-ids "${id}" \
      --query 'NatGateways[0]' --output json) || return 1
    if jq -e --arg id "${id}" --arg primary "${primary}" --argjson count "$1" '
      .NatGatewayId == $id and .State == "available" and .ConnectivityType == "private" and
      (.NatGatewayAddresses |
        length == ($count + 1) and
        all(.[]; (.Status // "succeeded") == "succeeded" and (.PrivateIp | type == "string")) and
        ([.[] | select(.IsPrimary == true) | .PrivateIp] | length == 1 and ($primary == "" or .[0] == $primary)) and
        ([.[] | select(.IsPrimary == false)] | length == $count))
    ' <<<"${GW}" >/dev/null; then
      echo "[verify] ${id} has $1 secondary private IPs"
      return
    fi
    sleep 5
  done
  echo "FAIL: expected ${id} with primary ${primary} and $1 secondary addresses: ${GW}" >&2
  exit 1
}

env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
NAT=$(nat_record | jq -er 'select(.properties.SecondaryPrivateIpAddressCount == 1) | .physicalId | select(startswith("nat-"))')
wait_addresses 1
PRIMARY=$(jq -er '.NatGatewayAddresses[] | select(.IsPrimary == true) | .PrivateIp' <<<"${GW}")

CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
nat_record | jq -e --arg id "${NAT}" '
  .physicalId == $id and .properties.SecondaryPrivateIpAddressCount == 2 and
  .observedProperties.SecondaryPrivateIpAddressCount == 2 and
  (.observedProperties.SecondaryPrivateIpAddresses | length) == 2
' >/dev/null || { echo "FAIL: expected the same gateway and a readback with both fields" >&2; exit 1; }
wait_addresses 2
RELEASE=$(jq -er '[.NatGatewayAddresses[] | select(.IsPrimary == false)][0].PrivateIp' <<<"${GW}")
aws ec2 unassign-private-nat-gateway-address --region "${REGION}" --nat-gateway-id "${NAT}" \
  --private-ip-addresses "${RELEASE}" --max-drain-duration-seconds 5 >/dev/null
wait_addresses 1

RC=0
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json >"${WORK}/drift.json" || RC=$?
if [ "${RC}" -ne 1 ] || ! jq -e '
  [.[].drifted[] | {logicalId, changes}] == [{logicalId: "Nat", changes: [
    {path: "SecondaryPrivateIpAddressCount", stateValue: 2, awsValue: 1}
  ]}]
' "${WORK}/drift.json" >/dev/null; then
  echo "FAIL: expected only the secondary count to drift" >&2
  cat "${WORK}/drift.json" >&2
  exit 1
fi

revert_identity_snapshot "${WORK}/before" "${STACK}" Nat
RC=0
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --revert --yes >"${WORK}/revert.log" 2>&1 || RC=$?
revert_identity_verify "${WORK}/before" "${WORK}/after" 1 "${WORK}/revert.log"
cat "${WORK}/revert.log"
[ "${RC}" -eq 0 ] || { echo "FAIL: revert exited ${RC}" >&2; exit 1; }
wait_addresses 2
sleep 5
wait_addresses 2
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json >"${WORK}/after.json" || {
  cat "${WORK}/after.json" >&2; exit 1;
}
jq -e '[.[].clean[] | select(.logicalId == "Nat")] | length == 1' "${WORK}/after.json" >/dev/null || {
  echo "FAIL: the NAT gateway did not compare clean" >&2; cat "${WORK}/after.json" >&2; exit 1;
}

# The last address can have a different read shape. Accept zero, reload
# state, then check that the next out-of-band allocation is still visible.
NAMED=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" --only-show-errors |
  jq -er '.resources.Named | select(.provisionedBy == "cc-api" and .properties.SecondaryPrivateIpAddresses == ["10.33.1.20"]) | .physicalId')
wait_addresses 1 "${NAMED}" 10.33.1.10
aws ec2 unassign-private-nat-gateway-address --region "${REGION}" --nat-gateway-id "${NAMED}" \
  --private-ip-addresses 10.33.1.20 --max-drain-duration-seconds 5 >/dev/null
wait_addresses 0 "${NAMED}" 10.33.1.10
wait_addresses 2
FIRST=$(jq -er '[.NatGatewayAddresses[] | select(.IsPrimary == false)][0].PrivateIp' <<<"${GW}")
SECOND=$(jq -er '[.NatGatewayAddresses[] | select(.IsPrimary == false)][1].PrivateIp' <<<"${GW}")
aws ec2 unassign-private-nat-gateway-address --region "${REGION}" --nat-gateway-id "${NAT}" \
  --private-ip-addresses "${FIRST}" "${SECOND}" --max-drain-duration-seconds 5 >/dev/null
wait_addresses 0
aws cloudcontrol get-resource --region "${REGION}" --type-name AWS::EC2::NatGateway --identifier "${NAT}" \
  --output json | jq -ce '.ResourceDescription.Properties | fromjson |
    {count: .SecondaryPrivateIpAddressCount, addresses: .SecondaryPrivateIpAddresses,
     countPresent: has("SecondaryPrivateIpAddressCount"), addressesPresent: has("SecondaryPrivateIpAddresses")}'
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --accept --yes
nat_record | jq -e --arg id "${NAT}" '
  .physicalId == $id and .observedProperties.SecondaryPrivateIpAddressCount == 0
' >/dev/null || { echo "FAIL: the accepted zero was not recorded" >&2; exit 1; }
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" --only-show-errors |
  jq -e --arg id "${NAMED}" '.resources.Named | .physicalId == $id and .observedProperties.SecondaryPrivateIpAddresses == []' >/dev/null
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}"
aws ec2 assign-private-nat-gateway-address --region "${REGION}" --nat-gateway-id "${NAT}" \
  --private-ip-address-count 1 >/dev/null
wait_addresses 1
aws ec2 assign-private-nat-gateway-address --region "${REGION}" --nat-gateway-id "${NAMED}" \
  --private-ip-addresses 10.33.1.21 >/dev/null
wait_addresses 1 "${NAMED}" 10.33.1.10
RC=0
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json >"${WORK}/again.json" || RC=$?
[ "${RC}" -eq 1 ] && jq -e '
  ([.[].drifted[] | {logicalId, changes}] | sort_by(.logicalId)) == [
    {logicalId: "Named", changes: [
      {path: "SecondaryPrivateIpAddresses", stateValue: [], awsValue: ["10.33.1.21"]}
    ]},
    {logicalId: "Nat", changes: [
      {path: "SecondaryPrivateIpAddressCount", stateValue: 0, awsValue: 1}
    ]}
  ]
' "${WORK}/again.json" >/dev/null || {
  echo "FAIL: new assignment did not drift from the accepted zero" >&2; exit 1;
}

revert_identity_snapshot "${WORK}/zero-before" "${STACK}" Nat Named
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --revert --yes 2>&1 | tee "${WORK}/zero.log"
revert_identity_verify "${WORK}/zero-before" "${WORK}/zero-after" 2 "${WORK}/zero.log"
wait_addresses 0
wait_addresses 0 "${NAMED}" 10.33.1.10
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}"

CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
# EC2 keeps a deleted gateway visible for a while.
for gateway in "${NAT}" "${NAMED}"; do
  if ! gone_probe aws ec2 describe-nat-gateways --region "${REGION}" --nat-gateway-ids "${gateway}"; then
    STATE=$(aws ec2 describe-nat-gateways --region "${REGION}" --nat-gateway-ids "${gateway}" --query 'NatGateways[0].State' --output text)
    [ "${STATE}" = deleted ] || { echo "FAIL: ${gateway} still in state ${STATE}" >&2; exit 1; }
  fi
done
assert_gone "state file ${STATE_KEY} still exists" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
trap - EXIT INT TERM
rm -rf "${WORK}"
echo "[verify] PASS — changed and restored the private NAT secondary count in place"
