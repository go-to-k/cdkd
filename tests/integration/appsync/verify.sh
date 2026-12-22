#!/usr/bin/env bash

set -euo pipefail

export AWS_PAGER=""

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

# The AppSync API key id is a live credential in state.json, and the bucket is versioned: old
# versions must be purged.
. ../s3-versions.sh

STACK="AppSyncStack"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
JOURNAL_KEY="cdkd/${STACK}/${REGION}/rollback-journal.json"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
API_NAME="cdkd-appsync-example"
POOL_NAME="cdkd-appsync-example-pool"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/${JOURNAL_KEY}" >/dev/null 2>&1
    # Noncurrent only: this also runs pre-run and on failure, when live state.json may be the only
    # record of resources.
    s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX:-}" noncurrent || true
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

# A probe failure must abort under set -e, never become an empty string that reads as "absent".
api_query() { # usage: api_query <jmespath>
  local out
  out="$(aws appsync get-graphql-api --api-id "${API_ID}" --region "${REGION}" \
    --query "$1" --output text)" || return 1
  printf '%s' "${out}"
}

env_vars_json() {
  local out
  out="$(aws appsync get-graphql-api-environment-variables --api-id "${API_ID}" \
    --region "${REGION}" --query 'environmentVariables' --output json)" || return 1
  printf '%s' "${out}"
}

api_json() {
  local out
  out="$(aws appsync get-graphql-api --api-id "${API_ID}" --region "${REGION}" \
    --query 'graphqlApi' --output json)" || return 1
  printf '%s' "${out}"
}

assert_eq() { # usage: assert_eq "<what>" "<expected>" "<actual>"
  if [ "$2" != "$3" ]; then
    echo "FAIL: $1 — expected '$2', got '$3'" >&2
    exit 1
  fi
  echo "    OK: $1 = $2"
}

resolver_query() { # usage: resolver_query <field-name> <jmespath>
  local out
  out="$(aws appsync get-resolver --api-id "${API_ID}" --type-name Query \
    --field-name "$1" --region "${REGION}" --query "$2" --output text)" || return 1
  printf '%s' "${out}"
}

datasource_query() { # usage: datasource_query <name> <jmespath>
  local out
  out="$(aws appsync get-data-source --api-id "${API_ID}" --name "$1" \
    --region "${REGION}" --query "$2" --output text)" || return 1
  printf '%s' "${out}"
}

resolver_template() { # usage: resolver_template <field-name> <requestMappingTemplate|responseMappingTemplate>
  local out
  out="$(aws appsync get-resolver --api-id "${API_ID}" --type-name Query \
    --field-name "$1" --region "${REGION}" \
    --query "resolver.$2" --output json | jq -r '.')" || return 1
  printf '%s' "${out}"
}

echo "==> Phase 1: baseline deploy with the local binary"
env -u CDKD_TEST_UPDATE -u CDKD_TEST_REMOVAL node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
if [ -z "${STATE}" ]; then
  echo "FAIL: no state file at s3://${STATE_BUCKET}/${STATE_KEY} after deploy" >&2
  exit 1
fi

# By logical id: the stack holds a second GraphQLApi (AuthGapApi).
API_ROW=$(echo "${STATE}" | jq -r '.resources.GraphQLApi // empty')
API_ID=$(echo "${API_ROW}" | jq -r '.physicalId')
API_ROUTE=$(echo "${API_ROW}" | jq -r '.provisionedBy // "sdk"')
if [ -z "${API_ID}" ] || [ "${API_ID}" = "null" ]; then
  echo "FAIL: no AWS::AppSync::GraphQLApi row in state" >&2
  exit 1
fi
assert_eq "GraphQLApi provisionedBy" "sdk" "${API_ROUTE}"
NON_SDK_ROWS=$(echo "${STATE}" | jq -r '[.resources[]
  | select(.resourceType == "AWS::AppSync::Resolver" or .resourceType == "AWS::AppSync::DataSource")
  | .provisionedBy // "sdk"] | map(select(. != "sdk")) | length')
assert_eq "non-sdk Resolver/DataSource rows" "0" "${NON_SDK_ROWS}"
echo "    Resolved AppSync API id: ${API_ID}"

assert_eq "baseline API name" "${API_NAME}" "$(api_query 'graphqlApi.name')"
assert_eq "baseline TypeSwitch DS type" "NONE" \
  "$(datasource_query TypeSwitchDataSource 'dataSource.type')"
TYPE_SWITCH_ARN="$(datasource_query TypeSwitchDataSource 'dataSource.dataSourceArn')"
SCHEMA_PHYSICAL_ID="$(echo "${STATE}" | jq -r '.resources.GraphQLSchema.physicalId')"
assert_eq "baseline GraphQLSchema physical id (the API id)" "${API_ID}" "${SCHEMA_PHYSICAL_ID}"

ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
assert_child_ref_arn() { # $1 = output name, $2 = expected ARN infix
  local out_name="$1" expected_infix="$2" value
  value=$(echo "${STATE}" | jq -r ".outputs.${out_name} // empty")
  if [ -z "${value}" ]; then
    echo "FAIL: no ${out_name} output in state" >&2
    echo "${STATE}" | jq '.outputs' >&2
    exit 1
  fi
  case "${value}" in
    arn:*) ;;
    *)
      echo "FAIL: issue #1681 NOT closed — ${out_name} is not an ARN" >&2
      echo "  got: ${value} (looks like cdkd's compound physicalId)" >&2
      exit 1
      ;;
  esac
  case "${value}" in
    *":*:"*)
      echo "FAIL: issue #1681 NOT closed — ${out_name} carries a wildcard region/account" >&2
      echo "  got: ${value}" >&2
      exit 1
      ;;
  esac
  case "${value}" in
    *":${ACCOUNT_ID}:"*) ;;
    *)
      echo "FAIL: ${out_name} does not carry this account id" >&2
      echo "  got:      ${value}" >&2
      echo "  expected: an ARN containing :${ACCOUNT_ID}:" >&2
      exit 1
      ;;
  esac
  case "${value}" in
    *"${expected_infix}"*) ;;
    *)
      echo "FAIL: ${out_name} is not the expected resource ARN shape" >&2
      echo "  got:      ${value}" >&2
      echo "  expected: an ARN containing ${expected_infix}" >&2
      exit 1
      ;;
  esac
  echo "    OK: ${out_name} resolved to ${value}"
}
assert_child_ref_arn DataSourceRef "apis/${API_ID}/datasources/"
assert_child_ref_arn ResolverRef "apis/${API_ID}/types/"
# CloudFormation's ApiKey ARN uses plural `apikeys`, though the docs print `apikey`.
assert_child_ref_arn ApiKeyRef "apis/${API_ID}/apikeys/"

echo "==> Phase 1 assertions: every config property reached AWS"
assert_eq "apiType" "GRAPHQL" "$(api_query 'graphqlApi.apiType')"
assert_eq "visibility" "GLOBAL" "$(api_query 'graphqlApi.visibility')"
assert_eq "introspectionConfig" "DISABLED" "$(api_query 'graphqlApi.introspectionConfig')"
assert_eq "queryDepthLimit" "5" "$(api_query 'graphqlApi.queryDepthLimit')"
assert_eq "resolverCountLimit" "100" "$(api_query 'graphqlApi.resolverCountLimit')"
assert_eq "ownerContact" "cdkd-integ" "$(api_query 'graphqlApi.ownerContact')"
assert_eq "xrayEnabled" "True" "$(api_query 'graphqlApi.xrayEnabled')"
assert_eq "logConfig.fieldLogLevel" "ERROR" "$(api_query 'graphqlApi.logConfig.fieldLogLevel')"
assert_eq "enhancedMetricsConfig.resolverLevelMetricsBehavior" "PER_RESOLVER_METRICS" \
  "$(api_query 'graphqlApi.enhancedMetricsConfig.resolverLevelMetricsBehavior')"
assert_eq "enhancedMetricsConfig.dataSourceLevelMetricsBehavior" "PER_DATA_SOURCE_METRICS" \
  "$(api_query 'graphqlApi.enhancedMetricsConfig.dataSourceLevelMetricsBehavior')"
assert_eq "enhancedMetricsConfig.operationLevelMetricsConfig" "DISABLED" \
  "$(api_query 'graphqlApi.enhancedMetricsConfig.operationLevelMetricsConfig')"

echo "==> Phase 1b: no-op diff must report no changes (read/write parity)"
node "${LOCAL_DIST}" diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --fail
echo "    OK: re-synth diff is clean (the new properties round-trip)"

echo "==> Phase 1b': drift must be clean right after the deploy (schema without a schema block)"
DRIFT_JSON="$(node "${LOCAL_DIST}" drift "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --json)" || true
jq -e --arg stack "${STACK}" '
  [.[] | select(.stack == $stack)] as $r |
  ($r | length) == 1 and
  ([($r[0].clean // [])[] | select(.logicalId == "GraphQLSchema")] | length) == 1
' <<<"${DRIFT_JSON}" >/dev/null || {
  echo "FAIL: drift reported the GraphQLSchema (not exactly one clean entry) right after the deploy (#6779)" >&2
  echo "${DRIFT_JSON}" >&2
  exit 1
}
echo "    OK: drift is clean (the default schema definition AWS adds is normalized away)"

API_JSON="$(api_json)"
# Sorted: AWS does not promise the submitted order of list-valued members.
AUTH_TYPES="$(echo "${API_JSON}" | jq -r '[.additionalAuthenticationProviders[].authenticationType] | sort | join(",")')"
assert_eq "additionalAuthenticationProviders types" \
  "AMAZON_COGNITO_USER_POOLS,AWS_IAM,AWS_LAMBDA,OPENID_CONNECT" "${AUTH_TYPES}"

OIDC="$(echo "${API_JSON}" | jq -r '.additionalAuthenticationProviders[] | select(.authenticationType == "OPENID_CONNECT") | .openIDConnectConfig')"
assert_eq "OIDC issuer" "https://accounts.google.com" "$(echo "${OIDC}" | jq -r '.issuer')"
assert_eq "OIDC clientId" "cdkd-client" "$(echo "${OIDC}" | jq -r '.clientId')"
assert_eq "OIDC iatTTL" "60000" "$(echo "${OIDC}" | jq -r '.iatTTL')"
assert_eq "OIDC authTTL" "120000" "$(echo "${OIDC}" | jq -r '.authTTL')"

POOL_CFG="$(echo "${API_JSON}" | jq -r '.additionalAuthenticationProviders[] | select(.authenticationType == "AMAZON_COGNITO_USER_POOLS") | .userPoolConfig')"
POOL_ID="$(echo "${POOL_CFG}" | jq -r '.userPoolId')"
if [ -z "${POOL_ID}" ] || [ "${POOL_ID}" = "null" ]; then
  echo "FAIL: additional Cognito provider carries no userPoolId" >&2
  exit 1
fi
assert_eq "Cognito provider awsRegion" "${REGION}" "$(echo "${POOL_CFG}" | jq -r '.awsRegion')"

LAMBDA_CFG="$(echo "${API_JSON}" | jq -r '.additionalAuthenticationProviders[] | select(.authenticationType == "AWS_LAMBDA") | .lambdaAuthorizerConfig')"
assert_eq "Lambda authorizer TTL" "30" "$(echo "${LAMBDA_CFG}" | jq -r '.authorizerResultTtlInSeconds')"

assert_eq "environmentVariables" '{"CdkdStage":"baseline"}' \
  "$(env_vars_json | jq -cS '.')"

echo "==> Phase 1c: Resolver + DataSource #609 properties reached AWS"
assert_eq "resolver metricsConfig" "ENABLED" "$(resolver_query getItem 'resolver.metricsConfig')"
assert_eq "EventBridge DS description" "cdkd-integ" \
  "$(datasource_query EventBridgeDataSource 'dataSource.description')"
assert_eq "EventBridge DS metricsConfig" "ENABLED" \
  "$(datasource_query EventBridgeDataSource 'dataSource.metricsConfig')"
EB_ARN="$(datasource_query EventBridgeDataSource 'dataSource.eventBridgeConfig.eventBusArn')"
case "${EB_ARN}" in
  *:event-bus/cdkd-appsync-example-bus)
    echo "    OK: eventBridgeConfig.eventBusArn = ${EB_ARN}" ;;
  *)
    echo "FAIL: eventBridgeConfig.eventBusArn unexpected: '${EB_ARN}'" >&2
    exit 1 ;;
esac
assert_eq "getItemV2 requestMappingTemplate (S3-fetched)" \
  "$(cat lib/templates/get-item-request-v1.vtl)" \
  "$(resolver_template getItemV2 requestMappingTemplate)"
assert_eq "getItemV2 responseMappingTemplate (S3-fetched)" \
  "$(cat lib/templates/get-item-response.vtl)" \
  "$(resolver_template getItemV2 responseMappingTemplate)"

echo "==> Phase 1d: DataSource nested config blobs (#1597) reached AWS"
assert_eq "HTTP DS authorizationType" "AWS_IAM" \
  "$(datasource_query HttpDataSource 'dataSource.httpConfig.authorizationConfig.authorizationType')"
assert_eq "HTTP DS awsIamConfig.signingRegion" "${REGION}" \
  "$(datasource_query HttpDataSource 'dataSource.httpConfig.authorizationConfig.awsIamConfig.signingRegion')"
assert_eq "HTTP DS awsIamConfig.signingServiceName" "states" \
  "$(datasource_query HttpDataSource 'dataSource.httpConfig.authorizationConfig.awsIamConfig.signingServiceName')"
assert_eq "versioned DS versioned" "True" \
  "$(datasource_query VersionedItemsDataSource 'dataSource.dynamodbConfig.versioned')"
assert_eq "versioned DS deltaSyncConfig.baseTableTTL" "43200" \
  "$(datasource_query VersionedItemsDataSource 'dataSource.dynamodbConfig.deltaSyncConfig.baseTableTTL')"
assert_eq "versioned DS deltaSyncConfig.deltaSyncTableTTL" "1440" \
  "$(datasource_query VersionedItemsDataSource 'dataSource.dynamodbConfig.deltaSyncConfig.deltaSyncTableTTL')"
DELTA_TABLE="$(datasource_query VersionedItemsDataSource 'dataSource.dynamodbConfig.deltaSyncConfig.deltaSyncTableName')"
case "${DELTA_TABLE}" in
  *AppSyncDeltaSyncTable*)
    echo "    OK: deltaSyncConfig.deltaSyncTableName = ${DELTA_TABLE}" ;;
  *)
    echo "FAIL: deltaSyncConfig.deltaSyncTableName unexpected: '${DELTA_TABLE}'" >&2
    exit 1 ;;
esac

echo "==> Phase 2: UPDATE (every mutable property changed)"
set +e
UPDATE_OUT="$(CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes 2>&1)"
UPDATE_RC=$?
set -e
echo "${UPDATE_OUT}"
if [ "${UPDATE_RC}" -ne 0 ]; then
  UPDATE_PLAIN="$(printf '%s' "${UPDATE_OUT}" | sed 's/\x1b\[[0-9;]*m//g')"
  for refusal in "GraphqlApi.Name is immutable" "DataSource.Type is immutable"; do
    if grep -qF "${refusal}" <<<"${UPDATE_PLAIN}"; then
      echo "FAIL [issue #5359]: the update was refused with '${refusal}'; CloudFormation updates it in place" >&2
    fi
  done
  echo "FAIL: update deploy exited ${UPDATE_RC}" >&2
  exit 1
fi

if ! grep -qE 'GraphQLApiUrl = https://' <<<"${UPDATE_OUT}"; then
  echo "FAIL: GraphQLApiUrl output did not resolve after the update — the update path wiped the create-time attributes" >&2
  echo "${UPDATE_OUT}" | grep -iE 'GraphQLApiUrl|Cannot resolve' >&2
  exit 1
fi
echo "    OK: GraphQLApiUrl output still resolves after an in-place update"

assert_eq "updated introspectionConfig" "ENABLED" "$(api_query 'graphqlApi.introspectionConfig')"
assert_eq "updated logConfig.fieldLogLevel" "ALL" "$(api_query 'graphqlApi.logConfig.fieldLogLevel')"

assert_eq "renamed API name (in place, same API id)" "cdkd-appsync-example-renamed" \
  "$(api_query 'graphqlApi.name')"
assert_eq "GraphQLApi physical id after the rename" "${API_ID}" \
  "$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '.resources.GraphQLApi.physicalId')"
assert_eq "updated TypeSwitch DS type" "HTTP" \
  "$(datasource_query TypeSwitchDataSource 'dataSource.type')"
assert_eq "updated TypeSwitch DS endpoint" "https://example.com" \
  "$(datasource_query TypeSwitchDataSource 'dataSource.httpConfig.endpoint')"
assert_eq "TypeSwitch DS ARN after the Type switch (not replaced)" "${TYPE_SWITCH_ARN}" \
  "$(datasource_query TypeSwitchDataSource 'dataSource.dataSourceArn')"
assert_eq "updated queryDepthLimit" "8" "$(api_query 'graphqlApi.queryDepthLimit')"
assert_eq "updated resolverCountLimit" "200" "$(api_query 'graphqlApi.resolverCountLimit')"
assert_eq "updated ownerContact" "cdkd-integ-updated" "$(api_query 'graphqlApi.ownerContact')"

API_JSON="$(api_json)"
assert_eq "updated OIDC clientId" "cdkd-updated-client" \
  "$(echo "${API_JSON}" | jq -r '.additionalAuthenticationProviders[] | select(.authenticationType == "OPENID_CONNECT") | .openIDConnectConfig.clientId')"
assert_eq "updated Lambda authorizer TTL" "60" \
  "$(echo "${API_JSON}" | jq -r '.additionalAuthenticationProviders[] | select(.authenticationType == "AWS_LAMBDA") | .lambdaAuthorizerConfig.authorizerResultTtlInSeconds')"
assert_eq "updated environmentVariables" '{"CdkdExtra":"added","CdkdStage":"updated"}' \
  "$(env_vars_json | jq -cS '.')"

assert_eq "updated getItemV2 requestMappingTemplate (S3 URL change re-fetched)" \
  "$(cat lib/templates/get-item-request-v2.vtl)" \
  "$(resolver_template getItemV2 requestMappingTemplate)"
assert_eq "updated EventBridge DS description" "cdkd-integ-updated" \
  "$(datasource_query EventBridgeDataSource 'dataSource.description')"
assert_eq "EventBridge DS metricsConfig survives the update" "ENABLED" \
  "$(datasource_query EventBridgeDataSource 'dataSource.metricsConfig')"
assert_eq "resolver metricsConfig survives the update" "ENABLED" \
  "$(resolver_query getItem 'resolver.metricsConfig')"

assert_eq "updated HTTP DS awsIamConfig.signingRegion" "us-west-2" \
  "$(datasource_query HttpDataSource 'dataSource.httpConfig.authorizationConfig.awsIamConfig.signingRegion')"
assert_eq "updated versioned DS deltaSyncConfig.baseTableTTL" "86400" \
  "$(datasource_query VersionedItemsDataSource 'dataSource.dynamodbConfig.deltaSyncConfig.baseTableTTL')"
assert_eq "updated versioned DS deltaSyncConfig.deltaSyncTableTTL" "2880" \
  "$(datasource_query VersionedItemsDataSource 'dataSource.dynamodbConfig.deltaSyncConfig.deltaSyncTableTTL')"

echo "==> Phase 2b: a malformed EnvironmentVariables value must be REFUSED before any write"
set +e
PHASE2B_OUT="$(CDKD_TEST_UPDATE=true CDKD_TEST_ENV_MALFORMED=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)"
PHASE2B_RC=$?
set -e
printf '%s\n' "${PHASE2B_OUT}"
PHASE2B_PLAIN="$(printf '%s' "${PHASE2B_OUT}" | sed 's/\x1b\[[0-9;]*m//g')"
if [ "${PHASE2B_RC}" -eq 0 ]; then
  echo "FAIL [phase 2b]: the malformed EnvironmentVariables value deployed (exit 0); issue #3781 refuses it" >&2
  exit 1
fi
if ! grep -q 'EnvironmentVariables.CdkdExtra must be a string, got object' <<<"${PHASE2B_PLAIN}" ||
   ! grep -q 'fix the template value' <<<"${PHASE2B_PLAIN}"; then
  echo "FAIL [phase 2b]: the deploy failed, but not with the #3781 template-path refusal" >&2
  exit 1
fi
if grep -q 'cdkd-integ-not-a-string' <<<"${PHASE2B_PLAIN}"; then
  echo "FAIL [phase 2b]: the refusal quoted the environment-variable VALUE" >&2
  exit 1
fi
echo "    [phase 2b] the malformed value was REFUSED (exit ${PHASE2B_RC})"
assert_eq "phase 2b: ownerContact untouched (UpdateGraphqlApi never went out)" "cdkd-integ-updated" \
  "$(api_query 'graphqlApi.ownerContact')"
assert_eq "phase 2b: environmentVariables untouched" '{"CdkdExtra":"added","CdkdStage":"updated"}' \
  "$(env_vars_json | jq -cS '.')"

echo "==> Phase 2d: moving the GraphQLSchema to another ApiId must be REFUSED"
set +e
PHASE2D_OUT="$(CDKD_TEST_UPDATE=true CDKD_TEST_SCHEMA_MOVE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)"
PHASE2D_RC=$?
set -e
printf '%s\n' "${PHASE2D_OUT}"
PHASE2D_PLAIN="$(printf '%s' "${PHASE2D_OUT}" | sed 's/\x1b\[[0-9;]*m//g')"
if [ "${PHASE2D_RC}" -eq 0 ]; then
  echo "FAIL [phase 2d]: the ApiId move deployed (exit 0); issue #5359 refuses it rather than leaving the schema on the old API" >&2
  exit 1
fi
if ! grep -qF 'GraphQLSchema.ApiId cannot move a schema to another API in place' <<<"${PHASE2D_PLAIN}"; then
  echo "FAIL [phase 2d]: the deploy failed, but not with the #5359 refusal" >&2
  exit 1
fi
echo "    [phase 2d] the ApiId move was REFUSED (exit ${PHASE2D_RC})"
PHASE2D_STATE="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
assert_eq "phase 2d: state keeps the schema on the API" "${API_ID}" \
  "$(echo "${PHASE2D_STATE}" | jq -r '.resources.GraphQLSchema.physicalId')"
assert_eq "phase 2d: state keeps the schema's recorded ApiId" "${API_ID}" \
  "$(echo "${PHASE2D_STATE}" | jq -r '.resources.GraphQLSchema.properties.ApiId')"

echo "==> Phase 2e: removing a primary auth config must be REFUSED before any write"
AUTH_GAP_ID="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '.resources.AuthGapApi.physicalId')"
if [ -z "${AUTH_GAP_ID}" ] || [ "${AUTH_GAP_ID}" = "null" ]; then
  echo "FAIL [phase 2e]: no AuthGapApi row in state" >&2
  exit 1
fi
assert_eq "phase 2e: AuthGapApi issuer before" "https://accounts.google.com" \
  "$(aws appsync get-graphql-api --api-id "${AUTH_GAP_ID}" --region "${REGION}" \
    --query 'graphqlApi.openIDConnectConfig.issuer' --output text)"
set +e
PHASE2E_OUT="$(CDKD_TEST_UPDATE=true CDKD_TEST_AUTH_GAP=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)"
PHASE2E_RC=$?
set -e
printf '%s\n' "${PHASE2E_OUT}"
PHASE2E_PLAIN="$(printf '%s' "${PHASE2E_OUT}" | sed 's/\x1b\[[0-9;]*m//g')"
if [ "${PHASE2E_RC}" -eq 0 ]; then
  echo "FAIL [phase 2e]: the deploy without the primary OpenIDConnectConfig exited 0" >&2
  exit 1
fi
if ! grep -qF 'AuthenticationType OPENID_CONNECT requires OpenIDConnectConfig' <<<"${PHASE2E_PLAIN}"; then
  echo "FAIL [phase 2e]: the deploy failed, but not with the #7538 refusal" >&2
  exit 1
fi
echo "    [phase 2e] the removal was REFUSED (exit ${PHASE2E_RC})"
AUTH_GAP_JSON="$(aws appsync get-graphql-api --api-id "${AUTH_GAP_ID}" --region "${REGION}" \
  --query 'graphqlApi' --output json)"
assert_eq "phase 2e: live issuer kept" "https://accounts.google.com" \
  "$(echo "${AUTH_GAP_JSON}" | jq -r '.openIDConnectConfig.issuer')"
assert_eq "phase 2e: the co-changed ownerContact was not written" "cdkd-integ-authgap" \
  "$(echo "${AUTH_GAP_JSON}" | jq -r '.ownerContact')"

# The journal is doctored because only an older cdkd or a hand edit can put such a value in state.
echo "==> Phase 2c: a REVERT replaying a malformed EnvironmentVariables value must warn and keep the live map"
set +e
CDKD_TEST_UPDATE=true CDKD_TEST_ENV_REVERT=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --no-rollback
PHASE2C_RC=$?
set -e
if [ "${PHASE2C_RC}" -eq 0 ]; then
  echo "FAIL [phase 2c]: the inject-fail deploy SUCCEEDED, so there is no journal to roll back" >&2
  exit 1
fi
REVERTING_ENV='{"CdkdExtra":"added","CdkdStage":"reverting"}'
assert_eq "phase 2c: the failed deploy applied the env-var change" "${REVERTING_ENV}" \
  "$(env_vars_json | jq -cS '.')"
JOURNAL_FILE="$(mktemp)"
DOCTORED_FILE="$(mktemp)"
aws s3 cp "s3://${STATE_BUCKET}/${JOURNAL_KEY}" "${JOURNAL_FILE}" >/dev/null
jq '(.segments[].operations[] | select(.logicalId == "GraphQLApi" and .changeType == "UPDATE")
  | .previousState.properties.EnvironmentVariables.CdkdExtra) = {"nested": "cdkd-integ-not-a-string"}' \
  "${JOURNAL_FILE}" > "${DOCTORED_FILE}"
DOCTORED_COUNT="$(jq '[.segments[].operations[] | select(.logicalId == "GraphQLApi" and .changeType == "UPDATE")
  | .previousState.properties.EnvironmentVariables.CdkdExtra | objects] | length' "${DOCTORED_FILE}")"
if [ "${DOCTORED_COUNT}" != "1" ]; then
  echo "FAIL [phase 2c]: expected exactly one GraphQLApi UPDATE op to doctor, got ${DOCTORED_COUNT}" >&2
  jq -c '[.segments[].operations[] | {logicalId, changeType}]' "${JOURNAL_FILE}" >&2
  exit 1
fi
aws s3 cp "${DOCTORED_FILE}" "s3://${STATE_BUCKET}/${JOURNAL_KEY}" >/dev/null
rm -f "${JOURNAL_FILE}" "${DOCTORED_FILE}"

set +e
PHASE2C_OUT="$(node "${LOCAL_DIST}" rollback "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force 2>&1)"
PHASE2C_ROLLBACK_RC=$?
set -e
printf '%s\n' "${PHASE2C_OUT}"
if [ "${PHASE2C_ROLLBACK_RC}" -ne 0 ]; then
  echo "FAIL [phase 2c]: cdkd rollback exited ${PHASE2C_ROLLBACK_RC}" >&2
  exit 1
fi
PHASE2C_PLAIN="$(printf '%s' "${PHASE2C_OUT}" | sed 's/\x1b\[[0-9;]*m//g')"
if ! grep -q 'EnvironmentVariables.CdkdExtra must be a string, got object' <<<"${PHASE2C_PLAIN}" ||
   ! grep -q 'leaving the live environment variables untouched' <<<"${PHASE2C_PLAIN}"; then
  echo "FAIL [phase 2c]: the revert did not warn and keep the live environment variables" >&2
  exit 1
fi
if grep -q 'cdkd-integ-not-a-string' <<<"${PHASE2C_PLAIN}"; then
  echo "FAIL [phase 2c]: the replay warning quoted the environment-variable VALUE" >&2
  exit 1
fi
echo "    [phase 2c] the revert WARNED and sent no env-var PUT"
assert_eq "phase 2c: the live map is kept whole" "${REVERTING_ENV}" "$(env_vars_json | jq -cS '.')"
STATE_ENV="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - |
  jq -cS '.resources.GraphQLApi.properties.EnvironmentVariables')" || { echo "FAIL [phase 2c]: state read failed" >&2; exit 1; }
assert_eq "phase 2c: state records the map AWS holds" "${REVERTING_ENV}" "${STATE_ENV}"
assert_gone "rollback journal ${JOURNAL_KEY} still exists after the phase 2c rollback" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"

echo "==> Phase 3: REMOVAL (properties dropped from the template must be reset)"
CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

API_JSON="$(api_json)"
assert_eq "reset queryDepthLimit" "0" "$(echo "${API_JSON}" | jq -r '.queryDepthLimit // 0')"
assert_eq "reset resolverCountLimit" "0" "$(echo "${API_JSON}" | jq -r '.resolverCountLimit // 0')"
assert_eq "reset ownerContact" "" "$(echo "${API_JSON}" | jq -r '.ownerContact // ""')"
assert_eq "reset introspectionConfig" "ENABLED" "$(echo "${API_JSON}" | jq -r '.introspectionConfig')"
assert_eq "reset xrayEnabled" "false" "$(echo "${API_JSON}" | jq -r '.xrayEnabled')"
assert_eq "removed logConfig absent" "absent" "$(echo "${API_JSON}" | jq -r 'if has("logConfig") then "present" else "absent" end')"
assert_eq "API name renamed back (in place)" "${API_NAME}" "$(echo "${API_JSON}" | jq -r '.name')"
assert_eq "API id after the rename back" "${API_ID}" "$(echo "${API_JSON}" | jq -r '.apiId')"
assert_eq "TypeSwitch DS type switched back" "NONE" \
  "$(datasource_query TypeSwitchDataSource 'dataSource.type')"
assert_eq "TypeSwitch DS httpConfig cleared" "NONE" \
  "$(aws appsync get-data-source --api-id "${API_ID}" --name TypeSwitchDataSource \
    --region "${REGION}" --query 'dataSource.httpConfig' --output json | jq -r '. // "NONE"')"
assert_eq "TypeSwitch DS ARN after the switch back (not replaced)" "${TYPE_SWITCH_ARN}" \
  "$(datasource_query TypeSwitchDataSource 'dataSource.dataSourceArn')"
assert_eq "reset additionalAuthenticationProviders" "0" \
  "$(echo "${API_JSON}" | jq -r '[.additionalAuthenticationProviders // [] | .[]] | length')"
assert_eq "reset environmentVariables key count" "0" "$(env_vars_json | jq -r '(. // {}) | length')"

assert_eq "retained enhancedMetricsConfig.resolverLevelMetricsBehavior" "PER_RESOLVER_METRICS" \
  "$(echo "${API_JSON}" | jq -r '.enhancedMetricsConfig.resolverLevelMetricsBehavior')"

# AWS may return a cleared metricsConfig as DISABLED or omit it.
RESOLVER_METRICS="$(aws appsync get-resolver --api-id "${API_ID}" --type-name Query \
  --field-name getItem --region "${REGION}" \
  --query 'resolver.metricsConfig' --output json | jq -r '. // "DISABLED"')"
assert_eq "removed resolver metricsConfig cleared" "DISABLED" "${RESOLVER_METRICS}"
assert_eq "retained EventBridge DS metricsConfig" "ENABLED" \
  "$(datasource_query EventBridgeDataSource 'dataSource.metricsConfig')"

HTTP_AUTH="$(aws appsync get-data-source --api-id "${API_ID}" --name HttpDataSource \
  --region "${REGION}" --query 'dataSource.httpConfig.authorizationConfig' --output json | jq -r '. // "NONE"')"
assert_eq "removed HTTP DS authorizationConfig cleared" "NONE" "${HTTP_AUTH}"
assert_eq "retained HTTP DS endpoint" "https://states.${REGION}.amazonaws.com" \
  "$(datasource_query HttpDataSource 'dataSource.httpConfig.endpoint')"
DELTA_CFG="$(aws appsync get-data-source --api-id "${API_ID}" --name VersionedItemsDataSource \
  --region "${REGION}" --query 'dataSource.dynamodbConfig.deltaSyncConfig' --output json | jq -r '. // "NONE"')"
assert_eq "removed versioned DS deltaSyncConfig cleared" "NONE" "${DELTA_CFG}"
assert_eq "retained versioned DS versioned" "True" \
  "$(datasource_query VersionedItemsDataSource 'dataSource.dynamodbConfig.versioned')"

# GraphQLSchema has no read handler, so it is the one expected blocker; if AWS makes it
# importable, export exits 0.
echo "==> Phase 3b: cdkd export --dry-run resolves every AppSync identifier"
set +e
EXPORT_OUT="$(node "${LOCAL_DIST}" export "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --stack-region "${REGION}" \
  --dry-run \
  --yes 2>&1)"
EXPORT_RC=$?
set -e
# cdkd colors lines even without a TTY: strip ANSI, or line-anchored greps silently never match.
EXPORT_OUT="$(printf '%s\n' "${EXPORT_OUT}" | sed $'s/\x1b\\[[0-9;]*m//g')"
if [ "${EXPORT_RC}" -eq 0 ]; then
  if ! grep -qE 'Import plan for CloudFormation stack' <<<"${EXPORT_OUT}"; then
    echo "FAIL: export --dry-run exited 0 without printing an import plan" >&2
    printf '%s\n' "${EXPORT_OUT}" | sed 's/^/  /' >&2
    exit 1
  fi
  grep -qE '\(AWS::AppSync::GraphQLApi\).*Arn=arn:aws:appsync:' <<<"${EXPORT_OUT}" \
    || { echo "FAIL: export plan did not resolve the GraphQLApi identifier from the recorded Arn" >&2; exit 1; }
  grep -qE "\(AWS::AppSync::ApiKey\).*ApiId=${API_ID}, ApiKeyId=\"\\*\\*\\*\\*[a-z0-9]{4}\"" <<<"${EXPORT_OUT}" \
    || { echo "FAIL: export plan did not resolve the ApiKey composite identifier" >&2; exit 1; }
else
  if ! grep -q 'block migration' <<<"${EXPORT_OUT}"; then
    echo "FAIL: export --dry-run failed for a reason other than blocked resources (rc=${EXPORT_RC})" >&2
    printf '%s\n' "${EXPORT_OUT}" | sed 's/^/  /' >&2
    exit 1
  fi
  for blocker in 'GraphQLSchema (AWS::AppSync::GraphQLSchema)'; do
    if ! grep -qF -- "- ${blocker}" <<<"${EXPORT_OUT}"; then
      echo "FAIL: the blocked list does not name ${blocker} (an expected blocker)" >&2
      printf '%s\n' "${EXPORT_OUT}" | sed 's/^/  /' >&2
      exit 1
    fi
  done
  if ! grep -qE '(^|[^0-9])1 resource\(s\) block migration' <<<"${EXPORT_OUT}"; then
    echo "FAIL: unexpected blocker count (expected exactly GraphQLSchema):" >&2
    printf '%s\n' "${EXPORT_OUT}" | grep -E 'block migration|^\s+- ' | sed 's/^/  /' >&2
    exit 1
  fi
  OTHER_LINES="$(printf '%s\n' "${EXPORT_OUT}" | grep -vE '^\s+- GraphQLSchema \(')"
  if grep -qE '^\s+- GraphQLSchema \(' <<<"${OTHER_LINES}"; then
    echo "FAIL: the blocked-line exclusion did not remove the expected blocker (ANSI or format drift)" >&2
    exit 1
  fi
  if [ "$(printf '%s\n' "${EXPORT_OUT}" | grep -cE '^\s+- GraphQLSchema \(')" != "1" ]; then
    echo "FAIL: expected exactly one anchored blocker line in the plain output (format drift?)" >&2
    printf '%s\n' "${EXPORT_OUT}" | grep -E -- '- ' | sed 's/^/  /' >&2
    exit 1
  fi
  for unresolved in 'could not resolve resource identifier' 'COMPOSITE_ID_SPLITTERS' \
    'AWS::AppSync::GraphQLApi' 'AWS::AppSync::ApiKey' 'AWS::AppSync::DataSource' 'AWS::AppSync::Resolver'; do
    if grep -qF -- "${unresolved}" <<<"${OTHER_LINES}"; then
      echo "FAIL: export --dry-run reports an unresolved identifier (${unresolved}):" >&2
      printf '%s\n' "${OTHER_LINES}" | grep -F -- "${unresolved}" | sed 's/^/  /' >&2
      exit 1
    fi
  done
  echo "==> Phase 3b: only GraphQLSchema blocks the export (GraphQLApi / ApiKey / DataSource / Resolver identifiers resolved)"
fi

echo "==> Phase 4: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

assert_gone "AppSync API ${API_ID} still exists after destroy" \
  aws appsync get-graphql-api --api-id "${API_ID}" --region "${REGION}"
echo "    OK: AppSync API is gone"

assert_gone "EventBus cdkd-appsync-example-bus still exists after destroy" \
  aws events describe-event-bus --name cdkd-appsync-example-bus --region "${REGION}"
echo "    OK: EventBridge bus is gone"

for leftover_name in "${API_NAME}" "${API_NAME}-renamed" "${API_NAME}-authgap"; do
  REMAINING_APIS="$(aws appsync list-graphql-apis --region "${REGION}" \
    --query "length(graphqlApis[?name=='${leftover_name}'])" --output text)"
  assert_eq "leftover '${leftover_name}' APIs" "0" "${REMAINING_APIS}"
done

REMAINING_POOLS="$(aws cognito-idp list-user-pools --max-results 60 --region "${REGION}" \
  --query "length(UserPools[?Name=='${POOL_NAME}'])" --output text)"
assert_eq "leftover '${POOL_NAME}' user pools" "0" "${REMAINING_POOLS}"

assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state file is gone"

echo "==> Final teardown + state-version sweep"
cleanup
trap - EXIT INT TERM
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "appsync state teardown"

echo ""
echo "==> appsync test passed (#609 GraphQLApi + Resolver + DataSource config properties reach AWS on create / update / removal + clean destroy)"
