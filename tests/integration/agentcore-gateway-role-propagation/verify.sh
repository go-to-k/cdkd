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

STACK="CdkdAgentcoreGatewayRolePropagationExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCK_KEY="cdkd/${STACK}/${REGION}/lock.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
DEPLOY_LOG="$(mktemp -t cdkd-agentcore-gw-role.XXXXXX)"
# Until the deploy starts, cleanup must touch nothing: any state is someone else's.
DEPLOY_STARTED=0

cleanup() {
  echo "==> Cleanup: dropping this run's state + AWS resources"
  set +eu
  rm -f "${DEPLOY_LOG}"
  if [ "${DEPLOY_STARTED}" = "1" ] && [ -n "${STATE_BUCKET:-}" ]; then
    if node "${LOCAL_DIST}" state destroy "${STACK}" --yes --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --stack-region "${REGION}"; then
      aws s3 rm "s3://${STATE_BUCKET:-}/${STATE_KEY}" >/dev/null 2>&1 || true
      aws s3 rm "s3://${STATE_BUCKET:-}/${LOCK_KEY}" >/dev/null 2>&1 || true
    fi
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
if [ ! -d node_modules ]; then
  echo "==> Installing fixture deps"
  npm install
fi
if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET:-}" --key "${STATE_KEY}"; then
  echo "FAIL: pre-flight: state ${STATE_KEY} already exists (another run, or a leftover); destroy it before running this fixture" >&2
  exit 1
fi

# The race is intermittent, so the retry count is a report, not an assertion.
report_retries() { # $1 = logical id prefix of the target
  local failed retried
  failed="$(grep -cE "CREATE $1[A-Za-z0-9]*: FAILED|Resource Handler Internal Failure" "${DEPLOY_LOG}" || true)"
  retried="$(grep -cE "Retrying $1[A-Za-z0-9]* in " "${DEPLOY_LOG}" || true)"
  echo "    $1: failure lines ${failed}, retry lines ${retried}"
  if [ "${retried}" = "0" ]; then
    echo "    NOTE: go-to-k/cdkd#9025: this deploy did not hit the propagation race"
  fi
}

read_state() { # $1 = python expression over `s`
  aws s3 cp "s3://${STATE_BUCKET:-}/${STATE_KEY}" - --region "${REGION}" |
    python3 -c "import json, sys; s = json.load(sys.stdin); print($1)"
}
# One target per name proves no replay left a second, untracked one.
assert_targets() { # $1 = expected sorted comma-separated names
  local names
  names="$(aws bedrock-agentcore-control list-gateway-targets --gateway-identifier "${GATEWAY_ID}" --region "${REGION}" --output json |
    jq -r '[.items[].name] | sort | join(",")')"
  if [ "${names}" != "$1" ]; then
    echo "FAIL: gateway ${GATEWAY_ID} has targets '${names}', expected '$1'" >&2
    exit 1
  fi
  echo "    OK: gateway targets: ${names}"
}

echo "==> Phase 1: deploy the gateway, its role and a target together"
DEPLOY_STARTED=1
if ! env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes --verbose 2>&1 | tee "${DEPLOY_LOG}"; then
  echo "FAIL: phase 1: the deploy failed; a target refused with 'Resource Handler Internal Failure' means the retry for go-to-k/cdkd#9025 did not cover it" >&2
  exit 1
fi
report_retries GatewayOrdersTarget
GATEWAY_ID="$(read_state "[r['physicalId'] for r in s['resources'].values() if r['resourceType'] == 'AWS::BedrockAgentCore::Gateway'][0]")"
GATEWAY_ID="${GATEWAY_ID##*/}"
ROLE_NAME="$(read_state "s['resources']['GatewayServiceRole162DEA77']['physicalId']")"
assert_targets "orders"

echo "==> Phase 2: add a target whose grant goes into the existing role's policy"
if ! CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes --verbose 2>&1 | tee "${DEPLOY_LOG}"; then
  echo "FAIL: phase 2: the deploy failed; a target refused with 'Resource Handler Internal Failure' means the retry for go-to-k/cdkd#9025 did not cover it" >&2
  exit 1
fi
report_retries GatewayBillingTarget
assert_targets "billing,orders"
RECORDED="$(read_state "sum(1 for r in s['resources'].values() if r['resourceType'] == 'AWS::BedrockAgentCore::GatewayTarget')")"
if [ "${RECORDED}" != "2" ]; then
  echo "FAIL: phase 2: state records ${RECORDED} gateway targets, expected 2" >&2
  exit 1
fi

orders_lambda() {
  local id
  id="$(aws bedrock-agentcore-control list-gateway-targets --gateway-identifier "${GATEWAY_ID}" --region "${REGION}" --query "items[?name=='orders'].targetId | [0]" --output text)" || return 1
  aws bedrock-agentcore-control get-gateway-target --gateway-identifier "${GATEWAY_ID}" --target-id "${id}" --region "${REGION}" --query 'targetConfiguration.mcp.lambda.lambdaArn' --output text || return 1
}
role_policies() {
  local name names
  names="$(aws iam list-role-policies --role-name "${ROLE_NAME}" --query 'PolicyNames' --output text)" || return 1
  for name in ${names}; do
    aws iam get-role-policy --role-name "${ROLE_NAME}" --policy-name "${name}" --query PolicyDocument --output json | jq -cS . || return 1
  done
}

echo "==> Phase 3: a failed deploy that moved a target and its grant rolls both back (go-to-k/cdkd#9947)"
LAMBDA_BEFORE="$(orders_lambda)"
POLICY_BEFORE="$(role_policies)"
STARTED="$(date +%s)"
if CDKD_TEST_UPDATE=true CDKD_TEST_FAIL=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes --verbose 2>&1 | tee "${DEPLOY_LOG}"; then
  echo "FAIL: phase 3: the deploy succeeded; its parameter must be refused" >&2
  exit 1
fi
TOOK="$(($(date +%s) - STARTED))"
for WANT in "Rollback: Restoring GatewayOrdersTarget[A-Za-z0-9]* " "Rollback: GatewayOrdersTarget[A-Za-z0-9]* restored successfully" "Boom .*failed CREATE"; do
  if ! grep -qE "${WANT}" "${DEPLOY_LOG}"; then
    echo "FAIL: phase 3: no line '${WANT}': the deploy must move the target, then fail on Boom alone" >&2
    exit 1
  fi
done
LAMBDA_AFTER="$(orders_lambda)"
POLICY_AFTER="$(role_policies)"
if [ "${LAMBDA_AFTER}" != "${LAMBDA_BEFORE}" ]; then
  echo "FAIL: phase 3: the target calls ${LAMBDA_AFTER} after the rollback, expected ${LAMBDA_BEFORE}" >&2
  exit 1
fi
if [ "${POLICY_AFTER}" != "${POLICY_BEFORE}" ]; then
  echo "FAIL: phase 3: the gateway role's policies differ after the rollback" >&2
  exit 1
fi
LEFT="$(read_state "sorted(k for k in s['resources'] if k.startswith('OrdersNext') or k == 'Boom')")"
if [ "${LEFT}" != "[]" ]; then
  echo "FAIL: phase 3: state still holds ${LEFT} after the rollback" >&2
  exit 1
fi
echo "    OK: target and policy are back after ${TOOK}s"
assert_targets "billing,orders"

echo "==> Phase 4: destroy"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force
assert_gone "gateway ${GATEWAY_ID} still exists after destroy" aws bedrock-agentcore-control get-gateway --gateway-identifier "${GATEWAY_ID}" --region "${REGION}"
assert_gone "gateway role ${ROLE_NAME} still exists after destroy" aws iam get-role --role-name "${ROLE_NAME}"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET:-}" --key "${STATE_KEY}"

trap - EXIT INT TERM
rm -f "${DEPLOY_LOG}"
echo "[verify] PASS — agentcore-gateway-role-propagation (targets created beside their gateway role's policy, moved and rolled back, then destroyed)"
