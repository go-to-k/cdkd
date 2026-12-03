#!/usr/bin/env bash
# verify.sh -- cdkd Network Firewall DeleteAssociatedNatGateways integ (issue
# #7617). The option is write-only and a parameter of DeleteFirewall; Cloud
# Control DeleteResource sends only the identifier, and the handler then
# applies its default (delete the NAT gateways Network Firewall created), so a
# template declaring `false` lost its NAT gateway where CloudFormation keeps it.
# Phases: deploy two proxy-mode firewalls (Keep: false, Plain: undeclared)
# -> remove both from the template -> Keep's NAT gateway stays available,
# Plain's is deleted -> delete the kept one by hand -> destroy.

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

export AWS_CLI_AUTO_PROMPT=off AWS_PAGER=
STACK="CdkdNetworkFirewallKeepNatGatewaysExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
FW_KEEP="${STACK}-keep"
FW_PLAIN="${STACK}-plain"
LOCAL_DIST="${PWD}/../../../dist/cli.js"

nat_state() { # usage: nat_state <nat gateway id>
  aws ec2 describe-nat-gateways --region "${REGION}" --nat-gateway-ids "$1" \
    --query 'NatGateways[0].State' --output text </dev/null
}

wait_firewall_gone() { # usage: wait_firewall_gone <name>
  local i
  for i in $(seq 1 80); do
    if gone_probe aws network-firewall describe-firewall --firewall-name "$1" --region "${REGION}"; then
      return 0
    fi
    sleep 15
  done
  return 1
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  case "${STACK}" in
    CdkdNetworkFirewallKeepNatGateways?*)
      # Firewalls first (with their NAT gateways), then any NAT gateway left in
      # the fixture's VPC: either one blocks the subnet, EIP and VPC deletes.
      for fw in "${FW_KEEP}" "${FW_PLAIN}"; do
        aws network-firewall delete-firewall --firewall-name "${fw}" --delete-associated-nat-gateways \
          --region "${REGION}" </dev/null >/dev/null 2>&1
      done
      for fw in "${FW_KEEP}" "${FW_PLAIN}"; do
        # A subshell: an undetermined gone-probe exits, which must not end
        # cleanup before the NAT gateway, state and lock deletes below.
        (wait_firewall_gone "${fw}") >/dev/null 2>&1 || true
      done
      vpc="$(aws ec2 describe-vpcs --region "${REGION}" --filters "Name=tag:Name,Values=${STACK}" \
        --query 'Vpcs[0].VpcId' --output text </dev/null 2>/dev/null)"
      if [[ "${vpc}" == vpc-* ]]; then
        nats="$(aws ec2 describe-nat-gateways --region "${REGION}" \
          --filter "Name=vpc-id,Values=${vpc}" "Name=state,Values=pending,available" \
          --query 'NatGateways[].NatGatewayId' --output text </dev/null 2>/dev/null)"
        for nat in ${nats}; do
          aws ec2 delete-nat-gateway --nat-gateway-id "${nat}" --region "${REGION}" </dev/null >/dev/null 2>&1
        done
        [ -n "${nats}" ] && aws ec2 wait nat-gateway-deleted --nat-gateway-ids ${nats} --region "${REGION}" </dev/null >/dev/null 2>&1
      fi
      destroy_rc=0
      if [ -f "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
        node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes </dev/null >/dev/null 2>&1
        destroy_rc=$?
      fi
      if [ -n "${STATE_BUCKET:-}" ] && [ "${destroy_rc}" -eq 0 ]; then
        aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" </dev/null >/dev/null 2>&1
        aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" </dev/null >/dev/null 2>&1
      elif [ -n "${STATE_BUCKET:-}" ]; then
        echo "    NOTE: state destroy exited ${destroy_rc}; keeping cdkd state so the stack stays retryable" >&2
      fi
      leftover="$(aws ec2 describe-vpcs --region "${REGION}" --filters "Name=tag:Name,Values=${STACK}" \
        --query 'Vpcs[0].VpcId' --output text </dev/null 2>/dev/null)"
      if [[ "${leftover}" == vpc-* ]]; then
        echo "    WARN: VPC ${leftover} (${STACK}) is still present; delete it and its tagged Elastic IPs by hand" >&2
      fi
      ;;
    *)
      echo "    WARN: teardown sweep refused: STACK '${STACK}' is outside this fixture's scope" >&2
      ;;
  esac
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first (vp run build)" >&2; exit 1; }
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup

record_field() { # usage: record_field <logicalId> <jq path under the record>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - </dev/null | jq -r --arg id "$1" ".resources[\$id]$2 // \"<absent>\""
}

# jq's `//` reads a recorded `false` as absent, so the boolean is read by key.
record_delete_option() { # usage: record_delete_option <logicalId>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - </dev/null | jq -r --arg id "$1" \
    '.resources[$id].properties | if has("DeleteAssociatedNatGateways") then (.DeleteAssociatedNatGateways | tostring) else "<absent>" end'
}

nat_in_subnet() { # usage: nat_in_subnet <subnet id> -- the one available NAT gateway there
  aws ec2 describe-nat-gateways --region "${REGION}" \
    --filter "Name=subnet-id,Values=$1" "Name=state,Values=available" \
    --query 'NatGateways[].NatGatewayId' --output text </dev/null
}

echo "==> Phase 1: Deploy (two proxy-mode firewalls; Keep declares DeleteAssociatedNatGateways false)"
env -u CDKD_TEST_REMOVAL \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

for id in Keep Plain; do
  BY=$(record_field "${id}" '.provisionedBy')
  [ "${BY}" = "cc-api" ] || { echo "FAIL: premise: ${id} is provisioned by '${BY}', not Cloud Control (the #7617 route)" >&2; exit 1; }
done
OPT=$(record_delete_option Keep)
[ "${OPT}" = "false" ] || { echo "FAIL: premise: Keep's record holds DeleteAssociatedNatGateways '${OPT}'" >&2; exit 1; }
OPT=$(record_delete_option Plain)
[ "${OPT}" = "<absent>" ] || { echo "FAIL: premise: Plain's record holds DeleteAssociatedNatGateways '${OPT}'" >&2; exit 1; }

NAT_KEEP="$(nat_in_subnet "$(record_field KeepNatSubnet '.physicalId')")"
NAT_PLAIN="$(nat_in_subnet "$(record_field PlainNatSubnet '.physicalId')")"
[[ "${NAT_KEEP}" == nat-* && "${NAT_KEEP}" != *[[:space:]]* ]] || { echo "FAIL: premise: Keep's subnet holds NAT gateways '${NAT_KEEP}', expected one" >&2; exit 1; }
[[ "${NAT_PLAIN}" == nat-* && "${NAT_PLAIN}" != *[[:space:]]* ]] || { echo "FAIL: premise: Plain's subnet holds NAT gateways '${NAT_PLAIN}', expected one" >&2; exit 1; }
echo "    OK: two Cloud Control firewalls, each with the NAT gateway Network Firewall created (${NAT_KEEP}, ${NAT_PLAIN})"

echo "==> Phase 2: Remove both firewalls from the template"
CDKD_TEST_REMOVAL=true \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

for fw in "${FW_KEEP}" "${FW_PLAIN}"; do
  assert_gone "firewall ${fw} still exists after its removal" aws network-firewall describe-firewall --firewall-name "${fw}" --region "${REGION}"
done
for id in Keep Plain; do
  [ "$(record_field "${id}" '.physicalId')" = "<absent>" ] || { echo "FAIL: the ${id} record survived its delete" >&2; exit 1; }
done
S="$(nat_state "${NAT_KEEP}")"
[ "${S}" = "available" ] || { echo "FAIL: Keep's NAT gateway ${NAT_KEEP} reads '${S}' after the firewall delete; DeleteAssociatedNatGateways false keeps it" >&2; exit 1; }
S="$(nat_state "${NAT_PLAIN}")"
case "${S}" in deleting | deleted) ;; *) echo "FAIL: Plain's NAT gateway ${NAT_PLAIN} reads '${S}'; the default delete removes it" >&2; exit 1 ;; esac
echo "    OK: both firewalls gone; Keep's NAT gateway kept (available), Plain's ${S}"

echo "==> Phase 3: Delete the kept NAT gateway (it holds the subnet and EIP), then destroy"
aws ec2 delete-nat-gateway --nat-gateway-id "${NAT_KEEP}" --region "${REGION}" </dev/null >/dev/null
aws ec2 wait nat-gateway-deleted --nat-gateway-ids "${NAT_KEEP}" "${NAT_PLAIN}" --region "${REGION}" </dev/null
CDKD_TEST_REMOVAL=true \
  node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

VPC_ID="$(aws ec2 describe-vpcs --region "${REGION}" --filters "Name=tag:Name,Values=${STACK}" \
  --query 'Vpcs[0].VpcId' --output text </dev/null)"
[ "${VPC_ID}" = "None" ] || { echo "FAIL: VPC ${VPC_ID} still exists after destroy" >&2; exit 1; }
EIPS="$(aws ec2 describe-addresses --region "${REGION}" --filters "Name=tag:Name,Values=${STACK}" \
  --query 'length(Addresses)' --output text </dev/null)"
[ "${EIPS}" = "0" ] || { echo "FAIL: ${EIPS} Elastic IPs tagged ${STACK} still exist after destroy" >&2; exit 1; }
echo "    OK: VPC and Elastic IPs gone"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state gone"

echo "[verify] PASS -- a proxy-mode firewall declaring DeleteAssociatedNatGateways false kept its NAT gateway on delete; the undeclared one took its NAT gateway with it"
