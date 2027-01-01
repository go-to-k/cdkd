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

export AWS_PAGER="" AWS_CLI_AUTO_PROMPT=off
cd "$(dirname "$0")"

STACK="CdkdNlbEipDestroyExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="$(cd ../../../dist && pwd)/cli.js"
if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET env var is required" >&2
  exit 1
fi
[ -f "${LOCAL_DIST}" ] || { echo "FAIL: build cdkd first: vp run build" >&2; exit 1; }

NAT=""
cleanup() {
  echo "==> Cleanup (errors tolerated)"
  set +eu
  if [ -n "${NAT}" ]; then
    aws ec2 delete-nat-gateway --nat-gateway-id "${NAT}" --region "${REGION}" >/dev/null 2>&1
    aws ec2 wait nat-gateway-deleted --nat-gateway-ids "${NAT}" --region "${REGION}" >/dev/null 2>&1
  fi
  node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1
  aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -d node_modules ] || npm install
fail() { echo "FAIL: $1" >&2; [ -z "${2:-}" ] || printf "%s\n" "$2" >&2; exit 1; }
cdkd() { node "${LOCAL_DIST}" "$@" --state-bucket "${STATE_BUCKET:-}" 2>&1; }
state_json() { aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}"; }
id_of() { state_json | jq -r --arg t "$1" '[.resources[] | select(.resourceType == $t) | .physicalId][]'; }

ids_and_destroyed_check() { # usage: ids_and_destroyed_check "<what>" -- every recorded address and the load balancer are gone
  local alloc
  for alloc in ${ALLOCS}; do
    assert_gone "$1: Elastic IP ${alloc} still allocated" aws ec2 describe-addresses --allocation-ids "${alloc}" --region "${REGION}"
  done
  assert_gone "$1: the load balancer still exists" aws elbv2 describe-load-balancers --load-balancer-arns "${LB}" --region "${REGION}"
}
record_ids() {
  ALLOCS="$(id_of AWS::EC2::EIP | sed 's/.*|//')" || return 1
  LB="$(id_of AWS::ElasticLoadBalancingV2::LoadBalancer)" || return 1
  [ "$(wc -w <<<"${ALLOCS}" | tr -d ' ')" = 2 ] || fail "expected 2 Elastic IPs in state, got: ${ALLOCS}"
  # ELB attaches the addresses only once the load balancer is up; a hold needs that.
  local held
  held="$(aws ec2 describe-addresses --allocation-ids ${ALLOCS} --region "${REGION}" --query 'length(Addresses[?AssociationId])' --output text)" || return 1
  [ "${held}" = 2 ] || fail "premise: expected both addresses attached to the load balancer, got ${held}"
}

echo "==> Phase 1: deploy the load balancer with two Elastic IPs"
OUT="$(env -u CDKD_TEST_REMOVE_NLB node "${LOCAL_DIST}" deploy "${STACK}" --yes --state-bucket "${STATE_BUCKET:-}" 2>&1)" || fail "deploy" "${OUT}"
record_ids

echo "==> Phase 2: a deploy that removes the load balancer and its addresses"
OUT="$(CDKD_TEST_REMOVE_NLB=true node "${LOCAL_DIST}" deploy "${STACK}" --yes --state-bucket "${STATE_BUCKET:-}" 2>&1)" || fail "the removal deploy failed (#9305)" "${OUT}"
ids_and_destroyed_check "after the removal deploy"
HELD_SEEN=no
grep -q 'is still held by the service' <<<"${OUT}" && HELD_SEEN=yes

echo "==> Phase 3: deploy again, then destroy"
OUT="$(env -u CDKD_TEST_REMOVE_NLB node "${LOCAL_DIST}" deploy "${STACK}" --yes --state-bucket "${STATE_BUCKET:-}" 2>&1)" || fail "re-deploy" "${OUT}"
record_ids
OUT="$(cdkd destroy "${STACK}" --force)" || fail "destroy failed (#9305)" "${OUT}"
ids_and_destroyed_check "after destroy"
grep -q 'is still held by the service' <<<"${OUT}" && HELD_SEEN=yes
[ "${HELD_SEEN}" = yes ] || fail "premise: ELB let go before the first release both times, so this run proves nothing about #9305; run it again" "${OUT}"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

echo "==> Phase 4: destroy while a NAT gateway made outside the stack lets its address go (#9980)"
OUT="$(CDKD_TEST_FREE_EIP=true node "${LOCAL_DIST}" deploy "${STACK}" --yes --state-bucket "${STATE_BUCKET:-}" 2>&1)" || fail "deploy of the free address" "${OUT}"
ALLOC="$(id_of AWS::EC2::EIP | sed 's/.*|//')"
SUBNET="$(id_of AWS::EC2::Subnet | head -1)"
NAT="$(aws ec2 create-nat-gateway --subnet-id "${SUBNET}" --allocation-id "${ALLOC}" --region "${REGION}" --query 'NatGateway.NatGatewayId' --output text)"
aws ec2 wait nat-gateway-available --nat-gateway-ids "${NAT}" --region "${REGION}"
aws ec2 delete-nat-gateway --nat-gateway-id "${NAT}" --region "${REGION}" >/dev/null
OUT="$(cdkd destroy "${STACK}" --force --verbose)" || fail "destroy beside a NAT gateway being deleted failed (#9980)" "${OUT}"
# ReleaseAddress can answer with the not-found of the gateway's network interface here.
assert_gone "destroy reported success with Elastic IP ${ALLOC} still allocated (#9980)" aws ec2 describe-addresses --allocation-ids "${ALLOC}" --region "${REGION}"
assert_gone "state file ${STATE_KEY} still exists after the last destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
grep -q 'is still held by the service' <<<"${OUT}" || fail "premise: the NAT gateway let go before the first release; run it again" "${OUT}"
if grep -q "another resource's not-found" <<<"${OUT}"; then echo "    saw the interface's not-found answer"; else echo "    the interface's not-found answer did not occur this time"; fi

echo "[verify] PASS — Elastic IPs held by an NLB or a NAT gateway are released by a removal deploy and by destroy"
