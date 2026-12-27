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
. ../s3-versions.sh
. ../cr-log-groups.sh

STACK="CdkdSsmTypedParameterNotFoundExample"
REGION="${AWS_REGION:-us-east-1}"
WRITER="CdkdSsmTypedParameterNotFoundWriter"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
WRITER_STATE_KEY="cdkd/${WRITER}/${REGION}/state.json"
WRITER_STATE_PREFIX="$(s3_stack_prefix "${WRITER}" "${REGION}")"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
# Must match PARAMETER_PATH in lib/ssm-typed-parameter-not-found-stack.ts.
PARAM_PATH="/cdkd-integ-6380/topic-display-name"
PARAM_VALUE="cdkd-6380-display-name"
DYNAMIC_PATH="/cdkd-integ-8904/missing"
# Must match MISSING_DEFAULT_PATH in lib/ssm-typed-parameter-not-found-stack.ts.
MISSING_DEFAULT_PATH="/cdkd-integ-9468/missing-default"
DEPLOY_LOG=""
CHILD_STATE_PREFIX=""

LOCAL_DIST="${PWD}/../../../dist/cli.js"

topics_of_stack() {
  local out
  out="$(aws sns list-topics --region "${REGION}" --query 'Topics[].TopicArn' --output text)" || return 1
  tr '\t' '\n' <<<"${out}" | grep ":${STACK}-" || true
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -x "${LOCAL_DIST}" ]; then
    for s in "${STACK}" "${WRITER}"; do
      node "${LOCAL_DIST}" state destroy "${s}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
    done
    # The writer's Lambda and role are known only to its state: keep that when its destroy failed.
    if [ -n "${STATE_BUCKET:-}" ] &&
      aws s3api head-object --bucket "${STATE_BUCKET}" --key "${WRITER_STATE_KEY}" >/dev/null 2>&1; then
      echo "    WARN: ${WRITER} was not destroyed; its state is kept at ${WRITER_STATE_KEY}, maybe with a lock.json that expires in 30 minutes" >&2
    fi
  fi
  case "${STACK}" in
    CdkdSsmTypedParameterNotFound?*)
      for t in $(aws sns list-topics --region "${REGION}" --query 'Topics[].TopicArn' --output text 2>/dev/null | tr '\t' '\n' | grep ":${STACK}-"); do
        aws sns delete-topic --topic-arn "${t}" --region "${REGION}" >/dev/null 2>&1 || true
      done
      ;;
    *) echo "    WARN: teardown sweep refused a stack scope outside CdkdSsmTypedParameterNotFound*: '${STACK:-<empty>}'" >&2 ;;
  esac
  aws ssm delete-parameter --name "${PARAM_PATH}" --region "${REGION}" >/dev/null 2>&1 || true
  sweep_stack_lambda_log_groups "${WRITER}" "${REGION}"
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
    s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX:-}" noncurrent || true
    s3_purge_prefix_versions "${STATE_BUCKET}" "${WRITER_STATE_PREFIX:-}" noncurrent || true
    if [ -n "${CHILD_STATE_PREFIX:-}" ]; then
      s3_purge_prefix_versions "${STATE_BUCKET}" "${CHILD_STATE_PREFIX}" noncurrent || true
    fi
  fi
  if [ -n "${DEPLOY_LOG:-}" ]; then
    rm -f "${DEPLOY_LOG}"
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
assert_gone "premise: ${PARAM_PATH} still exists before the run" aws ssm get-parameter --name "${PARAM_PATH}" --region "${REGION}"

echo "==> Phase 1: deploy with ${PARAM_PATH} absent (must fail, naming it)"
DEPLOY_LOG="$(mktemp)"
set +e
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${DEPLOY_LOG}" 2>&1
RC=$?
set -e
cat "${DEPLOY_LOG}"
if [ "${RC}" -eq 0 ]; then
  echo "FAIL: the deploy succeeded with ${PARAM_PATH} absent" >&2
  exit 1
fi
if ! grep -q "Failed: stack:${STACK}:" "${DEPLOY_LOG}"; then
  echo "FAIL: the deploy failed without cdkd's 'Failed: stack:${STACK}:' line" >&2
  exit 1
fi
if ! grep -qF "SSM parameter ${PARAM_PATH} (the value of template parameter " "${DEPLOY_LOG}"; then
  echo "FAIL: the failure does not name ${PARAM_PATH} and its template parameter (#6380)" >&2
  exit 1
fi
if ! grep -qF "was not found in region ${REGION}." "${DEPLOY_LOG}"; then
  echo "FAIL: the failure does not name the region ${REGION} (#6380)" >&2
  exit 1
fi
if grep -q 'UnknownError' "${DEPLOY_LOG}"; then
  echo "FAIL: the failure still prints the SDK's UnknownError placeholder (#6380)" >&2
  exit 1
fi
echo "    OK: the failure names ${PARAM_PATH}, its template parameter and ${REGION}"
assert_gone "a state file was written by the failed deploy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
TOPICS="$(topics_of_stack)" || { echo "FAIL: sns list-topics failed; cannot tell whether a topic was created" >&2; exit 1; }
if [ -n "${TOPICS}" ]; then
  echo "FAIL: the failed deploy created a topic: ${TOPICS}" >&2
  exit 1
fi
echo "    OK: nothing was created and no state was written"

assert_diff_blocks() { # usage: assert_diff_blocks <phase>
  local rc=0 out
  out="$(node "${LOCAL_DIST}" diff "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)" || rc=$?
  if [ "${rc}" -ne 3 ] || ! grep -qF "SSM parameter ${PARAM_PATH} (the value of template parameter " <<<"${out}"; then
    echo "${out}" >&2
    echo "FAIL: $1: cdkd diff exited ${rc}, not 3 naming ${PARAM_PATH}, although cdkd deploy refuses (#8903)" >&2
    exit 1
  fi
  echo "    OK: $1: cdkd diff exits 3 naming ${PARAM_PATH}"
}

echo "==> Phase 1b: cdkd diff blocks on what the deploy just refused"
assert_diff_blocks "Phase 1b (never deployed)"

for MODE in parameter custom; do
  echo "==> Phase 1c (${MODE}): a stack the same run deploys first writes ${PARAM_PATH}: diff warns, deploy succeeds"
  RC=0
  CDKD_TEST_WRITER="${MODE}" node "${LOCAL_DIST}" diff "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${DEPLOY_LOG}" 2>&1 || RC=$?
  if [ "${RC}" -ne 0 ] || ! grep -qF "writes it first: SSM parameter ${PARAM_PATH} " "${DEPLOY_LOG}"; then
    cat "${DEPLOY_LOG}" >&2
    echo "FAIL: Phase 1c (${MODE}): cdkd diff exited ${RC}, not 0 with a warning naming ${PARAM_PATH} (#8903, #8912)" >&2
    exit 1
  fi
  CDKD_TEST_WRITER="${MODE}" node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
  echo "    OK: cdkd diff exits 0 with a warning, and the deploy it previews succeeds"
  WRITER_STATE="$(aws s3 cp "s3://${STATE_BUCKET}/${WRITER_STATE_KEY}" -)"
  FUNCTION="$(jq -r '[.resources[] | select(.resourceType == "AWS::Lambda::Function") | .physicalId][0] // empty' <<<"${WRITER_STATE}")"
  ROLE="$(jq -r '[.resources[] | select(.resourceType == "AWS::IAM::Role") | .physicalId][0] // empty' <<<"${WRITER_STATE}")"
  if [ "${MODE}" = custom ] && { [ -z "${FUNCTION}" ] || [ -z "${ROLE}" ]; }; then
    echo "FAIL: Phase 1c (custom): the writer's state names no Lambda function or role" >&2
    exit 1
  fi
  for s in "${STACK}" "${WRITER}"; do
    CDKD_TEST_WRITER="${MODE}" node "${LOCAL_DIST}" destroy "${s}" \
      --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
  done
  assert_gone "Phase 1c (${MODE}): ${WRITER_STATE_KEY} still exists" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${WRITER_STATE_KEY}"
  assert_gone "Phase 1c (${MODE}): ${STATE_KEY} still exists" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
  assert_gone "Phase 1c (${MODE}): ${PARAM_PATH} still exists" aws ssm get-parameter --name "${PARAM_PATH}" --region "${REGION}"
  if [ "${MODE}" = custom ]; then
    assert_gone "Phase 1c (custom): function ${FUNCTION} still exists" aws lambda get-function --function-name "${FUNCTION}" --region "${REGION}"
    assert_gone "Phase 1c (custom): role ${ROLE} still exists" aws iam get-role --role-name "${ROLE}"
  fi
  # SSM asks for 30 seconds between deleting a parameter and creating one of the same name.
  sleep 30
done
sweep_stack_lambda_log_groups "${WRITER}" "${REGION}"

echo "==> Phase 2: create ${PARAM_PATH} and deploy"
aws ssm put-parameter --name "${PARAM_PATH}" --value "${PARAM_VALUE}" --type String \
  --region "${REGION}" >/dev/null
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
TOPIC_ARN="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '.outputs.TopicArn // empty')"
if [ -z "${TOPIC_ARN}" ]; then
  echo "FAIL: no TopicArn output recorded after the deploy" >&2
  exit 1
fi
DISPLAY_NAME="$(aws sns get-topic-attributes --topic-arn "${TOPIC_ARN}" --region "${REGION}" \
  --query 'Attributes.DisplayName' --output text)"
if [ "${DISPLAY_NAME}" != "${PARAM_VALUE}" ]; then
  echo "FAIL: the topic's DisplayName is '${DISPLAY_NAME}', not the parameter's value '${PARAM_VALUE}'" >&2
  exit 1
fi
echo "    OK: the topic's DisplayName is ${PARAM_VALUE}"

echo "==> Phase 2b: cdkd diff is clean while ${PARAM_PATH} exists, and blocks once it is gone"
node "${LOCAL_DIST}" diff "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --fail
aws ssm delete-parameter --name "${PARAM_PATH}" --region "${REGION}" >/dev/null
assert_gone "Phase 2b: ${PARAM_PATH} still exists" aws ssm get-parameter --name "${PARAM_PATH}" --region "${REGION}"
assert_diff_blocks "Phase 2b (deployed)"
sleep 30
aws ssm put-parameter --name "${PARAM_PATH}" --value "${PARAM_VALUE}" --type String \
  --region "${REGION}" >/dev/null

echo "==> Phase 2c: a missing {{resolve:...}} reference fails the deploy, naming itself (#8904)"
for MODE in ssm secretsmanager; do
  RC=0
  CDKD_TEST_REFERENCE="${MODE}" node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${DEPLOY_LOG}" 2>&1 || RC=$?
  if [ "${RC}" -eq 0 ]; then
    cat "${DEPLOY_LOG}" >&2
    echo "FAIL: ${MODE}: the deploy succeeded with ${DYNAMIC_PATH} absent" >&2
    exit 1
  fi
  if ! grep -qF "'${DYNAMIC_PATH}'" "${DEPLOY_LOG}" || ! grep -qF "missing in region ${REGION}" "${DEPLOY_LOG}" ||
    grep -q 'UnknownError' "${DEPLOY_LOG}"; then
    cat "${DEPLOY_LOG}" >&2
    echo "FAIL: ${MODE}: the failure does not name ${DYNAMIC_PATH} and ${REGION} (#8904)" >&2
    exit 1
  fi
  echo "    OK: ${MODE}: the failure names ${DYNAMIC_PATH} and ${REGION}"
done

echo "==> Phase 2d: a parent passes ${PARAM_PATH} to a nested stack's SSM-typed parameter (#9468)"
assert_gone "premise: ${MISSING_DEFAULT_PATH} exists" aws ssm get-parameter --name "${MISSING_DEFAULT_PATH}" --region "${REGION}"
CDKD_TEST_SUPPLIED=1 node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
CHILD_TOPIC_ARN="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '.outputs.ChildTopicArn // empty')"
if [ -z "${CHILD_TOPIC_ARN}" ]; then
  echo "FAIL: Phase 2d: no ChildTopicArn output recorded after the deploy" >&2
  exit 1
fi
CHILD_DISPLAY_NAME="$(aws sns get-topic-attributes --topic-arn "${CHILD_TOPIC_ARN}" --region "${REGION}" \
  --query 'Attributes.DisplayName' --output text)"
if [ "${CHILD_DISPLAY_NAME}" != "${PARAM_VALUE}" ]; then
  echo "FAIL: Phase 2d: the child topic's DisplayName is '${CHILD_DISPLAY_NAME}', not the value '${PARAM_VALUE}' stored at the key the parent passed (#9468)" >&2
  exit 1
fi
echo "    OK: the child topic's DisplayName is ${PARAM_VALUE}, read from the key the parent passed"
CDKD_TEST_SUPPLIED=1 node "${LOCAL_DIST}" diff "${STACK}" --recursive --state-bucket "${STATE_BUCKET}" --region "${REGION}" --fail
echo "    OK: cdkd diff --recursive shows no change for the child"

echo "==> Phase 2e: a child an earlier cdkd deployed with the key text is corrected by an unchanged redeploy (#9468)"
CHILD_STATE_KEY="$(aws s3 ls "s3://${STATE_BUCKET}/cdkd/${STACK}~" --recursive | awk '{print $4}' | grep "/${REGION}/state.json$" | head -1)"
[ -n "${CHILD_STATE_KEY}" ] || { echo "FAIL: Phase 2e: no child state under cdkd/${STACK}~" >&2; exit 1; }
CHILD_STATE_PREFIX="${CHILD_STATE_KEY%state.json}"
PLANT_DIR="$(mktemp -d)"
# Through files, never a pipe into `aws s3 cp -`: a failed edit would upload an empty object.
aws s3 cp "s3://${STATE_BUCKET}/${CHILD_STATE_KEY}" "${PLANT_DIR}/in.json" >/dev/null
jq --arg key "${PARAM_PATH}" '(.resources[] | select(.resourceType == "AWS::SNS::Topic") | .properties.DisplayName) = $key' \
  "${PLANT_DIR}/in.json" >"${PLANT_DIR}/out.json"
[ "$(jq -r '[.resources[] | select(.resourceType == "AWS::SNS::Topic") | .properties.DisplayName][0]' "${PLANT_DIR}/out.json")" = "${PARAM_PATH}" ] ||
  { echo "FAIL: Phase 2e: the planted child state does not hold the key text" >&2; exit 1; }
aws s3 cp "${PLANT_DIR}/out.json" "s3://${STATE_BUCKET}/${CHILD_STATE_KEY}" >/dev/null
rm -rf "${PLANT_DIR}"
aws sns set-topic-attributes --topic-arn "${CHILD_TOPIC_ARN}" --attribute-name DisplayName \
  --attribute-value "${PARAM_PATH}" --region "${REGION}"
CDKD_TEST_SUPPLIED=1 node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${DEPLOY_LOG}" 2>&1 || { cat "${DEPLOY_LOG}" >&2; exit 1; }
cat "${DEPLOY_LOG}"
if ! grep -qF "or the key of an SSM-typed parameter, that an earlier cdkd sent" "${DEPLOY_LOG}"; then
  echo "FAIL: Phase 2e: the deploy did not say it runs the child to correct the key text (#9468)" >&2
  exit 1
fi
CHILD_DISPLAY_NAME="$(aws sns get-topic-attributes --topic-arn "${CHILD_TOPIC_ARN}" --region "${REGION}" \
  --query 'Attributes.DisplayName' --output text)"
if [ "${CHILD_DISPLAY_NAME}" != "${PARAM_VALUE}" ]; then
  echo "FAIL: Phase 2e: the child topic's DisplayName is '${CHILD_DISPLAY_NAME}' after the unchanged redeploy, not '${PARAM_VALUE}' (#9468)" >&2
  exit 1
fi
echo "    OK: the unchanged redeploy corrected the child topic to ${PARAM_VALUE}"

echo "==> Phase 3: destroy"
CDKD_TEST_SUPPLIED=1 node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

assert_gone "topic ${TOPIC_ARN} still exists after destroy" aws sns get-topic-attributes --topic-arn "${TOPIC_ARN}" --region "${REGION}"
echo "    OK: topic is gone"
assert_gone "child topic ${CHILD_TOPIC_ARN} still exists after destroy" aws sns get-topic-attributes --topic-arn "${CHILD_TOPIC_ARN}" --region "${REGION}"
echo "    OK: child topic is gone"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
assert_gone "child state file ${CHILD_STATE_PREFIX}state.json still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${CHILD_STATE_PREFIX}state.json"
echo "    OK: cdkd state removed"

aws ssm delete-parameter --name "${PARAM_PATH}" --region "${REGION}" >/dev/null
assert_gone "${PARAM_PATH} still exists after the run" aws ssm get-parameter --name "${PARAM_PATH}" --region "${REGION}"
echo "    OK: ${PARAM_PATH} deleted"

s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "ssm-typed-parameter-not-found state teardown"
s3_purge_prefix_versions "${STATE_BUCKET}" "${WRITER_STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${WRITER_STATE_PREFIX}" "ssm-typed-parameter-not-found writer state teardown"
s3_purge_prefix_versions "${STATE_BUCKET}" "${CHILD_STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${CHILD_STATE_PREFIX}" "ssm-typed-parameter-not-found child state teardown"

echo "[verify] PASS — a missing SSM-typed template parameter fails the deploy naming its path, template parameter and region, and deploys once the path exists (#6380); cdkd diff exits 3 on it, unless the same run writes it first (#8903), under a computed name too (#8912); a missing dynamic reference names itself (#8904); a key a parent passes to a nested stack is read, and an unchanged redeploy corrects a child bound to the key text (#9468), all phases passed"
