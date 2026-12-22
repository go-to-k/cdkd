#!/usr/bin/env bash

set -euo pipefail

# The first-arg guard stops a missing assert_gone description passing silently: "command not
# found" matches not-found.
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

STACK="CdkdEcsGatewayRolePropagationExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCK_KEY="cdkd/${STACK}/${REGION}/lock.json"
# Must match the gateway name in lib/ecs-gateway-role-propagation-stack.ts.
GATEWAY_NAME="cdkd-ecs-gw-role-propagation"
RUN_ID="$(date +%s)-$$"
export CDKD_INTEG_RUN_ID="${RUN_ID}"
RUN_TAG_KEY="cdkd-integ-run-id"
RUN_STARTED_EPOCH="$(date +%s)"
# Until the deploy starts, cleanup must touch nothing: any state or same-named gateway is someone
# else's.
DEPLOY_STARTED=0

LOCAL_DIST="${PWD}/../../../dist/cli.js"
DEPLOY_LOG="$(mktemp -t cdkd-ecs-gw-role-propagation.XXXXXX)"

# State may miss a created gateway: delete by name only with this run's tag. Subshell keeps `set
# +eu` local.
sweep_owned() { (
  set +eu
  [ "${DEPLOY_STARTED}" = "1" ] || exit 0
  case "${GATEWAY_NAME}|${RUN_ID}" in
    "cdkd-ecs-gw-role-propagation|"?*) ;;
    *)
      echo "WARN: teardown sweep refused: unexpected gateway name '${GATEWAY_NAME}' or empty run id" >&2
      exit 0
      ;;
  esac
  local gw gw_tags i
  for gw in $(aws ecs list-gateways --names "${GATEWAY_NAME}" --region "${REGION}" --output json 2>/dev/null \
    | jq -r --arg n "${GATEWAY_NAME}" '.gateways[]? | select(.name == $n and .status != "DELETED") | .gatewayArn'); do
    # A failed tag read leaves the gateway alone: never assume ownership.
    gw_tags=$(aws ecs list-tags-for-resource --resource-arn "${gw}" --region "${REGION}" --output json 2>/dev/null)
    if ! printf '%s' "${gw_tags}" | jq -e --arg k "${RUN_TAG_KEY}" --arg v "${RUN_ID}" \
      '[.tags[]? | select((.key // .Key) == $k and (.value // .Value) == $v)] | length > 0' >/dev/null; then
      echo "    sweep: leaving gateway ${gw} alone (no ${RUN_TAG_KEY}=${RUN_ID} tag)"
      continue
    fi
    echo "    sweep: deleting gateway ${gw}"
    for i in $(seq 1 60); do
      aws ecs delete-gateway --no-cli-auto-prompt --gateway "${gw}" --region "${REGION}" >/dev/null 2>&1
      [ "$(aws ecs list-gateways --names "${GATEWAY_NAME}" --region "${REGION}" --output json 2>/dev/null \
        | jq -r --arg a "${gw}" '[.gateways[]? | select(.gatewayArn == $a and .status != "DELETED")] | length')" = "0" ] && break
      sleep 10
    done
  done
) }

cleanup() {
  echo "==> Cleanup: dropping this run's state + AWS resources"
  set +eu
  rm -f "${DEPLOY_LOG}"
  if [ "${DEPLOY_STARTED}" != "1" ]; then
    echo "    nothing deployed by this run; leaving state and resources alone"
    set -eu
    return 0
  fi
  if [ -x "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --yes --state-bucket "${STATE_BUCKET:-}" --region "${REGION}"
    rc=$?
    if [ "${rc}" != "0" ]; then
      # An unrecorded gateway's ALB blocks subnet/VPC deletes: sweep it, then destroy again.
      sweep_owned
      node "${LOCAL_DIST}" state destroy "${STACK}" --yes --state-bucket "${STATE_BUCKET:-}" --region "${REGION}"
      rc=$?
    fi
  else
    rc=0
  fi
  if [ -n "${STATE_BUCKET:-}" ] && [ "${rc}" = "0" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/${LOCK_KEY}" >/dev/null 2>&1 || true
  fi
  sweep_owned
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

# No sweep before pre-flight: anything found now belongs to someone else.
PREFLIGHT_GATEWAYS=$(aws ecs list-gateways --names "${GATEWAY_NAME}" --region "${REGION}" --output json \
  | jq -r --arg n "${GATEWAY_NAME}" '[.gateways[]? | select(.name == $n and .status != "DELETED")] | length')
if [ "${PREFLIGHT_GATEWAYS}" != "0" ]; then
  echo "FAIL: pre-flight: ECS gateway ${GATEWAY_NAME} already exists (not DELETED); delete it before running this fixture" >&2
  exit 1
fi
if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"; then
  echo "FAIL: pre-flight: state ${STATE_KEY} already exists (another run, or a leftover); destroy it before running this fixture" >&2
  exit 1
fi
if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${LOCK_KEY}"; then
  echo "FAIL: pre-flight: ${LOCK_KEY} exists (a live peer run, or a leftover lock); clear it with: node dist/cli.js force-unlock ${STACK} --stack-region ${REGION} --state-bucket ${STATE_BUCKET}" >&2
  exit 1
fi

echo "==> Phase 1: deploy the infrastructure role and the gateway together (no head start)"
DEPLOY_STARTED=1
if ! env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --verbose 2>&1 | tee "${DEPLOY_LOG}"; then
  echo "FAIL: phase 1: the deploy failed. If the gateway CREATE was rejected with 'Could not assume the infrastructure role' or 'AWS was not able to validate the provided access credentials (Service: Ecs,', the IAM-propagation retry for go-to-k/cdkd#5661 did not cover it" >&2
  exit 1
fi

DEPLOY_PLAIN="$(sed 's/\x1b\[[0-9;]*m//g' "${DEPLOY_LOG}")"
DEBUG_LINES="$(grep -ciE '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z +debug ' <<< "${DEPLOY_PLAIN}" || true)"
[ "${DEBUG_LINES}" -gt 0 ] ||
  { echo "FAIL: phase 1 deploy log holds no debug lines -- the retry report below would be vacuous" >&2; exit 1; }
# A failed create in a successful deploy was retried; no retry line means its wording in retry.ts
# drifted.
if grep -qE "CREATE Gateway: FAILED" <<< "${DEPLOY_PLAIN}" &&
  ! grep -qE "Retrying Gateway in .*\(attempt [0-9]+/[0-9]+" <<< "${DEPLOY_PLAIN}"; then
  echo "FAIL: the phase 1 log shows a failed gateway create but no retry line for it -- the retry line's wording changed; update this fixture" >&2
  exit 1
fi
# Report only, do not assert: the race is intermittent. The wordings below must match
# src/deployment/retryable-errors/patterns.ts.
RETRY_LINES="$(grep -E 'Retrying Gateway in .*\(attempt [0-9]+/[0-9]+' <<< "${DEPLOY_PLAIN}" || true)"
RETRY_LINE_COUNT="$(grep -c . <<< "${RETRY_LINES}" || true)"
echo "    gateway retry lines during phase 1: ${RETRY_LINE_COUNT} (debug lines captured: ${DEBUG_LINES})"
WORDING_RETRIES=0
while IFS= read -r wording; do
  [ -n "${wording}" ] || continue
  n="$(grep -cF "${wording}" <<< "${RETRY_LINES}" || true)"
  WORDING_RETRIES=$((WORDING_RETRIES + n))
  echo "      ${n}  ${wording}"
done <<'PROPAGATION_WORDINGS'
Could not assume the infrastructure role
AWS was not able to validate the provided access credentials (Service: Ecs,
PROPAGATION_WORDINGS
if [ "${WORDING_RETRIES}" = "0" ]; then
  echo "    NOTE: go-to-k/cdkd#5661: no gateway retry line carried either #5661 wording this run, so this run did not exercise the retry"
else
  echo "    OK: go-to-k/cdkd#5661: the gateway create was retried ${WORDING_RETRIES} time(s) on the #5661 wordings and then succeeded"
fi

STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")"
read_state() { # $1 = python expression over `s` (the state in STATE_JSON)
  printf '%s' "${STATE_JSON}" | python3 -c "import json, sys; s = json.load(sys.stdin); print($1)"
}
GATEWAY_ARN="$(read_state "s['resources']['Gateway']['physicalId']")"
GATEWAY_ROUTE="$(read_state "s['resources']['Gateway'].get('provisionedBy', '')")"
ROLE_NAME="$(read_state "s['resources']['GatewayInfraRole920B8030']['physicalId']")"

if [ "${GATEWAY_ROUTE}" != "cc-api" ]; then
  echo "FAIL: phase 1: Gateway provisionedBy='${GATEWAY_ROUTE}', expected cc-api" >&2
  exit 1
fi
echo "    OK: Gateway is on Cloud Control (${GATEWAY_ARN})"

ROLE_ARN="$(aws iam get-role --role-name "${ROLE_NAME}" --query 'Role.Arn' --output text)"
ROLE_CREATED="$(aws iam get-role --role-name "${ROLE_NAME}" --query 'Role.CreateDate' --output text)"
ROLE_CREATED_EPOCH="$(python3 -c "import sys, datetime; print(int(datetime.datetime.fromisoformat(sys.argv[1].replace('Z', '+00:00')).timestamp()))" "${ROLE_CREATED}")"
if [ "${ROLE_CREATED_EPOCH}" -lt "${RUN_STARTED_EPOCH}" ]; then
  echo "FAIL: phase 1: role ${ROLE_NAME} was created at ${ROLE_CREATED}, before this run started -- the gateway did not race a fresh role" >&2
  exit 1
fi
echo "    OK: infrastructure role ${ROLE_NAME} was created by this deploy (${ROLE_CREATED})"

GATEWAY_JSON="$(aws ecs describe-gateway --gateway "${GATEWAY_ARN}" --region "${REGION}" --output json)"
GATEWAY_ROLE="$(jq -r '.gateway.infrastructureRoleArn // "MISSING"' <<< "${GATEWAY_JSON}")"
GATEWAY_STATUS="$(jq -r '.gateway.status // "MISSING"' <<< "${GATEWAY_JSON}")"
if [ "${GATEWAY_ROLE}" != "${ROLE_ARN}" ]; then
  echo "FAIL: phase 1: gateway infrastructureRoleArn '${GATEWAY_ROLE}' != this deploy's role '${ROLE_ARN}'" >&2
  exit 1
fi
if [ "${GATEWAY_STATUS}" != "ACTIVE" ]; then
  echo "FAIL: phase 1: gateway status '${GATEWAY_STATUS}', expected ACTIVE" >&2
  exit 1
fi
echo "    OK: gateway is ACTIVE and bound to the fresh role"

echo "==> Phase 2: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

# DeleteGateway is async and lists the gateway as DELETED for a while; a failed read must not
# count as gone.
REMAINING=""
for _ in $(seq 1 30); do
  LISTING="$(aws ecs list-gateways --names "${GATEWAY_NAME}" --region "${REGION}" --output json)"
  REMAINING="$(jq -r --arg a "${GATEWAY_ARN}" '[.gateways[]? | select(.gatewayArn == $a and .status != "DELETED")] | length' <<< "${LISTING}")"
  [ "${REMAINING}" = "0" ] && break
  sleep 10
done
if [ "${REMAINING}" != "0" ]; then
  echo "FAIL: gateway ${GATEWAY_ARN} is not DELETED 5 minutes after destroy" >&2
  exit 1
fi
echo "    OK: gateway deleted"
assert_gone "infrastructure role ${ROLE_NAME} still exists after destroy" aws iam get-role --role-name "${ROLE_NAME}"
VPC_ID="$(printf '%s' "${STATE_JSON}" | python3 -c "import json, sys; s = json.load(sys.stdin); print(s['resources']['Vpc8378EB38']['physicalId'])")"
assert_gone "VPC ${VPC_ID} still exists after destroy" aws ec2 describe-vpcs --vpc-ids "${VPC_ID}" --region "${REGION}"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

trap - EXIT INT TERM
rm -f "${DEPLOY_LOG}"
echo "[verify] PASS — ecs-gateway-role-propagation (gateway created in the same deploy as its infrastructure role, then destroyed)"
