#!/usr/bin/env bash

set -euo pipefail

# Only a not-found error means gone; the `aws` first-arg guard stops a shell "command not found"
# passing as not-found.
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

REGION="${AWS_REGION:-us-east-1}"
OVERRIDE_STACK="CdkdCcApiOverride"
TRANSITION_STACK="CdkdCcApiTransition"
OVERRIDE_KEY="cdkd/${OVERRIDE_STACK}/${REGION}/state.json"
TRANSITION_KEY="cdkd/${TRANSITION_STACK}/${REGION}/state.json"
OVERRIDE_API_NAME="cdkd-cc-api-override-probe"
TRANSITION_API_NAME="cdkd-cc-api-transition-probe"
PROBE_ROUTE="GET /cdkd-2648-probe"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

api_record() { # usage: api_record "<state json>" <jq field>
  printf '%s' "$1" | jq -r --arg f "$2" '[.resources | to_entries[] | select(.value.resourceType == "AWS::ApiGatewayV2::Api") | .value[$f] // ""] | first // ""'
}

# Project rows, not `length(...)`, which `--output text` applies per page.
probe_route_ids() { # usage: probe_route_ids <api-id>
  aws apigatewayv2 get-routes --api-id "$1" --region "${REGION}" \
    --query "Items[?RouteKey=='${PROBE_ROUTE}'].RouteId" --output text
}

require_api_id() { # usage: require_api_id <label> <api-id>
  case "$2" in
    '' | null)
      echo "FAIL: no AWS::ApiGatewayV2::Api physicalId in the $1 state record" >&2
      exit 1
      ;;
  esac
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS probes"
  set +eu
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${OVERRIDE_STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
    node "${LOCAL_DIST}" state destroy "${TRANSITION_STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  # Delete by exact name, never a prefix: an empty or loose prefix could hit unrelated APIs.
  for api_name in "${OVERRIDE_API_NAME}" "${TRANSITION_API_NAME}"; do
    for api_id in $(aws apigatewayv2 get-apis --region "${REGION}" \
        --query "Items[?Name=='${api_name}'].ApiId" --output text 2>/dev/null); do
      aws apigatewayv2 delete-api --api-id "${api_id}" --region "${REGION}" >/dev/null 2>&1 || true
    done
  done
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${OVERRIDE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/${TRANSITION_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${OVERRIDE_STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${TRANSITION_STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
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

echo "==> Step 0: trigger premise guard"
if ! (cd "${PWD}/../../.." && node --input-type=module -e "
const mod = await import('./src/provisioning/property-coverage.generated.ts');
const table = Object.values(mod).find((v) => v instanceof Map);
const cov = table && table.get('AWS::ApiGatewayV2::Api');
if (!cov || !cov.sdkUnwired || !cov.sdkUnwired.has('Body')) process.exit(1);
"); then
  echo "FAIL: AWS::ApiGatewayV2::Api.Body is no longer SDK-unwired — the trigger" >&2
  echo "      was backfilled and this fixture's premise is dead. Do NOT debug the" >&2
  echo "      deploy: pick the next durable SDK-unwired trigger per the selection" >&2
  echo "      rule in ../cc-api-fallback/lib/cc-api-fallback-stack.ts (issue 2473)," >&2
  echo "      and move this fixture with it (issue 2648)." >&2
  exit 1
fi
echo "    OK: Body is still SDK-unwired (premise holds)"

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  pnpm install --ignore-workspace --prefer-offline
fi

echo "==> Pre-run cleanup"
cleanup

# Deliberately the deprecated flag spelling, to keep the alias covered against real AWS.
echo "==> Phase 1A: deploy ${OVERRIDE_STACK} with --allow-unsupported-properties (item 3 override path)"
node "${LOCAL_DIST}" deploy "${OVERRIDE_STACK}" \
  --allow-unsupported-properties "AWS::ApiGatewayV2::Api:Body" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

OVERRIDE_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${OVERRIDE_KEY}" - 2>/dev/null)
if [ -z "${OVERRIDE_STATE}" ]; then
  echo "FAIL: no state file at s3://${STATE_BUCKET}/${OVERRIDE_KEY} after override deploy" >&2
  exit 1
fi

OVERRIDE_PROVISIONED=$(api_record "${OVERRIDE_STATE}" provisionedBy)
if [ "${OVERRIDE_PROVISIONED}" != "sdk" ]; then
  echo "FAIL: OverrideStack HTTP API has provisionedBy='${OVERRIDE_PROVISIONED}', expected 'sdk' (--allow-unsupported-properties should keep it on SDK)" >&2
  echo "${OVERRIDE_STATE}" | jq .
  exit 1
fi
echo "    OK: OverrideStack HTTP API provisionedBy == 'sdk' (override forced SDK path)"

OVERRIDE_API_ID=$(api_record "${OVERRIDE_STATE}" physicalId)
require_api_id OverrideStack "${OVERRIDE_API_ID}"
OVERRIDE_ROUTES=$(probe_route_ids "${OVERRIDE_API_ID}")
if [ -n "${OVERRIDE_ROUTES}" ]; then
  echo "FAIL: OverrideStack HTTP API ${OVERRIDE_API_ID} has route '${PROBE_ROUTE}' (${OVERRIDE_ROUTES}) — the override should have left Body unwritten, so no route should exist" >&2
  exit 1
fi
echo "    OK: OverrideStack HTTP API ${OVERRIDE_API_ID} has no '${PROBE_ROUTE}' route (Body left unwritten, as overridden)"

echo "==> Phase 1B: deploy ${TRANSITION_STACK} WITHOUT Body (item 4 baseline → SDK route)"
unset CDKD_INTEG_USE_SDK_UNWIRED
node "${LOCAL_DIST}" deploy "${TRANSITION_STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

TRANSITION_STATE_1=$(aws s3 cp "s3://${STATE_BUCKET}/${TRANSITION_KEY}" - 2>/dev/null)
TRANSITION_PROVISIONED_1=$(api_record "${TRANSITION_STATE_1}" provisionedBy)
if [ "${TRANSITION_PROVISIONED_1}" != "sdk" ]; then
  echo "FAIL: TransitionStack HTTP API has provisionedBy='${TRANSITION_PROVISIONED_1}' after baseline deploy, expected 'sdk' (no SDK-unwired property in template → SDK route)" >&2
  echo "${TRANSITION_STATE_1}" | jq .
  exit 1
fi
echo "    OK: TransitionStack HTTP API provisionedBy == 'sdk' (baseline, no SDK-unwired property in template)"

TRANSITION_API_ID_1=$(api_record "${TRANSITION_STATE_1}" physicalId)
require_api_id "TransitionStack baseline" "${TRANSITION_API_ID_1}"
TRANSITION_ROUTES_1=$(probe_route_ids "${TRANSITION_API_ID_1}")
if [ -n "${TRANSITION_ROUTES_1}" ]; then
  echo "FAIL: TransitionStack HTTP API has route '${PROBE_ROUTE}' after baseline deploy — fixture forgot to omit Body" >&2
  exit 1
fi
echo "    OK: TransitionStack HTTP API ${TRANSITION_API_ID_1} has no '${PROBE_ROUTE}' route yet (baseline)"

echo "==> Phase 2: re-deploy ${TRANSITION_STACK} defined by Body (item 4 mid-life SDK→CC flip)"
export CDKD_INTEG_USE_SDK_UNWIRED=true
node "${LOCAL_DIST}" deploy "${TRANSITION_STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes
unset CDKD_INTEG_USE_SDK_UNWIRED

TRANSITION_STATE_2=$(aws s3 cp "s3://${STATE_BUCKET}/${TRANSITION_KEY}" - 2>/dev/null)
TRANSITION_PROVISIONED_2=$(api_record "${TRANSITION_STATE_2}" provisionedBy)
if [ "${TRANSITION_PROVISIONED_2}" != "cc-api" ]; then
  echo "FAIL: TransitionStack HTTP API has provisionedBy='${TRANSITION_PROVISIONED_2}' after the template moved onto Body, expected 'cc-api' (mid-life SDK→CC re-route)" >&2
  echo "${TRANSITION_STATE_2}" | jq .
  exit 1
fi
echo "    OK: TransitionStack HTTP API provisionedBy flipped 'sdk' → 'cc-api' (mid-life re-route fired)"

TRANSITION_API_ID_2=$(api_record "${TRANSITION_STATE_2}" physicalId)
require_api_id "TransitionStack post-flip" "${TRANSITION_API_ID_2}"
if [ "${TRANSITION_API_ID_2}" = "${TRANSITION_API_ID_1}" ]; then
  echo "FAIL: TransitionStack HTTP API kept physicalId '${TRANSITION_API_ID_1}' across the flip, expected a replacement (ProtocolType is create-only and left the template)" >&2
  exit 1
fi
assert_gone "TransitionStack SDK-minted HTTP API ${TRANSITION_API_ID_1} still exists after the replacement" aws apigatewayv2 get-api --api-id "${TRANSITION_API_ID_1}" --region "${REGION}"
echo "    OK: TransitionStack HTTP API replaced ${TRANSITION_API_ID_1} → ${TRANSITION_API_ID_2}, the SDK-minted one is gone"

TRANSITION_ROUTES_2=$(probe_route_ids "${TRANSITION_API_ID_2}")
if [ -z "${TRANSITION_ROUTES_2}" ]; then
  echo "FAIL: TransitionStack HTTP API ${TRANSITION_API_ID_2} has no '${PROBE_ROUTE}' route after the CC re-route (CC should have forwarded Body)" >&2
  exit 1
fi
echo "    OK: TransitionStack Body reached AWS via CC API (route '${PROBE_ROUTE}' = ${TRANSITION_ROUTES_2})"

echo "==> Phase 3: destroy both stacks"
node "${LOCAL_DIST}" destroy "${OVERRIDE_STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force
node "${LOCAL_DIST}" destroy "${TRANSITION_STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force

assert_gone "OverrideStack HTTP API ${OVERRIDE_API_ID} still exists after destroy" aws apigatewayv2 get-api --api-id "${OVERRIDE_API_ID}" --region "${REGION}"
assert_gone "TransitionStack HTTP API ${TRANSITION_API_ID_2} still exists after destroy" aws apigatewayv2 get-api --api-id "${TRANSITION_API_ID_2}" --region "${REGION}"
echo "    OK: both HTTP API probes are gone"

assert_gone "OverrideStack state file still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${OVERRIDE_KEY}"
assert_gone "TransitionStack state file still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${TRANSITION_KEY}"
echo "    OK: both state files are gone"

echo ""
echo "==> cc-api-fallback-transitions test passed (#634 items 3 + 4 verified end-to-end)"
