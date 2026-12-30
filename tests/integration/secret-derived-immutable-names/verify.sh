#!/usr/bin/env bash
# Keep BSD/macOS-portable: no `grep -P`, no `date -d`.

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
# shellcheck source=../s3-versions.sh
. ../s3-versions.sh

STACK="CdkdSecretDerivedImmutableNames"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
ORPHAN_STACK="CdkdSecretDerivedOrphan"
ORPHAN_STATE_KEY="cdkd/${ORPHAN_STACK}/${REGION}/state.json"
ORPHAN_JOURNAL_KEY="cdkd/${ORPHAN_STACK}/${REGION}/rollback-journal.json"
ORPHAN_PREFIX="$(s3_stack_prefix "${ORPHAN_STACK}" "${REGION}")"
CHILD_STACK="${STACK}~QueueReaderChild"
CHILD_STATE_KEY="cdkd/${CHILD_STACK}/${REGION}/state.json"
CHILD_PREFIX="$(s3_stack_prefix "${CHILD_STACK}" "${REGION}")"
DEPLOY_LOG="$(mktemp -t secret-derived-immutable-names.XXXXXX)"
ORPHAN_LOG="$(mktemp -t secret-derived-immutable-names-orphan.XXXXXX)"
API_NAME="CdkdSecretDerivedImmutableNamesApi"

# Names must not occur inside the secret id or each other, or the plaintext greps over the logs
# prove nothing.
SUFFIX="$(date +%s)-$$"
STAGE_NAME="sdin-stg-${SUFFIX}"
SERVICE_NAME="sdin-svc-${SUFFIX}"
POLICY_PATH="/sdin-path-${SUFFIX}/"
POLICY_DESC="sdin-pdesc-${SUFFIX}"
# AppSync data source names allow no `-`.
GQL_API_NAME="sdin_gql_${SUFFIX//-/_}"
DS_NAME="sdin_ds_${SUFFIX//-/_}"
GQL_API_NAME_ROTATED="sdin_gqlr_${SUFFIX//-/_}"
GQL_API_NAME_2="sdin_gql2_${SUFFIX//-/_}"
QUEUE_NAME="sdin-q-${SUFFIX}"
FILTER_NAME="sdin-mf-${SUFFIX}"
FILTER_NAME_ROTATED="sdin-mfr-${SUFFIX}"
REPO_NAME="sdin-repo-${SUFFIX}"
STREAM_NAME="sdin-stream-${SUFFIX}"
RB_QUEUE_NAME="sdin-rbq-${SUFFIX}"
AQ_QUEUE_NAME="sdin-aq-${SUFFIX}"
AQ_QUEUE_NAME_2="sdin-aq2-${SUFFIX}"
export SDIN_AQ_TOPIC_NAME="cdkd-integ-sdin-aqt-${SUFFIX}"
AQ_TOPIC_NAME="${SDIN_AQ_TOPIC_NAME}"
LOG_GROUP_NAME="sdin-lg-${SUFFIX}"
GROUP_NAME="sdin-grp-${SUFFIX}"
SCHEDULE_NAME="CdkdSdinSchedule"
PLAIN_SCHEDULE_NAME="CdkdSdinSchedulePlainTarget"
export SDIN_SECRET_NAME="cdkd-integ-sdin-secret-${SUFFIX}"
export SDIN_CHILD_PARAM_NAME="/cdkd-integ/sdin-${SUFFIX}/child-queue-arn"
CHILD_PARAM_NAME="${SDIN_CHILD_PARAM_NAME}"
export SDIN_AQ_PARAM_NAME="/cdkd-integ/sdin-${SUFFIX}/assembled-queue-arn"
AQ_PARAM_NAME="${SDIN_AQ_PARAM_NAME}"
# The rotated name ends `.fifo` because the queue turns FIFO to force its replacement.
PQ_NAME="sdin-pq-${SUFFIX}"
PQ_NAME_2="sdin-pq2-${SUFFIX}.fifo"
NQ_NAME="sdin-nq-${SUFFIX}"
NQ_NAME_2="sdin-nq2-${SUFFIX}.fifo"
PJ_VALUE_1="sdin-pjv-${SUFFIX}"
PJ_VALUE_2="sdin-pjv2-${SUFFIX}"
export SDIN_PH_PARAM_NAME="/cdkd-integ/sdin-${SUFFIX}/promo-reader"
export SDIN_PI_PARAM_NAME="/cdkd-integ/sdin-${SUFFIX}/promo-child-reader"
export SDIN_PJ_PRODUCER_NAME="/cdkd-integ/sdin-${SUFFIX}/promo-value-producer"
export SDIN_PJ_READER_NAME="/cdkd-integ/sdin-${SUFFIX}/promo-value-reader"
PROMO_CHILD_STACK="${STACK}~PromoChild"
PROMO_CHILD_STATE_KEY="cdkd/${PROMO_CHILD_STACK}/${REGION}/state.json"
PROMO_CHILD_PREFIX="$(s3_stack_prefix "${PROMO_CHILD_STACK}" "${REGION}")"
NO_STACK="CdkdSdinNestedOutput"
NO_STATE_KEY="cdkd/${NO_STACK}/${REGION}/state.json"
NO_PREFIX="$(s3_stack_prefix "${NO_STACK}" "${REGION}")"
NO_CHILD_STACK="${NO_STACK}~RoleChild"
NO_CHILD_STATE_KEY="cdkd/${NO_CHILD_STACK}/${REGION}/state.json"
NO_CHILD_PREFIX="$(s3_stack_prefix "${NO_CHILD_STACK}" "${REGION}")"
# The IAM provider folds `.` in a role name to `-`; a user-supplied name gets no stack prefix by
# default.
CROLE_VALUE="sdin.cr.${SUFFIX}"
CROLE_DERIVED="sdin-cr-${SUFFIX}"
export SDIN_NO_PARAM_NAME="/cdkd-integ/sdin-${SUFFIX}/child-role-name"
NO_PARAM_NAME="${SDIN_NO_PARAM_NAME}"
NO_LOG="$(mktemp -t secret-derived-immutable-names-nested-output.XXXXXX)"
NO_DEPLOYED=0
SEEDED_SECRET=0
# Set just before the first deploy: the stack name is fixed, so a refused run must not destroy
# another run's stack.
DEPLOYED=0
ORPHAN_DEPLOYED=0

log_tail() {
  tail -60 "${DEPLOY_LOG}" >&2
}

# Order: stack, then secret, then non-current state versions; a live state.json must survive for a
# later `state destroy`.
cleanup() {
  local rc=$?
  echo "==> Cleanup (errors tolerated)"
  set +eu
  if [ "${DEPLOYED}" = "1" ] && [ -f "${LOCAL_DIST}" ]; then
    CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" destroy "${STACK}" --region "${REGION}" \
      --state-bucket "${STATE_BUCKET:-}" --force >/dev/null 2>&1
    node "${LOCAL_DIST}" state destroy "${STACK}" --region "${REGION}" --state-bucket "${STATE_BUCKET:-}" --yes >/dev/null 2>&1
    aws scheduler delete-schedule-group --region "${REGION}" --name "${GROUP_NAME}" >/dev/null 2>&1
    for role in "${SCHEDULE_ROLE:-}" "${PLAIN_SCHEDULE_ROLE:-}"; do
      [ -n "${role}" ] || continue
      aws iam delete-role-policy --role-name "${role}" --policy-name send >/dev/null 2>&1
      if [ -n "${POLICY_ARN:-}" ]; then
        aws iam detach-role-policy --role-name "${role}" --policy-arn "${POLICY_ARN}" >/dev/null 2>&1
      fi
      aws iam delete-role --role-name "${role}" >/dev/null 2>&1
    done
    if [ -n "${POLICY_ARN:-}" ]; then
      for version in $(aws iam list-policy-versions --policy-arn "${POLICY_ARN}" \
        --query 'Versions[?!IsDefaultVersion].VersionId' --output text 2>/dev/null); do
        aws iam delete-policy-version --policy-arn "${POLICY_ARN}" --version-id "${version}" >/dev/null 2>&1
      done
      aws iam delete-policy --policy-arn "${POLICY_ARN}" >/dev/null 2>&1
    fi
    if [ -n "${PLAIN_TARGET_QUEUE_URL:-}" ]; then
      aws sqs delete-queue --region "${REGION}" --queue-url "${PLAIN_TARGET_QUEUE_URL}" >/dev/null 2>&1
    fi
    LEFT_QUEUE_URL="$(aws sqs get-queue-url --region "${REGION}" --queue-name "${QUEUE_NAME}" \
      --query QueueUrl --output text 2>/dev/null)"
    if [ -n "${LEFT_QUEUE_URL}" ] && [ "${LEFT_QUEUE_URL}" != "None" ]; then
      aws sqs delete-queue --region "${REGION}" --queue-url "${LEFT_QUEUE_URL}" >/dev/null 2>&1
    fi
    aws ssm delete-parameter --region "${REGION}" --name "${CHILD_PARAM_NAME}" >/dev/null 2>&1
    aws ssm delete-parameter --region "${REGION}" --name "${AQ_PARAM_NAME}" >/dev/null 2>&1
    LEFT_AQ_QUEUE_URL="$(aws sqs get-queue-url --region "${REGION}" --queue-name "${AQ_QUEUE_NAME}" \
      --query QueueUrl --output text 2>/dev/null)"
    if [ -n "${LEFT_AQ_QUEUE_URL}" ] && [ "${LEFT_AQ_QUEUE_URL}" != "None" ]; then
      aws sqs delete-queue --region "${REGION}" --queue-url "${LEFT_AQ_QUEUE_URL}" >/dev/null 2>&1
    fi
    LEFT_AQ_TOPIC_ARN="$(aws sns list-topics --region "${REGION}" \
      --query "Topics[?ends_with(TopicArn, ':${AQ_TOPIC_NAME}')].TopicArn | [0]" --output text 2>/dev/null)"
    if [ -n "${LEFT_AQ_TOPIC_ARN}" ] && [ "${LEFT_AQ_TOPIC_ARN}" != "None" ]; then
      aws sns delete-topic --region "${REGION}" --topic-arn "${LEFT_AQ_TOPIC_ARN}" >/dev/null 2>&1
    fi
    LEFT_AQ2_QUEUE_URL="$(aws sqs get-queue-url --region "${REGION}" --queue-name "${AQ_QUEUE_NAME_2}" \
      --query QueueUrl --output text 2>/dev/null)"
    if [ -n "${LEFT_AQ2_QUEUE_URL}" ] && [ "${LEFT_AQ2_QUEUE_URL}" != "None" ]; then
      aws sqs delete-queue --region "${REGION}" --queue-url "${LEFT_AQ2_QUEUE_URL}" >/dev/null 2>&1
    fi
    aws logs delete-log-group --region "${REGION}" --log-group-name "${LOG_GROUP_NAME}" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET:-}/${CHILD_STATE_KEY}" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET:-}/cdkd/${CHILD_STACK}/${REGION}/lock.json" >/dev/null 2>&1
    s3_purge_prefix_versions "${STATE_BUCKET:-}" "${CHILD_PREFIX}" noncurrent || true
    for param in "${SDIN_PH_PARAM_NAME}" "${SDIN_PI_PARAM_NAME}" "${SDIN_PJ_PRODUCER_NAME}" "${SDIN_PJ_READER_NAME}"; do
      aws ssm delete-parameter --region "${REGION}" --name "${param}" >/dev/null 2>&1
    done
    for left_name in "${PQ_NAME}" "${PQ_NAME_2}" "${NQ_NAME}" "${NQ_NAME_2}"; do
      LEFT_PROMO_QUEUE_URL="$(aws sqs get-queue-url --region "${REGION}" --queue-name "${left_name}" \
        --query QueueUrl --output text 2>/dev/null)"
      if [ -n "${LEFT_PROMO_QUEUE_URL}" ] && [ "${LEFT_PROMO_QUEUE_URL}" != "None" ]; then
        aws sqs delete-queue --region "${REGION}" --queue-url "${LEFT_PROMO_QUEUE_URL}" >/dev/null 2>&1
      fi
    done
    aws s3 rm "s3://${STATE_BUCKET:-}/${PROMO_CHILD_STATE_KEY}" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET:-}/cdkd/${PROMO_CHILD_STACK}/${REGION}/lock.json" >/dev/null 2>&1
    s3_purge_prefix_versions "${STATE_BUCKET:-}" "${PROMO_CHILD_PREFIX}" noncurrent || true
  fi
  if [ "${ORPHAN_DEPLOYED}" = "1" ] && [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" destroy "${ORPHAN_STACK}" --region "${REGION}" \
      --state-bucket "${STATE_BUCKET:-}" --force >/dev/null 2>&1
    node "${LOCAL_DIST}" state destroy "${ORPHAN_STACK}" --region "${REGION}" --state-bucket "${STATE_BUCKET:-}" --yes >/dev/null 2>&1
    aws ecr delete-repository --region "${REGION}" --repository-name "${REPO_NAME}" --force >/dev/null 2>&1
    aws kinesis delete-stream --region "${REGION}" --stream-name "${STREAM_NAME}" --enforce-consumer-deletion >/dev/null 2>&1
    LEFT_RB_QUEUE_URL="$(aws sqs get-queue-url --region "${REGION}" --queue-name "${RB_QUEUE_NAME}" \
      --query QueueUrl --output text 2>/dev/null)"
    if [ -n "${LEFT_RB_QUEUE_URL}" ] && [ "${LEFT_RB_QUEUE_URL}" != "None" ]; then
      aws sqs delete-queue --region "${REGION}" --queue-url "${LEFT_RB_QUEUE_URL}" >/dev/null 2>&1
    fi
    aws s3 rm "s3://${STATE_BUCKET:-}/${ORPHAN_JOURNAL_KEY}" >/dev/null 2>&1
    s3_purge_prefix_versions "${STATE_BUCKET:-}" "${ORPHAN_PREFIX}" noncurrent || true
  fi
  if [ "${NO_DEPLOYED}" = "1" ] && [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" destroy "${NO_STACK}" --region "${REGION}" \
      --state-bucket "${STATE_BUCKET:-}" --force >/dev/null 2>&1
    node "${LOCAL_DIST}" state destroy "${NO_STACK}" --region "${REGION}" --state-bucket "${STATE_BUCKET:-}" --yes >/dev/null 2>&1
    aws iam delete-role --role-name "${CROLE_DERIVED}" >/dev/null 2>&1
    aws ssm delete-parameter --region "${REGION}" --name "${NO_PARAM_NAME}" >/dev/null 2>&1
    for key in "${NO_CHILD_STATE_KEY}" "cdkd/${NO_CHILD_STACK}/${REGION}/lock.json"; do
      aws s3 rm "s3://${STATE_BUCKET:-}/${key}" >/dev/null 2>&1
    done
    s3_purge_prefix_versions "${STATE_BUCKET:-}" "${NO_CHILD_PREFIX}" noncurrent || true
    s3_purge_prefix_versions "${STATE_BUCKET:-}" "${NO_PREFIX}" noncurrent || true
  fi
  if [ "${SEEDED_SECRET}" = "1" ]; then
    aws secretsmanager delete-secret --region "${REGION}" --secret-id "${SDIN_SECRET_NAME}" \
      --force-delete-without-recovery >/dev/null 2>&1
  fi
  if [ "${DEPLOYED}" = "1" ]; then
    s3_purge_prefix_versions "${STATE_BUCKET:-}" "${PREFIX}" noncurrent || true
  fi
  rm -f "${DEPLOY_LOG}" "${ORPHAN_LOG}" "${NO_LOG}" "${SECRET_FILE:-}" 2>/dev/null || true
  set -e
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then echo "FAIL: STATE_BUCKET required" >&2; exit 1; fi
if [ ! -f "${LOCAL_DIST}" ]; then echo "FAIL: build dist first (vp run build)" >&2; exit 1; fi

echo "==> Installing fixture deps"
[ -d node_modules ] || pnpm install --ignore-workspace --prefer-offline

echo "==> Pre-flight orphan scan"
if aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" >/dev/null 2>&1; then
  echo "FAIL: state already exists at ${STATE_KEY} - clean up first." >&2
  exit 1
fi
for key in "${ORPHAN_STATE_KEY}" "${ORPHAN_JOURNAL_KEY}" "${NO_STATE_KEY}" "${NO_CHILD_STATE_KEY}"; do
  if aws s3api head-object --bucket "${STATE_BUCKET}" --key "${key}" >/dev/null 2>&1; then
    echo "FAIL: ${key} already exists - clean up first." >&2
    exit 1
  fi
done
LEFTOVER_APIS="$(aws apigatewayv2 get-apis --region "${REGION}" \
  --query "Items[?Name=='${API_NAME}'].ApiId" --output text)"
if [ -n "${LEFTOVER_APIS}" ] && [ "${LEFTOVER_APIS}" != "None" ]; then
  echo "FAIL: an API named ${API_NAME} already exists (${LEFTOVER_APIS}) - clean up first." >&2
  exit 1
fi
# IAM policy names are unique per account whatever the path, so leftovers break step 2;
# `--path-prefix` needs a trailing `/`, so filter client-side.
LEFTOVER_POLICIES="$(aws iam list-policies --scope Local \
  --query "Policies[?starts_with(Path, '/sdin-path-')].Arn" --output text)"
if [ -n "${LEFTOVER_POLICIES}" ] && [ "${LEFTOVER_POLICIES}" != "None" ]; then
  echo "FAIL: a managed policy from an earlier run still exists (${LEFTOVER_POLICIES}) - clean up first." >&2
  exit 1
fi

echo "==> Step 1: seed the secret naming every secret-derived property"
# Write the secret from a file, not argv, so it never shows in the process list.
SECRET_FILE="$(mktemp -t secret-derived-immutable-names-secret.XXXXXX)"
printf '{"stage":"%s","service":"%s","path":"%s","policydesc":"%s","api":"%s","datasource":"%s","queue":"%s","filter":"%s","group":"%s","repo":"%s","rbqueue":"%s","stream":"%s","loggroup":"%s","aqueue":"%s","crole":"%s"}' \
  "${STAGE_NAME}" "${SERVICE_NAME}" "${POLICY_PATH}" "${POLICY_DESC}" "${GQL_API_NAME}" "${DS_NAME}" "${QUEUE_NAME}" "${FILTER_NAME}" "${GROUP_NAME}" "${REPO_NAME}" "${RB_QUEUE_NAME}" "${STREAM_NAME}" "${LOG_GROUP_NAME}" "${AQ_QUEUE_NAME}" "${CROLE_VALUE}" \
  > "${SECRET_FILE}"
aws secretsmanager create-secret --region "${REGION}" --name "${SDIN_SECRET_NAME}" \
  --secret-string "file://${SECRET_FILE}" >/dev/null
SEEDED_SECRET=1
rm -f "${SECRET_FILE}"
echo "    OK: seeded"

state_holds() { # usage: state_holds <literal> -> 0 when the current state.json contains it
  local body
  body="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>&1)" || {
    echo "FAIL: could not read ${STATE_KEY}" >&2
    exit 1
  }
  # Here-string, not `printf | grep -q`: SIGPIPE under pipefail turns a match into "no match".
  grep -qF -- "$1" <<< "${body}"
}
state_property() { # usage: state_property <logical-id> <property> -> the recorded value
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - \
    | jq -r --arg id "$1" --arg p "$2" '.resources[$id].properties[$p] // empty'
}
state_attribute() { # usage: state_attribute <logical-id> <attribute> -> the recorded value
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - \
    | jq -r --arg id "$1" --arg a "$2" '.resources[$id].attributes[$a] // empty'
}
schedule_field() { # usage: schedule_field <field> [schedule-name] (a strict capture: a failed read aborts)
  aws scheduler get-schedule --region "${REGION}" --name "${2:-${SCHEDULE_NAME}}" \
    --group-name "${GROUP_NAME}" --query "$1" --output text
}
state_physical_id() { # usage: state_physical_id <logical-id>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - \
    | jq -r --arg id "$1" '.resources[$id].physicalId // empty'
}
stage_field() { # usage: stage_field <stage-name> <field>
  aws apigatewayv2 get-stage --region "${REGION}" --api-id "${API_ID}" --stage-name "$1" \
    --query "$2" --output text
}
policy_field() { # usage: policy_field <field> (a strict capture: a failed read aborts)
  aws iam get-policy --policy-arn "${POLICY_ARN}" --query "Policy.$1" --output text
}
gql_field() { # usage: gql_field <field>
  aws appsync get-graphql-api --region "${REGION}" --api-id "${GQL_API_ID}" \
    --query "graphqlApi.$1" --output text
}
ds_field() { # usage: ds_field <field>
  aws appsync get-data-source --region "${REGION}" --api-id "${GQL_API_ID}" --name "${DS_NAME}" \
    --query "dataSource.$1" --output text
}
service_field() { # usage: service_field <field> (a strict capture: a failed read aborts)
  aws ecs describe-services --region "${REGION}" --cluster "${CLUSTER_ID}" \
    --services "${SERVICE_ARN}" --query "services[0].$1" --output text
}
filter_field() { # usage: filter_field <field> (a strict capture: a failed read aborts)
  aws logs describe-metric-filters --region "${REGION}" --log-group-name "${FILTER_LOG_GROUP}" \
    --filter-name-prefix "${FILTER_NAME}" --query "metricFilters[?filterName=='${FILTER_NAME}'] | [0].$1" \
    --output text
}
expect_eq() { # usage: expect_eq <what> <want> <got>
  if [ "$3" != "$2" ]; then
    echo "FAIL: $1: want '$2', got '$3'" >&2
    exit 1
  fi
  echo "    OK: $1"
}

expect_read_lines() {
  local log="$1" which="$2" marker
  for marker in "Ref to resource: SecretQueue resolved to " "SecretQueue.Arn resolved to " \
    "Ref to resource: SecretPolicy resolved to "; do
    if ! grep -qF -- "${marker}" "${log}"; then
      echo "FAIL: premise: the ${which} log has no '${marker}' line (the --verbose debug stream is missing, the reader was not resolved, or the wording drifted)" >&2
      log_tail
      exit 1
    fi
  done
}

expect_child_read_line() {
  local log="$1" which="$2"
  if ! grep -qF -- "Resolved Ref to parameter: QueueArn resolved to " "${log}"; then
    echo "FAIL: premise: the ${which} log has no 'Resolved Ref to parameter: QueueArn resolved to ' line (the nested child was not deployed, or the wording drifted)" >&2
    log_tail
    exit 1
  fi
}

no_log_tail() {
  tail -60 "${NO_LOG}" | sed -e "s/${CROLE_DERIVED}/<ROLE_NAME>/g" -e "s/${CROLE_VALUE//./\\.}/<CROLE>/g" >&2
}

expect_no_role_name() {
  local log="$1" which="$2" needle
  for needle in "${CROLE_DERIVED}" "cr-${SUFFIX}" "${CROLE_VALUE}"; do
    if grep -qF -- "${needle}" "${log}"; then
      echo "FAIL: the ${which} log names RoleChild's secret-derived role name in plaintext (go-to-k/cdkd#3869), on log line(s): $(grep -nF -- "${needle}" "${log}" | cut -d: -f1 | head -5 | tr '\n' ' ')" >&2
      exit 1
    fi
  done
  echo "    OK: the ${which} log names no spelling of the secret-derived role name"
}
expect_reader_line() { # usage: expect_reader_line <log> <which>: the parent's read of the output printed
  if ! grep -E 'Resolved Fn::GetAtt.*RoleChild\.Outputs\.[^ ]* resolved to ' "$1" >/dev/null; then
    echo "FAIL: premise: the $2 log has no 'Resolved Fn::GetAtt ... RoleChild.Outputs.<Key> resolved to' line (the reader was not resolved, or the wording drifted)" >&2
    no_log_tail
    exit 1
  fi
  if grep -E 'Resolved Fn::GetAtt.*RoleChild\.Outputs\.[^ ]* resolved to <redacted>' "$1" >/dev/null; then
    echo "FAIL: premise: the $2 log's read of RoleChild's output prints '<redacted>' (its key reads as credential-bearing), so the name check is vacuous" >&2
    exit 1
  fi
}

echo "==> Step 1b: a parent reads a nested output holding a secret-derived role name (go-to-k/cdkd#3869)"
NO_DEPLOYED=1
set +e
node "${LOCAL_DIST}" deploy "${NO_STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --verbose --yes > "${NO_LOG}" 2>&1
NO_RC=$?
set -e
if [ "${NO_RC}" -ne 0 ]; then
  echo "FAIL: the step-1b deploy exited ${NO_RC}" >&2
  no_log_tail
  exit 1
fi
aws iam get-role --role-name "${CROLE_DERIVED}" --query Role.RoleName --output text >/dev/null
expect_eq "ChildRoleReader holds the child's derived role name" "${CROLE_DERIVED}" \
  "$(aws ssm get-parameter --region "${REGION}" --name "${NO_PARAM_NAME}" --query Parameter.Value --output text)"
expect_reader_line "${NO_LOG}" "step-1b deploy"
expect_no_role_name "${NO_LOG}" "step-1b deploy"
if ! grep -qF -- "Deploying nested stack" "${NO_LOG}"; then
  echo "FAIL: sentinel: the step-1b deploy printed no 'Deploying nested stack' line -- its wording drifted, so the reader-edit deploy's NO_CHANGE check is vacuous" >&2
  exit 1
fi
NO_STATE="$(aws s3 cp "s3://${STATE_BUCKET}/${NO_STATE_KEY}" -)"
NO_OUTPUT_KEY="$(jq -r --arg n "${CROLE_DERIVED}" \
  '[.resources.RoleChild.attributes // {} | to_entries[] | select(.value == $n) | .key] | join(",")' <<< "${NO_STATE}")"
if [ -z "${NO_OUTPUT_KEY}" ] || [[ "${NO_OUTPUT_KEY}" == *,* ]]; then
  echo "FAIL: premise: the RoleChild row's attributes hold the role name under '${NO_OUTPUT_KEY}', not one Outputs.<Key>" >&2
  exit 1
fi
expect_eq "the RoleChild row's secretNamedAttributes" "[\"${NO_OUTPUT_KEY}\"]" \
  "$(jq -c '.resources.RoleChild.secretNamedAttributes // "<absent>"' <<< "${NO_STATE}")"

set +e
SDIN_NO_EDIT=true node "${LOCAL_DIST}" deploy "${NO_STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --verbose --yes > "${NO_LOG}" 2>&1
NO_RC=$?
set -e
if [ "${NO_RC}" -ne 0 ]; then
  echo "FAIL: the step-1b reader-edit deploy exited ${NO_RC}" >&2
  no_log_tail
  exit 1
fi
if grep -qF -- "Updating nested stack" "${NO_LOG}" || grep -qF -- "Deploying nested stack" "${NO_LOG}"; then
  echo "FAIL: premise: the step-1b reader-edit deploy provisioned the RoleChild row (it must be NO_CHANGE)" >&2
  exit 1
fi
expect_eq "ChildRoleReader's description after the edit" "cdkd integ: reader edited" \
  "$(aws ssm describe-parameters --region "${REGION}" \
    --parameter-filters "Key=Name,Values=${NO_PARAM_NAME}" --query 'Parameters[0].Description' --output text)"
expect_reader_line "${NO_LOG}" "step-1b reader-edit deploy"
expect_no_role_name "${NO_LOG}" "step-1b reader-edit deploy"

set +e
SDIN_NO_EDIT=true node "${LOCAL_DIST}" destroy "${NO_STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --verbose --force > "${NO_LOG}" 2>&1
NO_RC=$?
set -e
if [ "${NO_RC}" -ne 0 ]; then
  echo "FAIL: the step-1b destroy exited ${NO_RC}" >&2
  no_log_tail
  exit 1
fi
if ! grep -qF -- "Deleting IAM role ChildNamedRole: " "${NO_LOG}"; then
  echo "FAIL: sentinel: the step-1b destroy printed no 'Deleting IAM role ChildNamedRole: ' line -- its wording drifted, so the check below is vacuous" >&2
  exit 1
fi
expect_no_role_name "${NO_LOG}" "step-1b destroy"
assert_gone "RoleChild's role survived the step-1b destroy" aws iam get-role --role-name "${CROLE_DERIVED}"
assert_gone "ChildRoleReader survived the step-1b destroy" \
  aws ssm get-parameter --region "${REGION}" --name "${NO_PARAM_NAME}"
echo "    OK: step 1b"

echo "==> Step 2: deploy"
DEPLOYED=1
set +e
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --verbose --yes > "${DEPLOY_LOG}" 2>&1
DEPLOY_RC=$?
set -e
if [ "${DEPLOY_RC}" -ne 0 ]; then
  echo "FAIL: deploy exited ${DEPLOY_RC}" >&2
  log_tail
  exit 1
fi
echo "    OK: deploy exited 0"
# Read the ids before the log assertions: cleanup() needs them when those fail.
API_ID="$(state_physical_id Api)"
CLUSTER_ID="$(state_physical_id Cluster)"
SERVICE_ARN="$(state_physical_id SecretService)"
TASK_DEF_ARN="$(state_physical_id TaskDef)"
POLICY_ARN="$(state_physical_id SecretPolicy)"
GQL_API_ID="$(state_physical_id SecretApi)"
QUEUE_URL="$(state_physical_id SecretQueue)"
FILTER_LOG_GROUP="$(state_physical_id FilterLogGroup)"
FILTER_ID="$(state_physical_id SecretFilter)"
SCHEDULE_ROLE="$(state_physical_id ScheduleRole)"
PLAIN_SCHEDULE_ROLE="$(state_physical_id PlainScheduleRole)"
PLAIN_TARGET_QUEUE_URL="$(state_physical_id PlainTargetQueue)"
for v in API_ID CLUSTER_ID SERVICE_ARN TASK_DEF_ARN POLICY_ARN GQL_API_ID QUEUE_URL FILTER_LOG_GROUP FILTER_ID SCHEDULE_ROLE PLAIN_SCHEDULE_ROLE PLAIN_TARGET_QUEUE_URL; do
  if [ -z "${!v}" ]; then echo "FAIL: ${v} not found in ${STATE_KEY}" >&2; exit 1; fi
done
CHILD_PARAM_RECORDED="$(aws s3 cp "s3://${STATE_BUCKET}/${CHILD_STATE_KEY}" - \
  | jq -r '.resources.ChildQueueArn.physicalId // empty')"
if [ "${CHILD_PARAM_RECORDED}" != "${CHILD_PARAM_NAME}" ]; then
  echo "FAIL: ${CHILD_STATE_KEY} records ChildQueueArn as '${CHILD_PARAM_RECORDED}', not ${CHILD_PARAM_NAME}" >&2
  exit 1
fi

CREATE_FILTER_LINE="$(grep -F "Created resource SecretFilter, physical ID: " "${DEPLOY_LOG}" || true)"
if [ -z "${CREATE_FILTER_LINE}" ]; then
  echo "FAIL: premise: the deploy log has no 'Created resource SecretFilter' line (the --verbose debug stream is missing, or the wording drifted)" >&2
  log_tail
  exit 1
fi
if ! grep -qF -- "physical ID: ***" <<< "${CREATE_FILTER_LINE}"; then
  echo "FAIL: SecretFilter's 'Created resource' line does not withhold its physical id (go-to-k/cdkd#3869)" >&2
  exit 1
fi
if grep -qF -- "${FILTER_NAME}" "${DEPLOY_LOG}"; then
  echo "FAIL: the deploy log names SecretFilter's FilterName in plaintext: \${FILTER_NAME} (go-to-k/cdkd#3869)" >&2
  exit 1
fi
echo "    OK: the deploy log withholds SecretFilter's physical id"
expect_read_lines "${DEPLOY_LOG}" "deploy"
expect_child_read_line "${DEPLOY_LOG}" "deploy"
CHILD_PARAM_VALUE="$(aws ssm get-parameter --region "${REGION}" --name "${CHILD_PARAM_NAME}" \
  --query Parameter.Value --output text)"
if [ "${CHILD_PARAM_VALUE##*:}" != "${QUEUE_NAME}" ]; then
  echo "FAIL: premise: QueueReaderChild's SSM parameter does not hold SecretQueue's ARN (the parameter did not reach the child)" >&2
  exit 1
fi
for needle_var in QUEUE_NAME POLICY_PATH; do
  if grep -qF -- "${!needle_var}" "${DEPLOY_LOG}"; then
    HIT_LINES="$(grep -nF -- "${!needle_var}" "${DEPLOY_LOG}" | cut -d: -f1 | paste -sd ' ' -)"
    echo "FAIL: the deploy log names a value read from a secret-named resource in plaintext: \${${needle_var}} on log line(s) ${HIT_LINES} (go-to-k/cdkd#3869)" >&2
    exit 1
  fi
done
echo "    OK: the deploy log withholds what its readers read from SecretQueue and SecretPolicy"

echo "==> Step 3 (PREMISE): state records the names as the redacted expression"
for field in stage service path policydesc api datasource queue filter group loggroup; do
  if ! state_holds "{{resolve:secretsmanager:${SDIN_SECRET_NAME}:SecretString:${field}::}}"; then
    echo "FAIL: state does not record the {{resolve:secretsmanager: expression for the ${field}; the name is not secret-derived, so the update below would not exercise the guard" >&2
    exit 1
  fi
done
expect_eq "SecretStage's recorded StageName" \
  "{{resolve:secretsmanager:${SDIN_SECRET_NAME}:SecretString:stage::}}" "$(state_property SecretStage StageName)"
expect_eq "SecretStage lives under the secret's stage name" "${STAGE_NAME}" "$(state_physical_id SecretStage)"
expect_eq "SecretService's recorded ServiceName" \
  "{{resolve:secretsmanager:${SDIN_SECRET_NAME}:SecretString:service::}}" "$(state_property SecretService ServiceName)"
expect_eq "SecretService's ARN ends with the secret's service name" "${SERVICE_NAME}" "${SERVICE_ARN##*/}"
expect_eq "SecretService's EnableECSManagedTags after deploy" "False" "$(service_field enableECSManagedTags)"
expect_eq "SecretStage's Description after deploy" "cdkd integ: initial" "$(stage_field "${STAGE_NAME}" Description)"
expect_eq "SecretPolicy's recorded Path" \
  "{{resolve:secretsmanager:${SDIN_SECRET_NAME}:SecretString:path::}}" "$(state_property SecretPolicy Path)"
expect_eq "SecretPolicy's recorded Description" \
  "{{resolve:secretsmanager:${SDIN_SECRET_NAME}:SecretString:policydesc::}}" "$(state_property SecretPolicy Description)"
expect_eq "SecretPolicy's Path" "${POLICY_PATH}" "$(policy_field Path)"
expect_eq "SecretPolicy's Description" "${POLICY_DESC}" "$(policy_field Description)"
expect_eq "SecretPolicy's default version after deploy" "v1" "$(policy_field DefaultVersionId)"
expect_eq "SecretApi's recorded Name" \
  "{{resolve:secretsmanager:${SDIN_SECRET_NAME}:SecretString:api::}}" "$(state_property SecretApi Name)"
expect_eq "SecretApi's name" "${GQL_API_NAME}" "$(gql_field name)"
expect_eq "SecretApi's XrayEnabled after deploy" "False" "$(gql_field xrayEnabled)"
expect_eq "SecretDataSource's recorded Name" \
  "{{resolve:secretsmanager:${SDIN_SECRET_NAME}:SecretString:datasource::}}" "$(state_property SecretDataSource Name)"
expect_eq "SecretDataSource's physical id carries the secret's name" \
  "${GQL_API_ID}|${DS_NAME}" "$(state_physical_id SecretDataSource)"
expect_eq "SecretDataSource's Description after deploy" "cdkd integ: initial" "$(ds_field description)"
expect_eq "SecretQueueReaderPolicy's recorded Queues (go-to-k/cdkd#4810)" "${QUEUE_URL}" \
  "$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - \
    | jq -r '.resources.SecretQueueReaderPolicy.properties.Queues[0] // empty')"
expect_eq "SecretQueue's URL ends with the secret's queue name" "${QUEUE_NAME}" "${QUEUE_URL##*/}"
expect_eq "SecretNamedGroup lives under the secret's log group name" "${LOG_GROUP_NAME}" \
  "$(state_physical_id SecretNamedGroup)"
expect_eq "MovingFilter's recorded LogGroupName is the group's name, in plaintext" "${LOG_GROUP_NAME}" \
  "$(state_property MovingFilter LogGroupName)"
expect_eq "SecretFilter's recorded FilterName" \
  "{{resolve:secretsmanager:${SDIN_SECRET_NAME}:SecretString:filter::}}" "$(state_property SecretFilter FilterName)"
expect_eq "SecretFilter's FilterPattern after deploy" "WARN" "$(filter_field filterPattern)"
FILTER_CREATED="$(filter_field creationTime)"
SECRET_STAGE_CREATED="$(stage_field "${STAGE_NAME}" CreatedDate)"
PLAIN_STAGE_CREATED="$(stage_field plain CreatedDate)"
SERVICE_CREATED="$(service_field createdAt)"
expect_eq "SecretSchedule's recorded GroupName" \
  "{{resolve:secretsmanager:${SDIN_SECRET_NAME}:SecretString:group::}}" "$(state_property SecretSchedule GroupName)"
expect_eq "SecretSchedule's Description after deploy" "cdkd integ: initial" "$(schedule_field Description)"
SCHEDULE_CREATED="$(schedule_field CreationDate)"
SCHEDULE_RECORDED_CREATED="$(state_attribute SecretSchedule 'cdkd:CreationDate')"
echo "    SecretSchedule creation date: AWS '${SCHEDULE_CREATED}', recorded '${SCHEDULE_RECORDED_CREATED}'"
PLAIN_RECORDED_TARGET="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - \
  | jq -r '.resources.PlainTargetSchedule.properties.Target.Arn // empty')"
PLAIN_RECORDED_ROLE="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - \
  | jq -r '.resources.PlainTargetSchedule.properties.Target.RoleArn // empty')"
case "${PLAIN_RECORDED_TARGET}${PLAIN_RECORDED_ROLE}" in
  *'{{resolve:'*|*'***'*|'') echo "FAIL: premise: PlainTargetSchedule's recorded target or role is redacted or missing, so its identity match would skip them" >&2; exit 1 ;;
esac
expect_eq "PlainTargetSchedule's recorded target is its live target" "${PLAIN_RECORDED_TARGET}" \
  "$(schedule_field Target.Arn "${PLAIN_SCHEDULE_NAME}")"
expect_eq "PlainTargetSchedule's recorded role is its live role" "${PLAIN_RECORDED_ROLE}" \
  "$(schedule_field Target.RoleArn "${PLAIN_SCHEDULE_NAME}")"
SECRET_RECORDED_TARGET="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - \
  | jq -r '.resources.SecretSchedule.properties.Target.Arn // empty')"
SECRET_RECORDED_ROLE="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - \
  | jq -r '.resources.SecretSchedule.properties.Target.RoleArn // empty')"
for v in "${SECRET_RECORDED_TARGET}" "${SECRET_RECORDED_ROLE}"; do
  case "${v}" in
    *'{{resolve:'*|*'***'*|'') echo "FAIL: premise: SecretSchedule's recorded target or role is redacted or missing, so its identity match would skip them" >&2; exit 1 ;;
  esac
done
expect_eq "SecretSchedule's recorded target is its live target" "${SECRET_RECORDED_TARGET}" \
  "$(schedule_field Target.Arn)"
expect_eq "SecretSchedule's recorded role is its live role" "${SECRET_RECORDED_ROLE}" \
  "$(schedule_field Target.RoleArn)"
PLAIN_SCHEDULE_CREATED="$(schedule_field CreationDate "${PLAIN_SCHEDULE_NAME}")"
PLAIN_SCHEDULE_RECORDED_CREATED="$(state_attribute PlainTargetSchedule 'cdkd:CreationDate')"
for v in SECRET_STAGE_CREATED PLAIN_STAGE_CREATED SERVICE_CREATED FILTER_CREATED SCHEDULE_CREATED SCHEDULE_RECORDED_CREATED PLAIN_SCHEDULE_CREATED PLAIN_SCHEDULE_RECORDED_CREATED; do
  if [ -z "${!v}" ] || [ "${!v}" = "None" ]; then echo "FAIL: ${v} unreadable" >&2; exit 1; fi
done

echo "==> Step 3b: rotate the secret's filter field only"
SECRET_FILE="$(mktemp -t secret-derived-immutable-names-secret.XXXXXX)"
printf '{"stage":"%s","service":"%s","path":"%s","policydesc":"%s","api":"%s","datasource":"%s","queue":"%s","filter":"%s","group":"%s","repo":"%s","rbqueue":"%s","stream":"%s","loggroup":"%s","aqueue":"%s"}' \
  "${STAGE_NAME}" "${SERVICE_NAME}" "${POLICY_PATH}" "${POLICY_DESC}" "${GQL_API_NAME}" "${DS_NAME}" "${QUEUE_NAME}" "${FILTER_NAME_ROTATED}" "${GROUP_NAME}" "${REPO_NAME}" "${RB_QUEUE_NAME}" "${STREAM_NAME}" "${LOG_GROUP_NAME}" "${AQ_QUEUE_NAME}" \
  > "${SECRET_FILE}"
aws secretsmanager put-secret-value --region "${REGION}" --secret-id "${SDIN_SECRET_NAME}" \
  --secret-string "file://${SECRET_FILE}" >/dev/null
rm -f "${SECRET_FILE}"
echo "    OK: rotated"

echo "==> Step 4 (LOAD-BEARING): update - only ordinary in-place properties change"
set +e
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --verbose --yes > "${DEPLOY_LOG}" 2>&1
UPDATE_RC=$?
set -e
if [ "${UPDATE_RC}" -ne 0 ]; then
  for refusal in "StageName is immutable" "Cannot update ServiceName" \
    "DataSource.Name is immutable" \
    "A policy called" "createOnlyProperties [/properties/FilterName] cannot be updated" \
    "GroupName addresses the schedule" "GroupName of Schedule" \
    "cannot be changed this way on an existing resource"; do
    if grep -qF "${refusal}" "${DEPLOY_LOG}"; then
      echo "FAIL: the update failed with '${refusal}': the recorded secret reference was compared with the resolved value (go-to-k/cdkd#4275)" >&2
    fi
  done
  if awk 'index($0, "AssembledQueueReader") && index($0, "{{") { found = 1 } END { exit !found }' "${DEPLOY_LOG}"; then
    echo "FAIL: AssembledQueueReader's update failed on a {{ value: it was likely sent AssembledNameQueue's recorded {{resolve: ARN (go-to-k/cdkd#4805)" >&2
  fi
  echo "FAIL: update deploy exited ${UPDATE_RC}" >&2
  log_tail
  exit 1
fi
echo "    OK: update deploy exited 0"
if ! awk 'index($0, "AssembledQueueReader") && index($0, "(AWS::SSM::Parameter)") && index($0, "updated") { found = 1 } END { exit !found }' "${DEPLOY_LOG}"; then
  echo "NOTE: step 4 did not update AssembledQueueReader; go-to-k/cdkd#4805 is exercised by step 5f alone"
fi
if [ ! -s "${DEPLOY_LOG}" ] || ! grep -qF "Updating ECS service" "${DEPLOY_LOG}"; then
  echo "FAIL: the update log is empty or has no 'Updating ECS service' line (the --verbose debug stream is missing, or the wording drifted)" >&2
  log_tail
  exit 1
fi
UPDATE_LOG_BODY="$(cat "${DEPLOY_LOG}")"
QUEUE_UPDATE_LINE="$(grep -F "Updating SQS queue SecretQueue: " <<< "${UPDATE_LOG_BODY}" || true)"
if [ -z "${QUEUE_UPDATE_LINE}" ]; then
  echo "FAIL: premise: the update log has no 'Updating SQS queue SecretQueue: ' line (the queue was not updated, or the wording drifted)" >&2
  log_tail
  exit 1
fi
if ! grep -qF '***' <<< "${QUEUE_UPDATE_LINE}"; then
  echo "FAIL: SecretQueue's 'Updating SQS queue' line carries no '***' mask (go-to-k/cdkd#2177)" >&2
  exit 1
fi
# Report a hit by variable name and line number, never the value: it is secret-derived.
expect_read_lines "${DEPLOY_LOG}" "update"
expect_child_read_line "${DEPLOY_LOG}" "update"
for needle_var in STAGE_NAME SERVICE_NAME POLICY_PATH POLICY_DESC GQL_API_NAME DS_NAME QUEUE_NAME FILTER_NAME_ROTATED GROUP_NAME AQ_QUEUE_NAME; do
  if grep -qF -- "${!needle_var}" <<< "${UPDATE_LOG_BODY}"; then
    HIT_LINES="$(grep -nF -- "${!needle_var}" <<< "${UPDATE_LOG_BODY}" | cut -d: -f1 | paste -sd ' ' -)"
    echo "FAIL: the update log carries a secret-derived value in plaintext: \${${needle_var}} on log line(s) ${HIT_LINES}" >&2
    exit 1
  fi
done
echo "    OK: the update log carries no secret-derived value"
if grep -qF -- "${FILTER_NAME}" <<< "${UPDATE_LOG_BODY}"; then
  echo "FAIL: the update log names SecretFilter's pre-rotation FilterName in plaintext (go-to-k/cdkd#3869):" >&2
  grep -nF -- "${FILTER_NAME}" <<< "${UPDATE_LOG_BODY}" | sed "s/${FILTER_NAME}/<FILTER_NAME>/g" >&2
  exit 1
fi
echo "    OK: the update log does not name SecretFilter's pre-rotation FilterName"

echo "==> Step 5 (LOAD-BEARING): the update landed IN PLACE"
expect_eq "SecretStage's Description after the update" "cdkd integ: updated" "$(stage_field "${STAGE_NAME}" Description)"
expect_eq "SecretStage's creation time (not replaced)" "${SECRET_STAGE_CREATED}" "$(stage_field "${STAGE_NAME}" CreatedDate)"
expect_eq "PlainStage's Description after the update (positive control)" "cdkd integ: updated" "$(stage_field plain Description)"
expect_eq "PlainStage's creation time (positive control)" "${PLAIN_STAGE_CREATED}" "$(stage_field plain CreatedDate)"
expect_eq "SecretService's EnableECSManagedTags after the update" "True" "$(service_field enableECSManagedTags)"
expect_eq "SecretService's creation time (not replaced)" "${SERVICE_CREATED}" "$(service_field createdAt)"
expect_eq "SecretService's physical id" "${SERVICE_ARN}" "$(state_physical_id SecretService)"
expect_eq "SecretPolicy's ARN (not replaced)" "${POLICY_ARN}" "$(state_physical_id SecretPolicy)"
expect_eq "SecretPolicy's default version after the update (the document changed in place)" "v2" "$(policy_field DefaultVersionId)"
expect_eq "SecretPolicy's Description after the update" "${POLICY_DESC}" "$(policy_field Description)"
expect_eq "SecretApi's id (not replaced)" "${GQL_API_ID}" "$(state_physical_id SecretApi)"
expect_eq "SecretApi's XrayEnabled after the update" "True" "$(gql_field xrayEnabled)"
expect_eq "SecretApi's name after the update" "${GQL_API_NAME}" "$(gql_field name)"
expect_eq "SecretDataSource's Description after the update" "cdkd integ: updated" "$(ds_field description)"
expect_eq "SecretQueue's VisibilityTimeout after the update" "60" \
  "$(aws sqs get-queue-attributes --region "${REGION}" --queue-url "${QUEUE_URL}" \
    --attribute-names VisibilityTimeout --query 'Attributes.VisibilityTimeout' --output text)"
expect_eq "SecretQueue's URL (not replaced)" "${QUEUE_URL}" "$(state_physical_id SecretQueue)"
expect_eq "SecretFilter's FilterPattern after the update" "ERROR" "$(filter_field filterPattern)"
expect_eq "no filter took the rotated name" "None" \
  "$(aws logs describe-metric-filters --region "${REGION}" --log-group-name "${FILTER_LOG_GROUP}" \
    --filter-name-prefix "${FILTER_NAME_ROTATED}" --query 'metricFilters[0].filterName' --output text)"
expect_eq "SecretFilter's creation time (not replaced)" "${FILTER_CREATED}" "$(filter_field creationTime)"
expect_eq "SecretFilter's physical id" "${FILTER_ID}" "$(state_physical_id SecretFilter)"
expect_eq "SecretSchedule's Description after the update" "cdkd integ: updated" "$(schedule_field Description)"
expect_eq "SecretSchedule's creation time (not replaced)" "${SCHEDULE_CREATED}" "$(schedule_field CreationDate)"
expect_eq "SecretSchedule's recorded creation date after the update (carried)" \
  "${SCHEDULE_RECORDED_CREATED}" "$(state_attribute SecretSchedule 'cdkd:CreationDate')"
expect_eq "PlainTargetSchedule's Description after the update" "cdkd integ: updated" \
  "$(schedule_field Description "${PLAIN_SCHEDULE_NAME}")"
expect_eq "PlainTargetSchedule's creation time (not replaced)" "${PLAIN_SCHEDULE_CREATED}" \
  "$(schedule_field CreationDate "${PLAIN_SCHEDULE_NAME}")"
expect_eq "PlainTargetSchedule's recorded creation date after the update (carried)" \
  "${PLAIN_SCHEDULE_RECORDED_CREATED}" "$(state_attribute PlainTargetSchedule 'cdkd:CreationDate')"
expect_eq "SecretStage's recorded StageName after the update" \
  "{{resolve:secretsmanager:${SDIN_SECRET_NAME}:SecretString:stage::}}" "$(state_property SecretStage StageName)"

echo "==> Step 5b: cdkd diff --verbose withholds the names its readers read (go-to-k/cdkd#3869)"
set +e
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" diff "${STACK}" --recursive \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --verbose > "${DEPLOY_LOG}" 2>&1
DIFF_RC=$?
set -e
if [ "${DIFF_RC}" -ne 0 ]; then
  echo "FAIL: cdkd diff exited ${DIFF_RC}" >&2
  log_tail
  exit 1
fi
expect_read_lines "${DEPLOY_LOG}" "diff"
for child_line in "Resolved Ref to parameter: QueueArn" "Parameter QueueArn: " "Parameter QueueUrl: "; do
  if ! grep -qF -- "${child_line}" "${DEPLOY_LOG}"; then
    echo "FAIL: the cdkd diff log has no '${child_line}' line, so it cannot show QueueReaderChild's parameter is masked (premise; go-to-k/cdkd#3869)" >&2
    log_tail
    exit 1
  fi
done
for needle_var in QUEUE_NAME POLICY_PATH; do
  if grep -qF -- "${!needle_var}" "${DEPLOY_LOG}"; then
    HIT_LINES="$(grep -nF -- "${!needle_var}" "${DEPLOY_LOG}" | cut -d: -f1 | paste -sd ' ' -)"
    echo "FAIL: the cdkd diff log names a value read from a secret-named resource in plaintext: \${${needle_var}} on log line(s) ${HIT_LINES} (go-to-k/cdkd#3869)" >&2
    exit 1
  fi
done
echo "    OK: the cdkd diff log withholds what its readers read from SecretQueue and SecretPolicy"

echo "==> Step 5c: a replacement whose OLD side is a secret-derived name no read names (go-to-k/cdkd#3869)"
REPLACE_MARKER="Property LogGroupName of AWS::Logs::MetricFilter requires replacement (from "
if [ -z "${FILTER_LOG_GROUP}" ]; then
  echo "FAIL: premise: FILTER_LOG_GROUP is empty, so the replacement line's new side cannot be checked" >&2
  exit 1
fi
expect_move_replacement() { # usage: expect_move_replacement <which>
  local line
  line="$(grep -F -- "${REPLACE_MARKER}" "${DEPLOY_LOG}" || true)"
  if [ -z "${line}" ]; then
    echo "FAIL: premise: the $1 log has no '${REPLACE_MARKER}' line (MovingFilter did not move, the --verbose debug stream is missing, or the wording drifted)" >&2
    log_tail
    exit 1
  fi
  if ! grep -qF -- "${FILTER_LOG_GROUP}" <<< "${line}"; then
    echo "FAIL: premise: the $1 log's replacement line does not show the new side (FilterLogGroup) in the clear" >&2
    exit 1
  fi
  if grep -qF -- "${LOG_GROUP_NAME}" "${DEPLOY_LOG}"; then
    HIT_LINES="$(grep -nF -- "${LOG_GROUP_NAME}" "${DEPLOY_LOG}" | cut -d: -f1 | paste -sd ' ' -)"
    echo "FAIL: the $1 log names SecretNamedGroup, a secret-derived name only the OLD state value holds, in plaintext: \${LOG_GROUP_NAME} on log line(s) ${HIT_LINES} (go-to-k/cdkd#3869)" >&2
    exit 1
  fi
  echo "    OK: the $1 log withholds the replaced filter's old, secret-derived log group name"
}
set +e
SDIN_MOVE_FILTER=true CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --verbose > "${DEPLOY_LOG}" 2>&1
MOVE_DIFF_RC=$?
set -e
if [ "${MOVE_DIFF_RC}" -ne 0 ]; then
  echo "FAIL: the moved cdkd diff exited ${MOVE_DIFF_RC}" >&2
  log_tail
  exit 1
fi
expect_move_replacement "cdkd diff"
set +e
SDIN_MOVE_FILTER=true CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" --dry-run \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --verbose --yes > "${DEPLOY_LOG}" 2>&1
MOVE_DEPLOY_RC=$?
set -e
if [ "${MOVE_DEPLOY_RC}" -ne 0 ]; then
  echo "FAIL: the moved cdkd deploy --dry-run exited ${MOVE_DEPLOY_RC}" >&2
  log_tail
  exit 1
fi
expect_move_replacement "cdkd deploy --dry-run"
expect_eq "MovingFilter's recorded LogGroupName after the dry run" "${LOG_GROUP_NAME}" \
  "$(state_property MovingFilter LogGroupName)"

echo "==> Step 5d: the same move, deployed: the replacement's delete lines withhold the old group (go-to-k/cdkd#3869)"
MOVING_FILTER_OLD_ID="$(state_physical_id MovingFilter)"
case "${MOVING_FILTER_OLD_ID}" in
  "${LOG_GROUP_NAME}|"?*) ;;
  *)
    echo "FAIL: premise: MovingFilter's physical id does not start with \${LOG_GROUP_NAME}| (the old-id lines would not carry the group's name)" >&2
    exit 1
    ;;
esac
set +e
SDIN_MOVE_FILTER=true CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --verbose --yes > "${DEPLOY_LOG}" 2>&1
MOVE_REAL_RC=$?
set -e
if [ "${MOVE_REAL_RC}" -ne 0 ]; then
  echo "FAIL: the moved cdkd deploy exited ${MOVE_REAL_RC}" >&2
  log_tail
  exit 1
fi
if ! grep -qF -- "Deleting old MovingFilter (" "${DEPLOY_LOG}"; then
  echo "FAIL: premise: the moved deploy's log has no 'Deleting old MovingFilter (' line (MovingFilter was not replaced, or the wording drifted)" >&2
  log_tail
  exit 1
fi
if grep -qF -- "${LOG_GROUP_NAME}" "${DEPLOY_LOG}"; then
  HIT_LINES="$(grep -nF -- "${LOG_GROUP_NAME}" "${DEPLOY_LOG}" | cut -d: -f1 | paste -sd ' ' -)"
  echo "FAIL: the moved deploy's log names SecretNamedGroup in plaintext: \${LOG_GROUP_NAME} on log line(s) ${HIT_LINES} (go-to-k/cdkd#3869)" >&2
  exit 1
fi
echo "    OK: the moved deploy's log withholds the replaced filter's old, secret-derived log group name"
expect_eq "SecretQueue's VisibilityTimeout after the move" "45" \
  "$(aws sqs get-queue-attributes --region "${REGION}" --queue-url "${QUEUE_URL}" \
    --attribute-names VisibilityTimeout --query 'Attributes.VisibilityTimeout' --output text)"
expect_eq "MovingFilter's recorded LogGroupName after the move" "${FILTER_LOG_GROUP}" \
  "$(state_property MovingFilter LogGroupName)"
if awk 'index($0, "QueueReaderChild") && index($0, "(AWS::CloudFormation::Stack)") && index($0, "updated") { found = 1 } END { exit !found }' "${DEPLOY_LOG}"; then
  echo "FAIL: step 5d updated QueueReaderChild again: step 5's deploy, which updated SecretQueue, left its reader unsettled (go-to-k/cdkd#4802)" >&2
  log_tail
  exit 1
fi
for reader_check in \
  "QueueReaderChild's recorded QueueArn parameter|${STATE_KEY}|.resources.QueueReaderChild.properties.Parameters.QueueArn" \
  "ChildQueueArn's recorded Value|${CHILD_STATE_KEY}|.resources.ChildQueueArn.properties.Value"; do
  IFS='|' read -r reader_what reader_key reader_path <<< "${reader_check}"
  reader_value="$(aws s3 cp "s3://${STATE_BUCKET}/${reader_key}" - | jq -r "${reader_path} // empty")"
  case "${reader_value}" in
    arn:*"{{resolve:secretsmanager:"*) ;;
    *)
      echo "FAIL: ${reader_what} after step 5d does not hold the {{resolve:secretsmanager: reference form (go-to-k/cdkd#4802)" >&2
      exit 1
      ;;
  esac
done
echo "    OK: the readers of the queue updated in this deploy store its ARN in reference form (go-to-k/cdkd#4802)"

echo "==> Step 5e: an automatic rollback restores SecretQueueReaderPolicy with its queue URL in plaintext (go-to-k/cdkd#4801)"
set +e
SDIN_ROLLBACK=true SDIN_MOVE_FILTER=true CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --verbose --yes > "${DEPLOY_LOG}" 2>&1
ROLLBACK_RC=$?
set -e
if [ "${ROLLBACK_RC}" -eq 0 ]; then
  echo "FAIL: premise: the SDIN_ROLLBACK deploy exited 0 (RollbackBreaker was not refused, so nothing rolled back)" >&2
  log_tail
  exit 1
fi
for marker in "Failed to create SSM parameter RollbackBreaker" \
  "Rollback: SecretQueueReaderPolicy restored successfully" \
  "RollbackBreaker (AWS::SSM::Parameter): the failed CREATE recorded no physical id"; do
  if ! grep -qF -- "${marker}" "${DEPLOY_LOG}"; then
    echo "FAIL: premise: the SDIN_ROLLBACK deploy's log has no '${marker}' line (the rollback did not restore the policy, or the wording drifted)" >&2
    log_tail
    exit 1
  fi
done
LIVE_READER_POLICY="$(aws sqs get-queue-attributes --region "${REGION}" --queue-url "${QUEUE_URL}" \
  --attribute-names Policy --query 'Attributes.Policy' --output text)"
case "${LIVE_READER_POLICY}" in
  *SdinReaderUpdated*) ;;
  *)
    echo "FAIL: premise: the live queue policy does not carry the pre-deploy Sid 'SdinReaderUpdated' after the rollback" >&2
    exit 1
    ;;
esac
expect_eq "SecretQueueReaderPolicy's restored Queues (go-to-k/cdkd#4801)" "${QUEUE_URL}" \
  "$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - \
    | jq -r '.resources.SecretQueueReaderPolicy.properties.Queues[0] // empty')"
expect_eq "SecretQueueReaderPolicy's restored cdkd:WrittenQueues (go-to-k/cdkd#4801)" "${QUEUE_URL}" \
  "$(state_attribute SecretQueueReaderPolicy 'cdkd:WrittenQueues')"
expect_eq "SecretQueue's VisibilityTimeout after the rollback" "45" \
  "$(aws sqs get-queue-attributes --region "${REGION}" --queue-url "${QUEUE_URL}" \
    --attribute-names VisibilityTimeout --query 'Attributes.VisibilityTimeout' --output text)"

echo "==> Step 5f: step 5d's template again: SecretQueue's readers resolve its recorded ARN (go-to-k/cdkd#4800)"
QUEUE_ARN_RECORDED="$(state_attribute SecretQueue Arn)"
case "${QUEUE_ARN_RECORDED}" in
  arn:*"{{resolve:secretsmanager:"*) ;;
  *)
    echo "FAIL: premise: SecretQueue's recorded Arn does not carry a {{resolve:secretsmanager: spelling (go-to-k/cdkd#4800 needs it)" >&2
    exit 1
    ;;
esac
QUEUE_ARN_LIVE="$(aws sqs get-queue-attributes --region "${REGION}" --queue-url "${QUEUE_URL}" \
  --attribute-names QueueArn --query 'Attributes.QueueArn' --output text)"
if [ "${QUEUE_ARN_LIVE##*:}" != "${QUEUE_NAME}" ]; then
  echo "FAIL: premise: SecretQueue's live ARN '${QUEUE_ARN_LIVE}' does not end in its name" >&2
  exit 1
fi
CHILD_VALUE_AFTER_5D="$(aws s3 cp "s3://${STATE_BUCKET}/${CHILD_STATE_KEY}" - \
  | jq -r '.resources.ChildQueueArn.properties.Value // empty')"
case "${CHILD_VALUE_AFTER_5D}" in
  arn:*"{{resolve:secretsmanager:"*) ;;
  *)
    echo "FAIL: premise: ChildQueueArn's recorded Value after step 5e is not the reference form (go-to-k/cdkd#4802)" >&2
    exit 1
    ;;
esac
expect_eq "premise: SecretQueue's recorded VisibilityTimeout after step 5e's rollback (5f needs the queue NO_CHANGE)" \
  "45" "$(state_property SecretQueue VisibilityTimeout)"
set +e
SDIN_READER_EDIT=true SDIN_MOVE_FILTER=true CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --verbose --yes > "${DEPLOY_LOG}" 2>&1
NOOP_RC=$?
set -e
if [ "${NOOP_RC}" -ne 0 ]; then
  echo "FAIL: the redeploy over a NO_CHANGE SecretQueue exited ${NOOP_RC}: a reader was likely sent its recorded {{resolve: ARN (go-to-k/cdkd#4800)" >&2
  log_tail
  exit 1
fi
if ! awk 'index($0, "QueueReaderChild") && index($0, "(AWS::CloudFormation::Stack)") && index($0, "updated") { found = 1 } END { exit !found }' "${DEPLOY_LOG}"; then
  echo "FAIL: premise: the redeploy's log has no 'QueueReaderChild (AWS::CloudFormation::Stack) updated' line (the reader was not re-sent, or the wording drifted)" >&2
  log_tail
  exit 1
fi
# SecretQueue must be NO_CHANGE: an UPDATE serves a fresh ARN and the checks below pass even with
# the fix reverted.
if awk 'index($0, "SecretQueue") && index($0, "(AWS::SQS::Queue)") && index($0, "updated") { found = 1 } END { exit !found }' "${DEPLOY_LOG}"; then
  echo "FAIL: premise: the redeploy UPDATED SecretQueue, so its readers were served the provider's fresh ARN rather than the record's (go-to-k/cdkd#4800 is not exercised)" >&2
  log_tail
  exit 1
fi
expect_eq "QueueReaderChild's SSM parameter after the redeploy" "${QUEUE_ARN_LIVE}" \
  "$(aws ssm get-parameter --region "${REGION}" --name "${CHILD_PARAM_NAME}" \
    --query 'Parameter.Value' --output text)"
if ! awk 'index($0, "AssembledQueueReader") && index($0, "(AWS::SSM::Parameter)") && index($0, "updated") { found = 1 } END { exit !found }' "${DEPLOY_LOG}"; then
  echo "FAIL: premise: the redeploy's log has no 'AssembledQueueReader (AWS::SSM::Parameter) updated' line" >&2
  log_tail
  exit 1
fi
if awk 'index($0, "AssembledNameQueue") && index($0, "(AWS::SQS::Queue)") && index($0, "updated") { found = 1 } END { exit !found }' "${DEPLOY_LOG}"; then
  echo "FAIL: premise: the redeploy UPDATED AssembledNameQueue, so its reader was served the provider's ARN (go-to-k/cdkd#4805 is not exercised)" >&2
  log_tail
  exit 1
fi
AQ_QUEUE_URL="$(aws sqs get-queue-url --region "${REGION}" --queue-name "${AQ_QUEUE_NAME}" \
  --query QueueUrl --output text)"
AQ_ARN_LIVE="$(aws sqs get-queue-attributes --region "${REGION}" --queue-url "${AQ_QUEUE_URL}" \
  --attribute-names QueueArn --query 'Attributes.QueueArn' --output text)"
if [ "${AQ_ARN_LIVE##*:}" != "${AQ_QUEUE_NAME}" ]; then
  echo "FAIL: premise: AssembledNameQueue's live ARN does not end with the secret's aqueue value" >&2
  exit 1
fi
case "$(state_attribute AssembledNameQueue Arn)" in
  arn:*'{{resolve:secretsmanager:'*) ;;
  *) echo "FAIL: premise: AssembledNameQueue's recorded Arn is not in {{resolve: reference form" >&2; exit 1 ;;
esac
expect_eq "AssembledQueueReader's SSM parameter after the redeploy (go-to-k/cdkd#4805)" "${AQ_ARN_LIVE}" \
  "$(aws ssm get-parameter --region "${REGION}" --name "${AQ_PARAM_NAME}" \
    --query 'Parameter.Value' --output text)"
if grep -qF -- "${AQ_QUEUE_NAME}" "${DEPLOY_LOG}"; then
  echo "FAIL: the redeploy's log names AssembledNameQueue in plaintext (go-to-k/cdkd#3869)" >&2
  exit 1
fi
case "$(state_property AssembledQueueReader Value)" in
  arn:*'{{resolve:secretsmanager:'*) ;;
  *) echo "FAIL: AssembledQueueReader's recorded Value is not in {{resolve: reference form (go-to-k/cdkd#4805)" >&2; exit 1 ;;
esac
CHILD_POLICY_RESOURCE="$(aws s3 cp "s3://${STATE_BUCKET}/${CHILD_STATE_KEY}" - \
  | jq -r '.resources.ChildQueuePolicy.properties.PolicyDocument.Statement[0].Resource // empty')"
case "${CHILD_POLICY_RESOURCE}" in
  arn:*'{{resolve:secretsmanager:'*) ;;
  *) echo "FAIL: premise: ChildQueuePolicy's recorded Resource is '${CHILD_POLICY_RESOURCE}', not the ARN's reference form (its bag did not carry the queue name)" >&2; exit 1 ;;
esac
expect_eq "ChildQueuePolicy's recorded Queues URL after the redeploy (go-to-k/cdkd#4819)" "${QUEUE_URL}" \
  "$(aws s3 cp "s3://${STATE_BUCKET}/${CHILD_STATE_KEY}" - \
    | jq -r '.resources.ChildQueuePolicy.properties.Queues[0] // empty')"
expect_eq "SecretQueueReaderPolicy's live Resource after the redeploy" "${QUEUE_ARN_LIVE}" \
  "$(aws sqs get-queue-attributes --region "${REGION}" --queue-url "${QUEUE_URL}" \
    --attribute-names Policy --query 'Attributes.Policy' --output text \
    | jq -r '.Statement[0].Resource')"
expect_eq "SecretQueue's VisibilityTimeout after the redeploy" "45" \
  "$(aws sqs get-queue-attributes --region "${REGION}" --queue-url "${QUEUE_URL}" \
    --attribute-names VisibilityTimeout --query 'Attributes.VisibilityTimeout' --output text)"
if grep -qF -- "${QUEUE_NAME}" "${DEPLOY_LOG}"; then
  HIT_LINES="$(grep -nF -- "${QUEUE_NAME}" "${DEPLOY_LOG}" | cut -d: -f1 | paste -sd ' ' -)"
  echo "FAIL: the redeploy's log names SecretQueue in plaintext on log line(s) ${HIT_LINES} (go-to-k/cdkd#3869)" >&2
  exit 1
fi
echo "    OK: the readers of a NO_CHANGE secret-named queue got its real ARN"
set +e
SDIN_READER_EDIT=true SDIN_MOVE_FILTER=true CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --verbose --yes > "${DEPLOY_LOG}" 2>&1
NOOP2_RC=$?
set -e
if [ "${NOOP2_RC}" -ne 0 ]; then
  echo "FAIL: the second redeploy exited ${NOOP2_RC}" >&2
  log_tail
  exit 1
fi
if grep -qF -- "${QUEUE_NAME}" "${DEPLOY_LOG}"; then
  echo "FAIL: the second redeploy's log names SecretQueue in plaintext (go-to-k/cdkd#3869)" >&2
  exit 1
fi
if grep -qF -- "${AQ_QUEUE_NAME}" "${DEPLOY_LOG}"; then
  echo "FAIL: the second redeploy's log names AssembledNameQueue in plaintext (go-to-k/cdkd#3869)" >&2
  exit 1
fi
# Only a NOTE: the nested QueueReaderChild row may redeploy on its own.
if grep -qF "No changes detected" "${DEPLOY_LOG}"; then
  echo "    OK: a second redeploy changed nothing"
else
  echo "    NOTE: the second redeploy was not a no-op (go-to-k/cdkd#4800 expects the readers to be settled)"
fi

echo "==> Step 5g: AssembledNameQueue replaced under a rotated secret; its reader spells the secret (go-to-k/cdkd#4838)"
SECRET_FILE="$(mktemp -t secret-derived-immutable-names-secret.XXXXXX)"
printf '{"stage":"%s","service":"%s","path":"%s","policydesc":"%s","api":"%s","datasource":"%s","queue":"%s","filter":"%s","group":"%s","repo":"%s","rbqueue":"%s","stream":"%s","loggroup":"%s","aqueue":"%s"}' \
  "${STAGE_NAME}" "${SERVICE_NAME}" "${POLICY_PATH}" "${POLICY_DESC}" "${GQL_API_NAME}" "${DS_NAME}" "${QUEUE_NAME}" "${FILTER_NAME_ROTATED}" "${GROUP_NAME}" "${REPO_NAME}" "${RB_QUEUE_NAME}" "${STREAM_NAME}" "${LOG_GROUP_NAME}" "${AQ_QUEUE_NAME_2}" \
  > "${SECRET_FILE}"
aws secretsmanager put-secret-value --region "${REGION}" --secret-id "${SDIN_SECRET_NAME}" \
  --secret-string "file://${SECRET_FILE}" >/dev/null
rm -f "${SECRET_FILE}"
set +e
SDIN_AQ_RESPELL=true SDIN_READER_EDIT=true SDIN_MOVE_FILTER=true CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --verbose --yes > "${DEPLOY_LOG}" 2>&1
ROTATE_RC=$?
set -e
if [ "${ROTATE_RC}" -ne 0 ]; then
  echo "FAIL: the rotated-secret redeploy exited ${ROTATE_RC}" >&2
  log_tail
  exit 1
fi
if ! awk 'index($0, "AssembledNameQueue") && index($0, "(AWS::SQS::Queue)") && index($0, "replaced") { found = 1 } END { exit !found }' "${DEPLOY_LOG}"; then
  echo "FAIL: premise: the redeploy's log has no 'AssembledNameQueue (AWS::SQS::Queue) replaced' line" >&2
  log_tail
  exit 1
fi
AQ2_QUEUE_URL="$(aws sqs get-queue-url --region "${REGION}" --queue-name "${AQ_QUEUE_NAME_2}" \
  --query QueueUrl --output text)"
AQ2_ARN_LIVE="$(aws sqs get-queue-attributes --region "${REGION}" --queue-url "${AQ2_QUEUE_URL}" \
  --attribute-names QueueArn --query 'Attributes.QueueArn' --output text)"
if [ "${AQ2_ARN_LIVE##*:}" != "${AQ_QUEUE_NAME_2}" ]; then
  echo "FAIL: premise: the replacement queue's live ARN does not end with the rotated aqueue value" >&2
  exit 1
fi
assert_gone "the replaced AssembledNameQueue still exists" \
  aws sqs get-queue-url --region "${REGION}" --queue-name "${AQ_QUEUE_NAME}"
expect_eq "AssembledQueueReader's SSM parameter after the replacement (go-to-k/cdkd#4838)" "${AQ2_ARN_LIVE}" \
  "$(aws ssm get-parameter --region "${REGION}" --name "${AQ_PARAM_NAME}" \
    --query 'Parameter.Value' --output text)"
if ! awk 'index($0, "AqSubscription") && index($0, "(AWS::SNS::Subscription)") && index($0, "replaced") { found = 1 } END { exit !found }' "${DEPLOY_LOG}"; then
  echo "FAIL: the redeploy's log has no 'AqSubscription (AWS::SNS::Subscription) replaced' line: the subscription was skipped, or updated in place (go-to-k/cdkd#4838)" >&2
  log_tail
  exit 1
fi
AQ_TOPIC_ARN="$(state_physical_id AqTopic)"
if [ -z "${AQ_TOPIC_ARN}" ]; then
  echo "FAIL: premise: the state records no AqTopic" >&2
  exit 1
fi
expect_eq "AqTopic's subscription endpoints after the replacement (go-to-k/cdkd#4838)" "${AQ2_ARN_LIVE}" \
  "$(aws sns list-subscriptions-by-topic --region "${REGION}" --topic-arn "${AQ_TOPIC_ARN}" \
    --query 'Subscriptions[].Endpoint' --output text)"
for needle_var in AQ_QUEUE_NAME AQ_QUEUE_NAME_2; do
  if grep -qF -- "${!needle_var}" "${DEPLOY_LOG}"; then
    echo "FAIL: the rotated-secret redeploy's log carries \${${needle_var}} in plaintext (go-to-k/cdkd#3869)" >&2
    exit 1
  fi
done
echo "    OK: the reader of a queue replaced under a rotated secret got the new queue's ARN"

# Arm flags stay set once added: dropping one from a later deploy DELETES that arm's resources.
PROMO_ENV=(SDIN_AQ_RESPELL=true SDIN_READER_EDIT=true SDIN_MOVE_FILTER=true CDKD_TEST_UPDATE=true)
PQ_CUR="${PQ_NAME}"
NQ_CUR="${NQ_NAME}"
PJ_CUR="${PJ_VALUE_1}"
GQL_CUR="${GQL_API_NAME}"
promo_put_secret() { # writes step 5g's values plus PQ_CUR / NQ_CUR / PJ_CUR / GQL_CUR and api2: a new secret version
  SECRET_FILE="$(mktemp -t secret-derived-immutable-names-secret.XXXXXX)"
  printf '{"stage":"%s","service":"%s","path":"%s","policydesc":"%s","api":"%s","api2":"%s","datasource":"%s","queue":"%s","filter":"%s","group":"%s","repo":"%s","rbqueue":"%s","stream":"%s","loggroup":"%s","aqueue":"%s","pqueue":"%s","nqueue":"%s","pjvalue":"%s"}' \
    "${STAGE_NAME}" "${SERVICE_NAME}" "${POLICY_PATH}" "${POLICY_DESC}" "${GQL_CUR}" "${GQL_API_NAME_2}" "${DS_NAME}" "${QUEUE_NAME}" "${FILTER_NAME_ROTATED}" "${GROUP_NAME}" "${REPO_NAME}" "${RB_QUEUE_NAME}" "${STREAM_NAME}" "${LOG_GROUP_NAME}" "${AQ_QUEUE_NAME_2}" "${PQ_CUR}" "${NQ_CUR}" "${PJ_CUR}" \
    > "${SECRET_FILE}"
  aws secretsmanager put-secret-value --region "${REGION}" --secret-id "${SDIN_SECRET_NAME}" \
    --secret-string "file://${SECRET_FILE}" >/dev/null
  rm -f "${SECRET_FILE}"
}
promo_deploy() { # usage: promo_deploy [--no-rollback] [VAR=value ...] -> DEPLOY_LOG, PROMO_RC
  local no_rollback=""
  if [ "${1:-}" = "--no-rollback" ]; then
    no_rollback="--no-rollback"
    shift
  fi
  set +e
  env "${PROMO_ENV[@]}" "$@" node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --verbose --yes ${no_rollback} > "${DEPLOY_LOG}" 2>&1
  PROMO_RC=$?
  set -e
}
promo_expect_deployed() { # usage: promo_expect_deployed <which>: PROMO_RC must be 0
  if [ "${PROMO_RC}" -ne 0 ]; then
    echo "FAIL: the $1 deploy exited ${PROMO_RC}" >&2
    log_tail
    exit 1
  fi
}
promo_token() { # usage: promo_token <json field> -> the {{resolve: spelling the stack's fromSecret writes
  printf '{{resolve:secretsmanager:%s:SecretString:%s::}}' "${SDIN_SECRET_NAME}" "$1"
}
promo_versions() { # usage: promo_versions <state key> <logical id> <token> <versions|readVersions> -> a JSON array, [] when absent
  aws s3 cp "s3://${STATE_BUCKET}/$1" - \
    | jq -c --arg id "$2" --arg t "$3" --arg f "$4" '((.resources[$id].referenceProvenance // {})[$t] // {})[$f] // []'
}
promo_subset() { # usage: promo_subset <json array a> <json array b> -> "true" when a is non-empty and every member is in b
  jq -n -r --argjson a "$1" --argjson b "$2" '($a | length) > 0 and (($a - $b) | length) == 0'
}
promo_moved() { # usage: promo_moved <read versions> <upstream versions> -> "true" when both are non-empty and a read version is not upstream
  jq -n -r --argjson a "$1" --argjson b "$2" '($a | length) > 0 and ($b | length) > 0 and (($a - $b) | length) > 0'
}
promo_log_has() { # usage: promo_log_has <logical id> <(type)> <verb> -> 0 when one DEPLOY_LOG line holds all three
  # Separate index() checks: colour codes sit between the parts of a resource line.
  awk -v a="$1" -v b="$2" -v c="$3" 'index($0, a) && index($0, b) && index($0, c) { found = 1 } END { exit !found }' \
    "${DEPLOY_LOG}"
}
promo_diff_labelled() { # usage: promo_diff_labelled <logical id> <property>: the diff in DEPLOY_LOG labels it [read value moved upstream]
  awk -v id="$1" -v prop="$2" '
    /\[[~+-]\] / { cur = (index($0, "[~] " id " (") > 0) ? id : ""; next }
    cur != "" && index($0, "- " prop ":") && index($0, "[read value moved upstream]") { found = 1 }
    END { exit !found }' "${DEPLOY_LOG}"
}
promo_assert_masked() { # usage: promo_assert_masked <which> <VAR>... (by NAME: a red never prints the value)
  local which="$1" needle_var
  shift
  for needle_var in "$@"; do
    if grep -qF -- "${!needle_var}" "${DEPLOY_LOG}"; then
      HIT_LINES="$(grep -nF -- "${!needle_var}" "${DEPLOY_LOG}" | cut -d: -f1 | paste -sd ' ' -)"
      echo "FAIL: the ${which} log carries \${${needle_var}} in plaintext on log line(s) ${HIT_LINES} (go-to-k/cdkd#3869)" >&2
      exit 1
    fi
  done
}
promo_queue_arn() { # usage: promo_queue_arn <queue name> (a strict capture: a failed read aborts)
  local url
  url="$(aws sqs get-queue-url --region "${REGION}" --queue-name "$1" --query QueueUrl --output text)" || return 1
  aws sqs get-queue-attributes --region "${REGION}" --queue-url "${url}" \
    --attribute-names QueueArn --query 'Attributes.QueueArn' --output text
}
promo_queue_created() { # usage: promo_queue_created <queue name> -> its CreatedTimestamp (a strict capture: a failed read aborts)
  local url
  url="$(aws sqs get-queue-url --region "${REGION}" --queue-name "$1" --query QueueUrl --output text)" || return 1
  aws sqs get-queue-attributes --region "${REGION}" --queue-url "${url}" \
    --attribute-names CreatedTimestamp --query 'Attributes.CreatedTimestamp' --output text
}
promo_param_value() { # usage: promo_param_value <parameter name> (a strict capture)
  aws ssm get-parameter --region "${REGION}" --name "$1" --query Parameter.Value --output text
}
promo_capture() { # usage: promo_capture <VAR> <what> <command...>: a failed or EMPTY read fails the run naming it
  # errexit misses reads inside `[ "$(...)" ]` or `jq --argjson`, so capture them first; never
  # print a value.
  local var="$1" what="$2" out
  shift 2
  if ! out="$("$@")" || [ -z "${out}" ]; then
    echo "FAIL: could not read ${what} (the read failed or returned nothing)" >&2
    exit 1
  fi
  printf -v "${var}" '%s' "${out}"
}
promo_assert_settled() { # usage: promo_assert_settled <which> <logical id>|<(type)>...
  local which="$1" pair id type
  shift
  promo_deploy
  promo_expect_deployed "${which} steady-state"
  if ! grep -qF -- "${STACK}" "${DEPLOY_LOG}"; then
    echo "FAIL: the ${which} steady-state deploy's log does not name ${STACK} - the output was not captured" >&2
    exit 1
  fi
  for pair in "$@"; do
    id="${pair%%|*}"
    type="${pair#*|}"
    if promo_log_has "${id}" "${type}" "updated" || grep -qF -- "${id} is sent: " "${DEPLOY_LOG}"; then
      echo "FAIL: ${id} was promoted again on the next deploy (go-to-k/cdkd#4852): the ${which} steady-state deploy updated or sent it although nothing upstream moved since it was sent" >&2
      log_tail
      exit 1
    fi
  done
  echo "    OK: the ${which} steady-state deploy left $* alone"
}
promo_assert_none_sent() { # usage: promo_assert_none_sent <which> [allowed logical id...]
  local which="$1" sent id allowed ok
  shift
  if ! grep -qF -- "${STACK}" "${DEPLOY_LOG}"; then
    echo "FAIL: the ${which} deploy's log does not name ${STACK} - the output was not captured, so the absence below would be vacuous" >&2
    exit 1
  fi
  sent="$(awk '{ i = index($0, " is sent: "); if (i) { n = split(substr($0, 1, i - 1), w, /[ \t]+/); print w[n] } }' "${DEPLOY_LOG}")" || {
    echo "FAIL: could not scan the ${which} deploy's log for 'is sent:' lines" >&2
    exit 1
  }
  for id in ${sent}; do
    ok=0
    for allowed in "$@"; do
      if [ "${id}" = "${allowed}" ]; then ok=1; fi
    done
    if [ "${ok}" != "1" ]; then
      echo "FAIL: ${id} was sent after a rotation of another key (go-to-k/cdkd#4852 rotation-alone parity): the ${which} deploy" >&2
      log_tail
      exit 1
    fi
  done
}
promo_wait_queue_gone() { # usage: promo_wait_queue_gone <what> <queue name>: SQS may answer for a deleted queue for up to 60 seconds
  local attempt
  for attempt in 1 2 3 4 5 6 7 8 9 10 11 12 13 14; do
    if gone_probe aws sqs get-queue-url --region "${REGION}" --queue-name "$2"; then
      return 0
    fi
    [ "${attempt}" = 14 ] || sleep 5
  done
  echo "FAIL: $1 still exists 65s after the redeploy deleted it" >&2
  exit 1
}
promo_log_line_has() { # usage: promo_log_line_has <needle>...: 0 when one DEPLOY_LOG line holds every needle
  awk 'BEGIN { k = ARGC - 2; for (i = 1; i <= k; i++) { n[i] = ARGV[i]; ARGV[i] = "" } }
    { ok = 1; for (i = 1; i <= k; i++) if (!index($0, n[i])) ok = 0; if (ok) found = 1 }
    END { exit !found }' "$@" "${DEPLOY_LOG}"
}
promo_superseded_ids() { # usage: promo_superseded_ids <logical id> -> the recorded physical ids of its superseded entries, one per line ("none" for zero)
  local out
  out="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - \
    | jq -r --arg id "$1" '[(.supersededResources // [])[] | select(.logicalId == $id) | .state.physicalId] | if length == 0 then "none" else .[] end')" || return 1
  printf '%s\n' "${out}"
}
promo_assert_old_queue_kept() { # usage: promo_assert_old_queue_kept <which> <logical id> <queue name> <its CreatedTimestamp before the deploy>
  local which="$1" lid="$2" qname="$3" created_before="$4" kept_created ids
  if ! promo_log_line_has "Old ${lid} (" "was not deleted: the deploy failed first" "cdkd keeps it in state, and the next deploy deletes it"; then
    echo "FAIL: premise: the ${which} log has no 'Old ${lid} (...) was not deleted: the deploy failed first ... cdkd keeps it in state, and the next deploy deletes it' line (the old queue was deleted inline, kept untracked, or the wording drifted)" >&2
    log_tail
    exit 1
  fi
  # Compare CreatedTimestamp: an ARN is name-derived, so a re-created queue would have the same
  # one.
  promo_capture kept_created "the old ${lid}'s CreatedTimestamp after the ${which} (promo_queue_created)" promo_queue_created "${qname}"
  if [ "${kept_created}" != "${created_before}" ]; then
    echo "FAIL: premise: the old ${lid}'s name answers with another CreatedTimestamp after the ${which} (it was deleted and re-created, not kept)" >&2
    exit 1
  fi
  promo_capture ids "${lid}'s superseded entries after the ${which}" promo_superseded_ids "${lid}"
  if [ "${ids}" = "none" ] || [ "$(printf '%s\n' "${ids}" | wc -l | tr -d ' ')" != "1" ] || [ "${ids##*/}" != "${qname}" ]; then
    echo "FAIL: premise: state does not record exactly one superseded ${lid} entry for the old queue after the ${which} (go-to-k/cdkd#6445)" >&2
    exit 1
  fi
}
promo_assert_old_queue_deleted() { # usage: promo_assert_old_queue_deleted <which> <logical id> <queue name>
  local which="$1" lid="$2" qname="$3" ids
  if ! promo_log_line_has "Deleting old ${lid} (" "superseded by an earlier deploy"; then
    echo "FAIL: the ${which} log has no 'Deleting old ${lid} (...), superseded by an earlier deploy...' line (the carried delete was not sent, or the wording drifted)" >&2
    log_tail
    exit 1
  fi
  if ! promo_log_line_has "Old ${lid} (" ") deleted"; then
    echo "FAIL: the ${which} log has no 'Old ${lid} (...) deleted' line (the carried delete did not complete, or the wording drifted)" >&2
    log_tail
    exit 1
  fi
  promo_wait_queue_gone "the old ${lid}" "${qname}"
  promo_capture ids "${lid}'s superseded entries after the ${which}" promo_superseded_ids "${lid}"
  if [ "${ids}" != "none" ]; then
    echo "FAIL: state still records a superseded ${lid} entry after the ${which} deleted it" >&2
    exit 1
  fi
}

echo "==> Step 5h: a reader left on a replaced queue by an INTERRUPTED deploy is sent on the next one (go-to-k/cdkd#4852)"
PQ_TOKEN="$(promo_token pqueue)"
promo_put_secret
PROMO_ENV+=(SDIN_PH=true)
promo_deploy
promo_expect_deployed "step 5h create"
promo_assert_none_sent "step 5h create (after the promo fields entered the secret)"
PROMO_ENV+=(SDIN_PH_SETTLE=true)
promo_deploy
promo_expect_deployed "step 5h settle"
if ! promo_log_has "PromoReader" "(AWS::SSM::Parameter)" "updated"; then
  echo "FAIL: premise: the step 5h settle deploy has no 'PromoReader (AWS::SSM::Parameter) updated' line (the reader was not written, or the wording drifted)" >&2
  log_tail
  exit 1
fi
promo_capture PQ_ARN_1 "PQ_ARN_1 (promo_queue_arn)" promo_queue_arn "${PQ_NAME}"
promo_capture PQ_CREATED_1 "PQ_CREATED_1 (promo_queue_created)" promo_queue_created "${PQ_NAME}"
if [ "${PQ_ARN_1##*:}" != "${PQ_NAME}" ]; then
  echo "FAIL: premise: PromoQueue's live ARN does not end with the secret's pqueue value" >&2
  exit 1
fi
promo_capture PROMO_GOT "the live value of SSM parameter ${SDIN_PH_PARAM_NAME}" promo_param_value "${SDIN_PH_PARAM_NAME}"
if [ "${PROMO_GOT}" != "${PQ_ARN_1}" ]; then
  echo "FAIL: premise: PromoReader's SSM value is not PromoQueue's ARN after the settle deploy" >&2
  exit 1
fi
promo_capture PQ_ARN_RECORDED "PQ_ARN_RECORDED (state_attribute)" state_attribute PromoQueue Arn
case "${PQ_ARN_RECORDED}" in
  arn:*"${PQ_TOKEN}") ;;
  *) echo "FAIL: premise: PromoQueue's recorded Arn does not end with its pqueue {{resolve: token" >&2; exit 1 ;;
esac
promo_capture PH_READ_1 "PH_READ_1 (promo_versions)" promo_versions "${STATE_KEY}" PromoReader "${PQ_TOKEN}" readVersions
promo_capture PH_UP_1 "PH_UP_1 (promo_versions)" promo_versions "${STATE_KEY}" PromoQueue "${PQ_TOKEN}" versions
promo_capture PROMO_VERDICT "the promo_subset verdict" promo_subset "${PH_READ_1}" "${PH_UP_1}"
if [ "${PROMO_VERDICT}" != "true" ]; then
  echo "FAIL: premise: PromoReader's record holds no readVersions for the pqueue token within PromoQueue's versions (read ${PH_READ_1}, queue ${PH_UP_1}): state schema v12's read provenance is not recorded, so nothing below can be promoted" >&2
  exit 1
fi
echo "    OK: PromoReader recorded the queue version it read"
PQ_CUR="${PQ_NAME_2}"
promo_put_secret
PROMO_ENV+=(SDIN_PH_FIFO=true)
promo_deploy --no-rollback SDIN_PH_FAULT=true
promo_assert_none_sent "step 5h fault (after the pqueue rotation)" PromoReader
if [ "${PROMO_RC}" -eq 0 ]; then
  echo "FAIL: premise: the step 5h fault deploy exited 0 (SSM accepted PromoReader's value against its AllowedPattern, so nothing was interrupted)" >&2
  log_tail
  exit 1
fi
if ! promo_log_has "PromoQueue" "(AWS::SQS::Queue)" "replaced"; then
  echo "FAIL: premise: the step 5h fault deploy has no 'PromoQueue (AWS::SQS::Queue) replaced' line" >&2
  log_tail
  exit 1
fi
if ! grep -qF -- "Failed to update SSM parameter PromoReader" "${DEPLOY_LOG}"; then
  echo "FAIL: premise: the step 5h fault deploy has no 'Failed to update SSM parameter PromoReader' line (the deploy failed elsewhere, or the wording drifted)" >&2
  log_tail
  exit 1
fi
promo_assert_masked "step 5h fault deploy" PQ_NAME PQ_NAME_2
promo_assert_old_queue_kept "step 5h fault deploy" PromoQueue "${PQ_NAME}" "${PQ_CREATED_1}"
promo_capture PQ_ARN_2 "PQ_ARN_2 (promo_queue_arn)" promo_queue_arn "${PQ_NAME_2}"
if [ "${PQ_ARN_2##*:}" != "${PQ_NAME_2}" ]; then
  echo "FAIL: premise: the replacement PromoQueue's live ARN does not end with the rotated pqueue value" >&2
  exit 1
fi
promo_capture PROMO_GOT "PromoQueue's recorded Arn" state_attribute PromoQueue Arn
expect_eq "premise: PromoQueue's recorded Arn after its replacement (the same reference spelling)" \
  "${PQ_ARN_RECORDED}" "${PROMO_GOT}"
promo_capture PH_READ_2 "PH_READ_2 (promo_versions)" promo_versions "${STATE_KEY}" PromoReader "${PQ_TOKEN}" readVersions
promo_capture PH_UP_2 "PH_UP_2 (promo_versions)" promo_versions "${STATE_KEY}" PromoQueue "${PQ_TOKEN}" versions
expect_eq "premise: PromoReader's recorded readVersions after its failed update (unchanged)" "${PH_READ_1}" "${PH_READ_2}"
promo_capture PROMO_VERDICT "the promo_moved verdict" promo_moved "${PH_READ_2}" "${PH_UP_2}"
if [ "${PROMO_VERDICT}" != "true" ]; then
  echo "FAIL: premise: the replaced PromoQueue's record still holds the version PromoReader read (read ${PH_READ_2}, queue ${PH_UP_2}), so no promotion is expected" >&2
  exit 1
fi
promo_capture PROMO_GOT "the live value of SSM parameter ${SDIN_PH_PARAM_NAME}" promo_param_value "${SDIN_PH_PARAM_NAME}"
if [ "${PROMO_GOT}" != "${PQ_ARN_1}" ]; then
  echo "FAIL: premise: PromoReader's SSM value is not the replaced queue's ARN after the failed deploy (the interruption did not leave it stale)" >&2
  exit 1
fi
echo "    OK: the interrupted deploy replaced PromoQueue (old one kept as superseded) and left PromoReader on the old queue's ARN"
set +e
env "${PROMO_ENV[@]}" node "${LOCAL_DIST}" diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" > "${DEPLOY_LOG}" 2>&1
PH_DIFF_RC=$?
set -e
PH_DIFF_LABELLED=0
if [ "${PH_DIFF_RC}" -eq 0 ] && promo_diff_labelled PromoReader Value; then PH_DIFF_LABELLED=1; fi
promo_assert_masked "step 5h cdkd diff" PQ_NAME PQ_NAME_2
promo_deploy
promo_expect_deployed "step 5h redeploy"
promo_capture PH_LIVE "PH_LIVE (promo_param_value)" promo_param_value "${SDIN_PH_PARAM_NAME}"
if [ "${PH_LIVE}" != "${PQ_ARN_2}" ]; then
  if [ "${PH_LIVE}" = "${PQ_ARN_1}" ]; then PH_HELD="the replaced queue's ARN"; else PH_HELD="neither queue's ARN"; fi
  echo "FAIL: reader NO_CHANGE: PromoReader's SSM value is ${PH_HELD} after the redeploy, not the replacement PromoQueue's (go-to-k/cdkd#4852)" >&2
  log_tail
  exit 1
fi
if [ "${PH_DIFF_LABELLED}" != "1" ]; then
  echo "FAIL: cdkd diff (exit ${PH_DIFF_RC}) did not label PromoReader's Value '[read value moved upstream]' before the redeploy (go-to-k/cdkd#4852)" >&2
  exit 1
fi
if ! grep -qF -- "PromoReader is sent: Value read a secret-derived value at a newer version than PromoReader was deployed with" "${DEPLOY_LOG}"; then
  echo "FAIL: the step 5h redeploy has no 'PromoReader is sent: Value read a secret-derived value ...' info line (go-to-k/cdkd#4852 decision 5, or the wording drifted)" >&2
  log_tail
  exit 1
fi
promo_assert_masked "step 5h redeploy" PQ_NAME PQ_NAME_2
echo "    OK: the interrupted reader was promoted and sent the replacement queue's ARN"
promo_assert_old_queue_deleted "step 5h redeploy" PromoQueue "${PQ_NAME}"
echo "    OK: the redeploy deleted the old PromoQueue the failed deploy kept"
promo_assert_settled "step 5h" "PromoReader|(AWS::SSM::Parameter)"

echo "==> Step 5i: a nested child reader left on a replaced queue is sent through its row (go-to-k/cdkd#4852)"
NQ_TOKEN="$(promo_token nqueue)"
PROMO_ENV+=(SDIN_PI=true)
promo_deploy
promo_expect_deployed "step 5i create"
PROMO_ENV+=(SDIN_PI_SETTLE=true)
promo_deploy
promo_expect_deployed "step 5i settle"
if ! promo_log_has "PromoChild" "(AWS::CloudFormation::Stack)" "updated"; then
  echo "FAIL: premise: the step 5i settle deploy has no 'PromoChild (AWS::CloudFormation::Stack) updated' line (the row was not written, or the wording drifted)" >&2
  log_tail
  exit 1
fi
promo_capture NQ_ARN_1 "NQ_ARN_1 (promo_queue_arn)" promo_queue_arn "${NQ_NAME}"
promo_capture NQ_CREATED_1 "NQ_CREATED_1 (promo_queue_created)" promo_queue_created "${NQ_NAME}"
if [ "${NQ_ARN_1##*:}" != "${NQ_NAME}" ]; then
  echo "FAIL: premise: NestQueue's live ARN does not end with the secret's nqueue value" >&2
  exit 1
fi
promo_capture PROMO_GOT "the live value of SSM parameter ${SDIN_PI_PARAM_NAME}" promo_param_value "${SDIN_PI_PARAM_NAME}"
if [ "${PROMO_GOT}" != "${NQ_ARN_1}" ]; then
  echo "FAIL: premise: PromoChildReader's SSM value is not NestQueue's ARN after the settle deploy" >&2
  exit 1
fi
promo_capture NQ_ARN_RECORDED "NQ_ARN_RECORDED (state_attribute)" state_attribute NestQueue Arn
case "${NQ_ARN_RECORDED}" in
  arn:*"${NQ_TOKEN}") ;;
  *) echo "FAIL: premise: NestQueue's recorded Arn does not end with its nqueue {{resolve: token" >&2; exit 1 ;;
esac
promo_capture PI_ROW_READ_1 "PI_ROW_READ_1 (promo_versions)" promo_versions "${STATE_KEY}" PromoChild "${NQ_TOKEN}" readVersions
promo_capture PI_CHILD_READ_1 "PI_CHILD_READ_1 (promo_versions)" promo_versions "${PROMO_CHILD_STATE_KEY}" PromoChildReader "${NQ_TOKEN}" readVersions
promo_capture PI_UP_1 "PI_UP_1 (promo_versions)" promo_versions "${STATE_KEY}" NestQueue "${NQ_TOKEN}" versions
for pair in "PromoChild|${PI_ROW_READ_1}" "PromoChildReader|${PI_CHILD_READ_1}"; do
  promo_capture PROMO_VERDICT "the promo_subset verdict" promo_subset "${pair#*|}" "${PI_UP_1}"
  if [ "${PROMO_VERDICT}" != "true" ]; then
    echo "FAIL: premise: ${pair%%|*}'s record holds no readVersions for the nqueue token within NestQueue's versions (read ${pair#*|}, queue ${PI_UP_1})" >&2
    exit 1
  fi
done
echo "    OK: the row and the child reader recorded the queue version they read"
NQ_CUR="${NQ_NAME_2}"
promo_put_secret
PROMO_ENV+=(SDIN_PI_FIFO=true)
promo_deploy --no-rollback SDIN_PI_FAULT=true
promo_assert_none_sent "step 5i fault (after the nqueue rotation)" PromoChild PromoChildReader
if [ "${PROMO_RC}" -eq 0 ]; then
  echo "FAIL: premise: the step 5i fault deploy exited 0 (SSM accepted PromoChildReader's value against its AllowedPattern, so nothing was interrupted)" >&2
  log_tail
  exit 1
fi
if ! promo_log_has "NestQueue" "(AWS::SQS::Queue)" "replaced"; then
  echo "FAIL: premise: the step 5i fault deploy has no 'NestQueue (AWS::SQS::Queue) replaced' line" >&2
  log_tail
  exit 1
fi
if ! grep -qF -- "Failed to update SSM parameter PromoChildReader" "${DEPLOY_LOG}"; then
  echo "FAIL: premise: the step 5i fault deploy has no 'Failed to update SSM parameter PromoChildReader' line (the deploy failed elsewhere, or the wording drifted)" >&2
  log_tail
  exit 1
fi
promo_assert_masked "step 5i fault deploy" NQ_NAME NQ_NAME_2
promo_assert_old_queue_kept "step 5i fault deploy" NestQueue "${NQ_NAME}" "${NQ_CREATED_1}"
promo_capture NQ_ARN_2 "NQ_ARN_2 (promo_queue_arn)" promo_queue_arn "${NQ_NAME_2}"
if [ "${NQ_ARN_2##*:}" != "${NQ_NAME_2}" ]; then
  echo "FAIL: premise: the replacement NestQueue's live ARN does not end with the rotated nqueue value" >&2
  exit 1
fi
promo_capture PROMO_GOT "NestQueue's recorded Arn" state_attribute NestQueue Arn
expect_eq "premise: NestQueue's recorded Arn after its replacement (the same reference spelling)" \
  "${NQ_ARN_RECORDED}" "${PROMO_GOT}"
promo_capture PI_ROW_READ_2 "PI_ROW_READ_2 (promo_versions)" promo_versions "${STATE_KEY}" PromoChild "${NQ_TOKEN}" readVersions
promo_capture PI_CHILD_READ_2 "PI_CHILD_READ_2 (promo_versions)" promo_versions "${PROMO_CHILD_STATE_KEY}" PromoChildReader "${NQ_TOKEN}" readVersions
promo_capture PI_UP_2 "PI_UP_2 (promo_versions)" promo_versions "${STATE_KEY}" NestQueue "${NQ_TOKEN}" versions
expect_eq "premise: PromoChild's recorded readVersions after the failed child (unchanged)" "${PI_ROW_READ_1}" "${PI_ROW_READ_2}"
expect_eq "premise: PromoChildReader's recorded readVersions after its failed update (unchanged)" "${PI_CHILD_READ_1}" "${PI_CHILD_READ_2}"
promo_capture PROMO_VERDICT "the promo_moved verdict" promo_moved "${PI_ROW_READ_2}" "${PI_UP_2}"
if [ "${PROMO_VERDICT}" != "true" ]; then
  echo "FAIL: premise: the replaced NestQueue's record still holds the version PromoChild read (read ${PI_ROW_READ_2}, queue ${PI_UP_2}), so no promotion is expected" >&2
  exit 1
fi
promo_capture PROMO_GOT "the live value of SSM parameter ${SDIN_PI_PARAM_NAME}" promo_param_value "${SDIN_PI_PARAM_NAME}"
if [ "${PROMO_GOT}" != "${NQ_ARN_1}" ]; then
  echo "FAIL: premise: PromoChildReader's SSM value is not the replaced queue's ARN after the failed deploy (the interruption did not leave it stale)" >&2
  exit 1
fi
echo "    OK: the interrupted deploy replaced NestQueue (old one kept as superseded) and left the row and its child reader on the old queue's ARN"
set +e
env "${PROMO_ENV[@]}" node "${LOCAL_DIST}" diff "${STACK}" --recursive \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" > "${DEPLOY_LOG}" 2>&1
PI_DIFF_RC=$?
set -e
PI_DIFF_ROW=0
PI_DIFF_CHILD=0
if [ "${PI_DIFF_RC}" -eq 0 ] && promo_diff_labelled PromoChild Parameters; then PI_DIFF_ROW=1; fi
if [ "${PI_DIFF_RC}" -eq 0 ] && promo_diff_labelled PromoChildReader Value; then PI_DIFF_CHILD=1; fi
promo_assert_masked "step 5i cdkd diff --recursive" NQ_NAME NQ_NAME_2
promo_deploy
promo_expect_deployed "step 5i redeploy"
promo_capture PI_LIVE "PI_LIVE (promo_param_value)" promo_param_value "${SDIN_PI_PARAM_NAME}"
if [ "${PI_LIVE}" != "${NQ_ARN_2}" ]; then
  if [ "${PI_LIVE}" = "${NQ_ARN_1}" ]; then PI_HELD="the replaced queue's ARN"; else PI_HELD="neither queue's ARN"; fi
  echo "FAIL: child reader NO_CHANGE: PromoChildReader holds ${PI_HELD} after the redeploy, not the replacement NestQueue's (go-to-k/cdkd#4852)" >&2
  log_tail
  exit 1
fi
if [ "${PI_DIFF_ROW}" != "1" ] || [ "${PI_DIFF_CHILD}" != "1" ]; then
  echo "FAIL: cdkd diff --recursive (exit ${PI_DIFF_RC}) did not label both PromoChild's Parameters (${PI_DIFF_ROW}) and PromoChildReader's Value (${PI_DIFF_CHILD}) '[read value moved upstream]' before the redeploy (go-to-k/cdkd#4852)" >&2
  exit 1
fi
if ! promo_log_has "PromoChild" "(AWS::CloudFormation::Stack)" "updated"; then
  echo "FAIL: the step 5i redeploy has no 'PromoChild (AWS::CloudFormation::Stack) updated' line: the row was not sent (go-to-k/cdkd#4852)" >&2
  log_tail
  exit 1
fi
if ! grep -qF -- "PromoChildReader is sent: Value read a secret-derived value at a newer version than PromoChildReader was deployed with" "${DEPLOY_LOG}"; then
  echo "FAIL: the step 5i redeploy has no 'PromoChildReader is sent: Value read a secret-derived value ...' info line (go-to-k/cdkd#4852 decision 5, or the wording drifted)" >&2
  log_tail
  exit 1
fi
if ! grep -qF -- "PromoChild is sent: Parameters read a secret-derived value at a newer version than PromoChild was deployed with" "${DEPLOY_LOG}"; then
  echo "    NOTE: the step 5i redeploy sent PromoChild without its own 'is sent' info line (the row's skip term did not name the read; the child reader's line above shows it was sent)"
fi
promo_assert_masked "step 5i redeploy" NQ_NAME NQ_NAME_2
echo "    OK: the row and its child reader were promoted and the child holds the replacement queue's ARN"
promo_assert_old_queue_deleted "step 5i redeploy" NestQueue "${NQ_NAME}"
echo "    OK: the redeploy deleted the old NestQueue the failed deploy kept"
promo_assert_settled "step 5i" "PromoChild|(AWS::CloudFormation::Stack)" "PromoChildReader|(AWS::SSM::Parameter)"

echo "==> Step 5j: a reader of a producer updated in place in an EARLIER run is sent (go-to-k/cdkd#4852)"
PJ_TOKEN="$(promo_token pjvalue)"
PROMO_ENV+=(SDIN_PJ=true)
promo_deploy
promo_expect_deployed "step 5j create"
PROMO_ENV+=(SDIN_PJ_SETTLE=true)
promo_deploy
promo_expect_deployed "step 5j settle"
if ! promo_log_has "PromoValueReader" "(AWS::SSM::Parameter)" "updated"; then
  echo "FAIL: premise: the step 5j settle deploy has no 'PromoValueReader (AWS::SSM::Parameter) updated' line (the reader was not written, or the wording drifted)" >&2
  log_tail
  exit 1
fi
promo_capture PROMO_GOT "the live value of SSM parameter ${SDIN_PJ_READER_NAME}" promo_param_value "${SDIN_PJ_READER_NAME}"
if [ "${PROMO_GOT}" != "${PJ_VALUE_1}" ]; then
  echo "FAIL: premise: PromoValueReader's SSM value is not the secret's pjvalue after the settle deploy" >&2
  exit 1
fi
promo_capture PJ_READ_1 "PJ_READ_1 (promo_versions)" promo_versions "${STATE_KEY}" PromoValueReader "${PJ_TOKEN}" readVersions
promo_capture PJ_UP_1 "PJ_UP_1 (promo_versions)" promo_versions "${STATE_KEY}" PromoValueProducer "${PJ_TOKEN}" versions
promo_capture PROMO_VERDICT "the promo_subset verdict" promo_subset "${PJ_READ_1}" "${PJ_UP_1}"
if [ "${PROMO_VERDICT}" != "true" ]; then
  echo "FAIL: premise: PromoValueReader's record holds no readVersions for the pjvalue token within PromoValueProducer's versions (read ${PJ_READ_1}, producer ${PJ_UP_1})" >&2
  exit 1
fi
echo "    OK: PromoValueReader recorded the producer version it read"
PJ_CUR="${PJ_VALUE_2}"
promo_put_secret
PROMO_ENV+=(SDIN_PJ_EDIT=true)
promo_deploy
promo_expect_deployed "step 5j producer edit"
promo_assert_none_sent "step 5j producer edit (after the pjvalue rotation)"
if ! promo_log_has "PromoValueProducer" "(AWS::SSM::Parameter)" "updated"; then
  echo "FAIL: premise: the step 5j producer-edit deploy has no 'PromoValueProducer (AWS::SSM::Parameter) updated' line" >&2
  log_tail
  exit 1
fi
if promo_log_has "PromoValueReader" "(AWS::SSM::Parameter)" "updated"; then
  echo "FAIL: premise: the step 5j producer-edit deploy also updated PromoValueReader, so the earlier-run case is not exercised (the in-place attribute pass promoted it in the same run)" >&2
  log_tail
  exit 1
fi
promo_assert_masked "step 5j producer-edit deploy" PJ_VALUE_1 PJ_VALUE_2
promo_capture PROMO_GOT "the live value of SSM parameter ${SDIN_PJ_PRODUCER_NAME}" promo_param_value "${SDIN_PJ_PRODUCER_NAME}"
if [ "${PROMO_GOT}" != "${PJ_VALUE_2}" ]; then
  echo "FAIL: premise: PromoValueProducer's SSM value is not the rotated pjvalue after its in-place update (the update did not resolve its Value at the new version)" >&2
  exit 1
fi
promo_capture PROMO_GOT "the live value of SSM parameter ${SDIN_PJ_READER_NAME}" promo_param_value "${SDIN_PJ_READER_NAME}"
if [ "${PROMO_GOT}" != "${PJ_VALUE_1}" ]; then
  echo "FAIL: premise: PromoValueReader's SSM value is not the pre-rotation pjvalue after the producer edit (it was not left stale)" >&2
  exit 1
fi
promo_capture PJ_READ_2 "PJ_READ_2 (promo_versions)" promo_versions "${STATE_KEY}" PromoValueReader "${PJ_TOKEN}" readVersions
promo_capture PJ_UP_2 "PJ_UP_2 (promo_versions)" promo_versions "${STATE_KEY}" PromoValueProducer "${PJ_TOKEN}" versions
promo_capture PROMO_VERDICT "the promo_moved verdict" promo_moved "${PJ_READ_2}" "${PJ_UP_2}"
if [ "${PROMO_VERDICT}" != "true" ]; then
  echo "FAIL: premise: PromoValueProducer's record still holds the version PromoValueReader read (read ${PJ_READ_2}, producer ${PJ_UP_2}), so no promotion is expected" >&2
  exit 1
fi
echo "    OK: the producer was updated in place at the rotated version and its reader left stale"
promo_deploy
promo_expect_deployed "step 5j unchanged redeploy"
promo_capture PJ_LIVE "PJ_LIVE (promo_param_value)" promo_param_value "${SDIN_PJ_READER_NAME}"
if [ "${PJ_LIVE}" != "${PJ_VALUE_2}" ]; then
  if [ "${PJ_LIVE}" = "${PJ_VALUE_1}" ]; then PJ_HELD="the pre-rotation value"; else PJ_HELD="neither pjvalue"; fi
  echo "FAIL: reader NO_CHANGE: PromoValueReader holds ${PJ_HELD} after the unchanged redeploy, not the value its producer holds now (go-to-k/cdkd#4852)" >&2
  log_tail
  exit 1
fi
if ! grep -qF -- "PromoValueReader is sent: Value read a secret-derived value at a newer version than PromoValueReader was deployed with" "${DEPLOY_LOG}"; then
  echo "FAIL: the step 5j redeploy has no 'PromoValueReader is sent: Value read a secret-derived value ...' info line (go-to-k/cdkd#4852 decision 5, or the wording drifted)" >&2
  log_tail
  exit 1
fi
promo_assert_masked "step 5j redeploy" PJ_VALUE_1 PJ_VALUE_2
echo "    OK: the reader of a producer updated in an earlier run was promoted and holds the rotated value"
promo_assert_settled "step 5j" "PromoValueReader|(AWS::SSM::Parameter)"

echo "==> Step 5k: cdkd orphan --dry-run withholds a secret-named resource's id in its audit (go-to-k/cdkd#3869)"
ORIG_STATE_FILE="$(mktemp -t secret-derived-immutable-names-state.XXXXXX)"
PROBE_STATE_FILE="$(mktemp -t secret-derived-immutable-names-probe.XXXXXX)"
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${ORIG_STATE_FILE}" --region "${REGION}" >/dev/null
node -e '
  const fs = require("fs");
  const state = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  const reader = state.resources && state.resources.SecretQueueReaderPolicy;
  if (!reader || !reader.properties) {
    console.error("FAIL: premise: state has no SecretQueueReaderPolicy record");
    process.exit(1);
  }
  reader.properties.CdkdOrphanProbeRef = { Ref: "SecretQueue" };
  reader.properties.CdkdOrphanProbeArn = { "Fn::GetAtt": ["SecretQueue", "Arn"] };
  fs.writeFileSync(process.argv[2], JSON.stringify(state));
' "${ORIG_STATE_FILE}" "${PROBE_STATE_FILE}" || { rm -f "${ORIG_STATE_FILE}" "${PROBE_STATE_FILE}"; exit 1; }
aws s3 cp "${PROBE_STATE_FILE}" "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" >/dev/null
set +e
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" orphan "${STACK}/SecretQueue" --dry-run --verbose \
  --state-bucket "${STATE_BUCKET}" --stack-region "${REGION}" > "${DEPLOY_LOG}" 2>&1
ORPHAN_DRY_RC=$?
set -e
# Restore the record before any assertion, so a failure never leaves the probe for the destroy.
aws s3 cp "${ORIG_STATE_FILE}" "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" >/dev/null
RESTORED_STATE="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")"
ORIG_STATE="$(cat "${ORIG_STATE_FILE}")"
rm -f "${ORIG_STATE_FILE}" "${PROBE_STATE_FILE}"
if [ "${RESTORED_STATE}" != "${ORIG_STATE}" ]; then
  echo "FAIL: the state record was not restored after the orphan probe; ${STATE_KEY} still carries the probe properties" >&2
  exit 1
fi
if [ "${ORPHAN_DRY_RC}" -ne 1 ]; then
  echo "FAIL: cdkd orphan --dry-run exited ${ORPHAN_DRY_RC}, not 1: the GetAtt of SecretQueue's secret-derived Arn was not refused (go-to-k/cdkd#7061)" >&2
  log_tail
  exit 1
fi
if ! grep -qF -- "SecretQueueReaderPolicy.properties.CdkdOrphanProbeArn: SecretQueue.Arn — the value of SecretQueue.Arn is an attribute state recorded as secret-derived, so cdkd does not write it into the referring resource's state" "${DEPLOY_LOG}"; then
  echo "FAIL: the cdkd orphan --dry-run log has no secret-derived refusal for CdkdOrphanProbeArn (go-to-k/cdkd#7061, or the wording drifted)" >&2
  log_tail
  exit 1
fi
if grep -qF -- "[getAtt] SecretQueueReaderPolicy.properties.CdkdOrphanProbeArn: " "${DEPLOY_LOG}"; then
  echo "FAIL: the cdkd orphan --dry-run audit rewrote CdkdOrphanProbeArn: the secret-derived ARN was substituted (go-to-k/cdkd#7061)" >&2
  exit 1
fi
if ! grep -qF -- "[ref] SecretQueueReaderPolicy.properties.CdkdOrphanProbeRef: " "${DEPLOY_LOG}"; then
  echo "FAIL: premise: the cdkd orphan --dry-run log has no '[ref] SecretQueueReaderPolicy.properties.CdkdOrphanProbeRef: ' audit line (the probe was not rewritten, or the wording drifted)" >&2
  log_tail
  exit 1
fi
if grep -qF -- "${QUEUE_NAME}" "${DEPLOY_LOG}"; then
  HIT_LINES="$(grep -nF -- "${QUEUE_NAME}" "${DEPLOY_LOG}" | cut -d: -f1 | paste -sd ' ' -)"
  echo "FAIL: the cdkd orphan --dry-run log names SecretQueue, a secret-named resource, in plaintext: \${QUEUE_NAME} on log line(s) ${HIT_LINES} (go-to-k/cdkd#3869)" >&2
  exit 1
fi
echo "    OK: the orphan audit withholds the secret-named queue's URL, and the secret-derived ARN is refused"

echo "==> Step 5l (LOAD-BEARING): a rotated secret under SecretApi's unchanged Name reference does not rename it (go-to-k/cdkd#5359)"
gql_which_name() { # usage: gql_which_name <name> -> which of the run's API names it is, by VARIABLE name
  case "$1" in
    "${GQL_API_NAME}") echo "the original name (\${GQL_API_NAME})" ;;
    "${GQL_API_NAME_ROTATED}") echo "the rotated api value (\${GQL_API_NAME_ROTATED})" ;;
    "${GQL_API_NAME_2}") echo "the api2 value (\${GQL_API_NAME_2})" ;;
    *) echo "none of the run's API names" ;;
  esac
}
promo_capture GQL_LIVE_NAME "SecretApi's live name" gql_field name
if [ "${GQL_LIVE_NAME}" != "${GQL_API_NAME}" ]; then
  echo "FAIL: premise: SecretApi holds $(gql_which_name "${GQL_LIVE_NAME}") before step 5l, not the original name" >&2
  exit 1
fi
GQL_CUR="${GQL_API_NAME_ROTATED}"
promo_put_secret
PROMO_ENV+=(SDIN_API_XRAY_OFF=true)
promo_deploy
promo_expect_deployed "step 5l Xray toggle (after the api rotation)"
promo_assert_none_sent "step 5l Xray toggle (after the api rotation)"
if ! promo_log_has "SecretApi" "(AWS::AppSync::GraphQLApi)" "updated"; then
  echo "FAIL: premise: the step 5l Xray-toggle deploy has no 'SecretApi (AWS::AppSync::GraphQLApi) updated' line (update() did not run, so the name it sends was not exercised)" >&2
  log_tail
  exit 1
fi
promo_capture GQL_LIVE_XRAY "SecretApi's live XrayEnabled" gql_field xrayEnabled
expect_eq "SecretApi's XrayEnabled after the step 5l toggle (the UpdateGraphqlApi call landed)" "False" "${GQL_LIVE_XRAY}"
promo_capture GQL_STATE_ID "SecretApi's recorded physical id" state_physical_id SecretApi
expect_eq "SecretApi's id after the step 5l toggle (not replaced)" "${GQL_API_ID}" "${GQL_STATE_ID}"
promo_capture GQL_LIVE_NAME "SecretApi's live name" gql_field name
if [ "${GQL_LIVE_NAME}" != "${GQL_API_NAME}" ]; then
  echo "FAIL: SecretApi holds $(gql_which_name "${GQL_LIVE_NAME}") after an Xray-only update, not the original name: a secret rotated under an unchanged Name reference renamed the API (go-to-k/cdkd#5359; CloudFormation re-resolves only when the reference changes)" >&2
  log_tail
  exit 1
fi
promo_assert_masked "step 5l Xray-toggle deploy" GQL_API_NAME GQL_API_NAME_ROTATED GQL_API_NAME_2
echo "    OK: SecretApi kept its id and its original name through an unrelated update after the rotation"
PROMO_ENV+=(SDIN_API_RENAME=true)
promo_deploy
promo_expect_deployed "step 5l rename (the Name reference moved to api2)"
promo_capture GQL_STATE_ID "SecretApi's recorded physical id" state_physical_id SecretApi
expect_eq "SecretApi's id after the step 5l rename (renamed in place, not replaced)" "${GQL_API_ID}" "${GQL_STATE_ID}"
promo_capture GQL_LIVE_NAME "SecretApi's live name" gql_field name
if [ "${GQL_LIVE_NAME}" != "${GQL_API_NAME_2}" ]; then
  echo "FAIL: SecretApi holds $(gql_which_name "${GQL_LIVE_NAME}") after its Name reference moved to the api2 field, not the api2 value: the changed reference did not rename the API in place (go-to-k/cdkd#5359)" >&2
  log_tail
  exit 1
fi
API2_TOKEN="$(promo_token api2)"
promo_capture GQL_STATE_NAME "SecretApi's recorded Name" state_property SecretApi Name
if [ "${GQL_STATE_NAME}" != "${API2_TOKEN}" ]; then
  echo "FAIL: SecretApi's recorded Name is not the api2 reference after the rename (state must record the reference, never the resolved name)" >&2
  exit 1
fi
promo_assert_masked "step 5l rename deploy" GQL_API_NAME_ROTATED GQL_API_NAME_2
echo "    OK: the changed Name reference renamed SecretApi in place"

echo "==> Step 6: destroy"
set +e
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force --verbose > "${DEPLOY_LOG}" 2>&1
DESTROY_RC=$?
set -e
if [ "${DESTROY_RC}" -ne 0 ]; then
  echo "FAIL: destroy exited ${DESTROY_RC}" >&2
  log_tail
  exit 1
fi
echo "    OK: destroy exited 0"
DESTROY_FILTER_LINE="$(grep -F "Deleting resource SecretFilter (AWS::Logs::MetricFilter), physical ID: " "${DEPLOY_LOG}" || true)"
if [ -z "${DESTROY_FILTER_LINE}" ]; then
  echo "FAIL: premise: the destroy log has no 'Deleting resource SecretFilter' line (the --verbose debug stream is missing, or the wording drifted)" >&2
  log_tail
  exit 1
fi
if ! grep -qF -- "physical ID: ***" <<< "${DESTROY_FILTER_LINE}"; then
  echo "FAIL: SecretFilter's 'Deleting resource' line does not withhold its physical id (go-to-k/cdkd#3869)" >&2
  exit 1
fi
for needle_var in FILTER_NAME FILTER_NAME_ROTATED; do
  if grep -qF -- "${!needle_var}" "${DEPLOY_LOG}"; then
    echo "FAIL: the destroy log names a SecretFilter FilterName in plaintext: \${${needle_var}} (go-to-k/cdkd#3869)" >&2
    exit 1
  fi
done
echo "    OK: the destroy log does not name SecretFilter's FilterName"
if ! grep -qF -- "Deleting SQS queue SecretQueue: " "${DEPLOY_LOG}"; then
  echo "FAIL: premise: the destroy log has no 'Deleting SQS queue SecretQueue: ' line (the --verbose debug stream is missing, or the wording drifted)" >&2
  log_tail
  exit 1
fi
if ! awk 'index($0, "Detached managed policy ") && index($0, " from role ") && index($0, "PlainScheduleRole") { found = 1 } END { exit !found }' "${DEPLOY_LOG}"; then
  echo "FAIL: premise: the destroy log has no 'Detached managed policy ... from role ...PlainScheduleRole' line (the --verbose debug stream is missing, or the wording drifted)" >&2
  log_tail
  exit 1
fi
for needle_var in QUEUE_NAME POLICY_PATH AQ_QUEUE_NAME AQ_QUEUE_NAME_2; do
  if grep -qF -- "${!needle_var}" "${DEPLOY_LOG}"; then
    HIT_LINES="$(grep -nF -- "${!needle_var}" "${DEPLOY_LOG}" | cut -d: -f1 | paste -sd ' ' -)"
    echo "FAIL: the destroy log names a secret-derived name in plaintext: \${${needle_var}} on log line(s) ${HIT_LINES} (go-to-k/cdkd#3869)" >&2
    exit 1
  fi
done
echo "    OK: the destroy log withholds SecretQueue's name and SecretPolicy's path"
if ! grep -qF "Deleted Schedule SecretSchedule (found by its recorded creation date)" "${DEPLOY_LOG}"; then
  echo "FAIL: the destroy log has no 'Deleted Schedule SecretSchedule (found by its recorded creation date)' line (go-to-k/cdkd#4275)" >&2
  log_tail
  exit 1
fi
echo "    OK: SecretSchedule was deleted by its recorded creation date"
if ! grep -qF "Deleted Schedule PlainTargetSchedule (found by its recorded creation date)" "${DEPLOY_LOG}"; then
  echo "FAIL: the destroy log has no 'Deleted Schedule PlainTargetSchedule (found by its recorded creation date)' line: the full identity (date, target, role) did not match (go-to-k/cdkd#4275)" >&2
  log_tail
  exit 1
fi
echo "    OK: PlainTargetSchedule was deleted by its recorded identity"

# SQS refuses to re-create a queue name deleted under 60 seconds ago (QueueDeletedRecently).
wait_queue_name_cooldown() {
  if [ -n "${QUEUE_DELETED_AT:-}" ]; then
    local left=$((QUEUE_DELETED_AT + 65 - $(date +%s)))
    if [ "${left}" -gt 0 ]; then sleep "${left}"; fi
  fi
}

orphan_deploy_failing() {
  local kind="${1:-repo}" lid="SecretOrphanRepo"
  [ "${kind}" = "stream" ] && lid="SecretOrphanStream"
  ORPHAN_DEPLOYED=1
  wait_queue_name_cooldown
  set +e
  if [ "${kind}" = "stream" ]; then
    SDIN_ORPHAN_STREAM=true node "${LOCAL_DIST}" deploy "${ORPHAN_STACK}" --state-bucket "${STATE_BUCKET}" \
      --region "${REGION}" --yes --no-rollback > "${ORPHAN_LOG}" 2>&1
  else
    node "${LOCAL_DIST}" deploy "${ORPHAN_STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
      --yes --no-rollback > "${ORPHAN_LOG}" 2>&1
  fi
  ORPHAN_DEPLOY_RC=$?
  set -e
  if [ "${ORPHAN_DEPLOY_RC}" -eq 0 ]; then
    echo "FAIL: premise: the orphan stack's deploy exited 0; AWS accepted the ${kind}'s invalid follow-up" >&2
    tail -40 "${ORPHAN_LOG}" >&2
    exit 1
  fi
  if [ "${kind}" = "stream" ]; then
    if ! aws kinesis describe-stream-summary --region "${REGION}" --stream-name "${STREAM_NAME}" >/dev/null; then
      echo "FAIL: premise: the failed deploy left no stream ${STREAM_NAME} (Kinesis refused the create itself?)" >&2
      tail -40 "${ORPHAN_LOG}" >&2
      exit 1
    fi
  elif ! aws ecr describe-repositories --region "${REGION}" --repository-names "${REPO_NAME}" >/dev/null; then
    echo "FAIL: premise: the failed deploy left no repository ${REPO_NAME} (ECR refused the create itself?)" >&2
    tail -40 "${ORPHAN_LOG}" >&2
    exit 1
  fi
  # `|| echo` lets a missing or unparseable journal reach the FAIL below instead of ending the run
  # silently.
  ORPHAN_PROVEN="$(aws s3 cp "s3://${STATE_BUCKET}/${ORPHAN_JOURNAL_KEY}" - \
    | jq -r --arg lid "${lid}" '[.segments[].failedOperations[]? | select(.logicalId == $lid and .physicalIdRecoveredFromError == true)] | length' 2>&1 \
    || echo "unreadable journal")"
  if [ "${ORPHAN_PROVEN}" != "1" ]; then
    echo "FAIL: premise: the journal holds ${ORPHAN_PROVEN} proven ${lid} orphan(s), expected 1" >&2
    tail -40 "${ORPHAN_LOG}" >&2
    exit 1
  fi
  echo "    OK: the failed deploy journaled the ${kind} as a proven orphan"
}

assert_rollback_queue_deleted() { # usage: assert_rollback_queue_deleted <which>
  if ! grep -qF -- "Deleting SQS queue SecretRollbackQueue: " "${ORPHAN_LOG}"; then
    echo "FAIL: premise: the $1 log has no 'Deleting SQS queue SecretRollbackQueue: ' line (the completed CREATE was not reverted, the --verbose debug stream is missing, or the wording drifted)" >&2
    tail -60 "${ORPHAN_LOG}" >&2
    exit 1
  fi
  if grep -qF -- "${RB_QUEUE_NAME}" "${ORPHAN_LOG}"; then
    HIT_LINES="$(grep -nF -- "${RB_QUEUE_NAME}" "${ORPHAN_LOG}" | cut -d: -f1 | paste -sd ' ' -)"
    echo "FAIL: the $1 log names the secret-derived queue name of the completed CREATE in plaintext on log line(s) ${HIT_LINES} (go-to-k/cdkd#3869)" >&2
    exit 1
  fi
  local gone=0 attempt
  for attempt in 1 2 3 4 5 6 7 8 9 10 11 12 13 14; do
    if gone_probe aws sqs get-queue-url --region "${REGION}" --queue-name "${RB_QUEUE_NAME}"; then
      gone=1
      break
    fi
    [ "${attempt}" = 14 ] || sleep 5
  done
  if [ "${gone}" != "1" ]; then
    echo "FAIL: queue ${RB_QUEUE_NAME} still exists 65s after the $1" >&2
    exit 1
  fi
  QUEUE_DELETED_AT="$(date +%s)"
}

echo "==> Step 6b: a failed-CREATE orphan named from the secret, deleted by a destroy from the journal"
orphan_deploy_failing stream
set +e
SDIN_ORPHAN_STREAM=true node "${LOCAL_DIST}" destroy "${ORPHAN_STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --force --verbose > "${ORPHAN_LOG}" 2>&1
ORPHAN_DESTROY_RC=$?
set -e
if [ "${ORPHAN_DESTROY_RC}" -ne 0 ]; then
  echo "FAIL: the orphan stack's destroy exited ${ORPHAN_DESTROY_RC}" >&2
  tail -60 "${ORPHAN_LOG}" >&2
  exit 1
fi
if ! grep -qF -- "Deleting Kinesis stream SecretOrphanStream: " "${ORPHAN_LOG}"; then
  echo "FAIL: premise: the destroy log has no 'Deleting Kinesis stream SecretOrphanStream: ' line (the --verbose debug stream is missing, the orphan was not deleted, or the wording drifted)" >&2
  tail -60 "${ORPHAN_LOG}" >&2
  exit 1
fi
if grep -qF -- "${STREAM_NAME}" "${ORPHAN_LOG}"; then
  HIT_LINES="$(grep -nF -- "${STREAM_NAME}" "${ORPHAN_LOG}" | cut -d: -f1 | paste -sd ' ' -)"
  echo "FAIL: the orphan stack's destroy log names the secret-derived stream name in plaintext on log line(s) ${HIT_LINES} (go-to-k/cdkd#3869)" >&2
  exit 1
fi
# DeleteStream is asynchronous: the stream sits in DELETING first.
for _i in $(seq 1 30); do
  gone_probe aws kinesis describe-stream-summary --region "${REGION}" --stream-name "${STREAM_NAME}" && break
  sleep 5
done
assert_gone "orphan stream ${STREAM_NAME} still exists after destroy" \
  aws kinesis describe-stream-summary --region "${REGION}" --stream-name "${STREAM_NAME}"
for key in "${ORPHAN_STATE_KEY}" "${ORPHAN_JOURNAL_KEY}"; do
  assert_gone "${key} still exists after the orphan stack's destroy" \
    aws s3api head-object --bucket "${STATE_BUCKET}" --key "${key}"
done
QUEUE_DELETED_AT="$(date +%s)"
echo "    OK: the journaled orphan was deleted, and the destroy log withholds its name"

echo "==> Step 6c: the same orphan, kept by a plain cdkd rollback from the journal"
orphan_deploy_failing
aws ecr delete-repository --region "${REGION}" --repository-name "${REPO_NAME}" --force >/dev/null
assert_gone "orphan repository ${REPO_NAME} still exists after the fixture deleted it" \
  aws ecr describe-repositories --region "${REGION}" --repository-names "${REPO_NAME}"
# The repository's `createdAt` identity is whole seconds: a re-create in the same second would
# match.
sleep 2
aws ecr create-repository --region "${REGION}" --repository-name "${REPO_NAME}" >/dev/null
set +e
node "${LOCAL_DIST}" rollback "${ORPHAN_STACK}" --state-bucket "${STATE_BUCKET}" \
  --stack-region "${REGION}" --force --verbose > "${ORPHAN_LOG}" 2>&1
ORPHAN_ROLLBACK_RC=$?
set -e
if [ "${ORPHAN_ROLLBACK_RC}" -ne 2 ]; then
  echo "FAIL: the orphan stack's rollback exited ${ORPHAN_ROLLBACK_RC} (expected 2: the re-created repository is kept)" >&2
  tail -60 "${ORPHAN_LOG}" >&2
  exit 1
fi
if ! grep -q -- "Skipping failed CREATE of SecretOrphanRepo.*its identity differs from the one the failed deploy recorded" "${ORPHAN_LOG}"; then
  echo "FAIL: premise: the rollback log has no warning keeping SecretOrphanRepo (the orphan was deleted, or the wording drifted)" >&2
  tail -60 "${ORPHAN_LOG}" >&2
  exit 1
fi
if grep -qF -- "${REPO_NAME}" "${ORPHAN_LOG}"; then
  HIT_LINES="$(grep -nF -- "${REPO_NAME}" "${ORPHAN_LOG}" | cut -d: -f1 | paste -sd ' ' -)"
  echo "FAIL: the orphan stack's rollback log names the secret-derived repository name in plaintext on log line(s) ${HIT_LINES} (go-to-k/cdkd#3869)" >&2
  exit 1
fi
if ! aws ecr describe-repositories --region "${REGION}" --repository-names "${REPO_NAME}" >/dev/null; then
  echo "FAIL: orphan repository ${REPO_NAME} is gone after the rollback that warned it was kept" >&2
  exit 1
fi
# The failed repository read the queue, and an identity that differs does not prove its copy gone
# for every type, so the rollback keeps the queue in state for the destroy.
if grep -qF -- "Deleting SQS queue SecretRollbackQueue: " "${ORPHAN_LOG}"; then
  echo "FAIL: the rollback deleted SecretRollbackQueue, which the failed repository's copy may still use" >&2
  exit 1
fi
if grep -qF -- "${RB_QUEUE_NAME}" "${ORPHAN_LOG}"; then
  HIT_LINES="$(grep -nF -- "${RB_QUEUE_NAME}" "${ORPHAN_LOG}" | cut -d: -f1 | paste -sd ' ' -)"
  echo "FAIL: the rollback log names the kept queue's secret-derived name in plaintext on log line(s) ${HIT_LINES} (go-to-k/cdkd#3869)" >&2
  exit 1
fi
assert_gone "${ORPHAN_JOURNAL_KEY} still exists after the orphan stack's rollback" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${ORPHAN_JOURNAL_KEY}"
KEPT_IDS="$(aws s3 cp "s3://${STATE_BUCKET}/${ORPHAN_STATE_KEY}" - | jq -r '.resources | keys | join(" ")' 2>&1 \
  || echo "unreadable state")"
if [ "${KEPT_IDS}" != "SecretRollbackQueue" ]; then
  echo "FAIL: the state after the rollback records '${KEPT_IDS}', expected only SecretRollbackQueue" >&2
  exit 1
fi
if ! aws sqs get-queue-url --region "${REGION}" --queue-name "${RB_QUEUE_NAME}" >/dev/null; then
  echo "FAIL: queue ${RB_QUEUE_NAME} is gone after the rollback that kept it in state" >&2
  exit 1
fi
set +e
node "${LOCAL_DIST}" destroy "${ORPHAN_STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --force --verbose > "${ORPHAN_LOG}" 2>&1
ORPHAN_DESTROY_RC=$?
set -e
if [ "${ORPHAN_DESTROY_RC}" -ne 0 ]; then
  echo "FAIL: the destroy after the rollback exited ${ORPHAN_DESTROY_RC}" >&2
  tail -60 "${ORPHAN_LOG}" >&2
  exit 1
fi
assert_rollback_queue_deleted "destroy after the rollback"
if grep -qF -- "${REPO_NAME}" "${ORPHAN_LOG}"; then
  HIT_LINES="$(grep -nF -- "${REPO_NAME}" "${ORPHAN_LOG}" | cut -d: -f1 | paste -sd ' ' -)"
  echo "FAIL: the destroy log names the secret-derived repository name in plaintext on log line(s) ${HIT_LINES} (go-to-k/cdkd#3869)" >&2
  exit 1
fi
assert_gone "${ORPHAN_STATE_KEY} still exists after the destroy that follows the rollback" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${ORPHAN_STATE_KEY}"
if ! aws ecr describe-repositories --region "${REGION}" --repository-names "${REPO_NAME}" >/dev/null; then
  echo "FAIL: the destroy after the rollback deleted repository ${REPO_NAME}, which cdkd did not create" >&2
  exit 1
fi
aws ecr delete-repository --region "${REGION}" --repository-name "${REPO_NAME}" --force >/dev/null
assert_gone "orphan repository ${REPO_NAME} still exists after the fixture deleted it" \
  aws ecr describe-repositories --region "${REGION}" --repository-names "${REPO_NAME}"
echo "    OK: the rollback kept the re-created repository and the queue, the destroy deleted the queue, and the logs withhold both names"

echo "==> Step 6d: the same failed deploy WITHOUT --no-rollback: the automatic rollback deletes the orphan"
# State and journal are not asserted gone: the automatic rollback never deletes state.json.
wait_queue_name_cooldown
set +e
node "${LOCAL_DIST}" deploy "${ORPHAN_STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --yes --verbose > "${ORPHAN_LOG}" 2>&1
ORPHAN_AUTO_RC=$?
set -e
if [ "${ORPHAN_AUTO_RC}" -eq 0 ]; then
  echo "FAIL: premise: the orphan stack's deploy exited 0; ECR accepted the invalid lifecycle policy" >&2
  tail -60 "${ORPHAN_LOG}" >&2
  exit 1
fi
if ! grep -qF -- "Deleting ECR Repository SecretOrphanRepo: " "${ORPHAN_LOG}"; then
  echo "FAIL: premise: the deploy log has no 'Deleting ECR Repository SecretOrphanRepo: ' line (the automatic rollback did not delete the orphan, the --verbose debug stream is missing, or the wording drifted)" >&2
  tail -60 "${ORPHAN_LOG}" >&2
  exit 1
fi
if grep -qF -- "${REPO_NAME}" "${ORPHAN_LOG}"; then
  HIT_LINES="$(grep -nF -- "${REPO_NAME}" "${ORPHAN_LOG}" | cut -d: -f1 | paste -sd ' ' -)"
  echo "FAIL: the failed deploy's log (its automatic rollback included) names the secret-derived repository name in plaintext on log line(s) ${HIT_LINES} (go-to-k/cdkd#3869)" >&2
  exit 1
fi
assert_gone "orphan repository ${REPO_NAME} still exists after the automatic rollback" \
  aws ecr describe-repositories --region "${REGION}" --repository-names "${REPO_NAME}"
assert_rollback_queue_deleted "automatic rollback"
echo "    OK: the automatic rollback deleted the orphan and the completed CREATE, and the deploy log withholds both names"

echo "==> Step 7: remove the secret; assert 0 orphans"
aws secretsmanager delete-secret --region "${REGION}" --secret-id "${SDIN_SECRET_NAME}" \
  --force-delete-without-recovery >/dev/null
SEEDED_SECRET=0

assert_gone "state file still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
assert_gone "QueueReaderChild's state file still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${CHILD_STATE_KEY}"
assert_gone "QueueReaderChild's SSM parameter ${CHILD_PARAM_NAME} still exists after destroy" \
  aws ssm get-parameter --region "${REGION}" --name "${CHILD_PARAM_NAME}"
assert_gone "AssembledQueueReader's SSM parameter ${AQ_PARAM_NAME} still exists after destroy" \
  aws ssm get-parameter --region "${REGION}" --name "${AQ_PARAM_NAME}"
assert_gone "AssembledNameQueue still exists after destroy" \
  aws sqs get-queue-url --region "${REGION}" --queue-name "${AQ_QUEUE_NAME}"
assert_gone "AssembledNameQueue's replacement still exists after destroy" \
  aws sqs get-queue-url --region "${REGION}" --queue-name "${AQ_QUEUE_NAME_2}"
assert_gone "AqTopic still exists after destroy" \
  aws sns get-topic-attributes --region "${REGION}" --topic-arn "${AQ_TOPIC_ARN}"
assert_gone "PromoChild's state file still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${PROMO_CHILD_STATE_KEY}"
for promo_param in "${SDIN_PH_PARAM_NAME}" "${SDIN_PI_PARAM_NAME}" "${SDIN_PJ_PRODUCER_NAME}" "${SDIN_PJ_READER_NAME}"; do
  assert_gone "SSM parameter ${promo_param} (go-to-k/cdkd#4852 steps) still exists after destroy" \
    aws ssm get-parameter --region "${REGION}" --name "${promo_param}"
done
assert_gone "PromoQueue's replacement still exists after destroy" \
  aws sqs get-queue-url --region "${REGION}" --queue-name "${PQ_NAME_2}"
assert_gone "NestQueue's replacement still exists after destroy" \
  aws sqs get-queue-url --region "${REGION}" --queue-name "${NQ_NAME_2}"
assert_gone "API ${API_ID} still exists after destroy" \
  aws apigatewayv2 get-api --region "${REGION}" --api-id "${API_ID}"
assert_gone "managed policy ${POLICY_ARN} still exists after destroy" \
  aws iam get-policy --policy-arn "${POLICY_ARN}"
assert_gone "GraphQL API ${GQL_API_ID} still exists after destroy" \
  aws appsync get-graphql-api --region "${REGION}" --api-id "${GQL_API_ID}"
assert_gone "schedule ${SCHEDULE_NAME} still exists after destroy" \
  aws scheduler get-schedule --region "${REGION}" --name "${SCHEDULE_NAME}" --group-name "${GROUP_NAME}"
assert_gone "schedule group ${GROUP_NAME} still exists after destroy" \
  aws scheduler get-schedule-group --region "${REGION}" --name "${GROUP_NAME}"
assert_gone "schedule role ${SCHEDULE_ROLE} still exists after destroy" \
  aws iam get-role --role-name "${SCHEDULE_ROLE}"
assert_gone "schedule ${PLAIN_SCHEDULE_NAME} still exists after destroy" \
  aws scheduler get-schedule --region "${REGION}" --name "${PLAIN_SCHEDULE_NAME}" --group-name "${GROUP_NAME}"
assert_gone "schedule role ${PLAIN_SCHEDULE_ROLE} still exists after destroy" \
  aws iam get-role --role-name "${PLAIN_SCHEDULE_ROLE}"
# describe-log-groups does not error for a missing group, so capture the exact-name match instead
# of gone_probe.
LEFTOVER_LOG_GROUP="$(aws logs describe-log-groups --region "${REGION}" \
  --log-group-name-prefix "${FILTER_LOG_GROUP}" \
  --query "logGroups[?logGroupName=='${FILTER_LOG_GROUP}'].logGroupName" --output text)"
if [ -n "${LEFTOVER_LOG_GROUP}" ] && [ "${LEFTOVER_LOG_GROUP}" != "None" ]; then
  echo "FAIL: log group ${FILTER_LOG_GROUP} (and its metric filter) still exists after destroy" >&2
  exit 1
fi
LEFTOVER_SECRET_GROUP="$(aws logs describe-log-groups --region "${REGION}" \
  --log-group-name-prefix "${LOG_GROUP_NAME}" \
  --query "logGroups[?logGroupName=='${LOG_GROUP_NAME}'].logGroupName" --output text)"
if [ -n "${LEFTOVER_SECRET_GROUP}" ] && [ "${LEFTOVER_SECRET_GROUP}" != "None" ]; then
  echo "FAIL: log group \${LOG_GROUP_NAME} (SecretNamedGroup, and MovingFilter in it) still exists after destroy" >&2
  exit 1
fi
# SQS may answer for a deleted queue for up to 60 seconds.
for q in "${QUEUE_URL}" "${PLAIN_TARGET_QUEUE_URL}"; do
  QUEUE_GONE=0
  for attempt in 1 2 3 4 5 6 7 8 9 10 11 12 13 14; do
    if gone_probe aws sqs get-queue-attributes --region "${REGION}" --queue-url "${q}" \
      --attribute-names QueueArn; then
      QUEUE_GONE=1
      break
    fi
    [ "${attempt}" = 14 ] || sleep 5
  done
  if [ "${QUEUE_GONE}" != "1" ]; then
    echo "FAIL: queue ${q} still exists 65s after destroy" >&2
    exit 1
  fi
done
# ECS describe calls report a deleted service or cluster as INACTIVE rather than erroring, so
# check the status.
SERVICE_STATUS="$(aws ecs describe-services --region "${REGION}" --cluster "${CLUSTER_ID}" \
  --services "${SERVICE_ARN}" --query 'services[0].status' --output text)"
if [ "${SERVICE_STATUS}" != "None" ] && [ "${SERVICE_STATUS}" != "INACTIVE" ] && [ "${SERVICE_STATUS}" != "DRAINING" ]; then
  echo "FAIL: service status after destroy is '${SERVICE_STATUS}', expected gone/DRAINING/INACTIVE" >&2
  exit 1
fi
CLUSTER_STATUS="$(aws ecs describe-clusters --region "${REGION}" --clusters "${CLUSTER_ID}" \
  --query 'clusters[0].status' --output text)"
if [ "${CLUSTER_STATUS}" != "None" ] && [ "${CLUSTER_STATUS}" != "INACTIVE" ]; then
  echo "FAIL: cluster status after destroy is '${CLUSTER_STATUS}', expected gone/INACTIVE" >&2
  exit 1
fi
# A deregistered task definition stays describable, so check its status.
TASK_DEF_STATUS="$(aws ecs describe-task-definition --region "${REGION}" \
  --task-definition "${TASK_DEF_ARN}" --query 'taskDefinition.status' --output text)"
if [ "${TASK_DEF_STATUS}" = "ACTIVE" ]; then
  echo "FAIL: task definition ${TASK_DEF_ARN} is still ACTIVE after destroy" >&2
  exit 1
fi
echo "    OK: 0 orphans (state, API with both stages, ECS service, cluster and task definition, managed policy, GraphQL API with its data source, queue, both log groups with their metric filters, both schedules with their group, roles and the second target queue)"

trap - EXIT INT TERM
rm -f "${DEPLOY_LOG}" "${ORPHAN_LOG}" "${NO_LOG}" 2>/dev/null || true

echo "==> Step 8: sweep every object version under both stacks' and the nested child's state prefixes"
# Sweep `all` here: `noncurrent` would leave the delete marker behind.
s3_purge_prefix_versions "${STATE_BUCKET}" "${PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${PREFIX}" "stack state teardown"
s3_purge_prefix_versions "${STATE_BUCKET}" "${ORPHAN_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${ORPHAN_PREFIX}" "orphan stack state teardown"
s3_purge_prefix_versions "${STATE_BUCKET}" "${CHILD_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${CHILD_PREFIX}" "QueueReaderChild state teardown"
s3_purge_prefix_versions "${STATE_BUCKET}" "${PROMO_CHILD_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${PROMO_CHILD_PREFIX}" "PromoChild state teardown"
s3_purge_prefix_versions "${STATE_BUCKET}" "${NO_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${NO_PREFIX}" "step 1b stack state teardown"
s3_purge_prefix_versions "${STATE_BUCKET}" "${NO_CHILD_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${NO_CHILD_PREFIX}" "step 1b RoleChild state teardown"
echo ""
echo "[verify] PASS - an in-place update of a Stage, an ECS Service, a managed policy, a GraphQL API, a data source, a Cloud Control-routed metric filter and a schedule whose immutable values come from a secret succeeded, in place, and destroy was clean"
