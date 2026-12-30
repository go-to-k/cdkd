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

REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"
export AWS_PAGER="" AWS_CLI_AUTO_PROMPT=off
STACK="CdkdDriftNestedUnsetMembersExample"

REPO_ROOT="$(git rev-parse --show-toplevel)"
TEST_DIR="${REPO_ROOT}/tests/integration/drift-nested-unset-members"
CLI="node ${REPO_ROOT}/dist/cli.js"

ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
STATE_BUCKET="${STATE_BUCKET:-cdkd-state-${ACCOUNT_ID}}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
echo "[verify] region=${REGION} stack=${STACK}"

echo "[verify] step 1: install + build cdkd"
(cd "${REPO_ROOT}" && pnpm install)
(cd "${REPO_ROOT}" && vp run build)

cd "${TEST_DIR}"
if [ ! -d node_modules ]; then
  vp install
fi
LOG="$(mktemp)"
STATE="$(mktemp)"

# The REST stage's access log needs the account-wide API Gateway logging role. Use the account's own
# while it exists; other runs share the setting.
LOG_ROLE="cdkd-integ-drift-nested-unset-api-log-${REGION}"
LOG_ROLE_POLICY="arn:aws:iam::aws:policy/service-role/AmazonAPIGatewayPushToCloudWatchLogs"
account_log_role() {
  aws apigateway get-account --region "${REGION}" --query cloudwatchRoleArn --output text
}
set_account_log_role() { # usage: set_account_log_role <arn-or-empty>
  local ops out=""
  ops="$(jq -nc --arg v "$1" '[{op: "replace", path: "/cloudwatchRoleArn", value: $v}]')"
  # A new role is refused until IAM has spread it.
  for _ in 1 2 3 4 5 6 7 8; do
    out="$(aws apigateway update-account --region "${REGION}" --patch-operations "${ops}" 2>&1 >/dev/null)" && return 0
    sleep 10
  done
  echo "[verify] FAIL: could not set the account's API Gateway logging role to '${1:-<unset>}': ${out}"
  return 1
}
ensure_log_role() {
  local now arn
  now="$(account_log_role)"
  # Only a not-found answer means the role is gone; any other failure stops the run.
  if [ "${now}" != "None" ] && ! gone_probe aws iam get-role --role-name "${now##*/}"; then
    return 0
  fi
  arn="$(aws iam create-role --role-name "${LOG_ROLE}" --query Role.Arn --output text --assume-role-policy-document \
    '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"apigateway.amazonaws.com"},"Action":"sts:AssumeRole"}]}')"
  aws iam attach-role-policy --role-name "${LOG_ROLE}" --policy-arn "${LOG_ROLE_POLICY}"
  set_account_log_role "${arn}"
}
drop_log_role() {
  local now
  if gone_probe aws iam get-role --role-name "${LOG_ROLE}"; then return 0; fi
  now="$(account_log_role)" || return 1
  if [ "${now##*/}" = "${LOG_ROLE}" ]; then set_account_log_role "" || return 1; fi
  aws iam detach-role-policy --role-name "${LOG_ROLE}" --policy-arn "${LOG_ROLE_POLICY}" || true
  aws iam delete-role --role-name "${LOG_ROLE}"
}

cleanup() {
  rc=$?
  rm -f "${LOG:-}" "${STATE:-}"
  if [ "${rc}" -ne 0 ]; then
    echo "[verify] FAIL (exit ${rc}) — attempting destroy to clean up"
    ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force || true
  fi
  drop_log_role || [ "${rc}" -ne 0 ] || rc=1
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

expect_exit() {
  local want="$1" got=0
  shift
  "$@" >"${LOG}" 2>&1 </dev/null || got=$?
  cat "${LOG}"
  if [ "${got}" -ne "${want}" ]; then
    echo "[verify] FAIL: expected exit ${want}, got ${got}: $*"
    exit 1
  fi
}

id_of() { jq -er --arg id "$1" '.resources[$id].physicalId' "${STATE}"; }
output_of() { jq -er --arg k "$1" '.outputs[$k] | if type == "object" then .value else . end' "${STATE}"; }

# Fails unless the JSON on stdin satisfies the jq filter.
expect_json() { # usage: <json> | expect_json "<what>" '<jq filter>'
  local body
  body="$(cat)"
  jq -e "$2" >/dev/null <<<"${body:-"{}"}" || {
    echo "[verify] FAIL: $1: ${body}"
    exit 1
  }
}

drop_log_role
ensure_log_role

echo "[verify] step 2: cdkd deploy"
${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --require-approval never --yes </dev/null
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${STATE}" --region "${REGION}" --only-show-errors
API="$(id_of HttpApi)"
PLAIN_API="$(id_of PlainApi)"
INTEGRATION="$(jq -er '.resources.Integration.physicalId | split("|") | last' "${STATE}")"
REST="$(id_of RestApi)"
GROUP="$(id_of Group)"
STREAM="$(id_of Stream)"
CACHE_POLICY="$(output_of CachePolicyId)"
REQUEST_POLICY="$(output_of RequestPolicyId)"
HEADERS_POLICY="$(output_of HeadersPolicyId)"
CLUSTER="$(output_of ClusterName)"
SERVICE="$(output_of ServiceName)"
for lid in CachePolicy RequestPolicy HeadersPolicy; do
  jq -e --arg id "${lid}" '.resources[$id].provisionedBy == "cc-api"' "${STATE}" >/dev/null \
    || { echo "[verify] FAIL: ${lid} is not routed through Cloud Control"; exit 1; }
done

jq -e '[.resources[] | select(.resourceType == "AWS::ECS::Service") | (.properties, .observedProperties)
  | .DeploymentConfiguration | (. != null and (has("Alarms") | not))] == [true, true]' "${STATE}" >/dev/null \
  || { echo "[verify] FAIL: the service's Alarms block is declared or recorded, so the ECS arm proves nothing"; exit 1; }

echo "[verify] step 3: cdkd drift is clean after the deploy"
expect_exit 0 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}"

read_group() {
  aws autoscaling describe-auto-scaling-groups --auto-scaling-group-names "${GROUP}" --output json </dev/null
}
read_hook() {
  aws autoscaling describe-lifecycle-hooks --auto-scaling-group-name "${GROUP}" --output json </dev/null
}
read_stream() {
  aws firehose describe-delivery-stream --delivery-stream-name "${STREAM}" --output json </dev/null
}

echo "[verify] step 4: set the unset members outside cdkd"
aws apigatewayv2 update-api --api-id "${API}" \
  --cors-configuration 'AllowOrigins=https://a.example.com,MaxAge=600' </dev/null >/dev/null
aws apigatewayv2 update-api --api-id "${PLAIN_API}" \
  --cors-configuration 'AllowOrigins=*,MaxAge=300' </dev/null >/dev/null
aws apigatewayv2 update-integration --api-id "${API}" --integration-id "${INTEGRATION}" \
  --response-parameters '{"200":{"append:header.a":"a","append:header.b":"b"},"404":{"append:header.b":"b"}}' </dev/null >/dev/null
aws apigatewayv2 update-stage --api-id "${API}" --stage-name live \
  --route-settings '{"GET /a":{"DetailedMetricsEnabled":true}}' </dev/null >/dev/null
aws apigateway update-stage --rest-api-id "${REST}" --stage-name live \
  --patch-operations 'op=replace,path=/accessLogSettings/format,value=$context.requestId' </dev/null >/dev/null
aws autoscaling update-auto-scaling-group --auto-scaling-group-name "${GROUP}" \
  --mixed-instances-policy '{"InstancesDistribution":{"SpotMaxPrice":"0.05","OnDemandBaseCapacity":1}}' </dev/null
aws autoscaling put-lifecycle-hook --auto-scaling-group-name "${GROUP}" --lifecycle-hook-name hook \
  --lifecycle-transition autoscaling:EC2_INSTANCE_TERMINATING --heartbeat-timeout 60 \
  --notification-target-arn "$(output_of HookQueueArn)" --role-arn "$(output_of HookRoleArn)" </dev/null
aws ecs update-service --cluster "${CLUSTER}" --service "${SERVICE}" \
  --deployment-configuration "$(jq -nc --arg a "$(output_of AlarmName)" '{alarms:{alarmNames:[$a],enable:true,rollback:true}}')" </dev/null >/dev/null

config="$(aws cloudfront get-cache-policy --id "${CACHE_POLICY}" --output json </dev/null)"
aws cloudfront update-cache-policy --id "${CACHE_POLICY}" --if-match "$(jq -r .ETag <<<"${config}")" \
  --cache-policy-config "$(jq -c '.CachePolicy.CachePolicyConfig + {Comment:"oob"}' <<<"${config}")" </dev/null >/dev/null
config="$(aws cloudfront get-origin-request-policy --id "${REQUEST_POLICY}" --output json </dev/null)"
aws cloudfront update-origin-request-policy --id "${REQUEST_POLICY}" --if-match "$(jq -r .ETag <<<"${config}")" \
  --origin-request-policy-config "$(jq -c '.OriginRequestPolicy.OriginRequestPolicyConfig + {Comment:"oob"}' <<<"${config}")" </dev/null >/dev/null
config="$(aws cloudfront get-response-headers-policy --id "${HEADERS_POLICY}" --output json </dev/null)"
aws cloudfront update-response-headers-policy --id "${HEADERS_POLICY}" --if-match "$(jq -r .ETag <<<"${config}")" \
  --response-headers-policy-config "$(jq -c '.ResponseHeadersPolicy.ResponseHeadersPolicyConfig | .SecurityHeadersConfig |= with_entries(select(.value != {})) | .SecurityHeadersConfig.FrameOptions = {Override:true,FrameOption:"DENY"}' <<<"${config}")" </dev/null >/dev/null

stream="$(read_stream)"
aws firehose update-destination --delivery-stream-name "${STREAM}" \
  --current-delivery-stream-version-id "$(jq -r .DeliveryStreamDescription.VersionId <<<"${stream}")" \
  --destination-id "$(jq -r '.DeliveryStreamDescription.Destinations[0].DestinationId' <<<"${stream}")" \
  --extended-s3-destination-update "$(jq -nc --arg b "$(output_of BucketArn)" --arg r "$(output_of StreamRoleArn)" \
    '{BufferingHints:{IntervalInSeconds:90,SizeInMBs:5},S3BackupMode:"Enabled",S3BackupUpdate:{BucketARN:$b,RoleARN:$r}}')" </dev/null

read_group | expect_json "the out-of-band Spot price is not live" \
  '.AutoScalingGroups[0].MixedInstancesPolicy.InstancesDistribution.SpotMaxPrice == "0.05"'
read_hook | expect_json "the out-of-band hook target is not live" \
  '.LifecycleHooks[0].NotificationTargetARN != null and .LifecycleHooks[0].HeartbeatTimeout == 60'
read_stream | expect_json "the out-of-band backup mode is not live" \
  '.DeliveryStreamDescription.Destinations[0].ExtendedS3DestinationDescription.S3BackupMode == "Enabled"'

echo "[verify] step 5: cdkd drift reports every resource"
expect_exit 1 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}"
for needle in "HttpApi (" "PlainApi (" "Integration (" "HttpStage (" "RestStage (" "Group (" "(AWS::ECS::Service)" "CachePolicy (" "RequestPolicy (" "HeadersPolicy (" "Stream ("; do
  grep -qF "${needle}" "${LOG}" || { echo "[verify] FAIL: drift did not report ${needle}"; exit 1; }
done

echo "[verify] step 6: cdkd drift --revert clears each member and withholds what AWS cannot clear in place"
expect_exit 2 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}" --revert --yes
grep -F "/Group (AWS::AutoScaling::AutoScalingGroup): not reverted — cdkd withheld it" "${LOG}" | grep -qF "deleting the lifecycle hook" \
  || { echo "[verify] FAIL: the hook's role was not withheld with its reason"; exit 1; }
grep -F "/Stream (AWS::KinesisFirehose::DeliveryStream): not reverted — cdkd withheld it" "${LOG}" | grep -qF "cannot turn S3 backup off" \
  || { echo "[verify] FAIL: the backup mode was not withheld with its reason"; exit 1; }
if grep -qE "not applied by AWS —|AWS update failed" "${LOG}"; then
  echo "[verify] FAIL: a revert was not applied"
  exit 1
fi

aws apigatewayv2 get-api --api-id "${API}" --output json </dev/null \
  | expect_json "CORS MaxAge stays" '(.CorsConfiguration.MaxAge // 0) == 0 and .CorsConfiguration.AllowOrigins == ["https://a.example.com"]'
aws apigatewayv2 get-api --api-id "${PLAIN_API}" --output json </dev/null \
  | expect_json "a CORS block the template lacks stays" '.ApiId != null and .CorsConfiguration == null'
aws apigatewayv2 get-integration --api-id "${API}" --integration-id "${INTEGRATION}" --output json </dev/null \
  | expect_json "response parameters stay" '.ResponseParameters == {"200":{"append:header.a":"a"}}'
aws apigatewayv2 get-stage --api-id "${API}" --stage-name live --output json </dev/null \
  | expect_json "route settings differ" '.RouteSettings["GET /a"] | has("DetailedMetricsEnabled") | not'
aws apigatewayv2 get-stage --api-id "${API}" --stage-name live --output json </dev/null \
  | expect_json "route throttles differ" '.RouteSettings["GET /a"] | .ThrottlingBurstLimit == 10 and .ThrottlingRateLimit == 20'
aws apigateway get-stage --rest-api-id "${REST}" --stage-name live --output json </dev/null \
  | expect_json "the access log format stays" '.accessLogSettings.destinationArn != null and .accessLogSettings.format == null'
read_group | expect_json "the Spot price or base capacity stays" \
  '.AutoScalingGroups[0].MixedInstancesPolicy.InstancesDistribution | .SpotMaxPrice == null and .OnDemandBaseCapacity == 0'
read_hook | expect_json "the hook target stays or its timeout was not restored" \
  '.LifecycleHooks[0] | .NotificationTargetARN == null and .HeartbeatTimeout == 300'
aws ecs describe-services --cluster "${CLUSTER}" --services "${SERVICE}" --output json </dev/null \
  | expect_json "deployment alarms stay" '(.services[0].deploymentConfiguration.alarms.alarmNames // []) == [] and .services[0].deploymentConfiguration.alarms.enable != true'
aws cloudfront get-cache-policy --id "${CACHE_POLICY}" --output json </dev/null \
  | expect_json "the cache policy comment stays" '(.CachePolicy.CachePolicyConfig.Comment // "") == ""'
aws cloudfront get-origin-request-policy --id "${REQUEST_POLICY}" --output json </dev/null \
  | expect_json "the origin request policy comment stays" '(.OriginRequestPolicy.OriginRequestPolicyConfig.Comment // "") == ""'
aws cloudfront get-response-headers-policy --id "${HEADERS_POLICY}" --output json </dev/null \
  | expect_json "the frame header stays" '.ResponseHeadersPolicy.ResponseHeadersPolicyConfig.SecurityHeadersConfig | (.FrameOptions // {}) == {} and .ContentTypeOptions.Override == true'
read_stream | expect_json "the buffering interval was not restored beside the withheld backup mode" \
  '.DeliveryStreamDescription.Destinations[0].ExtendedS3DestinationDescription | .BufferingHints.IntervalInSeconds == 300 and .S3BackupMode == "Enabled"'

echo "[verify] step 7: only the two withheld resources still drift"
expect_exit 1 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}"
for needle in "HttpApi (" "PlainApi (" "Integration (" "HttpStage (" "RestStage (" "(AWS::ECS::Service)" "CachePolicy (" "RequestPolicy (" "HeadersPolicy ("; do
  if grep -qF "${needle}" "${LOG}"; then
    echo "[verify] FAIL: ${needle} still drifts after the revert"
    exit 1
  fi
done
for needle in "Group (" "Stream ("; do
  grep -qF "${needle}" "${LOG}" || { echo "[verify] FAIL: ${needle} should still drift"; exit 1; }
done
grep -qF "LifecycleHookSpecificationList" "${LOG}" && grep -qF "S3BackupMode" "${LOG}" \
  || { echo "[verify] FAIL: the drift left is not the withheld members"; exit 1; }
if grep -qE "SpotMaxPrice|OnDemandBaseCapacity|BufferingHints.IntervalInSeconds: 90" "${LOG}"; then
  echo "[verify] FAIL: a reverted member of a withheld resource still drifts"
  exit 1
fi

echo "[verify] step 8: a declared member that an accepted record lacks stays, an undeclared one goes"
aws apigateway update-stage --rest-api-id "${REST}" --stage-name live \
  --patch-operations 'op=remove,path=/variables/second' </dev/null >/dev/null
expect_exit 0 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}" --accept --yes
aws apigateway update-stage --rest-api-id "${REST}" --stage-name live \
  --patch-operations 'op=replace,path=/variables/second,value=b' 'op=replace,path=/variables/oob,value=c' </dev/null >/dev/null
expect_exit 2 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}" --revert --yes
grep -F "/RestStage (AWS::ApiGateway::Stage): refused to revert Variables" "${LOG}" | grep -qF "drift --accept" \
  || { echo "[verify] FAIL: the kept stage variable was not reported with its remedy"; exit 1; }
aws apigateway get-stage --rest-api-id "${REST}" --stage-name live --output json </dev/null \
  | expect_json "the declared variable was reverted" '.variables == {"first":"a","second":"b","oob":"c"}'
aws apigateway update-stage --rest-api-id "${REST}" --stage-name live \
  --patch-operations 'op=remove,path=/variables/second' </dev/null >/dev/null
expect_exit 0 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}" --revert --yes
aws apigateway get-stage --rest-api-id "${REST}" --stage-name live --output json </dev/null \
  | expect_json "the stage variables differ" '.variables == {"first":"a"}'

echo "[verify] step 9: cdkd destroy"
${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force </dev/null
assert_gone "HTTP API ${API} leaked" aws apigatewayv2 get-api --api-id "${API}"
assert_gone "HTTP API ${PLAIN_API} leaked" aws apigatewayv2 get-api --api-id "${PLAIN_API}"
assert_gone "REST API ${REST} leaked" aws apigateway get-rest-api --rest-api-id "${REST}"
assert_gone "stream ${STREAM} leaked" aws firehose describe-delivery-stream --delivery-stream-name "${STREAM}"
assert_gone "cache policy leaked" aws cloudfront get-cache-policy --id "${CACHE_POLICY}"
assert_gone "headers policy leaked" aws cloudfront get-response-headers-policy --id "${HEADERS_POLICY}"
read_group | expect_json "the group survived destroy" '.AutoScalingGroups == []'
assert_gone "state.json survived the destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

drop_log_role
trap - EXIT INT TERM
rm -f "${LOG}" "${STATE}"
echo "[verify] PASS"
