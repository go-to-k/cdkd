#!/usr/bin/env bash
# Setting a Glue job's ExecutionClass to FLEX also makes AWS lower its Timeout to 120.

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
unset CDKD_TEST_UPDATE
# shellcheck source=../revert-identity.sh
. ../revert-identity.sh
# shellcheck source=../cr-log-groups.sh
. ../cr-log-groups.sh

STACK="CdkdDriftRevertPlaceholdersExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
DRIFT_LOG=""
REVERT_DIR=""

LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: destroying any leftover stack + state"
  set +eu
  rm -f "${DRIFT_LOG:-}"
  rm -f "${REVERT_DIR:-/nonexistent}"/revert-ids-* 2>/dev/null
  rmdir "${REVERT_DIR:-/nonexistent}" 2>/dev/null
  if [ -x "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" \
      --region "${REGION}" --force >/dev/null 2>&1
  fi
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/rollback-journal.json" >/dev/null 2>&1
  fi
  sweep_stack_lambda_log_groups "${STACK}" "${REGION}"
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
# Create after the pre-run cleanup, which removes it.
REVERT_DIR="$(mktemp -d)"

run_drift() { # usage: run_drift [extra drift flags...] -> sets DRIFT_RC; output in DRIFT_LOG
  rm -f "${DRIFT_LOG:-}"
  DRIFT_LOG="$(mktemp)"
  set +e
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" "$@" \
    >"${DRIFT_LOG}" 2>&1
  DRIFT_RC=$?
  set -e
  sed 's/^/    | /' "${DRIFT_LOG}"
}
expect_drift_rc() { # usage: expect_drift_rc <want> <phase label>
  if [ "${DRIFT_RC}" != "$1" ]; then
    echo "FAIL: $2: cdkd drift exited ${DRIFT_RC}, want $1" >&2
    exit 1
  fi
}
logical_id_at() { # usage: logical_id_at <constructPath>
  jq -r --arg p "$1" '[.resources | to_entries[] | select(.value.constructPath == $p) | .key] | if length == 1 then .[0] else empty end' \
    <<<"${STATE_JSON}"
}
pid_of() { jq -r --arg id "$1" '.resources[$id].physicalId // empty' <<<"${STATE_JSON}"; }

echo "==> Phase 1: deploy"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
API_ID_LID="$(logical_id_at "${STACK}/Api")"
JOB_LID="$(logical_id_at "${STACK}/Job")"
TRIGGER_LID="$(logical_id_at "${STACK}/Trigger")"
if [ -z "${API_ID_LID}" ] || [ -z "${JOB_LID}" ] || [ -z "${TRIGGER_LID}" ]; then
  echo "FAIL: Phase 1: the state lacks the API, job or trigger record" >&2
  exit 1
fi
API_ID="$(pid_of "${API_ID_LID}")"
JOB="$(pid_of "${JOB_LID}")"
TRIGGER="$(pid_of "${TRIGGER_LID}")"
SCRIPTS="$(pid_of "$(logical_id_at "${STACK}/Scripts/Resource")")"
GLUE_ROLE="$(pid_of "$(logical_id_at "${STACK}/GlueRole/Resource")")"
if [ -z "${SCRIPTS}" ] || [ -z "${GLUE_ROLE}" ]; then
  echo "FAIL: Phase 1: the state lacks the bucket or the role record" >&2
  exit 1
fi
for id in "${API_ID_LID}" "${JOB_LID}" "${TRIGGER_LID}"; do
  if [ "$(jq -r --arg id "${id}" '.resources[$id].provisionedBy // empty' <<<"${STATE_JSON}")" != "sdk" ]; then
    echo "FAIL: premise: ${id} is not SDK provisioned" >&2
    exit 1
  fi
done
premise() { # usage: premise <logical id> <jq path under observedProperties> <want>
  local got
  got="$(jq -c --arg id "$1" ".resources[\$id].observedProperties$2" <<<"${STATE_JSON}")" || return 1
  if [ "${got}" != "$3" ]; then
    echo "FAIL: premise: ${1}${2} is ${got}, want $3" >&2
    exit 1
  fi
}
premise "${API_ID_LID}" '.LogConfig' '{}'
premise "${JOB_LID}" '.ExecutionClass' '""'
premise "${JOB_LID}" '.NotificationProperty' '{"NotifyDelayAfter":0}'
premise "${TRIGGER_LID}" '.EventBatchingCondition' '{}'
API_NAME="$(aws appsync get-graphql-api --region "${REGION}" --api-id "${API_ID}" --query graphqlApi.name --output text)"

echo "==> Phase 2: cdkd drift on the fresh stack reports no drift"
run_drift
expect_drift_rc 0 "Phase 2"

echo "==> Phase 3: change all three out of band"
aws appsync update-graphql-api --region "${REGION}" --api-id "${API_ID}" --name "${API_NAME}-oob" \
  --authentication-type API_KEY >/dev/null
JOB_DEF="$(aws glue get-job --region "${REGION}" --job-name "${JOB}" --output json)"
aws glue update-job --region "${REGION}" --job-name "${JOB}" --job-update "$(jq -c \
  '.Job | {Role, Command, Description: "oob", GlueVersion, WorkerType, NumberOfWorkers}' <<<"${JOB_DEF}")" >/dev/null
aws glue update-trigger --region "${REGION}" --name "${TRIGGER}" --trigger-update "$(jq -cn \
  --arg job "${JOB}" '{Description: "oob", Actions: [{JobName: $job}]}')" >/dev/null

echo "==> Phase 4: cdkd drift reports all three"
run_drift
expect_drift_rc 1 "Phase 4"
for id in "${API_ID_LID} (AWS::AppSync::GraphQLApi)" "${JOB_LID} (AWS::Glue::Job)" "${TRIGGER_LID} (AWS::Glue::Trigger)"; do
  if ! grep -qF "${id}" "${DRIFT_LOG}"; then
    echo "FAIL: Phase 4: no drift block for ${id} — the report wording drifted" >&2
    exit 1
  fi
done

echo "==> Phase 5: cdkd drift --revert -y reverts all three in place"
revert_identity_snapshot "${REVERT_DIR}/revert-ids-1-before" "${STACK}" "${API_ID_LID}" "${JOB_LID}" "${TRIGGER_LID}" || exit 1
run_drift --revert -y
revert_identity_verify "${REVERT_DIR}/revert-ids-1-before" "${REVERT_DIR}/revert-ids-1-after" 3 "${DRIFT_LOG}" || exit 1
expect_drift_rc 0 "Phase 5"
expect_text() { # usage: expect_text <phase label> <what> <got> <want>
  if [ "$3" != "$4" ]; then
    echo "FAIL: $1: $2 is '$3', want '$4'" >&2
    exit 1
  fi
  echo "    ok: $1: $2 '$4'"
}
expect_text "Phase 5" "API name" \
  "$(aws appsync get-graphql-api --region "${REGION}" --api-id "${API_ID}" --query graphqlApi.name --output text)" "${API_NAME}"
expect_text "Phase 5" "job description / workers" \
  "$(aws glue get-job --region "${REGION}" --job-name "${JOB}" --query 'Job.[Description,WorkerType,NumberOfWorkers]' --output text)" \
  "$(printf 'integ job\tG.1X\t2')"
expect_text "Phase 5" "trigger description" \
  "$(aws glue get-trigger --region "${REGION}" --name "${TRIGGER}" --query Trigger.Description --output text)" "integ trigger"

echo "==> Phase 6: cdkd drift is clean again"
run_drift
expect_drift_rc 0 "Phase 6"

echo "==> Phase 7: set the job's ExecutionClass to FLEX, out of band"
JOB_DEF="$(aws glue get-job --region "${REGION}" --job-name "${JOB}" --output json)"
aws glue update-job --region "${REGION}" --job-name "${JOB}" --job-update "$(jq -c \
  '.Job | {Role, Command, Description, GlueVersion, WorkerType, NumberOfWorkers, ExecutionClass: "FLEX"}' <<<"${JOB_DEF}")" >/dev/null

echo "==> Phase 8: cdkd drift reports it, and --revert takes it back off"
run_drift
expect_drift_rc 1 "Phase 8 (drift)"
if ! grep -qF "${JOB_LID} (AWS::Glue::Job)" "${DRIFT_LOG}"; then
  echo "FAIL: Phase 8: no drift block for ${JOB_LID} — the report wording drifted" >&2
  exit 1
fi
for path in "ExecutionClass"; do
  if ! grep -qE "^ +\+ ${path}[.:]" "${DRIFT_LOG}"; then
    echo "FAIL: Phase 8: the drift report has no '+ ${path}' change line" >&2
    exit 1
  fi
done
revert_identity_snapshot "${REVERT_DIR}/revert-ids-2-before" "${STACK}" "${JOB_LID}" || exit 1
run_drift --revert -y
revert_identity_verify "${REVERT_DIR}/revert-ids-2-before" "${REVERT_DIR}/revert-ids-2-after" 1 "${DRIFT_LOG}" || exit 1
expect_drift_rc 0 "Phase 8 (revert)"
JOB_CLASS="$(aws glue get-job --region "${REGION}" --job-name "${JOB}" --query Job.ExecutionClass --output text)"
if [ "${JOB_CLASS}" = "FLEX" ]; then
  echo "FAIL: Phase 8: the job is still FLEX after the revert" >&2
  exit 1
fi
echo "    ok: Phase 8: job execution class '${JOB_CLASS}'"
expect_text "Phase 8" "job timeout" \
  "$(aws glue get-job --region "${REGION}" --job-name "${JOB}" --query Job.Timeout --output text)" "2880"

echo "==> Phase 9: cdkd drift is clean again"
run_drift
expect_drift_rc 0 "Phase 9"

echo "==> Phase 10: a job AWS fills in: its state before any UpdateJob"
PLAIN_LID="$(logical_id_at "${STACK}/PlainJob")"
GATEWAY_LID="$(logical_id_at "${STACK}/Gateway")"
USER_LID="$(logical_id_at "${STACK}/TaggedUser")"
ROLE_LID="$(logical_id_at "${STACK}/GlueRole/Resource")"
BUCKET_LID="$(logical_id_at "${STACK}/Scripts/Resource")"
QUEUE_LID="$(logical_id_at "${STACK}/TaggedQueue/Resource")"
TABLE_LID="$(logical_id_at "${STACK}/TaggedTable/Resource")"
FUNCTION_LID="$(logical_id_at "${STACK}/TaggedFunction/Resource")"
GLOBAL_LID="$(logical_id_at "${STACK}/TaggedGlobalTable/Resource")"
GROUP_LID="$(logical_id_at "${STACK}/TaggedGroup")"
for name in PLAIN GATEWAY USER ROLE BUCKET QUEUE TABLE GLOBAL FUNCTION GROUP; do
  lid="${name}_LID"
  if [ -z "${!lid}" ]; then
    echo "FAIL: Phase 10: the state lacks the record for ${name}" >&2
    exit 1
  fi
done
PLAIN="$(pid_of "${PLAIN_LID}")"
GATEWAY="$(pid_of "${GATEWAY_LID}")"
USER_NAME="$(pid_of "${USER_LID}")"
QUEUE_URL="$(pid_of "${QUEUE_LID}")"
TABLE="$(pid_of "${TABLE_LID}")"
GLOBAL="$(pid_of "${GLOBAL_LID}")"
FUNCTION="$(pid_of "${FUNCTION_LID}")"
GROUP_ARN="$(pid_of "${GROUP_LID}")"
if [ "$(jq -r --arg id "${GROUP_LID}" '.resources[$id].provisionedBy // empty' <<<"${STATE_JSON}")" != "cc-api" ]; then
  echo "FAIL: premise: ${GROUP_LID} is not provisioned through Cloud Control" >&2
  exit 1
fi
ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
PLAIN_ARN="arn:aws:glue:${REGION}:${ACCOUNT_ID}:job/${PLAIN}"
TABLE_ARN="arn:aws:dynamodb:${REGION}:${ACCOUNT_ID}:table/${TABLE}"
GLOBAL_ARN="arn:aws:dynamodb:${REGION}:${ACCOUNT_ID}:table/${GLOBAL}"
FUNCTION_ARN="arn:aws:lambda:${REGION}:${ACCOUNT_ID}:function:${FUNCTION}"
# An update of these sends the changed tags only.
DIFF_LIDS=("${GATEWAY_LID}" "${USER_LID}" "${ROLE_LID}" "${QUEUE_LID}" "${TABLE_LID}" "${GLOBAL_LID}" "${FUNCTION_LID}")
DIFF_READERS=(gateway_tags user_tags role_tags queue_tags table_tags global_tags function_tags)
for id in "${PLAIN_LID}" "${BUCKET_LID}" "${DIFF_LIDS[@]}"; do
  if [ "$(jq -r --arg id "${id}" '.resources[$id].provisionedBy // empty' <<<"${STATE_JSON}")" != "sdk" ]; then
    echo "FAIL: premise: ${id} is not SDK provisioned" >&2
    exit 1
  fi
done
plain_settings() {
  aws glue get-job --region "${REGION}" --job-name "${PLAIN}" \
    --query 'Job.[Description,WorkerType,NumberOfWorkers,MaxCapacity,Command.PythonVersion]' --output text
}
job_tag() { aws glue get-tags --region "${REGION}" --resource-arn "${PLAIN_ARN}" --query "Tags.$1" --output text; }
gateway_tags() {
  aws ec2 describe-tags --region "${REGION}" --filters "Name=resource-id,Values=${GATEWAY}" --output json \
    | jq -r '[.Tags[] | "\(.Key)=\(.Value)"] | sort | join(" ")'
}
user_tags() {
  aws iam list-user-tags --user-name "${USER_NAME}" --output json \
    | jq -r '[.Tags[] | "\(.Key)=\(.Value)"] | sort | join(" ")'
}
TAG_LIST='[.[] | select(.Key | startswith("aws") | not) | "\(.Key)=\(.Value)"] | sort | join(" ")'
TAG_MAP='to_entries | map({Key: .key, Value: .value}) | '"${TAG_LIST}"
role_tags() { aws iam list-role-tags --role-name "${GLUE_ROLE}" --output json | jq -r ".Tags | ${TAG_LIST}"; }
queue_tags() {
  aws sqs list-queue-tags --region "${REGION}" --queue-url "${QUEUE_URL}" --output json | jq -r "(.Tags // {}) | ${TAG_MAP}"
}
table_tags() {
  aws dynamodb list-tags-of-resource --region "${REGION}" --resource-arn "${TABLE_ARN}" --output json \
    | jq -r ".Tags | ${TAG_LIST}"
}
global_tags() {
  aws dynamodb list-tags-of-resource --region "${REGION}" --resource-arn "${GLOBAL_ARN}" --output json \
    | jq -r ".Tags | ${TAG_LIST}"
}
function_tags() {
  aws lambda list-tags --region "${REGION}" --resource "${FUNCTION_ARN}" --output json | jq -r "(.Tags // {}) | ${TAG_MAP}"
}
bucket_tags() {
  aws s3api get-bucket-tagging --bucket "${SCRIPTS}" --output json | jq -r ".TagSet | ${TAG_LIST}"
}
group_tags() {
  aws xray list-tags-for-resource --region "${REGION}" --resource-arn "${GROUP_ARN}" --output json | jq -r ".Tags | ${TAG_LIST}"
}
wait_whole_tags() { # usage: wait_whole_tags <phase label> <want>; an update of these sends every tag
  local reader
  for reader in bucket_tags group_tags; do
    wait_tags "$1" "${reader}" "$2" || exit 1
  done
}
wait_diff_tags() { # usage: wait_diff_tags <phase label> <want>
  local reader
  for reader in "${DIFF_READERS[@]}"; do
    wait_tags "$1" "${reader}" "$2" || exit 1
  done
}
wait_tags() { # usage: wait_tags <phase label> <reader> <want>; EC2 and IAM reads can lag a tag write
  local got="" i
  for i in $(seq 1 12); do
    got="$("$2")" || return 1
    if [ "${got}" = "$3" ]; then
      echo "    ok: $1: $2 '${got}'"
      return 0
    fi
    sleep 5
  done
  echo "FAIL: $1: $2 is '${got}', want '$3'" >&2
  return 1
}
DEPLOY_ARGS=("${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes)
UNFILLED="$(plain_settings)"
expect_text "Phase 10" "plain job before any UpdateJob" "${UNFILLED}" "$(printf 'plain one\tNone\tNone\t10.0\t2')"

expect_clean() { # usage: expect_clean <phase label>; names which of the tagged resources drifted
  local id drifted=""
  run_drift
  [ "${DRIFT_RC}" = "0" ] && return 0
  for id in "${PLAIN_LID}" "${BUCKET_LID}" "${GROUP_LID}" "${DIFF_LIDS[@]}"; do
    if grep -qF "${id} (AWS::" "${DRIFT_LOG}"; then drifted="${drifted} ${id}"; fi
  done
  echo "FAIL: $1: cdkd drift exited ${DRIFT_RC}, want 0; of the tagged resources, drifted:${drifted:- none}" >&2
  exit 1
}
expect_drifted() { # usage: expect_drifted <phase label> <logical id>...
  local label="$1" id
  shift
  run_drift
  expect_drift_rc 1 "${label}"
  for id in "$@"; do
    if ! grep -qF "${id} (AWS::" "${DRIFT_LOG}"; then
      echo "FAIL: ${label}: cdkd drift does not report ${id}" >&2
      exit 1
    fi
  done
}
hand_edit_team() { # usage: hand_edit_team <value>
  aws ec2 create-tags --region "${REGION}" --resources "${GATEWAY}" --tags "Key=team,Value=$1"
  aws iam tag-user --user-name "${USER_NAME}" --tags "Key=team,Value=$1"
  aws iam tag-role --role-name "${GLUE_ROLE}" --tags "Key=team,Value=$1"
  aws sqs tag-queue --region "${REGION}" --queue-url "${QUEUE_URL}" --tags "team=$1"
  aws dynamodb tag-resource --region "${REGION}" --resource-arn "${TABLE_ARN}" --tags "Key=team,Value=$1"
  aws dynamodb tag-resource --region "${REGION}" --resource-arn "${GLOBAL_ARN}" --tags "Key=team,Value=$1"
  aws xray tag-resource --region "${REGION}" --resource-arn "${GROUP_ARN}" --tags "Key=team,Value=$1"
  aws lambda tag-resource --region "${REGION}" --resource "${FUNCTION_ARN}" --tags "team=$1"
  aws s3api put-bucket-tagging --bucket "${SCRIPTS}" --tagging "$(
    aws s3api get-bucket-tagging --bucket "${SCRIPTS}" --output json \
      | jq -c --arg v "$1" '{TagSet: [.TagSet[] | if .Key == "team" then .Value = $v else . end]}'
  )"
}

echo "==> Phase 11: a deploy of another tag leaves a tag changed by hand, accepted or not"
hand_edit_team accepted
wait_diff_tags "Phase 11 (by hand)" "color=red extra=x team=accepted"
wait_whole_tags "Phase 11 (by hand)" "color=red extra=x team=accepted"
expect_drifted "Phase 11 (by hand)" "${DIFF_LIDS[@]}"
run_drift --accept -y
expect_drift_rc 0 "Phase 11 (accept)"
expect_clean "Phase 11 (after the accept)"
CDKD_TEST_UPDATE=color-blue node "${LOCAL_DIST}" deploy "${DEPLOY_ARGS[@]}"
wait_diff_tags "Phase 11 (accepted)" "color=blue extra=x team=accepted"
wait_whole_tags "Phase 11 (accepted)" "color=blue extra=x team=core"
expect_text "Phase 11" "plain job color tag" "$(job_tag color)" "blue"
expect_text "Phase 11" "plain job after a tag-only deploy" "$(plain_settings)" "${UNFILLED}"
expect_clean "Phase 11 (accepted, after the deploy)"
hand_edit_team unaccepted
wait_diff_tags "Phase 11 (by hand again)" "color=blue extra=x team=unaccepted"
CDKD_TEST_UPDATE=color-green node "${LOCAL_DIST}" deploy "${DEPLOY_ARGS[@]}"
wait_diff_tags "Phase 11 (unaccepted)" "color=green extra=x team=unaccepted"
wait_whole_tags "Phase 11 (unaccepted)" "color=green extra=x team=core"
expect_drifted "Phase 11 (unaccepted, after the deploy)" "${DIFF_LIDS[@]}"
for id in "${BUCKET_LID}" "${GROUP_LID}"; do
  if grep -qF "${id} (AWS::" "${DRIFT_LOG}"; then
    echo "FAIL: Phase 11: drift reports ${id}, whose tags the deploy replaced" >&2
    exit 1
  fi
done
run_drift --revert -y
expect_drift_rc 0 "Phase 11 (revert)"
wait_diff_tags "Phase 11 (revert)" "color=green extra=x team=accepted"
expect_clean "Phase 11 (after the revert)"

echo "==> Phase 12: revert a tag changed by hand on the plain job"
aws glue tag-resource --region "${REGION}" --resource-arn "${PLAIN_ARN}" --tags-to-add color=handedit
expect_drifted "Phase 12 (drift)" "${PLAIN_LID}"
run_drift --revert -y
expect_drift_rc 0 "Phase 12 (revert)"
expect_text "Phase 12" "plain job color tag" "$(job_tag color)" "green"
expect_text "Phase 12" "plain job after a tag-only revert" "$(plain_settings)" "${UNFILLED}"
expect_clean "Phase 12 (after the revert)"

echo "==> Phase 13: revert a setting: UpdateJob fills in the workers"
aws glue update-job --region "${REGION}" --job-name "${PLAIN}" --job-update "$(aws glue get-job --region "${REGION}" \
  --job-name "${PLAIN}" --output json | jq -c '.Job | {Role, Command, Description: "oob", GlueVersion, MaxCapacity}')" >/dev/null
run_drift
expect_drift_rc 1 "Phase 13 (drift)"
if grep -qE "WorkerType|NumberOfWorkers|PythonVersion" "${DRIFT_LOG}"; then
  echo "FAIL: Phase 13: drift reports what UpdateJob filled in" >&2
  exit 1
fi
run_drift --revert -y
expect_drift_rc 0 "Phase 13 (revert)"
expect_text "Phase 13" "plain job after the revert" "$(plain_settings)" "$(printf 'plain one\tG.1X\t10\t10.0\t2')"
expect_clean "Phase 13 (after the revert)"

echo "==> Phase 14: deploy a setting, beside only removed tags elsewhere"
CDKD_TEST_UPDATE=color-green,setting,untag node "${LOCAL_DIST}" deploy "${DEPLOY_ARGS[@]}"
wait_diff_tags "Phase 14" "color=green team=accepted"
expect_text "Phase 14" "plain job after a deployed setting" "$(plain_settings)" "$(printf 'plain two\tG.1X\t10\t10.0\t3')"
expect_clean "Phase 14 (after the deploy)"

echo "==> Phase 15: a capacity changed by hand is still reported, also after a tag-only deploy"
aws glue update-job --region "${REGION}" --job-name "${PLAIN}" --job-update "$(aws glue get-job --region "${REGION}" \
  --job-name "${PLAIN}" --output json | jq -c '.Job | {Role, Command, Description, GlueVersion, MaxCapacity: 5}')" >/dev/null
expect_capacity_drift() { # usage: expect_capacity_drift <phase label>
  expect_drifted "$1" "${PLAIN_LID}"
  if ! grep -qF "MaxCapacity" "${DRIFT_LOG}"; then
    echo "FAIL: $1: drift does not report the changed MaxCapacity" >&2
    exit 1
  fi
}
expect_capacity_drift "Phase 15 (drift)"
CDKD_TEST_UPDATE=color-purple,setting,untag node "${LOCAL_DIST}" deploy "${DEPLOY_ARGS[@]}"
expect_text "Phase 15" "plain job color tag" "$(job_tag color)" "purple"
expect_text "Phase 15" "plain job after a tag-only deploy" "$(plain_settings)" "$(printf 'plain two\tG.1X\t5\t5.0\t3')"
expect_capacity_drift "Phase 15 (after the deploy)"
run_drift --revert -y
expect_drift_rc 0 "Phase 15 (revert)"
expect_text "Phase 15" "plain job after the revert" "$(plain_settings)" "$(printf 'plain two\tG.1X\t10\t10.0\t3')"
expect_clean "Phase 15 (after the revert)"

echo "==> Phase 16: a deploy or rollback of another member leaves a member changed by hand"
STAGE_LID="$(logical_id_at "${STACK}/Rest/DeploymentStage.prod/Resource")"
STAGE="$(pid_of "${STAGE_LID}")"
REST_ID="$(jq -r --arg id "${STAGE_LID}" '.resources[$id].properties.RestApiId // empty' <<<"${STATE_JSON}")"
if [ -z "${STAGE}" ] || [ -z "${REST_ID}" ]; then
  echo "FAIL: Phase 16: the state lacks the stage record" >&2
  exit 1
fi
STAGE="${STAGE##*|}"
stage_variables() {
  aws apigateway get-stage --region "${REGION}" --rest-api-id "${REST_ID}" --stage-name "${STAGE}" --output json \
    | jq -r '.variables | to_entries | map("\(.key)=\(.value)") | sort | join(" ")'
}
bucket_metrics() {
  aws s3api list-bucket-metrics-configurations --bucket "${SCRIPTS}" --output json \
    | jq -r '[.MetricsConfigurationList[] | "\(.Id)=\(.Filter.Prefix)"] | sort | join(" ")'
}
hand_edit_members() {
  aws apigateway update-stage --region "${REGION}" --rest-api-id "${REST_ID}" --stage-name "${STAGE}" \
    --patch-operations op=replace,path=/variables/color,value=red op=replace,path=/variables/extra,value=x >/dev/null
  aws s3api put-bucket-metrics-configuration --bucket "${SCRIPTS}" --id kept \
    --metrics-configuration '{"Id":"kept","Filter":{"Prefix":"hand/"}}'
}
expect_members_drifted() { # usage: expect_members_drifted <phase label>; the hand edits, and nothing the deploy sent
  local path
  expect_drifted "$1" "${STAGE_LID}" "${BUCKET_LID}"
  for path in Variables.color Variables.extra hand/; do
    if ! grep -qF "${path}" "${DRIFT_LOG}"; then
      echo "FAIL: $1: drift does not report ${path}" >&2
      exit 1
    fi
  done
  if grep -qF "Variables.size" "${DRIFT_LOG}"; then
    echo "FAIL: $1: drift reports the variable the deploy sent" >&2
    exit 1
  fi
}
hand_edit_members
expect_members_drifted "Phase 16 (by hand)"
CDKD_TEST_UPDATE=color-purple,setting,untag,size-m node "${LOCAL_DIST}" deploy "${DEPLOY_ARGS[@]}"
wait_tags "Phase 16 (deploy)" stage_variables "color=red extra=x size=m" || exit 1
wait_tags "Phase 16 (deploy)" bucket_metrics "kept=hand/ sized=m/" || exit 1
expect_members_drifted "Phase 16 (after the deploy)"
rm -f "${DRIFT_LOG:-}"
DRIFT_LOG="$(mktemp)"
if CDKD_TEST_UPDATE=color-purple,setting,untag,size-l,refused node "${LOCAL_DIST}" deploy "${DEPLOY_ARGS[@]}" >"${DRIFT_LOG}" 2>&1; then
  echo "FAIL: Phase 16: premise: the deploy of the refused parameter succeeded" >&2
  exit 1
fi
sed 's/^/    | /' "${DRIFT_LOG}"
for id in "${STAGE_LID}" "${BUCKET_LID}"; do
  if ! grep -F "${id}" "${DRIFT_LOG}" | grep -qF "updated"; then
    echo "FAIL: Phase 16: premise: the refused deploy did not update ${id} first" >&2
    exit 1
  fi
done
wait_tags "Phase 16 (rollback)" stage_variables "color=red extra=x size=m" || exit 1
wait_tags "Phase 16 (rollback)" bucket_metrics "kept=hand/ sized=m/" || exit 1
expect_members_drifted "Phase 16 (after the rollback)"
run_drift --revert -y
expect_drift_rc 0 "Phase 16 (revert)"
wait_tags "Phase 16 (revert)" stage_variables "color=blue size=m" || exit 1
wait_tags "Phase 16 (revert)" bucket_metrics "kept=a/ sized=m/" || exit 1
expect_clean "Phase 16 (after the revert)"

echo "==> Phase 17: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "API ${API_ID} leaked" aws appsync get-graphql-api --region "${REGION}" --api-id "${API_ID}"
assert_gone "job ${JOB} leaked" aws glue get-job --region "${REGION}" --job-name "${JOB}"
assert_gone "job ${PLAIN} leaked" aws glue get-job --region "${REGION}" --job-name "${PLAIN}"
assert_gone "gateway ${GATEWAY} leaked" aws ec2 describe-internet-gateways --region "${REGION}" --internet-gateway-ids "${GATEWAY}"
assert_gone "user ${USER_NAME} leaked" aws iam get-user --user-name "${USER_NAME}"
assert_gone "queue ${QUEUE_URL} leaked" aws sqs get-queue-attributes --region "${REGION}" --queue-url "${QUEUE_URL}"
assert_gone "table ${TABLE} leaked" aws dynamodb describe-table --region "${REGION}" --table-name "${TABLE}"
assert_gone "table ${GLOBAL} leaked" aws dynamodb describe-table --region "${REGION}" --table-name "${GLOBAL}"
assert_gone "function ${FUNCTION} leaked" aws lambda get-function --region "${REGION}" --function-name "${FUNCTION}"
assert_gone "group ${GROUP_ARN} leaked" aws xray get-group --region "${REGION}" --group-arn "${GROUP_ARN}"
assert_gone "API ${REST_ID} leaked" aws apigateway get-rest-api --region "${REGION}" --rest-api-id "${REST_ID}"
assert_gone "trigger ${TRIGGER} leaked" aws glue get-trigger --region "${REGION}" --name "${TRIGGER}"
assert_gone "bucket ${SCRIPTS} leaked" aws s3api head-bucket --bucket "${SCRIPTS}"
assert_gone "role ${GLUE_ROLE} leaked" aws iam get-role --role-name "${GLUE_ROLE}"
assert_gone "state ${STATE_KEY} leaked" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

trap - EXIT INT TERM
sweep_stack_lambda_log_groups "${STACK}" "${REGION}"
rm -f "${DRIFT_LOG:-}"
rm -f "${REVERT_DIR}"/revert-ids-* 2>/dev/null || true
rmdir "${REVERT_DIR}" 2>/dev/null || true
echo "PASS: drift-revert-readback-placeholders"
