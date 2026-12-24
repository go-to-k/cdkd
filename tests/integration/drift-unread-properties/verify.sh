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
STACK="CdkdDriftUnreadPropertiesExample"

REPO_ROOT="$(git rev-parse --show-toplevel)"
TEST_DIR="${REPO_ROOT}/tests/integration/drift-unread-properties"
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

state_json() { aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}"; }
id_of() { state_json | jq -er --arg id "$1" '.resources[$id].physicalId'; }
needles() { # usage: needles <text>...
  local text
  for text in "$@"; do
    grep -qF -- "${text}" "${LOG}" || { echo "[verify] FAIL: the output lacks: ${text}"; exit 1; }
  done
}
GLUE_KINDS=(Job:job Trigger:trigger Crawler:crawler Workflow:workflow Connection:connection)
glue_arn() { # usage: glue_arn <Tagged|Bare> <Kind:path>
  local name
  name="$(id_of "$1${2%%:*}")" || return 1
  echo "arn:aws:glue:${REGION}:${ACCOUNT_ID}:${2##*:}/${name##*|}"
}
glue_tags() { aws glue get-tags --resource-arn "$1" --region "${REGION}" --output json | jq -cS '.Tags // {}'; }
expect_tagged() { # usage: expect_tagged <value>
  local kind arn tags
  for kind in "${GLUE_KINDS[@]}"; do
    arn="$(glue_arn Tagged "${kind}")"
    tags="$(glue_tags "${arn}")"
    [ "$(jq -r .team <<<"${tags}")" = "$1" ] || { echo "[verify] FAIL: ${kind} tags are ${tags}, not team=$1"; exit 1; }
  done
}

echo "[verify] step 2: cdkd deploy, then a clean drift"
${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --require-approval never </dev/null
expect_exit 0 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}"
READER_ARN="$(state_json | jq -er .outputs.ReaderArn)"
READER="$(id_of "$(state_json | jq -er '.resources|keys[]|select(startswith("Reader"))' | head -1)")"
for attempt in $(seq 1 24); do
  aws sts assume-role --role-arn "${READER_ARN}" --role-session-name probe --query AssumedRoleUser.Arn --output text >/dev/null 2>&1 && break
  [ "${attempt}" = 24 ] && { echo "[verify] FAIL: the reader role never became assumable"; exit 1; }
  sleep 5
done
sleep 10 # the inline deny reaches the services after the trust policy does

echo "[verify] step 3: under a role that cannot read tags or table policies, drift is incomplete and --revert changes nothing (#9150)"
expect_exit 2 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}" --role-arn "${READER_ARN}"
needles "Tags not read" "allow glue:GetTags" "allow dynamodb:GetResourcePolicy" "TaggedJob (AWS::Glue::Job)" "GlobalTable (AWS::DynamoDB::GlobalTable)"
expect_exit 0 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}" --role-arn "${READER_ARN}" --revert --yes
needles "Comparison INCOMPLETE"
expect_tagged one

echo "[verify] step 4: a deploy whose own read is denied records no empty tags; a later --revert keeps them (#9150)"
CDKD_INTEG_TEAM=two ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --require-approval never --role-arn "${READER_ARN}" </dev/null
expect_tagged two
state_json | jq -e '.resources.TaggedJob | (.unreadKeysAtCapture == ["Tags"]) and ((.observedProperties | has("Tags")) | not)' >/dev/null ||
  { echo "[verify] FAIL: the denied capture did not leave Tags out"; exit 1; }
expect_exit 0 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}"
expect_exit 0 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}" --revert --yes
expect_tagged two

echo "[verify] step 5: add tags and policies and swap two role-mapping rules outside cdkd (#9151, #9152, #9161)"
API="$(id_of Api)"; FS="$(id_of Fs)"; TABLE="$(id_of Table)"; GLOBAL="$(id_of GlobalTable)"; ENDPOINT="$(id_of Endpoint)"; IDENTITIES="$(id_of Identities)"; VPC="$(id_of Vpc)"; LOGS="$(id_of Logs)"; LOGS_ARN="arn:aws:logs:${REGION}:${ACCOUNT_ID}:log-group:${LOGS}"
table_arn() { aws dynamodb describe-table --table-name "$1" --region "${REGION}" --query Table.TableArn --output text; }
TABLE_ARN="$(table_arn "${TABLE}")"; GLOBAL_ARN="$(table_arn "${GLOBAL}")"
STREAM_ARN="$(aws dynamodb describe-table --table-name "${GLOBAL}" --region "${REGION}" --query Table.LatestStreamArn --output text)"
policy() { # usage: policy <action> <resource>
  jq -cn --arg a "$1" --arg r "$2" --arg p "arn:aws:iam::${ACCOUNT_ID}:root" \
    '{Version:"2012-10-17",Statement:[{Sid:"CdkdOob",Effect:"Allow",Principal:{AWS:$p},Action:$a,Resource:$r}]}'
}
for kind in "${GLUE_KINDS[@]}"; do
  aws glue tag-resource --resource-arn "$(glue_arn Bare "${kind}")" --tags-to-add cdkd-oob=1 --region "${REGION}"
done
aws apigateway update-rest-api --rest-api-id "${API}" --region "${REGION}" --patch-operations \
  "$(jq -cn --arg v "$(policy execute-api:Invoke '*')" '[{op:"replace",path:"/policy",value:$v}]')" >/dev/null
aws efs put-file-system-policy --file-system-id "${FS}" --region "${REGION}" \
  --policy "$(policy elasticfilesystem:ClientMount "arn:aws:elasticfilesystem:${REGION}:${ACCOUNT_ID}:file-system/${FS}")" >/dev/null
aws dynamodb put-resource-policy --resource-arn "${TABLE_ARN}" --region "${REGION}" --policy "$(policy dynamodb:GetItem "${TABLE_ARN}")" >/dev/null
aws dynamodb put-resource-policy --resource-arn "${GLOBAL_ARN}" --region "${REGION}" --policy "$(policy dynamodb:GetItem "${GLOBAL_ARN}")" >/dev/null
aws dynamodb put-resource-policy --resource-arn "${STREAM_ARN}" --region "${REGION}" --policy "$(policy dynamodb:DescribeStream "${STREAM_ARN}")" >/dev/null
aws ec2 modify-vpc-endpoint --vpc-endpoint-id "${ENDPOINT}" --region "${REGION}" --policy-document \
  '{"Version":"2012-10-17","Statement":[{"Sid":"CdkdOob","Effect":"Allow","Principal":"*","Action":"s3:GetObject","Resource":"*"}]}' >/dev/null
# The second statement is the one AWS adds to a log group that receives a service's logs.
aws logs put-resource-policy --resource-arn "${LOGS_ARN}" --region "${REGION}" --policy-document \
  "$(jq -cn --arg p "${ACCOUNT_ID}" --arg r "${LOGS_ARN}:*" '{Version:"2012-10-17",Statement:[{Sid:"AWSLogDeliveryWrite1",Effect:"Allow",Principal:{Service:"delivery.logs.amazonaws.com"},Action:["logs:CreateLogStream","logs:PutLogEvents"],Resource:$r,Condition:{StringEquals:{"aws:SourceAccount":$p}}},{Sid:"CdkdOob",Effect:"Allow",Principal:{AWS:$p},Action:"logs:PutLogEvents",Resource:$r}]}')" >/dev/null
logs_sids() {
  aws logs describe-resource-policies --resource-arn "${LOGS_ARN}" --policy-scope RESOURCE --region "${REGION}" --output json |
    jq -r '[.resourcePolicies[].policyDocument|fromjson|.Statement[].Sid]|sort|join(",")'
}
[ "$(logs_sids)" = AWSLogDeliveryWrite1,CdkdOob ] || { echo "[verify] FAIL: the log group policy was not set"; exit 1; }
rule_order() {
  aws cognito-identity get-identity-pool-roles --identity-pool-id "${IDENTITIES}" --region "${REGION}" |
    jq -r '[.RoleMappings[].RulesConfiguration.Rules[].MatchType]|join(",")'
}
SWAPPED="$(aws cognito-identity get-identity-pool-roles --identity-pool-id "${IDENTITIES}" --region "${REGION}" |
  jq -c 'del(.ResponseMetadata)|.RoleMappings|=map_values(.RulesConfiguration.Rules|=reverse)')"
aws cognito-identity set-identity-pool-roles --region "${REGION}" --cli-input-json "${SWAPPED}"
[ "$(rule_order)" = StartsWith,Equals ] || { echo "[verify] FAIL: the rules were not swapped ($(rule_order))"; exit 1; }
sleep 10 # GetResourcePolicy is eventually consistent

echo "[verify] step 6: drift reports each"
expect_exit 1 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}"
needles "BareJob (AWS::Glue::Job)" "BareTrigger (AWS::Glue::Trigger)" "BareCrawler (AWS::Glue::Crawler)" "BareWorkflow (AWS::Glue::Workflow)" \
  "BareConnection (AWS::Glue::Connection)" "Api (AWS::ApiGateway::RestApi)" "Fs (AWS::EFS::FileSystem)" "Table (AWS::DynamoDB::Table)" \
  "GlobalTable (AWS::DynamoDB::GlobalTable)" "Endpoint (AWS::EC2::VPCEndpoint)" "Logs (AWS::Logs::LogGroup)" "ReplicaStreamSpecification" "RoleAttachment (AWS::Cognito::IdentityPoolRoleAttachment)"

echo "[verify] step 7: drift --revert puts each back"
expect_exit 0 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}" --revert --yes
for kind in "${GLUE_KINDS[@]}"; do
  LEFT="$(glue_tags "$(glue_arn Bare "${kind}")")"
  [ "${LEFT}" = "{}" ] || { echo "[verify] FAIL: Bare ${kind} still holds tags ${LEFT}"; exit 1; }
done
expect_tagged two
[ "$(rule_order)" = Equals,StartsWith ] || { echo "[verify] FAIL: the rule order was not restored ($(rule_order))"; exit 1; }
[ "$(aws apigateway get-rest-api --rest-api-id "${API}" --region "${REGION}" --query policy --output text)" = None ] || { echo "[verify] FAIL: the API policy survived"; exit 1; }
assert_gone "file system policy survived" aws efs describe-file-system-policy --file-system-id "${FS}" --region "${REGION}"
assert_gone "table policy survived" aws dynamodb get-resource-policy --resource-arn "${TABLE_ARN}" --region "${REGION}"
assert_gone "replica policy survived" aws dynamodb get-resource-policy --resource-arn "${GLOBAL_ARN}" --region "${REGION}"
assert_gone "replica stream policy survived" aws dynamodb get-resource-policy --resource-arn "${STREAM_ARN}" --region "${REGION}"
[ "$(logs_sids)" = AWSLogDeliveryWrite1 ] || { echo "[verify] FAIL: the log group policy holds $(logs_sids)"; exit 1; }
ENDPOINT_POLICY="$(aws ec2 describe-vpc-endpoints --vpc-endpoint-ids "${ENDPOINT}" --region "${REGION}" --query 'VpcEndpoints[0].PolicyDocument' --output text)"
if grep -qF CdkdOob <<<"${ENDPOINT_POLICY}"; then echo "[verify] FAIL: the endpoint policy survived"; exit 1; fi
expect_exit 0 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}"

echo "[verify] step 8: an accepted replica policy outlives a deploy of the same replica (#9152)"
aws dynamodb put-resource-policy --resource-arn "${GLOBAL_ARN}" --region "${REGION}" --policy "$(policy dynamodb:GetItem "${GLOBAL_ARN}")" >/dev/null
sleep 10 # GetResourcePolicy is eventually consistent
expect_exit 0 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}" --accept --yes
CDKD_INTEG_TEAM=three ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --require-approval never </dev/null
expect_tagged three
expect_exit 0 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}"
expect_exit 0 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}" --revert --yes
aws dynamodb get-resource-policy --resource-arn "${GLOBAL_ARN}" --region "${REGION}" --query Policy --output text | grep -qF CdkdOob ||
  { echo "[verify] FAIL: the accepted replica policy was removed"; exit 1; }

echo "[verify] step 9: it also outlives the rollback of a failed deploy of that replica (#9152)"
expect_exit 1 env CDKD_INTEG_TEAM=four CDKD_INTEG_FAIL=true ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --require-approval never
needles "Rollback: GlobalTable restored successfully"
expect_tagged three
state_json | jq -e '.resources.GlobalTable.observedProperties.Replicas[0] | (.ResourcePolicy|tostring|contains("CdkdOob")) and (.Tags|tostring|contains("three"))' >/dev/null ||
  { echo "[verify] FAIL: the rollback's baseline lost the accepted replica policy"; exit 1; }
expect_exit 0 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}"
expect_exit 0 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}" --revert --yes
aws dynamodb get-resource-policy --resource-arn "${GLOBAL_ARN}" --region "${REGION}" --query Policy --output text | grep -qF CdkdOob ||
  { echo "[verify] FAIL: the accepted replica policy was removed after a rollback"; exit 1; }

echo "[verify] step 10: cdkd destroy"
POOL="$(id_of "$(state_json | jq -er '.resources|to_entries[]|select(.value.resourceType=="AWS::Cognito::UserPool").key')")"
GLUE_NAMES="$(state_json | jq -r '.resources[]|select(.resourceType|startswith("AWS::Glue::"))|"\(.resourceType|split("::")[2]|ascii_downcase) \(.physicalId|split("|")|last)"')"
[ "$(wc -l <<<"${GLUE_NAMES}" | tr -d ' ')" = 10 ] || { echo "[verify] FAIL: expected 10 Glue resources: ${GLUE_NAMES}"; exit 1; }
CDKD_INTEG_TEAM=three ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force </dev/null
while read -r kind name; do
  flag=--name
  [ "${kind}" = job ] && flag=--job-name
  assert_gone "Glue ${kind} ${name} leaked" aws glue "get-${kind}" "${flag}" "${name}" --region "${REGION}" </dev/null
done <<<"${GLUE_NAMES}"
assert_gone "user pool ${POOL} leaked" aws cognito-idp describe-user-pool --user-pool-id "${POOL}" --region "${REGION}"
assert_gone "table ${TABLE} leaked" aws dynamodb describe-table --table-name "${TABLE}" --region "${REGION}"
assert_gone "table ${GLOBAL} leaked" aws dynamodb describe-table --table-name "${GLOBAL}" --region "${REGION}"
assert_gone "file system ${FS} leaked" aws efs describe-file-systems --file-system-id "${FS}" --region "${REGION}"
assert_gone "REST API ${API} leaked" aws apigateway get-rest-api --rest-api-id "${API}" --region "${REGION}"
[ -z "$(aws logs describe-log-groups --log-group-name-prefix "${LOGS}" --region "${REGION}" --query "logGroups[?logGroupName=='${LOGS}'].logGroupName" --output text)" ] || { echo "[verify] FAIL: log group ${LOGS} leaked"; exit 1; }
assert_gone "VPC ${VPC} leaked" aws ec2 describe-vpcs --vpc-ids "${VPC}" --region "${REGION}"
assert_gone "identity pool ${IDENTITIES} leaked" aws cognito-identity describe-identity-pool --identity-pool-id "${IDENTITIES}" --region "${REGION}"
assert_gone "role ${READER} leaked" aws iam get-role --role-name "${READER}"
if aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" --region "${REGION}" >/dev/null 2>"${LOG}"; then
  echo "[verify] FAIL: state.json survived the destroy"
  exit 1
fi
grep -qE 'Not Found|404' "${LOG}" || { echo "[verify] FAIL: state probe undetermined: $(cat "${LOG}")"; exit 1; }

trap - EXIT INT TERM
rm -f "${LOG}"
echo "[verify] PASS"
