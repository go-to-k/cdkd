#!/usr/bin/env bash
# verify.sh - cdkd bedrock-agentcore integ + removal of Runtime properties (#1160).
#
# Deploys the fixture (a code-asset and a Docker-asset AgentCore Runtime),
# then redeploys with CDKD_TEST_REMOVAL=true, where the code runtime drops
# Description, AuthorizerConfiguration, ProtocolConfiguration,
# LifecycleConfiguration and EnvironmentVariables. A CloudFormation A/B
# (us-east-1) cleared each removed field, the lifecycle back to the service
# defaults 900 / 28800. UpdateAgentRuntime is a full replace, so cdkd omitting
# a field is that reset; this run pins it against a regression to merge
# semantics (filling an absent field from the previous template). Phase 1
# also pins the authorizer private endpoint's tag keys, sent and read back
# verbatim (issue #5433), and the issue #2762 backfill: the top-level Tags,
# RequestHeaderConfiguration and FilesystemConfigurations reach AWS on the
# SDK route, and the removal phase clears all three. Phase 1 also pins
# issue #7967: a runtime with no top-level Tags whose PrivateEndpointOverrides
# ManagedVpcResource carries Tags holds no user tag after create (AWS copies
# the nested tags onto it; CloudFormation's runtime holds none), and issue
# #7969: the Cloud Control-routed gateway twin holds none either. Phase 1b redeploys
# with RequestHeaderConfiguration {} and expects the refusal (issue #7921).
# Then destroys clean.
#
# Required env vars:
#   STATE_BUCKET - cdkd state bucket (e.g. cdkd-state-{accountId})
#   AWS_REGION   - defaults to us-east-1
# Requires a running Docker daemon (the Docker-asset runtime is built locally).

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

STACK="BedrockAgentcoreStack"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
CODE_RUNTIME_LOGICAL_ID="CodeRuntime71A3EE1C"
DOCKER_RUNTIME_LOGICAL_ID="DockerRuntime395AC11E"
COPY_TAGS_RUNTIME_LOGICAL_ID="CopyTagsRuntime74B21E2C"
COPY_TAGS_GATEWAY_LOGICAL_ID="CopyTagsGateway"
AUTH_POOL_LOGICAL_ID="AuthPool6048658F"

LOCAL_DIST="${PWD}/../../../dist/cli.js"
DRIFT_JSON="$(mktemp)"
EMPTY_HEADERS_LOG="$(mktemp)"

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  rm -f "${DRIFT_JSON}" "${EMPTY_HEADERS_LOG}"
  destroy_rc=0
  if [ -x "${LOCAL_DIST}" ]; then
    env -u CDKD_TEST_REMOVAL node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" --yes >/dev/null 2>&1
    destroy_rc=$?
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    if [ "${destroy_rc}" -eq 0 ]; then
      aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    fi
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
  echo "FAIL: local binary not built at ${LOCAL_DIST} - run 'vp run build' from repo root first" >&2
  exit 1
fi

if ! docker info >/dev/null 2>&1; then
  echo "FAIL: no running Docker daemon (the DockerRuntime asset is built locally)" >&2
  exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  npm install
fi

echo "==> Pre-run cleanup"
cleanup

# Prints a resource's physical id from the cdkd state record.
physical_id() { # usage: physical_id <logical-id>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r --arg l "$1" '.resources[$l].physicalId // empty'
}

# Waits (bounded) until the runtime settles at READY: create and update are
# asynchronous, and a read while UPDATING can still show the old version.
wait_ready() { # usage: wait_ready <runtime-id>
  local status=""
  for _ in $(seq 1 120); do
    status=$(aws bedrock-agentcore-control get-agent-runtime --agent-runtime-id "$1" \
      --region "${REGION}" --query status --output text) || return 1
    case "${status}" in
      READY) return 0 ;;
      *FAILED)
        echo "FAIL: runtime $1 is ${status}: $(aws bedrock-agentcore-control get-agent-runtime --agent-runtime-id "$1" --region "${REGION}" --query failureReason --output text 2>&1)" >&2
        exit 1
        ;;
    esac
    sleep 5
  done
  echo "FAIL: runtime $1 did not reach READY within 600s (last status '${status}')" >&2
  exit 1
}

# The AWS CLI prints NOTHING (rc 0) when a `--query` result is empty or falsy
# (`{}`, `[]`, `null`, `0`), so every projection below reads the raw JSON and
# projects with jq instead (issue #2762).
#
# Prints the code runtime's five #1160 fields as one compact JSON object
# (null for an absent one); the authorizer is reduced to its allowed clients.
runtime_fields() { # usage: runtime_fields <runtime-id>
  local raw
  raw=$(aws bedrock-agentcore-control get-agent-runtime --agent-runtime-id "$1" --region "${REGION}" \
    --output json) || return 1
  printf '%s' "${raw}" | jq -c -S '{description: .description, authorizer: .authorizerConfiguration.customJWTAuthorizer.allowedClients, protocol: .protocolConfiguration.serverProtocol, lifecycle: .lifecycleConfiguration, env: .environmentVariables}'
}

# Issue #2762: the code runtime's backfilled fields as one compact JSON object
# (null for an absent one or an empty list, an empty Tags map as {}).
backfill_fields() { # usage: backfill_fields <runtime-id>
  local raw arn tags_raw tags
  raw=$(aws bedrock-agentcore-control get-agent-runtime --agent-runtime-id "$1" --region "${REGION}" \
    --output json) || return 1
  arn=$(printf '%s' "${raw}" | jq -r '.agentRuntimeArn // empty') || return 1
  [ -n "${arn}" ] || { echo "FAIL: get-agent-runtime $1 returned no agentRuntimeArn" >&2; return 1; }
  tags_raw=$(aws bedrock-agentcore-control list-tags-for-resource --resource-arn "${arn}" --region "${REGION}" \
    --output json) || return 1
  # An empty response body is no tags too, never a parse failure.
  tags=$(printf '%s' "${tags_raw:-{\}}" | jq -c '.tags // {}') \
    || { echo "FAIL: list-tags-for-resource ${arn} returned unparseable JSON: ${tags_raw}" >&2; return 1; }
  printf '%s' "${raw}" | jq -c -S --argjson tags "${tags}" \
    'def nonempty: if . == [] then null else . end;
     {headers: (.requestHeaderConfiguration.requestHeaderAllowlist | nonempty),
      filesystems: (.filesystemConfigurations | nonempty), tags: $tags}'
}

# Issue #5433: pin the auth VPC to AZ IDs AgentCore serves (names differ per
# account); other regions fall back to the first two AZs.
if [ "${REGION}" = "us-east-1" ]; then
  CDKD_AUTH_AZS=$(aws ec2 describe-availability-zones --region "${REGION}" --zone-ids use1-az1 use1-az2 \
    --query 'sort_by(AvailabilityZones, &ZoneId)[].ZoneName' --output text | tr '\t' ',')
  if [ -z "${CDKD_AUTH_AZS}" ]; then
    echo "FAIL: could not resolve AZ names for use1-az1 / use1-az2" >&2
    exit 1
  fi
  export CDKD_AUTH_AZS
else
  echo "    WARN (issue #5433): auth VPC AZs are UNPINNED outside us-east-1 (the first two AZ names); AgentCore / VPC Lattice may not serve them"
fi

# --- Phase 1: deploy --------------------------------------------------
echo "==> Phase 1: deploy with the local binary"
env -u CDKD_TEST_REMOVAL node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

RUNTIME_ID=$(physical_id "${CODE_RUNTIME_LOGICAL_ID}")
DOCKER_RUNTIME_ID=$(physical_id "${DOCKER_RUNTIME_LOGICAL_ID}")
COPY_TAGS_RUNTIME_ID=$(physical_id "${COPY_TAGS_RUNTIME_LOGICAL_ID}")
COPY_TAGS_GATEWAY_ID=$(physical_id "${COPY_TAGS_GATEWAY_LOGICAL_ID}")
AUTH_POOL_ID=$(physical_id "${AUTH_POOL_LOGICAL_ID}")
AUTH_VPC_ID=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::EC2::VPC") | .value.physicalId] | first // empty')
if [ -z "${AUTH_VPC_ID}" ]; then
  echo "FAIL: the auth VPC (issue #5433) is missing from state" >&2
  exit 1
fi
if [ -z "${RUNTIME_ID}" ] || [ -z "${DOCKER_RUNTIME_ID}" ] || [ -z "${COPY_TAGS_RUNTIME_ID}" ] || [ -z "${COPY_TAGS_GATEWAY_ID}" ] || [ -z "${AUTH_POOL_ID}" ]; then
  echo "FAIL: physical ids missing from state: ${CODE_RUNTIME_LOGICAL_ID}='${RUNTIME_ID}' ${DOCKER_RUNTIME_LOGICAL_ID}='${DOCKER_RUNTIME_ID}' ${COPY_TAGS_RUNTIME_LOGICAL_ID}='${COPY_TAGS_RUNTIME_ID}' ${COPY_TAGS_GATEWAY_LOGICAL_ID}='${COPY_TAGS_GATEWAY_ID}' ${AUTH_POOL_LOGICAL_ID}='${AUTH_POOL_ID}'" >&2
  exit 1
fi
# Issue #2762: the route first, so a pre-fix (Cloud Control) run goes red HERE,
# at this fixture's own assertion, before a route-specific difference later.
P1_ROUTE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r --arg l "${CODE_RUNTIME_LOGICAL_ID}" '.resources[$l].provisionedBy // "<absent>"')
if [ "${P1_ROUTE}" != "sdk" ]; then
  echo "FAIL (issue #2762): the code runtime was provisioned by '${P1_ROUTE}', expected the SDK provider" >&2
  exit 1
fi
wait_ready "${RUNTIME_ID}"
# Issue #1160 baseline: every field holds a non-default value first, so its
# absence afterwards is the removal's doing.
P1_FIELDS=$(runtime_fields "${RUNTIME_ID}")
P1_EXPECTED='{"authorizer":["cdkd-integ-client"],"description":"cdkd integ code runtime","env":{"CDKD_INTEG":"bedrock-agentcore"},"lifecycle":{"idleRuntimeSessionTimeout":600,"maxLifetime":3600},"protocol":"MCP"}'
if [ "${P1_FIELDS}" != "${P1_EXPECTED}" ]; then
  echo "FAIL: code runtime ${RUNTIME_ID} after create: expected ${P1_EXPECTED}, got ${P1_FIELDS}" >&2
  exit 1
fi
echo "    OK: baseline runtime ${RUNTIME_ID} carries all five fields"

# Issue #2762: the backfilled properties reach AWS on the SDK route (Tags keys
# byte-identical), and the runtime stayed on that route.
P1_BACKFILL=$(backfill_fields "${RUNTIME_ID}")
P1_BACKFILL_EXPECTED='{"filesystems":[{"sessionStorage":{"mountPath":"/mnt/cdkd"}}],"headers":["X-Amzn-Bedrock-AgentCore-Runtime-Custom-Cdkd"],"tags":{"Env":"cdkd-integ","lowerKey":"v2762"}}'
if [ "${P1_BACKFILL}" != "${P1_BACKFILL_EXPECTED}" ]; then
  echo "FAIL (issue #2762): code runtime ${RUNTIME_ID} after create: expected ${P1_BACKFILL_EXPECTED}, got ${P1_BACKFILL}" >&2
  exit 1
fi
echo "    OK: Tags / RequestHeaderConfiguration / FilesystemConfigurations reached AWS (issue #2762)"

# Issue #5433: the private endpoint's tag keys reach AWS byte-identical. The
# PascalCase -> camelCase flip used to rewrite them (`Env` -> `env`).
P1_TAGS=$(aws bedrock-agentcore-control get-agent-runtime --agent-runtime-id "${RUNTIME_ID}" --region "${REGION}" \
  --output json | jq -c -S '.authorizerConfiguration.customJWTAuthorizer.privateEndpoint.managedVpcResource.tags')
P1_TAGS_EXPECTED='{"Cost-Center":"5433","Env":"cdkd-integ","lowerKey":"v"}'
if [ "${P1_TAGS}" != "${P1_TAGS_EXPECTED}" ]; then
  echo "FAIL (issue #5433): the authorizer private endpoint's tag keys were rewritten: expected ${P1_TAGS_EXPECTED}, got ${P1_TAGS}" >&2
  exit 1
fi
echo "    OK: private endpoint tag keys sent verbatim (issue #5433)"

# ...and read back verbatim: the camelCase -> PascalCase flip used to turn
# `lowerKey` into `LowerKey`, a phantom drift on the code runtime.
set +e
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json >"${DRIFT_JSON}"
DRIFT_RC=$?
set -e
RT_CLEAN=$(jq --arg l "${CODE_RUNTIME_LOGICAL_ID}" '[.[].clean[] | select(.logicalId == $l)] | length' "${DRIFT_JSON}" 2>/dev/null || echo "?")
RT_DRIFTED=$(jq --arg l "${CODE_RUNTIME_LOGICAL_ID}" '[.[].drifted[] | select(.logicalId == $l)] | length' "${DRIFT_JSON}" 2>/dev/null || echo "?")
if [ "${RT_CLEAN}" != "1" ] || [ "${RT_DRIFTED}" != "0" ]; then
  echo "FAIL (issue #5433): expected the code runtime CLEAN in cdkd drift (clean=${RT_CLEAN} drifted=${RT_DRIFTED} rc=${DRIFT_RC}):" >&2
  cat "${DRIFT_JSON}" >&2
  exit 1
fi
echo "    OK: code runtime reads back drift-clean, tag keys intact (issue #5433)"

# Issue #7967: CreateAgentRuntime sent no top-level tags copies the
# PrivateEndpointOverrides ManagedVpcResource.Tags onto the runtime itself.
# CloudFormation's runtime holds exactly its (absent) top-level Tags, so the
# copied `cdkd-7967` key must be gone once cdkd's create returns. Reserved
# `aws:` keys are AWS's and ignored. The pre-fix run (the fix reverted) is
# the discrimination proof: it leaves {"cdkd-7967":"copied"} here.
wait_ready "${COPY_TAGS_RUNTIME_ID}"
COPY_TAGS_ARN=$(aws bedrock-agentcore-control get-agent-runtime --agent-runtime-id "${COPY_TAGS_RUNTIME_ID}" \
  --region "${REGION}" --output json | jq -r '.agentRuntimeArn // empty')
if [ -z "${COPY_TAGS_ARN}" ]; then
  echo "FAIL (issue #7967): get-agent-runtime ${COPY_TAGS_RUNTIME_ID} returned no agentRuntimeArn" >&2
  exit 1
fi
COPY_TAGS_RAW=$(aws bedrock-agentcore-control list-tags-for-resource --resource-arn "${COPY_TAGS_ARN}" \
  --region "${REGION}" --output json)
COPY_TAGS_USER=$(printf '%s' "${COPY_TAGS_RAW:-{\}}" | jq -c -S '(.tags // {}) | with_entries(select(.key | startswith("aws:") | not))') \
  || { echo "FAIL (issue #7967): list-tags-for-resource ${COPY_TAGS_ARN} returned unparseable JSON: ${COPY_TAGS_RAW}" >&2; exit 1; }
if [ "${COPY_TAGS_USER}" != "{}" ]; then
  echo "FAIL (issue #7967): runtime ${COPY_TAGS_RUNTIME_ID} declares no top-level Tags but holds ${COPY_TAGS_USER} (the nested ManagedVpcResource.Tags AWS copied at create); CloudFormation's holds none" >&2
  exit 1
fi
echo "    OK: the runtime with nested override Tags holds no undeclared tag after create (issue #7967)"

# Issue #7969: the Cloud Control-routed twin. Cloud Control's CreateGateway
# carries no tags when the template declares no top-level Tags, so AWS
# copies the PrivateEndpoint ManagedVpcResource.Tags onto the gateway;
# CloudFormation's holds none. The route first, so the arm cannot pass on
# another route. The pre-fix run (the fix reverted) is the discrimination
# proof: it leaves {"cdkd-7969":"copied"} here.
GW_ROUTE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r --arg l "${COPY_TAGS_GATEWAY_LOGICAL_ID}" '.resources[$l].provisionedBy // "<absent>"')
if [ "${GW_ROUTE}" != "cc-api" ]; then
  echo "FAIL (issue #7969): the gateway was provisioned by '${GW_ROUTE}', expected Cloud Control (cc-api)" >&2
  exit 1
fi
COPY_TAGS_GW_ARN=$(aws bedrock-agentcore-control get-gateway --gateway-identifier "${COPY_TAGS_GATEWAY_ID}" \
  --region "${REGION}" --output json | jq -r '.gatewayArn // empty')
if [ -z "${COPY_TAGS_GW_ARN}" ]; then
  echo "FAIL (issue #7969): get-gateway ${COPY_TAGS_GATEWAY_ID} returned no gatewayArn" >&2
  exit 1
fi
COPY_TAGS_GW_RAW=$(aws bedrock-agentcore-control list-tags-for-resource --resource-arn "${COPY_TAGS_GW_ARN}" \
  --region "${REGION}" --output json)
COPY_TAGS_GW_USER=$(printf '%s' "${COPY_TAGS_GW_RAW:-{\}}" | jq -c -S '(.tags // {}) | with_entries(select(.key | startswith("aws:") | not))') \
  || { echo "FAIL (issue #7969): list-tags-for-resource ${COPY_TAGS_GW_ARN} returned unparseable JSON: ${COPY_TAGS_GW_RAW}" >&2; exit 1; }
if [ "${COPY_TAGS_GW_USER}" != "{}" ]; then
  echo "FAIL (issue #7969): gateway ${COPY_TAGS_GATEWAY_ID} declares no top-level Tags but holds ${COPY_TAGS_GW_USER} (the nested ManagedVpcResource.Tags AWS copied at create); CloudFormation's holds none" >&2
  exit 1
fi
echo "    OK: the Cloud Control gateway with nested Tags holds no undeclared tag after create (issue #7969)"

# --- Phase 1b: an emptied RequestHeaderConfiguration is refused (#7921) ---
# AgentCore, and so CloudFormation, refuses `RequestHeaderConfiguration: {}`
# ("requestHeaderAllowlist must be provided when requestHeaderConfiguration is
# specified"); a pre-fix cdkd left it out of the full-replace UpdateAgentRuntime,
# exited 0 and cleared the live allowlist. The deploy must fail before any call
# and leave the allowlist in place.
echo "==> Phase 1b: RequestHeaderConfiguration {} is refused (issue #7921)"
set +e
env -u CDKD_TEST_REMOVAL CDKD_TEST_EMPTY_REQUEST_HEADERS=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes >"${EMPTY_HEADERS_LOG}" 2>&1
EMPTY_HEADERS_RC=$?
set -e
if [ "${EMPTY_HEADERS_RC}" -eq 0 ]; then
  echo "FAIL (issue #7921): the deploy with RequestHeaderConfiguration {} exited 0; CloudFormation refuses it" >&2
  tail -40 "${EMPTY_HEADERS_LOG}" >&2
  exit 1
fi
if ! grep -qF 'RequestHeaderConfiguration is empty: it declares none of RequestHeaderAllowlist' "${EMPTY_HEADERS_LOG}"; then
  echo "FAIL (issue #7921): the deploy failed (rc=${EMPTY_HEADERS_RC}) without the empty-struct refusal:" >&2
  tail -40 "${EMPTY_HEADERS_LOG}" >&2
  exit 1
fi
P1B_BACKFILL=$(backfill_fields "${RUNTIME_ID}")
if [ "${P1B_BACKFILL}" != "${P1_BACKFILL_EXPECTED}" ]; then
  echo "FAIL (issue #7921): the refused deploy changed code runtime ${RUNTIME_ID}: expected ${P1_BACKFILL_EXPECTED}, got ${P1B_BACKFILL}" >&2
  exit 1
fi
echo "    OK: RequestHeaderConfiguration {} refused before any call, live allowlist kept (issue #7921)"

# --- Phase 2: REMOVAL drops the five fields (issue #1160) ---------------
echo "==> Phase 2: removal (drop Description, AuthorizerConfiguration, ProtocolConfiguration, LifecycleConfiguration, EnvironmentVariables)"
CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

RM_RUNTIME_ID=$(physical_id "${CODE_RUNTIME_LOGICAL_ID}")
if [ "${RM_RUNTIME_ID}" != "${RUNTIME_ID}" ]; then
  echo "FAIL: the code runtime was replaced by the removal (must update in place): '${RUNTIME_ID}' -> '${RM_RUNTIME_ID}'" >&2
  exit 1
fi
P2_ROUTE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r --arg l "${CODE_RUNTIME_LOGICAL_ID}" '.resources[$l].provisionedBy // "<absent>"')
if [ "${P2_ROUTE}" != "sdk" ]; then
  echo "FAIL (issue #2762): the removal moved the code runtime to '${P2_ROUTE}', expected the SDK provider" >&2
  exit 1
fi
wait_ready "${RUNTIME_ID}"
P2_FIELDS=$(runtime_fields "${RUNTIME_ID}")
P2_EXPECTED='{"authorizer":null,"description":null,"env":null,"lifecycle":{"idleRuntimeSessionTimeout":900,"maxLifetime":28800},"protocol":null}'
if [ "${P2_FIELDS}" != "${P2_EXPECTED}" ]; then
  echo "FAIL: the code runtime kept a removed field (issue #1160): expected ${P2_EXPECTED} as CloudFormation leaves it, got ${P2_FIELDS}" >&2
  exit 1
fi
echo "    OK: removed fields cleared and the lifecycle back to 900 / 28800, in place (issue #1160)"

P2_BACKFILL=$(backfill_fields "${RUNTIME_ID}")
P2_BACKFILL_EXPECTED='{"filesystems":null,"headers":null,"tags":{}}'
if [ "${P2_BACKFILL}" != "${P2_BACKFILL_EXPECTED}" ]; then
  echo "FAIL (issue #2762): the code runtime kept a removed backfilled field: expected ${P2_BACKFILL_EXPECTED}, got ${P2_BACKFILL}" >&2
  exit 1
fi
echo "    OK: Tags untagged, RequestHeaderConfiguration / FilesystemConfigurations cleared (issue #2762)"

# Issue #5433, LOG-ONLY: AgentCore keeps the managed Lattice resource gateway
# after the authorizer is removed and deletes it with the runtime (measured
# with CloudFormation in us-east-1: still ACTIVE 10 min after the removal,
# gone about 1 min into the runtime's delete). Recorded, never a failure;
# Phase 3's VPC-gone assertion is the gate, and the stack orders the
# runtime's delete before the VPC's. A probe ERROR still fails loudly.
enis=$(aws ec2 describe-network-interfaces --region "${REGION}" --filters "Name=vpc-id,Values=${AUTH_VPC_ID}" "Name=description,Values=Resource Gateway Interface*" \
  --output json | jq '.NetworkInterfaces | length') \
  || { echo "FAIL (issue #5433): the ENI probe on auth VPC ${AUTH_VPC_ID} failed" >&2; exit 1; }
echo "    NOTE (issue #5433): ${enis} resource gateway interface(s) in auth VPC ${AUTH_VPC_ID} after the private endpoint was removed (expected: kept until the runtime is deleted)"

# --- Phase 3: destroy -------------------------------------------------
echo "==> Phase 3: destroy"
env -u CDKD_TEST_REMOVAL node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force

# DeleteAgentRuntime is asynchronous: poll (bounded) until the read says gone.
for RT in "${RUNTIME_ID}" "${DOCKER_RUNTIME_ID}" "${COPY_TAGS_RUNTIME_ID}"; do
  gone=false
  for _ in $(seq 1 36); do
    if gone_probe aws bedrock-agentcore-control get-agent-runtime --agent-runtime-id "${RT}" --region "${REGION}"; then
      gone=true
      break
    fi
    sleep 5
  done
  if [ "${gone}" != true ]; then
    echo "FAIL: runtime '${RT}' still exists 180s after destroy" >&2
    exit 1
  fi
done
echo "    OK: all three runtimes are gone"

# Issue #7969: the gateway, polled the same way.
gone=false
for _ in $(seq 1 36); do
  if gone_probe aws bedrock-agentcore-control get-gateway --gateway-identifier "${COPY_TAGS_GATEWAY_ID}" --region "${REGION}"; then
    gone=true
    break
  fi
  sleep 5
done
if [ "${gone}" != true ]; then
  echo "FAIL: gateway '${COPY_TAGS_GATEWAY_ID}' still exists 180s after destroy" >&2
  exit 1
fi
echo "    OK: the gateway is gone"

assert_gone "user pool '${AUTH_POOL_ID}' still exists after destroy" aws cognito-idp describe-user-pool --user-pool-id "${AUTH_POOL_ID}" --region "${REGION}"
echo "    OK: auth user pool is gone"

assert_gone "auth VPC '${AUTH_VPC_ID}' still exists after destroy" aws ec2 describe-vpcs --vpc-ids "${AUTH_VPC_ID}" --region "${REGION}"
echo "    OK: auth VPC is gone"

assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state file is gone"

echo ""
echo "==> bedrock-agentcore test passed (removed Runtime fields cleared + clean destroy)"
