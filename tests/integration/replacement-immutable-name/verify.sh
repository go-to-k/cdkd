#!/usr/bin/env bash
#   covers: Kinesis::Stream, SecretsManager::Secret, StepFunctions::StateMachine,
#           Events::Rule, SSM::Parameter, CloudWatch::Alarm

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

STACK="CdkdReplacementImmutableNameExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

stream_live() {
  # Kinesis DeleteStream is async: DELETING counts as gone.
  local s
  if ! s="$(aws kinesis describe-stream-summary --stream-name "$1" --region "${REGION}" \
    --query 'StreamDescriptionSummary.StreamStatus' --output text 2>&1)"; then
    if grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${s}"; then
      return 1
    fi
    echo "FAIL: stream_live probe undetermined ($1): ${s}" >&2; exit 1
  fi
  [ -n "${s}" ] && [ "${s}" != "DELETING" ] && [ "${s}" != "None" ]
}
secret_active() {
  # describe-secret, not list-secrets: the list lags a create.
  local d
  if ! d="$(aws secretsmanager describe-secret --secret-id "$1" --region "${REGION}" \
    --query 'DeletedDate' --output text 2>&1)"; then
    if grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${d}"; then
      return 1
    fi
    echo "FAIL: secret_active probe undetermined ($1): ${d}" >&2; exit 1
  fi
  [ "${d}" = "None" ]
}
sm_live() {
  # DeleteStateMachine is async: DELETING counts as gone.
  local arn st
  if ! arn="$(aws stepfunctions list-state-machines --region "${REGION}" \
    --query "stateMachines[?name=='$1'].stateMachineArn | [0]" --output text 2>&1)"; then
    echo "FAIL: sm_live list probe undetermined ($1): ${arn}" >&2; exit 1
  fi
  [ -n "${arn}" ] && [ "${arn}" != "None" ] || return 1
  if ! st="$(aws stepfunctions describe-state-machine --state-machine-arn "${arn}" --region "${REGION}" \
    --query 'status' --output text 2>&1)"; then
    if grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${st}"; then
      return 1
    fi
    echo "FAIL: sm_live describe probe undetermined (${arn}): ${st}" >&2; exit 1
  fi
  [ "${st}" != "DELETING" ]
}
rule_exists() {
  local n
  if ! n="$(aws events list-rules --name-prefix "$1" --region "${REGION}" \
    --query "Rules[?Name=='$1'].Name | [0]" --output text 2>&1)"; then
    echo "FAIL: rule_exists probe undetermined ($1): ${n}" >&2; exit 1
  fi
  [ "${n}" = "$1" ]
}
param_exists() {
  ! gone_probe aws ssm get-parameter --name "$1" --region "${REGION}"
}
alarm_exists() {
  local n
  if ! n="$(aws cloudwatch describe-alarms --alarm-names "$1" --region "${REGION}" \
    --query 'MetricAlarms[0].AlarmName' --output text 2>&1)"; then
    echo "FAIL: alarm_exists probe undetermined ($1): ${n}" >&2; exit 1
  fi
  [ "${n}" = "$1" ]
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  for s in v1 v2; do
    aws kinesis delete-stream --stream-name "${STACK}-stream-${s}" --enforce-consumer-deletion --region "${REGION}" >/dev/null 2>&1
    aws secretsmanager delete-secret --secret-id "${STACK}-secret-${s}" --force-delete-without-recovery --region "${REGION}" >/dev/null 2>&1
    local arn
    arn="$(aws stepfunctions list-state-machines --region "${REGION}" --query "stateMachines[?name=='${STACK}-sm-${s}'].stateMachineArn | [0]" --output text 2>/dev/null)"
    [ -n "${arn}" ] && [ "${arn}" != "None" ] && aws stepfunctions delete-state-machine --state-machine-arn "${arn}" --region "${REGION}" >/dev/null 2>&1
    aws events delete-rule --name "${STACK}-rule-${s}" --region "${REGION}" >/dev/null 2>&1
    aws ssm delete-parameter --name "/${STACK}/param-${s}" --region "${REGION}" >/dev/null 2>&1
    aws cloudwatch delete-alarms --alarm-names "${STACK}-alarm-${s}" --region "${REGION}" >/dev/null 2>&1
  done
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  set -eu
}

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET env var is required" >&2; exit 1
fi
if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: local binary not built at ${LOCAL_DIST} — run 'vp run build' from repo root first" >&2; exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then npm install; fi

echo "==> Pre-run cleanup"
cleanup

echo "==> Phase 1: deploy v1"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

stream_live  "${STACK}-stream-v1" || { echo "FAIL: stream-v1 missing after Phase 1" >&2; exit 1; }
secret_active "${STACK}-secret-v1" || { echo "FAIL: secret-v1 missing after Phase 1" >&2; exit 1; }
sm_live      "${STACK}-sm-v1"     || { echo "FAIL: sm-v1 missing after Phase 1" >&2; exit 1; }
rule_exists  "${STACK}-rule-v1"   || { echo "FAIL: rule-v1 missing after Phase 1" >&2; exit 1; }
param_exists "/${STACK}/param-v1" || { echo "FAIL: param-v1 missing after Phase 1" >&2; exit 1; }
alarm_exists "${STACK}-alarm-v1"  || { echo "FAIL: alarm-v1 missing after Phase 1" >&2; exit 1; }
echo "    all 6 v1 resources present"

echo "==> Phase 1b: cdkd diff warns, and the flagless deploy refuses before any create"
DIFF_LOG="$(mktemp)"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${DIFF_LOG}" 2>&1 \
  || { echo "FAIL: cdkd diff exited non-zero in Phase 1b" >&2; cat "${DIFF_LOG}" >&2; exit 1; }
grep -q 'requires replacement' "${DIFF_LOG}" \
  || { echo "FAIL: Phase 1b diff printed no replacement row (output drifted?)" >&2; cat "${DIFF_LOG}" >&2; exit 1; }
grep -q 'cdkd deploy refuses this stateful replacement at its plan, before any change' "${DIFF_LOG}" \
  || { echo "FAIL: Phase 1b diff did not warn about the stateful refusal" >&2; cat "${DIFF_LOG}" >&2; exit 1; }
rm -f "${DIFF_LOG}"

REFUSE_LOG="$(mktemp)"
if CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${REFUSE_LOG}" 2>&1; then
  echo "FAIL: Phase 1b deploy without --force-stateful-recreation succeeded" >&2; cat "${REFUSE_LOG}" >&2; exit 1
fi
grep -q 'but it is a stateful resource' "${REFUSE_LOG}" \
  || { echo "FAIL: Phase 1b deploy failed for another reason" >&2; cat "${REFUSE_LOG}" >&2; exit 1; }
grep -q 'requires replacement (immutable property changed' "${REFUSE_LOG}" \
  || { echo "FAIL: Phase 1b refusal wording drifted" >&2; cat "${REFUSE_LOG}" >&2; exit 1; }
if grep -qE 'Creating new|Rolling back' "${REFUSE_LOG}"; then
  echo "FAIL: Phase 1b deploy touched resources before refusing (refusal was not at the plan)" >&2
  cat "${REFUSE_LOG}" >&2; exit 1
fi
rm -f "${REFUSE_LOG}"
sm_live      "${STACK}-sm-v2"    && { echo "FAIL: sm-v2 exists after the refused Phase 1b" >&2; exit 1; }
rule_exists  "${STACK}-rule-v2"  && { echo "FAIL: rule-v2 exists after the refused Phase 1b" >&2; exit 1; }
alarm_exists "${STACK}-alarm-v2" && { echo "FAIL: alarm-v2 exists after the refused Phase 1b" >&2; exit 1; }
stream_live  "${STACK}-stream-v1" || { echo "FAIL: stream-v1 gone after the refused Phase 1b" >&2; exit 1; }
sm_live      "${STACK}-sm-v1"     || { echo "FAIL: sm-v1 gone after the refused Phase 1b" >&2; exit 1; }
echo "    refused at the plan: no create, no rollback, v1 intact"

# The version reads its revision id from the state machine the same deploy updates.
echo "==> Phase 1c: a literal and an unresolved replacing change together refuse at the plan"
sm_revision() {
  aws stepfunctions describe-state-machine --region "${REGION}" --state-machine-arn "$1" \
    --query '[revisionId, definition]' --output json
}
SM_ARN="$(aws stepfunctions list-state-machines --region "${REGION}" \
  --query "stateMachines[?name=='${STACK}-sm-v1'].stateMachineArn | [0]" --output text)"
SM_BEFORE="$(sm_revision "${SM_ARN}")"
MIXED_LOG="$(mktemp)"
CDKD_TEST_MIXED=true node "${LOCAL_DIST}" diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${MIXED_LOG}" 2>&1 \
  || { echo "FAIL: cdkd diff exited non-zero in Phase 1c" >&2; cat "${MIXED_LOG}" >&2; exit 1; }
grep -q 'cdkd deploy refuses this stateful replacement at its plan, before any change' "${MIXED_LOG}" \
  || { echo "FAIL: Phase 1c diff did not warn about the stateful refusal" >&2; cat "${MIXED_LOG}" >&2; exit 1; }
SMVERSION_ROWS="$(grep -A12 'SMVersion' "${MIXED_LOG}" || true)"
{ grep -qF -- '- Description: [requires replacement]' <<<"${SMVERSION_ROWS}" \
  && grep -qF -- '- StateMachineRevisionId: [may require replacement]' <<<"${SMVERSION_ROWS}"; } \
  || { echo "FAIL: Phase 1c diff shows no proven Description beside a pending StateMachineRevisionId" >&2; cat "${MIXED_LOG}" >&2; exit 1; }
if CDKD_TEST_MIXED=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${MIXED_LOG}" 2>&1; then
  echo "FAIL: Phase 1c deploy without --force-stateful-recreation succeeded" >&2; cat "${MIXED_LOG}" >&2; exit 1
fi
grep -q 'SMVersion (AWS::StepFunctions::StateMachineVersion) requires replacement (immutable property changed: Description)' "${MIXED_LOG}" \
  || { echo "FAIL: Phase 1c deploy did not refuse the version" >&2; cat "${MIXED_LOG}" >&2; exit 1; }
if grep -qE 'updated|Creating new|Rolling back' "${MIXED_LOG}"; then
  echo "FAIL: Phase 1c deploy touched resources before refusing (refusal was not at the plan)" >&2
  cat "${MIXED_LOG}" >&2; exit 1
fi
rm -f "${MIXED_LOG}"
# An update and its rollback leave another revision id behind.
SM_AFTER="$(sm_revision "${SM_ARN}")"
[ "${SM_AFTER}" = "${SM_BEFORE}" ] \
  || { echo "FAIL: Phase 1c the refused deploy changed the state machine: ${SM_BEFORE} -> ${SM_AFTER}" >&2; exit 1; }
echo "    refused at the plan: the state machine was not touched"

echo "==> Phase 2: re-deploy renaming all to -v2 (must replace, not in-place)"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force-stateful-recreation --yes

stream_live  "${STACK}-stream-v2" || { echo "FAIL: stream-v2 missing after Phase 2 (rename not applied)" >&2; exit 1; }
secret_active "${STACK}-secret-v2" || { echo "FAIL: secret-v2 missing after Phase 2 (rename not applied)" >&2; exit 1; }
sm_live      "${STACK}-sm-v2"     || { echo "FAIL: sm-v2 missing after Phase 2 (rename not applied)" >&2; exit 1; }
rule_exists  "${STACK}-rule-v2"   || { echo "FAIL: rule-v2 missing after Phase 2 (rename not applied)" >&2; exit 1; }
param_exists "/${STACK}/param-v2" || { echo "FAIL: param-v2 missing after Phase 2 (rename not applied)" >&2; exit 1; }
alarm_exists "${STACK}-alarm-v2"  || { echo "FAIL: alarm-v2 missing after Phase 2 (rename not applied)" >&2; exit 1; }
stream_live  "${STACK}-stream-v1" && { echo "FAIL: stream-v1 still live after Phase 2 (not replaced)" >&2; exit 1; }
secret_active "${STACK}-secret-v1" && { echo "FAIL: secret-v1 still active after Phase 2 (not replaced)" >&2; exit 1; }
sm_live      "${STACK}-sm-v1"     && { echo "FAIL: sm-v1 still live after Phase 2 (not replaced)" >&2; exit 1; }
rule_exists  "${STACK}-rule-v1"   && { echo "FAIL: rule-v1 still exists after Phase 2 (orphaned)" >&2; exit 1; }
param_exists "/${STACK}/param-v1" && { echo "FAIL: param-v1 still exists after Phase 2 (not replaced)" >&2; exit 1; }
alarm_exists "${STACK}-alarm-v1"  && { echo "FAIL: alarm-v1 still exists after Phase 2 (orphaned)" >&2; exit 1; }
echo "    replacement confirmed for all 6: -v2 present, -v1 gone"

echo "==> Phase 3: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

stream_live  "${STACK}-stream-v2" && { echo "FAIL: stream-v2 still live after destroy" >&2; exit 1; }
secret_active "${STACK}-secret-v2" && { echo "FAIL: secret-v2 still active after destroy" >&2; exit 1; }
sm_live      "${STACK}-sm-v2"     && { echo "FAIL: sm-v2 still live after destroy" >&2; exit 1; }
rule_exists  "${STACK}-rule-v2"   && { echo "FAIL: rule-v2 still exists after destroy" >&2; exit 1; }
param_exists "/${STACK}/param-v2" && { echo "FAIL: param-v2 still exists after destroy" >&2; exit 1; }
alarm_exists "${STACK}-alarm-v2"  && { echo "FAIL: alarm-v2 still exists after destroy" >&2; exit 1; }
echo "    all 6 v2 resources deleted"

assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    cdkd state removed"

echo "[verify] PASS — immutable-Name replacement across 6 types, all phases passed (incl. both plan-time refusals)"
