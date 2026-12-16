#!/usr/bin/env bash
# verify.sh - cdkd eventbridge integ + LogConfig backfill assertion (#609)
# + removal of the bus's optional properties (#1160, Phase 1.75).
#
# Deploys the eventbridge fixture and asserts that LogConfig reaches AWS
# via the CreateEventBus wire path (no separate control-plane API). Then
# destroys clean. A destroy with a rule from outside the stack on the bus
# refuses first and leaves the bus, the rule and its record (issue #6479).
#
# Required env vars:
#   STATE_BUCKET - cdkd state bucket (e.g. cdkd-state-{accountId})
#   AWS_REGION   - defaults to us-east-1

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

STACK="EventBridgeStack"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
BUS_NAME="cdkd-test-bus-${ACCOUNT_ID}"
SOURCE_KEY_FN="cdkd-test-source-key-fn-${ACCOUNT_ID}"
# Phase 1.9 puts this rule on the bus from outside the stack (issue #6479).
FOREIGN_RULE="cdkd-foreign-rule-6479"
# Phase 1.1 points the source key at this run's alias of the fixture key
# (issue #8454); cleanup deletes it only once this run created it.
SOURCE_KEY_ALIAS="alias/cdkd-test-source-key-8454-$$-${RANDOM}"
SOURCE_KEY_ALIAS_CREATED=0
# Set when Phase 1.1's invoke makes Lambda create the function's log group,
# which did not exist before it: only then does cleanup delete it.
SOURCE_KEY_LOG_GROUP_OWNED=0
OOB_DIR=""

# Resolve the built CLI path without a `cd` into dist/ that fails cryptically
# (aborting under `set -e`) when dist/ is unbuilt -- the friendly guard below
# reports it instead. We are in the fixture dir, three levels below repo root.
LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  destroy_rc=0
  # A leftover Phase 1.9 rule would keep the bus, so it goes first.
  aws events delete-rule --name "${FOREIGN_RULE}" --event-bus-name "${BUS_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  if [ "${SOURCE_KEY_ALIAS_CREATED}" = "1" ]; then
    aws kms delete-alias --alias-name "${SOURCE_KEY_ALIAS}" --region "${REGION}" >/dev/null 2>&1 || true
  fi
  if [ -n "${OOB_DIR}" ]; then rm -rf "${OOB_DIR}"; fi
  if [ -x "${LOCAL_DIST}" ]; then
    env -u CDKD_TEST_UPDATE -u CDKD_TEST_REMOVAL -u CDKD_TEST_DLQ_EMPTY node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" --yes >/dev/null 2>&1
    destroy_rc=$?
  fi
  # Fixed name: a leftover would collide with the next run's CreateFunction.
  aws lambda delete-function --function-name "${SOURCE_KEY_FN}" --region "${REGION}" >/dev/null 2>&1 || true
  # Phase 1.1's invoke made Lambda create this log group outside the stack.
  if [ "${SOURCE_KEY_LOG_GROUP_OWNED}" = "1" ]; then
    aws logs delete-log-group --log-group-name "/aws/lambda/${SOURCE_KEY_FN}" --region "${REGION}" >/dev/null 2>&1 || true
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    if [ "${destroy_rc}" -eq 0 ]; then
      aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    fi
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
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
  echo "FAIL: local binary not built at ${LOCAL_DIST} - run 'vp run build' from repo root first" >&2
  exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  pnpm install --ignore-workspace --prefer-offline
fi

echo "==> Pre-run cleanup"
cleanup

# --- Phase 1: deploy --------------------------------------------------
echo "==> Phase 1: deploy with the local binary"
env -u CDKD_TEST_UPDATE -u CDKD_TEST_REMOVAL -u CDKD_TEST_DLQ_EMPTY node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

# --- Assertion: LogConfig reached AWS via CreateEventBus --------------
BUS=$(aws events describe-event-bus --name "${BUS_NAME}" --region "${REGION}")
LOG_LEVEL=$(echo "${BUS}" | jq -r '.LogConfig.Level // empty')
INCLUDE_DETAIL=$(echo "${BUS}" | jq -r '.LogConfig.IncludeDetail // empty')

if [ "${LOG_LEVEL}" != "INFO" ]; then
  echo "FAIL: EventBus LogConfig.Level is '${LOG_LEVEL}', expected 'INFO'" >&2
  echo "      raw describe-event-bus: ${BUS}" >&2
  exit 1
fi
if [ "${INCLUDE_DETAIL}" != "FULL" ]; then
  echo "FAIL: EventBus LogConfig.IncludeDetail is '${INCLUDE_DETAIL}', expected 'FULL'" >&2
  echo "      raw describe-event-bus: ${BUS}" >&2
  exit 1
fi
echo "    OK: EventBus LogConfig.Level == 'INFO' + IncludeDetail == 'FULL' on AWS (LogConfig backfill CLOSED)"
PRE_CREATED=$(echo "${BUS}" | jq -r '.CreationTime // empty')
PRE_DESC=$(echo "${BUS}" | jq -r '.Description // empty')
if [ "${PRE_DESC}" != "cdkd test bus" ]; then
  echo "FAIL: EventBus Description is '${PRE_DESC}' after create, expected 'cdkd test bus'" >&2
  exit 1
fi
# Issue #1160 baseline: the KMS key and the DLQ the removal phase drops are
# live first, so their absence afterwards is the removal's doing.
BUS_KEY_ARN=$(echo "${BUS}" | jq -r '.KmsKeyIdentifier // empty')
BUS_DLQ_ARN=$(echo "${BUS}" | jq -r '.DeadLetterConfig.Arn // empty')
if [ -z "${BUS_KEY_ARN}" ] || [ -z "${BUS_DLQ_ARN}" ]; then
  echo "FAIL: EventBus KmsKeyIdentifier='${BUS_KEY_ARN}' DeadLetterConfig.Arn='${BUS_DLQ_ARN}' after create, expected both set" >&2
  echo "      raw describe-event-bus: ${BUS}" >&2
  exit 1
fi
echo "    OK: EventBus KmsKeyIdentifier + DeadLetterConfig set on AWS"

# --- Assertion: Code.SourceKMSKeyArn reached AWS (issue #5300) --------
# usage: assert_source_key <phase label>
assert_source_key() {
  local got
  got=$(aws lambda get-function --function-name "${SOURCE_KEY_FN}" --region "${REGION}" \
    --query 'Code.SourceKMSKeyArn' --output text) || return 1
  if [ "${got}" != "${BUS_KEY_ARN}" ]; then
    echo "FAIL: $1: ${SOURCE_KEY_FN} Code.SourceKMSKeyArn is '${got}', expected the fixture key ${BUS_KEY_ARN} (issue #5300: the key was not sent)" >&2
    exit 1
  fi
  echo "    OK: $1: ${SOURCE_KEY_FN} package encrypted with the fixture key (issue #5300)"
}
source_key_sha() {
  aws lambda get-function-configuration --function-name "${SOURCE_KEY_FN}" --region "${REGION}" \
    --query 'CodeSha256' --output text
}
assert_source_key "create"
SOURCE_KEY_SHA_P1=$(source_key_sha)

# --- Phase 1.1: drift sees the source key changed out of band (#8454) ---
# GetFunction returns Code.SourceKMSKeyArn as sent, and an empty key removes
# it (measured). Swap the key to an alias ARN of the same key: drift reports
# it, and the revert uploads the template's inline code with the recorded
# key. Then remove the key: the revert has no code source to send it with
# (no read returns a ZIP function's code), so it is refused before any write.
# Phase 1.5's code change puts the key back.
echo "==> Phase 1.1: source key swapped, then removed, out of band (issue #8454)"
cdkd_eb() {
  env -u CDKD_TEST_UPDATE -u CDKD_TEST_REMOVAL -u CDKD_TEST_DLQ_EMPTY node "${LOCAL_DIST}" "$@" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}"
}
if ! cdkd_eb drift "${STACK}"; then
  echo "FAIL: the stack is not drift-clean after create (output above); the issue #8454 arm needs a clean baseline" >&2
  exit 1
fi
OOB_DIR=$(mktemp -d)
python3 -c 'import sys, zipfile
with zipfile.ZipFile(sys.argv[1], "w") as z:
    z.writestr("index.py", "def handler(event, context):\n    return \"oob\"\n")' "${OOB_DIR}/oob.zip"
# usage: oob_upload <SourceKMSKeyArn, empty to remove the key>
oob_upload() {
  aws lambda update-function-code --function-name "${SOURCE_KEY_FN}" --region "${REGION}" \
    --zip-file "fileb://${OOB_DIR}/oob.zip" --source-kms-key-arn "$1" >/dev/null
  aws lambda wait function-updated-v2 --function-name "${SOURCE_KEY_FN}" --region "${REGION}"
}
live_source_key() {
  aws lambda get-function --function-name "${SOURCE_KEY_FN}" --region "${REGION}" \
    --query 'Code.SourceKMSKeyArn' --output text
}
# usage: assert_drift_path <path> <label>
assert_drift_path() {
  local out
  out=$(cdkd_eb drift "${STACK}" --json || true)
  if ! echo "${out}" | jq -e --arg p "$1" '[.[].drifted[].changes[].path] | index($p) != null' >/dev/null; then
    echo "FAIL: $2: drift does not report ${1} on ${SOURCE_KEY_FN} (issue #8454: the source key is not read); drift --json: ${out}" >&2
    exit 1
  fi
}
aws kms create-alias --alias-name "${SOURCE_KEY_ALIAS}" --target-key-id "${BUS_KEY_ARN}" --region "${REGION}"
SOURCE_KEY_ALIAS_CREATED=1
ALIAS_ARN="arn:aws:kms:${REGION}:${ACCOUNT_ID}:${SOURCE_KEY_ALIAS}"
oob_upload "${ALIAS_ARN}"
if [ "$(live_source_key)" != "${ALIAS_ARN}" ]; then
  echo "FAIL: the out-of-band key swap did not take: Code.SourceKMSKeyArn='$(live_source_key)', expected ${ALIAS_ARN} (the arm would be vacuous)" >&2
  exit 1
fi
assert_drift_path "Code.SourceKMSKeyArn" "swap"
REVERT_RC=0
cdkd_eb drift "${STACK}" --revert --yes || REVERT_RC=$?
if [ "${REVERT_RC}" != "0" ]; then
  echo "FAIL: drift --revert of the swapped source key exited ${REVERT_RC} (output above)" >&2
  exit 1
fi
assert_source_key "drift --revert of a swapped key"
# The revert uploaded the template's inline code, not the out-of-band one.
if [ -z "$(aws logs describe-log-groups --log-group-name-prefix "/aws/lambda/${SOURCE_KEY_FN}" --region "${REGION}" \
  --query "logGroups[?logGroupName=='/aws/lambda/${SOURCE_KEY_FN}'].logGroupName" --output text)" ]; then
  SOURCE_KEY_LOG_GROUP_OWNED=1
fi
aws lambda invoke --function-name "${SOURCE_KEY_FN}" --region "${REGION}" \
  "${OOB_DIR}/invoke.json" >/dev/null
if [ "$(cat "${OOB_DIR}/invoke.json")" != '"v1"' ]; then
  echo "FAIL: after drift --revert ${SOURCE_KEY_FN} returns '$(cat "${OOB_DIR}/invoke.json")', expected the template code's \"v1\" (issue #8454: the revert must upload the template's code)" >&2
  exit 1
fi
aws kms delete-alias --alias-name "${SOURCE_KEY_ALIAS}" --region "${REGION}"
SOURCE_KEY_ALIAS_CREATED=0

oob_upload ""
if [ "$(live_source_key)" != "None" ]; then
  echo "FAIL: the out-of-band key removal did not take: Code.SourceKMSKeyArn='$(live_source_key)' (the arm would be vacuous)" >&2
  exit 1
fi
assert_drift_path "Code" "removal"
SHA_BEFORE_REFUSAL=$(source_key_sha)
REFUSE_OUT="${OOB_DIR}/refuse.log"
REVERT_RC=0
cdkd_eb drift "${STACK}" --revert --yes >"${REFUSE_OUT}" 2>&1 || REVERT_RC=$?
cat "${REFUSE_OUT}"
if [ "${REVERT_RC}" = "0" ] || ! grep -q "holds no code source" "${REFUSE_OUT}"; then
  echo "FAIL: drift --revert of a removed source key exited ${REVERT_RC} without the pre-write refusal (issue #8454: UpdateFunctionCode needs a code source)" >&2
  exit 1
fi
if [ "$(live_source_key)" != "None" ] || [ "$(source_key_sha)" != "${SHA_BEFORE_REFUSAL}" ]; then
  echo "FAIL: the refused revert changed ${SOURCE_KEY_FN} (key '$(live_source_key)', CodeSha256 '$(source_key_sha)'); it must refuse before any write" >&2
  exit 1
fi
rm -rf "${OOB_DIR}"
OOB_DIR=""
echo "    OK: drift reads the source key; a swap reverts, a removal's revert is refused before any write (issue #8454)"

# --- Assertion: Ref on AWS::Events::Rule resolves to the rule name ----
# (bug found by /hunt-bugs 2026-07-02: cdkd returned the rule ARN; CFn's Ref
# returns the rule name — `<busName>|<ruleName>` for a custom-bus rule.)
RULE_NAME=$(aws events list-rules --event-bus-name "${BUS_NAME}" --region "${REGION}" \
  --query "Rules[0].Name" --output text)
RULE_REF=$(aws ssm get-parameter --name "/${STACK}/rule-ref" --region "${REGION}" \
  --query Parameter.Value --output text)
if [ "${RULE_REF}" != "${BUS_NAME}|${RULE_NAME}" ]; then
  echo "FAIL: Ref on AWS::Events::Rule resolved to '${RULE_REF}', expected '${BUS_NAME}|${RULE_NAME}'" >&2
  exit 1
fi
echo "    OK: Ref on AWS::Events::Rule == '${BUS_NAME}|${RULE_NAME}' (rule name, not ARN)"

# --- Phase 1.5: UPDATE drops the rule while keeping the bus (issue #955) ---
# Re-deploy without the rule: the diff-driven standalone delete of a
# custom-bus rule must address the CUSTOM bus. Before the fix the delete
# hit the default bus, reported "does not exist", silently no-oped, and
# left the rule orphaned on AWS.
echo "==> Phase 1.5: update (drop the custom-bus rule, keep the bus, change its Description)"
env -u CDKD_TEST_REMOVAL -u CDKD_TEST_DLQ_EMPTY CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

REMAINING_RULES=$(aws events list-rules --event-bus-name "${BUS_NAME}" --region "${REGION}" \
  --query "length(Rules)" --output text)
if [ "${REMAINING_RULES}" != "0" ]; then
  echo "FAIL: custom bus '${BUS_NAME}' still has ${REMAINING_RULES} rule(s) after the rule was removed from the template (standalone custom-bus rule delete no-oped — issue #955)" >&2
  aws events list-rules --event-bus-name "${BUS_NAME}" --region "${REGION}" >&2
  exit 1
fi
# stdout only: jq parses POST_BUS below, so a CLI warning must not land in it.
if ! POST_BUS=$(aws events describe-event-bus --name "${BUS_NAME}" --region "${REGION}"); then
  echo "FAIL: custom bus '${BUS_NAME}' disappeared during the update (describe-event-bus failed, its error above)" >&2
  exit 1
fi
echo "    OK: rule deleted from the CUSTOM bus (0 rules remain, bus still exists)"

# Issue #2613: the same update changes the bus Description, an in-place
# UpdateEventBus through the provider's update() and its recorded-region guard.
POST_DESC=$(echo "${POST_BUS}" | jq -r '.Description // empty')
if [ "${POST_DESC}" != "cdkd test bus (updated)" ]; then
  echo "FAIL: EventBus Description is '${POST_DESC}' after the update, expected 'cdkd test bus (updated)' (issue #2613: the bus update() did not apply)" >&2
  echo "      raw describe-event-bus: ${POST_BUS}" >&2
  exit 1
fi
POST_CREATED=$(echo "${POST_BUS}" | jq -r '.CreationTime // empty')
if [ -z "${PRE_CREATED}" ] || [ "${POST_CREATED}" != "${PRE_CREATED}" ]; then
  echo "FAIL: EventBus CreationTime is '${POST_CREATED}' after the update, '${PRE_CREATED}' after create (issue #2613: the Description change must update the bus in place, not replace it)" >&2
  exit 1
fi
echo "    OK: EventBus Description updated in place, CreationTime unchanged (issue #2613)"

# Issue #5300: the same update changes the function's inline code, so the key
# must ride UpdateFunctionCode as well.
if [ "$(source_key_sha)" = "${SOURCE_KEY_SHA_P1}" ]; then
  echo "FAIL: ${SOURCE_KEY_FN} CodeSha256 unchanged after the code change -- UpdateFunctionCode never ran" >&2
  exit 1
fi
assert_source_key "update"
SOURCE_KEY_SHA_UPD=$(source_key_sha)

# --- Phase 1.6: DeadLetterConfig kept as {} clears the DLQ (issue #7773) ---
# The template keeps `DeadLetterConfig` with its Arn removed. CloudFormation
# clears the DLQ (measured A/B, us-east-1: describe-event-bus has no
# DeadLetterConfig afterwards); before the fix cdkd sent nothing and the old
# DLQ stayed. Synth first: the arm is vacuous if `{}` never reaches the template.
echo "==> Phase 1.6: DeadLetterConfig declared as {} (issue #7773)"
# The DLQ must still be live before this phase, or its absence afterwards
# proves nothing.
if ! PRE_EMPTY_BUS=$(aws events describe-event-bus --name "${BUS_NAME}" --region "${REGION}"); then
  echo "FAIL: custom bus '${BUS_NAME}' could not be described before the DLQ-empty phase (its error above)" >&2
  exit 1
fi
PRE_EMPTY_DLQ=$(echo "${PRE_EMPTY_BUS}" | jq -r '.DeadLetterConfig.Arn // empty')
if [ "${PRE_EMPTY_DLQ}" != "${BUS_DLQ_ARN}" ]; then
  echo "FAIL: EventBus DeadLetterConfig.Arn is '${PRE_EMPTY_DLQ}' before the DLQ-empty phase, expected ${BUS_DLQ_ARN} (the issue #7773 arm would be vacuous)" >&2
  exit 1
fi
DLQ_EMPTY_OUT=$(mktemp -d)
env -u CDKD_TEST_REMOVAL CDKD_TEST_UPDATE=true CDKD_TEST_DLQ_EMPTY=true CDK_OUTDIR="${DLQ_EMPTY_OUT}" \
  node bin/app.ts >/dev/null
DLQ_EMPTY_DECL=$(jq -c '[.Resources[] | select(.Type == "AWS::Events::EventBus") | .Properties.DeadLetterConfig]' \
  "${DLQ_EMPTY_OUT}/${STACK}.template.json")
rm -rf "${DLQ_EMPTY_OUT}"
if [ "${DLQ_EMPTY_DECL}" != "[{}]" ]; then
  echo "FAIL: the DLQ-empty phase synthesizes DeadLetterConfig as '${DLQ_EMPTY_DECL}', expected '[{}]' (the arm would not test issue #7773)" >&2
  exit 1
fi
env -u CDKD_TEST_REMOVAL CDKD_TEST_UPDATE=true CDKD_TEST_DLQ_EMPTY=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes
if ! EMPTY_BUS=$(aws events describe-event-bus --name "${BUS_NAME}" --region "${REGION}"); then
  echo "FAIL: custom bus '${BUS_NAME}' disappeared during the DLQ-empty phase (describe-event-bus failed, its error above)" >&2
  exit 1
fi
EMPTY_DLQ=$(echo "${EMPTY_BUS}" | jq -r '.DeadLetterConfig.Arn // empty')
EMPTY_KEY=$(echo "${EMPTY_BUS}" | jq -r '.KmsKeyIdentifier // empty')
EMPTY_CREATED=$(echo "${EMPTY_BUS}" | jq -r '.CreationTime // empty')
if [ -n "${EMPTY_DLQ}" ]; then
  echo "FAIL: EventBus kept DeadLetterConfig.Arn='${EMPTY_DLQ}' after the template declared DeadLetterConfig: {}; CloudFormation clears it (issue #7773)" >&2
  echo "      raw describe-event-bus: ${EMPTY_BUS}" >&2
  exit 1
fi
if [ "${EMPTY_KEY}" != "${BUS_KEY_ARN}" ] || [ "${EMPTY_CREATED}" != "${PRE_CREATED}" ]; then
  echo "FAIL: the DLQ-empty phase changed more than the DLQ: KmsKeyIdentifier='${EMPTY_KEY}' (expected ${BUS_KEY_ARN}), CreationTime='${EMPTY_CREATED}' (expected ${PRE_CREATED})" >&2
  exit 1
fi
echo "    OK: DeadLetterConfig {} cleared the DLQ in place, the key kept (issue #7773)"

# --- Phase 1.65: restore the DLQ, so Phase 1.75's removal has one to clear ---
echo "==> Phase 1.65: re-attach the DLQ"
env -u CDKD_TEST_REMOVAL -u CDKD_TEST_DLQ_EMPTY CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes
RESTORED_DLQ=$(aws events describe-event-bus --name "${BUS_NAME}" --region "${REGION}" \
  --query 'DeadLetterConfig.Arn' --output text)
if [ "${RESTORED_DLQ}" != "${BUS_DLQ_ARN}" ]; then
  echo "FAIL: EventBus DeadLetterConfig.Arn is '${RESTORED_DLQ}' after re-declaring the queue, expected ${BUS_DLQ_ARN}" >&2
  exit 1
fi
echo "    OK: DLQ re-attached"

# --- Phase 1.75: REMOVAL drops the bus's optional properties (issue #1160) ---
# The template no longer declares Description, KmsKeyIdentifier, LogConfig or
# DeadLetterConfig. CloudFormation clears each one (measured A/B: no
# Description, the AWS owned key, LogConfig OFF / NONE, no DLQ), while
# UpdateEventBus keeps any field it is not given, so before the fix all four
# stayed live.
echo "==> Phase 1.75: removal (drop Description, KmsKeyIdentifier, LogConfig, DeadLetterConfig)"
env -u CDKD_TEST_DLQ_EMPTY CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

if ! RM_BUS=$(aws events describe-event-bus --name "${BUS_NAME}" --region "${REGION}"); then
  echo "FAIL: custom bus '${BUS_NAME}' disappeared during the removal phase (describe-event-bus failed, its error above)" >&2
  exit 1
fi
RM_DESC=$(echo "${RM_BUS}" | jq -r '.Description // empty')
RM_KEY=$(echo "${RM_BUS}" | jq -r '.KmsKeyIdentifier // empty')
RM_DLQ=$(echo "${RM_BUS}" | jq -r '.DeadLetterConfig.Arn // empty')
RM_LOG=$(echo "${RM_BUS}" | jq -r '"\(.LogConfig.Level // "")/\(.LogConfig.IncludeDetail // "")"')
if [ -n "${RM_DESC}" ] || [ -n "${RM_KEY}" ] || [ -n "${RM_DLQ}" ] || [ "${RM_LOG}" != "OFF/NONE" ]; then
  echo "FAIL: EventBus kept a removed property (issue #1160): Description='${RM_DESC}' KmsKeyIdentifier='${RM_KEY}' DeadLetterConfig.Arn='${RM_DLQ}' LogConfig='${RM_LOG}'; expected all empty and LogConfig 'OFF/NONE', as CloudFormation leaves it" >&2
  echo "      raw describe-event-bus: ${RM_BUS}" >&2
  exit 1
fi
RM_CREATED=$(echo "${RM_BUS}" | jq -r '.CreationTime // empty')
if [ "${RM_CREATED}" != "${PRE_CREATED}" ]; then
  echo "FAIL: EventBus CreationTime is '${RM_CREATED}' after the removal, '${PRE_CREATED}' after create (the removal must clear in place, not replace)" >&2
  exit 1
fi
echo "    OK: removed Description / KmsKeyIdentifier / DeadLetterConfig cleared, LogConfig OFF/NONE, in place (issue #1160)"

# Issue #5300: the removal also drops Code.SourceKMSKeyArn alongside a code
# change. CloudFormation KEEPS the key then (measured A/B, 2026-10-26: a
# stack update dropping SourceKMSKeyArn with a ZipFile change left
# GetFunction's Code.SourceKMSKeyArn on the old key). cdkd's UpdateFunctionCode
# names no key either, so the key must still be there: parity, not a reset.
if [ "$(source_key_sha)" = "${SOURCE_KEY_SHA_UPD}" ]; then
  echo "FAIL: ${SOURCE_KEY_FN} CodeSha256 unchanged by the removal phase's code change -- UpdateFunctionCode never ran" >&2
  exit 1
fi
RM_SOURCE_KEY=$(aws lambda get-function --function-name "${SOURCE_KEY_FN}" --region "${REGION}" \
  --query 'Code.SourceKMSKeyArn' --output text)
if [ "${RM_SOURCE_KEY}" != "${BUS_KEY_ARN}" ]; then
  echo "FAIL: removal: ${SOURCE_KEY_FN} Code.SourceKMSKeyArn is '${RM_SOURCE_KEY}' after the template dropped it with a code change, expected the key kept (${BUS_KEY_ARN}), as CloudFormation leaves it (issue #5300)" >&2
  exit 1
fi
echo "    OK: removal: ${SOURCE_KEY_FN} keeps the fixture key after UpdateFunctionCode without SourceKMSKeyArn, as CloudFormation does (issue #5300)"

# --- Phase 1.8: drift --revert removes a DLQ attached out of band (#7779) ---
# After Phase 1.75 the bus has no DLQ and its recorded baseline says so.
# Attach the (still-deployed) queue outside cdkd, then revert. Measured before
# the fix: the revert sent nothing, its re-read reported "not applied by AWS"
# at DeadLetterConfig.Arn, exit 2, and the DLQ stayed.
echo "==> Phase 1.8: attach a DLQ out of band, then drift --revert (issue #7779)"
# The stack must be drift-clean first: the revert below runs over the whole
# stack, so drift on another resource would fail it for another reason.
if ! env -u CDKD_TEST_UPDATE -u CDKD_TEST_REMOVAL -u CDKD_TEST_DLQ_EMPTY node "${LOCAL_DIST}" drift "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}"; then
  echo "FAIL: the stack is not drift-clean before the out-of-band DLQ attach (output above); the issue #7779 arm needs a clean baseline" >&2
  exit 1
fi
aws events update-event-bus --name "${BUS_NAME}" --region "${REGION}" \
  --dead-letter-config "Arn=${BUS_DLQ_ARN}" >/dev/null
OOB_DLQ=$(aws events describe-event-bus --name "${BUS_NAME}" --region "${REGION}" \
  --query 'DeadLetterConfig.Arn' --output text)
if [ "${OOB_DLQ}" != "${BUS_DLQ_ARN}" ]; then
  echo "FAIL: the out-of-band attach did not take: DeadLetterConfig.Arn='${OOB_DLQ}', expected ${BUS_DLQ_ARN} (the issue #7779 arm would be vacuous)" >&2
  exit 1
fi
REVERT_RC=0
env -u CDKD_TEST_UPDATE -u CDKD_TEST_REMOVAL -u CDKD_TEST_DLQ_EMPTY node "${LOCAL_DIST}" drift "${STACK}" --revert --yes \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" || REVERT_RC=$?
REVERTED_DLQ=$(aws events describe-event-bus --name "${BUS_NAME}" --region "${REGION}" \
  | jq -r '.DeadLetterConfig.Arn // empty')
if [ -n "${REVERTED_DLQ}" ]; then
  echo "FAIL: drift --revert left the out-of-band DLQ (DeadLetterConfig.Arn='${REVERTED_DLQ}', rc=${REVERT_RC}); the recorded baseline has none (issue #7779)" >&2
  exit 1
fi
if [ "${REVERT_RC}" != "0" ]; then
  echo "FAIL: drift --revert removed the DLQ but exited ${REVERT_RC} (output above)" >&2
  exit 1
fi
echo "    OK: drift --revert removed the out-of-band DLQ, exit 0 (issue #7779)"

# --- Phase 1.9: a rule from outside the stack keeps the bus (#6479) ----
# AWS refuses DeleteEventBus while a rule remains, and so does
# CloudFormation; cdkd must refuse too rather than delete a rule it does not
# own. The bus, the rule and the bus's state record stay; what the bus
# depends on (its key and dead-letter queue) stays with it, for Phase 2.
echo "==> Phase 1.9: destroy refuses while a rule from outside the stack is on the bus (#6479)"
aws events put-rule --name "${FOREIGN_RULE}" --event-bus-name "${BUS_NAME}" \
  --event-pattern '{"source":["cdkd.foreign"]}' --region "${REGION}" >/dev/null
set +e
REFUSED_OUT=$(env -u CDKD_TEST_UPDATE -u CDKD_TEST_REMOVAL -u CDKD_TEST_DLQ_EMPTY node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)
REFUSED_RC=$?
set -e
if [ "${REFUSED_RC}" -eq 0 ]; then
  echo "FAIL: destroy exited 0 with a rule from outside the stack on ${BUS_NAME}" >&2
  printf '%s\n' "${REFUSED_OUT}" >&2
  exit 1
fi
# The refusal names the rule on the same line as cdkd's own wording; the
# sentinel catches a reworded refusal that still names the rule.
REFUSAL_LINE=$(grep -F "${FOREIGN_RULE}" <<<"${REFUSED_OUT}" | grep -F 'EventBus' || true)
if ! grep -qF 'AWS refuses to delete an event bus that has rules' <<<"${REFUSAL_LINE}"; then
  echo "FAIL: destroy did not refuse with the has-rules wording naming ${FOREIGN_RULE} (rc=${REFUSED_RC}):" >&2
  printf '%s\n' "${REFUSED_OUT}" >&2
  exit 1
fi
aws events describe-event-bus --name "${BUS_NAME}" --region "${REGION}" >/dev/null || {
  echo "FAIL: ${BUS_NAME} is gone although destroy refused" >&2
  exit 1
}
aws events describe-rule --name "${FOREIGN_RULE}" --event-bus-name "${BUS_NAME}" --region "${REGION}" >/dev/null || {
  echo "FAIL: the rule from outside the stack (${FOREIGN_RULE}) was deleted" >&2
  exit 1
}
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -e '[.resources[] | select(.resourceType == "AWS::Events::EventBus")] | length == 1' >/dev/null || {
  echo "FAIL: the bus's state record was dropped although its delete refused" >&2
  exit 1
}
aws events delete-rule --name "${FOREIGN_RULE}" --event-bus-name "${BUS_NAME}" --region "${REGION}"
echo "    OK: destroy refused (rc=${REFUSED_RC}), bus, rule and record intact; rule removed by hand"

# --- Phase 2: destroy -------------------------------------------------
echo "==> Phase 2: destroy"
env -u CDKD_TEST_UPDATE -u CDKD_TEST_REMOVAL -u CDKD_TEST_DLQ_EMPTY node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

assert_gone "EventBus '${BUS_NAME}' still exists after destroy" aws events describe-event-bus --name "${BUS_NAME}" --region "${REGION}"
echo "    OK: EventBus is gone"
assert_gone "function ${SOURCE_KEY_FN} still exists after destroy" aws lambda get-function-configuration --function-name "${SOURCE_KEY_FN}" --region "${REGION}"

assert_gone "DLQ '${BUS_DLQ_ARN##*:}' still exists after destroy" aws sqs get-queue-url --queue-name "${BUS_DLQ_ARN##*:}" --region "${REGION}"
echo "    OK: bus DLQ is gone"
# A KMS key is never deleted at once: destroy schedules it.
KEY_STATE=$(aws kms describe-key --key-id "${BUS_KEY_ARN}" --region "${REGION}" --query KeyMetadata.KeyState --output text)
if [ "${KEY_STATE}" != "PendingDeletion" ]; then
  echo "FAIL: bus KMS key ${BUS_KEY_ARN} is '${KEY_STATE}' after destroy, expected 'PendingDeletion'" >&2
  exit 1
fi
echo "    OK: bus KMS key is PendingDeletion"

assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state file is gone"

echo ""
echo "==> eventbridge test passed (EventBus LogConfig backfill closed + clean destroy)"
