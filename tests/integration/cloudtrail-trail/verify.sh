#!/bin/bash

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
. ../revert-identity.sh

STACK="CdkdCloudTrailTrailExample"
# bin/app.ts pins this Region, so an ambient AWS_REGION must not move the assertions elsewhere.
REGION="us-east-1"
export AWS_REGION="${REGION}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
P2_LOG=""
P1D_LOG=""
REVERT_WORK=""

ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
TRAIL_NAME="cdkd-integ-ct-${ACCOUNT_ID}"
SILENT_TRAIL_NAME="cdkd-integ-ct-silent-${ACCOUNT_ID}"
DROPPED_TRAIL_NAME="cdkd-integ-ct-dropped-${ACCOUNT_ID}"
BUCKET_NAME="cdkd-integ-ct-${ACCOUNT_ID}"
TOPIC_NAME="cdkd-integ-ct-${ACCOUNT_ID}"
LOG_GROUP="/aws/cloudtrail/cdkd-integ-${ACCOUNT_ID}"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

. ../cr-log-groups.sh

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -n "${REVERT_WORK:-}" ]; then
    rm -f "${REVERT_WORK}/revert-ids-2b-before" "${REVERT_WORK}/revert-ids-2b-after" "${REVERT_WORK}/revert-2b.log" \
      "${REVERT_WORK}/revert-ids-2d-before" "${REVERT_WORK}/revert-ids-2d-after" "${REVERT_WORK}/revert-2d.log" \
      "${REVERT_WORK}/revert-ids-2f-before" "${REVERT_WORK}/revert-ids-2f-after" "${REVERT_WORK}/revert-2f.log"
    rmdir "${REVERT_WORK}" 2>/dev/null
  fi
  state_destroy_rc=1
  if [ -x "${LOCAL_DIST}" ]; then
    # `--state-bucket` is required: otherwise cdk.json's placeholder bucket is used and resources
    # leak.
    node "${LOCAL_DIST}" state destroy "${STACK}" --region "${REGION}" \
      --state-bucket "${STATE_BUCKET:-}" --yes >/dev/null 2>&1
    state_destroy_rc=$?
  fi
  aws cloudtrail delete-trail --name "${TRAIL_NAME}" --region "${REGION}" >/dev/null 2>&1
  aws cloudtrail delete-trail --name "${SILENT_TRAIL_NAME}" --region "${REGION}" >/dev/null 2>&1
  aws cloudtrail delete-trail --name "${DROPPED_TRAIL_NAME}" --region "${REGION}" >/dev/null 2>&1
  aws s3 rm "s3://${BUCKET_NAME}" --recursive >/dev/null 2>&1
  aws s3api delete-bucket --bucket "${BUCKET_NAME}" --region "${REGION}" >/dev/null 2>&1
  aws sns delete-topic --topic-arn "arn:aws:sns:${REGION}:${ACCOUNT_ID}:${TOPIC_NAME}" >/dev/null 2>&1
  aws logs delete-log-group --log-group-name "${LOG_GROUP}" --region "${REGION}" >/dev/null 2>&1
  if [ -n "${STATE_BUCKET:-}" ]; then
    # Remove state.json only if destroy succeeded: it is the only pointer to leftover resources.
    if [ "${state_destroy_rc:-1}" -eq 0 ]; then
      aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    fi
    # Sweep lock.json unconditionally: a stranded lock itself makes `state destroy` fail.
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  [ -n "${P2_LOG}" ] && rm -f "${P2_LOG}"
  [ -n "${P1D_LOG}" ] && rm -f "${P1D_LOG}"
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
  echo "FAIL: local binary not built at ${LOCAL_DIST} -- run 'vp run build' from repo root first" >&2
  exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  npm install
fi

echo "==> Pre-run cleanup"
cleanup

trail_field() { # usage: trail_field <jq-path>
  aws cloudtrail get-trail --name "${TRAIL_NAME}" --region "${REGION}" --output json \
    | jq -r "(.Trail | $1) | tostring"
}

assert_field() { # usage: assert_field <description> <jq-path> <expected>
  local desc="$1" path="$2" want="$3" got
  got="$(trail_field "${path}")"
  if [ "${got}" != "${want}" ]; then
    echo "FAIL: ${desc}: expected '${want}', got '${got}'" >&2
    exit 1
  fi
  echo "    ok: ${desc} = ${got}"
}

global_events_of() { # usage: global_events_of <trail-name>
  aws cloudtrail get-trail --name "$1" --region "${REGION}" --output json \
    | jq -r '.Trail | "\(.IsMultiRegionTrail) \(.IncludeGlobalServiceEvents)"'
}

assert_global_events() { # usage: assert_global_events <phase> <logical-id> <trail-name> <multi-region> <global-events>
  local got
  got="$(global_events_of "$3")"
  if [ "${got}" != "$4 $5" ]; then
    echo "FAIL [phase $1 / #9010]: $2 IsMultiRegionTrail / IncludeGlobalServiceEvents: expected '$4 $5', got '${got}'" >&2
    exit 1
  fi
  echo "    ok: phase $1 $2 IsMultiRegionTrail / IncludeGlobalServiceEvents = ${got}"
}

echo "==> Phase 1: deploy with the local binary"
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

echo "==> Phase 1: assert every optional field landed"
assert_field "S3KeyPrefix"                '.S3KeyPrefix'                'integprefix'
assert_field "SnsTopicName"               '.SnsTopicName'               "${TOPIC_NAME}"
assert_field "IsMultiRegionTrail"         '.IsMultiRegionTrail'         'true'
assert_field "LogFileValidationEnabled"   '.LogFileValidationEnabled'   'true'
assert_field "IncludeGlobalServiceEvents" '.IncludeGlobalServiceEvents' 'true'
assert_global_events 1 SilentTrail "${SILENT_TRAIL_NAME}" false false
assert_global_events 1 DroppedTrail "${DROPPED_TRAIL_NAME}" false true

event_selector_field() { # usage: event_selector_field <jq-path>
  aws cloudtrail get-event-selectors --trail-name "${TRAIL_NAME}" --region "${REGION}" \
    --output json | jq -r "$1 | tostring"
}
assert_event_selector() { # usage: assert_event_selector <description> <jq-path> <expected>
  local desc="$1" path="$2" want="$3" got
  got="$(event_selector_field "${path}")"
  if [ "${got}" != "${want}" ]; then
    echo "FAIL: ${desc}: expected '${want}', got '${got}'" >&2
    exit 1
  fi
  echo "    ok: ${desc} = ${got}"
}
assert_event_selector "EventSelectors count" '(.EventSelectors | length)' '1'
assert_event_selector "EventSelectors ReadWriteType" '.EventSelectors[0].ReadWriteType' 'WriteOnly'
assert_event_selector "DataResources[0] Values" '.EventSelectors[0].DataResources[0].Values' '["arn:aws:lambda"]'

assert_field "RecursiveLogging" '.RecursiveLogging' 'false'
STATE_P1="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")"
TRAIL_PROVISIONED_BY_P1="$(printf '%s' "${STATE_P1}" | jq -r '.resources.Trail.provisionedBy // "<absent>"')"
if [ "${TRAIL_PROVISIONED_BY_P1}" != "sdk" ]; then
  echo "FAIL: AWS::CloudTrail::Trail routing layer is '${TRAIL_PROVISIONED_BY_P1}', expected 'sdk' (RecursiveLogging still routes it to Cloud Control, #6166)" >&2
  exit 1
fi
echo "    ok: trail with RecursiveLogging stayed on the SDK route"

KMS_KEY_P1="$(trail_field '.KmsKeyId')"
if [ -z "${KMS_KEY_P1}" ] || [ "${KMS_KEY_P1}" = "null" ]; then
  echo "FAIL: phase 1 did not configure KMSKeyId (got '${KMS_KEY_P1}')" >&2
  exit 1
fi
echo "    ok: KMSKeyId configured = ${KMS_KEY_P1}"

CW_GROUP_P1="$(trail_field '.CloudWatchLogsLogGroupArn')"
CW_ROLE_P1="$(trail_field '.CloudWatchLogsRoleArn')"
if [ -z "${CW_GROUP_P1}" ] || [ -z "${CW_ROLE_P1}" ] ||
   [ "${CW_GROUP_P1}" = "null" ] || [ "${CW_ROLE_P1}" = "null" ]; then
  echo "FAIL: phase 1 did not configure the CloudWatch Logs pair (group=${CW_GROUP_P1} role=${CW_ROLE_P1})" >&2
  exit 1
fi
echo "    ok: CloudWatch Logs pair configured"

echo "==> Phase 1b: redeploy with CDKD_TEST_DROP_VALUES=true (Values removed)"
P1B_LOG="$(mktemp)"
if ! CDKD_TEST_DROP_VALUES=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes >"${P1B_LOG}" 2>&1; then
  cat "${P1B_LOG}"
  rm -f "${P1B_LOG}"
  echo "FAIL [phase 1b]: removing DataResources[0].Values failed the deploy (issue #7867)" >&2
  exit 1
fi
rm -f "${P1B_LOG}"
echo "==> Phase 1b: the data resource must read back Values: []"
assert_event_selector "DataResources[0] has Values" '.EventSelectors[0].DataResources[0] | has("Values")' 'true'
assert_event_selector "DataResources[0] Values emptied" '.EventSelectors[0].DataResources[0].Values' '[]'
assert_event_selector "DataResources[0] Type kept" '.EventSelectors[0].DataResources[0].Type' 'AWS::Lambda::Function'
assert_event_selector "EventSelectors ReadWriteType kept" '.EventSelectors[0].ReadWriteType' 'WriteOnly'
echo "==> Phase 1b: drift must be clean"
CDKD_TEST_DROP_VALUES=true node "${LOCAL_DIST}" drift "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}"
echo "    ok: phase 1b drift is clean"

# IAM can propagate before the trail update arrives, which proves nothing: try again.
P1D_LOG="$(mktemp)"
GRANT_REFUSED=""
for round in 1 2 3; do
  echo "==> Phase 1c: take the role's CloudWatch Logs grant away (round ${round})"
  CDKD_TEST_GRANT_OFF=true node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" \
    --yes
  assert_field "S3KeyPrefix without the grant" '.S3KeyPrefix' 'grantoff'
  # The removal has to reach CloudTrail, or the next update meets no refusal.
  sleep 30

  echo "==> Phase 1d: give the grant back; the trail update follows it at once (#9941)"
  if ! node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" \
    --verbose --yes >"${P1D_LOG}" 2>&1; then
    tail -40 "${P1D_LOG}" >&2
    echo "FAIL [phase 1d / #9941]: the trail update failed while the grant was propagating" >&2
    exit 1
  fi
  assert_field "S3KeyPrefix with the grant back" '.S3KeyPrefix' 'integprefix'
  assert_field "CloudWatch Logs role with the grant back" '.CloudWatchLogsRoleArn' "${CW_ROLE_P1}"
  if grep -q 'Verify in IAM that the role has adequate permissions' "${P1D_LOG}"; then
    GRANT_REFUSED=yes
    break
  fi
done
if [ -z "${GRANT_REFUSED}" ]; then
  tail -40 "${P1D_LOG}" >&2
  echo "FAIL [phase 1d premise]: CloudTrail never refused the grant in 3 rounds, so this run proves no retry" >&2
  exit 1
fi
echo "    ok: CloudTrail refused the grant while it propagated, and the update was sent again"

echo "==> Phase 2: redeploy with CDKD_TEST_REMOVAL=true (drops every optional field)"
P2_LOG="$(mktemp)"
if ! CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes >"${P2_LOG}" 2>&1; then
  cat "${P2_LOG}"
  rm -f "${P2_LOG}"
  echo "FAIL: Phase 2 removal redeploy failed" >&2
  exit 1
fi
P2_PLAIN="$(sed $'s/\x1b\\[[0-9;]*m//g' "${P2_LOG}")"
rm -f "${P2_LOG}"
printf '%s\n' "${P2_PLAIN}" | sed 's/^/  /'

# Here-strings, not `printf | grep -q`: under pipefail an early exit can SIGPIPE the writer and
# hide a hit.
P2_TRAIL_LINES="$(grep -F "(AWS::CloudTrail::Trail)" <<<"${P2_PLAIN}" || true)"
P2_REMOVED_LINES="$(grep -E "(was|were) removed from the template" <<<"${P2_TRAIL_LINES}" || true)"
P2_KEPT_LINE="): property RecursiveLogging was removed from the template"
if [ -z "${P2_REMOVED_LINES}" ] || [ "$(wc -l <<<"${P2_REMOVED_LINES}" | tr -d ' ')" != "1" ] ||
   ! grep -qF "${P2_KEPT_LINE}" <<<"${P2_REMOVED_LINES}"; then
  echo "FAIL [phase 2]: expected exactly one kept-removal warning naming only RecursiveLogging (issues #5541, #6166), got:" >&2
  printf '%s\n' "${P2_TRAIL_LINES:-<no trail lines>}" >&2
  exit 1
fi
echo "    ok: the kept-removal warning names RecursiveLogging alone"

echo "==> Phase 2: the six UpdateTrail fields CFn RESETS must be cleared"
assert_field "S3KeyPrefix reset"                '.S3KeyPrefix'                'null'
assert_field "SnsTopicName reset"               '.SnsTopicName'               'null'
assert_field "KMSKeyId reset"                   '.KmsKeyId'                   'null'
assert_field "IsMultiRegionTrail reset"         '.IsMultiRegionTrail'         'false'
assert_field "LogFileValidationEnabled reset"   '.LogFileValidationEnabled'   'false'
assert_field "IncludeGlobalServiceEvents reset" '.IncludeGlobalServiceEvents' 'false'
assert_field "RecursiveLogging kept" '.RecursiveLogging' 'false'
assert_global_events 2 SilentTrail "${SILENT_TRAIL_NAME}" true true
assert_global_events 2 DroppedTrail "${DROPPED_TRAIL_NAME}" false false

KEY_STATE_P2="$(aws kms describe-key --key-id "${KMS_KEY_P1}" --region "${REGION}" \
  --query 'KeyMetadata.KeyState' --output text)"
if [ "${KEY_STATE_P2}" != "Enabled" ]; then
  echo "FAIL: the trail KMS key must still be Enabled after the removal redeploy (only the trail's reference is dropped), got '${KEY_STATE_P2}'" >&2
  exit 1
fi
echo "    ok: trail KMS key still Enabled — phase 2 removed the reference, not the key"

echo "==> Phase 2: EventSelectors must be RESET to the AWS default"
assert_event_selector "EventSelectors count after removal" '(.EventSelectors | length)' '1'
assert_event_selector "EventSelectors ReadWriteType reset" '.EventSelectors[0].ReadWriteType' 'All'

echo "==> Phase 2: the CloudWatch Logs pair CFn RETAINS must be unchanged"
assert_field "CloudWatchLogsLogGroupArn retained" '.CloudWatchLogsLogGroupArn' "${CW_GROUP_P1}"
assert_field "CloudWatchLogsRoleArn retained"     '.CloudWatchLogsRoleArn'     "${CW_ROLE_P1}"

echo "==> Phase 2: the post-removal state must not report DRIFT"
# Use `drift`, not `diff`: state properties come from the same template, so `diff` cannot fail
# here.
CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" drift "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}"
echo "    ok: post-removal drift is clean"

# Order matters: clear the pair out of band, re-baseline it as unwired, then re-enable it out of
# band.
echo "==> Phase 2b: clearing the CloudWatch Logs pair out-of-band"
aws cloudtrail update-trail --name "${TRAIL_NAME}" --region "${REGION}" \
  --cloud-watch-logs-log-group-arn '' --cloud-watch-logs-role-arn '' >/dev/null
assert_field "CloudWatchLogsLogGroupArn cleared" '.CloudWatchLogsLogGroupArn' 'null'

echo "==> Phase 2b: re-baselining state from AWS (drift --accept)"
CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" drift "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --accept --yes

echo "==> Phase 2b: re-enabling the pair out-of-band (the console-side enable)"
aws cloudtrail update-trail --name "${TRAIL_NAME}" --region "${REGION}" \
  --cloud-watch-logs-log-group-arn "${CW_GROUP_P1}" \
  --cloud-watch-logs-role-arn "${CW_ROLE_P1}" >/dev/null
assert_field "CloudWatchLogsLogGroupArn re-enabled" '.CloudWatchLogsLogGroupArn' "${CW_GROUP_P1}"

echo "==> Phase 2b: drift MUST report the enable"
# drift exit codes: 0 clean, 1 drift, 2 error; require exactly 1.
set +e
CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" drift "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}"
DRIFT_RC=$?
set -e
if [ "${DRIFT_RC}" -ne 1 ]; then
  echo "FAIL: a console-side CloudWatch Logs enable was not reported as drift (cdkd drift rc=${DRIFT_RC}, expected 1)" >&2
  exit 1
fi
echo "    ok: console-side CloudWatch Logs enable reported as drift"

echo "==> Phase 2b: drift --revert MUST actually undo the enable"
REVERT_WORK="$(mktemp -d)"
revert_identity_snapshot "${REVERT_WORK}/revert-ids-2b-before" "${STACK}" Trail || exit 1
set +e
CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" drift "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --revert --yes > "${REVERT_WORK}/revert-2b.log" 2>&1
REVERT_RC=$?
set -e
cat "${REVERT_WORK}/revert-2b.log"
revert_identity_verify "${REVERT_WORK}/revert-ids-2b-before" "${REVERT_WORK}/revert-ids-2b-after" 1 "${REVERT_WORK}/revert-2b.log" || exit 1
if [ "${REVERT_RC}" -ne 0 ]; then
  echo "FAIL: drift --revert exited ${REVERT_RC}, expected 0" >&2
  exit 1
fi
assert_field "CloudWatchLogsLogGroupArn re-cleared by --revert" '.CloudWatchLogsLogGroupArn' 'null'
assert_field "CloudWatchLogsRoleArn re-cleared by --revert" '.CloudWatchLogsRoleArn' 'null'

echo "==> Phase 2b: drift must be clean after the revert"
CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" drift "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}"
echo "    ok: drift clean after --revert"

echo "==> Phase 2c: redeploy with CDKD_TEST_ADVANCED=true (advanced selectors + aggregation)"
CDKD_TEST_REMOVAL=true CDKD_TEST_ADVANCED=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

event_config_field() { # usage: event_config_field <jq-path>
  aws cloudtrail get-event-configuration --trail-name "${TRAIL_NAME}" --region "${REGION}" \
    --output json | jq -r "$1 | tostring"
}
assert_event_config() { # usage: assert_event_config <description> <jq-path> <expected>
  local desc="$1" path="$2" want="$3" got
  got="$(event_config_field "${path}")"
  if [ "${got}" != "${want}" ]; then
    echo "FAIL: ${desc}: expected '${want}', got '${got}'" >&2
    exit 1
  fi
  echo "    ok: ${desc} = ${got}"
}

STATE_P2C="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")"
TRAIL_PROVISIONED_BY="$(printf '%s' "${STATE_P2C}" | jq -r '.resources.Trail.provisionedBy // "<absent>"')"
if [ "${TRAIL_PROVISIONED_BY}" != "sdk" ]; then
  echo "FAIL: AWS::CloudTrail::Trail routing layer is '${TRAIL_PROVISIONED_BY}', expected 'sdk' (AdvancedEventSelectors / AggregationConfigurations still route it to Cloud Control, #2762)" >&2
  exit 1
fi
echo "    ok: trail stayed on the SDK route"

assert_event_selector "AdvancedEventSelectors count" '(.AdvancedEventSelectors | length)' '1'
assert_event_selector "AdvancedEventSelectors name" '.AdvancedEventSelectors[0].Name' 'cdkd-integ-s3-data'
assert_event_selector "AdvancedEventSelectors field count" '(.AdvancedEventSelectors[0].FieldSelectors | length)' '3'
assert_event_selector "basic EventSelectors replaced" '(.EventSelectors | length)' '0'
assert_event_config "AggregationConfigurations count" '(.AggregationConfigurations | length)' '1'
assert_event_config "AggregationConfigurations category" '.AggregationConfigurations[0].EventCategory' 'Data'
assert_event_config "AggregationConfigurations templates" '(.AggregationConfigurations[0].Templates | sort | join(" "))' 'API_ACTIVITY'

# Turning multi-region off leaves the undeclared member alone: the trail may predate #9010.
assert_global_events 2c SilentTrail "${SILENT_TRAIL_NAME}" false true

echo "==> Phase 2c: drift against the TEMPLATE baseline must be clean"
# Drop `observedProperties` so drift compares templated properties with the read-back; otherwise
# it cannot fail.
STATE_TMP_IN="${TMPDIR:-/tmp}/cdkd-2762-ct-state-in.$$.json"
STATE_TMP_OUT="${TMPDIR:-/tmp}/cdkd-2762-ct-state-out.$$.json"
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${STATE_TMP_IN}" --region "${REGION}" >/dev/null
if [ "$(jq -r '.resources.Trail.observedProperties | type' "${STATE_TMP_IN}")" != "object" ]; then
  echo "FAIL: the Trail record has no observedProperties to drop -- the drift assertion would be vacuous" >&2
  rm -f "${STATE_TMP_IN}" "${STATE_TMP_OUT}"
  exit 1
fi
jq 'del(.resources.Trail.observedProperties)' "${STATE_TMP_IN}" > "${STATE_TMP_OUT}"
aws s3 cp "${STATE_TMP_OUT}" "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" >/dev/null
rm -f "${STATE_TMP_IN}" "${STATE_TMP_OUT}"
CDKD_TEST_REMOVAL=true CDKD_TEST_ADVANCED=true node "${LOCAL_DIST}" drift "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}"
echo "    ok: drift clean with advanced selectors + aggregation"

echo "==> Phase 2d: switching the trail to basic selectors out of band"
aws cloudtrail put-event-selectors --trail-name "${TRAIL_NAME}" --region "${REGION}" \
  --event-selectors '[{"ReadWriteType":"All","IncludeManagementEvents":true}]' >/dev/null
assert_event_selector "AdvancedEventSelectors gone after the out-of-band switch" '(.AdvancedEventSelectors | length)' '0'
assert_event_selector "basic EventSelectors present after the out-of-band switch" '(.EventSelectors | length)' '1'

echo "==> Phase 2d: drift MUST report the switch"
# A crash also exits 1, so the report must name the drifted property too.
DRIFT_OUT="${TMPDIR:-/tmp}/cdkd-2762-ct-drift.$$.txt"
set +e
CDKD_TEST_REMOVAL=true CDKD_TEST_ADVANCED=true node "${LOCAL_DIST}" drift "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" 2>&1 | tee "${DRIFT_OUT}"
DRIFT_RC=${PIPESTATUS[0]}
set -e
if [ "${DRIFT_RC}" -ne 1 ]; then
  echo "FAIL: an out-of-band switch to basic selectors was not reported as drift (cdkd drift rc=${DRIFT_RC}, expected 1)" >&2
  rm -f "${DRIFT_OUT}"
  exit 1
fi
if ! grep -q 'AdvancedEventSelectors' "${DRIFT_OUT}"; then
  echo "FAIL: cdkd drift exited 1 without naming AdvancedEventSelectors -- an error, not the expected drift report" >&2
  rm -f "${DRIFT_OUT}"
  exit 1
fi
rm -f "${DRIFT_OUT}"
echo "    ok: out-of-band selector switch reported as drift on AdvancedEventSelectors"

echo "==> Phase 2d: drift --revert MUST restore the advanced selectors"
revert_identity_snapshot "${REVERT_WORK}/revert-ids-2d-before" "${STACK}" Trail || exit 1
set +e
CDKD_TEST_REMOVAL=true CDKD_TEST_ADVANCED=true node "${LOCAL_DIST}" drift "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --revert --yes > "${REVERT_WORK}/revert-2d.log" 2>&1
REVERT_RC=$?
set -e
cat "${REVERT_WORK}/revert-2d.log"
revert_identity_verify "${REVERT_WORK}/revert-ids-2d-before" "${REVERT_WORK}/revert-ids-2d-after" 1 "${REVERT_WORK}/revert-2d.log" || exit 1
if [ "${REVERT_RC}" -ne 0 ]; then
  echo "FAIL: drift --revert exited ${REVERT_RC}, expected 0" >&2
  exit 1
fi
assert_event_selector "AdvancedEventSelectors restored by --revert" '(.AdvancedEventSelectors | length)' '1'
assert_event_selector "AdvancedEventSelectors name restored" '.AdvancedEventSelectors[0].Name' 'cdkd-integ-s3-data'
assert_event_selector "AdvancedEventSelectors fields restored" '(.AdvancedEventSelectors[0].FieldSelectors | map(.Field) | sort | join(" "))' 'eventCategory resources.ARN resources.type'
assert_event_selector "basic EventSelectors replaced by --revert" '(.EventSelectors | length)' '0'
assert_event_config "AggregationConfigurations after --revert" '(.AggregationConfigurations | length)' '1'

echo "==> Phase 2d: drift must be clean after the revert"
CDKD_TEST_REMOVAL=true CDKD_TEST_ADVANCED=true node "${LOCAL_DIST}" drift "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}"
echo "    ok: drift clean after the selector --revert"

echo "==> Phase 2e: redeploy without CDKD_TEST_ADVANCED (removal)"
CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes
assert_event_config "AggregationConfigurations cleared" '(.AggregationConfigurations | length)' '0'
assert_event_selector "AdvancedEventSelectors removed" '(.AdvancedEventSelectors | length)' '0'
assert_event_selector "EventSelectors count after advanced removal" '(.EventSelectors | length)' '1'
assert_event_selector "EventSelectors ReadWriteType after advanced removal" '.EventSelectors[0].ReadWriteType' 'All'

echo "==> Phase 2e: drift must be clean after the removal"
CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" drift "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}"
echo "    ok: drift clean after the advanced removal"

echo "==> Phase 2f: a changed event category of an Insights selector is drift, and --revert restores it (#9658)"
insights_cdkd() { # usage: insights_cdkd <deploy|drift> [flags...]
  local verb="$1"
  shift
  CDKD_TEST_REMOVAL=true CDKD_TEST_INSIGHTS=true node "${LOCAL_DIST}" "${verb}" "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" "$@"
}
# A selector that AWS answers without categories is printed as such.
assert_insights() { # usage: assert_insights <description> <expected>
  local got=""
  for _ in $(seq 1 12); do
    got="$(aws cloudtrail get-insight-selectors --trail-name "${TRAIL_NAME}" --region "${REGION}" --output json |
      jq -r '[.InsightSelectors[] | "\(.InsightType)=\((.EventCategories // ["none"]) | sort | join("+"))"] | sort | join(" ")')" || return 1
    [ "${got}" = "$2" ] && { echo "    ok: $1: ${got}"; return 0; }
    sleep 5
  done
  echo "FAIL: $1: expected '$2', got '${got}'" >&2
  exit 1
}
INSIGHTS="ApiCallRateInsight=Data+Management ApiErrorRateInsight=Management"
insights_cdkd deploy --yes
assert_insights "selectors after the deploy, the default category included" "${INSIGHTS}"
insights_cdkd drift
aws cloudtrail put-insight-selectors --trail-name "${TRAIL_NAME}" --region "${REGION}" \
  --insight-selectors '[{"InsightType":"ApiCallRateInsight","EventCategories":["Management"]},{"InsightType":"ApiErrorRateInsight","EventCategories":["Management"]}]' >/dev/null
assert_insights "selectors after the edit by hand" "ApiCallRateInsight=Management ApiErrorRateInsight=Management"
DRIFT_RC=0
insights_cdkd drift || DRIFT_RC=$?
if [ "${DRIFT_RC}" -ne 1 ]; then
  echo "FAIL: a changed Insights selector was not reported as drift (rc=${DRIFT_RC}, expected 1)" >&2
  exit 1
fi
revert_identity_snapshot "${REVERT_WORK}/revert-ids-2f-before" "${STACK}" Trail || exit 1
REVERT_RC=0
insights_cdkd drift --revert --yes > "${REVERT_WORK}/revert-2f.log" 2>&1 || REVERT_RC=$?
cat "${REVERT_WORK}/revert-2f.log"
revert_identity_verify "${REVERT_WORK}/revert-ids-2f-before" "${REVERT_WORK}/revert-ids-2f-after" 1 "${REVERT_WORK}/revert-2f.log" || exit 1
if [ "${REVERT_RC}" -ne 0 ]; then
  echo "FAIL: drift --revert exited ${REVERT_RC}, expected 0" >&2
  exit 1
fi
assert_insights "selectors after --revert" "${INSIGHTS}"
insights_cdkd drift
echo "    ok: drift clean after the Insights --revert"

echo "==> Phase 3: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force

echo "==> Phase 3: assert every resource is gone"
assert_gone "CloudTrail trail ${SILENT_TRAIL_NAME} survived destroy" \
  aws cloudtrail get-trail --name "${SILENT_TRAIL_NAME}" --region "${REGION}"
assert_gone "CloudTrail trail ${DROPPED_TRAIL_NAME} survived destroy" \
  aws cloudtrail get-trail --name "${DROPPED_TRAIL_NAME}" --region "${REGION}"
assert_gone "CloudTrail trail ${TRAIL_NAME} survived destroy" \
  aws cloudtrail get-trail --name "${TRAIL_NAME}" --region "${REGION}"
assert_gone "trail bucket ${BUCKET_NAME} survived destroy" \
  aws s3api head-bucket --bucket "${BUCKET_NAME}"
assert_gone "SNS topic ${TOPIC_NAME} survived destroy" \
  aws sns get-topic-attributes \
  --topic-arn "arn:aws:sns:${REGION}:${ACCOUNT_ID}:${TOPIC_NAME}" --region "${REGION}"
LOG_GROUPS_LEFT="$(aws logs describe-log-groups --log-group-name-prefix "${LOG_GROUP}" \
  --region "${REGION}" --query 'length(logGroups)' --output text)"
if [ "${LOG_GROUPS_LEFT}" != "0" ]; then
  echo "FAIL: log group ${LOG_GROUP} survived destroy (count=${LOG_GROUPS_LEFT})" >&2
  exit 1
fi
echo "    ok: log group gone"

# A KMS key's minimum pending window is 7 days, so PendingDeletion is its deleted state, not an
# orphan.
KEY_STATE="$(aws kms describe-key --key-id "${KMS_KEY_P1}" --region "${REGION}" \
  --query 'KeyMetadata.KeyState' --output text 2>&1)" || {
  if grep -q "NotFoundException" <<<"${KEY_STATE}"; then
    KEY_STATE="GONE"
  else
    echo "FAIL: describe-key failed unexpectedly: ${KEY_STATE}" >&2
    exit 1
  fi
}
if [ "${KEY_STATE}" != "PendingDeletion" ] && [ "${KEY_STATE}" != "GONE" ]; then
  echo "FAIL: expected the trail KMS key to be PendingDeletion after destroy, got '${KEY_STATE}'" >&2
  exit 1
fi
echo "    ok: trail KMS key state = ${KEY_STATE} (7-day pending window is AWS-mandated, not an orphan)"

echo "==> Phase 3: assert state was removed"
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

echo "PASS: CloudTrail removal resets, the CFn-retained CloudWatch Logs pair, and advanced selectors + aggregation verified end to end"
