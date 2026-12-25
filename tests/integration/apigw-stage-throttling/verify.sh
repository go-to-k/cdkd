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

STACK="ApigwStageThrottlingStack"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"

API_NAME="cdkd-stage-throttling-api"
STAGE_NAME="test"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  for lg in $(aws logs describe-log-groups \
    --log-group-name-prefix "/aws/lambda/${STACK}" --region "${REGION}" \
    --query 'logGroups[].logGroupName' --output text 2>/dev/null); do
    aws logs delete-log-group --log-group-name "${lg}" --region "${REGION}" >/dev/null 2>&1 || true
  done
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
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
  echo "FAIL: local binary not built at ${LOCAL_DIST} — run 'vp run build' from repo root first" >&2
  exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  npm install
fi

echo "==> Pre-run cleanup"
cleanup

curl_body_with_retry() {
  local url="$1"
  local body=""
  # A retargeted stage can answer "Missing Authentication Token" for a new route past 30 s; keep
  # the long retry.
  for _ in $(seq 1 24); do
    body="$(curl -fsS "${url}" 2>/dev/null || true)"
    if grep -q '"ok":true' <<<"${body}"; then
      echo "${body}"
      return 0
    fi
    sleep 5
  done
  echo "${body}"
}

route_diagnostics() { # usage: route_diagnostics <route> <function-name> <state-json>
  local route="$1" fn="$2" state="$3"
  set +e
  echo "--- curl -i /${route}:" >&2
  curl -sS -i "${API_URL}/${route}" 2>&1 | head -20 >&2
  echo "--- stage deploymentId / deployments / the deployed snapshot's routes:" >&2
  DEP_ID=$(aws apigateway get-stage --rest-api-id "${API_ID}" --stage-name "${STAGE_NAME}" --region "${REGION}" --query deploymentId --output text)
  echo "${DEP_ID}" >&2
  aws apigateway get-deployment --rest-api-id "${API_ID}" --deployment-id "${DEP_ID}" --embed apisummary --region "${REGION}" --query apiSummary --output json 2>&1 | jq -c 'keys' >&2
  aws apigateway get-deployments --rest-api-id "${API_ID}" --region "${REGION}" --query 'items[].[id,createdDate]' --output text >&2
  RES_ID=$(aws apigateway get-resources --rest-api-id "${API_ID}" --region "${REGION}" --query "items[?path=='/${route}'].id | [0]" --output text)
  echo "--- live integration uri for GET /${route}:" >&2
  aws apigateway get-integration --rest-api-id "${API_ID}" --resource-id "${RES_ID}" --http-method GET --region "${REGION}" --query uri --output text >&2
  echo "--- ${fn} policy:" >&2
  aws lambda get-policy --function-name "${fn}" --region "${REGION}" --query Policy --output text 2>&1 | jq -c '.Statement[] | {Sid, arn: .Condition.ArnLike."AWS:SourceArn"}' >&2
  echo "--- state rows (Method / Deployment / Stage / Permission):" >&2
  echo "${state}" | jq -c '.resources | to_entries[] | select(.value.resourceType | test("ApiGateway::(Method|Deployment|Stage)|Lambda::Permission")) | {k: .key, id: .value.physicalId, uri: .value.properties.Integration.Uri, dep: .value.properties.DeploymentId, fn: .value.properties.FunctionName, src: .value.properties.SourceArn}' >&2
  set -e
}

echo "==> Phase 1: deploy with the local binary"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
if [ -z "${STATE}" ]; then
  echo "FAIL: no state file at s3://${STATE_BUCKET}/${STATE_KEY} after deploy" >&2
  exit 1
fi

STAGE_ROW=$(echo "${STATE}" | jq -r '.resources | to_entries[] | select(.value.resourceType == "AWS::ApiGateway::Stage") | .value')
STAGE_PROVISIONED_BY=$(echo "${STAGE_ROW}" | jq -r '.provisionedBy // "sdk"')
STAGE_PHYSICAL_ID=$(echo "${STAGE_ROW}" | jq -r '.physicalId')
if [ "${STAGE_PROVISIONED_BY}" != "sdk" ]; then
  echo "FAIL: Stage provisionedBy is '${STAGE_PROVISIONED_BY}', expected 'sdk'." >&2
  echo "      Since the #609 backfill every Stage top-level property is" >&2
  echo "      SDK-wired, so a CC-routed Stage means the routing layer" >&2
  echo "      regressed (or a new CFn Stage property landed unwired)." >&2
  exit 1
fi
if [ "${STAGE_PHYSICAL_ID}" != "${STAGE_NAME}" ]; then
  echo "FAIL: Stage physicalId '${STAGE_PHYSICAL_ID}' is not the bare stage name '${STAGE_NAME}'" >&2
  exit 1
fi
echo "    OK: Stage is SDK-provisioned with the bare stage name '${STAGE_PHYSICAL_ID}'"

API_ID=$(aws apigateway get-rest-apis --region "${REGION}" \
  --query "items[?name=='${API_NAME}'].id | [0]" --output text)
if [ -z "${API_ID}" ] || [ "${API_ID}" = "None" ]; then
  echo "FAIL: could not resolve REST API id for '${API_NAME}'" >&2
  exit 1
fi
echo "    Resolved REST API id: ${API_ID}"

FN_NAME=$(echo "${STATE}" | jq -r '.resources | to_entries[] | select(.value.resourceType == "AWS::Lambda::Function") | .value.physicalId')
POLICY=$(aws lambda get-policy --function-name "${FN_NAME}" --region "${REGION}" --query Policy --output text)
if grep -q "${API_ID}/${API_ID}|" <<<"${POLICY}"; then
  echo "FAIL: Lambda Permission SourceArn carries the compound stage id (issue #963 regressed):" >&2
  echo "${POLICY}" | tr ',' '\n' | grep SourceArn >&2
  exit 1
fi
if ! grep -q "${API_ID}/${STAGE_NAME}/GET/hello" <<<"${POLICY}"; then
  echo "FAIL: Lambda Permission SourceArn does not carry the expected .../${STAGE_NAME}/GET/hello:" >&2
  echo "${POLICY}" | tr ',' '\n' | grep SourceArn >&2
  exit 1
fi
echo "    OK: Lambda Permission SourceArn carries the bare stage name (Ref resolved correctly)"

API_URL="https://${API_ID}.execute-api.${REGION}.amazonaws.com/${STAGE_NAME}"
HELLO_BODY="$(curl_body_with_retry "${API_URL}/hello")"
if ! grep -q '"ok":true' <<<"${HELLO_BODY}"; then
  echo "FAIL: GET /hello did not return the Lambda body (the #963 symptom); got: ${HELLO_BODY}" >&2
  exit 1
fi
echo "    OK: GET /hello returns the Lambda body (API functional, not just deployed)"

ACCESS_LOG_ARN="$(aws apigateway get-stage --rest-api-id "${API_ID}" --stage-name "${STAGE_NAME}" \
  --region "${REGION}" --query 'accessLogSettings.destinationArn' --output text)"
ACCESS_LOG_FORMAT="$(aws apigateway get-stage --rest-api-id "${API_ID}" --stage-name "${STAGE_NAME}" \
  --region "${REGION}" --query 'accessLogSettings.format' --output text)"
if [ -z "${ACCESS_LOG_ARN}" ] || [ "${ACCESS_LOG_ARN}" = "None" ]; then
  echo "FAIL: Stage accessLogSettings.destinationArn is empty — AccessLogSetting was dropped (#609 regression)" >&2
  exit 1
fi
if [ -z "${ACCESS_LOG_FORMAT}" ] || [ "${ACCESS_LOG_FORMAT}" = "None" ]; then
  echo "FAIL: Stage accessLogSettings.format is empty — AccessLogSetting was dropped (#609 regression)" >&2
  exit 1
fi
echo "    OK: Stage accessLogSettings delivered (arn=${ACCESS_LOG_ARN})"

THROTTLE_RATE=$(aws apigateway get-stage --rest-api-id "${API_ID}" \
  --stage-name "${STAGE_NAME}" --region "${REGION}" \
  --query 'methodSettings."*/*".throttlingRateLimit' --output text)
if [ "${THROTTLE_RATE}" != "100.0" ] && [ "${THROTTLE_RATE}" != "100" ]; then
  echo "FAIL: stage throttlingRateLimit is '${THROTTLE_RATE}', expected 100" >&2
  exit 1
fi
echo "    OK: Stage MethodSettings throttling reached AWS (via the CC route)"

OLD_DEPLOYMENT_IDS=$(aws apigateway get-deployments --rest-api-id "${API_ID}" \
  --region "${REGION}" --query 'items[].id' --output text)

echo "==> Phase 2: UPDATE (add /items route + change throttling)"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

ITEMS_BODY="$(curl_body_with_retry "${API_URL}/items")"
if ! grep -q '"ok":true' <<<"${ITEMS_BODY}"; then
  echo "FAIL: GET /items (added on update) did not return the Lambda body; got: ${ITEMS_BODY}" >&2
  route_diagnostics items "${FN_NAME}" "$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)"
  exit 1
fi
echo "    OK: GET /items (added on update) serves"

NEW_THROTTLE_RATE=$(aws apigateway get-stage --rest-api-id "${API_ID}" \
  --stage-name "${STAGE_NAME}" --region "${REGION}" \
  --query 'methodSettings."*/*".throttlingRateLimit' --output text)
if [ "${NEW_THROTTLE_RATE}" != "50.0" ] && [ "${NEW_THROTTLE_RATE}" != "50" ]; then
  echo "FAIL: post-update throttlingRateLimit is '${NEW_THROTTLE_RATE}', expected 50" >&2
  exit 1
fi
echo "    OK: updated throttling reached AWS"

NEW_DEPLOYMENT_IDS=$(aws apigateway get-deployments --rest-api-id "${API_ID}" \
  --region "${REGION}" --query 'items[].id' --output text)
DEPLOYMENT_COUNT=$(echo "${NEW_DEPLOYMENT_IDS}" | wc -w | tr -d ' ')
if [ "${DEPLOYMENT_COUNT}" != "1" ]; then
  echo "FAIL: expected exactly 1 Deployment after the update (old one deleted); got: ${NEW_DEPLOYMENT_IDS}" >&2
  exit 1
fi
if [ "${NEW_DEPLOYMENT_IDS}" = "${OLD_DEPLOYMENT_IDS}" ]; then
  echo "FAIL: Deployment id unchanged after the update — the hash-suffixed replacement Deployment did not swap in" >&2
  exit 1
fi
echo "    OK: replacement Deployment swapped in and the old one was deleted"

echo "==> Phase 2b: a method setting added outside cdkd is drift, and the revert removes it (#9287)"
drift_exit() { # usage: drift_exit <want> [flags...]
  local want="$1" got=0
  shift
  DRIFT_OUT="$(CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" "$@" 2>&1 </dev/null)" || got=$?
  echo "${DRIFT_OUT}"
  if [ "${got}" -ne "${want}" ]; then
    echo "FAIL: cdkd drift $* exited ${got}, expected ${want}" >&2
    exit 1
  fi
}
hello_setting() {
  aws apigateway get-stage --rest-api-id "${API_ID}" --stage-name "${STAGE_NAME}" --region "${REGION}" \
    --query 'methodSettings."~1hello/GET".throttlingRateLimit' --output text
}
drift_exit 0
aws apigateway update-stage --rest-api-id "${API_ID}" --stage-name "${STAGE_NAME}" --region "${REGION}" \
  --patch-operations 'op=replace,path=/~1hello/GET/throttling/rateLimit,value=1' </dev/null >/dev/null
case "$(hello_setting)" in 1 | 1.0) ;; *) echo "FAIL: the method setting made outside cdkd did not read back" >&2; exit 1 ;; esac
drift_exit 1
if ! grep -qF 'MethodSettings' <<<"${DRIFT_OUT}" || ! grep -qF '~1hello' <<<"${DRIFT_OUT}"; then
  echo "FAIL: drift did not report the added method setting (#9287)" >&2
  exit 1
fi
drift_exit 0 --revert --yes
if [ "$(hello_setting)" != "None" ]; then
  echo "FAIL: the revert left the added method setting (#9287)" >&2
  exit 1
fi
KEPT_RATE=$(aws apigateway get-stage --rest-api-id "${API_ID}" --stage-name "${STAGE_NAME}" --region "${REGION}" \
  --query 'methodSettings."*/*".throttlingRateLimit' --output text)
if [ "${KEPT_RATE}" != "50.0" ] && [ "${KEPT_RATE}" != "50" ]; then
  echo "FAIL: the revert changed the declared setting (${KEPT_RATE}, expected 50)" >&2
  exit 1
fi
drift_exit 0
echo "    OK: the added method setting was reported and removed; the declared one stayed"

permission_ids() {
  echo "$1" | jq -r '.resources | to_entries[] | select(.value.resourceType == "AWS::Lambda::Permission") | .value.physicalId' | sort
}
policy_sids() {
  aws lambda get-policy --function-name "$1" --region "${REGION}" --query Policy --output text \
    | jq -r '.Statement[].Sid' | sort
}

STATE_BEFORE_REPLACE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)
IDS_BEFORE_REPLACE="$(permission_ids "${STATE_BEFORE_REPLACE}")"
PERMISSION_COUNT=$(echo "${IDS_BEFORE_REPLACE}" | grep -c . || true)
if [ "${PERMISSION_COUNT}" -lt 2 ]; then
  echo "FAIL: expected at least 2 Lambda Permissions before the replacement; got: ${IDS_BEFORE_REPLACE}" >&2
  exit 1
fi
if grep -qvE "^${STACK}-[A-Za-z0-9_-]+-[0-9a-f]{12}\$" <<<"${IDS_BEFORE_REPLACE}"; then
  echo "FAIL: a Lambda Permission statement id is not the generated <StackName>-<LogicalId>-<suffix> form:" >&2
  echo "${IDS_BEFORE_REPLACE}" >&2
  exit 1
fi
if [ "$(policy_sids "${FN_NAME}")" != "${IDS_BEFORE_REPLACE}" ]; then
  echo "FAIL: the function's resource policy Sids differ from the recorded permission ids" >&2
  exit 1
fi
echo "    OK: ${PERMISSION_COUNT} permission(s) carry generated statement ids"

echo "==> Phase 3: REPLACE_FN (named function replaces it and every permission on it)"
CDKD_TEST_UPDATE=true CDKD_TEST_REPLACE_FN=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

NEW_FN_NAME="${STACK}-renamed-handler"
STATE_AFTER_REPLACE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)
RECORDED_FN=$(echo "${STATE_AFTER_REPLACE}" | jq -r '.resources | to_entries[] | select(.value.resourceType == "AWS::Lambda::Function") | .value.physicalId')
if [ "${RECORDED_FN}" != "${NEW_FN_NAME}" ]; then
  echo "FAIL: the function was not replaced: state records '${RECORDED_FN}', expected '${NEW_FN_NAME}'" >&2
  exit 1
fi
assert_gone "the replaced function ${FN_NAME} still exists" aws lambda get-function --function-name "${FN_NAME}" --region "${REGION}"
IDS_AFTER_REPLACE="$(permission_ids "${STATE_AFTER_REPLACE}")"
if [ "$(echo "${IDS_AFTER_REPLACE}" | grep -c . || true)" != "${PERMISSION_COUNT}" ]; then
  echo "FAIL: permission count changed across the replacement: ${IDS_AFTER_REPLACE}" >&2
  exit 1
fi
SHARED_IDS="$(comm -12 <(echo "${IDS_BEFORE_REPLACE}") <(echo "${IDS_AFTER_REPLACE}"))"
if [ -n "${SHARED_IDS}" ]; then
  echo "FAIL: a replaced permission kept its statement id (no new generation): ${SHARED_IDS}" >&2
  exit 1
fi
if [ "$(policy_sids "${NEW_FN_NAME}")" != "${IDS_AFTER_REPLACE}" ]; then
  echo "FAIL: the new function's resource policy Sids differ from the recorded permission ids" >&2
  exit 1
fi
for route in hello items; do
  ROUTE_BODY="$(curl_body_with_retry "${API_URL}/${route}")"
  if ! grep -q '"ok":true' <<<"${ROUTE_BODY}"; then
    echo "FAIL: GET /${route} does not serve after the function replacement; got: ${ROUTE_BODY}" >&2
    route_diagnostics "${route}" "${NEW_FN_NAME}" "${STATE_AFTER_REPLACE}"
    exit 1
  fi
done
echo "    OK: every permission replaced under a new statement id on ${NEW_FN_NAME}, old function gone, routes serve"

echo "==> Phase 4: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

API_ID_AFTER=$(aws apigateway get-rest-apis --region "${REGION}" \
  --query "items[?name=='${API_NAME}'].id | [0]" --output text)
if [ "${API_ID_AFTER}" != "None" ] && [ -n "${API_ID_AFTER}" ]; then
  echo "FAIL: REST API '${API_NAME}' still exists after destroy (id ${API_ID_AFTER})" >&2
  exit 1
fi
echo "    OK: REST API is gone"

assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state file is gone"

echo ""
echo "==> apigw-stage-throttling test passed (#963 CC-routed Stage Ref closed + clean destroy)"
