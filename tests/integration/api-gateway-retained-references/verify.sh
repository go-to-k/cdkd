#!/usr/bin/env bash
# #8328 — dropping a template Ref via Cloud Control leaves a live reference
# which blocks deletion of the integration or deployment until its owner is gone.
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
STACK="CdkdApiGatewayRetainedReferencesExample"
REGION="${AWS_REGION:-us-east-1}"
LOCAL_DIST="$(cd ../../../dist && pwd)/cli.js"
[ -n "${STATE_BUCKET:-}" ] || { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ -f "${LOCAL_DIST}" ] || { echo "FAIL: build dist first" >&2; exit 1; }

CDKD_TEST_RUN_ID="$(node -p "require('node:crypto').randomBytes(8).toString('hex')")"
export CDKD_TEST_RUN_ID
NAME="${STACK}-${CDKD_TEST_RUN_ID}"
STATE_PREFIX="cdkd-8328-${CDKD_TEST_RUN_ID}"
STATE_KEY="${STATE_PREFIX}/${STACK}/${REGION}/state.json"
LOCK_KEY="${STATE_PREFIX}/${STACK}/${REGION}/lock.json"
echo "==> Run ${NAME} (state key ${STATE_KEY})"

cleanup() { (
  set +eu
  case "${NAME}" in
    CdkdApiGatewayRetainedReferencesExample-?*) ;;
    *) echo "WARN: teardown sweep refused for '${NAME}'" >&2; return 1 ;;
  esac
  node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
    --state-prefix "${STATE_PREFIX}" --region "${REGION}" --yes >/dev/null 2>&1
  # A failed create can leave an API without a state record. Match only
  # the exact names generated for this run. Each API owns all its children.
  aws apigatewayv2 get-apis --region "${REGION}" --output json |
    jq -r --arg name "${NAME}-ws" '.Items[]? | select(.Name == $name) | .ApiId // empty' |
    while read -r id; do
      aws apigatewayv2 delete-api --api-id "${id}" --region "${REGION}"
    done
  aws apigateway get-rest-apis --region "${REGION}" --output json |
    jq -r --arg name "${NAME}-rest" '.items[]? | select(.name == $name) | .id // empty' |
    while read -r id; do
      aws apigateway delete-rest-api --rest-api-id "${id}" --region "${REGION}"
    done
  aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" >/dev/null
  aws s3 rm "s3://${STATE_BUCKET}/${LOCK_KEY}" --region "${REGION}" >/dev/null
) }
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM
cleanup

fail() { echo "FAIL: $*" >&2; exit 1; }
state() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" | jq -ce '.resources'
}
deploy() {
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --state-prefix "${STATE_PREFIX}" --region "${REGION}" --yes "$@"
}

assert_live_references() {
  local route stage deployment created
  route="$(aws apigatewayv2 get-route --region "${REGION}" --api-id "${WS}" --route-id "${ROUTE}" --query Target --output text)" || return 1
  stage="$(aws apigateway get-stage --region "${REGION}" --rest-api-id "${REST}" --stage-name "${NAME}" --query '[deploymentId,createdDate]' --output text)" || return 1
  read -r deployment created <<<"${stage}"
  [ "${route}" = "${TARGET}" ] || fail "expected Route.Target ${TARGET}, got ${route}"
  [ "${deployment}" = "${DEPLOYMENT}" ] || fail "expected Stage.DeploymentId ${DEPLOYMENT}, got ${deployment}"
  # A replacement stage would have the same physical ID (API ID and name).
  [ -n "${created}" ] && [ "${created}" != None ] || fail "missing Stage.createdDate: ${stage}"
  [ "${STAGE_CREATED:-${created}}" = "${created}" ] || fail "stage recreated: ${STAGE_CREATED} -> ${created}"
  STAGE_CREATED="${created}"
}

with_targets() {
  if [ "$mode" = cc ]; then
    deploy --pin-cc-api Integration --pin-cc-api Deployment "$@"
  else
    deploy "$@"
  fi
}

for mode in cc sdk; do
  echo "==> Verify retained references with $mode targets"
  echo "==> Deploy with both references and recreate their owners via Cloud Control"
  unset CDKD_TEST_REMOVAL CDKD_TEST_TARGETS_ONLY
  if [ "$mode" = cc ]; then
    CDKD_TEST_TARGETS_ONLY=true deploy
    CDKD_TEST_TARGETS_ONLY=true deploy --recreate-via-cc-api Integration --recreate-via-cc-api Deployment --force-stateful-recreation
  fi
  with_targets
  with_targets --recreate-via-cc-api Route --recreate-via-cc-api Stage --force-stateful-recreation
  BEFORE="$(state)"
  WS="$(jq -er '.WebSocketApi.physicalId' <<<"${BEFORE}")"
  REST="$(jq -er '.RestApi.physicalId' <<<"${BEFORE}")"
  ROUTE="$(jq -er '.Route.physicalId | split("|")[1]' <<<"${BEFORE}")"
  INTEGRATION="$(jq -er '.Integration.physicalId' <<<"${BEFORE}")"
  DEPLOYMENT="$(jq -er '.Deployment.physicalId' <<<"${BEFORE}")"
  if [ "$mode" = cc ]; then
    jq -e '.Integration.provisionedBy == "cc-api" and .Deployment.provisionedBy == "cc-api"' <<<"${BEFORE}" >/dev/null || fail "targets did not move to Cloud Control"
    # Integration is api|id. Deployment is id|api.
    [[ "$INTEGRATION" = "$WS|"* && "$DEPLOYMENT" = *"|$REST" ]] || fail "unexpected composite target ids"
    INTEGRATION="${INTEGRATION#*|}"
    DEPLOYMENT="${DEPLOYMENT%|*}"
  fi
  [[ "$INTEGRATION" =~ ^[a-z0-9]+$ && "$DEPLOYMENT" =~ ^[a-z0-9]+$ ]] || fail "expected bare child ids"
  TARGET="integrations/$INTEGRATION"
  jq -e --arg name "${NAME}" --arg target "${TARGET}" --arg deployment "${DEPLOYMENT}" '
    .Route.provisionedBy == "cc-api" and .Stage.provisionedBy == "cc-api" and
    .Route.properties.Target == $target and .Stage.properties.DeploymentId == $deployment and
    (.Route.dependencies | index("Integration") != null) and
    (.Stage.dependencies | index("Deployment") != null) and
    .Stage.physicalId == (.RestApi.physicalId + "|" + $name)
  ' <<<"${BEFORE}" >/dev/null || fail "expected both Cloud Control resources with direct dependencies: ${BEFORE}"

  unset STAGE_CREATED
  assert_live_references

  echo "==> Drop only Route.Target and Stage.DeploymentId, keeping both owners on Cloud Control"
  CDKD_TEST_REMOVAL=true with_targets --pin-cc-api Route --pin-cc-api Stage
  AFTER="$(state)"
  jq -e --argjson before "${BEFORE}" '
    (map_values(.physicalId) == ($before | map_values(.physicalId))) and
    .Route.provisionedBy == "cc-api" and .Stage.provisionedBy == "cc-api" and
    (.Route.properties | has("Target") | not) and (.Stage.properties | has("DeploymentId") | not) and
    ((.Route.dependencies // []) | index("Integration") == null) and
    ((.Stage.dependencies // []) | index("Deployment") == null) and
    .Route.observedProperties.Target == $before.Route.properties.Target and
    .Stage.observedProperties.DeploymentId == $before.Stage.properties.DeploymentId
  ' <<<"${AFTER}" >/dev/null || fail "expected unchanged IDs and both references only in observed properties: ${AFTER}"
  assert_live_references

  echo "==> Destroy must recover both dependencies even if concurrent deletes happen to succeed"
  if ! OUT="$(node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" \
      --state-prefix "${STATE_PREFIX}" --region "${REGION}" --force --verbose 2>&1 | sed $'s/\033\\[[0-9;]*m//g')"; then
    fail "destroy failed with retained API Gateway references: ${OUT}"
  fi
  for edge in \
    'Route (AWS::ApiGatewayV2::Route) must be deleted before Integration (AWS::ApiGatewayV2::Integration)' \
    'Stage (AWS::ApiGateway::Stage) must be deleted before Deployment (AWS::ApiGateway::Deployment)'; do
    grep -Fq "Implicit delete dependency: ${edge}" <<<"${OUT}" || fail "missing delete order: ${edge}; destroy output: ${OUT}"
  done
  assert_gone "WebSocket API ${WS} still exists" aws apigatewayv2 get-api --api-id "${WS}" --region "${REGION}"
  assert_gone "REST API ${REST} still exists" aws apigateway get-rest-api --rest-api-id "${REST}" --region "${REGION}"
  assert_gone "state ${STATE_KEY} still exists" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" --region "${REGION}"
  assert_gone "lock ${LOCK_KEY} still exists" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${LOCK_KEY}" --region "${REGION}"
done
trap - EXIT INT TERM
echo "[verify] PASS — destroy ordered both retained API Gateway references and removed both APIs"
