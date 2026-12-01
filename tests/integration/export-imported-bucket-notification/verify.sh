#!/usr/bin/env bash
#
# Real-AWS validation that `cdkd export --include-non-importable` migrates a
# stack whose `addEventNotification` targets a bucket it does not own
# (go-to-k/cdkd#7491). Phase 2 CREATEs the unmanaged
# `Custom::S3BucketNotifications` under the CloudFormation stack's StackId; the
# CDK handler keeps every rule already on the bucket, so cdkd must take its
# own rule (Id `<the StackId cdkd sent>-...`) off right before phase 2, or S3
# refuses the duplicate and phase 2 fails.
#
# Steps:
#   1. Create the bucket OUTSIDE the stack (a name unique to this run).
#   2. cdkd deploy; the bucket holds ONE `in/` rule, Id under the StackId the
#      record's `customResourceStackId` carries; an object under `in/` reaches
#      the function.
#   3. Add a FOREIGN rule (`foreign/`, another Id) and EventBridge delivery to
#      the bucket, as another stack sharing it would.
#   4. cdkd export --include-non-importable --yes exits 0; the plan names the
#      rule taken off.
#   5. The bucket holds exactly ONE `in/` rule, its Id under the CloudFormation
#      stack's real StackId, plus the foreign rule and EventBridge; a new
#      `in/` object reaches the function. The foreign rule is checked as
#      configuration only: in this fixture S3 never delivered it, before the
#      export or after (measured over four runs with the rule and the policy
#      correct), while the same rule added by hand delivered.
#   6. cdkd state is gone.
#   7. Delete the CloudFormation stack: the stack's rule is gone, the foreign
#      rule and EventBridge stay, and the stack's resources are gone.
#
# Required env vars:
#   STATE_BUCKET — cdkd state bucket (e.g. cdkd-state-{accountId})
#   AWS_REGION   — defaults to us-east-1

set -euo pipefail

# --- issue #1097 pattern 2: strict gone-probe helpers -----------------------
# A destroy/leak assertion must distinguish "not found" from any other probe
# failure (throttle, auth, network); a blind `if aws ...; then` reads ANY
# failure as "gone" and silently passes the leak check.
# gone_probe returns 0 when the probe fails with a not-found error (resource
# confirmed gone), 1 when the probe succeeds (resource still exists), and
# hard-FAILs the run on any other probe failure (undetermined result).
# The first-arg guard catches a forgotten assert_gone description: without it,
# `assert_gone aws ...` would exec `lambda get-function ...` and the shell's
# "command not found" error would match the signature -- a silent pass.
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
# ---------------------------------------------------------------------------

cd "$(dirname "$0")"
TEST_DIR="$(pwd)"
STACK="CdkdExportImportedBucketNotif"
REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="$(cd ../../../dist && pwd)/cli.js"
EXPORT_LOG="$(mktemp -t cdkd-export-imported-notif.XXXXXX)"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/cdkd-export-imported-notif.XXXXXX")"
# The handler's and the function's log groups (Lambda creates them on first
# invoke, and no stack owns them).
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

# The bucket's notification configuration as JSON (`{}` when it holds none).
notif_config() {
  local out
  out="$(aws s3api get-bucket-notification-configuration --bucket "${BUCKET}" \
    --region "${REGION}" --output json)" || return 1
  [ -n "${out}" ] || out='{}'
  printf '%s\n' "${out}"
}

# The Ids of the Lambda rules whose prefix filter is $1, one per line.
rule_ids_for_prefix() { # usage: rule_ids_for_prefix <prefix>
  local cfg
  cfg="$(notif_config)" || return 1
  jq -r --arg p "$1" '(.LambdaFunctionConfigurations // [])[]
    | select(any(.Filter.Key.FilterRules[]?; (.Name | ascii_downcase) == "prefix" and .Value == $p))
    | .Id' <<<"${cfg}"
}

# Put `<prefix><tag>-<n>.txt` until the function logs one of them. S3 applies a
# new notification configuration with a lag, and an object put inside it is
# never delivered (measured: the first object after a rule was added was missed
# twice in a row, a later one arrived in seconds), so a check right after the
# rules change re-puts rather than waiting on one object.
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
  # The custom resource's Delete reads the bucket, so the stack goes first.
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

# Pre-run cleanup: a previous run's CloudFormation stack or cdkd state.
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
# The issue's symptom, named before the exit code.
if grep -qF 'Configuration is ambiguously defined' "${EXPORT_LOG}"; then
  echo "[verify] FAIL: S3 refused the duplicate rule (go-to-k/cdkd#7491):"
  grep -F 'ambiguously' "${EXPORT_LOG}" | sed 's/^/  /'
  exit 1
fi
# The plan names the rule taken off; the step line follows it. Two markers, so
# a reworded plan fails here rather than passing on a silent skip.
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
# The fixture-owned bucket and the log groups, on the success path too.
aws s3 rb "s3://${BUCKET}" --force --region "${REGION}" >/dev/null
assert_gone "fixture bucket ${BUCKET} still exists" \
  aws s3api head-bucket --bucket "${BUCKET}" --region "${REGION}"
sweep_stack_lambda_log_groups "${STACK}" "${REGION}"
sweep_stack_lambda_log_groups "${STACK:0:25}" "${REGION}"
rm -f "${EXPORT_LOG}"
rm -rf "${WORK}"
echo "[verify] PASS — cdkd export re-created the notification on the imported bucket under the CloudFormation StackId"
