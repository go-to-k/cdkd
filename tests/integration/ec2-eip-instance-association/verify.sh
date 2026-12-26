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
export AWS_PAGER=""

STACK="CdkdEc2EipInstanceAssociationExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
# Must match SWEEP_TAG_KEY in the stack.
SWEEP_TAG_KEY="cdkd-integ-6752"

LOCAL_DIST="${PWD}/../../../dist/cli.js"
DESTROY_LOG="${TMPDIR:-/tmp}/cdkd-6752-eip-destroy.$$.log"

# Run `disassociate` before `state destroy` (a live association blocks release) and `release`
# after it, for survivors.
sweep_tagged() { # usage: sweep_tagged disassociate|release
  ( set +eu
    case "${STACK}" in
      CdkdEc2Eip?*) ;;
      *)
        echo "    WARN: teardown sweep refused a stack scope outside CdkdEc2Eip*: '${STACK:-<empty>}'" >&2
        exit 0
        ;;
    esac
    rows="$(aws ec2 describe-addresses --region "${REGION}" \
      --filters "Name=tag:${SWEEP_TAG_KEY},Values=${STACK}" \
      --query 'Addresses[].[AllocationId,AssociationId]' --output text 2>/dev/null)" || return 0
    printf '%s\n' "${rows}" | while read -r alloc assoc || [ -n "${alloc}" ]; do
      [ -n "${alloc}" ] || continue
      if [ -n "${assoc}" ] && [ "${assoc}" != "None" ]; then
        aws ec2 disassociate-address --association-id "${assoc}" --region "${REGION}" >/dev/null 2>&1
      fi
      if [ "$1" = "release" ]; then
        aws ec2 release-address --allocation-id "${alloc}" --region "${REGION}" >/dev/null 2>&1
      fi
    done
    if [ "$1" = "release" ]; then
      ids="$(aws ec2 describe-instances --region "${REGION}" \
        --filters "Name=tag:${SWEEP_TAG_KEY},Values=${STACK}" \
        "Name=instance-state-name,Values=pending,running,stopping,stopped" \
        --query 'Reservations[].Instances[].InstanceId' --output text 2>/dev/null)" || return 0
      if [ -n "${ids}" ] && [ "${ids}" != "None" ]; then
        # shellcheck disable=SC2086
        aws ec2 terminate-instances --instance-ids ${ids} --region "${REGION}" >/dev/null 2>&1
      fi
    fi
  )
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  sweep_tagged disassociate
  if [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" \
      --yes \
      --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" >/dev/null 2>&1
  fi
  sweep_tagged release
  rm -f "${DESTROY_LOG}"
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

echo "==> Phase 1: deploy"
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

STATE="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
VPC_ID="$(jq -r '.outputs.VpcId // empty' <<<"${STATE}")"
INSTANCE_ID="$(jq -r '.outputs.InstanceId // empty' <<<"${STATE}")"
ALLOC_ID="$(jq -r '.outputs.AllocationId // empty' <<<"${STATE}")"
EIP_LID="$(jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::EC2::EIP") | .key] | if length == 1 then .[0] else empty end' <<<"${STATE}")"
if [ -z "${VPC_ID}" ] || [ -z "${INSTANCE_ID}" ] || [ -z "${ALLOC_ID}" ] || [ -z "${EIP_LID}" ]; then
  echo "FAIL: could not read VpcId '${VPC_ID}', InstanceId '${INSTANCE_ID}', AllocationId '${ALLOC_ID}' or exactly one EIP record '${EIP_LID}' from state" >&2
  exit 1
fi
echo "    VPC ${VPC_ID}, instance ${INSTANCE_ID}, EIP ${EIP_LID} (${ALLOC_ID})"

IS_DEFAULT="$(aws ec2 describe-vpcs --vpc-ids "${VPC_ID}" --region "${REGION}" \
  --query 'Vpcs[0].IsDefault' --output text)"
if [ "${IS_DEFAULT}" != "False" ]; then
  echo "FAIL: VPC ${VPC_ID} IsDefault is '${IS_DEFAULT}', expected False" >&2
  exit 1
fi
echo "    OK: VPC ${VPC_ID} is not the default VPC"

INSTANCE_STATE="$(aws ec2 describe-instances --instance-ids "${INSTANCE_ID}" --region "${REGION}" \
  --query 'Reservations[0].Instances[0].State.Name' --output text)"
if [ "${INSTANCE_STATE}" != "running" ]; then
  echo "FAIL: instance ${INSTANCE_ID} is '${INSTANCE_STATE}' after deploy, expected running" >&2
  exit 1
fi
echo "    OK: instance ${INSTANCE_ID} is running"

ADDR="$(aws ec2 describe-addresses --allocation-ids "${ALLOC_ID}" --region "${REGION}" \
  --query 'Addresses[0].[InstanceId,AssociationId]' --output text)"
ADDR_INSTANCE="$(printf '%s\n' "${ADDR}" | cut -f1)"
ADDR_ASSOC="$(printf '%s\n' "${ADDR}" | cut -f2)"
if [ "${ADDR_INSTANCE}" != "${INSTANCE_ID}" ]; then
  echo "FAIL: EIP ${ALLOC_ID} is associated with '${ADDR_INSTANCE}', expected ${INSTANCE_ID}" >&2
  exit 1
fi
case "${ADDR_ASSOC}" in
  eipassoc-?*) ;;
  *)
    echo "FAIL: EIP ${ALLOC_ID} has association id '${ADDR_ASSOC}', expected an eipassoc- id" >&2
    exit 1
    ;;
esac
echo "    OK: EIP ${ALLOC_ID} is associated with ${INSTANCE_ID} (${ADDR_ASSOC})"

EIP_ROUTE="$(jq -r --arg id "${EIP_LID}" '.resources[$id].provisionedBy // "sdk"' <<<"${STATE}")"
if [ "${EIP_ROUTE}" != "sdk" ]; then
  echo "FAIL: EIP ${EIP_LID} is provisionedBy '${EIP_ROUTE}', expected sdk (the #6715 fix is in the SDK provider)" >&2
  exit 1
fi
EIP_REC_INSTANCE="$(jq -r --arg id "${EIP_LID}" '.resources[$id].properties.InstanceId // empty' <<<"${STATE}")"
if [ "${EIP_REC_INSTANCE}" != "${INSTANCE_ID}" ]; then
  echo "FAIL: the EIP record's InstanceId is '${EIP_REC_INSTANCE}', expected ${INSTANCE_ID}" >&2
  exit 1
fi
echo "    OK: EIP ${EIP_LID} is on the SDK route and records InstanceId ${INSTANCE_ID}"

# `--verbose` is required: the disassociation is logged at debug level.
echo "==> Phase 2: destroy"
DESTROY_RC=0
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force --verbose >"${DESTROY_LOG}" 2>&1 || DESTROY_RC=$?
cat "${DESTROY_LOG}"
DESTROY_PLAIN="$(sed $'s/\x1b\\[[0-9;]*m//g' "${DESTROY_LOG}")"

if [ "${DESTROY_RC}" -ne 0 ]; then
  if gone_probe aws ec2 describe-addresses --allocation-ids "${ALLOC_ID}" --region "${REGION}"; then
    LEFT="released"
  elif LEFT_INSTANCE="$(aws ec2 describe-addresses --allocation-ids "${ALLOC_ID}" --region "${REGION}" \
      --query 'Addresses[0].InstanceId' --output text 2>&1)"; then
    LEFT="still allocated, associated with '${LEFT_INSTANCE}'"
  else
    LEFT="still allocated (association unreadable: ${LEFT_INSTANCE})"
  fi
  echo "FAIL: issue #6715 — destroy exited ${DESTROY_RC}; EIP ${ALLOC_ID} is ${LEFT}; InvalidIPAddress.InUse in the log: $(grep -cF 'InvalidIPAddress.InUse' <<<"${DESTROY_PLAIN}" || true)" >&2
  exit 1
fi

EIP_DELETE_SENTINEL="Deleting EIP ${EIP_LID}: "
EIP_DISASSOCIATE_NEEDLE="Disassociating EIP ${EIP_LID} (${ALLOC_ID}) from its instance before release"
if ! grep -qF "${EIP_DELETE_SENTINEL}" <<<"${DESTROY_PLAIN}"; then
  echo "FAIL: the --verbose destroy log has no '${EIP_DELETE_SENTINEL}' line: debug output was not captured or its wording changed" >&2
  exit 1
fi
if ! grep -qF "${EIP_DISASSOCIATE_NEEDLE}" <<<"${DESTROY_PLAIN}"; then
  echo "FAIL: issue #6715 — the destroy released EIP ${ALLOC_ID} without disassociating it first: AWS did not refuse the release, so this arm did not reach the InvalidIPAddress.InUse blocker (or the disassociation line was reworded)" >&2
  exit 1
fi
echo "    OK: cdkd disassociated EIP ${EIP_LID} from its instance before release"

assert_gone "EIP ${ALLOC_ID} is still allocated after destroy" \
  aws ec2 describe-addresses --allocation-ids "${ALLOC_ID}" --region "${REGION}"
echo "    OK: EIP ${ALLOC_ID} is released"

INSTANCE_FINAL=""
for _ in $(seq 1 30); do
  if gone_probe aws ec2 describe-instances --instance-ids "${INSTANCE_ID}" --region "${REGION}"; then
    INSTANCE_FINAL="GONE"
  elif ! INSTANCE_FINAL="$(aws ec2 describe-instances --instance-ids "${INSTANCE_ID}" --region "${REGION}" \
      --query 'Reservations[0].Instances[0].State.Name' --output text 2>&1)"; then
    # The instance can vanish between gone_probe and this requery.
    grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${INSTANCE_FINAL}" \
      && INSTANCE_FINAL="GONE" \
      || { echo "FAIL: describe-instances requery undetermined: ${INSTANCE_FINAL}" >&2; exit 1; }
  fi
  if [ "${INSTANCE_FINAL}" = "terminated" ] || [ "${INSTANCE_FINAL}" = "GONE" ]; then
    break
  fi
  sleep 10
done
if [ "${INSTANCE_FINAL}" != "terminated" ] && [ "${INSTANCE_FINAL}" != "GONE" ]; then
  echo "FAIL: instance ${INSTANCE_ID} is '${INSTANCE_FINAL}' after destroy, expected terminated" >&2
  exit 1
fi
echo "    OK: instance ${INSTANCE_ID} is ${INSTANCE_FINAL}"

assert_gone "VPC ${VPC_ID} still exists after destroy" \
  aws ec2 describe-vpcs --vpc-ids "${VPC_ID}" --region "${REGION}"
echo "    OK: VPC ${VPC_ID} is gone"

assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state file is gone"

echo "==> Phase 3: deploy --no-wait"
NO_WAIT_LOG="$(node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes --no-wait 2>&1)" || {
  printf '%s\n' "${NO_WAIT_LOG}"
  echo "FAIL: the --no-wait deploy failed" >&2
  exit 1
}
printf '%s\n' "${NO_WAIT_LOG}"
NO_WAIT_PLAIN="$(sed $'s/\x1b\\[[0-9;]*m//g' <<<"${NO_WAIT_LOG}")"
if ! grep -qE '\(AWS::EC2::Instance\), whose readiness wait --no-wait skipped: Elastic IP [A-Za-z0-9]+ is associated with it' <<<"${NO_WAIT_PLAIN}"; then
  echo "FAIL: no readiness-wait line for the instance before the EIP's association" >&2
  exit 1
fi
if grep -qF 'was NOT associated with' <<<"${NO_WAIT_PLAIN}"; then
  echo "FAIL: the EIP's association was skipped under --no-wait" >&2
  exit 1
fi
echo "    OK: the EIP's association waited for the instance --no-wait had not waited for"
STATE3="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
INSTANCE3="$(jq -r '.outputs.InstanceId // empty' <<<"${STATE3}")"
ALLOC3="$(jq -r '.outputs.AllocationId // empty' <<<"${STATE3}")"
VPC3="$(jq -r '.outputs.VpcId // empty' <<<"${STATE3}")"
if [ -z "${INSTANCE3}" ] || [ -z "${ALLOC3}" ] || [ -z "${VPC3}" ]; then
  echo "FAIL: could not read InstanceId '${INSTANCE3}', AllocationId '${ALLOC3}' or VpcId '${VPC3}' after the --no-wait deploy" >&2
  exit 1
fi
ADDR3_INSTANCE="$(aws ec2 describe-addresses --allocation-ids "${ALLOC3}" --region "${REGION}" \
  --query 'Addresses[0].InstanceId' --output text)"
if [ "${ADDR3_INSTANCE}" != "${INSTANCE3}" ]; then
  echo "FAIL: after the --no-wait deploy EIP ${ALLOC3} is associated with '${ADDR3_INSTANCE}', expected ${INSTANCE3}" >&2
  exit 1
fi
echo "    OK: EIP ${ALLOC3} is associated with ${INSTANCE3}"

echo "==> Phase 3: move the address to a network interface outside cdkd, then destroy (#9365)"
STRAY_ENI="$(jq -r '.outputs.StrayInterfaceId // empty' <<<"${STATE3}")"
if [ -z "${STRAY_ENI}" ]; then
  echo "FAIL: could not read StrayInterfaceId from state" >&2
  exit 1
fi
aws ec2 associate-address --allocation-id "${ALLOC3}" --network-interface-id "${STRAY_ENI}" \
  --allow-reassociation --region "${REGION}" >/dev/null
ADDR3_ENI="$(aws ec2 describe-addresses --allocation-ids "${ALLOC3}" --region "${REGION}" \
  --query 'Addresses[0].NetworkInterfaceId' --output text)"
if [ "${ADDR3_ENI}" != "${STRAY_ENI}" ]; then
  echo "FAIL: EIP ${ALLOC3} is on '${ADDR3_ENI}' after the move, expected ${STRAY_ENI}" >&2
  exit 1
fi
DESTROY_RC=0
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force >"${DESTROY_LOG}" 2>&1 || DESTROY_RC=$?
cat "${DESTROY_LOG}"
if [ "${DESTROY_RC}" -ne 0 ]; then
  echo "FAIL: issue #9365 — destroy exited ${DESTROY_RC} with the address on an interface cdkd did not attach it to" >&2
  exit 1
fi
if ! sed $'s/\x1b\\[[0-9;]*m//g' "${DESTROY_LOG}" | grep -F "(${ALLOC3}) is still attached to a network interface" >/dev/null; then
  echo "FAIL: issue #9365 — the destroy did not say it detached EIP ${ALLOC3} from ${STRAY_ENI}" >&2
  exit 1
fi
echo "    OK: cdkd detached EIP ${ALLOC3} from ${STRAY_ENI} before release"
assert_gone "EIP ${ALLOC3} is still allocated after the Phase 3 destroy" \
  aws ec2 describe-addresses --allocation-ids "${ALLOC3}" --region "${REGION}"
assert_gone "VPC ${VPC3} still exists after the Phase 3 destroy" \
  aws ec2 describe-vpcs --vpc-ids "${VPC3}" --region "${REGION}"
assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after the Phase 3 destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: Phase 3 address, VPC and state gone"

rm -f "${DESTROY_LOG}"
trap - EXIT INT TERM

echo ""
echo "[verify] PASS — ec2-eip-instance-association: an EIP associated with a running instance in a non-default VPC was disassociated, released and its instance terminated on destroy (issue #6752), and under --no-wait the association waited for the instance (issue #6940); an address moved outside cdkd was detached and released (issue #9365)"
