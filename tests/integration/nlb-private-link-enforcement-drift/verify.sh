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

STACK="CdkdNlbPrivateLinkEnforcementDriftExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"

state() { aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - ; }

cleanup() {
  echo "==> Cleanup"
  set +eu
  local leftover_lb leftover_svc
  leftover_svc="$([ -n "${STATE_BUCKET:-}" ] && state 2>/dev/null | jq -r '.resources[] | select(.resourceType == "AWS::EC2::VPCEndpointService") | .physicalId' 2>/dev/null)"
  leftover_lb="$([ -n "${STATE_BUCKET:-}" ] && state 2>/dev/null | jq -r '.resources[] | select(.resourceType == "AWS::ElasticLoadBalancingV2::LoadBalancer") | .physicalId' 2>/dev/null)"
  [ -x "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  case "${leftover_svc}" in
    vpce-svc-*) aws ec2 delete-vpc-endpoint-service-configurations --service-ids "${leftover_svc}" --region "${REGION}" >/dev/null 2>&1 ;;
  esac
  case "${leftover_lb}" in
    arn:*) aws elbv2 delete-load-balancer --load-balancer-arn "${leftover_lb}" --region "${REGION}" >/dev/null 2>&1 ;;
  esac
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup

FIELD="EnforceSecurityGroupInboundRulesOnPrivateLinkTraffic"
live() { aws elbv2 describe-load-balancers --load-balancer-arns "${LB}" --region "${REGION}" --query "LoadBalancers[0].${FIELD}" --output text; }
wait_live() { # usage: wait_live <value>
  for _ in $(seq 1 24); do [ "$(live)" = "$1" ] && return 0; sleep 5; done
  echo "FAIL: premise: ${FIELD} never read $1 (last: $(live))" >&2
  exit 1
}

echo "==> Phase 1: deploy an NLB with a security group behind an endpoint service"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
LB="$(state | jq -r '.resources[] | select(.resourceType == "AWS::ElasticLoadBalancingV2::LoadBalancer") | .physicalId')"
case "${LB}" in arn:*) ;; *) echo "FAIL: premise: no load balancer in state" >&2; exit 1 ;; esac
wait_live on
BASE="$(state | jq -r --arg f "${FIELD}" '.resources[] | select(.resourceType == "AWS::ElasticLoadBalancingV2::LoadBalancer") | .observedProperties[$f] // "absent"')"
[ "${BASE}" = "absent" ] || { echo "FAIL: premise: the deploy already recorded ${FIELD}=${BASE}" >&2; exit 1; }

echo "==> Phase 2: drift is clean although AWS now returns the default (#9196)"
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  || { echo "FAIL: drift reported on an untouched stack" >&2; exit 1; }

echo "==> Phase 3: a change to off is still reported"
SG="$(aws elbv2 describe-load-balancers --load-balancer-arns "${LB}" --region "${REGION}" --query 'LoadBalancers[0].SecurityGroups[0]' --output text)"
aws elbv2 set-security-groups --load-balancer-arn "${LB}" --security-groups "${SG}" \
  --enforce-security-group-inbound-rules-on-private-link-traffic off --region "${REGION}" >/dev/null
wait_live off
RC=0
OUT="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)" || RC=$?
printf '%s\n' "${OUT}"
[ "${RC}" -eq 1 ] && grep -qF "${FIELD}" <<<"${OUT}" || { echo "FAIL: the change to off was not reported (rc=${RC})" >&2; exit 1; }

echo "==> Phase 4: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "load balancer still exists after destroy" aws elbv2 describe-load-balancers --load-balancer-arns "${LB}" --region "${REGION}"
assert_gone "state remains" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "[verify] PASS — nlb-private-link-enforcement-drift"
