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
STACK="CdkdDriftSdkUnsetKeysExample"

REPO_ROOT="$(git rev-parse --show-toplevel)"
TEST_DIR="${REPO_ROOT}/tests/integration/drift-sdk-unset-keys"
CLI="node ${REPO_ROOT}/dist/cli.js"

ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
STATE_BUCKET="${STATE_BUCKET:-cdkd-state-${ACCOUNT_ID}}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
echo "[verify] region=${REGION} stack=${STACK} state-bucket=${STATE_BUCKET}"

echo "[verify] step 1: install + build cdkd"
(cd "${REPO_ROOT}" && pnpm install)
(cd "${REPO_ROOT}" && vp run build)

cd "${TEST_DIR}"
if [ ! -d node_modules ]; then
  vp install
fi
LOG="$(mktemp)"

cleanup() {
  rc=$?
  rm -f "${LOG:-}"
  if [ "${rc}" -ne 0 ]; then
    echo "[verify] FAIL (exit ${rc}) — attempting destroy to clean up"
    ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force || true
    [ -z "${SC_NAMESPACE:-}" ] || delete_sc_namespace || true
  fi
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

record_of() { # usage: record_of <logicalId> <key>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" | python3 -c "
import json, sys
r = json.load(sys.stdin)['resources'][sys.argv[1]]
absent = sys.argv[2] not in (r.get('observedProperties') or {})
listed = sys.argv[2] in (r.get('ccUnsetKeysAtCapture') or [])
print(r.get('provisionedBy', 'sdk'), r['physicalId'], 'absent' if absent else 'present', 'listed' if listed else 'unlisted')" "$1" "$2"
}

# SQS applies an attribute change within 60 s, so poll.
wait_rap() { # usage: wait_rap set|unset
  local attempt
  for attempt in $(seq 1 19); do
    [ "${attempt}" -gt 1 ] && sleep 5
    LIVE_RAP="$(aws sqs get-queue-attributes --queue-url "${QUEUE_URL}" --attribute-names RedriveAllowPolicy --region "${REGION}" --query Attributes.RedriveAllowPolicy --output text)" || return 1
    case "$1:${LIVE_RAP}" in unset:|unset:None|set:*denyAll*) return 0 ;; esac
  done
  return 1
}

echo "[verify] step 2: cdkd deploy"
${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --require-approval never </dev/null

read -r Q_ROUTE QUEUE_URL Q_ABSENT Q_LISTED <<<"$(record_of Queue RedriveAllowPolicy)"
read -r S_ROUTE SUB_ARN S_ABSENT S_LISTED <<<"$(record_of Sub FilterPolicy)"
read -r F_ROUTE FN F_ABSENT F_LISTED <<<"$(record_of Fn ReservedConcurrentExecutions)"
read -r A_ROUTE ALARM A_ABSENT A_LISTED <<<"$(record_of Alarm ExtendedStatistic)"
read -r U_ROUTE IAM_USER U_ABSENT U_LISTED <<<"$(record_of User Tags)"
read -r C_ROUTE CLUSTER C_ABSENT C_LISTED <<<"$(record_of Cluster ServiceConnectDefaults)"
read -r K_ROUTE KEY_ID K_ABSENT K_LISTED <<<"$(record_of Key RotationPeriodInDays)"
read -r R_ROUTE WS_ROUTE R_ABSENT R_LISTED <<<"$(record_of WsRoute RequestParameters)"
read -r D_ROUTE DEST D_ABSENT D_LISTED <<<"$(record_of Dest DeliveryDestinationPolicy)"
WS_API="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" | python3 -c "import json,sys; print(json.load(sys.stdin)['resources']['WsApi']['physicalId'])")"
DEST_GROUP="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" | python3 -c "import json,sys; print(json.load(sys.stdin)['resources']['DestGroup']['physicalId'])")"
SC_NAMESPACE="cdkd-8448-drift-sdk-unset-keys"
delete_sc_namespace() {
  # Delete every namespace of that name: an earlier failed run may have left one.
  local id
  for id in $(aws servicediscovery list-namespaces --region "${REGION}" --query "Namespaces[?Name=='${SC_NAMESPACE}'].Id" --output text); do
    [ "${id}" = None ] || aws servicediscovery delete-namespace --id "${id}" --region "${REGION}" >/dev/null
  done
}
TOPIC_ARN="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" | python3 -c "import json,sys; print(json.load(sys.stdin)['resources']['Topic']['physicalId'])")"
ROLE="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" | python3 -c "import json,sys; print(json.load(sys.stdin)['resources']['FnRole']['physicalId'])")"
echo "[verify] queue=${QUEUE_URL} (${Q_ROUTE} ${Q_ABSENT} ${Q_LISTED}) sub=${SUB_ARN} (${S_ROUTE} ${S_ABSENT} ${S_LISTED}) fn=${FN} (${F_ROUTE} ${F_ABSENT} ${F_LISTED})"
for row in "Queue:${Q_ROUTE}:${Q_ABSENT}" "Sub:${S_ROUTE}:${S_ABSENT}" "Fn:${F_ROUTE}:${F_ABSENT}" "User:${U_ROUTE}:${U_ABSENT}" \
  "Cluster:${C_ROUTE}:${C_ABSENT}" "Key:${K_ROUTE}:${K_ABSENT}" "WsRoute:${R_ROUTE}:${R_ABSENT}" "Dest:${D_ROUTE}:${D_ABSENT}"; do
  IFS=: read -r lid route absent <<<"${row}"
  [ "${route}" = "sdk" ] || { echo "[verify] FAIL: ${lid} is not on the SDK route (${route})"; exit 1; }
  [ "${absent}" = "absent" ] || { echo "[verify] FAIL: ${lid}: the snapshot already holds the key; the fixture no longer reaches #8234"; exit 1; }
done

echo "[verify] step 3: cdkd drift is clean after the deploy (no phantom drift on unset keys)"
expect_exit 0 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}"

echo "[verify] restore a mutually exclusive alarm statistic (#8266)"
[ "${A_ROUTE}:${A_ABSENT}:${A_LISTED}" = sdk:absent:listed ] || { echo "FAIL: missing SDK alarm baseline"; exit 1; }
alarm_stats() {
  aws cloudwatch describe-alarms --region "${REGION}" --alarm-names "${ALARM}" \
    --query 'MetricAlarms[0].[Statistic,ExtendedStatistic]' --output json | jq -c .
}
aws cloudwatch put-metric-alarm --region "${REGION}" --alarm-name "${ALARM}" \
  --namespace Cdkd/Drift --metric-name Latency --comparison-operator GreaterThanThreshold \
  --evaluation-periods 1 --threshold 10 --period 60 --extended-statistic p99
[ "$(alarm_stats)" = '[null,"p99"]' ] || { echo "FAIL: alarm statistic did not change"; exit 1; }
expect_exit 1 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}"
grep -qF ExtendedStatistic "${LOG}" || { echo "FAIL: statistic change missed"; exit 1; }
expect_exit 0 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}" --revert --yes
[ "$(alarm_stats)" = '["Average",null]' ] || { echo "FAIL: alarm statistic was not restored"; exit 1; }
expect_exit 0 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}"

echo "[verify] restore a single metric over an out-of-band metric query"
aws cloudwatch put-metric-alarm --region "${REGION}" --alarm-name "${ALARM}" \
  --comparison-operator GreaterThanThreshold --evaluation-periods 1 --threshold 10 \
  --metrics '[{"Id":"m","MetricStat":{"Metric":{"Namespace":"Cdkd/Drift","MetricName":"Latency"},"Period":60,"Stat":"Sum"},"ReturnData":true}]'
alarm_metric() {
  aws cloudwatch describe-alarms --region "${REGION}" --alarm-names "${ALARM}" \
    --query 'MetricAlarms[0].[MetricName,Metrics[0].Id]' --output json | jq -c .
}
[ "$(alarm_metric)" = '[null,"m"]' ] || { echo "FAIL: alarm query did not change"; exit 1; }
expect_exit 0 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}" --revert --yes
[ "$(alarm_metric)" = '["Latency",null]' ] || { echo "FAIL: alarm query was not cleared"; exit 1; }
expect_exit 0 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}"

echo "[verify] step 4: set the four properties out of band"
aws sqs set-queue-attributes --queue-url "${QUEUE_URL}" --region "${REGION}" \
  --attributes '{"RedriveAllowPolicy":"{\"redrivePermission\":\"denyAll\"}"}' </dev/null
wait_rap set || { echo "[verify] FAIL: the out-of-band RedriveAllowPolicy never read back (${LIVE_RAP})"; exit 1; }
aws sns set-subscription-attributes --subscription-arn "${SUB_ARN}" --attribute-name FilterPolicy \
  --attribute-value '{"cdkd":["oob"]}' --region "${REGION}" </dev/null
aws lambda put-function-concurrency --function-name "${FN}" --reserved-concurrent-executions 1 \
  --region "${REGION}" </dev/null >/dev/null
aws iam tag-user --user-name "${IAM_USER}" --tags Key=cdkd-oob,Value=oob </dev/null
aws ecs update-cluster --cluster "${CLUSTER}" --service-connect-defaults "namespace=${SC_NAMESPACE}" \
  --region "${REGION}" </dev/null >/dev/null
aws kms enable-key-rotation --key-id "${KEY_ID}" --rotation-period-in-days 90 --region "${REGION}" </dev/null
aws apigatewayv2 update-route --api-id "${WS_API}" --route-id "${WS_ROUTE}" \
  --request-parameters '{"route.request.querystring.cdkd":{"Required":true}}' --region "${REGION}" </dev/null >/dev/null
DEST_ARN="arn:aws:logs:${REGION}:${ACCOUNT_ID}:delivery-destination:${DEST}"
aws logs put-delivery-destination-policy --delivery-destination-name "${DEST}" --region "${REGION}" \
  --delivery-destination-policy "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Sid\":\"CdkdOob\",\"Effect\":\"Allow\",\"Principal\":{\"AWS\":\"${ACCOUNT_ID}\"},\"Action\":\"logs:CreateDelivery\",\"Resource\":\"${DEST_ARN}\"}]}" \
  </dev/null >/dev/null

echo "[verify] step 5: cdkd drift reports all eight (#8234, #8283, #8448)"
expect_exit 1 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}"
for needle in "Queue (AWS::SQS::Queue)" "RedriveAllowPolicy" "Sub (AWS::SNS::Subscription)" "FilterPolicy" "Fn (AWS::Lambda::Function)" "ReservedConcurrentExecutions" "User (AWS::IAM::User)" "cdkd-oob" \
  "ServiceConnectDefaults" "RotationPeriodInDays" "RequestParameters" "DeliveryDestinationPolicy"; do
  grep -qF "${needle}" "${LOG}" || { echo "[verify] FAIL: drift did not report ${needle} (#8234)"; exit 1; }
done
for row in "Queue:${Q_LISTED}" "Sub:${S_LISTED}" "Fn:${F_LISTED}" "User:${U_LISTED}" \
  "Cluster:${C_LISTED}" "Key:${K_LISTED}" "WsRoute:${R_LISTED}" "Dest:${D_LISTED}"; do
  IFS=: read -r lid listed <<<"${row}"
  [ "${listed}" = "listed" ] || { echo "[verify] FAIL: ${lid}: the capture did not record its unset property (#8234)"; exit 1; }
done

echo "[verify] step 6: cdkd drift --revert resets all eight (each measured to reset, #8280, #8448)"
expect_exit 0 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}" --revert --yes
for res in "Queue (AWS::SQS::Queue)" "Sub (AWS::SNS::Subscription)" "Fn (AWS::Lambda::Function)" "User (AWS::IAM::User)" \
  "Cluster (AWS::ECS::Cluster)" "Key (AWS::KMS::Key)" "WsRoute (AWS::ApiGatewayV2::Route)" "Dest (AWS::Logs::DeliveryDestination)"; do
  grep -qF "provider.update on ${res}" "${LOG}" || { echo "[verify] FAIL: the plan did not revert ${res}"; exit 1; }
done
if grep -qF "NOT reverted" "${LOG}"; then
  echo "[verify] FAIL: a resource was refused; every key here has a measured reset"
  exit 1
fi
wait_rap unset || { echo "[verify] FAIL: RedriveAllowPolicy not reset (${LIVE_RAP})"; exit 1; }
LIVE_FP="$(aws sns get-subscription-attributes --subscription-arn "${SUB_ARN}" --region "${REGION}" --query Attributes.FilterPolicy --output text)"
case "${LIVE_FP}" in ""|None) ;; *) echo "[verify] FAIL: FilterPolicy not reset (${LIVE_FP})"; exit 1 ;; esac
LIVE_RC="$(aws lambda get-function-concurrency --function-name "${FN}" --region "${REGION}" --query ReservedConcurrentExecutions --output text)"
case "${LIVE_RC}" in ""|None) ;; *) echo "[verify] FAIL: reserved concurrency not reset (${LIVE_RC})"; exit 1 ;; esac
LIVE_UT="$(aws iam list-user-tags --user-name "${IAM_USER}" --query 'length(Tags)' --output text)"
[ "${LIVE_UT}" = 0 ] || { echo "[verify] FAIL: the out-of-band user tag was not removed (${LIVE_UT} tag(s) left)"; exit 1; }
LIVE_SC="$(aws ecs describe-clusters --clusters "${CLUSTER}" --region "${REGION}" --query 'clusters[0].serviceConnectDefaults' --output text)"
case "${LIVE_SC}" in ""|None) ;; *) echo "[verify] FAIL: ServiceConnectDefaults not cleared (${LIVE_SC}) (#8448)"; exit 1 ;; esac
delete_sc_namespace
LIVE_ROT="$(aws kms get-key-rotation-status --key-id "${KEY_ID}" --region "${REGION}" --query '[KeyRotationEnabled,RotationPeriodInDays]' --output text)"
case "${LIVE_ROT}" in False*None|False) ;; *) echo "[verify] FAIL: key rotation not turned off (${LIVE_ROT}) (#8448)"; exit 1 ;; esac
LIVE_RP="$(aws apigatewayv2 get-route --api-id "${WS_API}" --route-id "${WS_ROUTE}" --region "${REGION}" --query RequestParameters --output text)"
case "${LIVE_RP}" in ""|None) ;; *) echo "[verify] FAIL: route RequestParameters not deleted (${LIVE_RP}) (#8448)"; exit 1 ;; esac
LIVE_DP="$(aws logs get-delivery-destination-policy --delivery-destination-name "${DEST}" --region "${REGION}" --query policy.deliveryDestinationPolicy --output text)"
case "${LIVE_DP}" in ""|None) ;; *) echo "[verify] FAIL: delivery destination policy not deleted (#8448)"; exit 1 ;; esac
expect_exit 0 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}"

echo "[verify] step 6b: keys a read recorded EMPTY, set out of band, are drift and revert (#8568)"
read_empty() { # usage: read_empty <logicalId> <key> -> "<physicalId> <empty|missing|set>"
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" | python3 -c "
import json, sys
r = json.load(sys.stdin)['resources'][sys.argv[1]]
o = r.get('observedProperties') or {}
v = o.get(sys.argv[2], 'MISSING') if sys.argv[2] in o else 'MISSING'
print(r['physicalId'], 'missing' if v == 'MISSING' else ('empty' if v in (None, [], {}) else 'set'))" "$1" "$2"
}
# A bucket's capture right after create can record no baseline; refresh-observed records one.
expect_exit 0 ${CLI} state refresh-observed "${STACK}" --state-bucket "${STATE_BUCKET}" --yes
read -r BUCKET B_WEB <<<"$(read_empty Bucket WebsiteConfiguration)"
read -r _ B_TAGS <<<"$(read_empty Bucket Tags)"
read -r DLQ_URL Q_TAGS <<<"$(read_empty Dlq Tags)"
read -r _ Q_RDP <<<"$(read_empty Dlq RedrivePolicy)"
read -r _ F_TAGS <<<"$(read_empty Fn Tags)"
read -r _ K_TAGS <<<"$(read_empty Key Tags)"
for row in "Bucket.WebsiteConfiguration:${B_WEB}" "Bucket.Tags:${B_TAGS}" "Dlq.Tags:${Q_TAGS}" \
  "Dlq.RedrivePolicy:${Q_RDP}" "Fn.Tags:${F_TAGS}" "Key.Tags:${K_TAGS}"; do
  IFS=: read -r what how <<<"${row}"
  [ "${how}" = empty ] || { echo "[verify] FAIL: ${what} is ${how} in the snapshot, not recorded empty; the fixture no longer reaches #8568"; exit 1; }
done
# Use `Dlq`: revert refuses a queue (`Queue`, SNS endpoint) another type may write a RedrivePolicy
# for.
QUEUE_ARN="$(aws sqs get-queue-attributes --queue-url "${QUEUE_URL}" --attribute-names QueueArn --region "${REGION}" --query Attributes.QueueArn --output text)"
aws s3api put-bucket-website --bucket "${BUCKET}" --region "${REGION}" \
  --website-configuration '{"IndexDocument":{"Suffix":"index.html"}}' </dev/null
aws s3api put-bucket-tagging --bucket "${BUCKET}" --region "${REGION}" \
  --tagging 'TagSet=[{Key=cdkd-8568,Value=oob}]' </dev/null
aws sqs tag-queue --queue-url "${DLQ_URL}" --tags cdkd-8568=oob --region "${REGION}" </dev/null
aws sqs set-queue-attributes --queue-url "${DLQ_URL}" --region "${REGION}" \
  --attributes "{\"RedrivePolicy\":\"{\\\"deadLetterTargetArn\\\":\\\"${QUEUE_ARN}\\\",\\\"maxReceiveCount\\\":3}\"}" </dev/null
FN_ARN="arn:aws:lambda:${REGION}:${ACCOUNT_ID}:function:${FN}"
aws lambda tag-resource --resource "${FN_ARN}" --tags cdkd-8568=oob --region "${REGION}" </dev/null
aws kms tag-resource --key-id "${KEY_ID}" --tags TagKey=cdkd-8568,TagValue=oob --region "${REGION}" </dev/null
wait_rdp() { # usage: wait_rdp set|unset
  local attempt
  for attempt in $(seq 1 19); do
    [ "${attempt}" -gt 1 ] && sleep 5
    LIVE_RDP="$(aws sqs get-queue-attributes --queue-url "${DLQ_URL}" --attribute-names RedrivePolicy --region "${REGION}" --query Attributes.RedrivePolicy --output text)" || return 1
    case "$1:${LIVE_RDP}" in unset:|unset:None|set:*deadLetterTargetArn*) return 0 ;; esac
  done
  return 1
}
wait_rdp set || { echo "[verify] FAIL: the out-of-band RedrivePolicy never read back (${LIVE_RDP})"; exit 1; }
expect_exit 1 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}"
for needle in "Bucket (AWS::S3::Bucket)" "WebsiteConfiguration" "RedrivePolicy" "Key (AWS::KMS::Key)"; do
  grep -qF "${needle}" "${LOG}" || { echo "[verify] FAIL: drift did not report ${needle} (#8568)"; exit 1; }
done
[ "$(grep -cF 'cdkd-8568' "${LOG}")" -ge 4 ] || { echo "[verify] FAIL: drift did not report each out-of-band tag (#8568)"; exit 1; }
expect_exit 0 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}" --revert --yes
if grep -qF "NOT reverted" "${LOG}"; then
  echo "[verify] FAIL: a resource was refused; a key recorded empty reverts by its recorded value (#8568)"
  exit 1
fi
WEB_OUT="$(aws s3api get-bucket-website --bucket "${BUCKET}" --region "${REGION}" 2>&1 || true)"
grep -qF NoSuchWebsiteConfiguration <<<"${WEB_OUT}" || { echo "[verify] FAIL: the bucket website was not removed: ${WEB_OUT}"; exit 1; }
TAG_OUT="$(aws s3api get-bucket-tagging --bucket "${BUCKET}" --region "${REGION}" 2>&1 || true)"
grep -qF NoSuchTagSet <<<"${TAG_OUT}" || { echo "[verify] FAIL: the bucket tag was not removed: ${TAG_OUT}"; exit 1; }
wait_rdp unset || { echo "[verify] FAIL: RedrivePolicy not removed (${LIVE_RDP}) (#8570)"; exit 1; }
[ "$(aws sqs list-queue-tags --queue-url "${DLQ_URL}" --region "${REGION}" --query 'Tags."cdkd-8568"' --output text)" = None ] || { echo "[verify] FAIL: the queue tag was not removed"; exit 1; }
[ "$(aws lambda list-tags --resource "${FN_ARN}" --region "${REGION}" --query 'Tags."cdkd-8568"' --output text)" = None ] || { echo "[verify] FAIL: the function tag was not removed"; exit 1; }
[ "$(aws kms list-resource-tags --key-id "${KEY_ID}" --region "${REGION}" --query "Tags[?TagKey=='cdkd-8568'].TagKey" --output text)" = "" ] || { echo "[verify] FAIL: the key tag was not removed"; exit 1; }
expect_exit 0 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}"

echo "[verify] step 6c: values the SDK reads return and drift used to leave out (#9286)"
physical() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" | python3 -c "import json,sys; print(json.load(sys.stdin)['resources'][sys.argv[1]]['physicalId'])" "$1"
}
EVENT_QUEUE="$(physical EventQueue)"; PIPE_QUEUE="$(physical PipeQueue)"
POOL="$(physical Pool)"; PARAM="$(physical Param)"; ESM="$(physical Esm)"; PIPE="$(physical Pipe)"
REST="$(physical Rest)"; CONSUMER="$(physical Consumer)"; WORKER_ROLE="$(physical WorkerRole)"
HTTP_API="$(physical HttpApi)"; HTTP_AUTH="$(physical HttpAuthorizer)"
ROOT_ID="$(aws apigateway get-resources --rest-api-id "${REST}" --region "${REGION}" --query "items[?path=='/'].id | [0]" --output text)"
pipe_state() { aws pipes describe-pipe --name "${PIPE}" --region "${REGION}" --query CurrentState --output text; }
esm_state() { aws lambda get-event-source-mapping --uuid "${ESM}" --region "${REGION}" --query State --output text; }
wait_value() { # usage: wait_value <want> <command...>
  local want="$1" attempt got=""
  shift
  for attempt in $(seq 1 30); do
    got="$("$@")" || return 1
    [ "${got}" = "${want}" ] && return 0
    sleep 3
  done
  echo "[verify] FAIL: $* is ${got}, expected ${want}"
  exit 1
}
aws cognito-idp set-user-pool-mfa-config --user-pool-id "${POOL}" --region "${REGION}" \
  --mfa-configuration OPTIONAL --software-token-mfa-configuration Enabled=true </dev/null >/dev/null
aws ssm put-parameter --name "${PARAM}" --type String --value v --tier Advanced --overwrite --region "${REGION}" \
  --policies '[{"Type":"Expiration","Version":"1.0","Attributes":{"Timestamp":"2099-01-01T00:00:00.000Z"}}]' </dev/null >/dev/null
aws lambda update-event-source-mapping --uuid "${ESM}" --region "${REGION}" \
  --cli-input-json '{"FilterCriteria":{"Filters":[{"Pattern":"{\"body\":[\"cdkd-9286\"]}"}]}}' </dev/null >/dev/null
PIPE_ROLE_ARN="$(aws pipes describe-pipe --name "${PIPE}" --region "${REGION}" --query RoleArn --output text)"
aws pipes update-pipe --name "${PIPE}" --cli-input-json "{\"RoleArn\":\"${PIPE_ROLE_ARN}\"}" \
  --desired-state STOPPED --target-parameters InputTemplate=cdkd-9286 --region "${REGION}" </dev/null >/dev/null
aws apigateway update-method --rest-api-id "${REST}" --resource-id "${ROOT_ID}" --http-method GET --region "${REGION}" \
  --patch-operations op=add,path=/authorizationScopes,value=cdkd-9286 </dev/null >/dev/null
aws apigateway update-stage --rest-api-id "${REST}" --stage-name v1 --region "${REGION}" \
  --patch-operations op=replace,path=/~1/GET/throttling/rateLimit,value=1 </dev/null >/dev/null
WORKER_ROLE_ARN="$(aws iam get-role --role-name "${WORKER_ROLE}" --query Role.Arn --output text)"
aws apigatewayv2 update-authorizer --api-id "${HTTP_API}" --authorizer-id "${HTTP_AUTH}" --region "${REGION}" \
  --cli-input-json "{\"AuthorizerCredentialsArn\":\"${WORKER_ROLE_ARN}\",\"EnableSimpleResponses\":true}" \
  --authorizer-result-ttl-in-seconds 60 </dev/null >/dev/null
wait_value Enabled esm_state
wait_value STOPPED pipe_state
expect_exit 1 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}"
for needle in EnabledMfas Policies FilterCriteria TargetParameters AuthorizationScopes MethodSettings \
  AuthorizerCredentialsArn AuthorizerResultTtlInSeconds EnableSimpleResponses; do
  grep -qF "${needle}" "${LOG}" || { echo "[verify] FAIL: drift did not report ${needle} (#9286)"; exit 1; }
done
expect_exit 0 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}" --revert --yes
MFA="$(aws cognito-idp get-user-pool-mfa-config --user-pool-id "${POOL}" --region "${REGION}" --query '[MfaConfiguration,SoftwareTokenMfaConfiguration.Enabled]' --output text | tr '\t' ' ')"
case "${MFA}" in "OFF None" | "OFF False") ;; *) echo "[verify] FAIL: MFA is still on (${MFA}) (#9286)"; exit 1 ;; esac
[ "$(aws ssm describe-parameters --parameter-filters "Key=Name,Values=${PARAM}" --region "${REGION}" --query 'length(Parameters[0].Policies || `[]`)' --output text)" = 0 ] || { echo "[verify] FAIL: the expiration policy is still set (#9286)"; exit 1; }
wait_value Enabled esm_state
[ "$(aws lambda get-event-source-mapping --uuid "${ESM}" --region "${REGION}" --query 'length(FilterCriteria.Filters || `[]`)' --output text)" = 0 ] || { echo "[verify] FAIL: the event filter is still set (#9286)"; exit 1; }
TEMPLATE_LEFT="$(aws pipes describe-pipe --name "${PIPE}" --region "${REGION}" --query TargetParameters.InputTemplate --output text)"
case "${TEMPLATE_LEFT}" in None | "") ;; *) echo "[verify] FAIL: the pipe's input template is still set (${TEMPLATE_LEFT}) (#9286)"; exit 1 ;; esac
SCOPES_LEFT="$(AWS_MAX_ATTEMPTS=10 aws apigateway get-method --rest-api-id "${REST}" --resource-id "${ROOT_ID}" --http-method GET --region "${REGION}" --query 'length(authorizationScopes || `[]`)' --output text)"
[ "${SCOPES_LEFT}" = 0 ] || { echo "[verify] FAIL: the method scope is still set (#9286)"; exit 1; }
SETTINGS_LEFT="$(AWS_MAX_ATTEMPTS=10 aws apigateway get-stage --rest-api-id "${REST}" --stage-name v1 --region "${REGION}" --query 'length(keys(methodSettings || `{}`))' --output text)"
[ "${SETTINGS_LEFT}" = 0 ] || { echo "[verify] FAIL: the stage still holds the method setting (#9287)"; exit 1; }
AUTH_LEFT="$(aws apigatewayv2 get-authorizer --api-id "${HTTP_API}" --authorizer-id "${HTTP_AUTH}" --region "${REGION}" --query '[AuthorizerCredentialsArn,AuthorizerResultTtlInSeconds,EnableSimpleResponses]' --output text | tr '\t' ' ')"
[ "${AUTH_LEFT}" = "None 0 False" ] || { echo "[verify] FAIL: the HTTP API authorizer still holds ${AUTH_LEFT} (#9286)"; exit 1; }
expect_exit 0 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}"

echo "[verify] step 7: set one again; cdkd drift --accept records it; drift is clean"
aws sqs set-queue-attributes --queue-url "${QUEUE_URL}" --region "${REGION}" \
  --attributes '{"RedriveAllowPolicy":"{\"redrivePermission\":\"denyAll\"}"}' </dev/null
wait_rap set || { echo "[verify] FAIL: the re-set RedriveAllowPolicy never read back (${LIVE_RAP})"; exit 1; }
expect_exit 1 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}"
grep -qF "RedriveAllowPolicy" "${LOG}" || { echo "[verify] FAIL: the second RedriveAllowPolicy was not reported"; exit 1; }
expect_exit 0 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}" --accept --yes
expect_exit 0 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}"

echo "[verify] step 7b: a deploy that writes the tagged user keeps the out-of-band tag in its capture (#8283)"
aws iam tag-user --user-name "${IAM_USER}" --tags Key=cdkd-oob,Value=kept </dev/null
CDKD_INTEG_USER_PATH=/cdkd8283/ ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --require-approval never </dev/null
[ "$(aws iam get-user --user-name "${IAM_USER}" --query User.Path --output text)" = /cdkd8283/ ] || { echo "[verify] FAIL: the deploy did not write the user"; exit 1; }
CAPTURED_UT="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" | python3 -c "
import json, sys
tags = (json.load(sys.stdin)['resources']['User'].get('observedProperties') or {}).get('Tags') or []
print(','.join(t.get('Key', '') + '=' + t.get('Value', '') for t in tags))")"
[ "${CAPTURED_UT}" = "cdkd-oob=kept" ] || { echo "[verify] FAIL: the post-write capture did not keep the out-of-band tag (${CAPTURED_UT})"; exit 1; }
CDKD_INTEG_USER_PATH=/cdkd8283/ expect_exit 0 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}"

echo "[verify] step 8: cdkd destroy"
${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force </dev/null
assert_gone "queue ${QUEUE_URL} leaked" aws sqs get-queue-attributes --queue-url "${QUEUE_URL}" --region "${REGION}"
assert_gone "queue ${DLQ_URL} leaked" aws sqs get-queue-attributes --queue-url "${DLQ_URL}" --region "${REGION}"
assert_gone "bucket ${BUCKET} leaked" aws s3api head-bucket --bucket "${BUCKET}" --region "${REGION}"
assert_gone "topic ${TOPIC_ARN} leaked" aws sns get-topic-attributes --topic-arn "${TOPIC_ARN}" --region "${REGION}"
assert_gone "function ${FN} leaked" aws lambda get-function --function-name "${FN}" --region "${REGION}"
assert_gone "role ${ROLE} leaked" aws iam get-role --role-name "${ROLE}"
assert_gone "user ${IAM_USER} leaked" aws iam get-user --user-name "${IAM_USER}"
[ "$(aws ecs describe-clusters --clusters "${CLUSTER}" --region "${REGION}" --query 'clusters[0].status' --output text)" = INACTIVE ] || { echo "FAIL: cluster ${CLUSTER} survived destroy"; exit 1; }
[ "$(aws kms describe-key --key-id "${KEY_ID}" --region "${REGION}" --query KeyMetadata.KeyState --output text)" = PendingDeletion ] || { echo "FAIL: key ${KEY_ID} not scheduled for deletion"; exit 1; }
assert_gone "WebSocket API ${WS_API} leaked" aws apigatewayv2 get-api --api-id "${WS_API}" --region "${REGION}"
assert_gone "delivery destination ${DEST} leaked" aws logs get-delivery-destination --name "${DEST}" --region "${REGION}"
assert_gone "user pool ${POOL} leaked" aws cognito-idp describe-user-pool --user-pool-id "${POOL}" --region "${REGION}"
assert_gone "parameter ${PARAM} leaked" aws ssm get-parameter --name "${PARAM}" --region "${REGION}"
assert_gone "event source mapping ${ESM} leaked" aws lambda get-event-source-mapping --uuid "${ESM}" --region "${REGION}"
assert_gone "pipe ${PIPE} leaked" aws pipes describe-pipe --name "${PIPE}" --region "${REGION}"
for queue in "${EVENT_QUEUE}" "${PIPE_QUEUE}"; do
  assert_gone "queue ${queue} leaked" aws sqs get-queue-attributes --queue-url "${queue}" --region "${REGION}"
done
assert_gone "REST API ${REST} leaked" aws apigateway get-rest-api --rest-api-id "${REST}" --region "${REGION}"
assert_gone "HTTP API ${HTTP_API} leaked" aws apigatewayv2 get-api --api-id "${HTTP_API}" --region "${REGION}"
assert_gone "function ${CONSUMER} leaked" aws lambda get-function --function-name "${CONSUMER}" --region "${REGION}"
assert_gone "role ${WORKER_ROLE} leaked" aws iam get-role --role-name "${WORKER_ROLE}"
# The Cloud Map namespace delete is asynchronous.
for attempt in $(seq 1 24); do
  [ -z "$(aws servicediscovery list-namespaces --region "${REGION}" --query "Namespaces[?Name=='${SC_NAMESPACE}'].Id" --output text)" ] && break
  [ "${attempt}" = 24 ] && { echo "FAIL: Cloud Map namespace ${SC_NAMESPACE} leaked"; exit 1; }
  sleep 5
done
[ -z "$(aws logs describe-log-groups --log-group-name-prefix "${DEST_GROUP}" --region "${REGION}" --query "logGroups[?logGroupName=='${DEST_GROUP}'].logGroupName" --output text)" ] || { echo "FAIL: log group ${DEST_GROUP} leaked"; exit 1; }
[ "$(alarm_stats)" = null ] || { echo "FAIL: alarm survived destroy"; exit 1; }
if aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" --region "${REGION}" >/dev/null 2>"${LOG}"; then
  echo "[verify] FAIL: state.json survived the destroy"
  exit 1
fi
grep -qE 'Not Found|404' "${LOG}" || { echo "[verify] FAIL: state probe undetermined: $(cat "${LOG}")"; exit 1; }

trap - EXIT INT TERM
rm -f "${LOG}"
echo "[verify] PASS"
