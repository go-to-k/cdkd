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
# The template carries a made-up client secret, so the state bucket's old versions are purged.
. ../s3-versions.sh
TEST_DIR="$(pwd)"
STACK="CdkdExportCompositeIdsExample"
REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}" CDK_DEFAULT_REGION="${REGION}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
LOCAL_DIST="$(cd ../../../dist && pwd)/cli.js"
DOMAIN="cdkd-export-composite-ids.example.com"
CERT_ARN=""
CERT_DIR="$(mktemp -d -t cdkd-export-cert.XXXXXX)"
EXPORT_LOG="$(mktemp -t cdkd-export-composite-ids.XXXXXX)"

[ -n "${STATE_BUCKET:-}" ] || { echo "FAIL: STATE_BUCKET is required" >&2; exit 1; }
[ -f "${LOCAL_DIST}" ] || { echo "FAIL: ${LOCAL_DIST} missing (run 'vp run build' first)" >&2; exit 1; }

ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
export CDK_DEFAULT_ACCOUNT="${ACCOUNT_ID}"

[ -x "${TEST_DIR}/node_modules/.bin/cdk" ] || vp install
export PATH="${TEST_DIR}/node_modules/.bin:${PATH}"

delete_certificate() { # ACM keeps a certificate in use for a while after its domain name is deleted.
  local i
  for i in $(seq 1 30); do
    aws acm delete-certificate --certificate-arn "${CERT_ARN}" --region "${REGION}" 2>/dev/null && return 0
    sleep 10
  done
  return 1
}

cleanup() {
  rc=$?
  set +eu
  if [ "${rc}" -ne 0 ]; then
    echo "[verify] FAIL (exit ${rc}) — attempting cleanup"
    echo "[verify] export log (${EXPORT_LOG}):"
    sed 's/^/  /' "${EXPORT_LOG}" 2>/dev/null | tail -80
  fi
  if aws cloudformation describe-stacks --stack-name "${STACK}" --region "${REGION}" >/dev/null 2>&1; then
    echo "[verify] cleanup: aws cloudformation delete-stack ${STACK}"
    aws cloudformation delete-stack --stack-name "${STACK}" --region "${REGION}"
    aws cloudformation wait stack-delete-complete --stack-name "${STACK}" --region "${REGION}"
  fi
  if aws s3api head-object --bucket "${STATE_BUCKET:-}" --key "${STATE_KEY}" --region "${REGION}" >/dev/null 2>&1; then
    echo "[verify] cleanup: cdkd destroy ${STACK}"
    node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
  fi
  aws s3 rm "s3://${STATE_BUCKET:-}/cdkd/${STACK}/${REGION}/lock.json" --region "${REGION}" >/dev/null 2>&1
  s3_purge_prefix_versions "${STATE_BUCKET:-}" "${STATE_PREFIX}" noncurrent || true
  if [ -n "${CERT_ARN}" ]; then
    delete_certificate || echo "[verify] WARNING: certificate ${CERT_ARN} is left; delete it by hand"
  fi
  rm -f "${EXPORT_LOG}"
  rm -rf "${CERT_DIR}"
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if aws cloudformation describe-stacks --stack-name "${STACK}" --region "${REGION}" >/dev/null 2>&1; then
  echo "[verify] pre-run: deleting leftover CloudFormation stack ${STACK}"
  aws cloudformation delete-stack --stack-name "${STACK}" --region "${REGION}"
  aws cloudformation wait stack-delete-complete --stack-name "${STACK}" --region "${REGION}"
fi

echo "[verify] step 1: cdkd deploy ${STACK}"
openssl req -x509 -newkey rsa:2048 -nodes -keyout "${CERT_DIR}/key.pem" -out "${CERT_DIR}/cert.pem" -days 2 \
  -subj "/CN=${DOMAIN}" -addext "subjectAltName=DNS:${DOMAIN}" >/dev/null 2>&1
CERT_ARN="$(aws acm import-certificate --region "${REGION}" --certificate "fileb://${CERT_DIR}/cert.pem" \
  --private-key "fileb://${CERT_DIR}/key.pem" --query CertificateArn --output text)"
export CDKD_TEST_DOMAIN="${DOMAIN}" CDKD_TEST_CERT_ARN="${CERT_ARN}"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes \
  --recreate-via-cc-api UnusedIntegration --recreate-via-cc-api ItemsRoute

STATE="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" --only-show-errors)"
output() { # usage: output <name>
  jq -er --arg k "$1" '.outputs[$k]' <<<"${STATE}"
}
POOL_ID="$(output UserPoolId)"
LOG_GROUP="$(output LogGroupName)"
TABLE="$(output TableName)"
CLUSTER="$(output ClusterName)"
SERVICE_ARN="$(output ServiceArn)"
WEB_ACL_ARN="$(output WebAclArn)"
CONFIG_ENV_ID="$(output ConfigEnvId)"
CONNECTION="$(output ConnectionName)"
FILTER="$(aws logs describe-metric-filters --log-group-name "${LOG_GROUP}" --region "${REGION}" \
  --query 'metricFilters[0].filterName' --output text)"
WEB_ACL_ID="${WEB_ACL_ARN##*/}"
HTTP_API_ID="$(output HttpApiId)"
ROUTE_ID="$(aws apigatewayv2 get-routes --api-id "${HTTP_API_ID}" --region "${REGION}" \
  --query 'Items[0].RouteId' --output text)"
INTEGRATION_ID="$(aws apigatewayv2 get-integrations --api-id "${HTTP_API_ID}" --region "${REGION}" \
  --query "Items[?IntegrationUri=='https://example.com/unused'].IntegrationId" --output text)"
POLICY_ARN="$(aws application-autoscaling describe-scaling-policies --service-namespace dynamodb \
  --resource-id "table/${TABLE}" --region "${REGION}" --query 'ScalingPolicies[0].PolicyARN' --output text)"

# Both routes must be exercised: a type moved to an SDK provider no longer tests the general rule.
ROUTES="$(jq -r '.resources[] | "\(.resourceType) \(.provisionedBy // "sdk")"' <<<"${STATE}")"
for want in \
  'AWS::ApiGateway::BasePathMapping cc-api' \
  'AWS::ApiGatewayV2::Integration cc-api' \
  'AWS::ApiGatewayV2::Route cc-api' \
  'AWS::Cognito::UserPoolIdentityProvider cc-api' \
  'AWS::Logs::MetricFilter cc-api' \
  'AWS::ApplicationAutoScaling::ScalableTarget cc-api' \
  'AWS::ECS::Service sdk' \
  'AWS::WAFv2::WebACL sdk' \
  'AWS::AppConfig::Environment sdk' \
  'AWS::Glue::Connection sdk'; do
  if ! grep -qxF "${want}" <<<"${ROUTES}"; then
    echo "[verify] FAIL: expected route '${want}', got:"
    sort -u <<<"${ROUTES}" | sed 's/^/  /'
    exit 1
  fi
done
echo "[verify] step 1 ok"

echo "[verify] step 2: cdkd export --include-non-importable --yes"
set +e
node "${LOCAL_DIST}" export "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --include-non-importable --yes --verbose >"${EXPORT_LOG}" 2>&1
EXPORT_RC=$?
set -e
assert_plan_row() { # usage: assert_plan_row <resource type> <Field=value>...
  local type="$1" rows field
  shift
  rows="$(grep -F "(${type}) ← " "${EXPORT_LOG}" | tr -d '"' || true)"
  for field in "$@"; do
    if ! grep -qF "${field}" <<<"${rows}"; then
      echo "[verify] FAIL: no ${type} row of the import plan has ${field}: '${rows}'"
      exit 1
    fi
    rows="$(grep -F "${field}" <<<"${rows}")"
  done
  echo "[verify]   ${type} resolved"
}
assert_plan_row AWS::ApiGateway::BasePathMapping "DomainName=${DOMAIN}" 'BasePath=(none)'
assert_plan_row AWS::ApiGatewayV2::Integration "ApiId=${HTTP_API_ID}" "IntegrationId=${INTEGRATION_ID}"
assert_plan_row AWS::ApiGatewayV2::Route "ApiId=${HTTP_API_ID}" "RouteId=${ROUTE_ID}"
assert_plan_row AWS::Cognito::UserPoolIdentityProvider "UserPoolId=${POOL_ID}" 'ProviderName=Google'
assert_plan_row AWS::Cognito::UserPoolGroup "UserPoolId=${POOL_ID}" 'GroupName=admins'
assert_plan_row AWS::Logs::MetricFilter "LogGroupName=${LOG_GROUP}" "FilterName=${FILTER}"
assert_plan_row AWS::ApplicationAutoScaling::ScalableTarget "ResourceId=table/${TABLE}" \
  'ScalableDimension=dynamodb:table:ReadCapacityUnits' 'ServiceNamespace=dynamodb'
assert_plan_row AWS::ApplicationAutoScaling::ScalingPolicy "Arn=${POLICY_ARN}" \
  'ScalableDimension=dynamodb:table:ReadCapacityUnits'
assert_plan_row AWS::ECS::Service "ServiceArn=${SERVICE_ARN}" "Cluster=${CLUSTER}"
assert_plan_row AWS::WAFv2::WebACL "Id=${WEB_ACL_ID}" 'Scope=REGIONAL'
assert_plan_row AWS::AppConfig::Environment "EnvironmentId=${CONFIG_ENV_ID}"
assert_plan_row AWS::Glue::Connection "CatalogId=${ACCOUNT_ID}" "Name=${CONNECTION}"
if [ "${EXPORT_RC}" -ne 0 ]; then
  echo "[verify] FAIL: cdkd export exited ${EXPORT_RC}"
  exit 1
fi
echo "[verify] step 2 ok"

echo "[verify] step 3: CloudFormation adopted the live resources"
STATUS="$(aws cloudformation describe-stacks --stack-name "${STACK}" --region "${REGION}" \
  --query 'Stacks[0].StackStatus' --output text)"
if [ "${STATUS}" != "UPDATE_COMPLETE" ]; then
  echo "[verify] FAIL: expected UPDATE_COMPLETE (IMPORT then the phase-2 UPDATE), got ${STATUS}"
  exit 1
fi
RESOURCES="$(aws cloudformation list-stack-resources --stack-name "${STACK}" --region "${REGION}" \
  --query 'StackResourceSummaries[].[ResourceType,PhysicalResourceId]' --output text)"
assert_held() { # usage: assert_held <resource type> <text its physical id must contain>
  if ! awk -v t="$1" '$1 == t' <<<"${RESOURCES}" | grep -qF "$2"; then
    echo "[verify] FAIL: CloudFormation's $1 is not the deployed one ($2):"
    awk -v t="$1" '$1 == t' <<<"${RESOURCES}" | sed 's/^/  /'
    exit 1
  fi
}
assert_held AWS::ECS::Service "${SERVICE_ARN}"
assert_held AWS::WAFv2::WebACL "${WEB_ACL_ID}"
assert_held AWS::Logs::MetricFilter "${FILTER}"
assert_held AWS::AppConfig::Environment "${CONFIG_ENV_ID}"
assert_held AWS::Glue::Connection "${CONNECTION}"
assert_held AWS::Cognito::UserPoolIdentityProvider Google
assert_held AWS::Cognito::UserPoolGroup admins
assert_held AWS::ApplicationAutoScaling::ScalableTarget "table/${TABLE}"
assert_held AWS::ApplicationAutoScaling::ScalingPolicy "${POLICY_ARN}"
assert_held AWS::ApiGateway::BasePathMapping "${DOMAIN}"
assert_held AWS::ApiGatewayV2::Integration "${INTEGRATION_ID}"
assert_held AWS::ApiGatewayV2::Route "${ROUTE_ID}"
SERVICES="$(aws ecs list-services --cluster "${CLUSTER}" --region "${REGION}" --query serviceArns --output text)"
if [ "${SERVICES}" != "${SERVICE_ARN}" ]; then
  echo "[verify] FAIL: the cluster's services are '${SERVICES}', expected only '${SERVICE_ARN}' (replaced?)"
  exit 1
fi
assert_gone "cdkd state still present at s3://${STATE_BUCKET}/${STATE_KEY}" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" --region "${REGION}"
echo "[verify] step 3 ok"

echo "[verify] step 4: delete the CloudFormation stack"
aws cloudformation delete-stack --stack-name "${STACK}" --region "${REGION}"
aws cloudformation wait stack-delete-complete --stack-name "${STACK}" --region "${REGION}"
assert_gone "user pool ${POOL_ID} still exists" \
  aws cognito-idp describe-user-pool --user-pool-id "${POOL_ID}" --region "${REGION}"
assert_gone "table ${TABLE} still exists" \
  aws dynamodb describe-table --table-name "${TABLE}" --region "${REGION}"
assert_gone "Glue connection ${CONNECTION} still exists" \
  aws glue get-connection --name "${CONNECTION}" --region "${REGION}"
assert_gone "HTTP API ${HTTP_API_ID} still exists" \
  aws apigatewayv2 get-api --api-id "${HTTP_API_ID}" --region "${REGION}"
assert_gone "domain name ${DOMAIN} still exists" \
  aws apigateway get-domain-name --domain-name "${DOMAIN}" --region "${REGION}"
TARGETS="$(aws application-autoscaling describe-scalable-targets --service-namespace dynamodb \
  --resource-ids "table/${TABLE}" --region "${REGION}" --query 'ScalableTargets[].ResourceId' --output text)"
if [ -n "${TARGETS}" ] && [ "${TARGETS}" != "None" ]; then
  echo "[verify] FAIL: scalable target ${TARGETS} still exists"
  exit 1
fi
WEB_ACLS="$(aws wafv2 list-web-acls --scope REGIONAL --region "${REGION}" \
  --query "WebACLs[?Id=='${WEB_ACL_ID}'].Id" --output text)"
if [ -n "${WEB_ACLS}" ] && [ "${WEB_ACLS}" != "None" ]; then
  echo "[verify] FAIL: web ACL ${WEB_ACL_ID} still exists"
  exit 1
fi
delete_certificate || { echo "[verify] FAIL: certificate ${CERT_ARN} could not be deleted"; exit 1; }
CERT_ARN=""
echo "[verify] step 4 ok: every resource gone"

trap - EXIT INT TERM
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "export-composite-identifiers state teardown"
rm -f "${EXPORT_LOG}"
rm -rf "${CERT_DIR}"
echo "[verify] PASS — cdkd export handed resources with multi-field identifiers to CloudFormation"
