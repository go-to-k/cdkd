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

STACK="CdkdLambdaVpcUpdateWhilePendingExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
FN="${STACK}-fn"
HOOK_FN="${STACK}-hook"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
PHASE2_LOG="$(mktemp -t cdkd-lambda-vpc-pending.XXXXXX)"
DESTROY_LOG="$(mktemp -t cdkd-lambda-vpc-pending-destroy.XXXXXX)"

# Must match the line cdkd's update logs when AWS refuses it for the Pending state.
PENDING_WAIT_LINE="is still Pending; waiting for it to be Active"

fn_config() { # usage: fn_config <JMESPath query>
  aws lambda get-function-configuration --function-name "${FN}" --region "${REGION}" \
    --query "$1" --output text
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  local state_destroyed=true
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1 || state_destroyed=false
  fi
  aws lambda delete-function --function-name "${FN}" --region "${REGION}" >/dev/null 2>&1
  aws logs delete-log-group --log-group-name "/aws/lambda/${FN}" --region "${REGION}" >/dev/null 2>&1
  aws lambda delete-function --function-name "${HOOK_FN}" --region "${REGION}" >/dev/null 2>&1
  aws logs delete-log-group --log-group-name "/aws/lambda/${HOOK_FN}" --region "${REGION}" >/dev/null 2>&1
  if [ "${state_destroyed}" = false ] && [ -n "${STATE_BUCKET:-}" ] &&
    aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" >/dev/null 2>&1; then
    echo "    state destroy failed: state kept for s3://${STATE_BUCKET}/${STATE_KEY}; destroy ${STACK} with a fixed cdkd" >&2
  elif [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  rm -f "${PHASE2_LOG}" "${DESTROY_LOG}"
  set -eu
}

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET env var is required" >&2; exit 1
fi
if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: local binary not built at ${LOCAL_DIST} — run 'vp run build' from repo root first" >&2; exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then npm install; fi

echo "==> Pre-run cleanup"
cleanup

echo "==> Phase 1: deploy the function in two isolated subnets"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
PHASE1_STATE="$(fn_config 'State')"

SUBNETS="$(fn_config 'length(VpcConfig.SubnetIds || `[]`)')"
if [ "${SUBNETS}" != "2" ]; then
  echo "FAIL: expected 2 subnets on ${FN} after Phase 1, got '${SUBNETS}'" >&2; exit 1
fi
VPC_ID="$(fn_config 'VpcConfig.VpcId')"
SG_ID="$(fn_config 'VpcConfig.SecurityGroupIds[0]')"
case "${VPC_ID}" in vpc-?*) ;; *) echo "FAIL: no VPC id on ${FN} (got '${VPC_ID}')" >&2; exit 1 ;; esac
case "${SG_ID}" in sg-?*) ;; *) echo "FAIL: no security group on ${FN} (got '${SG_ID}')" >&2; exit 1 ;; esac
echo "    function in ${VPC_ID} (2 subnets, ${SG_ID}), State=${PHASE1_STATE}"

echo "==> Phase 2: redeploy at once with the VPC removed"
if ! CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --verbose 2>&1 | tee "${PHASE2_LOG}"; then
  echo "FAIL: Phase 2 deploy failed (the update of the Pending function, #6605)" >&2; exit 1
fi
if ! grep -qF "${PENDING_WAIT_LINE}" "${PHASE2_LOG}"; then
  echo "FAIL: Phase 2 did not take the Pending wait ('${PENDING_WAIT_LINE}' absent; Phase 1 ended with State=${PHASE1_STATE}) — the update missed the Pending window, so this run proves nothing for #6605" >&2
  exit 1
fi
echo "    cdkd waited for the Pending function to become Active"

SUBNETS="$(fn_config 'length(VpcConfig.SubnetIds || `[]`)')"
if [ "${SUBNETS}" != "0" ]; then
  echo "FAIL: ${FN} still has ${SUBNETS} subnet(s) after Phase 2 — the VPC removal did not reach AWS" >&2; exit 1
fi
echo "    VpcConfig.SubnetIds is empty"

echo "==> Phase 3: destroy"
if ! node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force 2>&1 | tee "${DESTROY_LOG}"; then
  if grep -q "Circular dependency detected" "${DESTROY_LOG}"; then
    echo "FAIL: destroy refused the stack on a cycle the type-based delete order added (#7888)" >&2
  else
    echo "FAIL: Phase 3 destroy failed" >&2
  fi
  exit 1
fi

assert_gone "function ${FN} still exists after destroy" aws lambda get-function --function-name "${FN}" --region "${REGION}"
echo "    function deleted"
assert_gone "function ${HOOK_FN} still exists after destroy" aws lambda get-function --function-name "${HOOK_FN}" --region "${REGION}"
echo "    hook function deleted (#7888)"
assert_gone "security group ${SG_ID} still exists after destroy" aws ec2 describe-security-groups --group-ids "${SG_ID}" --region "${REGION}"
echo "    security group deleted"
assert_gone "VPC ${VPC_ID} still exists after destroy" aws ec2 describe-vpcs --vpc-ids "${VPC_ID}" --region "${REGION}"
echo "    VPC deleted"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    cdkd state removed"

echo "[verify] PASS — update of a Pending VPC Lambda function (#6605), all 3 phases passed"
