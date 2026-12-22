#!/usr/bin/env bash

set -euo pipefail

# The aws-first check matters: without it "command not found" matches the not-found signature and
# a leak check silently passes.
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

STACK="CdkdLambdaEventInvokeConfigUpdateExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
FN_NAME="cdkd-event-invoke-config-update-test-fn"
DLQ_NAME="cdkd-event-invoke-config-update-test-dlq"

LOCAL_DIST="${PWD}/../../../dist/cli.js"
DEPLOY_P2_LOG=""
DEPLOY_2B_LOG=""
DEPLOY_2D_LOG=""
DEPLOY_2R_LOG=""

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  [ -n "${DEPLOY_P2_LOG}" ] && rm -f "${DEPLOY_P2_LOG}"
  [ -n "${DEPLOY_2B_LOG}" ] && rm -f "${DEPLOY_2B_LOG}"
  [ -n "${DEPLOY_2D_LOG}" ] && rm -f "${DEPLOY_2D_LOG}"
  [ -n "${DEPLOY_2R_LOG}" ] && rm -f "${DEPLOY_2R_LOG}"
  aws lambda delete-function --function-name cdkd-event-invoke-config-update-test-cr --region "${REGION}" >/dev/null 2>&1 || true
  aws logs delete-log-group --log-group-name /aws/lambda/cdkd-event-invoke-config-update-test-cr \
    --region "${REGION}" >/dev/null 2>&1 || true
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  aws lambda delete-function --function-name "${FN_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  DLQ_URL="$(aws sqs get-queue-url --queue-name "${DLQ_NAME}" --region "${REGION}" \
    --query 'QueueUrl' --output text 2>/dev/null)"
  if [ -n "${DLQ_URL}" ] && [ "${DLQ_URL}" != "None" ]; then
    aws sqs delete-queue --queue-url "${DLQ_URL}" --region "${REGION}" >/dev/null 2>&1 || true
  fi
  aws logs delete-log-group --log-group-name "/aws/lambda/${FN_NAME}" \
    --region "${REGION}" >/dev/null 2>&1 || true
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

eic_field() {
  aws lambda get-function-event-invoke-config --function-name "${FN_NAME}" \
    --region "${REGION}" --query "$1" --output text
}

echo "==> Phase 1: deploy async Lambda (maxEventAge 2 min / retryAttempts 1)"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

MAXAGE_P1="$(eic_field 'MaximumEventAgeInSeconds')"
RETRIES_P1="$(eic_field 'MaximumRetryAttempts')"
ONFAIL_P1="$(eic_field 'DestinationConfig.OnFailure.Destination')"
echo "    Phase 1 async-invoke config: MaxAge=${MAXAGE_P1} Retries=${RETRIES_P1} OnFailure=${ONFAIL_P1}"
[ "${MAXAGE_P1}" = "120" ] || { echo "FAIL: expected MaxAge 120, got '${MAXAGE_P1}'" >&2; exit 1; }
[ "${RETRIES_P1}" = "1" ] || { echo "FAIL: expected Retries 1, got '${RETRIES_P1}'" >&2; exit 1; }
case "${ONFAIL_P1}" in
  *":${DLQ_NAME}") ;;
  *) echo "FAIL: expected OnFailure -> ${DLQ_NAME}, got '${ONFAIL_P1}'" >&2; exit 1 ;;
esac
echo "    Phase 1 config reached AWS"

echo "==> Phase 1.5: EventInvokeConfig shows no drift"
DRIFT_OUT="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1 || true)"
if grep -q 'AWS::Lambda::EventInvokeConfig' <<<"${DRIFT_OUT}"; then
  echo "FAIL: cdkd drift reported phantom drift on the EventInvokeConfig:" >&2
  printf '%s\n' "${DRIFT_OUT}" | grep -A4 'EventInvokeConfig' >&2
  exit 1
fi
echo "    EventInvokeConfig is drift-clean"

EIC_TYPE="AWS::Lambda::EventInvokeConfig"
eic_record() { # usage: eic_record <jq path under the resource>; prints "" when absent
  local state
  state=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -) || return 1
  echo "${state}" | jq -r --arg t "${EIC_TYPE}" "[.resources | to_entries[] | select(.value.resourceType == \$t) | .value${1}] | first // \"\""
}
EIC_ID=$(eic_record .physicalId)
EIC_LOGICAL=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r --arg t "${EIC_TYPE}" '[.resources | to_entries[] | select(.value.resourceType == $t) | .key] | first // ""')
[ "${EIC_ID}" = "${FN_NAME}|\$LATEST" ] || { echo "FAIL: #4091 premise: EventInvokeConfig physicalId is '${EIC_ID}', expected '${FN_NAME}|\$LATEST'" >&2; exit 1; }
PRE_LAYER=$(eic_record .provisionedBy)
[ "${PRE_LAYER}" = "sdk" ] || { echo "FAIL: #4091 premise: the EventInvokeConfig is provisionedBy '${PRE_LAYER}' before seeding, expected sdk" >&2; exit 1; }
CC_FN=$(aws cloudcontrol get-resource --type-name "${EIC_TYPE}" --identifier "${EIC_ID}" \
  --region "${REGION}" --query 'ResourceDescription.Identifier' --output text)
[ "${CC_FN}" = "${EIC_ID}" ] || { echo "FAIL: #4091: Cloud Control's identifier '${CC_FN}' differs from cdkd's physicalId '${EIC_ID}'" >&2; exit 1; }
echo "    OK: Cloud Control addresses the EventInvokeConfig by cdkd's physicalId (${EIC_ID})"
echo "==> Phase 1.6: seed the EventInvokeConfig record to provisionedBy=cc-api"
# Keep these as assignments: a failed read or jq must abort under `set -e`, not upload an empty
# state file.
SEED_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)
SEEDED=$(echo "${SEED_STATE}" | jq --arg t "${EIC_TYPE}" '.resources |= with_entries(if .value.resourceType == $t then .value.provisionedBy = "cc-api" else . end)')
printf '%s\n' "${SEEDED}" | aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null
SEEDED_LAYER=$(eic_record .provisionedBy)
[ "${SEEDED_LAYER}" = "cc-api" ] || { echo "FAIL: #4091: seeding the record to cc-api did not stick (got '${SEEDED_LAYER}')" >&2; exit 1; }

echo "==> Phase 2: re-deploy with maxEventAge 5 min / retryAttempts 2 (UPDATE)"
DEPLOY_P2_LOG="$(mktemp)"
if ! CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${DEPLOY_P2_LOG}" 2>&1; then
  cat "${DEPLOY_P2_LOG}" >&2
  rm -f "${DEPLOY_P2_LOG}"
  echo "FAIL: the phase 2 UPDATE over a cc-api EventInvokeConfig record failed (#4091)" >&2
  exit 1
fi
DEPLOY_P2_PLAIN="$(sed $'s/\x1b\\[[0-9;]*m//g' "${DEPLOY_P2_LOG}")"
rm -f "${DEPLOY_P2_LOG}"
DEPLOY_P2_LOG=""
printf '%s\n' "${DEPLOY_P2_PLAIN}"
POST_LAYER=$(eic_record .provisionedBy)
POST_ID=$(eic_record .physicalId)
[ "${POST_LAYER}" = "sdk" ] || { echo "FAIL: #4091: the cc-api record did not flip back to sdk (got '${POST_LAYER}')" >&2; exit 1; }
[ "${POST_ID}" = "${EIC_ID}" ] || { echo "FAIL: #4091: the flip changed the physicalId (${EIC_ID} -> ${POST_ID})" >&2; exit 1; }
# The id is name-keyed, so delete + create keeps it: the deploy log is the only witness of a
# replacement.
if grep -F "${EIC_LOGICAL}" <<<"${DEPLOY_P2_PLAIN}" | grep -qi 'replac'; then
  echo "FAIL: #4091: the flip REPLACED ${EIC_LOGICAL} instead of updating it in place:" >&2
  grep -F "${EIC_LOGICAL}" <<<"${DEPLOY_P2_PLAIN}" | grep -i 'replac' >&2
  exit 1
fi
if ! grep -qF "${EIC_LOGICAL} (${EIC_TYPE}): moving to the SDK provider" <<<"${DEPLOY_P2_PLAIN}"; then
  echo "FAIL: #4091: the record flipped, but no 'moving to the SDK provider' line names ${EIC_LOGICAL} -- the wording drifted" >&2
  exit 1
fi
echo "    OK: the cc-api record returned to the SDK provider in place (#4091)"

MAXAGE_P2="$(eic_field 'MaximumEventAgeInSeconds')"
RETRIES_P2="$(eic_field 'MaximumRetryAttempts')"
ONFAIL_P2="$(eic_field 'DestinationConfig.OnFailure.Destination')"
echo "    Phase 2 async-invoke config: MaxAge=${MAXAGE_P2} Retries=${RETRIES_P2} OnFailure=${ONFAIL_P2}"
[ "${MAXAGE_P2}" = "300" ] || { echo "FAIL: expected MaxAge 300 after update, got '${MAXAGE_P2}'" >&2; exit 1; }
[ "${RETRIES_P2}" = "2" ] || { echo "FAIL: expected Retries 2 after update, got '${RETRIES_P2}'" >&2; exit 1; }
case "${ONFAIL_P2}" in
  *":${DLQ_NAME}") ;;
  *) echo "FAIL: expected OnFailure -> ${DLQ_NAME} preserved after update, got '${ONFAIL_P2}'" >&2; exit 1 ;;
esac
echo "    Phase 2 UPDATE reached AWS (the change that was undeployable pre-fix)"

echo "==> Phase 2b: re-spell FunctionName as the function ARN (same function)"
DEPLOY_2B_LOG="$(mktemp)"
if ! CDKD_TEST_UPDATE=true CDKD_TEST_FN_ARN=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${DEPLOY_2B_LOG}" 2>&1; then
  cat "${DEPLOY_2B_LOG}" >&2
  rm -f "${DEPLOY_2B_LOG}"
  echo "FAIL: #4118: the re-spelled FunctionName deploy failed" >&2
  exit 1
fi
DEPLOY_2B_PLAIN="$(sed $'s/\x1b\\[[0-9;]*m//g' "${DEPLOY_2B_LOG}")"
rm -f "${DEPLOY_2B_LOG}"
DEPLOY_2B_LOG=""
printf '%s\n' "${DEPLOY_2B_PLAIN}"
if grep -F "${EIC_LOGICAL}" <<<"${DEPLOY_2B_PLAIN}" | grep -qi 'replac'; then
  echo "FAIL: #4118: re-spelling FunctionName REPLACED ${EIC_LOGICAL}:" >&2
  grep -F "${EIC_LOGICAL}" <<<"${DEPLOY_2B_PLAIN}" | grep -i 'replac' >&2
  exit 1
fi
RECORDED_FN=$(eic_record .properties.FunctionName)
case "${RECORDED_FN}" in
  arn:*":function:${FN_NAME}") ;;
  *) echo "FAIL: #4118: the record's FunctionName is '${RECORDED_FN}', expected the function ARN (the deploy did not apply the re-spelling)" >&2; exit 1 ;;
esac
POST_ID=$(eic_record .physicalId)
[ "${POST_ID}" = "${EIC_ID}" ] || { echo "FAIL: #4118: the physicalId changed (${EIC_ID} -> ${POST_ID})" >&2; exit 1; }
MAXAGE_2B="$(eic_field 'MaximumEventAgeInSeconds')"
RETRIES_2B="$(eic_field 'MaximumRetryAttempts')"
ONFAIL_2B="$(eic_field 'DestinationConfig.OnFailure.Destination')"
[ "${MAXAGE_2B}" = "300" ] && [ "${RETRIES_2B}" = "2" ] || { echo "FAIL: #4118: the async-invoke config is MaxAge=${MAXAGE_2B} Retries=${RETRIES_2B}, expected 300 / 2" >&2; exit 1; }
case "${ONFAIL_2B}" in
  *":${DLQ_NAME}") ;;
  *) echo "FAIL: #4118: OnFailure is '${ONFAIL_2B}', expected ${DLQ_NAME}" >&2; exit 1 ;;
esac
echo "    OK: the re-spelled FunctionName updated in place and the config survived (#4118)"

echo "==> Phase 2c0: add the custom resource (returns the NAME), not yet wired"
CDKD_TEST_UPDATE=true CDKD_TEST_FN_ARN=true CDKD_TEST_FN_VIA_CR=name node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
echo "==> Phase 2c: feed FunctionName from the custom resource (the NAME)"
CDKD_TEST_UPDATE=true CDKD_TEST_FN_ARN=true CDKD_TEST_FN_VIA_CR=name CDKD_TEST_FN_WIRE=true \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
RECORDED_2C=$(eic_record .properties.FunctionName)
[ "${RECORDED_2C}" = "${FN_NAME}" ] || { echo "FAIL: #4134 premise: after 2c the record's FunctionName is '${RECORDED_2C}', expected '${FN_NAME}'" >&2; exit 1; }
MAXAGE_2C="$(eic_field 'MaximumEventAgeInSeconds')"
[ "${MAXAGE_2C}" = "300" ] || { echo "FAIL: #4134 premise: after 2c the async-invoke config is MaxAge=${MAXAGE_2C}, expected 300" >&2; exit 1; }
echo "==> Phase 2d: flip the custom resource to return the ARN (propagated ceiling)"
DEPLOY_2D_LOG="$(mktemp)"
if ! CDKD_TEST_UPDATE=true CDKD_TEST_FN_ARN=true CDKD_TEST_FN_VIA_CR=arn CDKD_TEST_FN_WIRE=true \
  node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${DEPLOY_2D_LOG}" 2>&1; then
  cat "${DEPLOY_2D_LOG}" >&2
  rm -f "${DEPLOY_2D_LOG}"
  echo "FAIL: #4134: the propagated re-spelling deploy failed" >&2
  exit 1
fi
DEPLOY_2D_PLAIN="$(sed $'s/\x1b\\[[0-9;]*m//g' "${DEPLOY_2D_LOG}")"
rm -f "${DEPLOY_2D_LOG}"
DEPLOY_2D_LOG=""
printf '%s\n' "${DEPLOY_2D_PLAIN}"
if grep -F "${EIC_LOGICAL}" <<<"${DEPLOY_2D_PLAIN}" | grep -qi 'replac'; then
  echo "FAIL: #4134: the propagated re-spelling REPLACED ${EIC_LOGICAL}:" >&2
  grep -F "${EIC_LOGICAL}" <<<"${DEPLOY_2D_PLAIN}" | grep -i 'replac' >&2
  exit 1
fi
RECORDED_2D=$(eic_record .properties.FunctionName)
case "${RECORDED_2D}" in
  arn:*":function:${FN_NAME}") ;;
  *) echo "FAIL: #4134: after 2d the record's FunctionName is '${RECORDED_2D}', expected the function ARN (the CR flip did not reach the config)" >&2; exit 1 ;;
esac
MAXAGE_2D="$(eic_field 'MaximumEventAgeInSeconds')"
RETRIES_2D="$(eic_field 'MaximumRetryAttempts')"
[ "${MAXAGE_2D}" = "300" ] && [ "${RETRIES_2D}" = "2" ] || { echo "FAIL: #4134: the async-invoke config is MaxAge=${MAXAGE_2D} Retries=${RETRIES_2D} after the propagated move, expected 300 / 2" >&2; exit 1; }
echo "    OK: the propagated same-function move updated the config in place and it survived (#4134)"

removal_env() { # usage: removal_env <phase> <command...>
  local phase="$1"
  shift
  CDKD_TEST_UPDATE=true CDKD_TEST_FN_ARN=true CDKD_TEST_FN_VIA_CR=arn CDKD_TEST_FN_WIRE=true \
    CDKD_TEST_REMOVAL="${phase}" "$@"
}
synth_eic_keys() { # usage: synth_eic_keys <phase>; prints the config's property keys, sorted
  removal_env "$1" node "${LOCAL_DIST}" synth --region "${REGION}" >/dev/null
  jq -r '[.Resources[] | select(.Type == "AWS::Lambda::EventInvokeConfig") | .Properties | keys[]] | sort | join(",")' \
    "cdk.out/${STACK}.template.json"
}
assert_dlq_kept() { # usage: assert_dlq_kept <phase>
  local onfail
  onfail="$(eic_field 'DestinationConfig.OnFailure.Destination')"
  case "${onfail}" in
    *":${DLQ_NAME}") ;;
    *) echo "FAIL: #7538 $1: expected OnFailure -> ${DLQ_NAME} kept, got '${onfail}'" >&2; exit 1 ;;
  esac
}

echo "==> Phase 2e: delete MaximumRetryAttempts + DestinationConfig, MaxAge 180"
KEYS_2E="$(synth_eic_keys retry-dest)"
[ "${KEYS_2E}" = "FunctionName,MaximumEventAgeInSeconds,Qualifier" ] ||
  { echo "FAIL: #7538 2e premise: the synthesized config declares '${KEYS_2E}'" >&2; exit 1; }
removal_env retry-dest node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
MAXAGE_2E="$(eic_field 'MaximumEventAgeInSeconds')"
RETRIES_2E="$(eic_field 'MaximumRetryAttempts')"
[ "${MAXAGE_2E}" = "180" ] || { echo "FAIL: #7538 2e premise: MaxAge is '${MAXAGE_2E}', expected 180 (the update did not run)" >&2; exit 1; }
[ "${RETRIES_2E}" = "2" ] || { echo "FAIL: #7538 2e: Retries is '${RETRIES_2E}' after its removal, expected 2 kept (CloudFormation keeps it)" >&2; exit 1; }
assert_dlq_kept 2e
echo "    OK: the removed Retries and DLQ stayed live"

echo "==> Phase 2f: delete MaxAge + DestinationConfig, Retries 0"
KEYS_2F="$(synth_eic_keys age-dest)"
[ "${KEYS_2F}" = "FunctionName,MaximumRetryAttempts,Qualifier" ] ||
  { echo "FAIL: #7538 2f premise: the synthesized config declares '${KEYS_2F}'" >&2; exit 1; }
removal_env age-dest node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
MAXAGE_2F="$(eic_field 'MaximumEventAgeInSeconds')"
RETRIES_2F="$(eic_field 'MaximumRetryAttempts')"
[ "${RETRIES_2F}" = "0" ] || { echo "FAIL: #7538 2f premise: Retries is '${RETRIES_2F}', expected 0 (the update did not run)" >&2; exit 1; }
[ "${MAXAGE_2F}" = "180" ] || { echo "FAIL: #7538 2f: MaxAge is '${MAXAGE_2F}' after its removal, expected 180 kept (CloudFormation keeps it)" >&2; exit 1; }
assert_dlq_kept 2f
echo "    OK: the removed MaxAge and DLQ stayed live"

echo "==> Phase 2r: MaxAge 600 beside a queue SQS refuses (expect a rollback)"
DEPLOY_2R_LOG="$(mktemp)"
if removal_env rollback node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --verbose >"${DEPLOY_2R_LOG}" 2>&1; then
  tail -30 "${DEPLOY_2R_LOG}" >&2
  echo "FAIL: #7538 2r: the deploy with the refused queue succeeded" >&2
  exit 1
fi
DEPLOY_2R_PLAIN="$(sed $'s/\x1b\\[[0-9;]*m//g' "${DEPLOY_2R_LOG}")"
rm -f "${DEPLOY_2R_LOG}"
DEPLOY_2R_LOG=""
MAXAGE_2R="$(eic_field 'MaximumEventAgeInSeconds')"
RETRIES_2R="$(eic_field 'MaximumRetryAttempts')"
[ "${MAXAGE_2R}" = "180" ] || { echo "FAIL: #7538 2r: MaxAge is '${MAXAGE_2R}' after the rollback, expected 180 put back" >&2; exit 1; }
[ "${RETRIES_2R}" = "0" ] || { echo "FAIL: #7538 2r: Retries is '${RETRIES_2R}' after the rollback, expected 0" >&2; exit 1; }
assert_dlq_kept 2r
N_2R="$(grep -cF "Successfully updated Lambda EventInvokeConfig ${EIC_LOGICAL}" <<<"${DEPLOY_2R_PLAIN}" || true)"
[ "${N_2R}" -ge 2 ] ||
  { printf '%s\n' "${DEPLOY_2R_PLAIN}" | tail -30 >&2; echo "FAIL: #7538 2r: expected the forward and the rollback write of the config, saw ${N_2R}" >&2; exit 1; }
grep -iE "DoomedQueue.*(fail|error)|(fail|error).*DoomedQueue" <<<"${DEPLOY_2R_PLAIN}" >/dev/null ||
  { printf '%s\n' "${DEPLOY_2R_PLAIN}" | tail -30 >&2; echo "FAIL: #7538 2r: no failure line names DoomedQueue" >&2; exit 1; }
grep -qiF "rollback completed" <<<"${DEPLOY_2R_PLAIN}" ||
  { printf '%s\n' "${DEPLOY_2R_PLAIN}" | tail -30 >&2; echo "FAIL: #7538 2r: the failed deploy did not report a completed rollback" >&2; exit 1; }
if grep -qiE "Rollback completed with [0-9]+ failed|Rollback failed|recorded no usable pre-deploy reading|AWS refused the pre-deploy configuration" <<<"${DEPLOY_2R_PLAIN}"; then
  printf '%s\n' "${DEPLOY_2R_PLAIN}" | tail -30 >&2
  echo "FAIL: #7538 2r: the rollback failed or did not restore from the observed snapshot" >&2
  exit 1
fi
echo "    OK: the rollback put back MaxAge 180 and the DLQ from the observed snapshot"

echo "==> Phase 3: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

assert_gone "function ${FN_NAME} still exists after destroy" aws lambda get-function-configuration --function-name "${FN_NAME}" --region "${REGION}"
echo "    function deleted"
assert_gone "custom-resource handler still exists after destroy" aws lambda get-function-configuration --function-name cdkd-event-invoke-config-update-test-cr --region "${REGION}"
echo "    custom-resource handler deleted (its log group is removed by cleanup)"

assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    cdkd state removed"

echo "[verify] PASS — Lambda EventInvokeConfig deploy + UPDATE (maxEventAge/retryAttempts change) reach AWS via the SDK provider, all 3 phases passed"
