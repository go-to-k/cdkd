#!/usr/bin/env bash
# Do not run in the same region alongside apigw-stage-props, apigw-stage-throttling or
# apigw-cloudwatch-role-redeploy: all set the account's CloudWatch role.

set -euo pipefail

# The `aws` first-arg guard stops a shell "command not found" from matching the not-found
# signature.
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

STACK="ApiGatewayStack"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"

API_NAME="cdkd-hello-api"
# Must match the user pool names in lib/apigateway-stack.ts.
POOL_NAMES="cdkd-integ-apigateway-pool-a cdkd-integ-apigateway-pool-b"
POOL_A_ARN=""
POOL_B_ARN=""
STAGE_NAME="prod"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

# Must match the role path in lib/apigateway-stack.ts; a pre-run role under it is a leftover and
# is never restored.
ROLE_PATH="/cdkd-integ-apigateway/"
PRE_ACCOUNT_ROLE=""
CALLER_ACCOUNT=""

account_role() {
  local arn
  arn=$(aws apigateway get-account --region "${REGION}" \
    --query cloudwatchRoleArn --output text) || return 1
  [ "${arn}" = "None" ] && arn=""
  printf '%s\n' "${arn}"
}

set_account_role() { # usage: set_account_role <arn-or-empty>
  local i out ops
  # JSON, not shorthand: an IAM role name may contain a comma.
  ops=$(jq -nc --arg v "$1" '[{op: "replace", path: "/cloudwatchRoleArn", value: $v}]') || return 1
  for i in 1 2 3 4 5 6 7 8; do
    if out=$(aws apigateway update-account --region "${REGION}" \
      --patch-operations "${ops}" 2>&1 >/dev/null); then
      return 0
    fi
    grep -q 'TooManyRequests' <<<"${out}" || { echo "${out}" >&2; return 1; }
    sleep 15
  done
  echo "${out}" >&2
  return 1
}

# UpdateAccount refuses a deleted role, so a pre-run role that no longer exists is left unset.
restore_account_role() {
  [ -n "${PRE_ACCOUNT_ROLE}" ] || return 0
  local want now probe
  want="${PRE_ACCOUNT_ROLE}"
  case "${want}" in
    NONE | *":role${ROLE_PATH}"*) want="" ;;
  esac
  now=$(account_role) || return 1
  [ "${now}" = "${want}" ] && return 0
  # Probe only a role in this account: another account's role reads as NoSuchEntity here.
  case "${want}" in
    arn:*:iam::"${CALLER_ACCOUNT}":role/*)
      # Not gone_probe: it exits on an undetermined probe, and this also runs from the EXIT trap,
      # where cleanup must continue.
      if ! probe=$(aws iam get-role --role-name "${want##*/}" 2>&1 >/dev/null); then
        if grep -q 'NoSuchEntity' <<<"${probe}"; then
          echo "WARN: the pre-run account CloudWatch role ${want} no longer exists; leaving the account role unset" >&2
          want=""
          [ "${now}" = "${want}" ] && return 0
        else
          echo "${probe}" >&2
          return 1
        fi
      fi
      ;;
  esac
  set_account_role "${want}" || return 1
  now=$(account_role) || return 1
  [ "${now}" = "${want}" ]
}

sweep_pools_by_name() {
  local token="" page pool_id
  while :; do
    page=$(aws cognito-idp list-user-pools --max-results 60 --region "${REGION}" --no-paginate \
      ${token:+--next-token "${token}"} --output json 2>/dev/null) || return 1
    for pool_id in $(echo "${page}" | jq -r --arg names "${POOL_NAMES}" '($names | split(" ")) as $n | .UserPools[] | select(.Name as $x | $n | index($x)) | .Id'); do
      aws cognito-idp delete-user-pool --user-pool-id "${pool_id}" --region "${REGION}" >/dev/null 2>&1 || true
    done
    token=$(echo "${page}" | jq -r '.NextToken // empty')
    [ -n "${token}" ] || break
  done
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -x "${LOCAL_DIST}" ]; then
    env -u CDKD_TEST_REMOVAL -u CDKD_TEST_DEPLOYMENT_DESCRIPTION_REMOVAL -u CDKD_TEST_AUTHORIZER_POOL_SWAP -u CDKD_TEST_AUTHORIZER_BACK_TO_TOKEN node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  if ! restore_account_role; then
    echo "WARN: could not restore the API Gateway account CloudWatch role in ${REGION} to '${PRE_ACCOUNT_ROLE}' (NONE = unset); set it by hand" >&2
  fi
  # Delete only this run's recorded pool ids; before they are recorded, match exact fixture names,
  # never a prefix.
  if [ -n "${POOL_A_ARN}${POOL_B_ARN}" ]; then
    for pool_arn_left in "${POOL_A_ARN}" "${POOL_B_ARN}"; do
      [ -n "${pool_arn_left}" ] || continue
      aws cognito-idp delete-user-pool --user-pool-id "${pool_arn_left##*/}" --region "${REGION}" >/dev/null 2>&1 || true
    done
  else
    sweep_pools_by_name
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

echo "==> Recording the API Gateway account CloudWatch role (region-wide singleton)"
CALLER_ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
PRE_ROLE_READ=$(account_role)
PRE_ACCOUNT_ROLE="${PRE_ROLE_READ:-NONE}"
echo "    pre-run account CloudWatch role: ${PRE_ACCOUNT_ROLE}"

echo "==> Pre-run cleanup"
cleanup

echo "==> Phase 1: deploy with the local binary"
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
if [ -z "${STATE}" ]; then
  echo "FAIL: no state file at s3://${STATE_BUCKET}/${STATE_KEY} after deploy" >&2
  exit 1
fi

API_ID=$(aws apigateway get-rest-apis --region "${REGION}" \
  --query "items[?name=='${API_NAME}'].id | [0]" --output text)
if [ -z "${API_ID}" ] || [ "${API_ID}" = "None" ]; then
  echo "FAIL: could not resolve REST API id for '${API_NAME}'" >&2
  exit 1
fi
echo "    Resolved REST API id: ${API_ID}"

STAGE=$(aws apigateway get-stage \
  --rest-api-id "${API_ID}" \
  --stage-name "${STAGE_NAME}" \
  --region "${REGION}")

TRACING=$(echo "${STAGE}" | jq -r '.tracingEnabled')
if [ "${TRACING}" != "true" ]; then
  echo "FAIL: Stage tracingEnabled is '${TRACING}', expected 'true'" >&2
  echo "      raw stage: ${STAGE}" >&2
  exit 1
fi
echo "    OK: Stage tracingEnabled == true on AWS (TracingEnabled backfill CLOSED)"

APP_VERSION=$(echo "${STAGE}" | jq -r '.variables.appVersion // empty')
FEATURE_FLAG=$(echo "${STAGE}" | jq -r '.variables.featureFlag // empty')
if [ "${APP_VERSION}" != "1.0.0" ]; then
  echo "FAIL: Stage variables.appVersion is '${APP_VERSION}', expected '1.0.0'" >&2
  echo "      raw stage: ${STAGE}" >&2
  exit 1
fi
if [ "${FEATURE_FLAG}" != "enabled" ]; then
  echo "FAIL: Stage variables.featureFlag is '${FEATURE_FLAG}', expected 'enabled'" >&2
  echo "      raw stage: ${STAGE}" >&2
  exit 1
fi
echo "    OK: Stage variables {appVersion, featureFlag} reached AWS (Variables backfill CLOSED)"

THROTTLE_RATE=$(echo "${STAGE}" | jq -r '.methodSettings."*/*".throttlingRateLimit // empty')
if [ "${THROTTLE_RATE}" != "100" ] && [ "${THROTTLE_RATE}" != "100.0" ]; then
  echo "FAIL: Stage methodSettings */* throttlingRateLimit is '${THROTTLE_RATE}', expected 100" >&2
  echo "      raw stage: ${STAGE}" >&2
  exit 1
fi
STAGE_PROVISIONED_BY=$(echo "${STATE}" | jq -r '.resources | to_entries[] | select(.value.resourceType == "AWS::ApiGateway::Stage") | .value.provisionedBy // "sdk"')
if [ "${STAGE_PROVISIONED_BY}" != "sdk" ]; then
  echo "FAIL: Stage provisionedBy is '${STAGE_PROVISIONED_BY}', expected 'sdk' — MethodSettings should no longer CC-route the Stage (issue #966)" >&2
  exit 1
fi
echo "    OK: Stage MethodSettings throttling reached AWS via the SDK path (issue #966 CLOSED)"

AUTHORIZERS=$(aws apigateway get-authorizers --rest-api-id "${API_ID}" --region "${REGION}")
AUTHORIZER_AUTH_TYPE=$(echo "${AUTHORIZERS}" | jq -r '.items[] | select(.name == "cdkd-request-authorizer") | .authType // empty')
if [ "${AUTHORIZER_AUTH_TYPE}" != "custom" ]; then
  echo "FAIL: Authorizer authType is '${AUTHORIZER_AUTH_TYPE}', expected 'custom'" >&2
  echo "      raw authorizers: ${AUTHORIZERS}" >&2
  exit 1
fi
echo "    OK: Authorizer authType == 'custom' on AWS (AuthType backfill CLOSED)"

AUTHORIZER_ID=$(echo "${AUTHORIZERS}" | jq -r '.items[] | select(.name == "cdkd-request-authorizer") | .id // empty')
AUTHORIZER_TYPE=$(echo "${AUTHORIZERS}" | jq -r '.items[] | select(.name == "cdkd-request-authorizer") | .type // empty')
if [ -z "${AUTHORIZER_ID}" ] || [ "${AUTHORIZER_TYPE}" != "REQUEST" ]; then
  echo "FAIL: Authorizer cdkd-request-authorizer is id '${AUTHORIZER_ID}' type '${AUTHORIZER_TYPE}', expected a REQUEST authorizer" >&2
  exit 1
fi
KEEP_AUTHORIZER_ID=$(echo "${AUTHORIZERS}" | jq -r '.items[] | select(.name == "cdkd-keep-authorizer") | .id // empty')
keep_authorizer() {
  aws apigateway get-authorizer --rest-api-id "${API_ID}" --authorizer-id "${KEEP_AUTHORIZER_ID}" \
    --region "${REGION}" --output json \
    | jq -r '"\(.name)|\(.authType)|\(.authorizerCredentials != null and .authorizerCredentials != "")|\(.authorizerResultTtlInSeconds)|\(.identitySource)|\(.identityValidationExpression)"'
}
KEEP_FIELDS="custom-7538|true|120|method.request.header.X-Cdkd-Token|^cdkd-.*$"
if [ -z "${KEEP_AUTHORIZER_ID}" ] || [ "$(keep_authorizer)" != "cdkd-keep-authorizer|${KEEP_FIELDS}" ]; then
  echo "FAIL: Authorizer cdkd-keep-authorizer (id '${KEEP_AUTHORIZER_ID}') is '$(keep_authorizer 2>&1)', expected 'cdkd-keep-authorizer|${KEEP_FIELDS}' (issue #7538 baseline)" >&2
  exit 1
fi
echo "    OK: Authorizer cdkd-keep-authorizer carries its five optional fields (issue #7538 baseline)"

deployments_described() { # usage: deployments_described <description>
  aws apigateway get-deployments --rest-api-id "${API_ID}" --region "${REGION}" \
    --output json | jq -r --arg d "$1" '.items[] | select(.description == $d) | .id'
}
DESCRIBED_DEPLOYMENT_ID=$(deployments_described cdkd-5391-v1)
if [ -z "${DESCRIBED_DEPLOYMENT_ID}" ] || [ "$(printf '%s\n' "${DESCRIBED_DEPLOYMENT_ID}" | wc -l | tr -d " ")" -ne 1 ]; then
  echo "FAIL: expected exactly one deployment described 'cdkd-5391-v1', got: '${DESCRIBED_DEPLOYMENT_ID}'" >&2
  exit 1
fi
echo "    OK: REQUEST authorizer ${AUTHORIZER_ID} and deployment ${DESCRIBED_DEPLOYMENT_ID} described 'cdkd-5391-v1' (baselines for #5391)"

POOL_AUTHORIZER_ID=$(echo "${AUTHORIZERS}" | jq -r '.items[] | select(.name == "cdkd-pool-authorizer") | .id // empty')
POOL_AUTHORIZER_TYPE=$(echo "${AUTHORIZERS}" | jq -r '.items[] | select(.name == "cdkd-pool-authorizer") | .type // empty')
if [ -z "${POOL_AUTHORIZER_ID}" ] || [ "${POOL_AUTHORIZER_TYPE}" != "TOKEN" ]; then
  echo "FAIL: Authorizer cdkd-pool-authorizer is id '${POOL_AUTHORIZER_ID}' type '${POOL_AUTHORIZER_TYPE}', expected a TOKEN authorizer" >&2
  exit 1
fi
pool_arn() { # usage: pool_arn <logical-id-prefix>
  local id
  id=$(echo "${STATE}" | jq -r --arg k "$1" '.resources | to_entries[] | select(.value.resourceType == "AWS::Cognito::UserPool" and (.key | startswith($k))) | .value.physicalId // empty')
  [ -n "${id}" ] || { echo "FAIL: no $1* AWS::Cognito::UserPool record in state" >&2; exit 1; }
  aws cognito-idp describe-user-pool --user-pool-id "${id}" --region "${REGION}" --query UserPool.Arn --output text
}
POOL_A_ARN=$(pool_arn AuthorizerPoolA)
POOL_B_ARN=$(pool_arn AuthorizerPoolB)
SCOPED_RESOURCE_ID=$(aws apigateway get-resources --rest-api-id "${API_ID}" --region "${REGION}" \
  --output json | jq -r '.items[] | select(.path == "/scoped") | .id')
scoped_scopes() {
  aws apigateway get-method --rest-api-id "${API_ID}" --resource-id "${SCOPED_RESOURCE_ID}" \
    --http-method GET --region "${REGION}" --output json | jq -r '(.authorizationScopes // []) | sort | join(",")'
}
SCOPES_BEFORE=$(scoped_scopes)
if [ "${SCOPES_BEFORE}" != "cdkd/read" ]; then
  echo "FAIL: GET /scoped authorizationScopes are '${SCOPES_BEFORE}', expected 'cdkd/read'" >&2
  exit 1
fi
echo "    OK: TOKEN authorizer ${POOL_AUTHORIZER_ID} and GET /scoped scopes 'cdkd/read' (baselines for #5408)"

API_URL="https://${API_ID}.execute-api.${REGION}.amazonaws.com/${STAGE_NAME}"
PROXY_BODY="$(curl -fsS "${API_URL}/some/arbitrary/proxy/path" || echo "")"
if ! grep -q "Hello from cdkd!" <<<"${PROXY_BODY}"; then
  echo "FAIL: {proxy+} ANY route did not return the Lambda body; got: ${PROXY_BODY}" >&2
  exit 1
fi
echo "    OK: {proxy+} ANY method routed to the Lambda (proxy path)"

PETS_URL="${API_URL}/pets"
VALID_CODE=$(curl -s -o /dev/null -w '%{http_code}' -X POST "${PETS_URL}" \
  -H 'Content-Type: application/json' -d '{"name":"rex","age":3}')
if [ "${VALID_CODE}" != "200" ]; then
  echo "FAIL: POST /pets with a valid body returned HTTP ${VALID_CODE}, expected 200" >&2
  exit 1
fi
echo "    OK: POST /pets valid body -> 200 (Model + RequestValidator Ref resolved)"

INVALID_CODE=$(curl -s -o /dev/null -w '%{http_code}' -X POST "${PETS_URL}" \
  -H 'Content-Type: application/json' -d '{"age":3}')
if [ "${INVALID_CODE}" != "400" ]; then
  echo "FAIL: POST /pets with an invalid body returned HTTP ${INVALID_CODE}, expected 400" >&2
  exit 1
fi
echo "    OK: POST /pets invalid body -> 400 (request validator enforced)"

ACCOUNT_ROLE_NAME=$(echo "${STATE}" | jq -r '.resources | to_entries[] | select(.value.resourceType == "AWS::IAM::Role" and (.key | startswith("AccountCloudWatchRole"))) | .value.physicalId // empty')
if [ -z "${ACCOUNT_ROLE_NAME}" ]; then
  echo "FAIL: no AccountCloudWatchRole* AWS::IAM::Role record in state" >&2
  exit 1
fi
ACCOUNT_ROLE_NOW=$(account_role)
case "${ACCOUNT_ROLE_NOW}" in
  *":role${ROLE_PATH}${ACCOUNT_ROLE_NAME}") ;;
  *)
    echo "FAIL: account CloudWatch role is '${ACCOUNT_ROLE_NOW}', expected the fixture role ${ROLE_PATH}${ACCOUNT_ROLE_NAME}" >&2
    exit 1
    ;;
esac
echo "    OK: account CloudWatch role == the fixture role (baseline for the #1160 removal)"
FIXTURE_ROLE_ARN="${ACCOUNT_ROLE_NOW}"

echo "==> Phase 1b: redeploy with CDKD_TEST_REMOVAL=true (Account drops CloudWatchRoleArn; Authorizer Type and Deployment Description change)"
CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

ACCOUNT_ROLE_NOW=$(account_role)
if [ -n "${ACCOUNT_ROLE_NOW}" ]; then
  echo "FAIL: account CloudWatch role is still '${ACCOUNT_ROLE_NOW}' after CloudWatchRoleArn was removed from the template; CloudFormation clears it (issue #1160)" >&2
  exit 1
fi
echo "    OK: removed CloudWatchRoleArn cleared the account's CloudWatch role (issue #1160)"

AUTHORIZER_AFTER=$(aws apigateway get-authorizer --rest-api-id "${API_ID}" \
  --authorizer-id "${AUTHORIZER_ID}" --region "${REGION}" --query type --output text)
if [ "${AUTHORIZER_AFTER}" != "TOKEN" ]; then
  echo "FAIL: Authorizer ${AUTHORIZER_ID} type is '${AUTHORIZER_AFTER}' after the template changed it to TOKEN (issue #5391)" >&2
  exit 1
fi
echo "    OK: Authorizer ${AUTHORIZER_ID} type changed REQUEST -> TOKEN in place (issue #5391)"

DESCRIBED_AFTER=$(aws apigateway get-deployment --rest-api-id "${API_ID}" \
  --deployment-id "${DESCRIBED_DEPLOYMENT_ID}" --region "${REGION}" --query description --output text)
if [ "${DESCRIBED_AFTER}" != "cdkd-5391-v2" ]; then
  echo "FAIL: deployment ${DESCRIBED_DEPLOYMENT_ID} description is '${DESCRIBED_AFTER}', expected 'cdkd-5391-v2' (issue #5391)" >&2
  exit 1
fi
echo "    OK: deployment ${DESCRIBED_DEPLOYMENT_ID} description updated in place to 'cdkd-5391-v2' (issue #5391)"

KEEP_AFTER=$(keep_authorizer)
if [ "${KEEP_AFTER}" != "cdkd-keep-authorizer-renamed|${KEEP_FIELDS}" ]; then
  echo "FAIL: Authorizer ${KEEP_AUTHORIZER_ID} is '${KEEP_AFTER}' after the removal redeploy, expected 'cdkd-keep-authorizer-renamed|${KEEP_FIELDS}' (renamed, the five removed fields kept as CloudFormation keeps them; issue #7538)" >&2
  exit 1
fi
echo "    OK: Authorizer ${KEEP_AUTHORIZER_ID} renamed, its five removed fields kept (issue #7538)"

pool_authorizer() {
  aws apigateway get-authorizer --rest-api-id "${API_ID}" --authorizer-id "${POOL_AUTHORIZER_ID}" \
    --region "${REGION}" --output json \
    | jq -r '"\(.type)|\((.providerARNs // []) | sort | join(","))|\(.authorizerUri != null)"'
}
POOL_AUTHORIZER_NOW=$(pool_authorizer)
if [ "${POOL_AUTHORIZER_NOW}" != "COGNITO_USER_POOLS|${POOL_A_ARN}|true" ]; then
  echo "FAIL: Authorizer ${POOL_AUTHORIZER_ID} is '${POOL_AUTHORIZER_NOW}', expected 'COGNITO_USER_POOLS|${POOL_A_ARN}|true' (type|providerARNs|authorizerUri kept; issue #5408)" >&2
  exit 1
fi
echo "    OK: Authorizer ${POOL_AUTHORIZER_ID} switched TOKEN -> COGNITO_USER_POOLS on pool A in place, authorizerUri kept as CloudFormation keeps it (issue #5408)"

SCOPES_AFTER=$(scoped_scopes)
if [ "${SCOPES_AFTER}" != "cdkd/admin,cdkd/write" ]; then
  echo "FAIL: GET /scoped authorizationScopes are '${SCOPES_AFTER}', expected 'cdkd/admin,cdkd/write' (issue #5408)" >&2
  exit 1
fi
echo "    OK: GET /scoped authorizationScopes changed in place (issue #5408)"

echo "==> Phase 1c: redeploy with CDKD_TEST_DEPLOYMENT_DESCRIPTION_REMOVAL=true (Deployment drops Description) and CDKD_TEST_AUTHORIZER_POOL_SWAP=true (Authorizer moves to pool B)"
CDKD_TEST_REMOVAL=true CDKD_TEST_DEPLOYMENT_DESCRIPTION_REMOVAL=true CDKD_TEST_AUTHORIZER_POOL_SWAP=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

DESCRIBED_CLEARED=$(aws apigateway get-deployment --rest-api-id "${API_ID}" \
  --deployment-id "${DESCRIBED_DEPLOYMENT_ID}" --region "${REGION}" --query description --output text)
if [ "${DESCRIBED_CLEARED}" != "None" ] && [ -n "${DESCRIBED_CLEARED}" ]; then
  echo "FAIL: deployment ${DESCRIBED_DEPLOYMENT_ID} description is '${DESCRIBED_CLEARED}' after Description was removed; CloudFormation clears it (issue #5391)" >&2
  exit 1
fi
echo "    OK: deployment ${DESCRIBED_DEPLOYMENT_ID} description cleared in place after removal (issue #5391)"

POOL_AUTHORIZER_SWAPPED=$(pool_authorizer)
if [ "${POOL_AUTHORIZER_SWAPPED}" != "COGNITO_USER_POOLS|${POOL_B_ARN}|true" ]; then
  echo "FAIL: Authorizer ${POOL_AUTHORIZER_ID} is '${POOL_AUTHORIZER_SWAPPED}', expected 'COGNITO_USER_POOLS|${POOL_B_ARN}|true' after the pool swap (issue #5408)" >&2
  exit 1
fi
echo "    OK: Authorizer ${POOL_AUTHORIZER_ID} moved from pool A to pool B in place (issue #5408)"

echo "==> Phase 1d: redeploy with CDKD_TEST_AUTHORIZER_BACK_TO_TOKEN=true (Authorizer back to TOKEN)"
CDKD_TEST_REMOVAL=true CDKD_TEST_DEPLOYMENT_DESCRIPTION_REMOVAL=true CDKD_TEST_AUTHORIZER_POOL_SWAP=true CDKD_TEST_AUTHORIZER_BACK_TO_TOKEN=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

POOL_AUTHORIZER_TOKEN=$(pool_authorizer)
if [ "${POOL_AUTHORIZER_TOKEN}" != "TOKEN||true" ]; then
  echo "FAIL: Authorizer ${POOL_AUTHORIZER_ID} is '${POOL_AUTHORIZER_TOKEN}', expected 'TOKEN||true' (no pools) after switching back to TOKEN (issue #5408)" >&2
  exit 1
fi
echo "    OK: Authorizer ${POOL_AUTHORIZER_ID} switched COGNITO_USER_POOLS -> TOKEN in place, pools removed (issue #5408)"

# Set the fixture role again out of band (Phase 1b cleared it): the destroy must leave it set.
set_account_role "${FIXTURE_ROLE_ARN}" || { echo "FAIL: could not point the account at ${FIXTURE_ROLE_ARN} before the destroy" >&2; exit 1; }
echo "==> Phase 2: destroy"
CDKD_TEST_REMOVAL=true CDKD_TEST_DEPLOYMENT_DESCRIPTION_REMOVAL=true CDKD_TEST_AUTHORIZER_POOL_SWAP=true CDKD_TEST_AUTHORIZER_BACK_TO_TOKEN=true node "${LOCAL_DIST}" destroy "${STACK}" \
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

ACCOUNT_ROLE_AFTER=$(account_role)
if [ "${ACCOUNT_ROLE_AFTER}" != "${FIXTURE_ROLE_ARN}" ]; then
  echo "FAIL: account CloudWatch role is '${ACCOUNT_ROLE_AFTER}' after the destroy, expected it left at ${FIXTURE_ROLE_ARN}: CloudFormation's delete leaves it set (issue #7322)" >&2
  exit 1
fi
echo "    OK: the destroy left the account's CloudWatch role set, as CloudFormation's delete does (issue #7322)"

assert_gone "account CloudWatch role ${ROLE_PATH}${ACCOUNT_ROLE_NAME} still exists after destroy" aws iam get-role --role-name "${ACCOUNT_ROLE_NAME}"
echo "    OK: account CloudWatch role is gone"

for pool_arn_gone in "${POOL_A_ARN}" "${POOL_B_ARN}"; do
  assert_gone "user pool ${pool_arn_gone} still exists after destroy" aws cognito-idp describe-user-pool --user-pool-id "${pool_arn_gone##*/}" --region "${REGION}"
done
echo "    OK: the #5408 user pools are gone"

if ! restore_account_role; then
  echo "FAIL: could not restore the API Gateway account CloudWatch role in ${REGION} to '${PRE_ACCOUNT_ROLE}' (NONE = unset)" >&2
  exit 1
fi
echo "    OK: account CloudWatch role restored to its pre-run value (${PRE_ACCOUNT_ROLE})"

echo ""
echo "==> apigateway test passed (Stage config-prop backfill closed + clean destroy)"
