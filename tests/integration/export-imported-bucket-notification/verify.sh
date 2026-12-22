#!/usr/bin/env bash
# The foreign rule is checked as configuration only: S3 never delivers it in this fixture.

set -euo pipefail

# The aws first-arg guard stops a shell "command not found" from matching the not-found signature
# and passing silently.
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
TEST_DIR="$(pwd)"
STACK="CdkdExportImportedBucketNotif"
REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="$(cd ../../../dist && pwd)/cli.js"
EXPORT_LOG="$(mktemp -t cdkd-export-imported-notif.XXXXXX)"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/cdkd-export-imported-notif.XXXXXX")"
. ../cr-log-groups.sh

[ -n "${STATE_BUCKET:-}" ] || { echo "FAIL: STATE_BUCKET is required" >&2; exit 1; }
[ -f "${LOCAL_DIST}" ] || { echo "FAIL: ${LOCAL_DIST} missing (run 'vp run build' first)" >&2; exit 1; }

ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
RUN_ID="$(date +%s)-$$"
BUCKET="cdkd-integ-notif-${ACCOUNT_ID}-${RUN_ID}"
export CDKD_INTEG_NOTIF_BUCKET="${BUCKET}"
FOREIGN_ID="cdkd-integ-foreign-rule"

[ -x "${TEST_DIR}/node_modules/.bin/cdk" ] || vp install
export PATH="${TEST_DIR}/node_modules/.bin:${PATH}"

state_json() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" --only-show-errors
}

notif_config() {
  local out
  out="$(aws s3api get-bucket-notification-configuration --bucket "${BUCKET}" \
    --region "${REGION}" --output json)" || return 1
  [ -n "${out}" ] || out='{}'
  printf '%s\n' "${out}"
}

rule_ids_for_prefix() { # usage: rule_ids_for_prefix <prefix>
  local cfg
  cfg="$(notif_config)" || return 1
  jq -r --arg p "$1" '(.LambdaFunctionConfigurations // [])[]
    | select(any(.Filter.Key.FilterRules[]?; (.Name | ascii_downcase) == "prefix" and .Value == $p))
    | .Id' <<<"${cfg}"
}

# S3 applies notification config with a lag and never delivers objects put meanwhile, so keep
# putting new ones.
expect_rule_delivers() { # usage: expect_rule_delivers <function name> <prefix> <tag>
  local n out
  for n in $(seq 1 12); do
    aws s3api put-object --bucket "${BUCKET}" --key "$2$3-${n}.txt" --region "${REGION}" >/dev/null
    sleep 15
    out="$(aws logs filter-log-events --log-group-name "/aws/lambda/$1" --region "${REGION}" \
      --filter-pattern "\"CDKD_NOTIF_KEY $2$3-\"" --query 'events[].message' --output text 2>&1)" || out=''
    grep -qF "CDKD_NOTIF_KEY $2$3-" <<<"${out}" && return 0
  done
  echo "[verify] FAIL: no object under $2$3- reached the function in 12 tries"
  echo "[verify] keys the function logged:"
  aws logs filter-log-events --log-group-name "/aws/lambda/$1" --region "${REGION}" \
    --filter-pattern CDKD_NOTIF_KEY --query 'events[].message' --output text 2>&1 | grep -o 'CDKD_NOTIF_KEY [^[:space:]]*' || true
  echo "[verify] the bucket's notification configuration:"
  notif_config || true
  echo "[verify] the function's resource policy:"
  aws lambda get-policy --function-name "$1" --region "${REGION}" --query Policy --output text 2>&1 || true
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
  # The custom resource's Delete reads the bucket, so delete the stack before the bucket.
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
  if aws s3api head-bucket --bucket "${BUCKET}" --region "${REGION}" >/dev/null 2>&1; then
    echo "[verify] cleanup: deleting the fixture bucket ${BUCKET}"
    aws s3 rb "s3://${BUCKET}" --force --region "${REGION}" >/dev/null 2>&1
  fi
  sweep_stack_lambda_log_groups "${STACK}" "${REGION}"
  sweep_stack_lambda_log_groups "${STACK:0:25}" "${REGION}"
  rm -f "${EXPORT_LOG}"
  rm -rf "${WORK}"
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if aws cloudformation describe-stacks --stack-name "${STACK}" --region "${REGION}" >/dev/null 2>&1; then
  echo "[verify] FAIL: CloudFormation stack ${STACK} already exists — clean up first"
  exit 1
fi
if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" --region "${REGION}"; then
  echo "[verify] FAIL: cdkd state for ${STACK} already exists — clean up first"
  exit 1
fi

echo "[verify] step 1: create the bucket ${BUCKET} outside the stack"
if [ "${REGION}" = "us-east-1" ]; then
  aws s3api create-bucket --bucket "${BUCKET}" --region "${REGION}" >/dev/null
else
  aws s3api create-bucket --bucket "${BUCKET}" --region "${REGION}" \
    --create-bucket-configuration "LocationConstraint=${REGION}" >/dev/null
fi

echo "[verify] step 2: cdkd deploy ${STACK}"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

FN_NAME="$(state_json | jq -r '.outputs.FunctionName // empty')"
CDKD_STACK_ID="$(state_json | jq -r '[.resources[] | select(.resourceType == "Custom::S3BucketNotifications") | .customResourceStackId // empty][0] // empty')"
[ -n "${FN_NAME}" ] || { echo "[verify] FAIL: FunctionName output missing from cdkd state"; exit 1; }
[ -n "${CDKD_STACK_ID}" ] || { echo "[verify] FAIL: the notification record carries no customResourceStackId"; exit 1; }
IDS="$(rule_ids_for_prefix in/)" || { echo "[verify] FAIL: could not read the bucket's notifications"; exit 1; }
if [ "$(grep -c . <<<"${IDS}")" != "1" ] || [[ "${IDS}" != "${CDKD_STACK_ID}-"* ]]; then
  echo "[verify] FAIL: expected ONE in/ rule under ${CDKD_STACK_ID}-, got: '${IDS}'"
  exit 1
fi
expect_rule_delivers "${FN_NAME}" in/ "before-${RUN_ID}"
echo "[verify] step 2 ok: one in/ rule under cdkd's StackId, delivered"

echo "[verify] step 3: add a foreign rule and EventBridge delivery"
FN_ARN="$(aws lambda get-function --function-name "${FN_NAME}" --region "${REGION}" \
  --query 'Configuration.FunctionArn' --output text)"
notif_config | jq --arg id "${FOREIGN_ID}" --arg fn "${FN_ARN}" '
  .LambdaFunctionConfigurations = ((.LambdaFunctionConfigurations // []) + [{
    Id: $id, LambdaFunctionArn: $fn, Events: ["s3:ObjectCreated:*"],
    Filter: { Key: { FilterRules: [{ Name: "Prefix", Value: "foreign/" }] } }
  }]) | .EventBridgeConfiguration = {}' >"${WORK}/foreign.json"
aws s3api put-bucket-notification-configuration --bucket "${BUCKET}" --region "${REGION}" \
  --skip-destination-validation --notification-configuration "file://${WORK}/foreign.json"
[ "$(rule_ids_for_prefix foreign/)" = "${FOREIGN_ID}" ] || { echo "[verify] FAIL: the foreign rule did not land"; exit 1; }
echo "[verify] step 3 ok"

echo "[verify] step 4: cdkd export --include-non-importable --yes"
set +e
node "${LOCAL_DIST}" export "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --include-non-importable --yes --verbose >"${EXPORT_LOG}" 2>&1
EXPORT_RC=$?
set -e
if grep -qF 'Configuration is ambiguously defined' "${EXPORT_LOG}"; then
  echo "[verify] FAIL: S3 refused the duplicate rule (go-to-k/cdkd#7491):"
  grep -F 'ambiguously' "${EXPORT_LOG}" | sed 's/^/  /'
  exit 1
fi
if ! grep -qF "Right before phase 2, cdkd takes the notification rules" "${EXPORT_LOG}"; then
  echo "[verify] FAIL: the plan does not announce taking the notification rules off"
  exit 1
fi
if ! grep -qE "notification rule\(s\) of .* taken off bucket ${BUCKET}" "${EXPORT_LOG}"; then
  echo "[verify] FAIL: the export never took the rule off ${BUCKET}"
  exit 1
fi
if [ "${EXPORT_RC}" -ne 0 ]; then
  echo "[verify] FAIL: cdkd export exited ${EXPORT_RC}"
  exit 1
fi
echo "[verify] step 4 ok"

echo "[verify] step 5: the bucket's rules after the export"
STATUS="$(aws cloudformation describe-stacks --stack-name "${STACK}" --region "${REGION}" \
  --query 'Stacks[0].StackStatus' --output text)"
CFN_STACK_ID="$(aws cloudformation describe-stacks --stack-name "${STACK}" --region "${REGION}" \
  --query 'Stacks[0].StackId' --output text)"
[ "${STATUS}" = "UPDATE_COMPLETE" ] || { echo "[verify] FAIL: expected UPDATE_COMPLETE, got ${STATUS}"; exit 1; }
[ "${CFN_STACK_ID}" != "${CDKD_STACK_ID}" ] || { echo "[verify] FAIL: premise: the StackIds are the same"; exit 1; }
IDS="$(rule_ids_for_prefix in/)" || { echo "[verify] FAIL: could not read the bucket's notifications"; exit 1; }
if [ "$(grep -c . <<<"${IDS}")" != "1" ] || [[ "${IDS}" != "${CFN_STACK_ID}-"* ]]; then
  echo "[verify] FAIL: expected ONE in/ rule under ${CFN_STACK_ID}-, got: '${IDS}'"
  exit 1
fi
[ "$(rule_ids_for_prefix foreign/)" = "${FOREIGN_ID}" ] || { echo "[verify] FAIL: the foreign rule is gone after the export"; exit 1; }
notif_config | jq -e 'has("EventBridgeConfiguration")' >/dev/null \
  || { echo "[verify] FAIL: EventBridge delivery is gone after the export"; exit 1; }
expect_rule_delivers "${FN_NAME}" in/ "after-${RUN_ID}"
echo "[verify] step 5 ok: one in/ rule under CloudFormation's StackId, foreign rule kept, in/ delivered"

echo "[verify] step 6: cdkd state is gone"
assert_gone "cdkd state still present at s3://${STATE_BUCKET}/${STATE_KEY}" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" --region "${REGION}"
echo "[verify] step 6 ok"

echo "[verify] step 7: delete the CloudFormation stack"
aws cloudformation delete-stack --stack-name "${STACK}" --region "${REGION}"
aws cloudformation wait stack-delete-complete --stack-name "${STACK}" --region "${REGION}"
IDS="$(rule_ids_for_prefix in/)" || { echo "[verify] FAIL: could not read the bucket's notifications"; exit 1; }
[ -z "${IDS}" ] || { echo "[verify] FAIL: the stack's rule survived its delete: '${IDS}'"; exit 1; }
[ "$(rule_ids_for_prefix foreign/)" = "${FOREIGN_ID}" ] || { echo "[verify] FAIL: the stack's delete removed the foreign rule"; exit 1; }
notif_config | jq -e 'has("EventBridgeConfiguration")' >/dev/null \
  || { echo "[verify] FAIL: the stack's delete removed EventBridge delivery"; exit 1; }
assert_gone "function ${FN_NAME} still exists" \
  aws lambda get-function --function-name "${FN_NAME}" --region "${REGION}"
echo "[verify] step 7 ok"

trap - EXIT INT TERM
aws s3 rb "s3://${BUCKET}" --force --region "${REGION}" >/dev/null
assert_gone "fixture bucket ${BUCKET} still exists" \
  aws s3api head-bucket --bucket "${BUCKET}" --region "${REGION}"
sweep_stack_lambda_log_groups "${STACK}" "${REGION}"
sweep_stack_lambda_log_groups "${STACK:0:25}" "${REGION}"
rm -f "${EXPORT_LOG}"
rm -rf "${WORK}"
echo "[verify] PASS — cdkd export re-created the notification on the imported bucket under the CloudFormation StackId"
